import type { SettingsService } from "../settings/service.js";
import type { FsIndexer } from "../db/indexer.js";
import type { SemanticQueue } from "../db/semantic-queue.js";
import { FsRepo, type FsNode, type ListOptions } from "./repo.js";
import {
  ABSTRACT_FILE,
  META_FILE,
  OVERVIEW_FILE,
  asDirUri,
  asFileUri,
  baseName,
  isUnder,
  joinUri,
  normalizeUri,
  parentUri,
  parseUri,
  relPath,
  sidecarUri,
  UriError,
  type ContextLevel,
} from "./uri.js";
import { createLogger } from "../infra/logger.js";
import { pickAbstract } from "../extract/summary.js";

const log = createLogger("fs");

/** 读取结果：正文 + 实际档位。 */
export interface ReadResult {
  uri: string;
  /** 实际返回的档位：0=L0 摘要 1=L1 概览 2=正文。 */
  level: ContextLevel;
  text: string;
  node: FsNode;
}

/** 列举条目（对外视图）。 */
export interface LsEntry {
  name: string;
  uri: string;
  isDir: boolean;
  contextType: string;
  /** 摘要（L0，默认给出，便于 Agent 判断是否需要 read）。 */
  abstract: string;
  size: number;
  updatedAt: number;
  /** 子项数（仅目录）。 */
  count?: number;
}

export interface WriteResult {
  uri: string;
  created: boolean;
  /** 已入队生成 L0/L1（异步）。 */
  queued: boolean;
}

/**
 * 虚拟文件系统服务：Agent 与 MCP 工具的读写入口。
 *
 * 与仓储的分工：repo 只管数据落地，service 承担语义——
 *  - 侧车文件虚拟映射（`read('.abstract.md')` 不查表，直接返回 L0）；
 *  - 写入后自动入语义队列与索引；
 *  - `read` 支持档位选择（level=0/1/2），这是 L0/L1/L2 分层的对外出口；
 *  - 列举默认隐藏侧车文件，与 OpenViking 的 `ls` 行为一致。
 */
export class FsService {
  private readonly repo: FsRepo;
  private readonly indexer: FsIndexer;
  private readonly queue: SemanticQueue;
  private readonly settings: SettingsService;

  constructor(repo: FsRepo, indexer: FsIndexer, queue: SemanticQueue, settings: SettingsService) {
    this.repo = repo;
    this.indexer = indexer;
    this.queue = queue;
    this.settings = settings;
  }

  // ── 写 ──

  /**
   * 写入文件（幂等）。父目录链自动创建。
   *
   * 目录写入：body 忽略，供 mkdir 与 ensureDir 使用。
   * 文件写入：正文变更后重新入队生成 L0/L1（摘要必须跟着正文走，
   * 否则检索会拿到过期摘要——这是分层设计里最容易腐化的地方）。
   */
  write(uri: string, body: string, opts: { tags?: string[]; meta?: Record<string, unknown> } = {}): WriteResult {
    const p = parseUri(uri);
    if (p.isSidecar) {
      throw new UriError(`侧车文件（${baseName(uri)}）由系统维护，不能直接写入：请写入目录或正文 URI`);
    }
    const now = Date.now();
    if (p.isDir) {
      this.ensureDirChain(asDirUri(p.uri));
      return { uri: asDirUri(p.uri), created: false, queued: false };
    }

    const target = asFileUri(p.uri);
    this.ensureDirChain(asDirUri(parentUri(target) ?? "vlam://"));
    const before = this.repo.get(target);
    const { node, created } = this.repo.write({ uri: target, body, tags: opts.tags, meta: opts.meta }, now);

    // 正文未变则不必重算摘要（写入相同内容很高频：MCP 幂等写入、重试）
    const changed = !before || before.body !== node.body;
    if (changed) {
      this.indexer.reindexFts(node);
      this.queue.enqueue(node.uri, node.projectId, "write", now);
    }
    /**
     * 新增文件时刷新父目录 L0。
     *
     * 目录摘要由子项摘要聚合而来，`ensureDirChain` 只在目录**本身**新建时入队，
     * 往已存在的目录里写第一个文件不会触发重算——目录 L0 于是长期停在
     * "该目录为空"，而 ls/tree 的导航正依赖这一层。只在 created 时补一次，
     * 改写已有文件不重复触发。
     */
    if (created) {
      const parent = parentUri(target);
      if (parent) this.queue.enqueue(asDirUri(parent), node.projectId, "dir_refresh", now);
    }
    return { uri: node.uri, created, queued: changed };
  }

  /** 创建目录（含父链）。 */
  mkdir(uri: string): { uri: string; created: string[] } {
    const dir = asDirUri(normalizeUri(uri));
    const created = this.ensureDirChain(dir).map((n) => n.uri);
    return { uri: dir, created };
  }

  private ensureDirChain(dirUri: string): FsNode[] {
    const created = this.repo.ensureDir(dirUri);
    for (const n of created) {
      this.indexer.reindexFts(n);
      this.queue.enqueue(n.uri, n.projectId, "dir_refresh");
    }
    return created;
  }

  /** 局部编辑：旧串 → 新串（`replaceAll=false` 时要求唯一匹配）。 */
  edit(uri: string, oldString: string, newString: string, replaceAll = false): { uri: string; replacements: number } {
    const node = this.requireFile(uri);
    if (!oldString) throw new UriError("old_string 不能为空");
    const parts = node.body.split(oldString);
    const count = parts.length - 1;
    if (count === 0) throw new UriError("未找到匹配内容");
    if (count > 1 && !replaceAll) {
      throw new UriError(`匹配到 ${count} 处，请提供更长的上下文或设置 replace_all=true`);
    }
    const body = replaceAll ? parts.join(newString) : node.body.replace(oldString, newString);
    const r = this.write(node.uri, body);
    return { uri: r.uri, replacements: replaceAll ? count : 1 };
  }

  /** 软删（目录需 recursive）。 */
  remove(uri: string, recursive = false): { removed: number } {
    const n = normalizeUri(uri);
    const subtree = (() => {
      const node = this.repo.get(n);
      if (!node) return [];
      return node.isDir ? [n, ...this.repo.listSubtree(n).map((x) => x.uri)] : [n];
    })();
    const removed = this.repo.remove(n, recursive);
    this.indexer.removeMany(subtree);
    for (const u of subtree) this.queue.complete(u);
    return { removed };
  }

  /** 移动/重命名。索引随 URI 变化重建。 */
  move(fromUri: string, toUri: string): { from: string; to: string; moved: number } {
    const from = normalizeUri(fromUri);
    const to = normalizeUri(toUri);
    const before = (() => {
      const node = this.repo.get(from);
      if (!node) return [];
      return node.isDir ? [from, ...this.repo.listSubtree(from).map((x) => x.uri)] : [from];
    })();
    const moved = this.repo.move(from, to);
    for (const u of before) this.indexer.removeIndex(u);
    // 重建索引 + 重新入队（URI 变了，向量主键也变了）
    const after = parseUri(to).isDir
      ? [asDirUri(to), ...this.repo.listSubtree(asDirUri(to)).map((x) => x.uri)]
      : [asFileUri(to)];
    for (const u of after) {
      const node = this.repo.get(u);
      if (!node) continue;
      this.indexer.reindexFts(node);
      this.queue.enqueue(node.uri, node.projectId, "reindex");
    }
    return { from, to, moved };
  }

  // ── 读 ──

  /**
   * 读取内容，按档位返回。
   *
   * 侧车 URI（`.abstract.md` / `.overview.md`）做虚拟映射：
   * 表里没有这行，但 read 必须能取到——OpenViking 的 `read` 对它返回
   * frontmatter + 正文，这里简化为纯正文（VLAM 不用 OKF frontmatter）。
   */
  read(uri: string, level: ContextLevel = 2): ReadResult {
    const p = parseUri(uri);
    if (p.isSidecar) {
      const dir = asDirUri(parentUri(normalizeUri(uri)) ?? "vlam://");
      const node = this.repo.get(dir) ?? this.repo.get(asFileUri(parentUri(normalizeUri(uri)) ?? ""));
      if (!node) throw new UriError(`不存在：${uri}`);
      if (baseName(uri) === ABSTRACT_FILE) {
        return { uri: node.uri, level: 0, text: node.abstract || node.body.slice(0, 256), node };
      }
      if (baseName(uri) === OVERVIEW_FILE) {
        return { uri: node.uri, level: 1, text: node.overview || node.body.slice(0, 4000), node };
      }
      return { uri: node.uri, level: 2, text: JSON.stringify(node.meta, null, 2), node };
    }

    const node = this.repo.get(p.uri);
    if (!node) throw new UriError(`不存在：${p.uri}`);

    if (node.isDir) {
      // 目录读取返回 L1 概览（目录没有正文）
      return { uri: node.uri, level: 1, text: node.overview || renderDirFallback(node, this.repo), node };
    }

    // L0 为空（会话归档等不参与分层的节点）时退回概览/正文片段，避免读到空串
    if (level === 0) {
      return { uri: node.uri, level: 0, text: node.abstract || fallbackAbstract(node) || node.overview || node.body.slice(0, 300), node };
    }
    if (level === 1) return { uri: node.uri, level: 1, text: node.overview || fallbackOverview(node), node };
    return { uri: node.uri, level: 2, text: node.body, node };
  }

  private requireFile(uri: string): FsNode {
    const node = this.repo.get(normalizeUri(uri));
    if (!node) throw new UriError(`不存在：${uri}`);
    if (node.isDir) throw new UriError(`目标是目录，不能作为文件操作：${uri}`);
    return node;
  }

  /** 是否存在。 */
  stat(uri: string): FsNode | undefined {
    const p = parseUri(uri);
    if (p.isSidecar) {
      const parent = parentUri(normalizeUri(uri));
      return parent ? this.repo.get(asDirUri(parent)) : undefined;
    }
    return this.repo.get(p.uri);
  }

  /**
   * 列目录。
   *
   * 默认隐藏侧车（与 OpenViking 一致：普通 `ls` 看不到 `.abstract.md`），
   * 但默认附带每项的 L0 摘要——Agent 靠摘要判断要不要 read，
   * 这是"先读摘要再读原文"的落地方式。
   */
  ls(uri: string, opts: ListOptions & { includeSidecars?: boolean } = {}): LsEntry[] {
    const p = parseUri(uri);
    if (!p.isDir && !this.repo.get(p.uri)?.isDir) {
      const node = this.repo.get(p.uri);
      if (!node) throw new UriError(`不存在：${uri}`);
      return [toEntry(node)];
    }
    const nodes = this.repo.list(asDirUri(p.uri), opts);
    const out: LsEntry[] = [];
    for (const n of nodes) {
      if (!opts.includeSidecars && FsRepo.SIDECARS.has(n.name)) continue;
      const e = toEntry(n);
      if (n.isDir) e.count = this.repo.listChildren(n.uri).length;
      out.push(e);
    }
    return out;
  }

  /** 目录树（扁平数组，附相对路径）。 */
  tree(uri: string, opts: { levelLimit?: number; directoriesOnly?: boolean; limit?: number } = {}): Array<LsEntry & { relPath: string }> {
    const root = asDirUri(uri);
    const levelLimit = opts.levelLimit ?? 3;
    const rootDepth = root.replace(/\/+$/, "").split("/").length;
    let nodes = this.repo.list(root, { recursive: true, directoriesOnly: opts.directoriesOnly });
    nodes = nodes.filter((n) => {
      const depth = n.uri.replace(/\/+$/, "").split("/").length - rootDepth;
      return depth <= levelLimit;
    });
    return nodes.slice(0, opts.limit ?? 1000).map((n) => ({ ...toEntry(n), relPath: relPath(n.uri, root) }));
  }

  /** glob（路径模式匹配）。 */
  glob(baseUri: string, pattern: string, limit = 100): LsEntry[] {
    return this.repo.glob(baseUri, pattern, limit).map(toEntry);
  }

  /**
   * grep（按行内容匹配）。
   *
   * 默认直扫子树正文：规模小时比走 FTS 更准（FTS 是 token 级，行匹配需要保留原始文本）。
   * 规模超阈值时先由检索层用 FTS 收窄候选，这里只负责最终的行匹配。
   */
  grep(
    baseUri: string,
    pattern: string,
    opts: { caseInsensitive?: boolean; limit?: number; uris?: readonly string[] } = {},
  ): Array<{ uri: string; line: number; text: string }> {
    const re = new RegExp(pattern, opts.caseInsensitive === false ? "" : "i");
    const limit = opts.limit ?? 200;
    const nodes = opts.uris
      ? [...this.repo.getMany(opts.uris).values()]
      : this.repo.list(baseUri, { recursive: true }).filter((n) => !n.isDir);
    const out: Array<{ uri: string; line: number; text: string }> = [];
    for (const n of nodes) {
      if (n.isDir) continue;
      const lines = n.body.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) {
          out.push({ uri: n.uri, line: i + 1, text: lines[i]! });
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }

  // ── 侧车写保护 ──

  /**
   * 手动更新 L0（人工保留）。
   *
   * 与 OpenViking 的 `maintenance: manual` 等价：写入 meta 标记后，
   * 自动刷新会跳过该节点的 L0，但仍会更新 L1 导航。
   */
  setAbstract(uri: string, abstract: string): void {
    const node = this.requireFile(uri);
    const meta = { ...node.meta, abstractManual: true };
    this.repo.write({ uri: node.uri, abstract, meta }, Date.now());
    const updated = this.repo.get(node.uri)!;
    this.indexer.reindexFts(updated);
    this.queue.enqueue(node.uri, node.projectId, "reindex");
  }

  /** 该节点的 L0 是否被人工锁定。 */
  isAbstractManual(uri: string): boolean {
    const node = this.repo.get(normalizeUri(uri));
    return node?.meta["abstractManual"] === true;
  }

  /** 清空语义队列（重置索引时使用）。 */
  pendingSummaries(): number {
    return this.queue.stats().pending + this.queue.stats().failed;
  }

  /**
   * 重建子树索引：重新入队生成 L0/L1 + 重建 FTS。
   *
   * 使用场景：换 embedding 模型（向量维度/语义空间变了）、
   * 队列积压清空后补算、手工改了正文但绕过 write 接口。
   */
  reindex(uri: string): number {
    const root = parseUri(uri).isDir ? asDirUri(uri) : asDirUri(parentUri(normalizeUri(uri)) ?? "vlam://");
    const nodes = [this.repo.get(root), ...this.repo.listSubtree(root)].filter((n): n is FsNode => !!n);
    for (const n of nodes) {
      this.indexer.reindexFts(n);
      this.queue.enqueue(n.uri, n.projectId, "reindex");
    }
    return nodes.length;
  }

  /** 底层仓储（供检索/装配层直接查询，避免为此开一堆转发方法）。 */
  get nodes(): FsRepo {
    return this.repo;
  }

  get index(): FsIndexer {
    return this.indexer;
  }

  get semanticQueue(): SemanticQueue {
    return this.queue;
  }
}

// ── 辅助 ──

function toEntry(n: FsNode): LsEntry {
  return {
    name: n.name,
    uri: n.uri,
    isDir: n.isDir,
    contextType: n.contextType,
    abstract: n.abstract || (n.isDir ? "" : fallbackAbstract(n)),
    size: n.size,
    updatedAt: n.updatedAt,
  };
}

/** L0 程序化降级：跳过 Markdown 标题后的首句（与 extract/summary 共用切句与质量闸门）。 */
export function fallbackAbstract(node: FsNode): string {
  return node.isDir ? "" : pickAbstract(node.body, 120);
}

/** L1 程序化降级：前 4000 字，尽量在段落边界截断（绝不腰斩句子）。 */
export function fallbackOverview(node: FsNode): string {
  const text = node.body.trim();
  const LIMIT = 4000;
  if (text.length <= LIMIT) return text;
  const cut = text.slice(0, LIMIT);
  const lastPara = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf("。"));
  return (lastPara > LIMIT * 0.6 ? cut.slice(0, lastPara + 1) : cut).trim();
}

/** 目录概览的最终兜底：导航式列表（子目录 L0 + 文件首行）。 */
function renderDirFallback(node: FsNode, repo: FsRepo): string {
  const children = repo.listChildren(node.uri);
  if (!children.length) return "";
  const lines = [`# ${node.name}`, "", `${children.length} 个子项：`];
  for (const c of children.slice(0, 32)) {
    const label = c.abstract || (c.isDir ? "（目录）" : fallbackAbstract(c));
    lines.push(`- ${c.isDir ? "📁" : "📄"} ${c.name}${label ? ` — ${label}` : ""}`);
  }
  return lines.join("\n");
}

/** 便捷：项目根 URI。 */
export function projectRoot(projectId: string): string {
  return `vlam://projects/${projectId}/`;
}

/** 便捷：全局根 URI。 */
export const GLOBAL_ROOT = "vlam://global/";

/** 便捷：项目内标准目录。 */
export function projectDir(projectId: string, kind: "memories" | "resources" | "skills" | "sessions"): string {
  return joinUri(projectRoot(projectId), kind);
}

/** 便捷：记忆目录下按类型。 */
export function memoryDir(projectId: string, type?: string): string {
  const base = projectDir(projectId, "memories");
  return type ? joinUri(base, type) : base;
}

/** 判断 URI 是否落在项目内（跨项目守卫）。 */
export function belongsToProject(uri: string, projectId: string): boolean {
  return isUnder(uri, projectRoot(projectId));
}

export { sidecarUri };

