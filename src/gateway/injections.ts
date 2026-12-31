import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { colStr, getRow, getRows } from "../db/rows.js";

/**
 * 注入决策记录仓储（对齐 OpenViking 网关的 INJECTION 不可变记录）。
 *
 * OV 的做法：按 anchor 记一次注入决策，同一 turn 的后续请求**字节级重放**，
 * 既不重复召回，也不因重排分数抖动而产出两个不同版本的注入块
 * （openviking_gateway/kernel.py:415/566、records.py:10）。
 *
 * VLAM 的 anchor 取「用户消息内容哈希」而非 OV 的整段前缀哈希链：
 * 网关侧只需要区分「同一句话的重传」与「新的一句话」，而前缀链在客户端
 * 裁剪历史时会整体漂移（实测同一会话内首条 user 消息会变），反而更脆。
 *
 * 失效策略：记录带 `stamp`（fs_nodes 版本位）。读取时 stamp 不一致即视为过期——
 * 任务中途写入新记忆后，旧块不应继续回放（正确性优先于字节稳定）。
 */

/** 每个 (项目, 会话) 保留的注入记录条数上限。工具循环只复用最近几条，多了没用。 */
const KEEP_PER_SESSION = 64;

/** 超过此时长的记录不再复用（小时）。取略大于 session_max_age_hours 默认值。 */
const MAX_AGE_HOURS = 24;

/**
 * 锚点归一：折叠空白、限长。
 *
 * 客户端重传同一条消息时，缩进与换行可能有差异（块数组拼接、除噪 trim），
 * 严格逐字符比较会让锚点/对齐失效。这里只折叠空白，不做大小写与标点归一
 * ——「502」和「502。」在检索语义上是同一条消息，但折叠空白已足够覆盖实测差异。
 */
export function normalizeAnchor(text: string): string {
  return (text ?? "").trim().replace(/\s+/g, " ").slice(0, 4000);
}

/** 计算用户消息锚点。 */
export function injectionAnchor(message: string): string {
  return createHash("sha256").update(normalizeAnchor(message), "utf8").digest("hex").slice(0, 32);
}

export interface StoredInjection {
  anchor: string;
  stamp: string;
  payload: string;
}

export class InjectionRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 取该锚点的注入记录；stamp 不一致（记忆已变）视为未命中。 */
  get(projectId: string, sessionKey: string, anchor: string, stamp: string): StoredInjection | undefined {
    if (!anchor) return undefined;
    const r = getRow(
      this.db,
      "SELECT anchor, stamp, payload FROM injections WHERE project_id = ? AND session_key = ? AND anchor = ?",
      projectId,
      sessionKey,
      anchor,
    );
    if (!r) return undefined;
    if (colStr(r, "stamp") !== stamp) return undefined;
    return { anchor: colStr(r, "anchor"), stamp: colStr(r, "stamp"), payload: colStr(r, "payload") };
  }

  /** 写入（覆盖同锚点旧记录）并按会话裁剪。 */
  set(projectId: string, sessionKey: string, anchor: string, stamp: string, payload: string, now = Date.now()): void {
    if (!anchor) return;
    this.db
      .prepare(
        `INSERT INTO injections (project_id, session_key, anchor, stamp, payload, created_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(project_id, session_key, anchor) DO UPDATE SET
           stamp = excluded.stamp, payload = excluded.payload, created_at = excluded.created_at`,
      )
      .run(projectId, sessionKey, anchor, stamp, payload, now);
    this.prune(projectId, sessionKey, now);
  }

  /** 会话重建 / 项目切换时清空。 */
  clear(projectId: string, sessionKey: string): number {
    const r = this.db
      .prepare("DELETE FROM injections WHERE project_id = ? AND session_key = ?")
      .run(projectId, sessionKey);
    return Number(r.changes ?? 0);
  }

  /** 诊断：某会话的注入记录概览（不含 payload，避免撑爆响应）。 */
  list(projectId: string, sessionKey: string, limit = 20): { anchor: string; stamp: string; createdAt: number }[] {
    return getRows(
      this.db,
      `SELECT anchor, stamp, created_at FROM injections
       WHERE project_id = ? AND session_key = ? ORDER BY created_at DESC LIMIT ?`,
      projectId,
      sessionKey,
      limit,
    ).map((r) => ({ anchor: colStr(r, "anchor"), stamp: colStr(r, "stamp"), createdAt: Number(r["created_at"]) }));
  }

  /** 裁剪：按时间删掉超龄与超量的记录（保留每个锚点最新一条）。 */
  private prune(projectId: string, sessionKey: string, now: number): void {
    this.db
      .prepare("DELETE FROM injections WHERE project_id = ? AND session_key = ? AND created_at < ?")
      .run(projectId, sessionKey, now - MAX_AGE_HOURS * 3600_000);

    const ids = getRows(
      this.db,
      `SELECT rowid AS rid FROM injections
       WHERE project_id = ? AND session_key = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?`,
      projectId,
      sessionKey,
      KEEP_PER_SESSION,
    );
    if (!ids.length) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db
      .prepare(`DELETE FROM injections WHERE rowid IN (${placeholders})`)
      .run(...ids.map((r) => Number(r["rid"])));
  }
}
