import type { FsNode } from "../fs/repo.js";
import type { ContextLevel } from "../fs/uri.js";
import type { Hit } from "../retrieve/retriever.js";

/**
 * 上下文装配：把检索候选变成最终注入块。
 *
 * 对应 OpenViking 的 `context_assembler/budget.py` + `tiers.py` + `render.py`。
 * 三件事按顺序做，每件都有明确职责边界：
 *
 *  1) **配额**：按类别（memories 子类型 / resources / skills）分配条数上限，
 *     防止某一类挤掉其他类。OpenViking 用六桶，VLAM 用"记忆类型 + 资源 + 技能"。
 *  2) **预算**：token 上限约束总量。条数由预算自然决定，不是固定 top_k——
 *     相关就多给，不相关就 1 条或 0 条。
 *  3) **退档**：单条超预算时按 full → overview → abstract → uri 逐级降档，
 *     **绝不从中间截断正文**。降档保留完整语义，截断会制造半句话。
 */

/** 装配档位。 */
export type Tier = "full" | "overview" | "abstract" | "uri";

export const TIER_ORDER: readonly Tier[] = ["uri", "abstract", "overview", "full"];
export const TIER_RANK: Record<Tier, number> = { uri: 0, abstract: 1, overview: 2, full: 3 };

/** 配额桶名。 */
export type BucketName =
  | "events"
  | "entities"
  | "preferences"
  | "experiences"
  | "profile"
  | "resources"
  | "skills";

export type Quotas = Record<BucketName, number>;

/**
 * 配额预设。
 *
 * 数值来自 OpenViking 的 `coding` / `chat` 预设（见 context-assembly 文档），
 * 并按 VLAM 的类型集做了调整：它的 `events` 桶包含决策与里程碑，
 * VLAM 的 `profile` 桶不在检索范围内（画像常驻注入），因此置 0。
 */
export const QUOTA_PRESETS: Record<"coding" | "chat", Quotas> = {
  coding: {
    events: 1,
    entities: 2,
    preferences: 1,
    experiences: 1,
    profile: 0,
    resources: 3,
    skills: 2,
  },
  chat: {
    events: 3,
    entities: 3,
    preferences: 1,
    experiences: 1,
    profile: 0,
    resources: 1,
    skills: 1,
  },
};

/** 类别 → 默认档位（OpenViking：events 默认给 overview，其余 abstract）。 */
export const DEFAULT_TIER_BY_BUCKET: Record<BucketName, Tier> = {
  events: "overview",
  entities: "abstract",
  preferences: "abstract",
  experiences: "overview",
  profile: "abstract",
  resources: "abstract",
  skills: "abstract",
};

/** 类别 → 允许加深到的最高档位。 */
export const DEPTH_CEILING_BY_BUCKET: Record<BucketName, Tier> = {
  events: "full",
  entities: "full",
  preferences: "full",
  experiences: "full",
  profile: "overview",
  resources: "overview",
  skills: "overview",
};

/** 一条装配条目。 */
export interface AssembledEntry {
  uri: string;
  bucket: BucketName;
  score: number;
  /** 余弦相似度（0=无向量或纯关键词命中）。安全网用它判断 top1 是否显著领先。 */
  sim: number;
  tier: Tier;
  text: string;
  /**
   * L0 摘要（相关性判定专用，与 text 解耦）。
   *
   * text 会被装配的"加深"阶段从 abstract 提升为 overview/full（注入需要细节），
   * 但 rerank / pointwise 判断"这条是否相关"应看 L0——摘要与提问同尺度，
   * 全文反而被干扰词主导（实测「风格」全文 0.493 < 0.5 下限，摘要 0.692 ≥ 0.5，
   * 用错文档直接导致漏答）。
   */
  l0?: string;
  tokens: number;
  origin: "self";
}

export interface AssembleOptions {
  maxTokens: number;
  quotas: Quotas;
  /** 全局强制档位（覆盖类别默认）；`auto` 表示按类别默认。 */
  detail?: Tier | "auto";
  /** 参与装配的候选（已排序）。 */
  candidates: readonly Hit[];
  /**
   * 优先级下限：`meta.priority` 低于此值的候选直接剔除。
   *
   * 只作用于**显式带 priority 的节点**（记忆条目）。资源与技能不写该字段，
   * 因此不受影响——否则「没标注」会被误当成「低价值」而整体误杀。
   * 0 或负数 = 关闭。
   */
  priorityFloor?: number;
  /**
   * 优先级偏置强度（0 = 关闭）。单位是"名次"：满分差 100 分对应的最大挪动数。
   * 见 `priorityReorder`。
   */
  priorityWeight?: number;
  /** 读取节点正文（供 overview/full 档位；缺省只用 L0/L1）。 */
  readBody?: (uri: string) => string | undefined;
  /**
   * MMR 多样性强度（0..1，越大越偏相关性）。null/undefined/0 = 关闭 MMR。
   *
   * 为什么需要：真实语料下大量条目是**同主题不同细节**（如 1727 条 NLAM 记忆里
   * 光"召回质量"相关就有几十条），纯按分数排序会让它们把预算占满，
   * 真正回答问题的另一主题条目被挤掉。MMR 按"与已选集合的相似度"惩罚候选。
   */
  mmrLambda?: number | null;
}

export interface AssembleStats {
  candidates: number;
  returned: number;
  dropped: number;
  maxTokens: number;
  usedTokens: number;
  perEntryCap: number;
  tierCounts: Partial<Record<Tier, number>>;
  bucketCounts: Partial<Record<BucketName, number>>;
}

export interface AssembleResult {
  entries: AssembledEntry[];
  stats: AssembleStats;
  rendered: string;
}

/**
 * 估算 token 数。
 *
 * CJK 按 1.5 token/字、其余按 4 字符/token（与 OpenViking 一致）。
 * 不必精确——预算的目的是防撑爆窗口，误差 20% 无实质影响。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.5 + other / 4);
}

/** 单条上限：平均份额的两倍（引导首轮，不约束总量）。 */
export function perEntryCap(maxTokens: number, candidateCount: number): number {
  return Math.max(1, Math.floor(maxTokens / Math.max(1, candidateCount)) * 2);
}

/** 桶归属：记忆按子类型，资源与技能各自成桶。 */
export function bucketOf(node: FsNode): BucketName {
  if (node.contextType === "resource") return "resources";
  if (node.contextType === "skill") return "skills";
  const mt = node.memoryType;
  if (mt === "events" || mt === "cases" || mt === "trajectories") return "events";
  if (mt === "entities") return "entities";
  if (mt === "preferences" || mt === "rules") return "preferences";
  if (mt === "experiences") return "experiences";
  if (mt === "profile") return "profile";
  return "entities";
}

/** 取指定档位的文本；该档位不可用时返回 null。 */
export function tierText(node: FsNode, tier: Tier, readBody?: (uri: string) => string | undefined): string | null {
  switch (tier) {
    case "uri":
      return "";
    case "abstract":
      return node.abstract.trim() || null;
    case "overview":
      return node.overview.trim() || node.body.trim().slice(0, 4000) || null;
    case "full": {
      const body = readBody ? readBody(node.uri) : node.body;
      return body?.trim() || null;
    }
  }
}

/** 从指定档位起逐级降档的顺序。 */
function tiersDownFrom(start: Tier): Tier[] {
  const idx = TIER_RANK[start];
  return TIER_ORDER.slice(0, idx + 1).reverse();
}

/** 未标注 priority 时的中性取值（与提取器缺省值一致，既不加分也不减分）。 */
const NEUTRAL_PRIORITY = 60;

/**
 * 读取节点的 `meta.priority`；未标注或非数值返回 undefined。
 *
 * 返回 undefined 而不是 0 是有意的：0 会被下限过滤当成"最没用的记忆"，
 * 而资源/技能/历史脏数据根本没参与过打分，不该因此被误杀。
 */
export function priorityOf(node: FsNode): number | undefined {
  const v = node.meta?.["priority"];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * 按 `meta.priority` 微调候选顺序（只在相邻名次间起作用的软偏置）。
 *
 * 为什么需要：提取时被要求给每条记忆打 0-100 分（90+ 核心约束、<50 不值得记），
 * 但这份判断此前只写进 `meta` 再没有任何读取方，打分等于白打。
 *
 * 为什么偏移量以"名次"为单位，而不是加在检索分上：
 * RRF 融合分在前几名被压成窄带（实测 0.38~0.50、前 5 名挤在 85%~100%），
 * 把 priority 乘在分数上会让它反过来主导排序，等于推翻相关性判定。
 * 用名次做基数后，权重的含义与候选池规模无关，可直接按"允许挪动多少名次"标定：
 * `key = 名次 − weight × priority / 100`，即 **weight 就是满分差（100 分）
 * 对应的最大名次挪动数**。默认 15 时，priority 相差 40 分约等于挪动 6 个名次。
 *
 * 只在装配阶段生效，**不参与精排之后的顺序**：rerank / pointwise 的输出顺序
 * 是模型给出的相关性结论，再用 priority 覆盖等于撤销那一步的成果。
 */
export function priorityReorder(candidates: readonly Hit[], weight: number): Hit[] {
  if (!(weight > 0) || candidates.length <= 1) return [...candidates];
  const keyed = candidates.map((hit, i) => ({
    hit,
    key: i - (weight * (priorityOf(hit.node) ?? NEUTRAL_PRIORITY)) / 100,
  }));
  // 同 key 时依赖 sort 的稳定性保持检索原序（与 mmrReorder 同一约定）
  keyed.sort((a, b) => a.key - b.key);
  return keyed.map((k) => k.hit);
}

/**
 * MMR（Maximal Marginal Relevance）重排。
 *
 * 目标：在"相关性"与"多样性"之间取平衡，避免同一主题的多条记忆
 * 把候选位占满，导致其他主题的正确条目进不来。
 *
 * 算法（标准 MMR）：
 *   每轮选出使 `λ·rel(i) − (1−λ)·max_{j∈已选} sim(i,j)` 最大的候选。
 *
 * 两个实现约束（都为性能与可解释性让步）：
 *  1. **相关性用检索名次归一化**，不用原始分数——融合分前几名被 RRF 压缩，
 *     直接当 rel 会让它们几乎等价，MMR 就退化成随机选择。
 *  2. **相似度用 L0 摘要的 2-gram Jaccard 近似**，不调用 embedding——
 *     这一步在每轮召回的请求路径上，多一次模型调用不值得；
 *     而同主题记忆的摘要用词高度重合，2-gram 足以识别。
 */
export function mmrReorder(candidates: readonly Hit[], lambda: number): Hit[] {
  const n = candidates.length;
  if (n <= 2) return [...candidates];

  const grams = candidates.map((c) => bigramsOf(c.node.abstract || c.node.body.slice(0, 200)));
  // 相关性：名次越高越接近 1（用名次而非分数，理由见上）
  const rel = candidates.map((_, i) => 1 - i / n);

  const picked: number[] = [];
  const remaining = new Set<number>(candidates.map((_, i) => i));

  while (remaining.size) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (const i of remaining) {
      let maxSim = 0;
      for (const j of picked) {
        const s = jaccard(grams[i]!, grams[j]!);
        if (s > maxSim) maxSim = s;
      }
      const score = lambda * rel[i]! - (1 - lambda) * maxSim;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    picked.push(bestIdx);
    remaining.delete(bestIdx);
  }
  return picked.map((i) => candidates[i]!);
}

/** 中文/拉丁 2-gram 集合（相似度计算用，O(n) 无模型调用）。 */
function bigramsOf(text: string): Set<string> {
  const s = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  if (!out.size && s) out.add(s);
  return out;
}

/** Jaccard 相似度。 */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 核心装配流程。
 *
 * 顺序刻意如此（与 OpenViking 的 `plan_entries` 一致）：
 *   1. 每条候选按类别默认档位放入，放不下就降档往下试，降不动就丢弃；
 *   2. 全部放完后，用剩余预算对已入选条目**逐级加深**（overview → full），
 *      而不是把剩余预算塞给下一条候选。
 *
 * 为什么先铺广度再挖深度：分数挤在窄带里（OpenViking 实测 0.38-0.50），
 * 把预算全花在 top1 上是坏赌注；先保证覆盖，再按分数顺序加深最稳。
 *
 * `mmrLambda` 不为 null 时，候选会先经 MMR 重排再装配（见 mmrReorder）。
 * `priorityFloor` / `priorityWeight` 同理，且排在 MMR 之前（见 priorityReorder）。
 */
export function assemble(opts: AssembleOptions): AssembleResult {
  const maxTokens = Math.max(1, opts.maxTokens);
  const cap = perEntryCap(maxTokens, opts.candidates.length);
  const bucketUsed: Partial<Record<BucketName, number>> = {};
  const slots: AssembledEntry[] = [];
  let used = 0;
  let dropped = 0;
  const seenBodies = new Set<string>();

  const buckets = opts.quotas;
  const floor = opts.priorityFloor ?? 0;

  // 优先级过滤与偏置都在配额、预算、MMR 之前做：它们只调整"谁先被取"，
  // 之后的配额截断才会按调整后的顺序取人。
  let ordered: readonly Hit[] = opts.candidates;
  if (floor > 0) {
    // 只过滤显式带 priority 的节点：undefined 表示"未参与打分"，放行
    const kept = ordered.filter((c) => {
      const p = priorityOf(c.node);
      return p === undefined || p >= floor;
    });
    // 计入 dropped：召回诊断页靠它解释"候选很多但注入很少"
    dropped += ordered.length - kept.length;
    ordered = kept;
  }
  if ((opts.priorityWeight ?? 0) > 0 && ordered.length > 1) {
    ordered = priorityReorder(ordered, opts.priorityWeight ?? 0);
  }
  // MMR 重排：避免"同主题条目把异主题的相关条目挤掉"
  if (opts.mmrLambda !== undefined && opts.mmrLambda !== null && opts.mmrLambda > 0 && ordered.length > 1) {
    ordered = mmrReorder(ordered, opts.mmrLambda);
  }

  for (const hit of ordered) {
    const node = hit.node;
    const bucket = bucketOf(node);
    const quota = buckets[bucket] ?? 0;
    if (quota <= 0) {
      dropped++;
      continue;
    }
    if ((bucketUsed[bucket] ?? 0) >= quota) {
      dropped++;
      continue;
    }

    const startTier: Tier =
      opts.detail && opts.detail !== "auto" ? opts.detail : DEFAULT_TIER_BY_BUCKET[bucket];
    let placed: AssembledEntry | null = null;

    for (const tier of tiersDownFrom(startTier)) {
      const text = tierText(node, tier, opts.readBody);
      if (text === null) continue;
      const tokens = tier === "uri" ? estimateTokens(node.uri) : estimateTokens(text);
      // 单条超 cap 只在非 uri 档位受限；uri 档位本身就是"只留引用"，不设限
      if (tier !== "uri" && tokens > cap) continue;
      if (used + tokens > maxTokens && slots.length > 0) continue;
          placed = {
            uri: node.uri,
            bucket,
            score: hit.score,
            sim: hit.sim,
            tier,
            text,
            // L0 摘要固定留一份：text 后续会被"加深"改写，但相关性判定永远用 L0
            l0: (node.abstract.trim() || null) ?? undefined,
            tokens,
            origin: "self",
          };
      break;
    }

    if (!placed) {
      dropped++;
      continue;
    }

    // 内容级去重：同一段正文被两条不同 URI 承载时只留一条
    const bodyKey = placed.text || placed.uri;
    if (bodyKey && seenBodies.has(bodyKey)) {
      dropped++;
      continue;
    }
    seenBodies.add(bodyKey);

    slots.push(placed);
    used += placed.tokens;
    bucketUsed[bucket] = (bucketUsed[bucket] ?? 0) + 1;
  }

  // 加深：按分数顺序（slots 已保序）把剩余预算花在已入选条目上
  const ceilingOf = (b: BucketName): Tier => DEPTH_CEILING_BY_BUCKET[b];

  for (const target of ["overview", "full"] as const) {
    for (const slot of slots) {
      if (TIER_RANK[slot.tier] >= TIER_RANK[target]) continue;
      if (TIER_RANK[target] > TIER_RANK[ceilingOf(slot.bucket)]) continue;
      const node = findNode(opts.candidates, slot.uri);
      if (!node) continue;
      const text = tierText(node, target, opts.readBody);
      if (text === null) continue;
      const tokens = estimateTokens(text);
      const delta = tokens - slot.tokens;
      if (used + delta > maxTokens) continue;
      slot.tier = target;
      slot.text = text;
      slot.tokens = tokens;
      used += delta;
    }
  }

  const tierCounts: Partial<Record<Tier, number>> = {};
  const bucketCounts: Partial<Record<BucketName, number>> = {};
  for (const s of slots) {
    tierCounts[s.tier] = (tierCounts[s.tier] ?? 0) + 1;
    bucketCounts[s.bucket] = (bucketCounts[s.bucket] ?? 0) + 1;
  }

  return {
    entries: slots,
    rendered: renderEntries(slots),
    stats: {
      candidates: opts.candidates.length,
      returned: slots.length,
      dropped,
      maxTokens,
      usedTokens: used,
      perEntryCap: cap,
      tierCounts,
      bucketCounts,
    },
  };
}

function findNode(candidates: readonly Hit[], uri: string): FsNode | undefined {
  return candidates.find((c) => c.node.uri === uri)?.node;
}

/**
 * 渲染注入块。
 *
 * 与 OpenViking 的 `<memory uri=... type=... score=... detail=...>` 对齐：
 * 每条带 URI 与档位，让模型知道"这条有多详细、去哪读全文"。
 * URI 是 vlam:// scheme，模型不会误当本地路径去 read。
 */
export function renderEntries(entries: readonly AssembledEntry[]): string {
  if (!entries.length) return "";
  const lines: string[] = ["<recalled>"];
  for (const e of entries) {
    lines.push(`<item uri="${e.uri}" bucket="${e.bucket}" detail="${e.tier}">`);
    lines.push(e.tier === "uri" ? `（仅引用，未展开内容）${e.uri}` : e.text);
    lines.push("</item>");
  }
  lines.push("</recalled>");
  return lines.join("\n");
}

/**
 * 把装配结果转成裁决器输入（紧凑格式，控制 token）。
 *
 * 每条正文截到 200 字符：实测裁决只需要判断"这条是否相关"，
 * L0 摘要通常 30-80 字已足够；长正文会把提示词撑大导致超时
 * （实测 20 条全文 ≈ 18 秒，12 条摘要 ≈ 7 秒）。
 */
export function toArbiterInput(entries: readonly AssembledEntry[], maxCharsPerEntry = 200): string {
  return entries
    .map((e, i) => {
      const text = (e.text || "（无内容）").replace(/\s+/g, " ").trim();
      const clipped = text.length > maxCharsPerEntry ? `${text.slice(0, maxCharsPerEntry)}…` : text;
      return `[${i + 1}] ${e.uri}\n${clipped}`;
    })
    .join("\n\n");
}

