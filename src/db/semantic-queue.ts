import type { DatabaseSync } from "node:sqlite";
import { colNum, colStr, colStrOrNull, getRow, getRows } from "../db/rows.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("db:semantic-queue");

export type QueueReason = "write" | "dir_refresh" | "reindex" | "manual";
export type QueueStatus = "pending" | "running" | "done" | "failed";

/**
 * running 状态的僵尸判定阈值。
 *
 * 取 10 分钟：单条摘要生成最慢约 30 秒（含 429 退避重试），
 * 10 分钟足够覆盖异常情况，又不会让正常慢任务被误回收。
 */
const STALE_RUNNING_MS = 10 * 60_000;

/**
 * 单条任务的最大尝试次数。
 *
 * 达到上限后 `claim()` 不再取该记录。语义 worker 需要据此判断"这是最后一次机会"，
 * 在最后一次把瞬时失败转为程序化降级，否则节点会停在坏摘要上永久无人处理。
 */
export const MAX_ATTEMPTS = 5;

export interface QueueItem {
  uri: string;
  projectId: string | null;
  reason: QueueReason;
  status: QueueStatus;
  attempts: number;
  lastError: string | null;
  enqueuedAt: number;
  updatedAt: number;
}

/**
 * 语义队列：L0/L1 生成与向量化的异步状态机。
 *
 * 对应 OpenViking 的 `SemanticQueue → EmbeddingQueue`。放入 SQLite 而非内存，
 * 因为三件事必须跨进程重启存活：
 *   1) 写入已完成但摘要未生成（否则该节点永远搜不到）；
 *   2) 多次失败的节点需要退避而不是无限重试；
 *   3) 管理端要能看到"还有多少没处理"。
 *
 * 同一 URI 只保留一条记录（UPSERT），重复入队不重复生成。
 */
export class SemanticQueue {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 入队。
   *
   * `done`/`failed` 的节点可被重新入队（正文变了就要重算摘要）；
   * `running` 的不打断，仅更新 reason。
   */
  enqueue(uri: string, projectId: string | null, reason: QueueReason, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO semantic_queue (uri, project_id, reason, status, attempts, last_error, enqueued_at, updated_at)
         VALUES (?,?,?,'pending',0,NULL,?,?)
         ON CONFLICT(uri) DO UPDATE SET
           reason = excluded.reason,
           status = CASE WHEN semantic_queue.status = 'running' THEN 'running' ELSE 'pending' END,
           updated_at = excluded.updated_at`,
      )
      .run(uri, projectId, reason, now, now);
  }

  /** 批量入队（同一事务）。 */
  enqueueMany(items: readonly { uri: string; projectId: string | null }[], reason: QueueReason, now = Date.now()): void {
    if (!items.length) return;
    this.db.exec("BEGIN");
    try {
      for (const it of items) this.enqueue(it.uri, it.projectId, reason, now);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * 取待处理任务（FIFO）。
   *
   * 按 `attempts` 做指数退避：失败 N 次的节点延迟 `2^N` 分钟再重试，
   * 避免一次上游故障把队列刷成死循环。
   */
  claim(limit: number, now = Date.now()): QueueItem[] {
    // 先回收僵尸任务：进程崩溃/被 kill 时，已标为 running 的记录会永久卡住
    // （claim 只取 pending/failed，running 再也不会被处理）。
    // 超过 STALE_RUNNING_MS 仍未完成的，退回 pending 重试。
    this.reclaimStale(now);

    const rows = getRows(
      this.db,
      `SELECT * FROM semantic_queue
       WHERE status IN ('pending', 'failed')
         AND attempts < ?
         AND (? - updated_at) >= (CASE WHEN attempts = 0 THEN 0 ELSE (attempts * attempts * 60000) END)
       ORDER BY enqueued_at ASC
       LIMIT ?`,
       MAX_ATTEMPTS,
      now,
      limit,
    );
    const items = rows.map(
      (r): QueueItem => ({
        uri: colStr(r, "uri"),
        projectId: colStrOrNull(r, "project_id"),
        reason: colStr(r, "reason") as QueueReason,
        status: colStr(r, "status") as QueueStatus,
        attempts: colNum(r, "attempts"),
        lastError: colStrOrNull(r, "last_error"),
        enqueuedAt: colNum(r, "enqueued_at"),
        updatedAt: colNum(r, "updated_at"),
      }),
    );
    if (items.length) {
      const stmt = this.db.prepare(
        "UPDATE semantic_queue SET status = 'running', updated_at = ? WHERE uri = ?",
      );
      for (const it of items) stmt.run(now, it.uri);
    }
    return items;
  }

  /** 标记完成（成功即出队，不再保留记录）。 */
  complete(uri: string): void {
    this.db.prepare("DELETE FROM semantic_queue WHERE uri = ?").run(uri);
  }

  /** 标记失败（保留记录供退避重试）。 */
  fail(uri: string, error: string, now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE semantic_queue SET status = 'failed', attempts = attempts + 1,
           last_error = ?, updated_at = ? WHERE uri = ?`,
      )
      .run(error.slice(0, 500), now, uri);
  }

  /**
   * 回收僵尸 running 任务。
   *
   * 为什么需要：`claim()` 把状态置为 running 后，若进程崩溃、被 kill
   * 或长事务卡住，这些记录再也不会被 `claim()` 取到（它只查 pending/failed），
   * 于是永久泄漏——表现为"队列里明明有记录但永远不减少、摘要永远不生成"。
   *
   * 超时后不放回 pending 而是记为 failed（attempts+1），
   * 这样反复崩溃的记录会通过退避与 attempts 上限自然退出，不会无限重试。
   */
  reclaimStale(now = Date.now()): number {
    const r = this.db
      .prepare(
        `UPDATE semantic_queue
         SET status = 'failed', attempts = attempts + 1, last_error = '任务超时未完成（进程中断）', updated_at = ?
         WHERE status = 'running' AND (? - updated_at) > ?`,
      )
      .run(now, now, STALE_RUNNING_MS);
    const n = Number(r.changes ?? 0);
    if (n > 0) {
      // 只记日志，不抛错：这是自愈路径，不该影响正常流程。
      // 走统一 logger 落盘到 Logs/yyyy/MM/dd/HH.txt，不依赖进程 stdout——
      // 服务模式下 stdout 重定向会为每次启动留下空文件（见 Install-Service.bat）。
      log.warn({ reclaimed: n, staleMs: STALE_RUNNING_MS }, "回收僵尸 running 任务");
    }
    return n;
  }

  /** 队列快照（管理端与诊断）。 */
  stats(): Record<QueueStatus | "total", number> {
    const rows = getRows(this.db, "SELECT status, COUNT(*) AS c FROM semantic_queue GROUP BY status");
    const out: Record<QueueStatus | "total", number> = {
      pending: 0,
      running: 0,
      done: 0,
      failed: 0,
      total: 0,
    };
    for (const r of rows) {
      const s = colStr(r, "status") as QueueStatus;
      const c = colNum(r, "c");
      out[s] = c;
      out.total += c;
    }
    return out;
  }

  /** 清理成功记录（`done` 状态已改为直接删除，这里兜底历史残留）。 */
  purgeDone(): number {
    const r = getRow(this.db, "SELECT COUNT(*) AS c FROM semantic_queue WHERE status = 'done'");
    this.db.prepare("DELETE FROM semantic_queue WHERE status = 'done'").run();
    return r ? colNum(r, "c") : 0;
  }
}
