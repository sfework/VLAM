import type { DatabaseSync } from "node:sqlite";

/** 向量维度：embedding 模型固定输出 1024 维。 */
export const EMBEDDING_DIM = 1024;

/**
 * sqlite-vec vec0 虚拟表。
 *
 * 索引粒度对齐 OpenViking：**向量打在 L0 摘要上**，不打全文。
 * 理由：短查询与"一句摘要"的语义距离远比与"整段正文"稳定，
 * 这正是 L0/L1/L2 分层存在的意义。正文仍进 FTS，精确 token 靠 BM25。
 *
 * 目录节点的 L0 由其 abstract 列承担，因此目录也会有一条向量记录。
 * project_id 作 partition key，检索天然按项目隔离。
 */
export function ensureVecTable(raw: DatabaseSync): void {
  raw.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS fs_nodes_vec USING vec0(
       uri TEXT PRIMARY KEY,
       embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine,
       project_id TEXT partition key
     )`,
  );
}
