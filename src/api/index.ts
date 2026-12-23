import { Hono } from "hono";
import type { Context } from "hono";
import type { FsService } from "../fs/service.js";
import { GLOBAL_ROOT, projectRoot } from "../fs/service.js";
import type { ProjectRepo } from "../projects/repo.js";
import { DbConnRepo, isValidDbType, type DbType } from "../projects/db-connections.js";
import type { SettingsService } from "../settings/service.js";
import { SETTING_GROUPS } from "../settings/registry.js";
import type { ModelRepo } from "../models/repo.js";
import { normalizeModels } from "../models/repo.js";
import type { ModelCategory } from "../models/repo.js";
import type { DenoiseRepo } from "../denoise/repo.js";
import type { Retriever } from "../retrieve/retriever.js";
import type { RecallPipeline } from "../memory/recall.js";
import type { CommitRepo } from "../memory/commit-repo.js";
import type { ConversationRepo } from "../memory/conversation-repo.js";
import type { CommitService } from "../memory/commit-service.js";
import type { ProfileRefiner } from "../memory/profile-refiner.js";
import type { PromptRepo } from "../prompts/repo.js";
import { createLogger } from "../infra/logger.js";
import { TOOL_DEFS } from "../mcp/tool-defs.js";
import { SEARCH_FAMILY, SEARCH_FAMILY_LIMIT } from "../mcp/server.js";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { logsDir } from "../infra/paths.js";

const log = createLogger("api");

export interface ApiDeps {
  projects: ProjectRepo;
  conns: DbConnRepo;
  fs: FsService;
  settings: SettingsService;
  models: ModelRepo;
  denoise: DenoiseRepo;
  retriever: Retriever;
  recaller: RecallPipeline;
  commits: CommitRepo;
  conversations: ConversationRepo;
  commitService: CommitService;
  prompts: PromptRepo;
  /** 画像凝练（可选：缺省时 /api/profile/refine 返回 503）。 */
  profileRefiner?: ProfileRefiner;
}

/**
 * 管理 API（/api/*）。
 *
 * 分组与前端视图一一对应：系统（健康/统计）、设置、模型、项目、FS、会话、除噪、日志。
 * 约定：全部 JSON，错误统一 `{ error: { code, message } }`，与 MCP 面共用一个错误形状。
 */
export function createApiRouter(deps: ApiDeps): Hono {
  const api = new Hono();

  const fail = (c: Context, status = 400, message = "请求无效") =>
    c.json({ error: { code: "bad_request", message } }, status as 400);

  const wrap = (fn: () => unknown) => {
    try {
      return fn();
    } catch (e) {
      return { error: { code: "failed", message: String(e) } };
    }
  };

  // ── 设置 ──
  api.get("/settings", (c) =>
    c.json({
      groups: SETTING_GROUPS,
      items: deps.settings.listAll(),
    }),
  );

  api.put("/settings/:key", async (c) => {
    const key = c.req.param("key");
    const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
    if (!body || body.value === undefined) return fail(c, 400, "缺少 value");
    try {
      const entry = deps.settings.set(key, String(body.value));
      return c.json({ ok: true, entry });
    } catch (e) {
      return fail(c, 400, String(e));
    }
  });

  // ── 模型 ──
  const isCategory = (v: string): v is ModelCategory => v === "llm" || v === "embedding" || v === "rerank";

  api.get("/models", (c) => {
    const category = c.req.query("category") ?? "";
    const keyword = c.req.query("keyword");
    const models = deps.models.list(isCategory(category) ? category : undefined, keyword || undefined);
    // inUse 供前端禁用删除：被设置项引用的条目可编辑（下次调用即生效）但不可删（防悬挂引用）。
    return c.json({ models: models.map((m) => ({ ...m, inUse: deps.settings.modelUsage(m.id).length > 0 })) });
  });

  api.post("/models", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    const name = String(body["name"] ?? "").trim();
    const category = String(body["category"] ?? "");
    const url = String(body["url"] ?? "").trim();
    const models = normalizeModels(body["models"]);
    // 未显式给清单时，用单模型字段兜底（兼容只填一个模型的简单用法）
    const list = models.length ? models : normalizeModels([body["model"]]);
    if (!name || !url || !list.length || !isCategory(category)) {
      return fail(c, 400, "name / url / 模型 必填，category 需为 llm / embedding / rerank");
    }
    const created = deps.models.create({
      name,
      category,
      url,
      key: String(body["key"] ?? ""),
      model: String(body["model"] ?? "").trim() || list[0],
      models: list,
      modelMode: body["modelMode"] === "manual" ? "manual" : "auto",
      provider: body["provider"] === "openai" ? "openai" : "dashscope",
    });
    return c.json({ ok: true, model: created });
  });

  api.put("/models/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    /**
     * 部分更新：只把请求体里**实际出现**的字段放进 patch。
     *
     * 不能写成 `name: body.name === undefined ? undefined : String(body.name)` 再整体传入——
     * ModelRepo.update 用 `{...existing, ...input}` 合并，显式的 undefined 键会覆盖掉
     * 已有值，落到 SQL 就是 NULL（NOT NULL 约束报错）。只挑出现的键即可。
     */
    const patch: Record<string, unknown> = {};
    const strKeys = ["name", "url", "key", "model"] as const;
    for (const k of strKeys) {
      const v = body[k];
      if (v !== undefined && v !== null) patch[k] = String(v);
    }
    if (body["models"] !== undefined) patch["models"] = normalizeModels(body["models"]);
    if (body["modelMode"] !== undefined) patch["modelMode"] = body["modelMode"] === "manual" ? "manual" : "auto";
    if (body["provider"] !== undefined) patch["provider"] = body["provider"] === "openai" ? "openai" : "dashscope";
    try {
      const updated = deps.models.update(id, patch);
      if (!updated) return fail(c, 404, "模型不存在");
      return c.json({ ok: true, model: updated });
    } catch (e) {
      return fail(c, 400, String(e));
    }
  });

  api.delete("/models/:id", (c) => {
    const id = c.req.param("id");
    const usage = deps.settings.modelUsage(id);
    if (usage.length) return fail(c, 400, `该模型仍被设置项引用：${usage.join("、")}`);
    deps.models.delete(id);
    return c.json({ ok: true });
  });

  /**
   * 读取提供商的可用模型清单（GET {url}/models）。
   *
   * 由后端代理的原因：浏览器直连会撞 CORS，而提供商普遍不放行任意源。
   * 未保存的条目也能试拉（前端传 url/key），失败不报 5xx——转手工输入即可。
   */
  api.post("/models/fetch-list", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: string; key?: string } | null;
    const base = String(body?.url ?? "").trim().replace(/\/+$/, "");
    if (!base) return fail(c, 400, "缺少 url");
    const key = String(body?.key ?? "");
    try {
      const res = await fetch(`${base}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return fail(c, 400, `提供商返回 HTTP ${res.status}`);
      const json = (await res.json().catch(() => null)) as { data?: { id?: string }[] } | null;
      const models = (json?.data ?? [])
        .map((m) => String(m?.id ?? "").trim())
        .filter(Boolean);
      return c.json({ ok: true, models, count: models.length });
    } catch (e) {
      return fail(c, 400, `读取失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  // ── 项目 ──
  api.get("/projects", (c) =>
    c.json({
      projects: deps.projects.list().map((p) => ({
        ...p,
        stats: { nodes: deps.fs.nodes.count(p.id), memories: deps.fs.nodes.count(p.id, "memory") },
      })),
    }),
  );

  /**
   * 手工登记项目（免对话）。
   *
   * 存在的原因：MCP 工具要求 `project_path` 指向已登记项目（审计口径，
   * 防凭空出现无历史数据）。但用户可能想先通过 MCP 写入记忆再开始对话，
   * 因此需要一个不依赖网关的登记入口。
   */
  api.post("/projects", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { path?: string } | null;
    const raw = body?.path?.trim() ?? "";
    if (!raw) return fail(c, 400, "缺少 path");
    const { project, created } = deps.projects.ensure(raw);
    ensureSkeleton(deps.fs, project.id);
    return c.json({ ok: true, created, project });
  });

  /** 手工登记也补齐标准目录骨架（与网关侧一致，幂等）。 */
  function ensureSkeleton(fs: FsService, projectId: string): void {
    const root = projectRoot(projectId);
    fs.mkdir(root);
    for (const kind of ["memories", "resources", "skills", "sessions"] as const) fs.mkdir(`${root}${kind}/`);
  }

  /**
   * 改名 / 换目录。
   *
   * 换目录不会丢上下文：URI 以 project_id 为路径段，记忆/会话/画像与磁盘路径无关，
   * 改路径只是让新路径后续命中原项目。新路径被其它项目占用时拒绝（否则两个项目
   * 会争抢同一路径的会话）。
   */
  api.put("/projects/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { name?: string; path?: string } | null;
    if (!body) return fail(c, 400, "请求体无效");
    try {
      const updated = deps.projects.update(c.req.param("id"), {
        name: body.name === undefined ? undefined : String(body.name),
        path: body.path === undefined ? undefined : String(body.path),
      });
      if (!updated) return fail(c, 404, "项目不存在");
      return c.json({ ok: true, project: updated });
    } catch (e) {
      return fail(c, 400, String(e instanceof Error ? e.message : e));
    }
  });

  /**
   * 软删项目：项目行与其整棵 vlam:// 子树一并软删（可恢复）。
   * 不物理删除，是因为误删项目会连带上千条记忆，恢复成本远高于保留软删标记。
   */
  api.delete("/projects/:id", (c) => {
    const id = c.req.param("id");
    const project = deps.projects.findById(id);
    if (!project) return fail(c, 404, "项目不存在");
    const removed = deps.fs.remove(projectRoot(id), true).removed;
    deps.projects.softDelete(id);
    return c.json({ ok: true, removed });
  });

  api.get("/projects/:id/connections", (c) => {
    const id = c.req.param("id");
      return c.json({ connections: deps.conns.list(id) });
  });

  api.post("/projects/:id/connections", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    const dbType = String(body["dbType"] ?? "");
      if (!isValidDbType(dbType)) return fail(c, 400, "dbType 需为 sqlite/mysql/postgresql/sqlserver");
      const connectionString = String(body["connectionString"] ?? "").trim();
      if (!connectionString) return fail(c, 400, "connectionString 不能为空");
      const saved = deps.conns.save({
        id: body["id"] === undefined || body["id"] === "" ? undefined : String(body["id"]),
        projectId: id,
      name: String(body["name"] ?? "").trim(),
        dbType: dbType as DbType,
        connectionString,
    });
    return c.json({ ok: true, connection: { id: saved.id, name: saved.name, dbType: saved.dbType } });
  });

  api.delete("/projects/:id/connections/:connId", (c) => {
      if (!deps.conns.delete(c.req.param("connId"))) return fail(c, 404, "连接不存在");
    return c.json({ ok: true });
  });

  // ── 虚拟文件系统（管理端浏览/编辑） ──
  api.get("/fs", (c) => {
    const uri = c.req.query("uri") || projectRoot(deps.projects.list()[0]?.id ?? "") || GLOBAL_ROOT;
    const recursive = c.req.query("recursive") === "true";
    // dirsOnly 供文件系统页的目录树使用：一次取全部目录，前端才能准确判断
    // 「哪些目录没有子目录」（即最底层目录），若分次懒加载则无从判断。
    const directoriesOnly = c.req.query("dirsOnly") === "true";
    return c.json(wrap(() => ({ uri, entries: deps.fs.ls(uri, { recursive, directoriesOnly, limit: 500 }) })));
  });

  api.get("/fs/node", (c) => {
    const uri = c.req.query("uri");
    if (!uri) return fail(c, 400, "缺少 uri");
    const node = deps.fs.stat(uri);
    if (!node) return fail(c, 404, "节点不存在");
    return c.json({ node, pendingSummary: deps.fs.pendingSummaries() });
  });

  api.get("/fs/read", (c) => {
    const uri = c.req.query("uri");
    if (!uri) return fail(c, 400, "缺少 uri");
    const level = Number(c.req.query("level") ?? "2");
    return c.json(wrap(() => deps.fs.read(uri, (level === 0 || level === 1 ? level : 2) as 0 | 1 | 2)));
  });

  api.post("/fs/write", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { uri?: string; content?: string } | null;
    if (!body?.uri) return fail(c, 400, "缺少 uri");
    return c.json(wrap(() => deps.fs.write(body.uri!, body.content ?? "")));
  });

  api.delete("/fs", (c) => {
    const uri = c.req.query("uri");
    if (!uri) return fail(c, 400, "缺少 uri");
    return c.json(wrap(() => deps.fs.remove(uri, c.req.query("recursive") === "true")));
  });

  api.post("/fs/move", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { from?: string; to?: string } | null;
    if (!body?.from || !body.to) return fail(c, 400, "缺少 from/to");
    return c.json(wrap(() => deps.fs.move(body.from!, body.to!)));
  });

  /** 手动重建索引（队列积压或换 embedding 模型后使用）。 */
  api.post("/fs/reindex", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { uri?: string } | null;
    const base = body?.uri ?? GLOBAL_ROOT;
    const count = deps.fs.reindex(base);
    return c.json({ ok: true, queued: count, base });
  });
  // ── 记忆与画像 ──
  api.get("/memory", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return c.json({ memories: [] });
    const uri = `${projectRoot(projectId).replace(/\/+$/, "")}/memories/`;
    const entries = deps.fs.ls(uri, { recursive: true, limit: 1000 });
    return c.json({
      projectId,
      memories: entries.filter((e) => !e.isDir && !/\/(profile|soul)\.md$/.test(e.uri)),
      profile: entries.find((e) => e.uri.endsWith("/profile.md")) ?? null,
      soul: entries.find((e) => e.uri.endsWith("/soul.md")) ?? null,
    });
  });

  /**
   * 读取常驻上下文。
   *
   * profile.md / soul.md 在项目首轮提交前并不存在，此时必须返回空串而不是 404/500——
   * 前端把它当成「可编辑的空文档」，缺失是正常初始状态（旧实现直接抛错，页面报 500）。
   */
  api.get("/profile", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return c.json({ profile: "", soul: "" });
    const base = `${projectRoot(projectId).replace(/\/+$/, "")}/memories`;
    const readOrEmpty = (uri: string): string => {
      try {
        return deps.fs.read(uri, 2).text ?? "";
      } catch {
        return "";
      }
    };
    return c.json({
      profile: readOrEmpty(`${base}/profile.md`),
      soul: readOrEmpty(`${base}/soul.md`),
    });
  });

  api.put("/profile", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { projectId?: string; profile?: string; soul?: string } | null;
    const projectId = body?.projectId || deps.projects.list()[0]?.id;
    if (!projectId) return fail(c, 400, "缺少项目");
    const base = `${projectRoot(projectId).replace(/\/+$/, "")}/memories`;
    if (typeof body?.profile === "string") deps.fs.write(`${base}/profile.md`, body.profile, { meta: { kind: "profile" } });
    if (typeof body?.soul === "string") deps.fs.write(`${base}/soul.md`, body.soul, { meta: { kind: "soul" } });
    return c.json({ ok: true });
  });

  /**
   * 手工触发画像凝练。
   *
   * 自动触发在每次提交之后（只带本轮变更）；这里是不看 diff 的 force 路径——
   * 把项目现有记忆全量交给模型重整，用于「画像已经攒了一堆过时内容」的清理。
   * 结果原样返回（含 skipped/unchanged/failed 的原因），让调用方看得见为什么没变。
   */
  api.post("/profile/refine", async (c) => {
    if (!deps.profileRefiner) return fail(c, 503, "未启用画像凝练");
    const body = (await c.req.json().catch(() => null)) as { projectId?: string } | null;
    const projectId = body?.projectId || deps.projects.list()[0]?.id;
    if (!projectId) return fail(c, 400, "缺少项目");
    const result = await deps.profileRefiner.refine(projectId, []);
    return c.json({
      ...result,
      profile: deps.profileRefiner.readProfile(projectId),
    });
  });

  // ── 会话与提交 ──
  /**
   * 会话列表，分两段：
   *  - `sessions`：还有未归档消息的会话（`archive_batch IS NULL`），可触发提交；
   *  - `archived`：已全部归档但**有提交记录**的会话，用于回看历史/重试失败。
   *
   * 分开返回而不是合成一份：两者的可用操作不同（前者能"立即提交"，
   * 后者主要是"看记录"），且界面本来就分区展示。
   */
  /**
   * 会话列表（扁平，与「对话」页签同构）。
   *
   * 早期返回 `{ sessions, archived }` 两段，分别来自 `sessionsWithPending`
   * 和 `session_commits`，导致同一会话在两段里重复出现、且归档后从第一段消失。
   * 现在统一以 `conversations` 的会话聚合为唯一数据源（含已全部归档的会话），
   * 提交统计作为附加列 join 进来，界面用一列「归档状态」区分。
   */
  api.get("/sessions", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return c.json({ sessions: [] });
    const summaries = deps.commits.sessionSummary(projectId);
    const sessions = deps.conversations.sessionStats(projectId).map((s) => {
      const commit = summaries.get(s.sessionKey);
      const shouldCommit = deps.commitService.shouldCommit(projectId, s.sessionKey);
      return {
        ...s,
        // 该会话的消息全部进过归档批次 → 视为已归档
        archived: s.pending === 0,
        commits: commit?.commits ?? 0,
        archivedMessages: commit?.messages ?? 0,
        lastStatus: commit?.lastStatus ?? "",
        lastAcceptedAt: commit?.lastAcceptedAt ?? 0,
        lastError: commit?.lastError ?? null,
        shouldCommit,
        commitReason: shouldCommit.reason,
      };
    });
    return c.json({ sessions });
  });

  /**
   * 对话消息列表（扁平，对齐 NLAM 的「对话」页签）。
   *
   * 与 /sessions 的分工：
   *   /sessions          → 运维视角，看"哪些会话要提交"
   *   /sessions/messages → 内容视角，看"具体聊了什么、归档了没有"
   * 日常排查"这句话有没有被记下来"用后者，不需要关心会话边界。
   *
   * 必须注册在 `/sessions/:sessionKey/...` 之前：Hono 按注册顺序匹配，
   * 否则 `/sessions/messages` 会被 :sessionKey 抢先吃掉。
   */
  api.get("/sessions/messages", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return c.json({ messages: [] });
    const roleRaw = c.req.query("role") ?? "";
    const archivedRaw = c.req.query("archived") ?? "";
    const messages = deps.conversations.listMessages(projectId, {
      keyword: c.req.query("keyword") || undefined,
      role: roleRaw === "user" || roleRaw === "assistant" || roleRaw === "system" || roleRaw === "tool"
        ? roleRaw
        : undefined,
      archived: archivedRaw === "true" ? true : archivedRaw === "false" ? false : undefined,
      limit: Math.min(2000, Number(c.req.query("limit") ?? "1000")),
    });
    return c.json({ messages });
  });

  api.get("/sessions/:sessionKey/commits", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return c.json({ commits: [] });
    const commits = deps.commits.listBySession(projectId, c.req.param("sessionKey"), 50);
    return c.json({ commits });
  });

  /** 手工触发提交（调试与验收用）。 */
  api.post("/sessions/:sessionKey/commit", async (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    if (!projectId) return fail(c, 400, "缺少项目");
      const sessionKey = c.req.param("sessionKey");
      const accepted = deps.commitService.accept(projectId, sessionKey);
      if (accepted.status !== "accepted") {
        // 未提交 ≠ 提交成功：回 ok:false + 原因，调用方据此区分"没得提交"与"提交失败"。
        const reason = deps.commitService.skipReason(projectId, sessionKey);
        return c.json({ ok: false, reason, ...accepted });
      }
    const completed = await deps.commitService.complete(accepted.commitId);
    return c.json({ ok: completed.status === "completed", accepted, completed });
  });

  // ── 除噪规则 ──
  api.get("/denoise", (c) => c.json({ rules: deps.denoise.list() }));

  api.post("/denoise", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    const created = deps.denoise.create({
      startText: String(body["startText"] ?? ""),
      endText: String(body["endText"] ?? ""),
      extract: body["extract"] === true,
      applyForward: body["applyForward"] !== false,
      applyMemory: body["applyMemory"] !== false,
      enabled: body["enabled"] !== false,
    });
    return c.json({ ok: true, rule: created });
  });

  api.put("/denoise/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    const updated = deps.denoise.update(id, {
      startText: body["startText"] === undefined ? undefined : String(body["startText"]),
      endText: body["endText"] === undefined ? undefined : String(body["endText"]),
      extract: body["extract"] === undefined ? undefined : body["extract"] === true,
      applyForward: body["applyForward"] === undefined ? undefined : body["applyForward"] === true,
      applyMemory: body["applyMemory"] === undefined ? undefined : body["applyMemory"] === true,
      enabled: body["enabled"] === undefined ? undefined : body["enabled"] === true,
    });
    return c.json({ ok: true, rule: updated });
  });

  api.delete("/denoise/:id", (c) => {
    deps.denoise.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  // ── 提示词 ──
  /**
   * 提示词是全局的（不归属项目），生效互斥：至多一条 is_active=1。
   *
   * 注入位置在快照的 `<prompts>` 段，顺序 soul → prompts → profile，
   * 且受 `recall_profile_inject` 开关控制（与 soul/profile 同一个开关，
   * 因为三者都是"常驻指令"，分开开关没有实际使用场景）。
   */
  api.get("/prompts", (c) => {
    const keyword = (c.req.query("keyword") ?? "").trim().toLowerCase();
    const activeRaw = c.req.query("active") ?? "";
    let rows = deps.prompts.list();
    if (activeRaw === "true" || activeRaw === "false") {
      const want = activeRaw === "true";
      rows = rows.filter((p) => p.isActive === want);
    }
    if (keyword) {
      rows = rows.filter((p) =>
        p.name.toLowerCase().includes(keyword) || p.content.toLowerCase().includes(keyword),
      );
    }
    return c.json({ prompts: rows, active: deps.prompts.active() ?? null });
  });

  api.post("/prompts", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const name = String(body?.["name"] ?? "").trim();
    const content = String(body?.["content"] ?? "");
    if (!name) return fail(c, 400, "名称不能为空");
    if (!content.trim()) return fail(c, 400, "内容不能为空");
    if (deps.prompts.list().some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      return fail(c, 400, `名称已存在：${name}`);
    }
    const prompt = deps.prompts.create({ name, content, active: body?.["active"] === true });
    return c.json({ ok: true, prompt });
  });

  api.put("/prompts/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return fail(c, 400, "请求体无效");
    // 只写实际出现的字段：显式 undefined 覆盖会把未传字段写成旧值之外的默认
    const name = body["name"] === undefined ? undefined : String(body["name"]).trim();
    if (name !== undefined && !name) return fail(c, 400, "名称不能为空");
    if (name !== undefined) {
      const dup = deps.prompts.list().some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase());
      if (dup) return fail(c, 400, `名称已存在：${name}`);
    }
    const content = body["content"] === undefined ? undefined : String(body["content"]);
    if (content !== undefined && !content.trim()) return fail(c, 400, "内容不能为空");
    const updated = deps.prompts.update(id, {
      name,
      content,
      active: body["active"] === undefined ? undefined : body["active"] === true,
    });
    if (!updated) return fail(c, 404, "提示词不存在");
    return c.json({ ok: true, prompt: updated });
  });

  api.delete("/prompts/:id", (c) => {
    if (!deps.prompts.delete(c.req.param("id"))) return fail(c, 404, "提示词不存在");
    return c.json({ ok: true });
  });

  // ── 日志 ──
  api.get("/logs", (c) => {
    const limit = Math.min(500, Number(c.req.query("limit") ?? "100"));
    const files = listLogFiles(limit);
    return c.json({ files });
  });

  api.get("/logs/content", (c) => {
    const file = c.req.query("file");
    const limit = Math.min(2000, Number(c.req.query("limit") ?? "500"));
    if (!file) return fail(c, 400, "缺少 file");
    const full = path.join(logsDir(), file);
    if (!existsSync(full) || !full.startsWith(logsDir())) return fail(c, 400, "非法路径");
    const text = readFileSync(full, "utf8");
    const lines = text.trimEnd().split("\n");
    return c.json({ file, total: lines.length, lines: lines.slice(-limit) });
  });

  // ── 检索诊断（评估与调参用） ──
  api.post("/diagnostics/recall", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { projectId?: string; message?: string; sessionKey?: string } | null;
    const projectId = body?.projectId || deps.projects.list()[0]?.id;
    if (!projectId) return fail(c, 400, "缺少项目");
    const outcome = await deps.recaller.recall({
      projectId,
      // 默认键用 diag- 前缀：便于在会话列表里一眼区分"诊断页手工测试"与"真实工作会话"
            sessionKey: body?.sessionKey ?? `diag-${Date.now()}`,
      message: body?.message ?? "",
    });
    return c.json(outcome);
  });

  api.post("/diagnostics/find", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { projectId?: string; query?: string; limit?: number } | null;
    const projectId = body?.projectId || deps.projects.list()[0]?.id;
    if (!projectId || !body?.query) return fail(c, 400, "缺少 projectId 或 query");
    const hits = await deps.retriever.search(body.query, {
      targetUris: [projectRoot(projectId)],
      limit: body.limit ?? 10,
    });
    return c.json({
      hits: hits.map((h) => ({
        uri: h.node.uri,
        score: Number(h.score.toFixed(4)),
        sim: Number(h.sim.toFixed(4)),
        source: h.source,
        abstract: h.node.abstract,
      })),
    });
  });

  api.get("/diagnostics/ledger", (c) => {
    const projectId = c.req.query("projectId") || deps.projects.list()[0]?.id;
    const sessionKey = c.req.query("sessionKey") ?? "";
    if (!projectId) return fail(c, 400, "缺少项目");
    return c.json(deps.recaller.ledgerSnapshot(projectId, sessionKey));
  });

  // ── 工具库（MCP 开放的只读清单） ──
  /**
   * 展示 /mcp 端点实际注册的工具。
   *
   * 数据源直接是 TOOL_DEFS（MCP Server 注册用的同一份定义），
   * 因此这里看到的就是客户端会拿到的，不会出现「界面上一套、实际一套」。
   * 分组与限流标记由后端给出：前端不该重复维护这份知识。
   */
  const toolList = () =>
    TOOL_DEFS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      group: toolGroup(t.name),
      /** 是否属于检索族（受 MCP 侧滚动窗口限流约束）。 */
      rateLimited: SEARCH_FAMILY.has(t.name),
      params: Object.entries((t.schema.properties ?? {}) as Record<string, { type?: string; description?: string }>).map(
        ([name, s]) => ({
          name,
          type: s.type ?? "string",
          description: s.description ?? "",
          required: Array.isArray(t.schema.required) && (t.schema.required as string[]).includes(name),
        }),
      ),
    }));

  api.get("/tools", (c) => {
    const keyword = (c.req.query("keyword") ?? "").trim().toLowerCase();
    const all = toolList();
    const tools = keyword
      ? all.filter(
          (t) =>
            t.name.toLowerCase().includes(keyword) ||
            t.title.toLowerCase().includes(keyword) ||
            t.description.toLowerCase().includes(keyword),
        )
      : all;
    return c.json({ tools, total: all.length, searchFamilyLimit: SEARCH_FAMILY_LIMIT });
  });

  return api;
}

/** 工具分组（仅用于界面归类，不影响 MCP 行为）。 */
function toolGroup(name: string): string {
  if (SEARCH_FAMILY.has(name)) return "检索";
  if (["ls", "tree", "read", "download"].includes(name)) return "浏览";
  if (["write", "edit", "rm", "mv", "remember", "add_resource", "add_skill"].includes(name)) return "写入";
  if (name === "session_history") return "会话";
  if (name === "list_db_connections" || name === "sql_query") return "数据库";
  return "其他";
}

/** 列出日志分片（按时间倒序）。 */
function listLogFiles(limit: number): { file: string; size: number; mtime: number }[] {
  const root = logsDir();
  if (!existsSync(root)) return [];
  const out: { file: string; size: number; mtime: number }[] = [];
  const walk = (dir: string, rel: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, nextRel);
      } else {
        try {
          const st = statSync(full);
          out.push({ file: nextRel, size: st.size, mtime: st.mtimeMs });
        } catch {
          /* 跳过不可读 */
        }
      }
    }
  };
  walk(root, "");
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}
