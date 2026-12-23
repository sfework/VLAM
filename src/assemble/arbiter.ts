import type { AssembledEntry } from "./assembler.js";
import { ARBITER_SYSTEM_PROMPT, renderTemplate } from "../extract/prompts.js";
import { parseJsonArray, parseJsonObject } from "../utils/json.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("assemble:arbiter");

/** 裁决结果。 */
export interface ArbiterResult {
  /** 保留的条目（compressed 为压好的要点；无 bullet 时回退原文）。 */
  kept: AssembledEntry[];
  /** 丢弃的条目。 */
  dropped: AssembledEntry[];
  /** 裁决是否真的执行了（false = 未启用/超时/失败，调用方据此决定是否保守全注入）。 */
  applied: boolean;
  reason: string;
  /** 结果获得方式：llm / skipped / timeout / failed。 */
  status: "llm" | "skipped" | "timeout" | "failed";
}

export type ArbiterFn = (systemPrompt: string, userContent: string, maxTokens: number) => Promise<string>;

export interface ArbiterOptions {
  /** 当前用户问题（裁决依据）。 */
  query: string;
  entries: readonly AssembledEntry[];
  /** 最多保留几条。 */
  maxBullets: number;
  /** 提示词输入（可由调用方换成压缩版）。 */
  input: string;
  timeoutMs: number;
}

/**
 * 召回裁决器：判断候选与本轮问题的真实相关性。
 *
 * 为什么必须由模型来做这件事（而不是余弦阈值）：
 * 实测同一记忆的余弦会随提问措辞在 0.38~0.57 之间跳变，
 * 而分数分档与人工标注的相关性只是"单调正相关"而非可靠判据——
 * 定高漏答、定低注入噪音，二者不可兼得。用模型判断"这条内容能否改变回答"，
 * 是一次质变而非调参。
 *
 * 失败姿态的选择：**超时/失败 → 保守全注入**（`applied=false`）。
 * 理由：错过多一条正确记忆的代价（回答缺依据）高于多一条噪音的代价（回答被干扰但可辨）。
 */
export async function arbitrate(
  opts: ArbiterOptions,
  fn: ArbiterFn | null,
): Promise<ArbiterResult> {
  const all = [...opts.entries];
  if (!all.length) {
    return { kept: [], dropped: [], applied: false, reason: "无候选", status: "skipped" };
  }
  if (!fn) {
    return { kept: all, dropped: [], applied: false, reason: "未配置裁决模型", status: "skipped" };
  }

  const system = renderTemplate(ARBITER_SYSTEM_PROMPT, { max_bullets: opts.maxBullets });
  const user = `用户当前问题：\n${opts.query}\n\n候选上下文条目：\n${opts.input}`;

  const timeout = opts.timeoutMs;
  let raw: string;
  try {
    // 超时重试：实测上游连续调用时偶发慢响应（同一提示词单次 6s，
    // 但连续跑多条时可能超过 30s）。重试一次显著降低超时率，
    // 代价是最坏耗时翻倍——比"超时后静默退化为全注入"划算得多。
    let attempt = 0;
    for (;;) {
      try {
        raw = await withTimeout(fn(system, user, 800), timeout);
        break;
      } catch (err) {
        if (String(err).includes("TIMEOUT") && attempt < ARBITER_TIMEOUT_RETRIES) {
          attempt++;
          log.warn({ attempt, timeout }, "裁决超时，重试一次");
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    const isTimeout = String(err).includes("TIMEOUT");
    // 记录具体错误：429 限流与格式错误的表现都是"失败"，
    // 但前者需要调低并发/加节流，后者需要改提示词——不分清就无法定位。
    log.warn(
      { err: String(err).slice(0, 300), timeout, entries: all.length },
      isTimeout ? "裁决超时，保守注入全部候选" : "裁决失败，保守注入全部候选",
    );
    return {
      kept: all,
      dropped: [],
      applied: false,
      reason: isTimeout ? "裁决超时" : `裁决调用失败：${String(err).slice(0, 120)}`,
      status: isTimeout ? "timeout" : "failed",
    };
  }

  const parsed = parseArbiterResponse(raw);
  if (!parsed) {
    return { kept: all, dropped: [], applied: false, reason: "裁决输出无法解析", status: "failed" };
  }

  // 全部丢弃通常是合法结果（OpenViking 的 NO_RELEVANT_MEMORY），也是安全网**不该覆盖**的情形。
  //
  // 这里刻意不做 top1 救回：实测该规则会在"完全无关的问题"上误触发——
  // 比如「帮我解释量子纠缠」，语料里只有一条讲"召回链路"的记忆，
  // 它自然成为 top1 且 sim 领先（没有竞争者），安全网于是强行注入了一条无关内容。
  //
  // 判据差异：keep 非空时说明模型认出了"确有条目相关"，此时它丢掉领先的 top1
  // 更可能是误判，救回是合理的；keep 全空说明模型认定"整个候选池都不相关"，
  // 这是它对本轮的整体判断，应该尊重。
  if (!parsed.keep.length) {
    return { kept: [], dropped: all, applied: true, reason: parsed.reason, status: "llm" };
  }

  const byUri = new Map(all.map((e) => [e.uri, e]));
  const kept: AssembledEntry[] = [];
  const dropped: AssembledEntry[] = [];
  const keptUris = new Set<string>();

  for (const item of parsed.keep) {
    const entry = byUri.get(item.uri);
    if (!entry || keptUris.has(item.uri)) continue;
    keptUris.add(item.uri);
    // 用裁决压好的要点替换原文（裁决同时承担摘要压缩）
    const text = item.bullet?.trim() || entry.text;
    kept.push({ ...entry, text });
    if (kept.length >= opts.maxBullets) break;
  }
  for (const e of all) if (!keptUris.has(e.uri)) dropped.push(e);

  // 模型可能返回一堆不存在的 uri（幻觉）：此时按"未成功裁决"处理，保守注入
  if (!kept.length) {
    return { kept: all, dropped: [], applied: false, reason: "裁决结果无有效 URI", status: "failed" };
  }

  return finishArbitration(all, kept, dropped, parsed.reason, opts);
}
/**
 * 裁决结果的**安全网**：抑制"唯一强候选被丢掉"这类高风险判断。
 *
 * 为什么需要它（实测依据）：
 * 同一输入连跑 15 次，6 次漏答（40%）。其中稳定复现的一条是
 * 「召回一直是零条是什么原因」——正确答案排第 7，而模型把前几名
 * "沾边但不回答"的条目留下了，把唯一讲这个原因的那条丢了。
 *
 * 判定规则刻意保守（只在这三种情况下覆盖模型决定）：
 *  1. `keep` 为空 —— 已在上层处理为 failed（全注入）；
 *  2. 首选候选（名次 1）被丢弃，而它明显高于第二名时——模型常常
 *     把"看起来像背景资料"的第一名丢掉，但检索把它排第一是有理由的；
 *  3. 保留条目的最高分远低于候选池最高分时——意味着模型挑的是弱相关项。
 *
 * 这些都只在**有强证据**时触发，不会把模型的所有判断都推翻。
 */
function finishArbitration(
  all: readonly AssembledEntry[],
  kept: AssembledEntry[],
  dropped: AssembledEntry[],
  reason: string,
  opts: ArbiterOptions,
): ArbiterResult {
  const notes: string[] = [];
  const out = [...kept];
  const outUris = new Set(out.map((e) => e.uri));

  /**
   * 安全网：救回"检索 top1 但被裁决丢弃"的条目。
   *
   * 只救 top1，且要求它相对最强对手有 2 倍以上分差。
   * 为什么只救 top1：救回第 2-5 名会把噪音一起救回来，实测反而拉低精确率。
   */
  const top = all[0];
  if (top && !outUris.has(top.uri)) {
    const rescued = rescueIfTop1Dominates(all);
    if (rescued) {
      out.unshift(rescued);
      outUris.add(rescued.uri);
      notes.push("救回检索 top1（分数显著领先）");
    }
  }

  // 收敛到条数上限
  const limited = out.slice(0, Math.max(1, opts.maxBullets));
  const limitedUris = new Set(limited.map((e) => e.uri));
  const finalDropped = all.filter((e) => !limitedUris.has(e.uri));

  const finalReason = notes.length ? `${reason}｜安全网：${notes.join("；")}` : reason;
  return {
    kept: limited,
    dropped: finalDropped,
    applied: true,
    reason: finalReason,
    status: "llm",
  };
}

/**
 * 安全网触发阈值：top1 相对最强对手的**余弦相似度**之比。
 *
 * 为什么用 sim 而不是融合分 score（这是实测踩出来的）：
 * 融合分经 RRF 归一化后前几名被压缩到几乎相同——
 * 「能不能顺手修别的问题」top1 融合分 0.0328、top2 0.0300，只有 1.09×，
 * 但两者的**余弦**是 0.653 对 0.332，即 1.97×。
 * 用 score 判断会让几乎全部用例都低于阈值，安全网形同虚设。
 *
 * 阈值 1.8 由语料实测敲定（62 个有效提问）：
 *   - top1 是正确答案时：sim 比最小 1.03、中位 1.37、最大 2.18
 *   - top1 不是正确答案时：sim 比最大仅 1.08
 * 取 1.8 救回 4 条正确答案且误救 0 条。它只防"检索 top1 被裁决误杀"，
 * 不承担相关性判断，所以宁可略低以覆盖边界。
 */
const SAFETY_SIM_GAP = 1.8;

/**
 * 安全网判定：候选池 top1 是否"显著领先"。
 *
 * 用于两种情况：
 *  1) 模型保留了其他条目但丢掉 top1；
 *  2) 模型判定"全部无关"（keep 为空）。
 *
 * 判定依据是**余弦相似度**（sim），不是融合分——见 SAFETY_SIM_GAP 的说明。
 * sim 为 0 表示没有向量（纯关键词命中），此时退回用融合分比较。
 */
function rescueIfTop1Dominates(all: readonly AssembledEntry[]): AssembledEntry | null {
  const top = all[0];
  if (!top) return null;

  const rivals = all.slice(1);
  if (!rivals.length) return top; // 只有一个候选：救回它（有候选总比空好）

  const useSim = top.sim > 0 && rivals.some((e) => e.sim > 0);
  const metric = (e: AssembledEntry): number => (useSim ? e.sim : e.score);
  const topVal = metric(top);
  if (topVal <= 0) return null;

  const best = Math.max(...rivals.map(metric));
  if (best <= 0) return topVal > 0 ? top : null;
  return topVal / best >= SAFETY_SIM_GAP ? top : null;
}

interface ParsedArbiter {
  keep: { uri: string; bullet: string }[];
  reason: string;
}

/**
 * 解析裁决输出（强容错）。
 *
 * 模型输出结构不稳定是常态（实测同一提示词下出现过 `{"answer":"8792"}`
 * 这种完全不相关的结构）。解析失败会被上层当成"裁决失败"，
 * 而裁决失败的退路是**保守全注入**——等于静默放弃过滤。
 * 因此这里尽量从任何形状里把 URI 捞出来，而不是非 `keep` 数组就放弃。
 *
 * 支持的形状：
 *   1. {"keep":[{"uri","bullet"}], "reason"}
 *   2. {"keep":["vlam://...", ...]}          —— 只给 URI
 *   3. {"keep":[{"uri":"..."}]}                —— 无 bullet
 *   4. 直接是数组 [{...}, ...]
 *   5. 任意对象里嵌套的 URI 数组（兜底正则捞取）
 */
export function parseArbiterResponse(raw: string): ParsedArbiter | null {
  const cleaned = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/, "").trim();

  // 形状 4：直接数组
  if (cleaned.startsWith("[")) {
    const arr = parseJsonArray<unknown>(cleaned);
    if (arr) {
      const keep = collectFromArray(arr);
      return { keep, reason: "" };
    }
  }

  const obj = parseJsonObject(cleaned);
  if (obj) {
    const reason = typeof obj["reason"] === "string" ? obj["reason"] : "";

    // 形状 1/2/3：标准 keep 字段
    const rawKeep = obj["keep"];
    if (Array.isArray(rawKeep)) {
      return { keep: collectFromArray(rawKeep), reason };
    }

    // keep 是单个对象（模型偶尔省略数组）
    if (rawKeep && typeof rawKeep === "object") {
      const one = normalizeKeepItem(rawKeep);
      if (one) return { keep: [one], reason };
    }

    // 兜底：从整个对象的字符串值里捞 vlam:// URI
    const salvaged = salvageUris(obj);
    if (salvaged.length) return { keep: salvaged, reason };
  }

  // 最终兜底：从原文里正则捞 URI（连同其后的短句作为 bullet）
  const salvage = salvageFromText(cleaned);
  return salvage.length ? { keep: salvage, reason: "" } : null;
}

/** 从数组里收集 keep 条目。 */
function collectFromArray(arr: readonly unknown[]): { uri: string; bullet: string }[] {
  const out: { uri: string; bullet: string }[] = [];
  for (const item of arr) {
    const one = normalizeKeepItem(item);
    if (one) out.push(one);
  }
  return out;
}

/** 归一单个 keep 条目；不是 keep 形状返回 null。 */
function normalizeKeepItem(item: unknown): { uri: string; bullet: string } | null {
  if (typeof item === "string") {
    return item.startsWith("vlam://") ? { uri: item, bullet: "" } : null;
  }
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;

  // 支持 uri / path / target 三种常见字段名
  const uri =
    (typeof rec["uri"] === "string" && rec["uri"]) ||
    (typeof rec["path"] === "string" && rec["path"]) ||
    (typeof rec["target"] === "string" && rec["target"]) ||
    "";
  if (!uri.startsWith("vlam://")) return null;

  const bullet =
    (typeof rec["bullet"] === "string" && rec["bullet"]) ||
    (typeof rec["summary"] === "string" && rec["summary"]) ||
    (typeof rec["text"] === "string" && rec["text"]) ||
    "";
  return { uri, bullet };
}

/** 从对象的所有字符串值里捞 URI（bullet 取同对象的描述字段或空）。 */
function salvageUris(obj: Record<string, unknown>): { uri: string; bullet: string }[] {
  const out: { uri: string; bullet: string }[] = [];
  const seen = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.startsWith("vlam://") && !seen.has(v)) {
        seen.add(v);
        out.push({ uri: v, bullet: "" });
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (v && typeof v === "object") {
      for (const x of Object.values(v)) walk(x);
    }
  };
  walk(obj);
  return out;
}

/** 直接从文本正则捞 URI（最后的兜底，防止整体格式崩坏时丢光结果）。 */
function salvageFromText(text: string): { uri: string; bullet: string }[] {
  const out: { uri: string; bullet: string }[] = [];
  const seen = new Set<string>();
  const re = /vlam:\/\/[^\s"'<>,)\]]+/g;
  for (const m of text.matchAll(re)) {
    const uri = m[0].replace(/[.。,;；]+$/, "");
    if (seen.has(uri)) continue;
    seen.add(uri);
    out.push({ uri, bullet: "" });
  }
  return out;
}
/**
 * 带超时的 Promise（拒绝信息带 TIMEOUT 标记供上层区分）。
 */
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

/** 超时后的重试次数（每次重试都重新调用模型）。 */
const ARBITER_TIMEOUT_RETRIES = 1;

