/**
 * 质量评分器：把召回结果对照 ground truth 打分。
 *
 * 全部指标均为**确定性集合运算**，不含 LLM 判定：
 *  - 命中率 / 名次：正确条目是否出现、排第几
 *  - 精确率：注入的条目里有多少是相关的
 *  - 干扰率：错误的同主题干扰项被注入的比例（区分力）
 *  - 误注入：本该跳过却注入了内容
 *  - 漏答：正确条目一次都没被注入（最严重的失败模式）
 *
 * 为什么不用平均相关性分数：NLAM 的教训是"平均分好看但漏答严重"——
 * 一条完全不相关的注入 + 一条完美相关，平均分 0.5，看起来还行，
 * 但用户经历的是"一半噪音"。这里把漏答与精确率分开统计。
 */

import type { SyntheticQuestion } from "./corpus.js";

/** 单个提问的评测结果。 */
export interface QuestionResult {
  id: string;
  q: string;
  difficulty: SyntheticQuestion["difficulty"];
  expect: string[];
  distractors: string[];
  /** 实际注入的记忆 key（按注入顺序）。 */
  got: string[];
  /** 注入的内容（用于人工抽查）。 */
  texts: string[];
  /** 正确条目中最靠前的名次（1-based；0 = 未命中）。 */
  bestRank: number;
  /** 命中数 / 期望数。 */
  hits: number;
  /** 注入中相关条数（命中期望的）。 */
  relevant: number;
  /** 注入中干扰项条数。 */
  distractorHits: number;
  /** 注入中既非期望也非干扰的条数（跨主题噪音）。 */
  noise: number;
  /** 本轮是否被判为跳过（route 相关）。 */
  skipped: boolean;
  /** 链路路由（诊断）。 */
  route: string;
  /** 耗时（毫秒）。 */
  ms: number;
  /** 失败原因（仅失败时有值）。 */
  failReason?: string;
}

/**
 * 单题评分。
 *
 * @param injectedKeys 按注入顺序的记忆 key（从 URI 反查得到）
 * @param injectedTexts 对应内容
 * @param skipped 是否本轮没注入任何内容
 */
export function scoreQuestion(
  question: SyntheticQuestion & { id: string },
  injectedKeys: readonly string[],
  injectedTexts: readonly string[],
  skipped: boolean,
  route: string,
  ms: number,
): QuestionResult {
  const expectSet = new Set(question.expect);
  const distractorSet = new Set(question.distractors);

  let bestRank = 0;
  let hits = 0;
  let relevant = 0;
  let distractorHits = 0;
  let noise = 0;

  for (let i = 0; i < injectedKeys.length; i++) {
    const k = injectedKeys[i]!;
    if (expectSet.has(k)) {
      relevant++;
      if (bestRank === 0) bestRank = i + 1;
    } else if (distractorSet.has(k)) {
      distractorHits++;
    } else {
      noise++;
    }
  }
  // hits 用 first-rank 去重计数：expect 可能有多个，逐个检查是否出现
  for (const k of expectSet) {
    if (injectedKeys.includes(k)) hits++;
  }

  const result: QuestionResult = {
    id: question.id,
    q: question.q,
    difficulty: question.difficulty,
    expect: question.expect,
    distractors: question.distractors,
    got: [...injectedKeys],
    texts: [...injectedTexts],
    bestRank,
    hits,
    relevant,
    distractorHits,
    noise,
    skipped,
    route,
    ms,
  };

  if (question.expect.length === 0) {
    // 该跳过的题：只要注入了任何内容就算失败
    if (!skipped && injectedKeys.length > 0) {
      result.failReason = `应跳过却注入了 ${injectedKeys.length} 条`;
    }
  } else if (bestRank === 0) {
    result.failReason = skipped ? `应命中却跳过（route=${route}）` : "应命中但未召回";
  }

  return result;
}

/** 汇总指标。 */
export interface Aggregate {
  /** 参与统计的题数。 */
  total: number;
  /** 应命中的题数（不含 skip 类）。 */
  shouldHit: number;
  /** 应跳过的题数。 */
  shouldSkip: number;

  /** 命中率：应命中的题里，正确条目出现在注入中的比例。 */
  hitRate: number;
  /** 首位命中率：正确条目排第 1 的比例。 */
  top1Rate: number;
  /** 前三条内命中率。 */
  top3Rate: number;
  /** 平均名次（仅统计命中题；未命中不计）。 */
  avgRank: number;
  /** 漏答数：应命中但一条都没召回。 */
  missed: number;
  /** 漏答率。 */
  missRate: number;

  /** 精确率：注入条目里相关条目占比。 */
  precision: number;
  /** 干扰率：注入条目里同主题干扰项占比。 */
  distractorRate: number;

  /** 跳过正确率：应跳过的题里，真正没注入的比例。 */
  skipCorrectRate: number;
  /** 误注入数：应跳过却注入了。 */
  falseInjects: number;

  /** 平均注入条数。 */
  avgInjected: number;
  /** 平均耗时（毫秒）。 */
  avgMs: number;
}

/** 汇总一组结果。 */
export function aggregate(results: readonly QuestionResult[]): Aggregate {
  const shouldHit = results.filter((r) => r.expect.length > 0);
  const shouldSkip = results.filter((r) => r.expect.length === 0);

  const hitResults = shouldHit.filter((r) => r.bestRank > 0);
  const missed = shouldHit.length - hitResults.length;

  const totalInjected = results.reduce((s, r) => s + r.got.length, 0);
  const totalRelevant = results.reduce((s, r) => s + r.relevant, 0);
  const totalDistractor = results.reduce((s, r) => s + r.distractorHits, 0);

  const skipOk = shouldSkip.filter((r) => r.got.length === 0).length;

  return {
    total: results.length,
    shouldHit: shouldHit.length,
    shouldSkip: shouldSkip.length,

    hitRate: pct(hitResults.length, shouldHit.length),
    top1Rate: pct(
      hitResults.filter((r) => r.bestRank === 1).length,
      shouldHit.length,
    ),
    top3Rate: pct(
      hitResults.filter((r) => r.bestRank > 0 && r.bestRank <= 3).length,
      shouldHit.length,
    ),
    avgRank: hitResults.length
      ? round(hitResults.reduce((s, r) => s + r.bestRank, 0) / hitResults.length, 2)
      : 0,
    missed,
    missRate: pct(missed, shouldHit.length),

    // 精确率只在"有注入"的题上算：全跳过的题不参与精确率（否则被 100% 稀释）
    precision: pct(totalRelevant, totalInjected),
    distractorRate: pct(totalDistractor, totalInjected),

    skipCorrectRate: pct(skipOk, shouldSkip.length),
    falseInjects: shouldSkip.length - skipOk,

    avgInjected: round(totalInjected / Math.max(1, results.length), 2),
    avgMs: round(results.reduce((s, r) => s + r.ms, 0) / Math.max(1, results.length), 1),
  };
}

/** 按难度分组汇总。 */
export function aggregateByDifficulty(
  results: readonly QuestionResult[],
): Record<string, Aggregate> {
  const out: Record<string, Aggregate> = {};
  for (const d of ["literal", "paraphrase", "terse", "colloquial", "skip"] as const) {
    const subset = results.filter((r) => r.difficulty === d);
    if (subset.length) out[d] = aggregate(subset);
  }
  return out;
}

/** 失败清单（按严重程度排序，供人工抽查）。 */
export function failures(results: readonly QuestionResult[]): QuestionResult[] {
  return results
    .filter((r) => !!r.failReason)
    .sort((a, b) => {
      // 漏答 > 误注入 > 命中但排名靠后
      const sev = (r: QuestionResult) => (r.expect.length > 0 && r.bestRank === 0 ? 0 : r.expect.length === 0 ? 1 : 2);
      const d = sev(a) - sev(b);
      if (d !== 0) return d;
      return b.distractorHits - a.distractorHits;
    });
}

function pct(n: number, d: number): number {
  if (!d) return 0;
  return round((n / d) * 100, 1);
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
