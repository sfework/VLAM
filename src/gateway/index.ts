import { Hono } from "hono";
import type { Context } from "hono";
import type { ProjectRepo } from "../projects/repo.js";
import { normalizeProjectPath } from "../projects/normalize.js";
import { isProjectPathLike, parseWorkspacePathDetailed } from "../projects/parse-workspace.js";
import type { DenoiseRepo } from "../denoise/repo.js";
import { denoiseMessages, denoiseMessage, selectRules } from "../denoise/engine.js";
import type { SettingsService } from "../settings/service.js";
import type { FsService } from "../fs/service.js";
import { SessionRepo, deriveSessionKey } from "./sessions.js";
import { normalizeAnchor } from "./injections.js";
import { SnapshotBuilder, injectSnapshot, type SnapshotInput } from "./snapshot.js";
import { chatCompletionsAdapter, contentShape, firstUserText, messageText, type ChatMessage } from "./protocol.js";
import { forwardChat, type FetchFn } from "./forwarder.js";
import type { ConversationRepo } from "../memory/conversation-repo.js";
import { USER_TAIL_WINDOW } from "../memory/conversation-repo.js";
import type { CommitService } from "../memory/commit-service.js";
import type { RecallPipeline, RecallOutcome } from "../memory/recall.js";
import { prependRecall } from "../memory/recall.js";
import { mergeContentText } from "../utils/content.js";
import { shouldCaptureConversation } from "../utils/sanitize.js";
import { projectRoot } from "../fs/service.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("gateway");

export interface GatewayDeps {
  projects: ProjectRepo;
  denoise: DenoiseRepo;
  settings: SettingsService;
  sessions: SessionRepo;
  snapshot: SnapshotBuilder;
  conversations: ConversationRepo;
  commits: CommitService;
  recaller: RecallPipeline;
  /** 注入上游 fetch（测试替换用）；缺省走真实 undici fetch。 */
  fetchFn?: FetchFn;
}

/** 统一 OpenAI 错误格式（友好提示，不抛裸异常）。 */
function openaiError(c: Context, status: number, code: string, message: string) {
  return c.json({ error: { code, message, type: "server_error" } }, status as 400);
}

/** 项目解析结果（含来源诊断）。 */
export interface ResolvedProject {
  projectId: string | null;
  path: string;
  pathSource: "header" | "workspace_info" | "cwd_line" | "none";
  rawPath: string;
}

/**
 * 解析请求所属项目。
 *
 * 优先级：自定义 header > 正文兜底解析。
 * 正文解析取**最后一处** workspace_info——客户端每轮全量重传历史，
 * 第一处可能是几天前另一个项目的残留（实测踩过：会话被 11-17 的旧
 * workspace_info 带偏到别的项目）。
 */
export function resolveProject(deps: GatewayDeps, c: Context, body: Record<string, unknown>): ResolvedProject {
  const header = c.req.header("x-project-path") ?? c.req.header("x-vlam-project") ?? "";
  if (header && isProjectPathLike(header)) {
    const normalized = normalizeProjectPath(header);
    if (normalized) {
      const { project } = deps.projects.ensure(normalized);
      ensureProjectSkeleton(deps, project.id);
      return { projectId: project.id, path: normalized, pathSource: "header", rawPath: header };
    }
  }

  // 解析器需要完整 body（内部按角色区分指令消息与全部消息）
  const detail = parseWorkspacePathDetailed(body);
  if (detail.path && isProjectPathLike(detail.path)) {
    const normalized = normalizeProjectPath(detail.path);
    if (normalized) {
      const { project } = deps.projects.ensure(normalized);
      ensureProjectSkeleton(deps, project.id);
      return {
        projectId: project.id,
        path: normalized,
        pathSource: detail.source === "workspace_info" ? "workspace_info" : "cwd_line",
        rawPath: detail.path,
      };
    }
  }

  return { projectId: null, path: "", pathSource: "none", rawPath: detail.path ?? "" };
}

/** 新项目补建标准目录骨架（幂等）。 */
function ensureProjectSkeleton(deps: GatewayDeps, projectId: string): void {
  const root = projectRoot(projectId);
  deps.snapshot.fs.mkdir(root);
  deps.snapshot.fs.mkdir(`${root}memories/`);
  deps.snapshot.fs.mkdir(`${root}resources/`);
  deps.snapshot.fs.mkdir(`${root}skills/`);
  deps.snapshot.fs.mkdir(`${root}sessions/`);
}

export interface ResolvedSnapshot {
  snapshot: string;
  sessionKey: string;
  snapshotSource: "created" | "cached" | "rebuilt_age" | "rebound_project";
}

/**
 * 会话判定 + 快照解析。
 *
 * 会话键 = 客户端显式 id（`x-session-id`）> 正文工作区路径 > 首条 user 消息。
 *
 * 为什么不再用「首条 user 消息」单独推导：客户端会裁剪历史，首条 user 消息
 * 随重传长度变化（实测同一会话内先后变成 `分析当前项目` / `localhost 绑定的…`），
 * 于是每一轮都被当成新会话——会话在管理页里碎裂成十几条，旧会话"消失"。
 * 工作区路径在会话内恒定，天然是稳定的会话指纹；首条 user 消息只在拿不到
 * 工作区路径时兜底。
 *
 * 四种情况：
 *  - 新会话 → 建会话 + 建快照（created）
 *  - 会话存在且归属一致且未超龄 → 复用旧快照（cached，保 KV cache）
 *  - 会话存在但归属变了（客户端复用会话键）→ 重建（rebound_project）
 *  - 会话存在但超龄 → 重建快照与寿命（rebuilt_age）
 */
export function resolveSnapshot(
  deps: GatewayDeps,
  projectId: string,
  projectPath: string,
  messages: readonly ChatMessage[],
  headerSessionId?: string,
): ResolvedSnapshot {
  const now = Date.now();
  const settings = deps.settings;
  const sessionKey =
    headerSessionId?.trim() || deriveSessionKey(projectId, projectPath || firstUserText(messages));
  const source: "derived" | "header" = headerSessionId?.trim() ? "header" : "derived";

  const snapshotInput = {
    projectId,
    projectPath,
    includeProfile: settings.getBool("recall_profile_inject"),
    includeCatalog: true,
    catalogLimit: 20,
  };

  const existing = deps.sessions.get(sessionKey);
  const maxAgeMs = settings.getInt("session_max_age_hours") * 3_600_000;

  if (!existing) {
    const session = deps.sessions.create(sessionKey, projectId, source, now);
    const snapshot = deps.snapshot.build(snapshotInput);
    deps.sessions.setSnapshot(sessionKey, snapshot);
    return { snapshot, sessionKey: session.sessionKey, snapshotSource: "created" };
  }

  // 归属校验：会话键碰撞或客户端跨项目复用
  if (existing.projectId !== projectId) {
    log.warn(
      { sessionKey: sessionKey.slice(0, 12), from: existing.projectId, to: projectId },
      "会话归属变更，重建快照",
    );
    const snapshot = deps.snapshot.build(snapshotInput);
    deps.sessions.rebind(sessionKey, projectId, snapshot, now);
    deps.recaller.resetSession(projectId, sessionKey);
    return { snapshot, sessionKey, snapshotSource: "rebound_project" };
  }

  // 超龄：跨天会话不能继承旧上下文（画像/清单可能已变）
  if (now - existing.createdAt > maxAgeMs) {
    const snapshot = deps.snapshot.build(snapshotInput);
    deps.sessions.refreshAge(sessionKey, snapshot, now);
    deps.recaller.resetSession(projectId, sessionKey);
    return { snapshot, sessionKey, snapshotSource: "rebuilt_age" };
  }

  // 已存在且未超龄：复用快照（字节一致优先，保上游 KV cache 前缀）
  deps.sessions.touch(sessionKey, now);
  if (existing.injectSnapshot.trim()) {
    return { snapshot: existing.injectSnapshot, sessionKey, snapshotSource: "cached" };
  }
  const snapshot = deps.snapshot.build(snapshotInput);
  deps.sessions.setSnapshot(sessionKey, snapshot);
  return { snapshot, sessionKey, snapshotSource: "created" };
}

/**
 * 取本轮召回查询词：最后一条有文本的 user 消息，按 memory 通道二次除噪。
 *
 * 取"有文本的一条"而非"字面最后一条"：工具循环常插入只有 image / tool_result
 * 块或空串的 user 消息，取字面最后一条会得到空查询词。
 */
function lastUserTextOf(messages: readonly ChatMessage[], deps: GatewayDeps): string {
  const rules = selectRules(deps.denoise.list(), "memory");
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const text = messageText(denoiseMessage(m, rules).content).trim();
    if (text) return text;
  }
  return "";
}

/** 最近若干条 user/assistant 文本（供查询规划器理解追问）。 */
function recentTurns(messages: readonly ChatMessage[], limit = 6): { role: string; content: string }[] {
  const out: { role: string; content: string }[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const m = messages[i]!;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = messageText(m.content).trim();
    if (!text) continue;
    out.push({ role: m.role, content: text.slice(0, 500) });
  }
  return out.reverse();
}

/** 消息骨架摘要（诊断用）：仅角色与 content 形态，不含正文。 */
function messageShape(messages: readonly ChatMessage[]): Record<string, unknown> {
  const tail = messages.slice(-6);
  return {
    total: messages.length,
    userCount: messages.filter((m) => m.role === "user").length,
    tail: tail.map((m) => `${m.role}:${contentShape(m.content)}`),
  };
}

/** 合并 content 与召回块（保留块结构：文本块追加，字符串拼接）。 */
function mergeRecallBlock(content: unknown, block: string): unknown {
  return mergeContentText(content, block, true);
}

export function createGatewayRouter(deps: GatewayDeps): Hono {
  const gw = new Hono();

  gw.post("/v1/chat/completions", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !Array.isArray(body["messages"])) {
      return openaiError(c, 400, "invalid_request", "请求体需含 messages 数组");
    }

    // 1. 项目登记（header 优先，正文兜底）。解析不到不拒绝请求：
    // Copilot /compact 等元请求的 system 无工作区信息，400 会导致客户端报错。
    const project = resolveProject(deps, c, body);

    // 2. 解析协议
    const parsed = chatCompletionsAdapter.parse(body);

    // 3. 除噪（转发通道）
    const denoised = denoiseMessages(parsed.messages, deps.denoise.list(), "forward") as ChatMessage[];

    // 3.5 降级通道：无项目归属 → 跳过快照、召回、对话回流，仅除噪后透传
    let finalMessages: ChatMessage[] = denoised;
    let sessionKey = "";
    let outcome: RecallOutcome | null = null;
    if (!project.projectId) {
      log.info({ roles: parsed.messages.map((m) => m.role).join(",") }, "降级透传：无法确定项目，跳过快照/召回/回流");
    } else {
      // 4. 会话判定 + 快照
      const { snapshot, sessionKey: sid, snapshotSource } = resolveSnapshot(
        deps,
        project.projectId,
        project.path,
        denoised,
        c.req.header("x-session-id"),
      );
      sessionKey = sid;

      // 5. 注入常驻快照到 system
      const withSnapshot = injectSnapshot(denoised, snapshot);

      // 5.5 每轮召回 → 拼在最后一条 user 之前
      finalMessages = withSnapshot;
      const lastUserText = lastUserTextOf(denoised, deps);
      outcome = await deps.recaller.recall({
        projectId: project.projectId,
        sessionKey,
        message: lastUserText,
        recent: recentTurns(denoised),
      });
      if (outcome.block) {
        finalMessages = prependRecall(withSnapshot, outcome.block, mergeRecallBlock);
      }

      // 6. 本轮对话的落库在第 9 步之后（需等响应聚合判定 final），见下方 result.aggregate 回调

      // 诊断日志：无注入时同样落一行，才能统计"跳过了多少轮、为什么跳过"
      log.info(
        {
          projectId: project.projectId,
          path: project.path,
          pathSource: project.pathSource,
          sessionKey: sessionKey.slice(0, 12),
          snapshotSource,
          userMessage: outcome.queries[0]?.slice(0, 200) ?? "",
          rawUserMessage: lastUserText.slice(0, 200),
          count: outcome.count,
          tokens: outcome.tokens,
          route: outcome.route,
          reused: outcome.reused === true,
          queries: outcome.queries,
          diag: outcome.diag,
          timing: outcome.timing,
          messageShape: messageShape(parsed.messages),
          recalled: outcome.items,
        },
        outcome.count ? "上下文召回注入" : "上下文召回跳过",
      );
    }

    if (deps.settings.getBool("gateway_debug_payload")) {
      log.info(
        {
          projectId: project.projectId,
          pathSource: project.pathSource,
          rawPath: project.rawPath,
          blockShape: parsed.messages.map((m) => `${m.role}:${contentShape(m.content)}`).slice(-8),
          firstUserLen: firstUserText(parsed.messages).length,
          lastUserLen: lastUserTextOf(denoised, deps).length,
        },
        "网关请求骨架（诊断）",
      );
    }

    // 7. 上游配置（以设置为准，忽略客户端 model）
    const llm = deps.settings.getResolvedLlmConfig("gateway_llm");
    if (!llm) {
      return openaiError(c, 400, "llm_not_configured", "LLM 未配置，请在设置中绑定 gateway_llm");
    }

    // 8. 组装转发 body（重写 model，其余透传）
    const outReq = { ...parsed, messages: finalMessages, model: llm.model };
    const forwardBody = chatCompletionsAdapter.serialize(outReq);

    let result;
    try {
      result = await forwardChat(
        { baseUrl: llm.baseUrl, apiKey: llm.apiKey },
        forwardBody,
        {
          signal: c.req.raw.signal,
          timeoutMs: deps.settings.getInt("gateway_forward_timeout_minutes") * 60_000,
          idleWarnMs: deps.settings.getInt("gateway_stream_idle_warn_seconds") * 1000,
          fetchFn: deps.fetchFn,
        },
      );
    } catch (err) {
      log.error({ err: String(err), projectId: project.projectId }, "上游转发失败");
      return openaiError(c, 502, "upstream_error", "上游 LLM 不可达，请检查 gateway_llm 配置与网络");
    }

    // 9. 旁路聚合 → final answer 时对话回流（fire-and-forget，不阻塞响应）
    result.aggregate
      .then((agg) => {
        if (!project.projectId) return;
        // final 闸门：本轮响应无 tool_calls 才算一轮完整交互结束。
        // 工具循环的中间轮次（响应只含 tool_calls）不落库。
        if (!agg.final) return;
        // 两条回流共用一个时间基准：assistant 回复必须晚于本批回填的历史，
        // 否则同一毫秒内的先后无法确定，按时间排序会乱。
        const stamp = recordConversationDelta(deps, project.projectId, sessionKey, parsed.messages);
        recordAssistant(deps, project.projectId, sessionKey, agg.text, stamp);

        // 10. 提交触发检查（阈值达成就先接受，实际提取在后台调度器）
        const decision = deps.commits.shouldCommit(project.projectId, sessionKey);
        if (decision.yes) {
          const accepted = deps.commits.accept(project.projectId, sessionKey);
          log.info(
            { accepted: accepted.status, reason: decision.reason, archiveUri: accepted.archiveUri, commitId: accepted.commitId },
            "会话提交已触发",
          );
        }
      })
      .catch((err) => log.warn({ err: String(err) }, "旁路聚合/回流异常（不影响已透传响应）"));

    return new Response(result.body, {
      status: result.status,
      headers: { "content-type": result.contentType },
    });
  });

  // 不开放其他 OpenAI 端点
  gw.all("/v1/*", (c) =>
    openaiError(c, 404, "endpoint_not_supported", "本网关仅支持 /v1/chat/completions"),
  );

  return gw;
}


/**
 * 增量回流对话（对齐 NLAM 的 ConversationRecorder 口径）。
 *
 * 三道闸门，缺一不可：
 *  1) **final 闸门**：只在 `agg.final`（本轮响应不含 tool_calls）时回调，由调用方
 *     保证——工具循环的中间轮次不落库，否则一次任务会被记成十几条同名 user 消息。
 *  2) **对齐**：把请求里的 user 文本序列与库里已记录的尾部序列做「最长公共后缀」
 *     对齐，对齐位置之后才是新增。**不能用消息下标当游标**：客户端会裁剪历史
 *     （Copilot 截断 + 注入 synthetic 消息），下标会随重传长度剧烈跳变——
 *     实测一次请求 298 条、下一轮变 262 条，此时 `slice(handled, len)` 得到空数组，
 *     新消息被整段跳过，表现为「对话丢失」。
 *  3) **内容去重**：`appendUnique` 兜住尾部窗口内的重复，且只比对尾部，
 *     不吞掉历史上重复出现过的真实发言。
 *
 * 入库的角色：`user` / `assistant`(有文本) / `tool`(截断后)。
 *  - assistant 只收有文本的：工具循环中间态的 assistant 只有 tool_calls、content 为空，
 *    入库会产生一堆空行；
 *  - tool 收进来是为了留下"这一轮查了什么"的审计痕迹；是否截断由
 *    设置项 `conversation_tool_max_chars` 决定（默认 0 = 不截断）。
 *
 * 时间戳：逐条 +1ms 严格单调。它们在同一批里被回填，用同一個 `now` 会让
 * 多条时间完全相同、按时间排序时顺序随机（实测 5 条同一毫秒）。
 *
 * 游标（`handled_count`）仍记录请求消息数，仅作诊断；判定不再依赖它。
 */
/**
 * 增量回流对话，返回本批最后使用的时间戳。
 *
 * 返回值供 `recordAssistant` 接着用，保证「历史 → 本轮回复」的时间严格递增；
 * 没有新增时返回当前时刻，调用方照常使用。
 */
function recordConversationDelta(
  deps: GatewayDeps,
  projectId: string,
  sessionKey: string,
  original: readonly ChatMessage[],
): number {
  const fallback = Date.now();
  try {
    const session = deps.sessions.get(sessionKey);
    if (!session) return fallback;

    const rules = selectRules(deps.denoise.list(), "memory");
    const toolMaxChars = deps.settings.getInt("conversation_tool_max_chars");
    const items = collectConversationItems(original, rules, toolMaxChars);
    if (!items.length) {
      deps.sessions.setHandled(sessionKey, original.length);
      return fallback;
    }

    const reqUsers = items.filter((i) => i.role === "user").map((i) => i.text);
    const tail = deps.conversations.tailContents(projectId, sessionKey, "user");
    const start = resolveStart(items, reqUsers, tail);

    const now = Date.now();
    let added = 0;
    let ts = now;
    const byRole = { user: 0, assistant: 0, tool: 0 };
    for (const it of items.slice(start)) {
      // user 用尾部窗口去重（挡重传噪音）；assistant / tool 只做相邻去重
      // （挡重复提交，但不吞掉跨轮出现的相同回复或相同工具输出）
      const window = it.role === "user" ? USER_TAIL_WINDOW : 0;
      if (deps.conversations.appendUnique(projectId, sessionKey, it.role, it.text, ts, window) !== null) {
        added++;
        byRole[it.role] += 1;
      }
      ts += 1;
    }

    deps.sessions.setHandled(sessionKey, original.length);
    if (added) log.info({ projectId, sessionKey: sessionKey.slice(0, 12), added, byRole }, "对话回流：新增消息");
    return added ? ts : fallback;
  } catch (err) {
    log.warn({ err: String(err) }, "对话回流失败（不影响已透传响应）");
    return fallback;
  }
}

interface ConversationItem {
  role: "user" | "assistant" | "tool";
  text: string;
}

/**
 * 从请求消息里挑出可入库的那些（保序）。
 *
 * `system` 不入库：它是客户端拼的指令或元请求，不是对话内容。
 */
function collectConversationItems(
  messages: readonly ChatMessage[],
  rules: ReturnType<typeof selectRules>,
  toolMaxChars: number,
): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const msg of messages) {
    const denoised = denoiseMessage(msg, rules);
    const text = messageText(denoised.content).trim();
    if (!text) continue;

    if (msg.role === "user") {
      const captured = shouldCaptureConversation(denoised.content);
      if (captured.ok) out.push({ role: "user", text: captured.text });
    } else if (msg.role === "assistant") {
      out.push({ role: "assistant", text });
    } else if (msg.role === "tool") {
      const clipped = toolMaxChars > 0 && text.length > toolMaxChars
        ? `${text.slice(0, toolMaxChars)}\n…（已截断，原长 ${text.length} 字符）`
        : text;
      out.push({ role: "tool", text: clipped });
    }
  }
  return out;
}

/**
 * 计算入库起点。
 *
 * 先把请求的 user 序列与库中尾部序列做最长公共后缀对齐，`aligned` = 对齐上的条数。
 * 关键点：**允许把请求的最后一条 user 视为"本轮新增"**。
 *
 * 为什么必须这样：final 轮落库时，本轮的 user 还没有进库（先落 user 再落 assistant），
 * 库尾是用户*上一条*话。若严格按"末尾对齐"要求，永远对不上，`aligned` 恒为 0，
 * 于是整段历史被当新增重录（实测会把 200 多条历史再写一遍）。
 *
 * 因此判定顺序：
 *  1) 若库尾能作为「请求倒数第二条」对上 → 只缺最后一条，起点落在最后一条 user 之前；
 *  2) 否则按完整后缀对齐（处理"请求里所有 user 都已记录"的情况，如重传/工具循环）；
 *  3) 都对不上 → 从 0 开始（首次入库或库为空）。
 */
function resolveStart(
  items: readonly ConversationItem[],
  reqUsers: readonly string[],
  tail: readonly string[],
): number {
  if (!reqUsers.length) return items.length;
  const lastUserIdx = lastIndexOfRole(items, "user");

  // 1) 库尾 == 请求倒数第二条 user：说明最后一条 user 是本轮新说的
  if (reqUsers.length >= 2 && tail.length > 0) {
    const withoutLast = reqUsers.slice(0, -1);
    if (commonSuffixLength(withoutLast, tail) > 0) {
      return lastUserIdx >= 0 ? lastUserIdx : 0;
    }
  }

  // 2) 完整后缀对齐
  const aligned = commonSuffixLength(reqUsers, tail);
  if (aligned > 0) return sliceStartAfterAlignedUser(items, reqUsers, aligned);

  // 3) 无法对齐
  return 0;
}

function lastIndexOfRole(items: readonly ConversationItem[], role: ConversationItem["role"]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.role === role) return i;
  return -1;
}

/**
 * 起点 = 「最后一个已对齐的 user」在 items 中的下一位。
 *
 * `aligned` 是 user 序列的公共后缀长度：
 *  - `aligned = reqUsers.length` 表示请求里所有 user 都已记录，起点应落在最后一条
 *    已记录 user 之后（那是本轮工具循环新产生的 assistant/tool）；
 *  - `aligned = 0` 逐条对齐不上，由调用方处理。
 */
function sliceStartAfterAlignedUser(
  items: readonly ConversationItem[],
  reqUsers: readonly string[],
  aligned: number,
): number {
  if (aligned <= 0) return 0;
  const targetOrdinal = reqUsers.length - 1 - (aligned - 1); // 最后一条已记录 user 的序号
  let seen = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.role !== "user") continue;
    seen += 1;
    if (seen === targetOrdinal) return i + 1;
  }
  return 0;
}

/**
 * `req` 尾部与 `tail` 尾部的最长公共后缀长度。
 *
 * 即「请求里最后 k 条 user 与库中最后 k 条（归一后）相同」的最大 k。
 * 对齐位置 = k，其后都是新消息。
 *
 * 比对前先归一（见 `anchorKey`）：客户端重传时的空白/换行差异会让严格相等失败，
 * 一旦第一条就对不上，`aligned` 直接归零 → 整段历史被当新增重录（实测最坏 200+ 条）。
 */
function commonSuffixLength(req: readonly string[], tail: readonly string[]): number {
  const max = Math.min(req.length, tail.length);
  let k = 0;
  while (k < max && normalizeAnchor(req[req.length - 1 - k]!) === normalizeAnchor(tail[tail.length - 1 - k]!)) k++;
  return k;
}

/** 记录 assistant 最终回复（`now` 由回流批次传下来，保证时间递增）。 */
function recordAssistant(
  deps: GatewayDeps,
  projectId: string,
  sessionKey: string,
  text: string,
  now: number,
): void {
  const captured = shouldCaptureConversation(text);
  if (!captured.ok) return;
  try {
    // window=0：只与最后一行比较，避免把跨轮相同回复当成重复
    deps.conversations.appendUnique(projectId, sessionKey, "assistant", captured.text, now, 0);
  } catch (err) {
    log.warn({ err: String(err) }, "记录回复失败");
  }
}

