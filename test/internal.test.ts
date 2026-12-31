import { describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { ensureFtsTable } from "../src/db/fts.js";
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
import { ConversationRepo } from "../src/memory/conversation-repo.js";
import { CommitRepo } from "../src/memory/commit-repo.js";
import { createInternalRouter, type InternalDeps } from "../src/api/internal.js";
import { createMcpRouter, type InternalCaller } from "../src/mcp/server.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";

/**
 * MCP 工具的项目归属解析。
 *
 * 回归背景：`needsProject` 要求 project_path，但 tool-defs.ts 的 inputSchema
 * 从未声明它——客户端按 schema 填参，于是检索与写入族工具必然报
 * 「无法解析 project_path」。这里同时守住**声明与判定的一致性**。
 */

/** 恒需要项目归属（默认作用域由 projectId 拼出，无替代入参）。 */
const ALWAYS_PROJECT = ["search", "remember", "add_resource", "add_skill", "session_history", "list_db_connections", "sql_query"];
/** 可用 uri / target_uri 自带作用域，缺省时才退到项目根。 */
const URI_SCOPED = ["find", "grep", "glob", "ls", "tree"];

function makeStack() {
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

  const deps: InternalDeps = {
    projects,
    fs,
    settings,
    retriever,
    recaller,
    commits: new CommitRepo(h.raw),
    conversations: new ConversationRepo(h.raw),
    sql: {
      listConnections: () => [],
      queryByProject: async () => ({ ok: true, rows: [] }),
    } as never,
    planner: null,
    arbiter: null,
  };
  return { deps, projects, fs };
}

async function call(deps: InternalDeps, name: string, args: Record<string, unknown>) {
  const app = createInternalRouter(deps);
  const res = await app.fetch(
    new Request(`http://x/tools/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    }),
  );
  return (await res.json()) as { ok: boolean; data?: unknown; error?: { code: string; message: string } };
}

/** 每个工具的最小合法入参（不含 project_path）。 */
function minimalArgs(name: string, projectId: string | null): Record<string, unknown> {
  const uri = projectId ? `vlam://projects/${projectId}/memories/` : null;
  switch (name) {
    case "search":
      return { query: "构建命令" };
    case "find":
      return { query: "构建命令", ...(uri ? { target_uri: uri } : {}) };
    case "grep":
    case "glob":
      return { pattern: "x", ...(uri ? { uri } : {}) };
    case "ls":
    case "tree":
      return uri ? { uri } : {};
    case "remember":
      return { content: "一条探针记忆" };
    case "add_resource":
      return { name: "probe", content: "x" };
    case "add_skill":
      return { name: "probe", content: "x" };
    case "session_history":
      return {};
    case "list_db_connections":
      return {};
    case "sql_query":
      return { conn: "main", sql: "SELECT 1" };
    default:
      return {};
  }
}

describe("project_path 的 schema 声明", () => {
  it("所有项目作用域工具都声明了 project_path", () => {
    for (const name of [...ALWAYS_PROJECT, ...URI_SCOPED]) {
      const def = TOOL_DEFS.find((t) => t.name === name);
      expect(def, `缺少工具定义 ${name}`).toBeTruthy();
      const props = (def!.schema as { properties: Record<string, unknown> }).properties;
      expect(props["project_path"], `${name} 未声明 project_path`).toBeTruthy();
    }
  });

  it("恒需要项目归属的工具把 project_path 列为 required", () => {
    for (const name of ALWAYS_PROJECT) {
      const def = TOOL_DEFS.find((t) => t.name === name)!;
      const required = (def.schema as { required: string[] }).required;
      expect(required, `${name} 的 project_path 应为必填`).toContain("project_path");
    }
  });

  it("URI 作用域工具的 project_path 保持可选（传了 uri 就能用）", () => {
    for (const name of URI_SCOPED) {
      const def = TOOL_DEFS.find((t) => t.name === name)!;
      const required = (def.schema as { required: string[] }).required;
      expect(required, `${name} 的 project_path 不应是必填`).not.toContain("project_path");
    }
  });

  it("纯 URI 寻址的工具不声明 project_path", () => {
    for (const name of ["read", "download", "write", "edit", "rm", "mv"]) {
      const def = TOOL_DEFS.find((t) => t.name === name)!;
      const props = (def.schema as { properties: Record<string, unknown> }).properties;
      expect(props["project_path"], `${name} 不该要求 project_path`).toBeUndefined();
    }
  });
});

describe("项目归属解析", () => {
  it("已登记路径（大小写/分隔符差异）能解析出来", async () => {
    const { deps, projects, fs } = makeStack();
    const { project } = projects.ensure("E:/Code/ProjA");
    fs.mkdir(`vlam://projects/${project.id}/memories/`);

    const r = await call(deps, "search", { ...minimalArgs("search", null), project_path: "e:\\code\\projA\\" });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
  });

  it("恒需要的工具缺 project_path 时报 project_required，且文案列出已登记路径", async () => {
    const { deps, projects } = makeStack();
    projects.ensure("E:/Code/ProjA");
    for (const name of ALWAYS_PROJECT) {
      const r = await call(deps, name, minimalArgs(name, null));
      expect(r.ok, `${name} 应被拦截`).toBe(false);
      expect(r.error?.code, name).toBe("project_required");
      expect(r.error?.message, name).toContain("缺少 project_path");
      expect(r.error?.message, name).toContain("e:/code/proja");
    }
  });

  it("未登记路径的报错带上原值，便于模型自纠", async () => {
    const { deps, projects } = makeStack();
    projects.ensure("E:/Code/ProjA");
    const r = await call(deps, "search", { ...minimalArgs("search", null), project_path: "E:/Code/Nope" });
    expect(r.ok).toBe(false);
    expect(r.error?.message).toContain("E:/Code/Nope");
    expect(r.error?.message).toContain("未登记");
  });

  it("URI 作用域工具：给了 uri 就不需要 project_path", async () => {
    const { deps, projects, fs } = makeStack();
    const { project } = projects.ensure("E:/Code/ProjA");
    fs.mkdir(`vlam://projects/${project.id}/memories/`);
    fs.write(`vlam://projects/${project.id}/memories/a.md`, "构建命令是 pnpm build:web");

    for (const name of URI_SCOPED) {
      const r = await call(deps, name, minimalArgs(name, project.id));
      expect(r.ok, `${name}: ${JSON.stringify(r.error)}`).toBe(true);
    }
  });

  it("URI 作用域工具：不给 uri 也不给 project_path 时报错，而不是静默落到空作用域", async () => {
    const { deps } = makeStack();
    for (const name of URI_SCOPED) {
      const r = await call(deps, name, minimalArgs(name, null));
      expect(r.ok, `${name} 应被拦截`).toBe(false);
      expect(r.error?.code, name).toBe("project_required");
    }
  });

  it("find 只给 context_type 时仍需项目归属（要拼项目目录）", async () => {
    const { deps } = makeStack();
    const r = await call(deps, "find", { query: "x", context_type: "memory" });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("project_required");
  });

  it("read 按 URI 自带作用域寻址，无需 project_path", async () => {
    const { deps, projects, fs } = makeStack();
    const { project } = projects.ensure("E:/Code/ProjA");
    fs.write(`vlam://projects/${project.id}/memories/note.md`, "内容正文");

    const r = await call(deps, "read", { uri: `vlam://projects/${project.id}/memories/note.md` });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data)).toContain("内容正文");
  });
});

describe("MCP 层 project_path 兜底", () => {
  /** 走完整 MCP 协议栈：断言参数确实被注入并透到内部端点。 */
  async function callTool(headers: Record<string, string>, args: Record<string, unknown>) {
    const seen: Record<string, unknown>[] = [];
    const caller: InternalCaller = async (_endpoint, params) => {
      seen.push(params);
      return { ok: true, data: { echo: params } };
    };
    const mcp = createMcpRouter(caller);
    const res = await mcp.fetch(
      new Request("http://x/", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: args } }),
      }),
    );
    const body = (await res.json()) as { result?: { content: { text: string }[] } };
    return { sent: seen[0] ?? {}, text: body.result?.content?.[0]?.text ?? "" };
  };

  it("请求头 x-project-path 在参数缺失时兜底注入", async () => {
    const { sent } = await callTool({ "x-project-path": "E:/Code/ProjA" }, { query: "构建命令" });
    expect(sent["project_path"]).toBe("E:/Code/ProjA");
  });

  it("显式参数优先于请求头", async () => {
    const { sent } = await callTool({ "x-project-path": "E:/Code/ProjA" }, { query: "q", project_path: "E:/Code/ProjB" });
    expect(sent["project_path"]).toBe("E:/Code/ProjB");
  });

  it("两者都没有时不伪造参数（交由内部端点判定，避免凭空落进空作用域）", async () => {
    const { sent, text } = await callTool({}, { query: "q" });
    expect("project_path" in sent).toBe(false);
    expect(text).toContain('"query": "q"');
  });
});
