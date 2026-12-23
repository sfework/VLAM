import type { DatabaseSync } from "node:sqlite";
import type { FsNode, FsRepo } from "../fs/repo.js";
import { colNum, getRows } from "../db/rows.js";
import { tokenizeForFts } from "../utils/tokenize.js";
import { vecToBlob } from "../utils/embedding.js";

/**
 * 检索索引同步器：把 fs_nodes 的正文/L0/L1 同步到 FTS5 与 sqlite-vec。
 *
 * 分层与索引的对应关系（这是整个设计的核心）：
 *   - **向量索引 L0（abstract）**：短查询与一句摘要的语义距离远比与整段正文稳定；
 *     OpenViking 的 `find` 默认只命中 L0/L1 也是这个道理。
 *   - **FTS 索引 body + abstract + overview 三列**：精确 token（类名、配置项、端口号）
 *     只有关键词通道能稳定命中，且 L0/L1 里的术语同样应该被搜到。
 *
 * FTS 采用「独立表 + 预切分 token」而非 external-content：
 * 索引前由 tokenizeForFts 做 CJK 二元组切分，绕开 unicode61 不切中文的问题。
 */
export class FsIndexer {
  private readonly db: DatabaseSync;
  private readonly repo: FsRepo;
  private readonly ftsAvailable: boolean;
  private readonly vecAvailable: boolean;

  constructor(db: DatabaseSync, repo: FsRepo, ftsAvailable: boolean, vecAvailable: boolean) {
    this.db = db;
    this.repo = repo;
    this.ftsAvailable = ftsAvailable;
    this.vecAvailable = vecAvailable;
  }

  get vectorEnabled(): boolean {
    return this.vecAvailable;
  }

  get keywordEnabled(): boolean {
    return this.ftsAvailable;
  }

  /** 重建节点的 FTS 行（先删后插，FTS5 无 UPSERT）。 */
  reindexFts(node: FsNode): void {
    if (!this.ftsAvailable) return;
    this.db.prepare("DELETE FROM fs_nodes_fts WHERE uri = ?").run(node.uri);
    // 目录没有正文，但有 L0/L1 与目录名，也要能被关键词搜到
    const searchable = [node.body, node.abstract, node.overview, node.uri].filter(Boolean).join("\n");
    if (!searchable.trim()) return;
    this.db
      .prepare(
        "INSERT INTO fs_nodes_fts (body, abstract, overview, uri, project_id) VALUES (?,?,?,?,?)",
      )
      .run(
        tokenizeForFts(node.body),
        tokenizeForFts(node.abstract),
        tokenizeForFts(node.overview),
        node.uri,
        node.projectId ?? "",
      );
  }

  /**
   * 写入节点向量（L0 摘要的向量）。
   *
   * vec0 分区表不支持 `INSERT OR REPLACE`，只能先删后插。
   * 摘要为空时不建向量：没有 L0 的节点只能靠关键词命中，
   * 这比拿正文算向量更诚实（正文向量会破坏"L0 尺度"假设）。
   */
  reindexVector(node: FsNode, embedding: Float32Array | null): void {
    if (!this.vecAvailable) return;
    this.db.prepare("DELETE FROM fs_nodes_vec WHERE uri = ?").run(node.uri);
    if (!embedding || embedding.length !== 1024) return;
    this.db
      .prepare("INSERT INTO fs_nodes_vec (uri, embedding, project_id) VALUES (?,?,?)")
      .run(node.uri, vecToBlob(embedding), node.projectId ?? "");
  }

  /** 删除节点的全部索引（软删/移动时调用）。 */
  removeIndex(uri: string): void {
    if (this.ftsAvailable) this.db.prepare("DELETE FROM fs_nodes_fts WHERE uri = ?").run(uri);
    if (this.vecAvailable) this.db.prepare("DELETE FROM fs_nodes_vec WHERE uri = ?").run(uri);
  }

  /** 批量删除（子树删除用）。 */
  removeMany(uris: readonly string[]): void {
    if (!uris.length) return;
    const stmtFts = this.ftsAvailable ? this.db.prepare("DELETE FROM fs_nodes_fts WHERE uri = ?") : null;
    const stmtVec = this.vecAvailable ? this.db.prepare("DELETE FROM fs_nodes_vec WHERE uri = ?") : null;
    for (const u of uris) {
      stmtFts?.run(u);
      stmtVec?.run(u);
    }
  }

  /** 无向量的节点（补嵌入用）。 */
  missingVectors(limit: number): FsNode[] {
    if (!this.vecAvailable) return [];
    const rows = getRows(
      this.db,
      `SELECT n.* FROM fs_nodes n
       LEFT JOIN fs_nodes_vec v ON v.uri = n.uri
       WHERE n.deleted_at IS NULL AND v.uri IS NULL AND n.abstract <> ''
       ORDER BY n.updated_at DESC LIMIT ?`,
      limit,
    );
    const uris = rows.map((r) => String(r["uri"]));
    const map = this.repo.getMany(uris);
    return uris.map((u) => map.get(u)).filter((n): n is FsNode => !!n);
  }

  /** 索引健康度（诊断用）。 */
  health(): { nodes: number; fts: number; vec: number } {
    const count = (sql: string): number => {
      try {
        const r = getRows(this.db, sql)[0];
        return r ? colNum(r, "c") : 0;
      } catch {
        return 0;
      }
    };
    return {
      nodes: count("SELECT COUNT(*) AS c FROM fs_nodes WHERE deleted_at IS NULL"),
      fts: count("SELECT COUNT(*) AS c FROM fs_nodes_fts"),
      vec: this.vecAvailable ? count("SELECT COUNT(*) AS c FROM fs_nodes_vec") : 0,
    };
  }
}
