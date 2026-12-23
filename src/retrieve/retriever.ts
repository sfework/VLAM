import type { SettingsService } from "../settings/service.js";
import type { FsIndexer } from "../db/indexer.js";
import type { FsRepo, FsNode } from "../fs/repo.js";
import { asDirUri, isUnder, parseUri, type ContextType } from "../fs/uri.js";
import { colNum, colStr, getRows } from "../db/rows.js";
import { tokenizeForFts, buildFtsQuery, tokensToMatch } from "../utils/tokenize.js";
import { rrfMerge } from "../utils/rrf.js";
import { embedText, type EmbeddingConfig } from "../utils/embedding.js";
import { createLogger } from "../infra/logger.js";

const log = createLogger("retrieve");

export type EmbedFn = (cfg: EmbeddingConfig, text: string) => Promise<Float32Array>;
export type HitSource = "keyword" | "vector" | "both";

/** 一条检索命中。 */
export interface Hit {
  node: FsNode;
  /** 融合分（越大越相关）。 */
  score: number;
  /** 命中通道。 */
  source: HitSource;
  /** 向量余弦相似度（0 表示没有向量或未算出）。 */
  sim: number;
}

export interface SearchOptions {
  /** 限定检索范围（URI 前缀，可多条）。 */
  targetUris?: readonly string[];
  contextTypes?: readonly ContextType[];
  limit?: number;
  /** 余弦粗筛下限；缺省读设置。 */
  scoreThreshold?: number;
  /** 只返回这些层级（0=L0 摘要可命中，2=正文可命中）。缺省不限制。 */
  levels?: readonly number[];
  /** 章节 URI 排除（去重账本冷却的条目）。 */
  excludeUris?: ReadonlySet<string>;
  /** 章节 URI 子树排除（`exclude_uris` 参数，目录自动排除整棵子树）。 */
  excludeRoots?: readonly string[];
  /**
   * 是否包含目录节点（默认 false）。
   *
   * 默认排除目录的原因：目录的 L0/L1 是子项摘要的聚合，语义与子项高度重复。
   * 让目录参与排名会造成两个问题——(1) 中间层目录挤掉真正的文件节点
   * （实测 `resources/`、`docs/` 两个目录把实际文档挤到第 3 名）；
   * (2) 同一知识被目录与文件重复注入。
   * 导航需求由 `ls` / `tree` 满足，检索只该返回知识载体本身。
   */
  includeDirs?: boolean;
}

/**
 * 混合检索器：FTS5 关键词 + sqlite-vec 向量，RRF 融合。
 *
 * 与 OpenViking 的对齐点：
 *  - 检索打的是 **L0 摘要**（向量）与 body/abstract/overview 三列（FTS）；
 *  - 支持 `target_uri` 前缀限定（OpenViking 的"搜目录而不是搜全库"）；
 *  - `score_threshold` 只做粗筛，不做相关性判定（判定交给裁决器）。
 *
 * 与 NLAM 的差异：不再用"RRF 分数 × 余弦"这种混合尺度。
 * 那个做法的问题是把两个不可比的量相乘，导致门槛既不能设绝对也不能设相对。
 * 这里改成：RRF 只负责排序，余弦只做粗筛，两者职责分离。
 */
export class Retriever {
  private readonly repo: FsRepo;
  private readonly indexer: FsIndexer;
  private readonly settings: SettingsService;
  private readonly embed: EmbedFn;
  /** 查询向量缓存：同一轮多查询常共享查询词，省一次网络往返。 */
  private readonly queryVecCache = new Map<string, Float32Array>();

  constructor(repo: FsRepo, indexer: FsIndexer, settings: SettingsService, embed: EmbedFn = embedText) {
    this.repo = repo;
    this.indexer = indexer;
    this.settings = settings;
    this.embed = embed;
  }

  /**
   * 单查询混合检索。
   *
   * 两通道各自的取舍：
   *  - 向量通道召回的候选必须回表校验（vec0 索引里可能有已软删节点）；
   *  - 关键词通道的 CJK 二元组会被泛词主导，因此用 RRF 加权而非等权，
   *    并给"仅单通道命中"的条目降权（两通道一致命中的可信度显著更高）。
   */
  async search(query: string, opts: SearchOptions = {}): Promise<Hit[]> {
    const q = query.trim();
    if (!q) return [];
    const limit = opts.limit ?? 20;
    const fetch = Math.max(limit * 3, 20);

    const keywordHits = this.indexer.keywordEnabled ? this.searchKeyword(q, opts, fetch) : [];
    const vectorHits = await this.searchVector(q, opts, fetch);

    const kwWeight = this.settings.getFloat("retrieval_keyword_weight");
    const vecWeight = this.settings.getFloat("retrieval_vector_weight");
    const merged = rrfMerge(
      [keywordHits.map((h) => h.node), vectorHits.map((h) => h.node)],
      (n) => n.uri,
      undefined,
      [kwWeight, vecWeight],
    );

    const kwSet = new Set(keywordHits.map((h) => h.node.uri));
    const vecSet = new Set(vectorHits.map((h) => h.node.uri));
    const simOf = new Map(vectorHits.map((h) => [h.node.uri, h.sim]));
    const bothChannels = keywordHits.length > 0 && vectorHits.length > 0;
    const penalty = bothChannels ? this.settings.getFloat("retrieval_single_channel_penalty") : 1;

    const out: Hit[] = merged.map((m) => {
      const uri = m.item.uri;
      const kw = kwSet.has(uri);
      const vec = vecSet.has(uri);
      const both = kw && vec;
      let score = m.rrfScore;
      if (!both && penalty < 1) score *= penalty;
      return {
        node: m.item,
        score,
        source: both ? "both" : vec ? "vector" : "keyword",
        sim: simOf.get(uri) ?? 0,
      };
    });

    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** 关键词通道（FTS5 + BM25，b 可调）。 */
  private searchKeyword(query: string, opts: SearchOptions, fetch: number): Hit[] {
    const match = buildFtsQuery(query);
    if (!match) return [];
    const b = clampB(this.settings.getFloat("retrieval_bm25_b"));
    const { where, args } = this.scopeClause(opts);
    const rows = getRows(
      this.repo.db,
      `SELECT f.uri AS uri, bm25(fs_nodes_fts, 1.2, ${b}) AS rank
       FROM fs_nodes_fts f
       WHERE fs_nodes_fts MATCH ?${where}
       ORDER BY rank LIMIT ?`,
      match,
      ...args,
      fetch,
    );
    const uris = rows.map((r) => colStr(r, "uri"));
    const map = this.repo.getMany(uris);
    const out: Hit[] = [];
    for (const r of rows) {
      const uri = colStr(r, "uri");
      const node = map.get(uri);
      if (!node) continue; // 已删除或范围外
      if (!this.passesFilters(node, opts)) continue;
      // bm25() 越小越相关 → 取负成正向分（仅用于排序，不参与阈值）
      out.push({ node, score: -colNum(r, "rank"), source: "keyword", sim: 0 });
    }
    return out;
  }

  /** 向量通道（L0 摘要向量，余弦粗筛）。 */
  private async searchVector(query: string, opts: SearchOptions, fetch: number): Promise<Hit[]> {
    if (!this.indexer.vectorEnabled) return [];
    const cfg = this.embeddingConfig();
    if (!cfg) return [];

    const vec = await this.queryVector(cfg, query);
    if (!vec) return [];

    const simMin =
      opts.scoreThreshold !== undefined
        ? opts.scoreThreshold
        : this.settings.getFloat("retrieval_score_threshold");

    // vec0 按 project_id 分区；有 target 时按分区取，否则全库扫（单用户本地规模可接受）
    const partitions = this.partitionsFor(opts);
    const found: { uri: string; sim: number }[] = [];
    for (const pid of partitions) {
      try {
        const rows = getRows(
          this.repo.db,
          `SELECT uri, distance FROM fs_nodes_vec
           WHERE embedding MATCH ? AND k = ? AND project_id = ?`,
          new Float32Array(vec),
          fetch,
          pid,
        );
        for (const r of rows) {
          const sim = 1 - colNum(r, "distance");
          if (sim < simMin) continue;
          found.push({ uri: colStr(r, "uri"), sim });
        }
      } catch (err) {
        log.warn({ pid, err: String(err) }, "向量检索失败，跳过该分区");
      }
    }

    found.sort((a, b) => b.sim - a.sim);
    const map = this.repo.getMany(found.map((f) => f.uri));
    const out: Hit[] = [];
    for (const f of found) {
      const node = map.get(f.uri);
      if (!node) continue;
      if (!this.passesFilters(node, opts)) continue;
      out.push({ node, score: f.sim, source: "vector", sim: f.sim });
    }
    return out.slice(0, fetch);
  }

  /** 校验节点是否落在检索范围内（target 前缀 / 类型 / 层级 / 排除）。 */
  private passesFilters(node: FsNode, opts: SearchOptions): boolean {
    if (node.deletedAt !== null) return false;
    // 目录默认不参与排名：其 L0/L1 是子项聚合，与子项语义重复且会挤掉真实载体
    if (node.isDir && !opts.includeDirs) return false;

    if (opts.targetUris?.length) {
      const inRange = opts.targetUris.some((t) => isUnder(node.uri, t));
      if (!inRange) return false;
    }
    if (opts.contextTypes?.length && !opts.contextTypes.includes(node.contextType)) return false;
    if (opts.excludeUris?.has(node.uri)) return false;
    if (opts.excludeRoots?.length && opts.excludeRoots.some((r) => isUnder(node.uri, r))) return false;

    if (opts.levels?.length) {
      // 层级语义：节点可提供的最高档位
      //   目录 → 1（有 L1 概览）
      //   文件 → 2（有正文）
      // 只搜 L0（levels=[0]）时，任何有 abstract 的节点都算命中。
      const nodeLevel = node.isDir ? 1 : 2;
      if (!opts.levels.includes(nodeLevel) && !(opts.levels.includes(0) && node.abstract)) return false;
    }
    return true;
  }

  /** 向量分区：按 target 或 contextType 推导涉及的 project_id。 */
  private partitionsFor(opts: SearchOptions): string[] {
    const pids = new Set<string>();
    for (const t of opts.targetUris ?? []) {
      const p = parseUri(t);
      pids.add(p.projectId ?? "");
    }
    if (!pids.size) {
      // 未限定范围：用现有节点覆盖的分区（单用户规模下直接全查）
      for (const n of this.repo.list("vlam://projects/", { recursive: true, directoriesOnly: true, limit: 500 })) {
        if (n.projectId) pids.add(n.projectId);
      }
      if (!pids.size) pids.add("");
    }
    return [...pids];
  }

  /** 查询向量（带缓存）。 */
  private async queryVector(cfg: EmbeddingConfig, query: string): Promise<Float32Array | null> {
    const key = `${cfg.model}\u0000${query}`;
    const cached = this.queryVecCache.get(key);
    if (cached) return cached;
    try {
      const v = await this.embed(cfg, query);
      if (this.queryVecCache.size > 256) this.queryVecCache.clear();
      this.queryVecCache.set(key, v);
      return v;
    } catch (err) {
      log.warn({ err: String(err) }, "查询向量化失败，降级纯关键词");
      return null;
    }
  }

  /** 清空查询向量缓存（每轮召回开始时调用，避免跨轮记忆膨胀）。 */
  resetCache(): void {
    this.queryVecCache.clear();
  }

  /**
   * 多查询扇出：每条查询各检索一次，按 URI 合并取最高分。
   *
   * **合并后必须按 `limit` 截断**（这是个曾经漏掉的约束）：
   * 每条查询各自取 `limit` 条，5 条查询的并集可达 5×limit。
   * 实测未截断时，规划器出 5 条查询会让候选池从 40 涨到 145，
   * 装配与裁决的输入随之暴涨，裁决频繁超时、命中率从 77.8% 掉到 11.1%。
   *
   * 截断口径：按融合分降序取前 `limit` 条。这样"候选池"的语义是
   * **整体前 N 名**，而不是"每条查询各前 N 名"——后者没有上界，
   * 且让弱查询的低分结果挤占了强查询的高分结果的位置。
   */
  async searchMany(queries: readonly string[], opts: SearchOptions = {}): Promise<Hit[]> {
    const list = queries.map((q) => q.trim()).filter(Boolean);
    if (!list.length) return [];
    const limit = opts.limit ?? 20;
    const perQuery = await Promise.all(list.map((q) => this.search(q, { ...opts, limit })));
    const best = new Map<string, Hit>();
    for (const hits of perQuery) {
      for (const h of hits) {
        const prev = best.get(h.node.uri);
        if (!prev || h.score > prev.score) best.set(h.node.uri, h);
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** 语料统计（供诊断与评估脚本）。 */
  corpusStats(projectId: string | null): { docs: number; fts: number; vec: number } {
    const h = this.indexer.health();
    const docs = this.repo.count(projectId);
    return { docs, fts: h.fts, vec: h.vec };
  }

  /** 范围子句（供 FTS 查询拼 WHERE）。 */
  private scopeClause(opts: SearchOptions): { where: string; args: unknown[] } {
    const parts: string[] = [];
    const args: unknown[] = [];
    if (opts.targetUris?.length) {
      // 前缀匹配多条 target：用 OR
      const clauses = opts.targetUris.map(() => "f.uri LIKE ?");
      parts.push(`(${clauses.join(" OR ")})`);
      for (const t of opts.targetUris) args.push(`${asDirUri(t).replace(/\/+$/, "")}%`);
    }
    return { where: parts.length ? ` AND ${parts.join(" AND ")}` : "", args };
  }

  private embeddingConfig(): EmbeddingConfig | null {
    if (!this.indexer.vectorEnabled) return null;
    return this.settings.getResolvedLlmConfig("embedding_model");
  }
}

function clampB(b: number): number {
  if (!Number.isFinite(b)) return 0.75;
  return Math.min(1, Math.max(0, b));
}
