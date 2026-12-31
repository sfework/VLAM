import type { SettingsService } from "../settings/service.js";
import type { ProjectRepo } from "../projects/repo.js";
import type { FsService } from "../fs/service.js";
import { memoryDir, projectDir, projectRoot } from "../fs/service.js";
import { hitLabel, nearestProject } from "../retrieve/labels.js";
import { Retriever, type Hit } from "../retrieve/retriever.js";
import { RecallLedger } from "../retrieve/ledger.js";
import { planQueries, type PlannerFn, type QueryPlan } from "../retrieve/intent.js";
import { matchTerms, TermIndexCache } from "../retrieve/terms.js";
import { pointwiseRerank, type ScoreFn } from "../assemble/pointwise.js";
import { rerankEntries, type RerankConfig, type RerankFn } from "../assemble/rerank.js";
import { arbitrate, type ArbiterFn } from "../assemble/arbiter.js";
import { assemble, bucketOf, estimateTokens, QUOTA_PRESETS, toArbiterInput, type AssembledEntry, type BucketName, type Quotas, type Tier } from "../assemble/assembler.js";
import { createLogger } from "../infra/logger.js";
import { looksLikeMetaRequest } from "../utils/client-noise.js";
import { injectionAnchor, type InjectionRepo } from "../gateway/injections.js";

const log = createLogger("recall");

/**
 * 候选池容量：合并所有规划查询后，整体保留的前 N 名。
 *
 * 语义是"整体前 N 名"，不是"每条查询各前 N 名"——后者没有上界。
 * 实测依据（1727 条真实记忆 + 18 探针）：
 *   - 正确答案在整体排序中最深排到第 66 名
 *   - 40 条覆盖不到，导致 4 条漏答
 * 200 可完整覆盖，且装配阶段有 token 预算与档位收敛，不会全部塞进裁决。
 */
const CANDIDATE_POOL = 200;

/** 裁决可用的最小预算（低于此值直接跳过裁决）。 */
const MIN_ARBITER_BUDGET_MS = 500;

/**
 * 判定是否为元请求（客户端注入的通知/压缩请求，非用户真实意图，应跳过召回）。
 *
 * 规则集见 `utils/client-noise.ts`（移植自 OpenViking client-rules.json，
 * 一律行首锚定以免误伤真实提问）。实测代价：这类消息占注入总量的 **58.4%**，
 * 其中一条压缩元请求单独触发 467 次召回；重排阈值 0.5 挡不住「总结上下文」
 * 这种泛词（实测注入 NSMS 方案文档摘要当噪音）。
 */
export function isMetaRequest(query: string): boolean {
  return looksLikeMetaRequest(query);
}

/**
 * 单轮召回总预算的兜底。
 *
 * 之前 `recall_total_timeout_ms` 只在注册表里定义、代码从未使用，
 * 是个"看起来能配但不起作用"的假配置。这里补上真实实现：
 * 裁决阶段用「剩余预算」与「裁决超时」的较小值，
 * 剩余不足则跳过裁决直接注入（等同超时降级）。
 *
 * 为什么这样排：规划与检索是必须的（否则无候选），裁决是可选的
 * （失败退化为全注入，只是精确率低些）。所以预算不足时优先牺牲裁决。
 */
function remainingBudget(startedAt: number, totalMs: number): number {
  return Math.max(0, totalMs - (Date.now() - startedAt));
}

export interface RecallOutcome {
  /** 最终注入块（空串 = 不注入）。 */
  block: string;
  /**
   * 本轮结果是否复用自同一条用户消息的上一次召回（工具循环命中）。
   *
   * 命中时不重跑检索/重排、不推进冷却账本——注入块内容与上一次完全一致。
   */
  reused?: boolean;
  /** 注入条数。 */
  count: number;
  /**
   * 本轮注入的估算 token 数（`estimateTokens` 口径，与预算同源）。
   * 用于观测注入体积与 `recall_max_tokens` 的占用率。
   */
  tokens?: number;
  /** 实际使用的查询词（规划后），供日志审计。 */
  queries: string[];
  /** 结果产生方式。 */
  route: RecallRoute;
  /** 注入条目明细（审计用）。 */
    items: { uri: string; bucket: BucketName; tier: Tier; score: number; sim: number; text: string; l0?: string }[];
  /** 各环节耗时（毫秒）。 */
  timing: { plan: number; retrieve: number; assemble: number; arbitrate: number; total: number };
  /** 诊断：候选数 / 冷却数 / 裁决状态。 */
  diag: {
    candidates: number;
    cooled: number;
    planStatus: QueryPlan["status"];
    arbiterStatus: string;
    reason: string;
    /** 本轮是否请求了裁决（按需裁决：只有漂移查询才请求）。 */
    arbiterRequested?: boolean;
  };
}

export type RecallRoute =
  | "literal" // 含项目术语：跳过规划，原话直查
  | "hybrid" // 正常检索
  | "carried" // 续接指令复用上轮查询
  | "skipped_chat" // 闲聊跳过
  | "meta_request" // 客户端元请求（通知/上下文压缩），非用户意图
  | "empty_query" // 空查询
  | "arbiter_empty" // 裁决判定全部无关
  | "no_candidate" // 检索无候选
  | "disabled"; // 总开关关闭

/** 续接指令识别：只认明确的续接词，不用长度启发式。 */
const CONTINUATION_PATTERNS: readonly RegExp[] = [
  /^(开始|继续|接着|执行|实施|动手|确认|好的|好|可以|行|是|嗯|下一步|按此|按上面|就这样|照做)(实施|执行|下去|吧|了|呢)?$/,
  /^(ok|okay|go|start|continue|yes|next)[.!]?$/i,
];

/**
 * 极短应答（单字/双字）——**纯应答性、不含任何事实**的短语。
 *
 * 这个集合只放"确定了没有信息量"的词。曾经把「已重启」「重启了」放进来，
 * 结果它们被 `isChitchat` 判为闲聊、直接跳过检索——
 * 但「已重启」包含一个具体事件（用户刚重启过项目），
 * 而该事件本身可能是被记录过的记忆（实测 NLAM 语料里就有一条"用户于…重启NLAM项目"）。
 * 这类短语应走**正常检索**，不能按闲聊丢弃。
 */
const ACK_ONLY = new Set(["好", "嗯", "行", "是", "对", "继续", "开始", "ok", "OK"]);

/** 闲聊/无检索价值的消息特征。 */
const CHITCHAT_PATTERNS: readonly RegExp[] = [
  /^(你好|您好|hi|hello|hey|早|早上好|晚上好|晚安|谢谢|多谢|感谢|thanks|thank you)[!！。.~]*$/i,
  // 礼貌性客套后缀（"谢谢，辛苦了""多谢，麻烦了"）：感谢 + 客套，无检索锚点
  /^(谢谢|多谢|感谢|thanks|thank\s*you)[,，\s]*(辛苦了|麻烦了|费心了|了)[!！。.~]*$/i,
  /^(好的|收到|明白|了解|知道了|没问题|ok|okay)[!！。.]*$/i,
  // 含运算符的算术题（"1+1""2*3-4"）：纯数字本身可能是端口号/错误码（502/8792/404），
  // 必须放行检索；只有出现运算符才判定为计算。
  /^[\d\s]*[+\-*/×÷][\d\s+\-*/×÷=().]*$/,
  // 数字打头的求值题（"1+1 等于几""2 乘 3 是多少"）：纯计算，无检索锚点。
  // 要求数字打头，避免误伤"帮我写个 xxx""谢谢…"这类含数字的普通句。
  /^\d[\d\s+\-*/×÷=().乘除加减]*(等于几|等于多少|是多少|等于|得多少|加起来|求和|和是多少|算一下|算)[?？]?[!！。.~]*$/,
];

export function isContinuation(query: string): boolean {
  const q = query.trim();
  if (!q) return false;
  if (ACK_ONLY.has(q)) return true;
  return CONTINUATION_PATTERNS.some((re) => re.test(q));
}

export function isChitchat(query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  if (q.length <= 3 && ACK_ONLY.has(q)) return true;
  return CHITCHAT_PATTERNS.some((re) => re.test(q));
}

export interface RecallDeps {
  settings: SettingsService;
  projects: ProjectRepo;
  fs: FsService;
  retriever: Retriever;
  ledger: RecallLedger;
  /** 查询规划模型（未配置则回退原话）。 */
  planner: PlannerFn | null;
  /** 裁决模型（未配置则不做裁决）。 */
  arbiter: ArbiterFn | null;
  /** Pointwise 打分模型（未配置则不做重排）。 */
  scorer?: ScoreFn | null;
  /** Cross-encoder 重排配置与函数（优先于 pointwise）。 */
  rerank?: { cfg: RerankConfig | null; fn: RerankFn | null };
  /**
   * 注入决策记录仓储（可选）。
   *
   * 不传时整轮复用只走内存缓存（测试栈常如此）；传了才能跨进程重启复用。
   */
  injections?: InjectionRepo;
  /** 可注入的时钟（测试用）。 */
  now?: () => number;
}

export interface RecallInput {
  projectId: string;
  sessionKey: string;
  /** 本轮用户消息（原话，已除噪）。 */
  message: string;
  /** 会话摘要（可空）。 */
  summary?: string;
  /** 最近对话（供规划器理解追问）。 */
  recent?: readonly { role: string; content: string }[];
}

/**
 * 每轮召回编排器。
 *
 * 完整链路（对齐 OpenViking 的 `assemble_context`）：
 *
 *   1 闲聊/空 → 跳过（不注入）
 *   2 续接指令 → 复用上轮查询
 *   3 查询规划 → 0~N 条 typed query（0 条 = 跳过）
 *   4 多查询扇出检索（L0 向量 + FTS，RRF 融合）
 *   5 去重冷却剔除
 *   6 配额 + token 预算装配 + 逐级退档
 *   7 LLM 相关性裁决（可判全部无关 → 不注入）
 *   8 渲染 + 记账
 *
 * 每一步都有失败降级路径，任一环挂掉都不会让整轮请求失败
 * （最坏情况退化为"不注入"，等同纯代理）。
 */
export class RecallPipeline {
  private readonly deps: RecallDeps;
  /** 会话级"上一次有效查询词"（续接复用）。 */
  private readonly lastQuery = new Map<string, string>();
  /** 检索候选缓存：key = 项目 + 版本位 + 查询词。只缓存检索结果，冷却与裁决每轮重算。 */
  private readonly candidates = new Map<string, Hit[]>();
  /**
   * 整轮注入结果缓存：key = 项目 + 会话 + 版本位 + 用户消息。
   *
   * 为什么必须缓存**整条结果**而不只是候选：重排分数会随上游抖动，
   * 实测同一句「我已重启vscode」在 12 秒内两次判定相反（0.524 注入 / 0.455 跳过），
   * 模型在同一个任务里拿到自相矛盾的上下文。复用后同一条消息的注入块**逐字节相同**，
   * 附带两个收益：
   *  - 省掉 41x（实测均值）重复的检索与重排模型调用；
   *  - 冷却账本的轮次真正等于用户消息数，而不是 HTTP 请求数。
   *
   * 版本位在 key 里：任务中途写入新记忆会让缓存失效，下一请求重新召回（正确性优先）。
   */
  private readonly turnResults = new Map<string, RecallOutcome>();
  /** 项目术语词表缓存（混合路由判据）。 */
  private readonly termCache = new TermIndexCache();

  constructor(deps: RecallDeps) {
    this.deps = deps;
  }

  /**
   * 召回入口：先查整轮缓存，未命中才跑完整链路。
   *
   * 对齐 OpenViking 网关的「按 anchor 记一次注入决策、后续请求字节级重放」
   * （openviking_gateway/kernel.py:566；文档口径 "Recall runs once per turn"，
   * docs/en/agents/antigravity.md:76）。一次用户消息在 Agent 工具循环里会触发
   * 几十次 HTTP 请求而查询词不变，不复用的三个实测代价：
   *  - 一条消息平均 41 次、最多 483 次重跑检索与重排模型调用；
   *  - 同一任务内注入抖动：同一句话 12 秒内一次注入（0.524）一次跳过（0.455）；
   *  - 冷却账本轮次按 HTTP 请求递增，recall_dedup_turns=5 实际只冷却 0.12 条消息。
   *
   * 缓存键含版本位：任务中途写入新记忆即失效，下一请求重新召回（正确性优先）。
   */
  async recall(input: RecallInput): Promise<RecallOutcome> {
    const { settings, fs } = this.deps;
    const rawMessage = input.message.trim();
    const reuseOn = settings.getBool("recall_turn_reuse");
    const stamp = reuseOn && rawMessage ? fs.nodes.versionStamp(input.projectId) : "";
    const anchor = stamp ? injectionAnchor(rawMessage) : "";
    const turnKey = stamp
      ? `${input.projectId}\u0000${input.sessionKey}\u0000${stamp}\u0000${anchor}`
      : "";

    if (turnKey) {
      const hit = this.turnResults.get(turnKey) ?? this.loadStored(input, anchor, stamp);
      if (hit) {
        this.turnResults.set(turnKey, hit);
        log.info(
          {
            projectId: input.projectId,
            sessionKey: input.sessionKey.slice(0, 12),
            count: hit.count,
            tokens: hit.tokens,
            route: hit.route,
            reused: true,
            userMessage: rawMessage.slice(0, 200),
          },
          "记忆召回复用",
        );
        return { ...hit, reused: true };
      }
    }

    const out = await this.recallOnce(input, stamp);
    // 确定性廉价路径（开关关闭/空查询/闲聊/元请求）不进缓存：它们不花模型调用，
    // 且配置可能在任务中途被改，缓存反而会拖慢生效。
    const cacheable = !["disabled", "empty_query", "skipped_chat", "meta_request"].includes(out.route);
    if (turnKey && cacheable) {
      this.turnResults.set(turnKey, out);
      if (this.turnResults.size > 256) {
        const oldest = this.turnResults.keys().next();
        if (!oldest.done) this.turnResults.delete(oldest.value);
      }
      this.storeOutcome(input, anchor, stamp, out);
    }
    return out;
  }

  /**
   * 读持久化注入记录（内存缓存未命中时兜底，使复用跨进程重启成立）。
   *
   * 反序列化失败一律当未命中：注入块坏了不如重新召回，不能让脏行卡住整轮。
   */
  private loadStored(input: RecallInput, anchor: string, stamp: string): RecallOutcome | undefined {
    const repo = this.deps.injections;
    if (!repo || !anchor) return undefined;
    try {
      const row = repo.get(input.projectId, input.sessionKey, anchor, stamp);
      if (!row) return undefined;
      const parsed = JSON.parse(row.payload) as RecallOutcome;
      if (typeof parsed.block !== "string" || !Array.isArray(parsed.items)) return undefined;
      return parsed;
    } catch (err) {
      log.warn({ err: String(err) }, "注入记录反序列化失败，按未命中处理");
      return undefined;
    }
  }

  /** 写持久化注入记录（失败不影响本轮返回——注入是增强项，不是关键路径）。 */
  private storeOutcome(input: RecallInput, anchor: string, stamp: string, out: RecallOutcome): void {
    const repo = this.deps.injections;
    if (!repo || !anchor) return;
    try {
      // 不落 items[].text 之外的冗余：block 已含渲染结果，items 供诊断页展示
      repo.set(input.projectId, input.sessionKey, anchor, stamp, JSON.stringify(out));
    } catch (err) {
      log.warn({ err: String(err) }, "注入记录落库失败（不影响本轮注入）");
    }
  }

  /**
   * 完整链路一次：闲聊/元请求闸门 → 规划 → 扇出 → 冷却 → 装配 → 精排 → 记账。
   *
   * @param stamp 版本位（入口已算好则复用，避免重复查库；空串表示未启用整轮复用）
   */
  private async recallOnce(input: RecallInput, stamp: string): Promise<RecallOutcome> {
    const t0 = Date.now();
    const { settings, fs, retriever, ledger } = this.deps;
    const timing = { plan: 0, retrieve: 0, assemble: 0, arbitrate: 0, total: 0 };
    const empty = (route: RecallRoute, reason: string): RecallOutcome => ({
      block: "",
      count: 0,
      queries: [],
      route,
      items: [],
      timing: { ...timing, total: Date.now() - t0 },
      diag: { candidates: 0, cooled: 0, planStatus: "empty", arbiterStatus: "skipped", reason },
    });

    if (!settings.getBool("recall_enabled")) return empty("disabled", "召回总开关关闭");

    const project = this.deps.projects.findById(input.projectId);
    if (!project) return empty("empty_query", "项目不存在");

    let message = input.message.trim();
    let route: RecallRoute = "hybrid";

    // ── 1 闲聊/空/元请求 ──
    if (!message) return empty("empty_query", "空查询");
    if (settings.getBool("retrieval_random_chat_skip") && isChitchat(message)) {
      return empty("skipped_chat", "闲聊/无检索价值");
    }
    // 元请求（后台命令完成通知、模型切换通知、上下文压缩）不是用户意图，
    // 没有检索锚点。它们由客户端拼进 user 消息，实测占注入总量 58.4%。
    if (settings.getBool("recall_meta_request_skip") && isMetaRequest(message)) {
      return empty("meta_request", "客户端元请求（通知/上下文压缩），非用户意图");
    }

    // ── 2 续接指令复用 ──
    const carryKey = `${input.projectId}\u0000${input.sessionKey}`;
    if (settings.getBool("recall_query_carry") && isContinuation(message)) {
      const carried = this.lastQuery.get(carryKey);
      if (carried) {
        message = carried;
        route = "carried";
      }
    }

    // ── 缓存（版本位复用入口算好的值，避免重复查库）──
    const versionStamp = stamp || fs.nodes.versionStamp(input.projectId);
    const cacheKey = `${input.projectId}\u0000${versionStamp}\u0000${message.slice(0, 200)}`;

    // ── 3 查询规划（混合路由：含项目术语时跳过） ──
    //
    // 实测依据（1727 条真实记忆）：
    //   探针型查询（含专有名词）   NLAM 94.4%  vs VLAM 77.8%
    //   语义漂移查询（口语、无术语）NLAM 62.5%  vs VLAM 87.5%
    // 术语已经足够精确时，规划器产出的改写会**稀释原话的精确命中**；
    // 而口语化查询必须靠规划器翻译成检索语言。
    // 因此按"提问里是否出现项目术语"分流。
    const planStart = Date.now();
    const routerOn = settings.getBool("recall_router_enabled");
    let termHits: string[] = [];
    if (routerOn) {
      try {
        const index = this.termCache.get(fs.nodes, input.projectId);
        termHits = matchTerms(message, index);
      } catch {
        termHits = []; // 词表构建失败 → 按漂移处理（保守侧：走完整规划）
      }
    }
    const literalRoute = routerOn && termHits.length > 0;

    /**
     * **规划与"原话检索"并行**。
     *
     * 实测耗时分布（漂移查询）：规划 2.2~3.1 秒、检索 0.17~0.26 秒、重排 0.15 秒。
     * 也就是说 **规划占了 85% 的延迟**，而它只在"扩大候选面"上有价值——
     * 精排用的是原话（见 finish() 里的 rerankQuery 说明），所以原话检索
     * 不必等规划结果。两者并行可把总延迟从 ~3.4 秒压到 ~3.1 秒（受规划限制），
     * 更重要的是：规划超时/失败时原话检索已经完成，不会白等。
     */
    const rawQuery = message.trim();
    retriever.resetCache();
    const retrieveStart = Date.now();
    const level = parseLevelDefault(settings.getString("retrieval_level_default"));
        // 原话兜底通道只在「可召回内容」里搜：会话归档（sessions/）与常驻注入
        // （profile.md / soul.md）都不参与检索。曾经这里用 projectRoot 全项目根，
        // 把会话归档的 messages.md / memory_diff.json 和 profile/soul 一起捞进来——
        // 闲聊查询因此也能"命中"这些本不该被召回的内容（实测「谢谢辛苦了」注入
        // 了 profile.md 与 ns-misc-1），精确率与跳过正确率双双被拉低。
    const rawSearchPromise = retriever.search(rawQuery, {
          targetUris: contentTargetUris(input.projectId),
          excludeUris: residentUris(input.projectId),
          excludeRoots: residentRoots(input.projectId),
      limit: CANDIDATE_POOL,
      levels: level,
    });

    const plan: QueryPlan = literalRoute
      ? {
          // 术语直查：不做规划，原话即唯一查询
          queries: [{ query: message.trim(), contextType: "memory", priority: 5 }],
          reasoning: `命中项目术语 [${termHits.slice(0, 3).join(", ")}]，跳过规划直查`,
          status: "passthrough",
        }
      : await planQueries(
          {
            message,
            summary: input.summary,
            recent: input.recent,
            timeoutMs: settings.getInt("retrieval_intent_timeout_ms"),
            maxQueries: settings.getInt("retrieval_intent_max_queries"),
          },
          settings.getBool("retrieval_intent_enabled") ? this.deps.planner : null,
        );
    timing.plan = Date.now() - planStart;
    if (literalRoute) route = "literal";

    // 规划判定"无需检索"时，仍要等原话检索完成后再决定是否丢弃
    // （闲聊在更早的分支已返回；走到这里说明规划认为无查询可发）
    const rawHits = await rawSearchPromise;
    timing.retrieve = Date.now() - retrieveStart;

    if (!plan.queries.length) {
      // 规划说不用检索：但若原话检索有强命中，仍保留（避免规划误判导致漏答）
      if (!rawHits.length) {
        return {
          ...empty("empty_query", plan.reasoning || "规划判定无需检索"),
          diag: { candidates: 0, cooled: 0, planStatus: plan.status, arbiterStatus: "skipped", reason: plan.reasoning },
        };
      }
    }

    /**
     * 检索用的查询集合 = 规划结果 + **原始查询**（兜底通道）。
     *
     * 为什么必须加原话：规划器会把原意改写错——实测「能不能顺手修别的问题」
     * （问的是"允许边界"这条规则）被改写成 ["当前正在修复的问题是什么",
     * "还有哪些待修的技术债"]，原意完全丢失，正确答案因此从未进入候选池。
     * 原话本身作为一条独立查询，能保证"字面相关"的记录不被规划器过滤掉。
     */
    const extraQueries = dedupeQueries(
      plan.queries.map((q) => q.query).filter((q) => q.trim().toLowerCase() !== rawQuery.toLowerCase()),
    );
    /** 本轮实际使用的全部查询词（原话 + 规划补充），供日志与审计。 */
    const searchQueries = [rawQuery, ...extraQueries];

    // ── 4 补充检索（规划出的额外查询；原话已在上面并行了） ──
    const decay = settings.getInt("recall_dedup_turns");

    let candidates = this.candidates.get(cacheKey);
    const candidatesFromCache = candidates !== undefined;
    if (!candidates) {
      if (extraQueries.length) {
        const extra = await retriever.searchMany(extraQueries, {
          targetUris: targetUrisFor(input.projectId, plan),
                  excludeUris: residentUris(input.projectId),
          excludeRoots: residentRoots(input.projectId),
          limit: CANDIDATE_POOL,
          levels: level,
        });
        // 合并：原话命中的排前面（同分时优先），再按融合分去重
        const byUri = new Map<string, (typeof rawHits)[number]>();
        for (const h of [...rawHits, ...extra]) {
          const prev = byUri.get(h.node.uri);
          if (!prev || h.score > prev.score) byUri.set(h.node.uri, h);
        }
        candidates = [...byUri.values()].sort((a, b) => b.score - a.score).slice(0, CANDIDATE_POOL);
      } else {
        candidates = rawHits;
      }
      this.prune();
      this.candidates.set(cacheKey, candidates);
    }
    timing.retrieve = Date.now() - retrieveStart;

    // 冷却每轮重算：账本随轮次推进，缓存候选不能带冷却结果
    const cooled = ledger.cooledUris(input.projectId, input.sessionKey, decay);
    let alive = candidates.filter((c) => !cooled.has(c.node.uri));

    /**
     * 冷却把池抽干时的补量（overfetch）。
     *
     * 只在 `alive` 为空时触发——此时本轮无论如何都要判「无候选」，多花一次检索
     * 换回可用条目是净收益；而候选池 200 是实测标定值（更大反而让 per-entry cap
     * 变紧、档位退化），所以不做无差别加深。
     *
     * 补量结果**不写候选缓存**：缓存键不含会话，而 excludeUris 是按会话的冷却集，
     * 缓存下来会让其他会话拿不到这些条目。
     */
    if (!alive.length && candidates.length) {
      const want = CANDIDATE_POOL + Math.min(cooled.size, CANDIDATE_POOL);
      const deeper = await retriever.searchMany(searchQueries, {
        targetUris: contentTargetUris(input.projectId),
        excludeUris: residentUris(input.projectId),
        excludeRoots: residentRoots(input.projectId),
        limit: want,
        levels: level,
      });
      alive = deeper.filter((c) => !cooled.has(c.node.uri)).slice(0, CANDIDATE_POOL);
    }

    if (!alive.length) {
      const outcome = {
        ...empty(candidates.length ? "no_candidate" : "no_candidate", candidates.length ? "候选已全部冷却" : "检索无候选"),
        diag: {
          candidates: 0,
          cooled: cooled.size,
          planStatus: plan.status,
          arbiterStatus: "skipped",
          reason: candidates.length ? "候选已全部冷却" : "无候选",
        },
        queries: searchQueries,
      };
      ledger.record(input.projectId, input.sessionKey, []);
      if (message) this.rememberQuery(carryKey, message);
      return outcome;
    }

    // ── 5 装配 ──
    const assembleStart = Date.now();
    const quotas = resolveQuotas(settings.getString("recall_purpose"));
    const detail = normalizeDetail(settings.getString("recall_detail"));
    /**
     * 裁决前**不做配额限制**。
     *
     * 这是实测踩出来的设计缺陷（原实现按配额 ×3 放宽，仍漏答 40%）：
     * 配额按类别限制条数，但**类别内排名靠前的未必是正确答案**。
     * 实测「召回一直是零条是什么原因」：正确答案 `se-path` 属 experiences 桶、
     * 检索第 7 名；该桶前 3 名都是沾边的干扰项，配额 3 条正好把它截掉，
     * 导致它**从未进入裁决器视野**，裁决再准也救不回来。
     *
     * 正确做法：裁决前只受 token 预算约束（保证候选都能被裁决看到），
     * 配额在裁决之后由 shrinkToBudget 收敛——那时条目已按相关度筛过，
     * 配额只负责类别平衡，不再承担"截断正确答案"的风险。
     */
    /**
     * 按需裁决：**只对"语义漂移"查询启用**。
     *
     * 实测依据（1727 条真实记忆）：
     *   术语型查询（提问含项目专有名词）：
     *     - 纯 top-k 截断就够（正确答案排第 1，精确率 37%）
     *     - 裁决反而慢（每轮 4-8 秒）且不提升命中
     *   漂移型查询（口语、无术语）：
     *     - 正确答案的向量相似度系统性**低于**无关项
     *       （实测：正确答案 sim 0.436~0.547，top1 无关项 0.571~0.701）
     *     - 正确答案常排在第 8~36 名，前 3 名一定是错的
     *     - **必须靠裁决把它挑出来**，否则必然漏答
     *
     * 因此：术语直查（route=literal）走截断；其余走裁决。
     */
    const arbiterOn = settings.getBool("recall_arbiter_enabled")
      ? true
      : routerOn && route !== "literal" && settings.getBool("recall_arbiter_on_drift");
    const preQuotas: Quotas = arbiterOn ? unlimitedQuotas() : quotas;
    const mmrLambda = settings.getFloat("recall_mmr_lambda");

    /**
     * 裁决前的装配。
     *
     * **实测记录（1727 条真实记忆 + 18 探针，命中率）**：
     *   - 池 40、装配全部、送裁决全部：**77.8%**（基线）
     *   - 池 200、装配全部、送裁决全部：11.1%（裁决超时 → 退化为全注入）
     *   - 池 200、先切前 30 再装配：22.2%（切掉的条目里有正确答案）
     *
     * 结论：**两条都不能省**——
     *   1. 装配要覆盖全部候选池（否则提前截断丢掉深名次正确答案）；
     *   2. 送裁决的条数要有上界（否则提示词过大导致超时）。
     * 因此这里用 `abstract` 档装配（每条只花约 30-60 tokens），
     * 让 200 条都能装下且**每条都有实际内容**，再由 `recall_arbiter_input_limit` 截断送裁决。
     */
    const forAssemble = alive;
    // abstract 档最省 token：200 条 × 约 50 tokens ≈ 10000 tokens，能完整装下
    const assembleTokens = arbiterOn
      ? Math.max(settings.getInt("recall_max_tokens") * 8, 16000)
      : settings.getInt("recall_max_tokens");
    /**
     * 裁决前统一用 `abstract` 档装配。
     *
     * 为什么不用 `auto`：`auto` 会让 events/experiences 类别用 `overview` 档
     * （每条约 400 tokens），200 条里只要有 40 条是这两类，预算就被吃光，
     * 后面的条目全部降级为 `uri` 档（只有引用没有内容）——
     * 裁决器看到一堆空条目会按"宁缺勿滥"全部丢弃，实测命中率直接归零。
     *
     * 裁决只需要判断"这条是否相关"，L0 摘要足够；需要全文时由最终注入阶段
     * 的 `shrinkToBudget` 之后按档位再读（`read` 按需）。
     */
    const assembleDetail: Tier | "auto" = arbiterOn ? "abstract" : detail;

    const assembled = assemble({
      maxTokens: assembleTokens,
      quotas: preQuotas,
      detail: assembleDetail,
      candidates: forAssemble,
      mmrLambda: arbiterOn ? mmrLambda : null,
      // 优先级只在装配阶段生效（过滤 + 顺序偏置）；精排之后不再覆盖模型结论
      priorityFloor: settings.getInt("recall_priority_floor"),
      priorityWeight: settings.getFloat("recall_priority_weight"),
      readBody: (uri) => {
        try {
          return fs.read(uri, 2).text;
        } catch {
          return undefined;
        }
      },
    });
    timing.assemble = Date.now() - assembleStart;

    if (message) this.rememberQuery(carryKey, message);

    /**
     * 裁决输入上限。
     *
     * 候选池扩到 200 后不能把 200 条全送进裁决器——实测会超时
     * （`arbiter=timeout`，意味着退化为全注入，精确率直接崩掉）。
     * 因此按"装配结果顺序"取前 N 条进入裁决，其余直接丢弃。
     *
     * 取 30 的依据：实测正确答案在装配结果中的位置最深到第 35 名；
     * 30 条 × 平均 80 tokens ≈ 2400 tokens，配合提示词约 3500 tokens，
     * 单次裁决稳定在 3~5 秒内（不触发超时）。
     */
    const arbiterInputLimit = Math.max(1, settings.getInt("recall_arbiter_input_limit"));
    const forArbiter = assembled.entries.slice(0, arbiterInputLimit);
    const outcome: RecallOutcome = {
      block: assembled.rendered,
      count: forArbiter.length,
      queries: searchQueries,
      route,
      items: forArbiter.map((e) => ({
        uri: e.uri,
        bucket: e.bucket,
        tier: e.tier,
        score: Number(e.score.toFixed(4)),
        sim: Number(e.sim.toFixed(4)),
        text: e.text,
              l0: e.l0,
      })),
      timing: { ...timing, total: Date.now() - t0 },
      diag: {
        candidates: assembled.stats.candidates,
        cooled: cooled.size,
        planStatus: plan.status,
        arbiterStatus: arbiterOn ? "pending" : "skipped",
        reason: plan.reasoning,
        arbiterRequested: arbiterOn,
      },
    };

    return this.finish(outcome, input, route, timing, t0, candidatesFromCache);
  }

  /**
   * 后半段：裁决 → 记账 → 返回。
   *
   * 拆出独立方法的原因：裁决与记账不能缓存（上下文随轮变化），
   * 而检索与装配可以。缓存命中时仍要走到这里。
   */
  private async finish(
    outcome: RecallOutcome,
    input: RecallInput,
    route: RecallRoute,
    timing: RecallOutcome["timing"],
    t0: number,
    fromCache: boolean,
  ): Promise<RecallOutcome> {
    const { settings, ledger } = this.deps;
    if (!outcome.items.length) {
      ledger.record(input.projectId, input.sessionKey, []);
      return outcome;
    }

    let entries: AssembledEntry[] = outcome.items.map((i) => ({
      uri: i.uri,
      bucket: i.bucket,
      score: i.score,
      sim: i.sim,
      tier: i.tier as Tier,
      text: i.text,
          l0: i.l0,
      tokens: 0,
      origin: "self" as const,
    }));

    // ── 6 裁决（默认关闭：实测用 top-3 截断达到同等甚至更好的精确率） ──
    let arbiterStatus = "skipped";
    let reason = outcome.diag.reason;
    const arbiterStart = Date.now();
    const totalBudget = settings.getInt("recall_total_timeout_ms");
    const left = remainingBudget(t0, totalBudget);
    const arbiterRequested = outcome.diag.arbiterRequested ?? settings.getBool("recall_arbiter_enabled");

    /**
     * 精排三级降级链（按效果与成本排序）：
     *
     * 1. **cross-encoder 重排**（首选）：把 (query, document) 一起送进模型逐条打分。
     *    实测「已重启」：正确答案 0.768 排第 1，无关项 0.363——这才是解决语义漂移的正解。
     *    一次批量请求，1~3 秒。
     *
     * 2. **pointwise 逐条打分**（无 rerank 端点时）：用 chat 模型逐条问"能否回答"。
     *    可并行，但 N 条 = N 次调用，8 条约 3.8 秒，且受模型判断波动影响。
     *
     * 3. **listwise 裁决**（最后回退）：一次给多条让模型挑。
     *    正确答案易被同主题干扰项淹没，且输入越大越慢（20 条 ≈ 18 秒）。
     */
    /**
     * 重排触发条件：只看总开关与配置，**不看 arbiterRequested**。
     *
     * 曾经这里用 arbiterRequested 作为门槛，但那位的语义是「要不要跑 LLM 裁决」，
     * 且默认 false（裁决被实测证明不如 top-k 截断）——结果重排开关变成死配置：
     * check(recall_rerank_enabled)=true 也永远进不来，日志里始终是 arbiter_skipped。
     * 重排与裁决是两件独立的事，各自有开关，不该互相綁死。
     */
    const rerankOn =
      settings.getBool("recall_rerank_enabled") && !!this.deps.rerank?.cfg && !!this.deps.rerank?.fn;
    const pointwiseOn =
      !rerankOn && settings.getBool("recall_pointwise_enabled") && !!this.deps.scorer;

    if (rerankOn) {
      /**
       * 重排用**原话**，不用规划器改写后的查询。
       *
       * 实测踩坑：规划器把「已重启」改写成「重启后需要验证什么」，
       * 重排器按改写后的语义打分，选中了"重启后要验证剪贴板"那条，
       * 而真正的正确答案（用户于某日重启了项目）被挤掉。
       *
       * 为什么原话更准：cross-encoder 直接建模 (query, doc) 的交互，
       * 用户原话里的每个词都会参与匹配；改写会引入原话里没有的语义，
       * 反而把正确答案推走。规划器的价值在**检索召回**（扩大候选面），
       * 不在精排（精排应当忠于用户真实意图）。
       */
      const rerankQuery = (input.message ?? "").trim() || (outcome.queries[0] ?? "");
      const result = await rerankEntries(
        {
          query: rerankQuery,
          entries,
          minScore: settings.getFloat("recall_rerank_min_score"),
          maxKeep: settings.getInt("recall_rerank_max_keep"),
          timeoutMs: settings.getInt("recall_rerank_timeout_ms"),
        },
        this.deps.rerank?.cfg ?? null,
        this.deps.rerank?.fn ?? null,
      );
      arbiterStatus = `rerank_${result.status}`;
      reason = result.reason;
      entries = result.kept;
      log.info({ query: rerankQuery, status: result.status }, "cross-encoder 重排");
    } else if (pointwiseOn) {
      const result = await pointwiseRerank(
        {
          /**
           * 与 cross-encoder 同一条铁律：**用原话**。
           * 规划器改写后的查询会引入原话没有的语义（「已重启」→「重启后需要验证什么」），
           * 逐条打分同样会因此选错条目。
           */
          query: (input.message ?? "").trim() || (outcome.queries[0] ?? ""),
          entries,
          concurrency: settings.getInt("recall_pointwise_concurrency"),
          timeoutMs: settings.getInt("recall_pointwise_timeout_ms"),
          minScore: settings.getInt("recall_pointwise_min_score"),
          maxKeep: settings.getInt("recall_pointwise_max_keep"),
        },
        this.deps.scorer ?? null,
      );
      arbiterStatus = `pointwise_${result.status}`;
      reason = result.reason;
      entries = result.kept;
    } else if (arbiterRequested) {
      if (left < MIN_ARBITER_BUDGET_MS) {
        // 预算已被规划与检索吃掉：跳过裁决，直接注入候选。
        // 这是有意的降级——见 remainingBudget 的说明。
        arbiterStatus = "budget_exhausted";
        reason = `${reason}｜预算不足（剩余 ${left}ms），跳过裁决`;
      } else {
        const result = await arbitrate(
          {
            query: outcome.queries[0] ?? "",
            entries,
            maxBullets: settings.getInt("recall_arbiter_max_bullets"),
            input: toArbiterInput(entries),
            // 取「剩余总预算」与「裁决超时」的较小值，避免单轮无限拖长
            timeoutMs: Math.min(settings.getInt("recall_arbiter_timeout_ms"), left),
          },
          this.deps.arbiter,
        );
        arbiterStatus = result.status;
        reason = result.reason || reason;
        entries = result.kept;
      }
    }
    timing.arbitrate = Date.now() - arbiterStart;

    // ── 6.4 无正文条目：先用 L0 摘要兜底，兜不住才剔除 ──
    // 装配阶段允许逐级退档到 tier:"uri"（assembler.ts 退档规则），而 tierText() 对该档
    // 返回空串 —— 单条上限 perEntryCap 只有 20~40 tokens 时，摘要塞不进去就整体退档。
    // 直接剔除会白丢内容：这些条目是**靠 l0 摘要通过重排 0.5 阈值**的（rerank.ts 送评用
    // 「l0 + text」组合），即模型已判定相关；实测 14 轮 NSMS 真实流量里因此少注入 18 条
    // （占重排认可总量的 26.9%），而预算平均还剩 1038 tok/轮，兜底完全放得下。
    entries = rescueEmptyEntries(entries);

    // ── 6.5 收敛：按 token 预算截断到最终注入条数 ──
    // 精排已按相关度排好序，这里只做 token 预算收敛（不再按类别配额）。
    const refined =
      arbiterStatus === "llm" ||
      arbiterStatus.startsWith("pointwise_scored") ||
      arbiterStatus.startsWith("rerank_reranked");
    const injectLimit = refined ? Number.POSITIVE_INFINITY : settings.getInt("recall_inject_top_k");
    entries = shrinkToBudget(
      entries.slice(0, Math.max(1, injectLimit)),
      settings.getInt("recall_max_tokens"),
    );
    timing.total = Date.now() - t0;

    const finalBlock = entries.length ? renderArbited(entries) : "";
    const injectedTokens = entries.reduce((s, e) => s + (e.tokens > 0 ? e.tokens : estimateTokens(e.text || e.uri)), 0);
    const next: RecallOutcome = {
      block: finalBlock,
      count: entries.length,
      /** 本轮注入的估算 token（可观测性：与 recall_max_tokens 对比即知预算占用）。 */
      tokens: injectedTokens,
      queries: outcome.queries,
      route: entries.length ? route : "arbiter_empty",
      items: entries.map((e) => ({
        uri: e.uri,
        bucket: e.bucket,
        tier: e.tier,
        score: Number(e.score.toFixed(4)),
        sim: Number(e.sim.toFixed(4)),
        text: e.text,
              l0: e.l0,
      })),
      timing,
      diag: {
        ...outcome.diag,
        arbiterStatus,
        reason,
      },
    };

    // ── 7 记账 ──
    // 只在真正注入了内容时记（裁决判定无相关的轮次要推进时钟但不冷却条目，
    // 否则这些条目会在"其实有用"的后续轮次被错误跳过）
    ledger.record(
      input.projectId,
      input.sessionKey,
      entries.map((e) => ({ uri: e.uri, tier: e.tier })),
    );

    log.info(
      {
        projectId: input.projectId,
        sessionKey: input.sessionKey.slice(0, 12),
        count: next.count,
        tokens: next.tokens,
        route: next.route,
        reused: false,
        queries: next.queries,
        candidates: next.diag.candidates,
        cooled: next.diag.cooled,
        planStatus: next.diag.planStatus,
        arbiterStatus: next.diag.arbiterStatus,
        fromCache,
        timing,
        items: next.items.map((i) => ({ uri: i.uri, bucket: i.bucket, tier: i.tier, score: i.score })),
      },
      next.count ? "记忆召回注入" : "记忆召回跳过",
    );

    return next;
  }

  private rememberQuery(key: string, query: string): void {
    if (!key || !query) return;
    this.lastQuery.delete(key);
    this.lastQuery.set(key, query);
    if (this.lastQuery.size > 256) {
      const oldest = this.lastQuery.keys().next();
      if (!oldest.done) this.lastQuery.delete(oldest.value);
    }
  }

  private prune(): void {
    const MAX = 256;
    if (this.candidates.size < MAX) return;
    const half = Math.floor(MAX / 2);
    const keys = [...this.candidates.keys()];
    for (const k of keys.slice(0, half)) this.candidates.delete(k);
  }

  /** 清空会话态（会话重建/项目切换时调用）。 */
  resetSession(projectId: string, sessionKey: string): void {
    this.lastQuery.delete(`${projectId}\u0000${sessionKey}`);
    this.deps.ledger.clear(projectId, sessionKey);
    this.deps.injections?.clear(projectId, sessionKey);
    const prefix = `${projectId}\u0000${sessionKey}\u0000`;
    for (const k of this.turnResults.keys()) if (k.startsWith(prefix)) this.turnResults.delete(k);
  }

  /** 诊断：去重账本快照。 */
  ledgerSnapshot(projectId: string, sessionKey: string): { turn: number; uris: { uri: string; turn: number; detail: string }[] } {
    return this.deps.ledger.snapshot(projectId, sessionKey);
  }

  /** 诊断快照。 */
  snapshot(): { cached: number; carry: number; turns: number } {
    return { cached: this.candidates.size, carry: this.lastQuery.size, turns: this.turnResults.size };
  }
}

/**
 * 渲染裁决后的注入块。
 *
 * 与装配阶段的渲染差异：这里的内容已被裁决压成要点，
 * 所以不再带 detail 档位（压完只有一个粒度），但保留 URI 供模型按需读全文。
 *
 * 无正文条目由调用方的 `rescueEmptyEntries` 先用 L0 摘要兜底；这里再挡一道，
 * 避免别处调用时漏出「- [bucket] 」空子弹——既没信息又占名额，还和块首声明矛盾。
 */
export function renderArbited(entries: readonly AssembledEntry[]): string {
  const kept = entries.filter((e) => e.text?.trim());
  if (!kept.length) return "";
  const lines = [
    "<recalled>",
    "以下是本项目已记录的、与当前问题相关的上下文，请优先据此作答，不必再调用工具重复确认；" +
      "标注「摘要」的条目正文未展开，需要更细事实时读其 uri。",
  ];
  for (const e of kept) {
    lines.push(`- [${e.bucket}] ${e.text}`);
    // 只标注摘要档：其余条目已是 overview/full，没必要每行多花 token 声明档位
    lines.push(e.tier === "abstract" ? `  uri: ${e.uri}（摘要）` : `  uri: ${e.uri}`);
  }
  lines.push("</recalled>");
  return lines.join("\n");
}

/** 把召回块拼到最后一条 user 消息之前。 */
export function prependRecall<T extends { role: string; content?: unknown }>(
  messages: readonly T[],
  block: string,
  merge: (content: unknown, block: string) => unknown,
): T[] {
  if (!block.trim()) return messages.slice();
  const out = messages.map((m) => ({ ...m }));
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]!;
    if (m.role !== "user") continue;
    m.content = merge(m.content, block) as T["content"];
    return out;
  }
  return out;
}

/** 去重查询词（保序，忽略大小写与首尾空白）。 */
function dedupeQueries(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of list) {
    const t = q.trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** 检索目标：按规划出的 contextType 精确限定目录，避免跨类污染。 */
function targetUrisFor(projectId: string, plan: QueryPlan): string[] {
  const types = new Set(plan.queries.map((q) => q.contextType));
  const roots: string[] = [];
  if (types.has("memory")) roots.push(memoryDir(projectId));
  if (types.has("resource")) roots.push(projectDir(projectId, "resources"));
  if (types.has("skill")) roots.push(projectDir(projectId, "skills"));
  return roots.length ? roots : [projectRoot(projectId)];
}

/**
 * 可召回内容的检索根：memories + resources + skills，**不含 sessions/**。
 *
 * sessions/ 下是会话归档（messages.md / memory_diff.json / .done），
 * 它们是提交的历史快照，不是"可召回的知识"。把它们纳入检索根，
 * 闲聊查询会命中归档正文（实测「谢谢辛苦了」命中 messages.md），
 * 造成本应跳过的查询错误注入。
 */
function contentTargetUris(projectId: string): string[] {
  return [memoryDir(projectId), projectDir(projectId, "resources"), projectDir(projectId, "skills")];
}

/**
 * 常驻注入文件（profile.md / soul.md）：它们会随快照**每轮都进提示词**，
 * 检索若再召回一遍就是重复注入（实测「谢谢辛苦了」里 profile.md 被当正文召回）。
 * 因此从检索候选里显式排除。
 */
function residentUris(projectId: string): Set<string> {
  return new Set([`${memoryDir(projectId).replace(/\/+$/, "")}/profile.md`, `${memoryDir(projectId).replace(/\/+$/, "")}/soul.md`]);
}

/**
 * 常驻注入的**子树**排除：`memories/profile/` 整个目录。
 *
 * 快照的 `<profile>` 段与目录清单已经承载了画像，目录下的分片文件再被召回
 * 就是第三份重复（实测 VLAM 项目 profile/ 有 7 个节点，曾以 profile 桶注入 12 次）。
 * `residentUris` 只挡精确的 `profile.md`，挡不住子树，故单列给 `excludeRoots`。
 */
function residentRoots(projectId: string): string[] {
  return [`${memoryDir(projectId).replace(/\/+$/, "")}/profile/`];
}

/**
 * 收敛到真实预算与配额。
 *
 * 与 assemble 的区别：assemble 是按分数铺开并逐级加深，
 * 这里是对**已有条目**做截断——保持原顺序（裁决后的相关度顺序），
 * 先按类别配额过滤，再按 token 预算累积到放不下为止。
 *
 * 为什么不复用 assemble：assemble 会重新按 per-entry cap 降档，
 * 那会把裁决已经压好的要点再拆开，破坏裁决结果。
 */
/**
 * 无正文条目先用 L0 摘要兜底，兜不住才剔除。
 *
 * 装配阶段单条上限 `perEntryCap = floor(预算/候选数)×2`，候选 130~200 时只有 16~24 tokens，
 * 一条 200 字的摘要（≈300 tokens）根本塞不进去，于是整条退到 `tier:"uri"`——
 * 而 `tierText(node,"uri")` 返回空串，条目变成"有名额、没内容"。
 *
 * 直接剔除会白丢内容，理由有两条实测支撑：
 *   1. 这些条目是**靠 l0 摘要通过重排 0.5 阈值**的（`rerank.ts` 送评用「l0 + text」组合文本），
 *      即模型已判定相关，只是正文没预算展开；
 *   2. 14 轮 NSMS 真实流量重放：因剔除少注入 18 条（占重排认可总量的 26.9%），
 *      而注入 token 平均只用 562/1600，兜底（每条 131~196 tok）预算完全放得下。
 *
 * l0 是记忆节点自己的 abstract 字段（L0/L1/L2 = abstract/overview/body），不是对话流水：
 * 实测 477 个 memory 节点里 95.0% 是独立改写摘要（非正文截断），97.9% 保留标识符/路径/数字锚点。
 *
 * 档位记为 `abstract` 而非 `full`：一是如实反映深浅，二是让冷却账本按"已提供内容"处理
 * （`ledger.ts` 用 `detail <> 'uri'` 判定，uri 档不冷却；兜底后确实给了内容，应当冷却）。
 */
export function rescueEmptyEntries(entries: readonly AssembledEntry[]): AssembledEntry[] {
  const out: AssembledEntry[] = [];
  for (const e of entries) {
    if (e.text?.trim()) {
      out.push(e);
      continue;
    }
    const l0 = e.l0?.trim();
    if (!l0) continue; // 正文与摘要都没有：真的没内容，剔除
    out.push({ ...e, text: l0, tier: "abstract", tokens: estimateTokens(l0) });
  }
  return out;
}

/**
 * 收敛到真实 token 预算。
 *
 * **不按类别配额过滤**（这是踩过两次的坑）：
 *
 * 配额按类别限条数，但**类别内排名靠前的未必是正确答案**。
 * 实测「已重启」：正确答案 `mem_b5d652d16cca4b36` 属 events 桶、排第 8 名；
 * 该桶配额是 1，已被第 2 名的无关条目占满，正确答案因此被剔除——
 * 而它才是唯一该注入的那条。
 *
 * 类别平衡的正确时机是**候选充足时的软约束**，不该成为硬截断。
 * 现在配额只在 `assemble` 里作为"排序提示"（把类别摊开），
 * 最终条数只由 token 预算决定。
 */
export function shrinkToBudget(
  entries: readonly AssembledEntry[],
  maxTokens: number,
): AssembledEntry[] {
  const out: AssembledEntry[] = [];
  let tokens = 0;
  for (const e of entries) {
    const cost = e.tokens > 0 ? e.tokens : estimateTokens(e.text || e.uri);
    // 至少保留 1 条（即使单条超预算），否则会因预算过紧而完全空手
    if (tokens + cost > maxTokens && out.length > 0) continue;
    out.push(e);
    tokens += cost;
  }
  return out;
}

/** 配额解析：预设 + 记忆类型过滤。 */
function resolveQuotas(purpose: string): Quotas {
  const key = purpose === "chat" ? "chat" : "coding";
  return { ...QUOTA_PRESETS[key] };
}

/**
 * 无限制配额（裁决前用）。
 *
 * 用足够大的常数而不是 0：assemble 把 `quota <= 0` 视为"关闭该桶"，
 * 传 0 会导致所有条目被丢弃。
 */
function unlimitedQuotas(): Quotas {
  return {
    events: 999,
    entities: 999,
    preferences: 999,
    experiences: 999,
    profile: 999,
    resources: 999,
    skills: 999,
  };
}

function normalizeDetail(raw: string): Tier | "auto" {
  const v = raw.trim().toLowerCase();
  if (v === "abstract" || v === "overview" || v === "full") return v;
  return "auto";
}

function parseLevelDefault(raw: string): number[] {
  const v = raw.trim();
  if (v === "2") return [0, 1, 2];
  if (v === "1") return [0, 1];
  return [0];
}

export { hitLabel, nearestProject, bucketOf };









