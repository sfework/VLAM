import type { SettingsService } from "../settings/service.js";
import type { FsService } from "../fs/service.js";
import { memoryDir } from "../fs/service.js";
import { PROFILE_SYSTEM_PROMPT, renderTemplate } from "../extract/prompts.js";
import { cleanSummary } from "../extract/summary.js";
import type { LlmFn, MemoryDiff } from "./extractor.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("memory:profile");

/** 一次凝练的结果（写进提交日志，供会话页与日志页排查）。 */
export interface RefineResult {
  status: "updated" | "skipped" | "unchanged" | "failed";
  reason: string;
  chars?: number;
}

/** 交给模型的单条变更。 */
export interface ProfileChange {
  kind: "新增" | "更新" | "已失效";
  uri: string;
  type: string;
  content: string;
}

export interface ProfileRefinerDeps {
  settings: SettingsService;
  fs: FsService;
  /** 凝练模型（复用 memory_llm）；未配置时静默跳过。 */
  llm: LlmFn | null;
}

/**
 * 画像凝练器：把本次提交新增/变更的记忆合并进 `profile.md`。
 *
 * 为什么必须接上（这是全项目唯一"只靠内容质量兜底"的注入点）：
 * `profile.md` / `soul.md` 走快照常驻注入，**不参与检索、不参与裁决、
 * 不参与冷却账本**——召回链路里所有"无效内容过滤"都绕过了它。
 * 一旦写进过时内容，它会每轮误导模型且无法被召回机制纠正。
 *
 * 因此设计取向是**极度保守**，任何不确定的情况都保留原文：
 *  - 模型调用失败 / 返回空 / 输出明显超长 → 保留原文，绝不覆盖；
 *  - 只有本轮 diff 真的动了记忆才触发，否则每轮白烧一次模型调用。
 *
 * 触发点：`CommitService.complete()` 提取之后（与记忆落盘同批）；
 * 管理端 `POST /api/profile/refine` 可手工触发（force 路径，不看 diff）。
 */
export class ProfileRefiner {
  private readonly deps: ProfileRefinerDeps;

  constructor(deps: ProfileRefinerDeps) {
    this.deps = deps;
  }

  profileUri(projectId: string): string {
    return `${memoryDir(projectId).replace(/\/+$/, "")}/profile.md`;
  }

  /** 读当前画像；不存在（首轮提交前）返回空串。 */
  readProfile(projectId: string): string {
    try {
      return this.deps.fs.read(this.profileUri(projectId), 2).text ?? "";
    } catch {
      return "";
    }
  }

  /** 按一次提交的记忆变更凝练画像（提交链路用）。 */
  async refineFromDiff(projectId: string, diff: MemoryDiff): Promise<RefineResult> {
    const s = diff.summary;
    if (!s.totalAdds && !s.totalUpdates && !s.totalDeletes) {
      return { status: "skipped", reason: "本次提交没有记忆变更" };
    }
    const changes: ProfileChange[] = [
      ...diff.operations.adds.map((a) => ({ kind: "新增" as const, uri: a.uri, type: a.memoryType, content: a.after })),
      ...diff.operations.updates.map((u) => ({ kind: "更新" as const, uri: u.uri, type: u.memoryType, content: u.after })),
      // 删除项传旧正文并标"已失效"：提示词要求据此删掉画像里被取代的内容
      ...diff.operations.deletes.map((d) => ({ kind: "已失效" as const, uri: d.uri, type: d.memoryType, content: d.deletedContent })),
    ];
    return this.refine(projectId, changes);
  }

  /**
   * 凝练主流程。
   *
   * @param changes 变更清单；为空时改为把现有记忆清单交给模型做整体重整（force 路径）
   */
  async refine(projectId: string, changes: readonly ProfileChange[]): Promise<RefineResult> {
    const { settings, fs } = this.deps;
    if (!settings.getBool("profile_refine_enabled")) {
      return { status: "skipped", reason: "画像凝练开关关闭" };
    }
    if (!this.deps.llm) return { status: "skipped", reason: "未配置 memory_llm" };

    const maxChars = settings.getInt("profile_max_chars");
    const uri = this.profileUri(projectId);
    const current = this.readProfile(projectId);

    const changeBlock = changes
      .map((c) => `- [${c.kind}]（${c.type}）${c.content.trim()}`)
      .join("\n")
      .slice(0, 12_000);
    // 无变更清单（手工 force）时给模型现状记忆概览，让它做整体去冗
    const inventory = changes.length ? "" : this.listMemories(projectId);

    if (!changes.length && !inventory) return { status: "skipped", reason: "项目下没有可凝练的记忆" };

    const user = [
      `## 现有画像\n${current.trim() || "（尚未建立画像，请按结构新建）"}`,
      changes.length ? `## 本次新增/变更的记忆\n${changeBlock}` : `## 项目记忆清单\n${inventory}`,
      `## 输出要求\n直接输出更新后的完整画像 Markdown 正文，不超过 ${maxChars} 字。`,
    ].join("\n\n");

    let raw: string;
    try {
      const system = renderTemplate(PROFILE_SYSTEM_PROMPT, { max_chars: maxChars });
      raw = await this.deps.llm(system, user, 1200);
    } catch (err) {
      // 失败保留原文：画像是常驻注入，"没更新"远好于"被写坏"
      log.warn({ projectId, err: String(err) }, "画像凝练调用失败，保留原画像");
      return { status: "failed", reason: String(err) };
    }

    const next = cleanSummary(raw);
    if (!next.trim()) {
      log.info({ projectId }, "画像凝练返回空，保留原画像");
      return { status: "unchanged", reason: "模型判定无需变更" };
    }
    if (next === current.trim()) return { status: "unchanged", reason: "内容与现有画像一致" };
    if (next.length > maxChars * 1.2) {
      // 明显超长说明模型没遵守约束，覆盖会让常驻段膨胀，得不偿失
      log.warn({ projectId, got: next.length, cap: maxChars }, "画像凝练输出超长，保留原画像");
      return { status: "unchanged", reason: `输出 ${next.length} 字，超出上限 ${maxChars} 的 120%` };
    }

    // repo.write 的 meta 是整体替换而不是合并，这里手工并回去：
    // 否则用户在文件系统页设的 abstractManual 锁会被凝练悄悄抹掉。
    const prev = this.deps.fs.nodes.get(uri)?.meta ?? {};
    fs.write(uri, next, { meta: { ...prev, kind: "profile", refinedAt: new Date().toISOString() } });
    log.info({ projectId, chars: next.length, changes: changes.length }, "画像已凝练");
    return {
      status: "updated",
      reason: changes.length ? `合并 ${changes.length} 条变更` : "按记忆清单重整",
      chars: next.length,
    };
  }

  /** 现有记忆的 L0 概览清单（force 路径的输入）。 */
  private listMemories(projectId: string): string {
    try {
      const nodes = this.deps.fs.nodes
        .listSubtree(memoryDir(projectId))
        .filter((n) => !n.isDir && !/\/(profile|soul)\.md$/.test(n.uri));
      return nodes
        .map((n) => `- [${n.memoryType ?? "memory"}] ${n.abstract.trim() || n.body.trim().slice(0, 80)}`)
        .filter((l) => l.length > 2)
        .join("\n")
        .slice(0, 12_000);
    } catch (err) {
      log.warn({ projectId, err: String(err) }, "记忆清单读取失败");
      return "";
    }
  }
}
