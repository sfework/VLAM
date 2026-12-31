import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createLogger } from "./infra/logger.js";
import { localDateTimeStr } from "./infra/localtime.js";
import { dataDir, listenHost, listenPort } from "./infra/paths.js";
import { openDb, type DbHandle } from "./db/client.js";
import { createGatewayRouter, type GatewayDeps } from "./gateway/index.js";
import { createApiRouter, type ApiDeps } from "./api/index.js";
import { createInternalRouter, type InternalDeps } from "./api/internal.js";
import { createMcpRouter, type InternalCaller, type InternalResp } from "./mcp/server.js";
import { ProjectRepo } from "./projects/repo.js";
import { DbConnRepo } from "./projects/db-connections.js";
import { FsRepo } from "./fs/repo.js";
import { FsService } from "./fs/service.js";
import { FsIndexer } from "./db/indexer.js";
import { SemanticQueue } from "./db/semantic-queue.js";
import { Retriever } from "./retrieve/retriever.js";
import { RecallLedger } from "./retrieve/ledger.js";
import { RecallPipeline } from "./memory/recall.js";
import { SemanticWorker } from "./extract/semantic-worker.js";
import { BackgroundScheduler } from "./extract/scheduler.js";
import { ConversationRepo } from "./memory/conversation-repo.js";
import { CommitRepo } from "./memory/commit-repo.js";
import { CommitService } from "./memory/commit-service.js";
import { MemoryExtractor } from "./memory/extractor.js";
import { ProfileRefiner } from "./memory/profile-refiner.js";
import { SnapshotBuilder } from "./gateway/snapshot.js";
import { SessionRepo } from "./gateway/sessions.js";
import { InjectionRepo } from "./gateway/injections.js";
import { DenoiseRepo } from "./denoise/repo.js";
import { ModelRepo } from "./models/repo.js";
import { PromptRepo } from "./prompts/repo.js";
import { SettingsService } from "./settings/service.js";
import { SqlService } from "./sqlquery/service.js";
import { createSpaRouter } from "./web/spa.js";
import { arbiterFrom, extractorLlmFrom, plannerFrom, pointwiseScorerFrom, profileLlmFrom, rerankConfigFrom, summarizerFrom } from "./llm/adapters.js";
import { rerankFn } from "./assemble/rerank.js";

/**
 * 主服务入口。
 *
 * 组成：/health + /v1/chat/completions（网关）+ /api/*（管理）+ /internal/*（MCP 后端）
 *      + /mcp（MCP 工具面）+ 前端 SPA 托管。
 * 业务配置全 DB；本文件只读取 PORT / DATA_DIR 等进程级环境变量。
 */

const log = createLogger("server");

export interface AppDeps {
  api?: ApiDeps;
  gateway?: GatewayDeps;
  internal: InternalDeps;
  healthExtra?: Record<string, unknown>;
  /** 前端构建产物目录（默认 frontend/dist，测试可注入）。 */
  spaDistDir?: string;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      name: "vlam",
      version: "0.1.0",
      time: localDateTimeStr(),
      ...deps.healthExtra,
    }),
  );

  if (deps.gateway) app.route("/", createGatewayRouter(deps.gateway));
  if (deps.api) app.route("/api", createApiRouter(deps.api));

  app.route("/internal", createInternalRouter(deps.internal));

  // MCP（Streamable HTTP，无状态）：与网关/管理 API 同端口，后缀 /mcp。
  // 工具调用直接走本 app 的 /internal 路由（进程内 fetch，免回环 HTTP）。
  const caller: InternalCaller = async (endpoint, params) => {
    const res = await app.fetch(
      new Request(`http://internal.local${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(60_000),
      }),
    );
    const json = (await res.json().catch(() => null)) as InternalResp | null;
    if (!json) return { ok: false, error: { code: "bad_gateway", message: `内部 API 无响应 (${endpoint})` } };
    return json;
  };
  app.route("/mcp", createMcpRouter(caller));

  // 前端 SPA：同域同端口托管，必须挂在所有后端路由之后。
  app.route("/", createSpaRouter(deps.spaDistDir));

  return app;
}

export interface BootstrapResult {
  app: Hono;
  handle: DbHandle;
  scheduler: BackgroundScheduler;
}

/** 组装运行时依赖：打开 DB、初始化各仓储与服务。 */
export function bootstrap(): BootstrapResult {
  mkdirSync(dataDir(), { recursive: true });

  const handle = openDb();
  const models = new ModelRepo(handle.raw);
  const settings = new SettingsService(handle.raw, models);
  settings.init();

  const projects = new ProjectRepo(handle.raw);
  const conns = new DbConnRepo(handle.raw);
  const denoise = new DenoiseRepo(handle.raw);
  const prompts = new PromptRepo(handle.raw);

  // ── 上下文数据库核心 ──
  const fsRepo = new FsRepo(handle.raw);
  const indexer = new FsIndexer(handle.raw, fsRepo, handle.fts5Available, handle.vecAvailable);
  const queue = new SemanticQueue(handle.raw);
  const fs = new FsService(fsRepo, indexer, queue, settings);

  // ── 语义生成 ──
  const semantic = new SemanticWorker({
    repo: fsRepo,
    indexer,
    queue,
    settings,
    summarize: summarizerFrom(settings),
  });

  // ── 检索与装配 ──
  const retriever = new Retriever(fsRepo, indexer, settings);
  const ledger = new RecallLedger(handle.raw);
  const injections = new InjectionRepo(handle.raw);
  const recaller = new RecallPipeline({
    settings,
    projects,
    fs,
    retriever,
    ledger,
    injections,
    planner: plannerFrom(settings),
    arbiter: arbiterFrom(settings),
    scorer: pointwiseScorerFrom(settings),
    rerank: { cfg: rerankConfigFrom(settings), fn: rerankFn },
  });

  // ── 记忆管线 ──
  const conversations = new ConversationRepo(handle.raw);
  const commits = new CommitRepo(handle.raw);
  const extractor = new MemoryExtractor({
    settings,
    fs,
    retriever,
    llm: extractorLlmFrom(settings),
  });
  // 画像凝练：profile.md 是常驻注入，过时内容无法被召回链路纠正，只在提交后增量重写
  const profileRefiner = new ProfileRefiner({ settings, fs, llm: profileLlmFrom(settings) });
  const commitService = new CommitService({ settings, fs, conversations, commits, extractor, profile: profileRefiner });

  // ── 网关 ──
  const sessions = new SessionRepo(handle.raw);
  const snapshot = new SnapshotBuilder(fs, prompts);

  const sql = new SqlService({ projects, conns, maxRows: () => settings.getInt("sql_query_max_rows") });

  const scheduler = new BackgroundScheduler({ settings, projects, semantic, commits: commitService });

  const app = createApp({
    api: {
      projects,
      conns,
      fs,
      settings,
      models,
      denoise,
      retriever,
      recaller,
      commits,
      conversations,
      commitService,
      prompts,
      profileRefiner,
    },
    gateway: { projects, denoise, settings, sessions, snapshot, conversations, commits: commitService, recaller },
    internal: {
      projects,
      fs,
      settings,
      retriever,
      recaller,
      commits,
      conversations,
      sql,
      planner: plannerFrom(settings),
      arbiter: arbiterFrom(settings),
      
    },
    healthExtra: {
      fts5: handle.fts5Available,
      vector: handle.vecAvailable,
    },
  });

  return { app, handle, scheduler };
}

async function main(): Promise<void> {
  const { app, handle, scheduler } = bootstrap();
  scheduler.start();

  const port = listenPort();
  const host = listenHost();
  const server = serve({ fetch: app.fetch, port, hostname: host });
  log.info({ url: `http://${host}:${port}`, dataDir: dataDir() }, "VLAM 已启动");

  // 优雅关停：停调度 → 关 HTTP → 关 DB。
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async (err) => {
      if (err) log.error({ err: String(err) }, "HTTP server 关闭异常");
      await scheduler.stop();
      handle.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// 仅在作为脚本直接运行时启动（便于测试导入 createApp/bootstrap）
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    log.error({ err: String(err) }, "启动失败");
    process.exit(1);
  });
}



