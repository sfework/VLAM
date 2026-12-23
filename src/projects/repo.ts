import type { DatabaseSync } from "node:sqlite";
import { newId } from "../infra/id.js";
import { colNum, colStr, colStrOrNull, getRow, getRows } from "../db/rows.js";
import { normalizeProjectPath, deriveProjectName } from "./normalize.js";

export interface ProjectRow {
  id: string;
  path: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  deletedAt: number | null;
}

function mapProject(r: Record<string, unknown>): ProjectRow {
  return {
    id: colStr(r, "id"),
    path: colStr(r, "path"),
    name: colStr(r, "name"),
    createdAt: colNum(r, "created_at"),
    lastSeenAt: colNum(r, "last_seen_at"),
    deletedAt: colStrOrNull(r, "deleted_at") === null ? null : colNum(r, "deleted_at"),
  };
}

/**
 * 项目仓储。
 *
 * 项目是 VLAM 的一级隔离维度（对应 OpenViking 的 user 命名空间，
 * 但单用户场景下用"项目"更有意义）：所有记忆/资源/技能/会话都挂在
 * `vlam://projects/{projectId}/` 之下，跨项目不可见。
 */
export class ProjectRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 按磁盘路径查找（规范化后比较）。 */
  findByPath(path: string): ProjectRow | undefined {
    const normalized = normalizeProjectPath(path);
    const r = getRow(
      this.db,
      "SELECT * FROM projects WHERE path = ? AND deleted_at IS NULL",
      normalized,
    );
    return r ? mapProject(r) : undefined;
  }

  findById(id: string): ProjectRow | undefined {
    const r = getRow(this.db, "SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL", id);
    return r ? mapProject(r) : undefined;
  }

  /**
   * 登记项目（幂等）。已存在则刷新 last_seen_at。
   *
   * 新项目自动创建标准目录骨架（memories/resources/skills/sessions），
   * 由调用方传入的回调完成——仓储不直接依赖 FsService，避免环依赖。
   */
  ensure(path: string, now = Date.now()): { project: ProjectRow; created: boolean } {
    const normalized = normalizeProjectPath(path);
    const existing = this.findByPath(normalized);
    if (existing) {
      this.db.prepare("UPDATE projects SET last_seen_at = ? WHERE id = ?").run(now, existing.id);
      return { project: { ...existing, lastSeenAt: now }, created: false };
    }
    const id = newId("prj");
    const name = deriveProjectName(normalized) || normalized;
    this.db
      .prepare("INSERT INTO projects (id, path, name, created_at, last_seen_at, deleted_at) VALUES (?,?,?,?,?,NULL)")
      .run(id, normalized, name, now, now);
    return { project: this.findById(id)!, created: true };
  }

  list(): ProjectRow[] {
    return getRows(
      this.db,
      "SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY last_seen_at DESC",
    ).map(mapProject);
  }

  /**
   * 改名 / 换目录。
   *
   * 换目录时记忆、会话、画像按 project_id 保留（URI 以 id 为路径段，与 path 无关），
   * 因此改路径只是让该磁盘路径后续命中原项目，不会丢失任何上下文。
   * 新路径若已被其他项目占用则拒绝，否则两个项目会争抢同一路径的会话。
   */
  update(id: string, input: { name?: string; path?: string }): ProjectRow | undefined {
    const existing = this.findById(id);
    if (!existing) return undefined;
    let nextPath = existing.path;
    if (input.path !== undefined && input.path.trim()) {
      nextPath = normalizeProjectPath(input.path);
      const clash = this.findByPath(nextPath);
      if (clash && clash.id !== id) throw new Error(`路径已被其他项目占用：${nextPath}`);
    }
    const nextName = input.name?.trim() || existing.name;
    this.db
      .prepare("UPDATE projects SET name = ?, path = ? WHERE id = ?")
      .run(nextName, nextPath, id);
    return this.findById(id);
  }

  /**
     * 软删项目（其下 fs 节点一并软删，由调用方负责）。
     *
     * 软删时把 path 让出来（追加 `?deleted={id}` 后缀）：
     * path 有 UNIQUE 约束，若不释放，同一路径重新登记必然撞唯一键（500）。
     * 释放后原 path 可被新项目复用，而旧行仍保留审计价值（project_id 不变，
     * fs_nodes / conversations 等一律按 id 关联，不受 path 变化影响）。
     */
  softDelete(id: string, now = Date.now()): void {
      this.db
        .prepare("UPDATE projects SET path = path || '?deleted=' || id, deleted_at = ? WHERE id = ?")
        .run(now, id);
  }
}
