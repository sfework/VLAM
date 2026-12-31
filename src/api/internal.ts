import { Hono } from "hono";
import { readFileSync } from "node:fs";
import type { FsService } from "../fs/service.js";
import { GLOBAL_ROOT, projectDir, projectRoot } from "../fs/service.js";
import type { ProjectRepo } from "../projects/repo.js";
import type { SettingsService } from "../settings/service.js";
import type { Retriever } from "../retrieve/retriever.js";
import type { RecallPipeline } from "../memory/recall.js";
import type { CommitRepo } from "../memory/commit-repo.js";
import type { ConversationRepo } from "../memory/conversation-repo.js";
import type { SqlService } from "../sqlquery/service.js";
import { assemble, QUOTA_PRESETS, toArbiterInput, type Tier } from "../assemble/assembler.js";
import { arbitrate } from "../assemble/arbiter.js";
import { planQueries, type PlannerFn } from "../retrieve/intent.js";
import type { ArbiterFn } from "../assemble/arbiter.js";
import { memoryDir } from "../fs/service.js";
import { contentSlug } from "../memory/extractor.js";
import { asDirUri, isUnder, normalizeUri, parseUri, type ContextType, type MemoryType } from "../fs/uri.js";
import { createLogger } from "../infra/logger.js";
import { newId } from "../infra/id.js";

const log = createLogger("internal");

export interface InternalDeps {
  projects: ProjectRepo;
  fs: FsService;
  settings: SettingsService;
  retriever: Retriever;
  recaller: RecallPipeline;
  commits: CommitRepo;
  conversations: ConversationRepo;
  sql: SqlService;
  planner: PlannerFn | null;
  arbiter: ArbiterFn | null;
}

interface Ok {
  ok: true;
  data: unknown;
}
interface Err {
  ok: false;
  error: { code: string; message: string };
}
type Resp = Ok | Err;

const ok = (data: unknown): Ok => ({ ok: true, data });
const err = (code: string, message: string): Err => ({ ok: false, error: { code, message } });

/**
 * 内部 API：MCP 工具的实际实现。
 *
 * 分成 /internal 而不是直连的原因：MCP 层只管协议与限流，
 * 业务逻辑放在这里可以被 REST 管理 API 与测试复用。
 *
 * 项目归属由 `project_path` 参数决定（在 tool-defs.ts 的 inputSchema 中显式声明，
 * MCP 层另支持 `x-project-path` 请求头兜底），解析规则见 resolveContext：
 * 规范化后与 projects.path 精确匹配，未命中即视为未登记。
 *
 * 注意：这里**不做**跨项目 URI 守卫——URI 自带 `vlam://projects/{id}/`，
 * 单用户本地部署下按 id 直接寻址。多租户场景需另行补 belongsToProject 校验。
 */
export function createInternalRouter(deps: InternalDeps): Hono {
  const r = new Hono();

  r.post("/tools/:name", async (c) => {
    const name = c.req.param("name");
    const args = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const ctx = resolveContext(deps, args);
    if (!ctx.projectId && needsProject(name, args)) {
      return c.json(err("project_required", projectRequiredMessage(deps, args)));
    }

    try {
      const data = await dispatch(name, args, ctx, deps);
      return c.json(ok(data));
    } catch (e) {
      log.warn({ tool: name, err: String(e) }, "内部工具执行失败");
      return c.json(err("tool_failed", String(e)));
    }
  });

  // 健康与统计（管理端与诊断用）
  r.get("/stats", (c) => {
    const h = deps.fs.index.health();
    return c.json(
      ok({
        nodes: h.nodes,
        fts: h.fts,
        vectors: h.vec,
        queue: deps.fs.semanticQueue.stats(),
        recall: deps.recaller.snapshot(),
      }),
    );
  });

  return r;
}

interface ToolCtx {
  projectId: string | null;
  projectPath: string;
}

/**
 * 解析 project_path → 项目归属。
 *
 * 只认显式参数（MCP 层已把 `x-project-path` 头兜底注入到 args 里）。
 * 匹配是**规范化后的精确等值**（小写、`/` 分隔、去尾斜杠）：不做前缀或祖先推断，
 * 避免把子目录调用静默归到父项目——传错就明确报错并列出已登记路径。
 */
function resolveContext(deps: InternalDeps, args: Record<string, unknown>): ToolCtx {
  const raw = typeof args["project_path"] === "string" ? (args["project_path"] as string) : "";
  if (!raw) return { projectId: null, projectPath: "" };
  const project = deps.projects.findByPath(raw);
  return { projectId: project?.id ?? null, projectPath: project?.path ?? "" };
}

/**
 * 该次调用是否必须解析出项目归属。
 *
 * 判定依据是「工具实际用到 projectId 的那条分支」，而不是工具名：
 *  - search / remember / add_resource / add_skill / session_history：默认作用域
 *    直接由 projectId 拼 URI，无法绕过 → 恒需要；
 *  - find：给了 target_uri 就自带作用域；只给 context_type 仍要拼项目目录 → 需要；
 *  - grep / glob / ls / tree：给了 uri 就自带作用域，否则退到项目根 → 需要；
 *  - read / download / write / edit / rm / mv：URI 自带 `projects/{id}`，不需要。
 *
 * 与 tool-defs.ts 里 project_path 的声明（必填 / 可选）必须一致，test/internal.test.ts 有断言守住。
 */
function needsProject(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "search":
    case "remember":
    case "add_resource":
    case "add_skill":
    case "session_history":
    case "list_db_connections":
    case "sql_query":
      return true;
    case "find":
      return !optStr(args, "target_uri");
    case "grep":
    case "glob":
    case "ls":
    case "tree":
      return !optStr(args, "uri");
    default:
      return false;
  }
}

/** 报错文案要能自愈：把已登记路径直接列出来，省掉模型再猜一轮。 */
function projectRequiredMessage(deps: InternalDeps, args: Record<string, unknown>): string {
  const raw = typeof args["project_path"] === "string" ? (args["project_path"] as string).trim() : "";
  const all = deps.projects.list();
  const shown = all.slice(0, 8).map((p) => p.path);
  const head = raw
    ? `project_path「${raw}」未登记为项目（按绝对路径精确匹配，大小写与分隔符已规范化）。`
    : "缺少 project_path。";
  const list = shown.length
    ? `已登记：${shown.join("、")}${all.length > shown.length ? " …" : ""}。`
    : "当前没有任何已登记项目。";
  return `${head}${list}请传工作区根目录的绝对路径（常驻上下文 <project> 段的值）；未登记的目录先经网关对话一次，或由管理端 POST /api/projects 登记。`;
}

async function dispatch(name: string, args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  switch (name) {
    case "search":
      return toolSearch(args, ctx, deps);
    case "find":
      return toolFind(args, ctx, deps);
    case "grep":
      return toolGrep(args, ctx, deps);
    case "glob":
      return toolGlob(args, ctx, deps);
    case "ls":
      return toolLs(args, ctx, deps);
    case "tree":
      return toolTree(args, ctx, deps);
    case "read":
      return toolRead(args, deps);
    case "download":
      return toolDownload(args, deps);
    case "write":
      return toolWrite(args, deps);
    case "edit":
      return toolEdit(args, deps);
    case "rm":
      return toolRm(args, deps);
    case "mv":
      return toolMv(args, deps);
    case "remember":
      return toolRemember(args, ctx, deps);
    case "add_resource":
      return toolAddResource(args, ctx, deps);
    case "add_skill":
      return toolAddSkill(args, ctx, deps);
    case "session_history":
      return toolSessionHistory(args, ctx, deps);
    case "list_db_connections":
      return toolListConnections(args, deps);
    case "sql_query":
      return toolSqlQuery(args, deps);
    default:
      throw new Error(`未实现的工具：${name}`);
  }
}

// ── 检索 ──

/**
 * 装配式检索（MCP 的首选入口）。
 *
 * 与每轮自动召回的差异：这里不做跨轮去重冷却（主动检索时不希望"刚看过就不给"），
 * 其余环节完全一致——规划、扇出、装配、裁决复用同一套实现，
 * 保证"自动注入准的，手动检索也准"。
 */
async function toolSearch(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const query = str(args, "query");
  if (!query) throw new Error("query 不能为空");
  const purpose = (optStr(args, "purpose") ?? deps.settings.getString("recall_purpose")) === "chat" ? "chat" : "coding";
  const maxTokens = optNum(args, "max_tokens") ?? deps.settings.getInt("recall_max_tokens");
  const detail = normalizeDetail(optStr(args, "detail") ?? deps.settings.getString("recall_detail"));
  const contextType = optStr(args, "context_type") as ContextType | undefined;

  // 1 规划（可选，一次查询足够时可跳过）
  const plan = await planQueries(
    {
      message: query,
      timeoutMs: deps.settings.getInt("retrieval_intent_timeout_ms"),
      maxQueries: deps.settings.getInt("retrieval_intent_max_queries"),
    },
    deps.settings.getBool("retrieval_intent_enabled") ? deps.planner : null,
  );
  const queries = plan.queries.length ? plan.queries.map((q) => q.query) : [query];

  // 2 扇出
  const targets = contextType
    ? [contextDir(ctx.projectId!, contextType)]
    : [
        memoryDir(ctx.projectId!),
        projectDir(ctx.projectId!, "resources"),
        projectDir(ctx.projectId!, "skills"),
      ];
  const hits = await deps.retriever.searchMany(queries, { targetUris: targets, limit: 40 });

  // 3 装配
  const assembled = assemble({
    maxTokens,
    quotas: { ...QUOTA_PRESETS[purpose] },
    detail,
    candidates: hits,
    readBody: (uri) => {
      try {
        return deps.fs.read(uri, 2).text;
      } catch {
        return undefined;
      }
    },
  });

  // 4 裁决
  let entries = assembled.entries;
  let arbiterStatus = "skipped";
  let reason = plan.reasoning;
  if (deps.settings.getBool("recall_arbiter_enabled") && entries.length) {
    const result = await arbitrate(
      {
        query,
        entries,
        maxBullets: deps.settings.getInt("recall_arbiter_max_bullets"),
        input: toArbiterInput(entries),
        timeoutMs: deps.settings.getInt("recall_arbiter_timeout_ms"),
      },
      deps.arbiter,
    );
    entries = result.kept;
    arbiterStatus = result.status;
    reason = result.reason || reason;
  }

  if (!entries.length) {
    return {
      found: false,
      message: "本项目没有与这个问题相关的已记录上下文。不要编造，基于当前对话直接回答。",
      planned: queries,
      reason,
    };
  }

  const lines = ["以下是与问题相关的项目上下文（来自 vlam:// 上下文库）："];
  for (const e of entries) {
    lines.push(`- [${e.bucket}] ${e.text}`);
    lines.push(`  uri: ${e.uri}`);
  }
  return {
    found: true,
    digest: lines.join("\n"),
    entries: entries.map((e) => ({ uri: e.uri, bucket: e.bucket, tier: e.tier, score: Number(e.score.toFixed(4)) })),
    planned: queries,
    arbiter: arbiterStatus,
    reason,
    stats: assembled.stats,
  };
}

/** 原始检索（不装配、不裁决）。 */
async function toolFind(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const query = str(args, "query");
  if (!query) throw new Error("query 不能为空");
  const limit = optNum(args, "limit") ?? 10;
  const targetUri = optStr(args, "target_uri");
  const contextType = optStr(args, "context_type") as ContextType | undefined;
  const threshold = optNum(args, "score_threshold");

  const targets = targetUri ? [targetUri] : contextType ? [contextDir(ctx.projectId!, contextType)] : [projectRoot(ctx.projectId!)];
  const hits = await deps.retriever.search(query, { targetUris: targets, limit, scoreThreshold: threshold });

  return {
    total: hits.length,
    items: hits.map((h) => ({
      uri: h.node.uri,
      name: h.node.name,
      contextType: h.node.contextType,
      memoryType: h.node.memoryType,
      score: Number(h.score.toFixed(4)),
      sim: Number(h.sim.toFixed(4)),
      source: h.source,
      abstract: h.node.abstract || h.node.overview || h.node.body.slice(0, 300),
    })),
  };
}

/** 正则内容搜索。 */
async function toolGrep(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const pattern = str(args, "pattern");
  if (!pattern) throw new Error("pattern 不能为空");
  const base = optStr(args, "uri") ?? projectRoot(ctx.projectId!);
  const limit = optNum(args, "limit") ?? 100;
  const ci = args["case_insensitive"] !== false;
  const matches = deps.fs.grep(base, pattern, { caseInsensitive: ci, limit });
  return { total: matches.length, matches };
}

/** glob 路径匹配。 */
async function toolGlob(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const pattern = str(args, "pattern");
  if (!pattern) throw new Error("pattern 不能为空");
  const base = optStr(args, "uri") ?? projectRoot(ctx.projectId!);
  const limit = optNum(args, "limit") ?? 100;
  const items = deps.fs.glob(base, pattern, limit);
  return { total: items.length, items };
}

// ── 浏览 ──

async function toolLs(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const uri = optStr(args, "uri") ?? projectRoot(ctx.projectId!);
  const entries = deps.fs.ls(uri, {
    recursive: args["recursive"] === true,
    directoriesOnly: args["directories_only"] === true,
    limit: optNum(args, "limit") ?? 200,
  });
  return { uri: asDirUri(uri), total: entries.length, entries };
}

async function toolTree(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const uri = optStr(args, "uri") ?? projectRoot(ctx.projectId!);
  const nodes = deps.fs.tree(uri, {
    levelLimit: optNum(args, "level_limit") ?? 3,
    directoriesOnly: args["directories_only"] === true,
  });
  return { uri: asDirUri(uri), total: nodes.length, nodes };
}

async function toolRead(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const uri = str(args, "uri");
  if (!uri) throw new Error("uri 不能为空");
  const level = normalizeLevel(optNum(args, "level"));
  const result = deps.fs.read(uri, level);
  return {
    uri: result.uri,
    level: result.level,
    name: result.node.name,
    contextType: result.node.contextType,
    memoryType: result.node.memoryType,
    updatedAt: result.node.updatedAt,
    text: result.text,
  };
}

async function toolDownload(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const uri = str(args, "uri");
  if (!uri) throw new Error("uri 不能为空");
  const result = deps.fs.read(uri, 2);
  return { uri: result.uri, content: result.text, bytes: Buffer.byteLength(result.text, "utf8") };
}

// ── 写入 ──

async function toolWrite(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const uri = str(args, "uri");
  const content = str(args, "content");
  if (!uri) throw new Error("uri 不能为空");
  const tags = Array.isArray(args["tags"]) ? (args["tags"] as string[]) : undefined;
  const result = deps.fs.write(uri, content, { tags });
  return { uri: result.uri, created: result.created, reindexing: result.queued };
}

async function toolEdit(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const uri = str(args, "uri");
  const oldString = str(args, "old_string");
  const newString = str(args, "new_string");
  if (!uri) throw new Error("uri 不能为空");
  const result = deps.fs.edit(uri, oldString, newString, args["replace_all"] === true);
  return { uri: result.uri, replacements: result.replacements };
}

async function toolRm(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const uri = str(args, "uri");
  if (!uri) throw new Error("uri 不能为空");
  const result = deps.fs.remove(uri, args["recursive"] === true);
  return { removed: result.removed };
}

async function toolMv(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const from = str(args, "from_uri");
  const to = str(args, "to_uri");
  if (!from || !to) throw new Error("from_uri 与 to_uri 均不能为空");
  const result = deps.fs.move(from, to);
  return { from: result.from, to: result.to, moved: result.moved };
}

// ── 记忆与资源 ──

/**
 * 主动记录记忆。
 *
 * 与自动提取的区别：这是"用户说了要记"或"模型判断值得记"的即时入口，
 * 不经过会话提交，直接落 memories/{type}/。仍走冲突合并，避免重复累积。
 */
async function toolRemember(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const content = str(args, "content");
  if (!content.trim()) throw new Error("content 不能为空");
  const type = normalizeMemoryType(optStr(args, "type"));
  const priority = optNum(args, "priority") ?? 70;
  const dir = memoryDir(ctx.projectId!, type);
  const uri = `${dir.replace(/\/+$/, "")}/${contentSlug(content)}.md`;

  const existing = deps.fs.nodes.get(uri);
  deps.fs.write(uri, content, {
    meta: { priority, memoryType: type, source: "mcp:remember", recordedAt: Date.now() },
    tags: [type],
  });
  return {
    uri,
    type,
    priority,
    created: !existing,
    reindexing: true,
    note: "内容已保存，摘要生成后（数秒内）即可被检索到",
  };
}

/** 导入资源。 */
async function toolAddResource(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const name = str(args, "name");
  if (!name.trim()) throw new Error("name 不能为空");
  const content = optStr(args, "content");
  const path = optStr(args, "path");
  if (!content && !path) throw new Error("content 与 path 至少提供一个");

  let body = content ?? "";
  if (!body && path) {
    try {
      body = readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(`读取本地文件失败：${String(e)}`);
    }
  }

  const safeName = name.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const uri = `${projectDir(ctx.projectId!, "resources").replace(/\/+$/, "")}/${safeName}`;
  const tags = Array.isArray(args["tags"]) ? (args["tags"] as string[]) : [];
  const result = deps.fs.write(uri, body, { tags, meta: { source: path ?? "mcp:add_resource", importedAt: Date.now() } });
  return { uri: result.uri, created: result.created, bytes: Buffer.byteLength(body, "utf8"), reindexing: result.queued };
}

/** 安装技能。 */
async function toolAddSkill(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const name = str(args, "name");
  const content = str(args, "content");
  if (!name.trim() || !content.trim()) throw new Error("name 与 content 均不能为空");

  const safeName = name.replace(/[\\/]/g, "-").trim();
  const skillDir = `${projectDir(ctx.projectId!, "skills").replace(/\/+$/, "")}/${safeName}`;
  const skillUri = `${skillDir}/SKILL.md`;
  deps.fs.write(skillUri, content, { tags: ["skill"], meta: { skillName: safeName, installedAt: Date.now() } });

  const written: string[] = [skillUri];
  const files = Array.isArray(args["files"]) ? (args["files"] as Record<string, unknown>[]) : [];
  for (const f of files) {
    const rel = typeof f["path"] === "string" ? f["path"] : "";
    const body = typeof f["content"] === "string" ? f["content"] : "";
    if (!rel || !body) continue;
    const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (clean.includes("..")) continue;
    const uri = `${skillDir}/${clean}`;
    deps.fs.write(uri, body, { tags: ["skill"] });
    written.push(uri);
  }

  return { uri: skillUri, name: safeName, files: written, reindexing: true };
}

// ── 会话 ──

async function toolSessionHistory(args: Record<string, unknown>, ctx: ToolCtx, deps: InternalDeps): Promise<unknown> {
  const sessionKey = optStr(args, "session_id");
  const limit = optNum(args, "limit") ?? 10;
  if (sessionKey) {
    const commits = deps.commits.listBySession(ctx.projectId!, sessionKey, limit);
    const conversations = deps.conversations.recent(ctx.projectId!, sessionKey, limit);
    return {
      sessionKey,
      commits: commits.map(summarizeCommit),
      recentMessages: conversations.map((m) => ({ role: m.role, content: m.content.slice(0, 300), at: m.createdAt })),
    };
  }
  const all = deps.commits.pending(ctx.projectId!, limit);
  return { pending: all.map(summarizeCommit) };
}

function summarizeCommit(c: { id: string; archiveUri: string; status: string; messageCount: number; acceptedAt: number; completedAt: number | null; memoryDiff: unknown }) {
  return {
    id: c.id,
    archiveUri: c.archiveUri,
    status: c.status,
    messageCount: c.messageCount,
    acceptedAt: c.acceptedAt,
    completedAt: c.completedAt,
    diffSummary: c.memoryDiff && typeof c.memoryDiff === "object" ? (c.memoryDiff as { summary?: unknown }).summary : undefined,
  };
}

// ── 数据库 ──

async function toolListConnections(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const projectPath = str(args, "project_path");
  const list = deps.sql.listConnections(projectPath);
  if (!list) return { connections: [], note: "该项目未登记或未配置数据库连接" };
  return { connections: list };
}

async function toolSqlQuery(args: Record<string, unknown>, deps: InternalDeps): Promise<unknown> {
  const projectPath = str(args, "project_path");
  const conn = str(args, "conn");
  const sql = str(args, "sql");
  if (!sql.trim()) throw new Error("sql 不能为空");
  const result = await deps.sql.queryByProject(projectPath, conn, sql);
  if (!result.ok) throw new Error(result.error ?? "查询失败");
  return { rows: result.rows ?? [], truncated: result.truncated === true };
}

// ── 辅助 ──

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === "string" ? v : "";
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function optNum(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function normalizeLevel(v: number | undefined): 0 | 1 | 2 {
  if (v === 0 || v === 1 || v === 2) return v;
  return 2;
}

function normalizeDetail(raw: string): Tier | "auto" {
  const v = raw.trim().toLowerCase();
  if (v === "abstract" || v === "overview" || v === "full") return v;
  return "auto";
}

function normalizeMemoryType(raw: string | undefined): MemoryType {
  const known: readonly string[] = ["profile", "preferences", "entities", "events", "cases", "trajectories", "experiences", "rules"];
  const v = (raw ?? "").trim().toLowerCase();
  return (known.includes(v) ? v : "preferences") as MemoryType;
}

function contextDir(projectId: string, t: ContextType): string {
  if (t === "memory") return memoryDir(projectId);
  if (t === "resource") return projectDir(projectId, "resources");
  if (t === "skill") return projectDir(projectId, "skills");
  return projectRoot(projectId);
}

export { GLOBAL_ROOT, isUnder, normalizeUri, parseUri, newId };
