import type { DatabaseSync } from "node:sqlite";
import { newId } from "../infra/id.js";
import { colNum, colStr, colStrOrNull, getRow, getRows } from "../db/rows.js";

export interface ConversationRow {
  id: string;
  projectId: string;
  sessionKey: string;
  turnSeq: number;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  createdAt: number;
  archiveBatch: string | null;
  deletedAt: number | null;
}

/**
 * 尾部去重窗口：参与「哪些是新消息」判定的最近 user 消息条数。
 *
 * 24 覆盖一个正常任务的往返轮数；再长只会让比较变慢，不增加判定力。
 * 网关与仓储共用同一常量，两侧窗口必须一致，否则对齐会失效。
 */
export const USER_TAIL_WINDOW = 24;

/**
 * 对话仓储。
 *
 * 与记忆的关系：对话是"原材料"，记忆是"提炼物"。归档批次
 * （`archive_batch`）把一次提交覆盖的对话圈起来，使
 *  - 同一批对话不会被重复提取（幂等）；
 *  - 记忆可以回溯到来源对话（审计）；
 *  - 提交失败可整批回滚重试。
 */
export class ConversationRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 追加一条对话，返回自增序号。
   *
   * `now` 必须由调用方按消息的**真实发生时刻**传入，不能用 `Date.now()` 兜底：
   * final 轮会一次性回填整段历史，各条都用"回填那一刻"就会出现多条时间戳完全
   * 相同（实测 5 条全为同一毫秒），按时间排序时顺序随机。
   * 这里刻意不给默认值，强制调用方明确时间来源。
   */
  append(
    projectId: string,
    sessionKey: string,
    role: ConversationRow["role"],
    content: string,
    now: number,
  ): number {
    const r = getRow(
      this.db,
      "SELECT COALESCE(MAX(turn_seq), 0) AS t FROM conversations WHERE project_id = ? AND session_key = ?",
      projectId,
      sessionKey,
    );
    const seq = (r ? colNum(r, "t") : 0) + 1;
    this.db
      .prepare(
        `INSERT INTO conversations (id, project_id, session_key, turn_seq, role, content, created_at, archive_batch, deleted_at)
         VALUES (?,?,?,?,?,?,?,NULL,NULL)`,
      )
      .run(newId("cnv"), projectId, sessionKey, seq, role, content, now);
    return seq;
  }

  /** 某会话尚未归档的对话（升序）。 */
  pending(projectId: string, sessionKey: string): ConversationRow[] {
    return getRows(
      this.db,
      `SELECT * FROM conversations
       WHERE project_id = ? AND session_key = ? AND archive_batch IS NULL AND deleted_at IS NULL
       ORDER BY turn_seq ASC`,
      projectId,
      sessionKey,
    ).map(mapConversation);
  }

  /** 某会话已记录的全部对话（升序，含已归档）。 */
  all(projectId: string, sessionKey: string): ConversationRow[] {
    return getRows(
      this.db,
      `SELECT * FROM conversations
       WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL
       ORDER BY turn_seq ASC`,
      projectId,
      sessionKey,
    ).map(mapConversation);
  }

  /**
   * 幂等追加：与**会话尾部最近 N 条同角色消息**比较，重复则跳过。
   *
   * 为什么不是全表去重（2026-12-19 修正）：早先的实现查全表任意历史，结果是
   * 同一会话里第二次真的说「分析当前项目」会被静默丢弃——用户视角就是"对话丢了"。
   * 重复输入的危害只发生在**连续重传**（同一句话被带到相邻几轮请求里），
   * 所以比对窗口收到尾部 N 条即可，历史里很久以前说过的话不影响。
   *
   * `window` 必须与网关侧判定新消息的窗口一致（`USER_TAIL_WINDOW`）：
   * 网关按同一窗口算"已记录过哪些"，两侧口径不同就会出现漏记或多记。
   *
   * @returns 新记录的序号；跳过时返回 null。
   */
  /**
   * 幂等追加。
   *
   * `window > 0`：与**会话尾部最近 N 条同角色消息**比较（user 用这个）。
   * `window = 0`：只与**会话最后一行**比较，不论角色（assistant 用这个）。
   *
   * 为什么 assistant 必须用相邻判定而不是内容窗口：assistant 每轮 final 只写一次，
   * 不存在重传噪音；用窗口去重会把"隔一轮又回了同样的话"误判为重复而丢弃
   * （实测连续三轮回复相同的「收到」，只留下第一条）。相邻判定只挡真正的
   * 重复提交（同一请求重试），不会误杀跨轮回复。
   *
   * 为什么 user 要用窗口：客户端会把历史原样重传，且相邻几轮请求间同一句话会
   * 反复出现在尾部，全表去重又会吞掉隔轮的真实发言。
   *
   * @returns 新记录的序号；跳过时返回 null。
   */
  appendUnique(
    projectId: string,
    sessionKey: string,
    role: ConversationRow["role"],
    content: string,
    now: number,
    window = USER_TAIL_WINDOW,
  ): number | null {
    const dup = window <= 0
      ? getRow(
          this.db,
          `SELECT id FROM conversations
           WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL
             AND content = ?
             AND turn_seq = (SELECT MAX(turn_seq) FROM conversations
                             WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL)`,
          projectId,
          sessionKey,
          content,
          projectId,
          sessionKey,
        )
      : getRow(
          this.db,
          `SELECT id FROM (
             SELECT id, content FROM conversations
             WHERE project_id = ? AND session_key = ? AND role = ? AND deleted_at IS NULL
             ORDER BY turn_seq DESC LIMIT ?
           ) WHERE content = ? LIMIT 1`,
          projectId,
          sessionKey,
          role,
          window,
          content,
        );
    if (dup) return null;
    return this.append(projectId, sessionKey, role, content, now);
  }

  /**
   * 会话尾部最近 `window` 条指定角色的内容（升序）。
   *
   * 网关用它判断"这条已入库的对话之前有没有被记录过"：客户端会把历史原样
   * 重传，靠它就能在不依赖下标游标的前提下找出真正新增的尾部。
   */
  tailContents(
    projectId: string,
    sessionKey: string,
    role: ConversationRow["role"],
    window = USER_TAIL_WINDOW,
  ): string[] {
    const rows = getRows(
      this.db,
      `SELECT content FROM conversations
       WHERE project_id = ? AND session_key = ? AND role = ? AND deleted_at IS NULL
       ORDER BY turn_seq DESC LIMIT ?`,
      projectId,
      sessionKey,
      role,
      window,
    );
    return rows.map((r) => colStr(r, "content")).reverse();
  }

  /** 待归档条数（触发判断用，不拉正文）。 */
  pendingCount(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      `SELECT COUNT(*) AS c FROM conversations
       WHERE project_id = ? AND session_key = ? AND archive_batch IS NULL AND deleted_at IS NULL`,
      projectId,
      sessionKey,
    );
    return r ? colNum(r, "c") : 0;
  }

  /** 最近若干条对话（供查询规划器理解追问上下文）。 */
  recent(projectId: string, sessionKey: string, limit = 6): ConversationRow[] {
    const rows = getRows(
      this.db,
      `SELECT * FROM conversations
       WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL
       ORDER BY turn_seq DESC LIMIT ?`,
      projectId,
      sessionKey,
      limit,
    ).map(mapConversation);
    return rows.reverse();
  }

  /** 某会话的最后活跃时间（空闲超时判断）。 */
  lastActiveAt(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      `SELECT COALESCE(MAX(created_at), 0) AS t FROM conversations
       WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL`,
      projectId,
      sessionKey,
    );
    return r ? colNum(r, "t") : 0;
  }

  /** 标记一批对话为已归档。 */
  markArchived(ids: readonly string[], batch: string): number {
    if (!ids.length) return 0;
    const ph = ids.map(() => "?").join(",");
    const r = this.db
      .prepare(`UPDATE conversations SET archive_batch = ? WHERE id IN (${ph})`)
      .run(batch, ...ids);
    return Number(r.changes ?? 0);
  }

  /** 按批次读对话（记忆溯源）。 */
  byBatch(projectId: string, batch: string): ConversationRow[] {
    return getRows(
      this.db,
      "SELECT * FROM conversations WHERE project_id = ? AND archive_batch = ? ORDER BY turn_seq",
      projectId,
      batch,
    ).map(mapConversation);
  }

  /** 所有有未归档对话的会话（空闲提交扫描用）。 */
  sessionsWithPending(projectId: string): { sessionKey: string; pending: number; lastActiveAt: number }[] {
    return getRows(
      this.db,
      `SELECT session_key, COUNT(*) AS c, MAX(created_at) AS t FROM conversations
       WHERE project_id = ? AND archive_batch IS NULL AND deleted_at IS NULL
       GROUP BY session_key`,
      projectId,
    ).map((r) => ({
      sessionKey: colStr(r, "session_key"),
      pending: colNum(r, "c"),
      lastActiveAt: colNum(r, "t"),
    }));
  }

  /**
   * 按会话聚合的消息统计（不筛归档状态）。
   *
   * 与 `sessionsWithPending` 的差别：后者只返回「还有未归档消息」的会话，
   * 归档完的会话会从结果里消失。会话列表要同时展示已归档会话，故这里不筛
   * `archive_batch`，把 `pending` 作为一列算出来供界面自行区分。
   */
  sessionStats(projectId: string): { sessionKey: string; messages: number; pending: number; lastActiveAt: number }[] {
    return getRows(
      this.db,
      `SELECT session_key,
              COUNT(*) AS messages,
              SUM(CASE WHEN archive_batch IS NULL THEN 1 ELSE 0 END) AS pending,
              MAX(created_at) AS last_active_at
       FROM conversations
       WHERE project_id = ? AND deleted_at IS NULL
       GROUP BY session_key
       ORDER BY last_active_at DESC`,
      projectId,
    ).map((r) => ({
      sessionKey: colStr(r, "session_key"),
      messages: colNum(r, "messages"),
      pending: colNum(r, "pending"),
      lastActiveAt: colNum(r, "last_active_at"),
    }));
  }

  /** 软删会话的全部对话。 */
  clearSession(projectId: string, sessionKey: string, now = Date.now()): number {
    const r = this.db
      .prepare("UPDATE conversations SET deleted_at = ? WHERE project_id = ? AND session_key = ? AND deleted_at IS NULL")
      .run(now, projectId, sessionKey);
    return Number(r.changes ?? 0);
  }

  /**
   * 扁平消息列表（管理端“对话”视图用，对齐 NLAM 的对话页签）。
   *
   * 为什么不按会话分组返回：提交/归档是后台流程，日常想查的是
   * 「某句话有没有被记录、有没有被归档」，扁平列表 + 关键字/角色筛选
   * 最直接。会话归属仍随每行返回，需要时可按 sessionKey 自行聚合。
   */
  listMessages(
    projectId: string,
    opts: { keyword?: string; role?: ConversationRow["role"]; archived?: boolean; limit?: number } = {},
  ): (ConversationRow & { archived: boolean })[] {
    const where = ["project_id = ?", "deleted_at IS NULL"];
    const args: unknown[] = [projectId];
    if (opts.role) {
      where.push("role = ?");
      args.push(opts.role);
    }
    if (opts.archived === true) where.push("archive_batch IS NOT NULL");
    if (opts.archived === false) where.push("archive_batch IS NULL");
    const kw = opts.keyword?.trim().toLowerCase();
    if (kw) {
      where.push("lower(content) LIKE ?");
      args.push(`%${kw}%`);
    }
    return getRows(
      this.db,
      `SELECT * FROM conversations WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC, turn_seq DESC LIMIT ?`,
      ...args,
      opts.limit ?? 1000,
    ).map((r) => ({ ...mapConversation(r), archived: colStrOrNull(r, "archive_batch") !== null }));
  }
}

function mapConversation(r: Record<string, unknown>): ConversationRow {
  return {
    id: colStr(r, "id"),
    projectId: colStr(r, "project_id"),
    sessionKey: colStr(r, "session_key"),
    turnSeq: colNum(r, "turn_seq"),
    role: colStr(r, "role") as ConversationRow["role"],
    content: colStr(r, "content"),
    createdAt: colNum(r, "created_at"),
    archiveBatch: colStrOrNull(r, "archive_batch"),
    deletedAt: colStrOrNull(r, "deleted_at") === null ? null : colNum(r, "deleted_at"),
  };
}
