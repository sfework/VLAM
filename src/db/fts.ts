/**
 * FTS5 全文索引（关键词召回通道）。
 *
 * 与 NLAM 的差异：索引对象从"记忆正文"扩展为"任意 fs 节点"，字段也变多了——
 * OpenViking 的关键词检索同时匹配 L0 摘要、L1 概览与正文（`grep` 只扫正文）。
 * 这里用单表多列 FTS，`bm25()` 可按列加权。
 *
 * CJK 仍需预切分为二元组：node:sqlite 的 unicode61 不切中文，
 * 整段会成为一个 token，命中率会暴跌。
 */
import type { DatabaseSync } from "node:sqlite";

export function ensureFtsTable(raw: DatabaseSync): void {
  raw.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS fs_nodes_fts USING fts5(
       body,
       abstract,
       overview,
       uri UNINDEXED,
       project_id UNINDEXED,
       tokenize = 'unicode61 remove_diacritics 2'
     )`,
  );
}
