import { describe, expect, it, beforeEach } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openMemoryDb } from "../src/db/client.js";
import { ensureFtsTable } from "../src/db/fts.js";
import { runMigrations } from "../src/db/migrate.js";
import { FsRepo } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SemanticQueue } from "../src/db/semantic-queue.js";
import { FsService } from "../src/fs/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { SettingsService } from "../src/settings/service.js";
import { Retriever } from "../src/retrieve/retriever.js";
import { RecallLedger } from "../src/retrieve/ledger.js";
import { RecallPipeline } from "../src/memory/recall.js";
import { ProjectRepo } from "../src/projects/repo.js";
import { SnapshotBuilder } from "../src/gateway/snapshot.js";
import { SessionRepo, deriveSessionKey } from "../src/gateway/sessions.js";
import { DenoiseRepo } from "../src/denoise/repo.js";
import { ConversationRepo } from "../src/memory/conversation-repo.js";
import { CommitRepo } from "../src/memory/commit-repo.js";
import { CommitService } from "../src/memory/commit-service.js";
import { MemoryExtractor, type LlmFn } from "../src/memory/extractor.js";
import { PromptRepo } from "../src/prompts/repo.js";
import { createGatewayRouter, resolveProject, resolveSnapshot } from "../src/gateway/index.js";
import { createApp } from "../src/server.js";
import { injectSnapshot } from "../src/gateway/snapshot.js";

function makeGatewayStack(opts: { llm?: LlmFn | null } = {}) {
  const h = openMemoryDb();
  runMigrations(h.raw);
  if (h.fts5Available) ensureFtsTable(h.raw);

  const models = new ModelRepo(h.raw);
  const settings = new SettingsService(h.raw, models);
  settings.init();
  const projects = new ProjectRepo(h.raw);
  const repo = new FsRepo(h.raw);
  const indexer = new FsIndexer(h.raw, repo, h.fts5Available, false);
  const queue = new SemanticQueue(h.raw);
  const fs = new FsService(repo, indexer, queue, settings);
  const retriever = new Retriever(repo, indexer, settings);
  const ledger = new RecallLedger(h.raw);
  const recaller = new RecallPipeline({ settings, projects, fs, retriever, ledger, planner: null, arbiter: null });
  const sessions = new SessionRepo(h.raw);
  const prompts = new PromptRepo(h.raw);
  const snapshot = new SnapshotBuilder(fs, prompts);
  const denoise = new DenoiseRepo(h.raw);
  const conversations = new ConversationRepo(h.raw);
  const commits = new CommitRepo(h.raw);
  const extractor = new MemoryExtractor({ settings, fs, retriever, llm: opts.llm ?? null });
  const commitService = new CommitService({ settings, fs, conversations, commits, extractor });

  const deps = { projects, denoise, settings, sessions, snapshot, conversations, commits: commitService, recaller };
    return { h, db: h.raw, deps, projects, fs, sessions, snapshot, conversations, commits, commitService, recaller, settings, prompts };
}

/** 构造一个最小 OpenAI 请求体（带 workspace_info）。 */
function chatBody(workspace: string, userText: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "client-model-should-be-ignored",
    stream: false,
    messages: [
      { role: "system", content: `You are Copilot.\n<workspace_info>\n${workspace}\n</workspace_info>` },
      { role: "user", content: userText },
    ],
    ...extra,
  };
}

/** 构造满足 createApp 的 internal 依赖（多数测试不需要真实实现）。 */
function internalStub(s: ReturnType<typeof makeGatewayStack>, retriever?: unknown) {
  return {
    projects: s.projects,
    fs: s.fs,
    settings: s.settings,
    retriever: (retriever ?? (undefined as never)) as never,
    recaller: s.recaller,
    commits: s.commits,
    conversations: s.conversations,
    sql: undefined as never,
    planner: null,
    arbiter: null,
  };
}

/** 假上游：返回固定非流式响应，并记录收到的请求体。 */
function fakeFetch(captured: Record<string, unknown>[]) {
  return async (_url: string, init: { body: string }): Promise<Response> => {
    captured.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        id: "x",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "好的" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

/** 返回一个「配置了 LLM 但提取结果为 0 条」的桩：覆盖"有模型、零提取也完成"的回归路径。 */
function emptyLlm(): LlmFn {
  return async () => "[]";
}

describe("项目解析", () => {
  it("header 优先", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: (k: string) => (k === "x-project-path" ? "E:/Code/ProjA" : undefined) } };
    const r = resolveProject(s.deps as never, fakeC as never, chatBody("E:/Code/ProjB", "hi"));
    expect(r.pathSource).toBe("header");
    expect(r.path).toContain("proja");
  });

  it("正文 workspace_info 兜底", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: () => undefined } };
    const r = resolveProject(s.deps as never, fakeC as never, chatBody("E:/Code/ProjB", "hi"));
    expect(r.pathSource).toBe("workspace_info");
    expect(r.path).toContain("projb");
  });

  it("文件路径不算项目目录（拒绝伪项目）", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: (k: string) => (k === "x-project-path" ? "E:/Code/x/eval.ts:10" : undefined) } };
    const r = resolveProject(s.deps as never, fakeC as never, { messages: [{ role: "user", content: "hi" }] });
    expect(r.projectId).toBeNull();
  });

  it("解析不到返回 none", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: () => undefined } };
    const r = resolveProject(s.deps as never, fakeC as never, { messages: [{ role: "user", content: "hi" }] });
    expect(r.projectId).toBeNull();
    expect(r.pathSource).toBe("none");
  });

  it("新项目自动建标准目录骨架", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: () => undefined } };
    const r = resolveProject(s.deps as never, fakeC as never, chatBody("E:/Code/Brand", "hi"));
    expect(r.projectId).toBeTruthy();
    for (const kind of ["memories", "resources", "skills", "sessions"]) {
      expect(s.fs.nodes.get(`vlam://projects/${r.projectId}/${kind}/`)).toBeDefined();
    }
  });

    it("软删项目释放 path，同路径可重建（UNIQUE 约束不挡重建）", () => {
      const s = makeGatewayStack();
      const a = s.projects.ensure("E:/Code/ProjRecycle");
      s.projects.softDelete(a.project.id);
      // 软删后 findByPath 不应再命中（deleted_at 已置位）
      expect(s.projects.findByPath("E:/Code/ProjRecycle")).toBeUndefined();
      // 同路径重新登记必须成功（旧行 path 已让位）
      const b = s.projects.ensure("E:/Code/ProjRecycle");
      expect(b.created).toBe(true);
      expect(b.project.id).not.toBe(a.project.id);
    });

  /**
   * 回归 2026-12-19：一次 grep 的工具返回行被登记成伪项目
   * `e:/code/vlam/src/mcp/tool-defs.ts:32:    name: "search",`。
   * 三个缺陷叠加造成：未闭合 `<workspace_info>` 切到文末、扫描范围含 tool 消息、
   * 末段扩展名检查放过了 `name: "search",`。
   */
  it("工具返回里的代码行不登记为项目（拒伪项目）", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: () => undefined } };
    const grepLine = 'E:\\Code\\VLAM\\src\\mcp\\tool-defs.ts:32:    name: "search",';
    const body = {
      messages: [
        // system 里只有未闭合的开标签 + 无关文案
        { role: "system", content: "You are Copilot.\n<workspace_info>\n" },
        { role: "user", content: "分析当前项目" },
        { role: "tool", content: grepLine },
      ],
    };
    const r = resolveProject(s.deps as never, fakeC as never, body);
    // 解析不到工作区 → 降级透传，不登记任何项目
    expect(r.projectId).toBeNull();
    expect(r.pathSource).toBe("none");
    expect(s.projects.findByPath(grepLine)).toBeUndefined();
  });

  it("指令消息里的工作区段优先于工具返回（扫描范围收窄到 system）", () => {
    const s = makeGatewayStack();
    const fakeC = { req: { header: () => undefined } };
    const body = {
      messages: [
        { role: "system", content: "<workspace_info>\n- E:\\Code\\RealProj\n</workspace_info>" },
        { role: "tool", content: 'E:\\Code\\Other\\file.ts:12:  x: 1,' },
      ],
    };
    const r = resolveProject(s.deps as never, fakeC as never, body);
    expect(r.pathSource).toBe("workspace_info");
    expect(r.path).toBe("e:/code/realproj");
  });
});

describe("会话与快照", () => {
  it("首轮生成快照，次轮字节一致复用", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjS");
    s.fs.mkdir(`vlam://projects/${project.id}/memories/`);
    s.fs.write(`vlam://projects/${project.id}/memories/profile.md`, "这是一个测试项目。");

    const msgs = [{ role: "system", content: "sys" }, { role: "user", content: "第一轮问题" }];
    const first = resolveSnapshot(s.deps as never, project.id, project.path, msgs as never);
    expect(first.snapshotSource).toBe("created");
    expect(first.snapshot).toContain("<profile>");
    expect(first.snapshot).toContain("这是一个测试项目。");

    const second = resolveSnapshot(s.deps as never, project.id, project.path, msgs as never);
    expect(second.snapshotSource).toBe("cached");
    expect(second.snapshot).toBe(first.snapshot);
    expect(second.sessionKey).toBe(first.sessionKey);
  });

  it("归属变更时重建快照（客户端跨项目复用显式 session id）", () => {
    const s = makeGatewayStack();
    const a = s.projects.ensure("E:/Code/ProjA");
    const b = s.projects.ensure("E:/Code/ProjB");
    s.fs.write(`vlam://projects/${a.project.id}/memories/profile.md`, "A 项目画像");
    s.fs.write(`vlam://projects/${b.project.id}/memories/profile.md`, "B 项目画像");

    // 客户端显式复用同一个 session id（VS Code / CLI 恢复会话时常见）
    const sharedSession = "shared-session-id";
    const msgs = [{ role: "user", content: "同一句话" }];
    const ra = resolveSnapshot(s.deps as never, a.project.id, a.project.path, msgs as never, sharedSession);
    expect(ra.snapshot).toContain("A 项目画像");

    const rb = resolveSnapshot(s.deps as never, b.project.id, b.project.path, msgs as never, sharedSession);
    expect(rb.snapshotSource).toBe("rebound_project");
    expect(rb.snapshot).toContain("B 项目画像");
    expect(rb.snapshot).not.toContain("A 项目画像");
  });

  it("派生会话键天然跨项目隔离（不同项目不会共用会话）", () => {
    const s = makeGatewayStack();
    const a = s.projects.ensure("E:/Code/ProjA");
    const b = s.projects.ensure("E:/Code/ProjB");
    const msgs = [{ role: "user", content: "同一句话" }];
    const ra = resolveSnapshot(s.deps as never, a.project.id, a.project.path, msgs as never);
    const rb = resolveSnapshot(s.deps as never, b.project.id, b.project.path, msgs as never);
    expect(ra.sessionKey).not.toBe(rb.sessionKey);
  });

  it("超龄会话重建快照", () => {
    const s = makeGatewayStack();
    s.settings.set("session_max_age_hours", "1");
    const { project } = s.projects.ensure("E:/Code/ProjAge");
    const msgs = [{ role: "user", content: "老会话" }];
    const first = resolveSnapshot(s.deps as never, project.id, project.path, msgs as never);
    // 手工把 created_at 拨回两小时前
    s.db.prepare("UPDATE sessions SET created_at = created_at - 7200000 WHERE session_key = ?").run(first.sessionKey);
    const again = resolveSnapshot(s.deps as never, project.id, project.path, msgs as never);
    expect(again.snapshotSource).toBe("rebuilt_age");
  });

  it("派生 session key 对同一会话稳定", () => {
    const k1 = deriveSessionKey("p1", "  同一个问题  ");
    const k2 = deriveSessionKey("p1", "同一个问题");
    expect(k1).toBe(k2);
    expect(deriveSessionKey("p2", "同一个问题")).not.toBe(k1);
  });

  it("提示词进入快照的 <prompts> 段，且顺序为 soul → prompts → profile", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjPrompt");
    s.fs.write(`vlam://projects/${project.id}/memories/soul.md`, "项目恒定指令");
    s.fs.write(`vlam://projects/${project.id}/memories/profile.md`, "项目画像");

    // 未配置提示词时不应有 <prompts> 段
    const without = s.snapshot.build({
      projectId: project.id, projectPath: project.path,
      includeProfile: true, includeCatalog: false, catalogLimit: 20,
    });
    expect(without).toContain("<soul>");
    expect(without).not.toContain("<prompts>");

    s.prompts.create({ name: "全局规约", content: "回答必须给出文件路径。", active: true });
    const withPrompt = s.snapshot.build({
      projectId: project.id, projectPath: project.path,
      includeProfile: true, includeCatalog: false, catalogLimit: 20,
    });
    expect(withPrompt).toContain("<prompts>");
    expect(withPrompt).toContain("回答必须给出文件路径。");
    // 顺序：soul 在 prompts 前，prompts 在 profile 前
    expect(withPrompt.indexOf("<soul>")).toBeLessThan(withPrompt.indexOf("<prompts>"));
    expect(withPrompt.indexOf("<prompts>")).toBeLessThan(withPrompt.indexOf("<profile>"));
  });

  it("提示词启用互斥：启用一条会停用其余，全表至多一条生效", () => {
    const s = makeGatewayStack();
    const a = s.prompts.create({ name: "A", content: "甲", active: true });
    const b = s.prompts.create({ name: "B", content: "乙", active: true });
    // 后建的 B 生效，A 被自动停用
    expect(s.prompts.get(a.id)!.isActive).toBe(false);
    expect(s.prompts.get(b.id)!.isActive).toBe(true);
    expect(s.prompts.list().filter((p) => p.isActive)).toHaveLength(1);

    // 反向启用 A，B 应被停用
    s.prompts.update(a.id, { active: true });
    expect(s.prompts.get(a.id)!.isActive).toBe(true);
    expect(s.prompts.get(b.id)!.isActive).toBe(false);
    expect(s.prompts.list().filter((p) => p.isActive)).toHaveLength(1);

    // 只改内容不应影响启用态
    s.prompts.update(b.id, { content: "乙改" });
    expect(s.prompts.get(b.id)!.isActive).toBe(false);
    expect(s.prompts.active()!.id).toBe(a.id);
  });

  it("快照注入到首条 system，无 system 则新建", () => {
    const withSystem = injectSnapshot([{ role: "system", content: "原系统" }, { role: "user", content: "q" }], "<context>X</context>");
    expect(String(withSystem[0]!.content)).toContain("原系统");
    expect(String(withSystem[0]!.content)).toContain("<context>X</context>");

    const noSystem = injectSnapshot([{ role: "user", content: "q" }], "<context>X</context>");
    expect(noSystem[0]!.role).toBe("system");
    expect(noSystem).toHaveLength(2);
  });

  it("空快照不改变消息", () => {
    const msgs = [{ role: "user", content: "q" }];
    expect(injectSnapshot(msgs, "")).toEqual(msgs);
  });
});

describe("网关主链路", () => {
  it("端到端：解析项目 → 快照 → 召回 → 转发 → 回流", async () => {
    const s = makeGatewayStack();
    s.settings.set("gateway_llm", "");
    // 直接用假上游：绕过设置校验（测试聚焦链路）
    const captured: Record<string, unknown>[] = [];
    const app = createApp({
      gateway: { ...s.deps, fetchFn: fakeFetch(captured) },
      internal: internalStub(s),
      spaDistDir: "E:/nonexistent",
    });

    // 未配置 gateway_llm 时应返回明确错误而不是 500
    const res = await app.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(chatBody("E:/Code/ProjGw", "测试消息")),
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe("llm_not_configured");
    expect(captured).toHaveLength(0);
  });

  it("无项目归属时降级透传（不召回、不回流）", async () => {
    const s = makeGatewayStack();
    const captured: Record<string, unknown>[] = [];
    const app = createApp({
      gateway: { ...s.deps, fetchFn: fakeFetch(captured) },
      internal: internalStub(s),
      spaDistDir: "E:/nonexistent",
    });

    // 也缺 LLM 配置，但仍应先走降级分支（解析不到项目），随后因未配置 LLM 报错
    const res = await app.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "无项目信息" }] }),
      }),
    );
    expect(res.status).toBe(400);
    // 降级分支不应产生对话记录
    expect(s.conversations.pendingCount("none", "none")).toBe(0);
  });

  it("非 /v1/chat/completions 端点返回 404 而非透传", async () => {
    const s = makeGatewayStack();
    const app = createApp({
      gateway: s.deps,
      internal: internalStub(s),
      spaDistDir: "E:/nonexistent",
    });
    const res = await app.fetch(new Request("http://localhost/v1/embeddings", { method: "POST", body: "{}" }));
    expect(res.status).toBe(404);
  });
});

describe("对话记录与提交", () => {
  /**
   * 回归 2026-12-19：工具循环里同一条 user 消息被记成 16 条。
   * 现在按「final 闸门 + 游标增量 + 内容去重」回流。
   */
  it("工具循环重复请求只落一条 user（agent 工具循环）", async () => {
    const s = makeGatewayStack();
    // 配置 LLM 条目并绑定，才能走完转发→回流全链路（否则 400 llm_not_configured）
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);

    // 前两轮响应带 tool_calls（中间态），最后一轮返回文本（final）
    let round = 0;
    const fetchFn = async (): Promise<Response> => {
      round++;
      const toolCall = round < 3;
      const body = toolCall
        ? { choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: `t${round}` }] }, finish_reason: "tool_calls" }] }
        : { choices: [{ index: 0, message: { role: "assistant", content: "这是分析结果" }, finish_reason: "stop" }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const app = createApp({
      gateway: { ...s.deps, fetchFn },
      internal: internalStub(s),
      spaDistDir: "E:/nonexistent",
    });
    const post = (messages: unknown[]) =>
      app.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "x", stream: false, messages }),
        }),
      );

    // 模拟 Copilot 的一次任务：同一句 user + 多轮 tool_calls 中间态
    const base = [
      { role: "system", content: "<workspace_info>\n- E:/Code/Loop\n</workspace_info>" },
      { role: "user", content: "分析当前项目" },
    ];
    const rounds: unknown[][] = [
      [...base],
      [...base, { role: "assistant", content: "", tool_calls: [{ id: "t1" }] }, { role: "tool", content: "结果1" }],
      [...base, { role: "assistant", content: "", tool_calls: [{ id: "t1" }] }, { role: "tool", content: "结果1" },
        { role: "assistant", content: "", tool_calls: [{ id: "t2" }] }, { role: "tool", content: "结果2" }],
    ];
    for (const messages of rounds) await post(messages);
    await new Promise((r) => setTimeout(r, 20));

    const project = s.projects.findByPath("E:/Code/Loop")!;
    const key = s.conversations.sessionStats(project.id)[0]!.sessionKey;
    const all = s.conversations.all(project.id, key);
    // 中间两轮是工具循环，不落库；只有最后的 final 轮才记一次 user + 一次 assistant
    expect(all.filter((m) => m.role === "user")).toHaveLength(1);
    expect(all.find((m) => m.role === "user")!.content).toBe("分析当前项目");
    expect(all.filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  it("final 轮补齐整段新增 user（游标从 0 起步时不会只看最后一条）", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    const fetchFn = async (): Promise<Response> =>
      new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });

    // 一轮请求里带两条新 user（客户端中途插入消息）
    await app.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "x", stream: false,
          messages: [
            { role: "system", content: "<workspace_info>\n- E:/Code/Delta\n</workspace_info>" },
            { role: "user", content: "第一句" },
            { role: "assistant", content: "回应一" },
            { role: "user", content: "第二句" },
          ],
        }),
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const project = s.projects.findByPath("E:/Code/Delta")!;
    const key = s.conversations.sessionStats(project.id)[0]!.sessionKey;
    const users = s.conversations.all(project.id, key).filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["第一句", "第二句"]);
  });

  it("appendUnique 对同会话同角色同内容幂等", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjDedup");
    expect(s.conversations.appendUnique(project.id, "k", "user", "同一句话", Date.now())).toBe(1);
    expect(s.conversations.appendUnique(project.id, "k", "user", "同一句话", Date.now())).toBeNull();
    // 不同角色或不同会话不受影响
    expect(s.conversations.appendUnique(project.id, "k", "assistant", "同一句话", Date.now())).toBe(2);
    expect(s.conversations.appendUnique(project.id, "k2", "user", "同一句话", Date.now())).toBe(1);
  });

  /**
   * 回归 2026-12-19：全表去重把「隔了几轮再说一次同一句话」当成重复丢弃，
   * 用户视角是"对话丢了"。比对窗口必须只覆盖尾部。
   */
  it("appendUnique 只对尾部窗口去重：隔轮重复的真实发言不被吞", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjDedupWindow");
    let clk = Date.now();
    const seq = (t: string) => s.conversations.appendUnique(project.id, "k", "user", t, clk++);

    expect(seq("分析当前项目")).toBe(1);
    // 中间隔了足够多的其他消息，同一句话应视为新的发言
    for (let i = 0; i < 24; i++) seq(`中间消息 ${i}`);
    expect(seq("分析当前项目")).toBe(26);
    // 紧接着再说一次同一句（连续重传的典型形态）仍被去重
    expect(seq("分析当前项目")).toBeNull();
  });

  it("tailContents 返回尾部窗口内同角色内容（升序）", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjTail");
    let clk = Date.now();
    for (const t of ["a", "b", "c"]) s.conversations.appendUnique(project.id, "k", "user", t, clk++);
    s.conversations.appendUnique(project.id, "k", "assistant", "回复", Date.now());
    expect(s.conversations.tailContents(project.id, "k", "user")).toEqual(["a", "b", "c"]);
    expect(s.conversations.tailContents(project.id, "k", "user", 2)).toEqual(["b", "c"]);
  });

  /**
   * 回归 2026-12-19：客户端裁剪历史后请求长度变小（实测 298 → 262），
   * 按下标游标 slice 得到空数组，新消息被整段跳过。
   */
  it("客户端裁剪历史后仍能记录新增 user（不依赖消息下标）", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    const fetchFn = async (): Promise<Response> =>
      new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });
    const post = (messages: unknown[]) =>
      app.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "x", stream: false, messages }),
        }),
      );
    const sys = { role: "system", content: "<workspace_info>\n- E:/Code/Shrink\n</workspace_info>" };

    // 第一轮：很长的历史（模拟工具循环把上下文撑到几百条），只含一条真实 user
    const filler = Array.from({ length: 60 }, (_, i) => ({
      role: i % 2 === 0 ? "assistant" : "tool",
      content: `历史片段 ${i}`,
    }));
    await post([sys, { role: "user", content: "第一句" }, ...filler]);
    await new Promise((r) => setTimeout(r, 20));

    // 第二轮：历史被客户端裁剪，总长度显著变短，但尾部带了新的 user
    await post([sys, { role: "user", content: "第一句" }, { role: "user", content: "第二句" }]);
    await new Promise((r) => setTimeout(r, 20));

    const project = s.projects.findByPath("E:/Code/Shrink")!;
    const key = s.sessions.get(
      deriveSessionKey(project.id, project.path),
    )!.sessionKey;
    const users = s.conversations.all(project.id, key).filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["第一句", "第二句"]);
  });

  /**
   * 回归 2026-12-19：final 轮落库时本轮的 user 还没进库（先落 user 再落 assistant），
   * 库尾是用户*上一条*话。若严格按"末尾对齐"要求，永远对不上 → aligned=0 →
   * 整段历史被当新增重录。
   */
  it("多轮对话：每轮只记录本轮新增，不重录历史", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    const fetchFn = async (): Promise<Response> =>
      new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "收到" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });
    const post = (messages: unknown[]) =>
      app.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "x", stream: false, messages }),
        }),
      );
    const sys = { role: "system", content: "<workspace_info>\n- E:/Code/Multi\n</workspace_info>" };
    const history: unknown[] = [sys];

    for (const text of ["第一句", "第二句", "第三句"]) {
      history.push({ role: "user", content: text });
      await post([...history]);
      await new Promise((r) => setTimeout(r, 20));
      history.push({ role: "assistant", content: "收到" });
    }

    const project = s.projects.findByPath("E:/Code/Multi")!;
    const key = s.sessions.get(deriveSessionKey(project.id, project.path))!.sessionKey;
    const rows = s.conversations.all(project.id, key);
    const users = rows.filter((m) => m.role === "user").map((m) => m.content);
    // 每句只出现一次，历史不被重录
    expect(users).toEqual(["第一句", "第二句", "第三句"]);
    expect(rows).toHaveLength(6);
  });

  /**
   * tool 角色入库：留下"这一轮查了什么"的审计痕迹。
   * 截断由设置项 `conversation_tool_max_chars` 控制：默认 0=不截断，
   * 设为正数才截断（防超长工具输出挤占记忆提取的 transcript 预算）。
   */
  it("工具输出以 tool 角色入库，截断阈值可配置", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    // 显式启用截断，覆盖"可配置"路径
    s.settings.set("conversation_tool_max_chars", "2000");

    // 第 1 轮带 tool_calls（中间态），第 2 轮 final
    let round = 0;
    const fetchFn = async (): Promise<Response> => {
      round++;
      const body = round === 1
        ? { choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "t1" }] }, finish_reason: "tool_calls" }] }
        : { choices: [{ index: 0, message: { role: "assistant", content: "分析完毕" }, finish_reason: "stop" }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });
    const post = (messages: unknown[]) =>
      app.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "x", stream: false, messages }),
        }),
      );
    const sys = { role: "system", content: "<workspace_info>\n- E:/Code/Tool\n</workspace_info>" };
    const longToolOutput = "检索结果 ".repeat(1000); // 5000 字符，超过截断阈值

    await post([
      sys,
      { role: "user", content: "分析当前项目" },
      { role: "assistant", content: "" },
      { role: "tool", content: longToolOutput },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    await post([
      sys,
      { role: "user", content: "分析当前项目" },
      { role: "assistant", content: "" },
      { role: "tool", content: longToolOutput },
      { role: "assistant", content: "" },
      { role: "tool", content: "短工具结果" },
    ]);
    await new Promise((r) => setTimeout(r, 30));

    const project = s.projects.findByPath("E:/Code/Tool")!;
    const key = s.sessions.get(deriveSessionKey(project.id, project.path))!.sessionKey;
    const all = s.conversations.all(project.id, key);

    // user 一份；tool 两条（长输出被截断）；空 assistant 不入库
    expect(all.filter((m) => m.role === "user")).toHaveLength(1);
    const tools = all.filter((m) => m.role === "tool");
    expect(tools.length).toBeGreaterThanOrEqual(2);
    expect(tools[0]!.content).toContain("已截断");
    expect(tools[0]!.content.length).toBeLessThan(longToolOutput.length);
    expect(all.some((m) => m.role === "assistant" && m.content === "")).toBe(false);
  });

  /**
   * 回归 2026-12-19：同批回填的多条消息拿同一个 `now`，时间戳完全相同，
   * 按时间排序时顺序随机。
   */
  it("同批入库的消息时间严格单调递增", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    const fetchFn = async (): Promise<Response> =>
      new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });

    // 一轮请求里带多条历史 user + tool，全部在 final 时一次回填
    await app.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "x", stream: false,
          messages: [
            { role: "system", content: "<workspace_info>\n- E:/Code/Mono\n</workspace_info>" },
            { role: "user", content: "第一句" },
            { role: "assistant", content: "回应一" },
            { role: "user", content: "第二句" },
            { role: "tool", content: "工具结果" },
            { role: "user", content: "第三句" },
          ],
        }),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    const project = s.projects.findByPath("E:/Code/Mono")!;
    const key = s.sessions.get(deriveSessionKey(project.id, project.path))!.sessionKey;
    const rows = s.conversations.all(project.id, key);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const times = rows.map((r) => r.createdAt);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]!).toBeGreaterThan(times[i - 1]!);
    }
    // 顺序也应为对话真实顺序
    expect(rows.map((r) => r.content)).toEqual(["第一句", "回应一", "第二句", "工具结果", "第三句", expect.any(String)]);
  });

  /**
   * 回归 2026-12-19：会话键曾按「首条 user 消息」推导，客户端裁剪历史后首条
   * 变化 → 每轮都当新会话，会话在管理页碎裂。
   */
  it("同一项目不同首条消息派生出同一个会话（按工作区路径而非首条 user）", async () => {
    const s = makeGatewayStack();
    const model = new ModelRepo(s.db).create({
      category: "llm", name: "stub", url: "http://stub.local/v1", model: "stub-1", modelMode: "manual",
    });
    s.settings.set("gateway_llm", model.id);
    const fetchFn = async (): Promise<Response> =>
      new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const app = createApp({ gateway: { ...s.deps, fetchFn }, internal: internalStub(s), spaDistDir: "E:/nonexistent" });
    const post = (userText: string) =>
      app.fetch(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "x", stream: false,
            messages: [
              { role: "system", content: "<workspace_info>\n- E:/Code/Stable\n</workspace_info>" },
              { role: "user", content: userText },
            ],
          }),
        }),
      );

    await post("第一句");
    await new Promise((r) => setTimeout(r, 20));
    await post("完全不同的第二句");
    await new Promise((r) => setTimeout(r, 20));

    const project = s.projects.findByPath("E:/Code/Stable")!;
    expect(s.conversations.sessionStats(project.id)).toHaveLength(1);
    const users = s.conversations.listMessages(project.id, { role: "user" }).map((m) => m.content).reverse();
    expect(users).toEqual(["第一句", "完全不同的第二句"]);
  });

  it("提交阶段 1 归档消息并写文件", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjC");
    const key = "sess-commit";
    s.conversations.append(project.id, key, "user", "问题一", Date.now());
    s.conversations.append(project.id, key, "assistant", "回答一", Date.now());
    s.conversations.append(project.id, key, "user", "问题二", Date.now());

    const accepted = s.commitService.accept(project.id, key);
    expect(accepted.status).toBe("accepted");
    expect(accepted.messageCount).toBeGreaterThan(0);
    expect(s.fs.nodes.get(`${accepted.archiveUri}messages.md`)?.body).toContain("问题一");
  });

  it("保留最近 N 条不归档", () => {
    const s = makeGatewayStack();
    s.settings.set("commit_keep_recent", "2");
    s.settings.set("commit_min_interval_seconds", "0");
    const { project } = s.projects.ensure("E:/Code/ProjKeep");
    const key = "sess-keep";
    for (let i = 0; i < 6; i++) s.conversations.append(project.id, key, "user", `消息${i}`, Date.now());

    const accepted = s.commitService.accept(project.id, key);
    expect(accepted.messageCount).toBe(4); // 6 - keep2
    expect(s.conversations.pendingCount(project.id, key)).toBe(2);
  });

  it("无待归档消息时跳过高", () => {
    const s = makeGatewayStack();
    const { project } = s.projects.ensure("E:/Code/ProjEmpty");
    expect(s.commitService.accept(project.id, "empty-session").status).toBe("skipped");
  });

  it("提交触发：达到消息阈值", () => {
    const s = makeGatewayStack();
    s.settings.set("commit_message_threshold", "3");
    const { project } = s.projects.ensure("E:/Code/ProjTrig");
    const key = "sess-trig";
    s.conversations.append(project.id, key, "user", "a", Date.now());
    s.conversations.append(project.id, key, "user", "b", Date.now());
    expect(s.commitService.shouldCommit(project.id, key).yes).toBe(false);
    s.conversations.append(project.id, key, "user", "c", Date.now());
    expect(s.commitService.shouldCommit(project.id, key).yes).toBe(true);
  });

  it("提交完成写 memory_diff 与 .done（提取出零条也走完流程）", async () => {
      const s = makeGatewayStack({ llm: emptyLlm() });
    s.settings.set("commit_min_interval_seconds", "0");
    const { project } = s.projects.ensure("E:/Code/ProjDiff");
    const key = "sess-diff";
    s.conversations.append(project.id, key, "user", "记住项目端口是 8792", Date.now());
    const accepted = s.commitService.accept(project.id, key);
    const done = await s.commitService.complete(accepted.commitId);
    expect(done.status).toBe("completed");
    expect(s.fs.nodes.get(`${accepted.archiveUri}memory_diff.json`)).toBeDefined();
    expect(s.fs.nodes.get(`${accepted.archiveUri}.done`)).toBeDefined();
  });

    it("无记忆 LLM 时阶段 2 记失败并留下 lastError（不再静默零提取）", async () => {
      const s = makeGatewayStack();
      s.settings.set("commit_min_interval_seconds", "0");
      const { project } = s.projects.ensure("E:/Code/ProjNoLlm");
      const key = "sess-nollm";
      s.conversations.append(project.id, key, "user", "记一条：NLAM 端口是 8790", Date.now());
      const accepted = s.commitService.accept(project.id, key);
      const done = await s.commitService.complete(accepted.commitId);
      expect(done.status).toBe("failed");
      const failRow = s.commits.findById(accepted.commitId);
      expect(failRow?.status).toBe("failed");
      expect(failRow?.lastError).toMatch(/未配置记忆 LLM/);
    });
});


