import type { SettingsService } from "../settings/service.js";
import type { ContextType } from "../fs/uri.js";
import { INTENT_SYSTEM_PROMPT } from "../extract/prompts.js";
import { parseJsonObject } from "../utils/json.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("retrieve:intent");

/** 一条规划查询。 */
export interface TypedQuery {
  query: string;
  contextType: ContextType;
  priority: number;
}

export interface QueryPlan {
  queries: TypedQuery[];
  reasoning: string;
  /** 结果获得方式。 */
  status: "llm" | "passthrough" | "empty" | "timeout" | "failed";
}

export type PlannerFn = (systemPrompt: string, userContent: string, maxTokens: number) => Promise<string>;

export interface PlanOptions {
  /** 当前用户消息（原样，不缩短——缩短会丢掉用户的偏好措辞）。 */
  message: string;
  /** 会话摘要（可为空）。 */
  summary?: string;
  /** 最近对话（角色 + 内容，取最后若干条）。 */
  recent?: readonly { role: string; content: string }[];
  timeoutMs: number;
  maxQueries: number;
}

/**
 * 查询规划器（意图分析）。
 *
 * 这是 OpenViking 与 NLAM 召回效果差距的第二大来源（第一是 L0 摘要）。
 * NLAM 的做法是"把用户原话直接当查询词"，问题在于：
 *  - "已重启"这类消息不含检索锚点，拿它检索只会命中泛词噪音；
 *  - "重启之后要做什么"这类追问的真实意图是"上次的待办"，字面词完全对不上；
 *  - 一句话里同时含多个需求时，单查询无法同时覆盖。
 *
 * 规划器把原话翻译成"用户视角的具体检索措辞"，并允许输出 0 条——
 * 闲聊、纯计算、自带全部信息的请求直接跳过检索，这是消除无关注入最干净的做法。
 *
 * 失败姿态：**回退透传原话**（`passthrough`），等同 NLAM 现状，不会更差。
 */
export async function planQueries(
  opts: PlanOptions,
  fn: PlannerFn | null,
): Promise<QueryPlan> {
  const message = opts.message.trim();
  if (!message) return { queries: [], reasoning: "空消息", status: "empty" };
  if (!fn) {
    return {
      queries: [{ query: message, contextType: "memory", priority: 3 }],
      reasoning: "未配置规划模型，使用原话",
      status: "passthrough",
    };
  }

  const user = [
    opts.summary?.trim() ? `## 会话摘要\n${opts.summary.trim()}` : "",
    opts.recent?.length ? `## 最近对话\n${formatRecent(opts.recent)}` : "",
    `## 当前用户消息\n${message}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let raw: string;
  try {
    raw = await withTimeout(fn(INTENT_SYSTEM_PROMPT, user, 600), opts.timeoutMs);
  } catch (err) {
    const isTimeout = String(err).includes("TIMEOUT");
    log.warn({ err: String(err) }, isTimeout ? "查询规划超时，回退原话" : "查询规划失败，回退原话");
    return {
      queries: [{ query: message, contextType: "memory", priority: 3 }],
      reasoning: isTimeout ? "规划超时，回退原话" : "规划失败，回退原话",
      status: isTimeout ? "timeout" : "failed",
    };
  }

  const parsed = parseQueryPlan(raw, opts.maxQueries);
  if (!parsed) {
    return {
      queries: [{ query: message, contextType: "memory", priority: 3 }],
      reasoning: "规划输出无法解析，回退原话",
      status: "failed",
    };
  }
  return parsed;
}

/** 解析规划输出（容忍缺字段、类型非法、query 为泛词）。 */
export function parseQueryPlan(raw: string, maxQueries: number): QueryPlan | null {
  const cleaned = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/, "").trim();
  const obj = parseJsonObject(cleaned);
  if (!obj) return null;

  const reasoning = typeof obj["reasoning"] === "string" ? obj["reasoning"] : "";
  const rawQueries = obj["queries"];
  if (!Array.isArray(rawQueries)) return null;

  const queries: TypedQuery[] = [];
  for (const q of rawQueries) {
    if (!q || typeof q !== "object") continue;
    const rec = q as Record<string, unknown>;
    const text = typeof rec["query"] === "string" ? rec["query"].trim() : "";
    if (!text) continue;
    const ct = normalizeContextType(rec["context_type"]);
    const p = typeof rec["priority"] === "number" ? Math.round(rec["priority"]) : 3;
    queries.push({ query: text, contextType: ct, priority: Math.min(5, Math.max(1, p)) });
    if (queries.length >= maxQueries) break;
  }

  // 按 priority 降序（高优先先检索，扇出顺序影响合并时的名次）
  queries.sort((a, b) => b.priority - a.priority);
  return { queries, reasoning, status: queries.length ? "llm" : "empty" };
}

function normalizeContextType(v: unknown): ContextType {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (s === "resource" || s === "resources") return "resource";
  if (s === "skill" || s === "skills") return "skill";
  return "memory";
}

/** 最近对话格式化：截断每条，控制提示词体积。 */
function formatRecent(recent: readonly { role: string; content: string }[]): string {
  return recent
    .slice(-5)
    .map((m) => `[${m.role}]: ${m.content.slice(0, 400)}`)
    .join("\n");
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

/** 便捷：从设置读取规划参数。 */
export function planOptionsFrom(
  settings: SettingsService,
  message: string,
  extras: { summary?: string; recent?: readonly { role: string; content: string }[] } = {},
): PlanOptions {
  return {
    message,
    summary: extras.summary,
    recent: extras.recent,
    timeoutMs: settings.getInt("retrieval_intent_timeout_ms"),
    maxQueries: settings.getInt("retrieval_intent_max_queries"),
  };
}
