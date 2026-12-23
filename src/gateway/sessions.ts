import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "../infra/id.js";
import { colNum, colStr, colStrOrNull, getRow, type SqlRow } from "../db/rows.js";

export interface SessionRow {
  id: string;
  sessionKey: string;
  projectId: string;
  source: "derived" | "header";
  injectSnapshot: string;
  createdAt: number;
  lastSeenAt: number;
  handledCount: number;
}

function mapSession(r: SqlRow): SessionRow {
  return {
    id: colStr(r, "id"),
    sessionKey: colStr(r, "session_key"),
    projectId: colStr(r, "project_id"),
    source: colStr(r, "source") as "derived" | "header",
    injectSnapshot: colStrOrNull(r, "inject_snapshot") ?? "",
    createdAt: colNum(r, "created_at"),
    lastSeenAt: colNum(r, "last_seen_at"),
    handledCount: colNum(r, "handled_count"),
  };
}

/**
 * 推导 session_key：sha256(projectId + 会话指纹)。
 *
 * 指纹取**项目路径**（`resolveSnapshot` 的入参），不是首条 user 消息——
 * 后者会随客户端裁剪历史而变化，导致同一会话每轮都派生新 key。
 * 只有在拿不到工作区路径时才退回首条 user 文本。
 */
export function deriveSessionKey(projectId: string, fingerprint: string): string {
  return createHash("sha256").update(`${projectId}\u0000${fingerprint.trim()}`).digest("hex");
}

/**
 * 会话仓储。
 *
 * 会话状态存服务端而非依赖客户端回传：注入内容不会留在客户端，
 * 客户端也无法可靠回传"这是第几轮"。服务端持有两样东西：
 *  - `inject_snapshot`：首轮生成的常驻上下文（字节级一致，保上游 KV cache 前缀）；
 *  - `handled_count`：已处理消息游标（对话回流的增量基准）。
 *
 * 召回轮次不在这里：它由 `recall_ledger` 自身按会话累计（`MAX(turn)`），
 * 避免两处各存一份导致口径分裂。
 */
export class SessionRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(sessionKey: string): SessionRow | undefined {
    const r = getRow(this.db, "SELECT * FROM sessions WHERE session_key = ?", sessionKey);
    return r ? mapSession(r) : undefined;
  }

  /** 创建会话（快照先置空，注入后 setSnapshot 回填）。 */
  create(sessionKey: string, projectId: string, source: "derived" | "header", now: number): SessionRow {
    const id = newId("ses");
    this.db
      .prepare(
        `INSERT INTO sessions (id, session_key, project_id, source, inject_snapshot, created_at, last_seen_at, handled_count)
         VALUES (?,?,?,?,?,?,?,0)`,
      )
      .run(id, sessionKey, projectId, source, "", now, now);
    return this.get(sessionKey)!;
  }

  touch(sessionKey: string, now: number): void {
    this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE session_key = ?").run(now, sessionKey);
  }

  /** 首轮生成快照后回填（此后每轮复用，字节级不变）。 */
  setSnapshot(sessionKey: string, snapshot: string): void {
    this.db.prepare("UPDATE sessions SET inject_snapshot = ? WHERE session_key = ?").run(snapshot, sessionKey);
  }

  /**
   * 设置已处理的消息游标（对话回流的增量基准）。
   *
   * 语义是「最近一次 final answer 时，请求里有多少条消息已处理」——
   * OpenAI 协议每轮全量重传历史，用它切片即可得到真正新增的尾部。
   */
  setHandled(sessionKey: string, count: number): void {
    this.db.prepare("UPDATE sessions SET handled_count = ? WHERE session_key = ?").run(count, sessionKey);
  }

  /**
   * 会话归属重建：同 session_key 但项目变了（客户端复用会话键）时调用。
   *
   * 必须重置 createdAt 与 handledCount——前者让新项目拿到完整寿命，
   * 后者避免继承旧项目的轮数导致提前触发提交。
   */
  rebind(sessionKey: string, projectId: string, snapshot: string, now: number): void {
    this.db
      .prepare(
        `UPDATE sessions SET project_id = ?, inject_snapshot = ?, created_at = ?, last_seen_at = ?,
           handled_count = 0 WHERE session_key = ?`,
      )
      .run(projectId, snapshot, now, now, sessionKey);
  }

  /** 超龄刷新：只重置寿命与轮数，保留项目归属与快照内容。 */
  refreshAge(sessionKey: string, snapshot: string, now: number): void {
    this.db
      .prepare("UPDATE sessions SET inject_snapshot = ?, created_at = ?, handled_count = 0 WHERE session_key = ?")
      .run(snapshot, now, sessionKey);
  }

  /** 删除会话（含注入快照）。 */
  remove(sessionKey: string): void {
    this.db.prepare("DELETE FROM sessions WHERE session_key = ?").run(sessionKey);
  }
}
