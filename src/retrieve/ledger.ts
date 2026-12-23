import type { DatabaseSync } from "node:sqlite";
import { colNum, getRow, getRows } from "../db/rows.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("retrieve:ledger");

/**
 * 账本保留轮数。
 *
 * 必须大于 `recall_dedup_turns` 的上限（100），否则被 prune 掉的冷却记录
 * 会让去重提前失效。取 128 留出余量。
 */
const PRUNE_KEEP_TURNS = 128;

/**
 * 跨轮召回去重账本。
 *
 * 对应 OpenViking 的 `.recall_log.json`。解决的问题：
 * 短会话里同一批记忆会被反复注入（"已重启""继续"这类消息每轮都命中同一个 top1），
 * 造成两个后果——(1) 模型重复看到同样内容，浪费预算；
 * (2) 记忆库覆盖率永远停在同一小片区间（实测 688 条记忆只有 45.7% 曾被注入过）。
 *
 * 三个设计要点（均来自 OpenViking 的实践）：
 *  1) **轮次时钟**每召回一次 +1，而不是每消息 +1；
 *  2) **空召回也要记录轮次**——否则时钟停滞，冷却永不失效；
 *  3) **`uri` 档位的条目不参与冷却**：它没真正提供内容，
 *     下一轮预算够了应该能再取到（OpenViking 的 `detail == "uri"` 跳过逻辑）。
 */
export class RecallLedger {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 当前轮次（该会话已发生的召回次数）。 */
  currentTurn(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      "SELECT COALESCE(MAX(turn), 0) AS t FROM recall_ledger WHERE project_id = ? AND session_key = ?",
      projectId,
      sessionKey,
    );
    return r ? colNum(r, "t") : 0;
  }

  /** 下一次召回的轮次号。 */
  nextTurn(projectId: string, sessionKey: string): number {
    return this.currentTurn(projectId, sessionKey) + 1;
  }

  /**
   * 冷却集合：最近 `dedupTurns` 轮内已注入且真正提供了内容的 URI。
   *
   * `dedupTurns <= 0` 或未传会话 → 返回空集（等于关闭去重）。
   */
  cooledUris(projectId: string, sessionKey: string, dedupTurns: number): Set<string> {
    if (dedupTurns <= 0 || !sessionKey) return new Set();
    const turn = this.currentTurn(projectId, sessionKey);
    if (turn <= 0) return new Set();
    const from = turn - dedupTurns + 1;
    const rows = getRows(
      this.db,
      `SELECT DISTINCT uri FROM recall_ledger
       WHERE project_id = ? AND session_key = ? AND turn >= ? AND detail <> 'uri'`,
      projectId,
      sessionKey,
      from,
    );
    return new Set(rows.map((r) => String(r["uri"])));
  }

  /**
   * 记录本轮注入。
   *
   * 即使 `entries` 为空也要写轮次（用一条哨兵记录 `uri=''` 占位）——
   * 否则"连续几轮都没命中"时轮次不前进，之前冷却的条目会永远冷却。
   * 哨兵在冷却查询里被 `detail <> 'uri'` 与空 uri 过滤掉。
   */
  record(
    projectId: string,
    sessionKey: string,
    entries: readonly { uri: string; tier: string }[],
    now = Date.now(),
  ): number {
    if (!sessionKey) return 0;
    const turn = this.nextTurn(projectId, sessionKey);
    const stmt = this.db.prepare(
      `INSERT INTO recall_ledger (project_id, session_key, turn, uri, detail, recorded_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(project_id, session_key, uri) DO UPDATE SET
         turn = excluded.turn, detail = excluded.detail, recorded_at = excluded.recorded_at`,
    );

    // 空召回也推进时钟（哨兵 uri 为空串，冷却查询会忽略它）
    if (!entries.length) {
      stmt.run(projectId, sessionKey, turn, "", "", now);
    } else {
      for (const e of entries) {
        if (!e.uri) continue;
        stmt.run(projectId, sessionKey, turn, e.uri, e.tier, now);
      }
    }
    this.prune(projectId, sessionKey, turn, PRUNE_KEEP_TURNS);
    return turn;
  }

  /** 清理过期记录：只保留最近 `keepTurns` 轮内的，并限制总量。 */
  private prune(projectId: string, sessionKey: string, turn: number, keepTurns: number): void {
    const from = turn - keepTurns;
    if (from > 0) {
      this.db
        .prepare("DELETE FROM recall_ledger WHERE project_id = ? AND session_key = ? AND turn < ?")
        .run(projectId, sessionKey, from);
    }
    const r = getRow(
      this.db,
      "SELECT COUNT(*) AS c FROM recall_ledger WHERE project_id = ? AND session_key = ?",
      projectId,
      sessionKey,
    );
    const count = r ? colNum(r, "c") : 0;
    if (count > 500) {
      this.db
        .prepare(
          `DELETE FROM recall_ledger WHERE rowid IN (
             SELECT rowid FROM recall_ledger WHERE project_id = ? AND session_key = ?
             ORDER BY turn ASC LIMIT ?)`,
        )
        .run(projectId, sessionKey, count - 500);
    }
  }

  /** 会话重置时清空账本。 */
  clear(projectId: string, sessionKey: string): number {
    const r = getRow(
      this.db,
      "SELECT COUNT(*) AS c FROM recall_ledger WHERE project_id = ? AND session_key = ?",
      projectId,
      sessionKey,
    );
    this.db
      .prepare("DELETE FROM recall_ledger WHERE project_id = ? AND session_key = ?")
      .run(projectId, sessionKey);
    return r ? colNum(r, "c") : 0;
  }

  /** 诊断：某会话的账本快照。 */
  snapshot(projectId: string, sessionKey: string): { turn: number; uris: { uri: string; turn: number; detail: string }[] } {
    const turn = this.currentTurn(projectId, sessionKey);
    const rows = getRows(
      this.db,
      `SELECT uri, turn, detail FROM recall_ledger
       WHERE project_id = ? AND session_key = ? AND uri <> '' ORDER BY turn DESC LIMIT 200`,
      projectId,
      sessionKey,
    );
    return {
      turn,
      uris: rows.map((r) => ({ uri: String(r["uri"]), turn: colNum(r, "turn"), detail: String(r["detail"]) })),
    };
  }
}
