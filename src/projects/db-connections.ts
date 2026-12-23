import type { DatabaseSync } from "node:sqlite";
import { newId } from "../infra/id.js";
import { colNum, colStr, getRow, getRows } from "../db/rows.js";

/** 支持的数据库方言（对齐 NLAM：含 sqlite，裸连接串直接透传驱动）。 */
export type DbType = "sqlite" | "mysql" | "postgresql" | "sqlserver";

/** 项目级外部数据库连接（供 MCP sql_query 工具使用）。 */
export interface DbConnRow {
  id: string;
  projectId: string;
  name: string;
  dbType: DbType;
  /** 裸连接串（不回显给模型）。 */
  connectionString: string;
  createdAt: number;
  updatedAt: number;
}

export interface NewDbConn {
  name: string;
  dbType: DbType;
  /** 裸连接串（各方言口径见 sqlquery/drivers.ts）。 */
  connectionString: string;
}

const DB_TYPES: readonly DbType[] = ["sqlite", "mysql", "postgresql", "sqlserver"];

export function isValidDbType(v: string): v is DbType {
  return (DB_TYPES as readonly string[]).includes(v);
}

/**
 * 项目数据库连接仓储。
 *
 * 连接串原样落库，查询时直接透传对应方言驱动（drivers.ts）。对外只暴露
 * 名称与类型，不回显连接串。连接不再有启停状态，多条连接平等可用。
 */
export class DbConnRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByName(projectId: string, name: string): DbConnRow | undefined {
    const r = getRow(
      this.db,
      "SELECT * FROM project_db_connections WHERE project_id = ? AND name = ? LIMIT 1",
      projectId,
      name,
    );
    return r ? this.map(r) : undefined;
  }

  findById(id: string): DbConnRow | undefined {
    const r = getRow(this.db, "SELECT * FROM project_db_connections WHERE id = ?", id);
    return r ? this.map(r) : undefined;
  }

  list(projectId: string): DbConnRow[] {
    return getRows(
      this.db,
      "SELECT * FROM project_db_connections WHERE project_id = ? ORDER BY name COLLATE NOCASE ASC",
      projectId,
    ).map((r) => this.map(r));
  }

  /** 新增或编辑（同名唯一）。 */
  save(input: { id?: string; projectId: string; name: string; dbType: DbType; connectionString: string }): DbConnRow {
    if (!isValidDbType(input.dbType)) throw new Error(`非法数据库类型: ${input.dbType}`);
    const name = input.name.trim();
    if (!name) throw new Error("连接名不能为空");
    const now = Date.now();

    this.db.exec("BEGIN");
    let id = input.id;
    try {
      if (id) {
        const existing = this.findById(id);
        if (!existing) throw new Error(`连接不存在: ${id}`);
        const clash = getRow(
          this.db,
          "SELECT id FROM project_db_connections WHERE project_id = ? AND name = ? AND id != ?",
          input.projectId, name, id,
        );
        if (clash) throw new Error(`连接名已存在: ${name}`);
        this.db
          .prepare("UPDATE project_db_connections SET name=?, db_type=?, connection_string=?, updated_at=? WHERE id=?")
          .run(name, input.dbType, input.connectionString, now, id);
      } else {
        id = newId("conn");
        const clash = getRow(
          this.db,
          "SELECT id FROM project_db_connections WHERE project_id = ? AND name = ?",
          input.projectId, name,
        );
        if (clash) throw new Error(`连接名已存在: ${name}`);
        this.db
          .prepare(
            "INSERT INTO project_db_connections (id, project_id, name, db_type, connection_string, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
          )
          .run(id, input.projectId, name, input.dbType, input.connectionString, now, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.findById(id)!;
  }

  delete(id: string): boolean {
    const r = this.db.prepare("DELETE FROM project_db_connections WHERE id = ?").run(id);
    return r.changes > 0;
  }

  private map(r: Record<string, unknown>): DbConnRow {
    return {
      id: colStr(r, "id"),
      projectId: colStr(r, "project_id"),
      name: colStr(r, "name"),
      dbType: colStr(r, "db_type") as DbType,
      connectionString: colStr(r, "connection_string"),
      createdAt: colNum(r, "created_at"),
      updatedAt: colNum(r, "updated_at"),
    };
  }
}