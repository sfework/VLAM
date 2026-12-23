import type { SettingsService } from "../settings/service.js";
import { parseModelBinding } from "../settings/service.js";
import { chatComplete, type LlmCallConfig } from "./client.js";
import type { PlannerFn } from "../retrieve/intent.js";
import type { ArbiterFn } from "../assemble/arbiter.js";
import type { SummarizeFn } from "../extract/summary.js";
import type { LlmFn } from "../memory/extractor.js";
import type { ScoreFn } from "../assemble/pointwise.js";
import { rerankFn, type RerankConfig, type RerankFn } from "../assemble/rerank.js";

/**
 * LLM 调用适配层。
 *
 * 把设置里的四个模型绑定（gateway_llm / memory_llm / query_planner / embedding_model）
 * 转成各层需要的函数签名。集中在这一处的三个理由：
 *  1) 查询规划器与裁决器共用 `query_planner`，缺省回退 `memory_llm`——
 *     单模型部署也能跑，只是规划与提取会抢同一个模型；
 *  2) 所有内部调用统一走 `chatComplete`（带超时、json 模式、usage 回调）；
 *  3) 未配置时返回 null，各层据此走降级路径，而不是抛错。
 */

/** 从设置读取一个 LLM 绑定；未配置返回 null。 */
function resolve(settings: SettingsService, key: string): LlmCallConfig | null {
  try {
    return settings.getResolvedLlmConfig(key);
  } catch {
    return null;
  }
}

/** 查询规划 / 裁决共用：优先 query_planner，回退 memory_llm。 */
export function resolvePlannerConfig(settings: SettingsService): LlmCallConfig | null {
  return resolve(settings, "query_planner") ?? resolve(settings, "memory_llm");
}

/**
 * 让步式重试：上游限流（429）时退避再试。
 *
 * 为什么必须做（而不是让调用失败）：免费/低配额上游会在连续调用时返回 429。
 * 裁决失败会退化为"保守全注入"——看起来不报错，但**静默地把精确率打回原形**。
 * 实测 52 次裁决全部因 429 失败，结果一条都没被过滤，精确率停在 22%。
 * 这种静默降级比直接报错更危险，所以做有限次退避重试，
 * 重试后仍失败则如实标为 failed 供上层统计。
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const base = opts.baseDelayMs ?? 800;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err);
      const retryable =
        msg.includes("429") ||
        msg.includes("速率限制") ||
        msg.includes("rate limit") ||
        msg.includes("ECONNRESET") ||
        msg.includes("ETIMEDOUT") ||
        msg.includes("socket hang up");
      // 解析类/配置类错误重试无意义，直接上抛
      if (!retryable || i === attempts - 1) break;
      // 指数退避 + 抖动：并发场景下避免同时重试再次撞限
      const wait = base * 2 ** i + Math.floor(Math.random() * 300);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

/**
 * 构造 cross-encoder 重排配置。
 *
 * 与 LLM / embedding 完全同构：从 `rerank_model` 绑定解析出条目，条目提供
 * 地址、凭据、模型名与协议（provider）。不再有「key 留空就偷偷回退 embedding 凭据」
 * 的隐式行为——迁移时已把回退后的凭据固化进条目，之后一切显式可见。
 *
 * 返回 null 表示未配置可用凭据，调用方据此降级到 pointwise/listwise。
 */
export function rerankConfigFrom(settings: SettingsService): RerankConfig | null {
  let entry;
  try {
    entry = settings.getResolvedModel("rerank_model");
  } catch {
    return null;
  }
  if (!entry) return null;

  const binding = parseModelBinding(settings.getString("rerank_model"));
  const model = binding.modelName || entry.model;
  const baseUrl = entry.url.trim();
  if (!baseUrl || !model) return null;
  return {
    baseUrl,
    apiKey: entry.key.trim(),
    model,
    provider: entry.provider,
  };
}

/**
 * 构造"生成型"调用函数（system + user → 文本）。
 *
 * temperature=0：摘要、裁决、规划都要求确定性输出，
 * 同一输入两次调用给出不同结果会让缓存与审计都失去意义。
 * 内置 429 退避重试：见 withRetry 的说明。
 */
export function makeGenerator(
  cfg: LlmCallConfig | null,
  timeoutMs = 30_000,
): (system: string, user: string, maxTokens: number) => Promise<string> {
  if (!cfg) {
    return async () => {
      throw new Error("LLM 未配置");
    };
  }
  return async (system: string, user: string) => {
    return withRetry(() =>
      chatComplete(
        cfg,
        [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        { temperature: 0, timeoutMs },
      ),
    );
  };
}

/** 查询规划器（未配置返回 null，调用方回退原话）。 */
export function plannerFrom(settings: SettingsService): PlannerFn | null {
  const cfg = resolvePlannerConfig(settings);
  if (!cfg) return null;
  const gen = makeGenerator(cfg, settings.getInt("retrieval_intent_timeout_ms") + 1000);
  return gen;
}

/** 裁决器（未配置返回 null，调用方不做裁决）。 */
export function arbiterFrom(settings: SettingsService): ArbiterFn | null {
  const cfg = resolvePlannerConfig(settings);
  if (!cfg) return null;
  const gen = makeGenerator(cfg, settings.getInt("recall_arbiter_timeout_ms") + 1000);
  return gen;
}

/** 摘要生成器（L0/L1；未配置返回 null，SemanticWorker 自动降级程序化）。 */
export function summarizerFrom(settings: SettingsService): SummarizeFn | null {
  const cfg = resolve(settings, "memory_llm");
  if (!cfg) return null;
  return makeGenerator(cfg, 45_000);
}

/** 记忆提取器（记忆提取 + 冲突判定）。 */
export function extractorLlmFrom(settings: SettingsService): LlmFn | null {
  const cfg = resolve(settings, "memory_llm");
  if (!cfg) return null;
  return makeGenerator(cfg, 90_000);
}

/**
 * 画像凝练调用（复用 memory_llm）。
 *
 * 超时取 45 秒而不是提取器的 90 秒：凝练输出只有一篇短文档，
 * 且失败时 ProfileRefiner 会保留原画像，不值得让提交链路等太久。
 */
export function profileLlmFrom(settings: SettingsService): LlmFn | null {
  const cfg = resolve(settings, "memory_llm");
  if (!cfg) return null;
  return makeGenerator(cfg, 45_000);
}

/**
 * Pointwise 相关性打分器：逐条判断"这条资料能否回答该问题"。
 *
 * 为什么用它替代 listwise 裁决（实测依据）：
 *   把 8~20 条候选一次交给模型挑，正确答案常被同主题干扰项淹没；
 *   逐条独立判断时正确答案稳定拿最高分（10 分 vs 无关项 0 分）。
 *   而且逐条可并行，8 条并发约 3.8 秒，不随条数线性增长。
 *
 * 输出约束：只允许 0-10 的整数，避免模型输出解释性文字导致解析失败。
 */
export function pointwiseScorerFrom(settings: SettingsService): ScoreFn | null {
  const cfg = resolvePlannerConfig(settings);
  if (!cfg) return null;
  const timeout = settings.getInt("recall_pointwise_timeout_ms");
  return async (query: string, document: string): Promise<number> => {
    const system =
      "你是相关性判定器。判断给定资料能否帮助回答用户的问题。\n" +
      "只输出一个 0-10 的整数，不要任何解释、标点或字母：\n" +
      "10 = 直接回答了问题\n" +
      "7-9 = 高度相关，包含关键信息\n" +
      "4-6 = 部分相关，提供背景\n" +
      "1-3 = 仅主题沾边，无实质帮助\n" +
      "0 = 完全无关";
    /**
     * **不要传 maxTokens**（实测踩坑）：
     * 上游 deepseek 把思考 token 计入 max_tokens，
     * 设 8 或 50 都会让输出变成空串（思考就把额度用完了），
     * 不传则正常返回 "10"。
     */
    const raw = await chatComplete(
      cfg,
      [
        { role: "system", content: system },
        { role: "user", content: `用户问题：${query}\n\n资料：${document}` },
      ],
      { temperature: 0, timeoutMs: timeout },
    );
    return Number(String(raw).match(/-?\d+/)?.[0] ?? 0);
  };
}

export type { SummarizeFn, PlannerFn, ArbiterFn, LlmFn };


