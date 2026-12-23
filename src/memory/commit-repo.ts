import type { DatabaseSync } from "node:sqlite";
import { colNum, colStr, colStrOrNull, getRow, getRows } from "../db/rows.js";
import { newId } from "../infra/id.js";
import type { MemoryDiff } from "./extractor.js";

export interface CommitRow {
  id: string;
  projectId: string;
  sessionKey: string;
  archiveUri: string;
  status: "accepted" | "completed" | "failed";
  memoryDiff: MemoryDiff | null;
  messageCount: number;
  lastError: string | null;
  acceptedAt: number;
  completedAt: number | null;
  /** 已失败次数（达到上限后不再自动重试，仅保留供人工排查）。 */
  attempts: number;
}

/**
 * 会话提交状态仓储。
 *
 * 对应 OpenViking 的两阶段提交：
 *  阶段 1（同步）：分配归档号、把消息写入归档目录、投递后台任务 → `accepted`
 *  阶段 2（异步）：提取记忆、写 memory_diff.json → `completed` / `failed`
 *
 * 之所以要落库而不是只放内存：阶段 2 失败后必须能被下一轮扫描到并重试，
 * 否则一次 LLM 抖动就会让整批对话永久丢失提取机会。
 */
export class CommitRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 某项目的全部提交统计，一次查完（供会话列表 join，避免 N+1）。
   *
   * 返回每个会话的「最新一次提交状态 + 累计次数/消息数」。
   * 最新状态用相关子查询取，而不是让调用方逐会话再查一次——
   * 会话列表一屏几十行，逐行查会放大成几十次查询。
   */
  sessionSummary(projectId: string): Map<string, {
    commits: number;
    messages: number;
    lastStatus: string;
    lastAcceptedAt: number;
    lastError: string | null;
  }> {
    const out = new Map<string, {
      commits: number;
      messages: number;
      lastStatus: string;
      lastAcceptedAt: number;
      lastError: string | null;
    }>();
    const rows = getRows(
      this.db,
      `SELECT c.session_key, agg.commits, agg.messages, agg.last_accepted_at,
              c.status AS last_status, c.last_error
       FROM session_commits c
       JOIN (
         SELECT session_key, COUNT(*) AS commits, SUM(message_count) AS messages, MAX(accepted_at) AS last_accepted_at
         FROM session_commits WHERE project_id = ? GROUP BY session_key
       ) agg ON agg.session_key = c.session_key AND agg.last_accepted_at = c.accepted_at
       WHERE c.project_id = ?`,
      projectId,
      projectId,
    );
    for (const r of rows) {
      out.set(colStr(r, "session_key"), {
        commits: colNum(r, "commits"),
        messages: colNum(r, "messages"),
        lastStatus: colStr(r, "last_status"),
        lastAcceptedAt: colNum(r, "last_accepted_at"),
        lastError: colStrOrNull(r, "last_error"),
      });
    }
    return out;
  }

  /** 分配归档序号（`archive_001`、`archive_002`…）。 */
  nextArchiveIndex(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      "SELECT COUNT(*) AS c FROM session_commits WHERE project_id = ? AND session_key = ?",
      projectId,
      sessionKey,
    );
    return (r ? colNum(r, "c") : 0) + 1;
  }

  accept(
    projectId: string,
    sessionKey: string,
    archiveUri: string,
    messageCount: number,
    now = Date.now(),
  ): CommitRow {
    const id = newId("cmt");
    this.db
      .prepare(
        `INSERT INTO session_commits (id, project_id, session_key, archive_uri, status, memory_diff,
           message_count, last_error, accepted_at, completed_at)
         VALUES (?,?,?,?,'accepted','{}',?,NULL,?,NULL)`,
      )
      .run(id, projectId, sessionKey, archiveUri, messageCount, now);
    return this.findById(id)!;
  }

  findById(id: string): CommitRow | undefined {
    const r = getRow(this.db, "SELECT * FROM session_commits WHERE id = ?", id);
    return r ? mapCommit(r) : undefined;
  }

  complete(id: string, diff: MemoryDiff, now = Date.now()): void {
    this.db
      .prepare("UPDATE session_commits SET status = 'completed', memory_diff = ?, completed_at = ? WHERE id = ?")
      .run(JSON.stringify(diff), now, id);
  }

  fail(id: string, error: string, now = Date.now()): void {
    this.db
      .prepare(
        "UPDATE session_commits SET status = 'failed', last_error = ?, completed_at = ?, attempts = attempts + 1 WHERE id = ?",
      )
      .run(error.slice(0, 500), now, id);
  }

  /**
   * 待处理（accepted 未完成，或 failed 且未超重试上限）。
   *
   * 为何要卡重试次数：调度器每 60 秒扫一次，若 `failed` 永远算"待处理"，
   * 一个永久性失败（模型未配置、内容超长、格式必然解析失败）就会每轮重试一次，
   * 无限烧模型调用且日志被刷满。`commit_max_retries` 到达后即视为终态，
   * 保留 failed 记录供人工排查与手工重试。
   *
   * 重试次数用 accepted_at 之后被 fail 过的次数近似：这里只限制"连续失败"，
   * 因此用一个独立的 attempts 计数列更准确——见 attempts 列。
   */
  pending(projectId?: string, limit = 10, maxAttempts = 3): CommitRow[] {
    const where = ["(status = 'accepted' OR (status = 'failed' AND attempts < ?))"];
    const args: unknown[] = [maxAttempts];
    if (projectId) {
      where.push("project_id = ?");
      args.push(projectId);
    }
    return getRows(
      this.db,
      `SELECT * FROM session_commits WHERE ${where.join(" AND ")} ORDER BY accepted_at ASC LIMIT ?`,
      ...args,
      limit,
    ).map(mapCommit);
  }

  /** 某会话的提交历史。 */
  listBySession(projectId: string, sessionKey: string, limit = 20): CommitRow[] {
    return getRows(
      this.db,
      `SELECT * FROM session_commits WHERE project_id = ? AND session_key = ?
       ORDER BY accepted_at DESC LIMIT ?`,
      projectId,
      sessionKey,
      limit,
    ).map(mapCommit);
  }

  /** 上次提交完成时间（最小间隔判断）。 */
  lastCompletedAt(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      `SELECT COALESCE(MAX(completed_at), 0) AS t FROM session_commits
       WHERE project_id = ? AND session_key = ? AND status = 'completed'`,
      projectId,
      sessionKey,
    );
    return r ? colNum(r, "t") : 0;
  }

  /** 触发判断：是否有任何会话需要提交。 */
  allSessionsWithCommits(projectId?: string): { projectId: string; sessionKey: string }[] {
    const rows = projectId
      ? getRows(
          this.db,
          "SELECT DISTINCT project_id, session_key FROM session_commits WHERE project_id = ?",
          projectId,
        )
      : getRows(this.db, "SELECT DISTINCT project_id, session_key FROM session_commits");
    return rows.map((r) => ({ projectId: colStr(r, "project_id"), sessionKey: colStr(r, "session_key") }));
  }
}

function mapCommit(r: Record<string, unknown>): CommitRow {
  let diff: MemoryDiff | null = null;
  const raw = colStrOrNull(r, "memory_diff");
  if (raw && raw !== "{}") {
    try {
      diff = JSON.parse(raw) as MemoryDiff;
    } catch {
      diff = null;
    }
  }
  return {
    id: colStr(r, "id"),
    projectId: colStr(r, "project_id"),
    sessionKey: colStr(r, "session_key"),
    archiveUri: colStr(r, "archive_uri"),
    status: colStr(r, "status") as CommitRow["status"],
    memoryDiff: diff,
    messageCount: colNum(r, "message_count"),
    lastError: colStrOrNull(r, "last_error"),
    acceptedAt: colNum(r, "accepted_at"),
    completedAt: colStrOrNull(r, "completed_at") === null ? null : colNum(r, "completed_at"),
    attempts: colNum(r, "attempts"),
  };
}
