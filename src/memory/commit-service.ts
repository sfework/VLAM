import type { SettingsService } from "../settings/service.js";
import type { FsService } from "../fs/service.js";
import { projectDir } from "../fs/service.js";
import type { ConversationRepo, ConversationRow } from "./conversation-repo.js";
import type { CommitRepo } from "./commit-repo.js";
import type { MemoryExtractor, MemoryDiff } from "./extractor.js";
import type { ProfileRefiner } from "./profile-refiner.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("memory:commit");

export interface CommitResult {
  status: "accepted" | "skipped" | "completed" | "failed";
  archiveUri: string;
  commitId: string;
  messageCount: number;
  diff?: MemoryDiff;
  /** 画像凝练结果（未触发时为 undefined）。 */
  profile?: { status: string; reason: string; chars?: number };
  error?: string;
}

export interface CommitDeps {
  settings: SettingsService;
  fs: FsService;
  conversations: ConversationRepo;
  commits: CommitRepo;
  extractor: MemoryExtractor;
  /** 画像凝练（可选注入；缺省则不做凝练，保持旧行为）。 */
  profile?: ProfileRefiner;
}

/**
 * 会话提交器（两阶段）。
 *
 * 阶段 1（请求内同步，快）：切分归档消息、写入归档目录、登记状态 → `accepted`
 * 阶段 2（后台异步，慢）：调 LLM 提取记忆、写 memory_diff.json → `completed`
 *
 * 为什么要拆两阶段（对齐 OpenViking）：
 * 提取一次要跑 1+N 次 LLM 调用（N = 候选数，每条要判定冲突），
 * 放在请求链路里会让用户等十几秒。拆开后用户只承担归档写盘的几毫秒。
 *
 * 归档目录结构（与 OpenViking 的 session archive 对齐）：
 *   sessions/{sessionKey}/history/archive_001/messages.md
 *   sessions/{sessionKey}/history/archive_001/memory_diff.json
 *   sessions/{sessionKey}/history/archive_001/.done
 */
export class CommitService {
  private readonly deps: CommitDeps;
  private running = false;

  constructor(deps: CommitDeps) {
    this.deps = deps;
  }

  /**
   * 阶段 1：接受提交（同步）。
   *
   * `keepRecent` 条保留不归档，供下一轮上下文衔接——
   * 全归档会让"上次说到哪"断掉。
   */
  accept(projectId: string, sessionKey: string, now = Date.now()): CommitResult {
    const pending = this.deps.conversations.pending(projectId, sessionKey);
    if (!pending.length) {
      return { status: "skipped", archiveUri: "", commitId: "", messageCount: 0 };
    }

    const keepRecent = this.deps.settings.getInt("commit_keep_recent");
    const minInterval = this.deps.settings.getInt("commit_min_interval_seconds") * 1000;
    const lastCompleted = this.deps.commits.lastCompletedAt(projectId, sessionKey);
    if (minInterval > 0 && lastCompleted > 0 && now - lastCompleted < minInterval) {
      return { status: "skipped", archiveUri: "", commitId: "", messageCount: 0 };
    }

    // 保留最近 N 条（但仍要求至少归档 1 条）
    const archivable = keepRecent > 0 && pending.length > keepRecent ? pending.slice(0, pending.length - keepRecent) : pending;
    if (!archivable.length) {
      return { status: "skipped", archiveUri: "", commitId: "", messageCount: 0 };
    }

    const index = this.deps.commits.nextArchiveIndex(projectId, sessionKey);
    const archiveUri = `${projectDir(projectId, "sessions").replace(/\/+$/, "")}/${sessionKey}/history/archive_${String(index).padStart(3, "0")}/`;

    const commit = this.deps.commits.accept(projectId, sessionKey, archiveUri, archivable.length, now);

    // 写归档正文（同步：这是"不丢数据"的保证，必须落盘成功才算 accepted）
    const transcript = renderTranscript(archivable);
    this.deps.fs.write(`${archiveUri}messages.md`, transcript, {
      meta: { kind: "archive", sessionKey, messageCount: archivable.length, commitId: commit.id },
    });

    this.deps.conversations.markArchived(archivable.map((m) => m.id), commit.id);

    log.info(
      { projectId, sessionKey: sessionKey.slice(0, 12), archiveUri, messageCount: archivable.length, commitId: commit.id },
      "提交已接受（阶段 1）",
    );

    return {
      status: "accepted",
      archiveUri,
      commitId: commit.id,
      messageCount: archivable.length,
    };
  }

  /** 阶段 2：处理提交（异步，提取记忆）。 */
  async complete(commitId: string, messages?: readonly ConversationRow[]): Promise<CommitResult> {
    const commit = this.deps.commits.findById(commitId);
    if (!commit) return { status: "failed", archiveUri: "", commitId, messageCount: 0, error: "提交记录不存在" };

    const rows = messages ?? this.deps.conversations.byBatch(commit.projectId, commitId);
    try {
      const diff = await this.deps.extractor.run(commit.projectId, rows, commit.archiveUri);
      this.deps.extractor.writeDiff(commit.archiveUri, diff);
      this.deps.extractor.writeArchiveSummary(commit.projectId, commit.archiveUri, diff, rows);
      this.deps.commits.complete(commitId, diff);

      /**
       * 画像凝练（在标记 completed 之后跑）。
       *
       * 顺序是有意的：凝练是"锦上添花"，提取落盘才是提交的正事。
       * 放在 complete() 之后 + 独立 try/catch，凝练异常就不会把一次
       * 已经成功的提交改判成 failed 并触发整批重跑（会重复提取）。
       */
      let profile: CommitResult["profile"];
      if (this.deps.profile) {
        try {
          const r = await this.deps.profile.refineFromDiff(commit.projectId, diff);
          profile = { status: r.status, reason: r.reason, chars: r.chars };
        } catch (err) {
          log.warn({ commitId, err: String(err) }, "画像凝练异常（不影响提交结果）");
          profile = { status: "failed", reason: String(err) };
        }
      }

      log.info(
        { commitId, archiveUri: commit.archiveUri, adds: diff.summary.totalAdds, updates: diff.summary.totalUpdates, profile: profile?.status },
        "提交完成（阶段 2）",
      );
      return {
        status: "completed",
        archiveUri: commit.archiveUri,
        commitId,
        messageCount: commit.messageCount,
        diff,
        profile,
      };
    } catch (err) {
      const msg = String(err);
      this.deps.commits.fail(commitId, msg);
          log.warn(
            { commitId, projectId: commit.projectId, sessionKey: commit.sessionKey.slice(0, 12), err: msg },
            "提交失败（阶段 2），将重试",
          );
      return { status: "failed", archiveUri: commit.archiveUri, commitId, messageCount: commit.messageCount, error: msg };
    }
  }

  /**
   * 触发判断：该会话是否到了提交阈值。
   *
   * 两条独立判据（任一满足即提交）：
   *  1) 未归档消息数 ≥ `commit_message_threshold`；
   *  2) 最近活跃距今 ≥ `commit_idle_minutes` 且存在未归档消息。
   */
  shouldCommit(projectId: string, sessionKey: string, now = Date.now()): { yes: boolean; reason: string } {
    const pending = this.deps.conversations.pendingCount(projectId, sessionKey);
    if (!pending) return { yes: false, reason: "无未归档消息" };

    const threshold = this.deps.settings.getInt("commit_message_threshold");
    if (pending >= threshold) return { yes: true, reason: `累积 ${pending} 条 ≥ 阈值 ${threshold}` };

    const idleMs = this.deps.settings.getInt("commit_idle_minutes") * 60_000;
    const lastActive = this.deps.conversations.lastActiveAt(projectId, sessionKey);
    if (lastActive > 0 && now - lastActive >= idleMs) {
      return { yes: true, reason: `空闲 ${Math.round((now - lastActive) / 60_000)} 分钟 ≥ 阈值 ${idleMs / 60_000}` };
    }
    return { yes: false, reason: `未达阈值（${pending}/${threshold}）` };
  }

    /**
     * 阶段 1 的跳过原因（供手工提交端点把"没提交"与"提交失败"区分开）。
     *
     * accept() 本身把 skipped 合成一个笼统状态丢掉了原因；端点需要知道
     * "为什么没提交"来给调用方一个真实、可解释的结果，而不是 `{ok:true}` 的谎言。
     */
    skipReason(projectId: string, sessionKey: string, now = Date.now()): string {
      const pending = this.deps.conversations.pendingCount(projectId, sessionKey);
      if (!pending) return "无未归档消息，无需提交";

      // 与 accept() 的跳过判断保持同一顺序：先最小间隔，再保留数，最后才是阈值。
      const minInterval = this.deps.settings.getInt("commit_min_interval_seconds") * 1000;
      const lastCompleted = this.deps.commits.lastCompletedAt(projectId, sessionKey);
      if (minInterval > 0 && lastCompleted > 0 && now - lastCompleted < minInterval) {
        return `距上次完成提交不足 ${Math.round((minInterval - (now - lastCompleted)) / 1000)} 秒，暂不提交`;
      }

      const keepRecent = this.deps.settings.getInt("commit_keep_recent");
      if (keepRecent > 0 && pending <= keepRecent) {
        return `未归档消息 ${pending} 条，不超过保留数 ${keepRecent}，暂不提交`;
      }

      return "未达提交阈值，暂不提交";
    }

  /** 一次后台处理：完成待处理提交 + 扫描所有会话的触发条件。 */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      // 只重试未超上限的：永久性失败若无限重试，会每周期烧一次模型调用
      const maxAttempts = this.deps.settings.getInt("commit_max_retries");
      for (const commit of this.deps.commits.pending(undefined, 5, maxAttempts)) {
        await this.complete(commit.id);
        processed++;
      }
    } finally {
      this.running = false;
    }
    return processed;
  }

  /** 按项目扫描提交触发（由调度器调用）。 */
  async tickProject(projectId: string, now = Date.now()): Promise<CommitResult[]> {
    const out: CommitResult[] = [];
    for (const s of this.deps.conversations.sessionsWithPending(projectId)) {
      const decision = this.shouldCommit(projectId, s.sessionKey, now);
      if (!decision.yes) continue;
      const accepted = this.accept(projectId, s.sessionKey, now);
      if (accepted.status !== "accepted") continue;
      out.push(accepted);
      // 立即完成后半段（同一 tick 内，避免再等一轮扫描）
      out.push(await this.complete(accepted.commitId));
    }
    return out;
  }
}

/** 归档正文渲染：保留角色与时间，去掉注入块。 */
function renderTranscript(messages: readonly ConversationRow[]): string {
  const lines: string[] = ["# 对话归档", ""];
  for (const m of messages) {
    const ts = new Date(m.createdAt).toISOString();
    lines.push(`## ${m.role} · ${ts}`);
    lines.push("");
    lines.push(m.content.trim());
    lines.push("");
  }
  return lines.join("\n");
}

