import type { SettingsService } from "../settings/service.js";
import type { FsService } from "../fs/service.js";
import { memoryDir } from "../fs/service.js";
import type { ConversationRow } from "./conversation-repo.js";
import { CONFLICT_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT } from "../extract/prompts.js";
import { parseJsonArray, parseJsonObject } from "../utils/json.js";
import { Retriever } from "../retrieve/retriever.js";
import { createLogger } from "../infra/logger.js";
import { MEMORY_TYPES, type MemoryType } from "../fs/uri.js";

const log = createLogger("memory:extract");

export type LlmFn = (systemPrompt: string, userContent: string, maxTokens: number) => Promise<string>;

/** 一条提取出的记忆。 */
export interface ExtractedMemory {
  type: MemoryType;
  content: string;
  priority: number;
  /** 更新已有记忆时给出其 URI。 */
  uri?: string;
  reason?: string;
}

/** 冲突决策。 */
export interface ConflictDecision {
  action: "add" | "update" | "skip" | "delete";
  targetUri?: string;
  mergedContent?: string;
  mergedPriority?: number;
  reason?: string;
}

/** 一次提取的审计记录（对应 OpenViking 的 memory_diff.json）。 */
export interface MemoryDiff {
  archiveUri: string;
  extractedAt: string;
  operations: {
    adds: { uri: string; memoryType: string; after: string }[];
    updates: { uri: string; memoryType: string; before: string; after: string }[];
    deletes: { uri: string; memoryType: string; deletedContent: string }[];
    skips: { content: string; reason: string }[];
  };
  summary: { totalAdds: number; totalUpdates: number; totalDeletes: number; totalSkips: number };
}

export interface ExtractDeps {
  settings: SettingsService;
  fs: FsService;
  retriever: Retriever;
  /** 提取模型（记忆提取 + 冲突合并）。 */
  llm: LlmFn | null;
}

/**
 * 记忆提取器（两阶段，对齐 OpenViking 的 SessionCompressorV3 + MemoryUpdater）。
 *
 * 阶段一：从对话切片中**一次**提取全部候选记忆（按 type 分类，含优先级）。
 * 阶段二：为每条候选做冲突检测——用混合检索找出可能重叠的已有记忆，
 *         再由模型判定 add / update / skip / delete，最后落盘到对应目录。
 *
 * 为什么要有阶段二：没有它，同一事实会在每次提交时重复累积，
 * 记忆库会变成"同一句话的 N 个版本"，检索时互相挤占名额。
 *
 * 落盘位置遵循目录约定：`memories/{type}/{slug}.md`。
 * 文件名用内容哈希前 12 位而非序号——同一内容重复提取会命中同一 URI，
 * 天然去重；不同内容不会互相覆盖。
 */
export class MemoryExtractor {
  private readonly deps: ExtractDeps;

  constructor(deps: ExtractDeps) {
    this.deps = deps;
  }

  /** 只做提取（不落盘），供预览与测试。 */
  async extract(messages: readonly ConversationRow[]): Promise<ExtractedMemory[]> {
    const { settings } = this.deps;
    if (!this.deps.llm) {
        // 未配置模型不是"提取出 0 条"——两者语义完全不同，不能静默降级。
        // 前者会假装提交完成而实际什么都没记，比失败更危险（静默失效）。
        // 抛错让 complete() 走 failed 分支，错误信息进 lastError，会话列表一眼可见。
        throw new Error("未配置记忆 LLM（memory_llm），无法提取记忆");
    }
    const enabled = enabledTypes(settings.getString("memory_types"));
    if (!enabled.length) return [];

    const transcript = messages
      .map((m) => `[${m.role}] ${m.content}`)
      .join("\n\n")
      .slice(0, 60_000);

    const system = EXTRACT_SYSTEM_PROMPT.replace("{types}", enabled.join("/"));
    let raw: string;
    try {
      raw = await this.deps.llm(system, `## 对话记录\n${transcript}\n\n请提取值得长期保留的记忆。`, 2000);
    } catch (err) {
          // 调用失败 ≠ 提取出 0 条：同样不能静默。抛错让 complete() 记失败并重试，
          // 否则一次 LLM 抖动就会让整批对话"完成"但什么都没提取。
          throw new Error(`记忆提取调用失败：${String(err)}`);
    }

    const parsed = parseJsonArray<Record<string, unknown>>(raw);
    if (!parsed) {
      log.warn({ raw: raw.slice(0, 300) }, "提取输出无法解析");
          throw new Error("记忆提取输出无法解析为 JSON");
    }

    const out: ExtractedMemory[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const type = normalizeType(item["type"]);
      if (!type || !enabled.includes(type)) continue;
      const content = typeof item["content"] === "string" ? item["content"].trim() : "";
      if (!content || content.length < 4) continue;
      const priority = typeof item["priority"] === "number" ? clampPriority(item["priority"]) : 60;
      const uri = typeof item["uri"] === "string" && item["uri"].startsWith("vlam://") ? item["uri"] : undefined;
      const reason = typeof item["reason"] === "string" ? item["reason"] : undefined;
      out.push({ type, content, priority, uri, reason });
    }
    return out;
  }

  /**
   * 完整流程：提取 → 冲突合并 → 落盘 → 返回审计。
   *
   * @param archiveUri 本次归档目录 URI（写 memory_diff 用）
   */
  async run(
    projectId: string,
    messages: readonly ConversationRow[],
    archiveUri: string,
  ): Promise<MemoryDiff> {
    const diff: MemoryDiff = {
      archiveUri,
      extractedAt: new Date().toISOString(),
      operations: { adds: [], updates: [], deletes: [], skips: [] },
      summary: { totalAdds: 0, totalUpdates: 0, totalDeletes: 0, totalSkips: 0 },
    };

    const candidates = await this.extract(messages);
    if (!candidates.length) return diff;

    for (const mem of candidates) {
      const decision = await this.decideConflict(projectId, mem);
      try {
        this.applyDecision(projectId, mem, decision, diff);
      } catch (err) {
        log.warn({ err: String(err), content: mem.content.slice(0, 80) }, "记忆落盘失败");
        diff.operations.skips.push({ content: mem.content, reason: "落盘失败" });
      }
    }

    diff.summary = {
      totalAdds: diff.operations.adds.length,
      totalUpdates: diff.operations.updates.length,
      totalDeletes: diff.operations.deletes.length,
      totalSkips: diff.operations.skips.length,
    };
    log.info(
      { projectId, adds: diff.summary.totalAdds, updates: diff.summary.totalUpdates, deletes: diff.summary.totalDeletes, skips: diff.summary.totalSkips },
      "记忆提取完成",
    );
    return diff;
  }

  /**
   * 冲突检测。
   *
   * 无 LLM 或检出不到相似项 → 直接 add（保守：宁可多一条也不丢信息）。
   * 检出相似项 → 一次模型调用判定动作。
   */
  async decideConflict(projectId: string, mem: ExtractedMemory): Promise<ConflictDecision> {
    // 显式指定了 uri → 直接更新该条
    if (mem.uri) {
      const node = this.deps.fs.nodes.get(mem.uri);
      if (node) return { action: "update", targetUri: mem.uri, mergedContent: mem.content, mergedPriority: mem.priority };
    }

    const hits = await this.deps.retriever.search(mem.content.slice(0, 500), {
      targetUris: [memoryDir(projectId)],
      limit: 5,
      scoreThreshold: 0.35,
    });
    const similar = hits.filter((h) => h.node.body.trim());
    if (!similar.length) return { action: "add", reason: "无相似记忆" };
    if (!this.deps.llm) return { action: "add", reason: "无判定模型，保守新增" };

    const pool = similar.map((h) => ({
      uri: h.node.uri,
      type: h.node.memoryType ?? "entities",
      priority: Number(h.node.meta["priority"] ?? 60),
      content: h.node.body.slice(0, 800),
    }));

    const user = [
      `## 新提取的记忆\n类型：${mem.type}\n优先级：${mem.priority}\n正文：${mem.content}`,
      `## 已有相似记忆\n${JSON.stringify(pool, null, 2)}`,
    ].join("\n\n");

    try {
      const raw = await this.deps.llm(CONFLICT_SYSTEM_PROMPT, user, 800);
      const obj = parseJsonObject(raw);
      if (!obj) return { action: "add", reason: "判定输出无法解析" };
      const action = normalizeAction(obj["action"]);
      const targetUri = typeof obj["target_uri"] === "string" ? obj["target_uri"] : undefined;
      const mergedContent = typeof obj["merged_content"] === "string" ? obj["merged_content"].trim() : undefined;
      const mergedPriority =
        typeof obj["merged_priority"] === "number" ? clampPriority(obj["merged_priority"]) : undefined;
      const reason = typeof obj["reason"] === "string" ? obj["reason"] : undefined;

      // update/delete 必须指向候选池里的真实 URI（防模型幻觉出无效目标）
      if ((action === "update" || action === "delete") && !pool.some((p) => p.uri === targetUri)) {
        return { action: "add", reason: "判定目标不在候选池，降级为新增" };
      }
      if (action === "update" && !mergedContent) {
        return { action: "update", targetUri, mergedContent: mem.content, mergedPriority: mem.priority, reason };
      }
      return { action, targetUri, mergedContent, mergedPriority, reason };
    } catch (err) {
      log.warn({ err: String(err) }, "冲突判定失败，降级新增");
      return { action: "add", reason: "判定调用失败" };
    }
  }

  /** 应用决策（落盘 + 审计）。 */
  private applyDecision(projectId: string, mem: ExtractedMemory, decision: ConflictDecision, diff: MemoryDiff): void {
    const fs = this.deps.fs;

    switch (decision.action) {
      case "skip":
        diff.operations.skips.push({ content: mem.content, reason: decision.reason ?? "已存在" });
        return;

      case "delete": {
        const uri = decision.targetUri!;
        const node = fs.nodes.get(uri);
        if (!node) {
          diff.operations.skips.push({ content: mem.content, reason: "删除目标已不存在" });
          return;
        }
        fs.remove(uri, false);
        diff.operations.deletes.push({ uri, memoryType: node.memoryType ?? mem.type, deletedContent: node.body });
        // 被取代的事实同时以新内容存一份（delete 表示"旧的不再成立"，但新结论仍要记）
        this.writeMemory(projectId, mem, diff);
        return;
      }

      case "update": {
        const uri = decision.targetUri!;
        const node = fs.nodes.get(uri);
        if (!node) {
          this.writeMemory(projectId, mem, diff);
          return;
        }
        const content = decision.mergedContent ?? mem.content;
        const priority = decision.mergedPriority ?? mem.priority;
        fs.write(uri, content, { meta: { priority, memoryType: node.memoryType ?? mem.type, updatedBy: "extract" } });
        diff.operations.updates.push({ uri, memoryType: node.memoryType ?? mem.type, before: node.body, after: content });
        return;
      }

      case "add":
      default:
        this.writeMemory(projectId, mem, diff);
        return;
    }
  }

  /** 新增一条记忆到 `memories/{type}/{slug}.md`。 */
  private writeMemory(projectId: string, mem: ExtractedMemory, diff: MemoryDiff): string {
    const dir = memoryDir(projectId, mem.type);
    const slug = contentSlug(mem.content);
    const uri = `${dir.replace(/\/+$/, "")}/${slug}.md`;
    this.deps.fs.write(uri, mem.content, {
      meta: { priority: mem.priority, memoryType: mem.type, source: diff.archiveUri, extractedAt: diff.extractedAt },
      tags: [mem.type],
    });
    diff.operations.adds.push({ uri, memoryType: mem.type, after: mem.content });
    return uri;
  }

  /** 写审计文件到归档目录。 */
  writeDiff(archiveUri: string, diff: MemoryDiff): void {
    try {
      this.deps.fs.write(`${archiveUri.replace(/\/+$/, "")}/memory_diff.json`, JSON.stringify(diff, null, 2), {
        meta: { kind: "memory_diff" },
      });
      this.deps.fs.write(`${archiveUri.replace(/\/+$/, "")}/.done`, diff.extractedAt, { meta: { kind: "done" } });
    } catch (err) {
      log.warn({ err: String(err), archiveUri }, "写审计文件失败");
    }
  }

  /** 归档目录的 L0：一句话总结本次提交。 */
  writeArchiveSummary(projectId: string, archiveUri: string, diff: MemoryDiff, messages: readonly ConversationRow[]): void {
    const userMsgs = messages.filter((m) => m.role === "user").map((m) => m.content.slice(0, 80));
    const head = userMsgs[0] ?? "（无用户消息）";
    const abstract = truncate(
      `会话归档：${head}｜提取 新增${diff.summary.totalAdds} 更新${diff.summary.totalUpdates} 删除${diff.summary.totalDeletes}`,
      256,
    );
    try {
      this.deps.fs.write(archiveUri, "", { meta: { kind: "archive", projectId, messageCount: messages.length } });
      this.deps.fs.nodes.setSummary(archiveUri, abstract, `${abstract}\n\n用户消息：\n${userMsgs.map((m) => `- ${m}`).join("\n")}`);
      const node = this.deps.fs.nodes.get(archiveUri);
      if (node) {
        this.deps.fs.index.reindexFts(node);
        this.deps.fs.semanticQueue.enqueue(node.uri, node.projectId, "reindex");
      }
    } catch (err) {
      log.warn({ err: String(err) }, "写归档摘要失败");
    }
  }
}

// ── 辅助 ──

function normalizeType(v: unknown): MemoryType | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (MEMORY_TYPES as readonly string[]).includes(s) ? (s as MemoryType) : null;
}

function normalizeAction(v: unknown): ConflictDecision["action"] {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "update" || s === "skip" || s === "delete") return s;
  return "add";
}

function clampPriority(v: number): number {
  if (!Number.isFinite(v)) return 60;
  return Math.min(100, Math.max(0, Math.round(v)));
}

/** 内容指纹 → 文件名（同内容同 URI，天然幂等）。 */
export function contentSlug(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0").slice(0, 4)}`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** 记忆类型清单解析。 */
export function enabledTypes(raw: string): MemoryType[] {
  const set = new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return MEMORY_TYPES.filter((t) => set.has(t));
}

