/**
 * Pointwise 相关性重排（cross-encoder 的本地替代方案）。
 *
 * 为什么不用标准 rerank API：当前可用的模型供应商（Token-Plan / Agnes / Qwen embedding）
 * **都没有提供 rerank 端点**（实测 /rerank 返回 404 或 Model not exist）。
 * 所以用"逐条独立打分"实现同样的语义——让模型只判断**一条**资料能否回答当前问题。
 *
 * 它与 listwise 裁决（`arbiter.ts`）的本质区别（实测数据）：
 *
 *   listwise（一次给 8~20 条让模型挑）：
 *     - 正确答案常被漏掉（模型被同主题干扰项分散注意力）
 *     - 输入越长越慢：20 条 ≈ 18 秒，容易超时 → 超时后退化为"注入前 top_k 名"
 *     - 「已重启」的正确答案排第 8，永远进不了前 3
 *
 *   pointwise（每条独立问一次）：
 *     - 正确答案稳定拿到最高分（实测 10 分，无关项 0 分，干扰项 1~5 分）
 *     - 可**并行**：8 条并发总耗时约 3.8 秒，不随条数线性增长
 *     - 每条只需"这条能否回答该问题"，判断聚焦，不易被干扰
 *
 * 代价：N 条候选 = N 次模型调用（并行）。因此只用于"漂移查询 + 少量候选"，
 * 术语型查询仍走纯向量截断（一次调用都不需要）。
 */

import type { AssembledEntry } from "./assembler.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("assemble:pointwise");

/** pointwise 打分函数：给定 query 与单条正文，返回 0-10 分。 */
export type ScoreFn = (query: string, document: string) => Promise<number>;

export interface PointwiseOptions {
  /** 用户当前问题（原话）。 */
  query: string;
  entries: readonly AssembledEntry[];
  /** 每条并发打分而不是串行。 */
  concurrency?: number;
  /** 单条打分超时（毫秒）。 */
  timeoutMs: number;
  /** 保留分数下限（0-10）。低于此分视为不相关。 */
  minScore: number;
  /** 最多保留条数。 */
  maxKeep: number;
}

export interface PointwiseResult {
  kept: AssembledEntry[];
  /** 每条的打分明细（审计用）。 */
  scores: { uri: string; score: number; ms: number; failed: boolean }[];
  status: "scored" | "failed" | "skipped";
  reason: string;
}

/**
 * 执行 pointwise 重排。
 *
 * 失败姿态：**任一环节整体失败 → 返回原顺序全部候选**（`status=failed`）。
 * 与 listwise 一致——宁可多注入，不可因打分故障而漏掉正确答案。
 */
export async function pointwiseRerank(
  opts: PointwiseOptions,
  scoreFn: ScoreFn | null,
): Promise<PointwiseResult> {
  const all = [...opts.entries];
  if (!all.length) {
    return { kept: [], scores: [], status: "skipped", reason: "无候选" };
  }
  if (!scoreFn) {
    return { kept: all, scores: [], status: "skipped", reason: "未配置打分模型" };
  }

  const concurrency = Math.max(1, opts.concurrency ?? 8);
  const scores: PointwiseResult["scores"] = new Array(all.length);

  // 并发池：控制同时进行的请求数，避免打爆上游
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= all.length) return;
      const e = all[i]!;
      const t = Date.now();
      const text = ((): string => {
        const l0 = (e.l0 ?? "").replace(/\s+/g, " ").trim();
        const t = (e.text ?? "").replace(/\s+/g, " ").trim();
        return l0 && t && t !== l0 ? `${l0}\n${t.slice(0, 400)}` : t || l0;
      })();
      try {
        const raw = await withTimeout(
          scoreFn(opts.query, text.slice(0, 400)),
          opts.timeoutMs,
        );
        scores[i] = { uri: e.uri, score: clampScore(raw), ms: Date.now() - t, failed: false };
      } catch (err) {
        // 单条失败记 0 分但标记 failed，不影响其他条目
        log.warn({ uri: e.uri, err: String(err).slice(0, 120) }, "单条打分失败");
        scores[i] = { uri: e.uri, score: 0, ms: Date.now() - t, failed: true };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, all.length) }, () => worker()));

  const ok = scores.filter((s) => s && !s.failed);
  // 全部失败 → 保守返回原顺序（不能让打分故障导致漏答）
  if (!ok.length) {
    return { kept: all, scores, status: "failed", reason: "全部打分失败，保留原顺序" };
  }

  // 按分数降序，同分保持原检索名次（稳定排序）
  const ranked = all
    .map((e, i) => ({ e, s: scores[i]! }))
    .sort((a, b) => {
      if (b.s.score !== a.s.score) return b.s.score - a.s.score;
      return 0; // 同分不重排，依赖 sort 稳定性保持检索顺序
    });

  const above = ranked.filter((r) => r.s.score >= opts.minScore).map((r) => r.e);
    /**
     * 只保留达到分数下限的条目；**不再"至少保一条"**。
     *
     * 与 cross-encoder 同一条铁律：pointwise 的分数就是最后的相关性判据。
     * 旧逻辑 `(above.length ? above : ranked.slice(0,1))` 会在全候选都低于
     * minScore 时仍强制保留最高分那条，把"无关问题"稳定注入一条噪音。
     * 低于下限就该是空（"宁缺勿滥"）。
     */
    const kept = above.slice(0, opts.maxKeep);

  const topScore = ranked[0]?.s.score ?? 0;
  return {
    kept,
    scores,
    status: "scored",
    reason: `逐条打分完成：最高 ${topScore} 分，${kept.length} 条 ≥ ${opts.minScore}`,
  };
}

/** 把模型输出解析成 0-10 的整数（容忍 "8分"、"score: 7" 等形态）。 */
export function clampScore(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(String(raw).match(/-?\d+(?:\.\d+)?/)?.[0] ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(10, Math.round(n)));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`TIMEOUT after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
