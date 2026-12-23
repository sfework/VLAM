import type { DatabaseSync } from "node:sqlite";
import { newId } from "../infra/id.js";
import { colNum, colStr, getRow, getRows, type SqlRow } from "../db/rows.js";

export interface PromptRow {
  id: string;
  name: string;
  content: string;
  /** 是否生效。启用互斥：全表最多一条为 true（由部分唯一索引强制）。 */
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

function mapPrompt(r: SqlRow): PromptRow {
  return {
    id: colStr(r, "id"),
    name: colStr(r, "name"),
    content: colStr(r, "content"),
    isActive: colNum(r, "is_active") === 1,
    createdAt: colNum(r, "created_at"),
    updatedAt: colNum(r, "updated_at"),
  };
}

/**
 * 提示词仓储（全局作用域，不归属项目）。
 *
 * 为什么不放进 vlam:// 虚拟文件系统：
 *  - 提示词是"注入配置"而非"可检索知识"，进了 FS 就会被向量索引命中，
 *    等于把系统提示词当成回忆塞给模型，语义上错误；
 *  - 启用互斥需要事务级保证，文件系统的 meta 字段无法约束。
 *
 * 与 soul.md 的分工：soul 是项目级、单文件、恒定指令；提示词是全局、多条、
 * 可切换的指令集。两者都进 system，注入顺序 soul → prompts → profile。
 */
export class PromptRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 全部提示词，名称正序（与 NLAM 列表一致）。 */
  list(): PromptRow[] {
    return getRows(this.db, "SELECT * FROM prompts ORDER BY name COLLATE NOCASE ASC").map(mapPrompt);
  }

  get(id: string): PromptRow | undefined {
    const r = getRow(this.db, "SELECT * FROM prompts WHERE id = ?", id);
    return r ? mapPrompt(r) : undefined;
  }

  /** 当前生效的一条（互斥保证至多一条）。 */
  active(): PromptRow | undefined {
    const r = getRow(this.db, "SELECT * FROM prompts WHERE is_active = 1 LIMIT 1");
    return r ? mapPrompt(r) : undefined;
  }

  /**
   * 新建。`active` 为真时先停用其余——互斥在应用层显式表达一次，
   * 不完全依赖索引报错，错误信息对用户更友好。
   */
  create(input: { name: string; content: string; active?: boolean }): PromptRow {
    const now = Date.now();
    const id = newId("prm");
    const active = input.active === true;
    this.db.exec("BEGIN");
    try {
      if (active) this.db.prepare("UPDATE prompts SET is_active = 0 WHERE is_active = 1").run();
      this.db
        .prepare("INSERT INTO prompts (id, name, content, is_active, created_at, updated_at) VALUES (?,?,?,?,?,?)")
        .run(id, input.name, input.content, active ? 1 : 0, now, now);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.get(id)!;
  }

  /**
   * 更新（部分字段）。只写实际传入的字段——
   * 显式 undefined 覆盖会让未传字段写成旧值之外的默认，这个坑在 models 上踩过。
   */
  update(id: string, input: { name?: string; content?: string; active?: boolean }): PromptRow | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const name = input.name ?? existing.name;
    const content = input.content ?? existing.content;
    const active = input.active ?? existing.isActive;
    this.db.exec("BEGIN");
    try {
      // 启用本条 → 先停用其余，保证互斥
      if (active && !existing.isActive) {
        this.db.prepare("UPDATE prompts SET is_active = 0 WHERE id <> ? AND is_active = 1").run(id);
      }
      this.db
        .prepare("UPDATE prompts SET name = ?, content = ?, is_active = ?, updated_at = ? WHERE id = ?")
        .run(name, content, active ? 1 : 0, Date.now(), id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.get(id);
  }

  delete(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM prompts WHERE id = ?").run(id).changes ?? 0) > 0;
  }
}
