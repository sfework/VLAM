import type { DatabaseSync } from "node:sqlite";
import { colJson, colNum, colNumOrNull, colStr, colStrOrNull, getRow, getRows, type SqlRow } from "../db/rows.js";
import {
  ABSTRACT_FILE,
  META_FILE,
  OVERVIEW_FILE,
  asDirUri,
  asFileUri,
  baseName,
  isUnder,
  memoryTypeOf,
  normalizeUri,
  parentUri,
  parseUri,
  type ContextType,
  type MemoryType,
} from "./uri.js";

/** fs 节点：vlam:// 虚拟文件系统的一个条目。 */
export interface FsNode {
  uri: string;
  projectId: string | null;
  parentUri: string;
  name: string;
  isDir: boolean;
  contextType: ContextType;
  memoryType: MemoryType | null;
  /** L2 正文（目录为空串）。 */
  body: string;
  /** L0 摘要（≤ abstract_max_chars，向量检索打在这一层）。 */
  abstract: string;
  /** L1 概览（≤ overview_max_chars，导航与退档用）。 */
  overview: string;
  tags: string[];
  meta: Record<string, unknown>;
  size: number;
  contentHash: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface NewNode {
  uri: string;
  body?: string;
  abstract?: string;
  overview?: string;
  tags?: string[];
  meta?: Record<string, unknown>;
}

export interface ListOptions {
  /** 递归列子树。 */
  recursive?: boolean;
  /** 只返回目录。 */
  directoriesOnly?: boolean;
  /** 名称排序（默认按名称）。 */
  sortBy?: "name" | "mtime";
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

function mapNode(r: SqlRow): FsNode {
  return {
    uri: colStr(r, "uri"),
    projectId: colStrOrNull(r, "project_id"),
    parentUri: colStr(r, "parent_uri"),
    name: colStr(r, "name"),
    isDir: colNum(r, "is_dir") === 1,
    contextType: colStr(r, "context_type") as ContextType,
    memoryType: colStrOrNull(r, "memory_type") as MemoryType | null,
    body: colStr(r, "body"),
    abstract: colStr(r, "abstract"),
    overview: colStr(r, "overview"),
    tags: colJson<string[]>(r, "tags", []),
    meta: colJson<Record<string, unknown>>(r, "meta", {}),
    size: colNum(r, "size"),
    contentHash: colStrOrNull(r, "content_hash"),
    createdAt: colNum(r, "created_at"),
    updatedAt: colNum(r, "updated_at"),
    deletedAt: colNumOrNull(r, "deleted_at"),
  };
}

/**
 * 虚拟文件系统仓储。
 *
 * 设计要点：
 * - URI 是主键，一个路径只能有一个节点，天然唯一；
 * - 目录的 L0/L1 存在 `abstract`/`overview` 列而非独立伴随文件行，
 *   避免"伴随文件与正文不同步"（OpenViking 用真实文件才需要 sidecar）；
 * - 但 `read('.abstract.md')` 仍需可用：由 service 层做虚拟映射，
 *   不在表里存重复行；
 * - 所有查询默认过滤 `deleted_at`，软删可恢复。
 *
 * 项目归属的两类节点：
 * - **项目树节点**（`vlam://projects/{pid}/...`）：`project_id` 必须指向已登记项目；
 * - **作用域容器与全局区**（`vlam://`、`vlam://projects/`、`vlam://global/...`）：
 *   `project_id` 为 NULL，不受外键约束。
 */
export class FsRepo {
  private readonly rawDb: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.rawDb = db;
  }

  /** 底层连接（只读语义，供检索层直接查 FTS/vec 虚表）。 */
  get db(): DatabaseSync {
    return this.rawDb;
  }

  /** 节点的 project_id：只有 `projects/{pid}/...` 形式才有值（容器与全局区为 NULL）。 */
  private projectIdOf(parsed: { scope: string; projectId: string | null }): string | null {
    return parsed.scope === "projects" ? parsed.projectId : null;
  }

  /** 取单节点（未删除）。 */
  get(uri: string): FsNode | undefined {
    const r = getRow(this.rawDb, "SELECT * FROM fs_nodes WHERE uri = ? AND deleted_at IS NULL", normalizeUri(uri));
    return r ? mapNode(r) : undefined;
  }

  /** 批量取节点（id → node；不存在的不含键）。 */
  getMany(uris: readonly string[]): Map<string, FsNode> {
    const out = new Map<string, FsNode>();
    if (!uris.length) return out;
    const normalized = [...new Set(uris.map((u) => normalizeUri(u)))];
    const CHUNK = 400;
    for (let i = 0; i < normalized.length; i += CHUNK) {
      const part = normalized.slice(i, i + CHUNK);
      const ph = part.map(() => "?").join(",");
      for (const r of getRows(
        this.rawDb,
        `SELECT * FROM fs_nodes WHERE uri IN (${ph}) AND deleted_at IS NULL`,
        ...part,
      )) {
        const n = mapNode(r);
        out.set(n.uri, n);
      }
    }
    return out;
  }

  /** 节点是否存在（含目录）。 */
  exists(uri: string): boolean {
    const n = normalizeUri(uri);
    const r = getRow(this.rawDb, "SELECT 1 AS x FROM fs_nodes WHERE uri = ? AND deleted_at IS NULL", n);
    return !!r;
  }

  /** 按父目录列直接子项（不含自身，跳过已删除）。 */
  listChildren(dirUri: string): FsNode[] {
    const parent = asDirUri(dirUri);
    return getRows(
      this.rawDb,
      "SELECT * FROM fs_nodes WHERE parent_uri = ? AND deleted_at IS NULL ORDER BY is_dir DESC, name ASC",
      parent,
    ).map(mapNode);
  }

  /** 列子树（前缀匹配），按 URI 排序保证父子相邻。 */
  listSubtree(dirUri: string): FsNode[] {
    const root = asDirUri(dirUri);
    const prefix = `${root.replace(/\/+$/, "")}/`;
    // 注意：LIKE 的 `%`/`_` 转义需要显式 ESCAPE 子句，否则反斜杠前缀匹配不到任何行
    return getRows(
      this.rawDb,
      "SELECT * FROM fs_nodes WHERE uri LIKE ? ESCAPE '\\' AND deleted_at IS NULL AND uri <> ? ORDER BY uri ASC",
      `${prefix.replace(/[%_\\]/g, (m) => `\\${m}`)}%`,
      root,
    ).map(mapNode);
  }

  /**
   * 通用列举：`recursive=false` 只列直接子项，`true` 列整棵子树。
   *
   * 用前缀 LIKE 而非递归 CTE：URI 是层级字符串，前缀即子树，
   * 一次索引扫描完成，比递归快且不受深度限制。
   */
  list(dirUri: string, opts: ListOptions = {}): FsNode[] {
    let nodes = opts.recursive ? this.listSubtree(dirUri) : this.listChildren(dirUri);
    if (opts.directoriesOnly) nodes = nodes.filter((n) => n.isDir);
    const dir = opts.sortOrder === "desc" ? -1 : 1;
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (opts.sortBy === "mtime") return (a.updatedAt - b.updatedAt) * dir;
      return a.name.localeCompare(b.name) * dir;
    });
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 1000;
    return nodes.slice(offset, offset + limit);
  }

  /** 名称模式匹配（glob 用；`*` 单段，`**` 跨段，`?` 单字符，`[]` 字符集）。 */
  glob(baseUri: string, pattern: string, limit = 100): FsNode[] {
    const root = asDirUri(baseUri);
    const all = this.listSubtree(root);
    const re = globToRegExp(pattern);
    const rootBody = root.replace(/\/+$/, "");
    return all
      .filter((n) => {
        const rel = n.uri.startsWith(`${rootBody}/`) ? n.uri.slice(rootBody.length + 1) : n.uri;
        return re.test(rel.replace(/\/$/, ""));
      })
      .slice(0, limit);
  }

  /**
   * 写入节点（幂等 upsert）。
   *
   * 目录与文件的语义差异：
   * - 目录：body 恒空，abstract/overview 是它自己的 L0/L1；
   * - 文件：body 是 L2 正文，abstract/overview 是该文件的摘要（由语义队列生成）。
   *
   * 返回是否新建（供队列入队判断：新建才需要生成 L0/L1）。
   */
  write(input: NewNode, now = Date.now()): { node: FsNode; created: boolean } {
    const p = parseUri(input.uri);
    const uri = p.isDir ? asDirUri(p.uri) : asFileUri(p.uri);
    const parsed = parseUri(uri);
    // 父链自动补齐：仓储层自洽，不依赖调用方先 ensureDir。
    // 目录写入时不能给自己建父链（会把自己当成别人的父），故只对文件与深层目录建。
    const parent = parentUri(uri);
    if (parent && parent !== "vlam://" && !this.get(parent)) this.ensureDir(parent, now);
    const existing = this.get(uri);
    const body = input.body ?? existing?.body ?? "";
    const hash = hashContent(body);
    const meta = JSON.stringify(input.meta ?? existing?.meta ?? {});
    const tags = JSON.stringify(input.tags ?? existing?.tags ?? []);

    if (existing) {
      this.rawDb
        .prepare(
          `UPDATE fs_nodes SET body = ?, abstract = ?, overview = ?, tags = ?, meta = ?,
             size = ?, content_hash = ?, updated_at = ? WHERE uri = ?`,
        )
        .run(
          body,
          input.abstract ?? existing.abstract,
          input.overview ?? existing.overview,
          tags,
          meta,
          Buffer.byteLength(body, "utf8"),
          hash,
          now,
          uri,
        );
      return { node: this.get(uri)!, created: false };
    }

    this.rawDb
      .prepare(
        `INSERT INTO fs_nodes (uri, project_id, parent_uri, name, is_dir, context_type, memory_type,
           body, abstract, overview, tags, meta, size, content_hash, created_at, updated_at, deleted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
      )
      .run(
        uri,
        this.projectIdOf(parsed),
        parentUri(uri) ?? "vlam://",
        baseName(uri) || uri,
        parsed.isDir ? 1 : 0,
        parsed.contextType,
        memoryTypeOf(parsed.segments),
        body,
        input.abstract ?? "",
        input.overview ?? "",
        tags,
        meta,
        Buffer.byteLength(body, "utf8"),
        hash,
        now,
        now,
      );
    return { node: this.get(uri)!, created: true };
  }

  /** 只更新 L0/L1（语义队列产出，不触碰正文与时间戳语义）。 */
  setSummary(uri: string, abstract: string, overview: string, now = Date.now()): void {
    this.rawDb
      .prepare("UPDATE fs_nodes SET abstract = ?, overview = ?, updated_at = ? WHERE uri = ?")
      .run(abstract, overview, now, asDirUri(uri) === normalizeUri(uri) ? normalizeUri(uri) : asFileUri(uri));
  }

  /** 只更新正文（保留 L0/L1 待队列刷新）。 */
  setBody(uri: string, body: string, now = Date.now()): void {
    const u = asFileUri(uri);
    this.rawDb
      .prepare(
        "UPDATE fs_nodes SET body = ?, size = ?, content_hash = ?, updated_at = ? WHERE uri = ?",
      )
      .run(body, Buffer.byteLength(body, "utf8"), hashContent(body), now, u);
  }

  /** 软删节点（目录则整棵子树）。返回受影响条数。 */
  remove(uri: string, recursive: boolean, now = Date.now()): number {
    const n = normalizeUri(uri);
    const node = this.get(n);
    if (!node) return 0;
    if (node.isDir) {
      const children = this.listSubtree(n);
      if (children.length && !recursive) {
        throw new Error(`目录非空，需要 recursive=true：${n}`);
      }
      const all = [n, ...children.map((c) => c.uri)];
      const ph = all.map(() => "?").join(",");
      this.rawDb
        .prepare(`UPDATE fs_nodes SET deleted_at = ? WHERE uri IN (${ph})`)
        .run(now, ...all);
      return all.length;
    }
    this.rawDb.prepare("UPDATE fs_nodes SET deleted_at = ? WHERE uri = ?").run(now, n);
    return 1;
  }

  /** 移动/重命名（目录则整棵子树重写 URI 前缀）。返回受影响条数。 */
  move(fromUri: string, toUri: string, now = Date.now()): number {
    const from = normalizeUri(fromUri);
    const to = normalizeUri(toUri);
    if (from === to) return 0;
    const node = this.get(from);
    if (!node) throw new Error(`源不存在：${from}`);
    const fromDir = asDirUri(from);
    const toDir = asDirUri(to);

    if (!node.isDir) {
      if (!this.get(from)) throw new Error(`源不存在：${from}`);
      if (this.get(asFileUri(to))) throw new Error(`目标已存在：${to}`);
      this.rawDb
        .prepare("UPDATE fs_nodes SET uri = ?, parent_uri = ?, name = ?, updated_at = ? WHERE uri = ?")
        .run(asFileUri(to), parentUri(asFileUri(to)) ?? "vlam://", baseName(asFileUri(to)), now, asFileUri(from));
      return 1;
    }

    if (isUnder(toDir, fromDir)) throw new Error("不能把目录移动到自身子树内");
    const subtree = this.listSubtree(fromDir);
    const rows = [node, ...subtree];
    const stmt = this.rawDb.prepare(
      "UPDATE fs_nodes SET uri = ?, parent_uri = ?, name = ?, updated_at = ? WHERE uri = ?",
    );
    for (const r of rows) {
      const nextUri = r.uri === fromDir ? toDir : `${toDir.replace(/\/+$/, "")}/${r.uri.slice(fromDir.length)}`;
      const nextParent = r.uri === fromDir ? parentUri(toDir) ?? "vlam://" : parentUri(nextUri) ?? "vlam://";
      stmt.run(nextUri, nextParent, baseName(nextUri) || nextUri, now, r.uri);
    }
    return rows.length;
  }

  /** 项目内某类型的全部节点（供画像/清单渲染）。 */
  listByType(projectId: string | null, contextType: ContextType, memoryType?: MemoryType): FsNode[] {
    const where = ["deleted_at IS NULL", "context_type = ?"];
    const args: unknown[] = [contextType];
    if (projectId) {
      where.push("project_id = ?");
      args.push(projectId);
    }
    if (memoryType) {
      where.push("memory_type = ?");
      args.push(memoryType);
    }
    return getRows(
      this.rawDb,
      `SELECT * FROM fs_nodes WHERE ${where.join(" AND ")} ORDER BY updated_at DESC`,
      ...args,
    ).map(mapNode);
  }

  /** 活跃节点总数（版本位与统计用）。 */
  count(projectId?: string | null, contextType?: ContextType): number {
    const where = ["deleted_at IS NULL"];
    const args: unknown[] = [];
    if (projectId !== undefined && projectId !== null) {
      where.push("project_id = ?");
      args.push(projectId);
    }
    if (contextType) {
      where.push("context_type = ?");
      args.push(contextType);
    }
    const r = getRow(this.rawDb, `SELECT COUNT(*) AS c FROM fs_nodes WHERE ${where.join(" AND ")}`, ...args);
    return r ? colNum(r, "c") : 0;
  }

  /**
   * 版本位（缓存失效键）：最大 updated_at + 条数。
   *
   * 与 NLAM 的 versionStamp 同理——只用 updated_at 会漏掉"删掉最后一条"的情况，
   * 条数可覆盖该边界。
   */
  versionStamp(projectId: string | null): string {
    const r = projectId
      ? getRow(
          this.rawDb,
          `SELECT COALESCE(MAX(updated_at), 0) AS u, COUNT(*) AS n FROM fs_nodes
           WHERE project_id = ? AND deleted_at IS NULL`,
          projectId,
        )
      : getRow(
          this.rawDb,
          "SELECT COALESCE(MAX(updated_at), 0) AS u, COUNT(*) AS n FROM fs_nodes WHERE deleted_at IS NULL",
        );
    if (!r) return "0-0";
    return `${colNum(r, "u")}-${colNum(r, "n")}`;
  }

  /** 子项中最近更新时间（目录新鲜度判断）。 */
  latestChildUpdate(dirUri: string): number {
    const root = asDirUri(dirUri).replace(/\/+$/, "");
    const r = getRow(
      this.rawDb,
      "SELECT COALESCE(MAX(updated_at), 0) AS u FROM fs_nodes WHERE parent_uri = ? AND deleted_at IS NULL",
      `${root}/`,
    );
    return r ? colNum(r, "u") : 0;
  }

  /** 确保目录链存在（幂等；写入文件前调用）。 */
  ensureDir(dirUri: string, now = Date.now()): FsNode[] {
    const target = asDirUri(dirUri);
    const chain: string[] = [];
    let cur: string | null = target;
    while (cur && cur !== "vlam://") {
      chain.unshift(cur);
      cur = parentUri(cur);
    }
    const created: FsNode[] = [];
    for (const dir of chain) {
      if (this.get(dir)) continue;
      const { node } = this.write({ uri: dir }, now);
      created.push(node);
    }
    return created;
  }

  /** 侧车文件名集合（供 ls / service 层隐藏判断）。 */
  static readonly SIDECARS = new Set([ABSTRACT_FILE, OVERVIEW_FILE, META_FILE]);
}

/** 内容哈希（缓存与幂等判断用）。 */
export function hashContent(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * glob 模式 → 正则。
 *
 * 语义按 OpenViking/常见 shell 约定：
 *   `*`  匹配除 `/` 外任意长度
 *   `**` 匹配任意长度（含 `/`）
 *   `?`  匹配单个非 `/` 字符
 *   `[]` 字符集（支持 `!` 取反与 `a-z` 区间）
 */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` 允许匹配零层目录
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) {
        out += "\\[";
      } else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        out += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else if (/[.+^${}()|\\/]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

