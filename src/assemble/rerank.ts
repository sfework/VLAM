/**
 * Cross-encoder 重排（Qwen text-rerank）。
 *
 * 这是**真正的重排模型**，不是用 chat 模型模拟的替代品。它与双塔向量检索的区别：
 *   - 向量检索：query 与 document **分别**编码成向量再算余弦（两者从不"见面"）
 *   - cross-encoder：把 (query, document) **一起**送进模型，逐 token 交互后输出相关性分
 *
 * 为什么这能解决语义漂移（实测依据）：
 * 双塔向量对"短查询 vs 长文档"天然吃亏——实测漂移查询里正确答案的余弦
 * 只有 0.436~0.547，而无关项高达 0.571~0.701。正确答案排名第 8~36 名。
 * cross-encoder 直接建模两者的交互，实测同一条记忆：
 *
 *   query="已重启"
 *   0.7675  用户于2026-12-18已重启NLAM项目      ← 正确答案，第 1 名
 *   0.5611  三通球阀报错需确认未重启            ← 干扰项
 *   0.3633  代码修改后不要编译验证              ← 无关
 *
 * 端点与其他 Qwen 模型不同（不是 /compatible-mode/v1/...）：
 *   POST {host}/api/v1/services/rerank/text-rerank/text-rerank
 *   body: { model, input: { query, documents }, parameters: { top_n, return_documents } }
 *   resp: { output: { results: [{ index, relevance_score }] } }
 *
 * 各家的包装层不同，故按条目上的 provider 分派协议：dashscope 走上面的服务化路径，
 * openai 走 `{base}/rerank`（Cohere / Jina / 本地 vLLM 一类的通用形态）。
 */

import type { AssembledEntry } from "./assembler.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("assemble:rerank");

/** 单条重排结果。 */
export interface RerankScore {
  /** 在原候选数组中的下标。 */
  index: number;
  /** 相关性分（0~1）。 */
  score: number;
}

/** 重排调用配置。 */
export interface RerankConfig {
  /** 服务基址（不含协议路径），如 https://cn-beijing.maas.qianwenaiapi.com */
  baseUrl: string;
  apiKey: string;
  model: string;
  /**
   * 请求协议：
   *   dashscope → `{base}/api/v1/services/rerank/text-rerank/text-rerank`（Qwen）
   *   openai    → `{base}/rerank`，body `{model, query, documents}`（Cohere / Jina / 本地 vLLM）
   */
  provider: RerankProvider;
}

export type RerankProvider = "dashscope" | "openai";

/** 重排函数签名（可注入以便测试）。 */
export type RerankFn = (cfg: RerankConfig, query: string, documents: string[]) => Promise<RerankScore[]>;

export interface RerankOptions {
  query: string;
  entries: readonly AssembledEntry[];
  /** 相关性分下限（0~1）。低于此分视为不相关。 */
  minScore: number;
  /** 最多保留条数。 */
  maxKeep: number;
  timeoutMs: number;
}

export interface RerankResult {
  kept: AssembledEntry[];
  scores: RerankScore[];
  status: "reranked" | "failed" | "skipped";
  reason: string;
}

/**
 * 执行重排。
 *
 * 失败姿态：**保留原顺序全部候选**（`status=failed`）。
 * 重排是精排环节，故障时退回粗排结果，不能因此漏掉正确答案。
 */
export async function rerankEntries(
  opts: RerankOptions,
  cfg: RerankConfig | null,
  fn: RerankFn | null,
): Promise<RerankResult> {
  const all = [...opts.entries];
  if (!all.length) return { kept: [], scores: [], status: "skipped", reason: "无候选" };
  if (!cfg || !fn) return { kept: all, scores: [], status: "skipped", reason: "未配置重排模型" };

  // 相关性判定用「L0 摘要 + 原文锚点」的组合文本，而非单一 text。
    //
    // text 可能已被装配"加深"成 overview/full，l0 是纯摘要。两者信息互补：
    //   - 摘要提供"这条在回答什么"的语义（对"风格"这类短查询，摘要 0.73 >> 原文 0.49）；
    //   - 原文保留专有名词锚点（对"docker"这类查询，摘要被 LLM 泛化丢锚点只剩 0.48，
    //     原文 0.61 才能救回）。
    // 只用其一都会在相反方向漏答；组合后四类实测均 ≥ 0.5。
    const docs = all.map((e) => {
      const l0 = (e.l0 ?? "").replace(/\s+/g, " ").trim();
      const text = (e.text ?? "").replace(/\s+/g, " ").trim();
      const doc = l0 && text && text !== l0 ? `${l0}\n${text.slice(0, 400)}` : text || l0;
      return doc.slice(0, 500);
    });

  let scores: RerankScore[];
  try {
    scores = await withTimeout(fn(cfg, opts.query, docs), opts.timeoutMs);
  } catch (err) {
    log.warn({ err: String(err).slice(0, 200), n: docs.length }, "重排失败，保留原顺序");
    return { kept: all, scores: [], status: "failed", reason: `重排调用失败：${String(err).slice(0, 100)}` };
  }

  if (!scores.length) {
    return { kept: all, scores: [], status: "failed", reason: "重排返回空结果" };
  }

  // 按分数降序；同分保持原检索名次
  const ranked = [...scores].sort((a, b) => b.score - a.score);
  const above = ranked.filter((s) => s.score >= opts.minScore);

    /**
     * 只保留达到相关性下限的条目；**不再"至少保一条"**。
     *
     * 旧逻辑 `(above.length ? above : ranked.slice(0,1))` 在全部低于阈值时
     * 仍强制保留最高分那条——但这与裁决的"宁缺勿滥"铁律直接冲突：
     * 实测闲聊/纯算术查询 rerank 最高分只有 0.32，也会被这条兜底强行注入，
     * 导致本应跳过的查询稳定漏出一条噪音（精确率与跳过正确率双杀）。
     * rerank 是精排环节，它的分数就是最后的相关性判据——低于下限就该是空。
     */
    const picked = above.slice(0, opts.maxKeep);

  return {
    kept: picked.map((s) => all[s.index]!).filter(Boolean),
    scores,
    status: "reranked",
    reason: `重排完成：最高 ${ranked[0]!.score.toFixed(3)}，保留 ${picked.length} 条 ≥ ${opts.minScore}`,
  };
}

/**
 * 调用重排 HTTP 端点。按 cfg.provider 选择协议。
 *
 * 与具体厂商无关：协议由模型条目的 provider 决定，换供应商只需在「模型」页
 * 改条目，不需要改代码。
 *
 *   dashscope → `{base}/api/v1/services/rerank/text-rerank/text-rerank`
 *     req  { model, input: { query, documents }, parameters: { top_n, return_documents } }
 *     resp { output: { results: [{ index, relevance_score }] } }
 *   openai    → `{base}/rerank`
 *     req  { model, query, documents, top_n }
 *     resp { results: [{ index, relevance_score }] }（部分实现用 relevanceScore / score）
 */
export const rerankFn: RerankFn = async (cfg, query, documents) => {
  if (cfg.provider === "openai") return openaiRerank(cfg, query, documents);
  return dashscopeRerank(cfg, query, documents);
};

async function dashscopeRerank(cfg: RerankConfig, query: string, documents: string[]): Promise<RerankScore[]> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/api/v1/services/rerank/text-rerank/text-rerank`;
  const body = {
    model: cfg.model,
    input: { query, documents },
    parameters: { top_n: documents.length, return_documents: false },
  };
  const json = await postJson(url, cfg.apiKey, body);
  const out = (json as { output?: { results?: RawRerankItem[] } })?.output?.results ?? [];
  return normalizeScores(out);
}

async function openaiRerank(cfg: RerankConfig, query: string, documents: string[]): Promise<RerankScore[]> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/rerank`;
  const body = { model: cfg.model, query, documents, top_n: documents.length };
  const json = await postJson(url, cfg.apiKey, body);
  const out = (json as { results?: RawRerankItem[] })?.results ?? [];
  return normalizeScores(out);
}

/** 结果项字段名各家不一，这里统一：index + relevance_score | relevanceScore | score。 */
interface RawRerankItem {
  index?: number;
  relevance_score?: number;
  relevanceScore?: number;
  score?: number;
}

function normalizeScores(items: RawRerankItem[]): RerankScore[] {
  return items
    .map((r) => ({
      index: r.index,
      score: r.relevance_score ?? r.relevanceScore ?? r.score,
    }))
    .filter((r): r is RerankScore => typeof r.index === "number" && typeof r.score === "number");
}

async function postJson(url: string, apiKey: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`rerank ${res.status}: ${detail}`);
  }
  return res.json();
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
