/**
 * 语料装载器：把合成语料写入真实 VLAM 库，并跑完语义管线（L0/L1 + 向量）。
 *
 * 关键点：**走真实管线，不做捷径**。
 * 如果为了快而直接塞 abstract 或跳过向量化，测出来的就不是 VLAM 的真实质量。
 * 因此这里复用 FsService + SemanticWorker，与线上写入路径完全一致。
 *
 * 可重复执行：同一 key 的记忆落到同一 URI（内容哈希命名），重复装载是更新而非新增。
 */

import { DatabaseSync } from "node:sqlite";
import { FsRepo } from "../../src/fs/repo.js";
import { FsIndexer } from "../../src/db/indexer.js";
import { SemanticQueue } from "../../src/db/semantic-queue.js";
import { FsService, memoryDir, projectRoot } from "../../src/fs/service.js";
import { SemanticWorker } from "../../src/extract/semantic-worker.js";
import { ModelRepo } from "../../src/models/repo.js";
import { SettingsService } from "../../src/settings/service.js";
import { ProjectRepo } from "../../src/projects/repo.js";
import { summarizerFrom } from "../../src/llm/adapters.js";
import { contentSlug } from "../../src/memory/extractor.js";
import type { SyntheticCorpus } from "./corpus.js";

export interface LoadResult {
  projectId: string;
  projectPath: string;
  /** key → 写入后的 URI（断言用）。 */
  uriByKey: Map<string, string>;
  /** 实际写入条数。 */
  written: number;
  /** 语义队列处理条数。 */
  processed: number;
  /** 装载耗时（毫秒）。 */
  elapsedMs: number;
}

export interface LoadOptions {
  /** 是否跑语义队列生成 L0/L1 与向量（默认 true）。 */
  runSemantic?: boolean;
  /**
   * 强制重新生成摘要（默认 false）。
   *
   * 换模型后必须设 true：摘要质量是被测对象之一，
   * 沿用旧模型的摘要测出来的是旧模型的质量（实测换 qwen 后摘要风格差异明显）。
   * 实现方式是把所有节点重新入队，忽略"正文未变则跳过"的优化。
   */
  forceRegenerate?: boolean;
  /** 每批处理条数（控制并发，避免打爆模型并发限制）。 */
  batchSize?: number;
  /** 进度回调。 */
  onProgress?: (done: number, total: number) => void;
}

/**
 * 装载语料。
 *
 * 注意 `runSemantic=true` 会产生真实模型调用：
 * 每条记忆 1 次摘要（abstract+overview 是两次调用，见 SemanticWorker）
 * + 1 次 embedding。28 条记忆约 84 次调用。这是不可避免的——
 * 摘要质量正是被测对象，用假摘要等于不测。
 */
export async function loadCorpus(
  db: DatabaseSync,
  corpus: SyntheticCorpus,
  opts: LoadOptions = {},
): Promise<LoadResult> {
  const t0 = Date.now();
  const { runSemantic = true, forceRegenerate = false, batchSize = 6, onProgress } = opts;

  const models = new ModelRepo(db);
  const settings = new SettingsService(db, models);
  settings.init();

  const repo = new FsRepo(db);
  const indexer = new FsIndexer(db, repo, hasFts(db), hasVec(db));
  const queue = new SemanticQueue(db);
  const fs = new FsService(repo, indexer, queue, settings);
  const projects = new ProjectRepo(db);

  // 1. 登记项目 + 建目录骨架
  const { project } = projects.ensure(corpus.projectPath);
  const root = projectRoot(project.id);
  fs.mkdir(root);
  for (const kind of ["memories", "resources", "skills", "sessions"] as const) {
    fs.mkdir(`${root}${kind}/`);
  }

  // 2. 写入记忆到 memories/{type}/ 下
  const uriByKey = new Map<string, string>();
  for (const m of corpus.memories) {
    const dir = memoryDir(project.id, m.type);
    // 用 key 而非内容哈希命名：同一 key 重复装载会覆盖，便于反复测试
    const uri = `${dir.replace(/\/+$/, "")}/${m.key}.md`;
    fs.write(uri, m.content, {
      meta: {
        priority: 80,
        memoryType: m.type,
        source: "synthetic-corpus",
        syntheticKey: m.key,
        distractorGroup: m.distractorGroup ?? null,
      },
      tags: [m.type],
    });
    uriByKey.set(m.key, uri);
  }

  // 3. 跑语义队列（真实 LLM 摘要 + embedding）
  let processed = 0;
  if (runSemantic) {
    // 强制重生成：把所有节点重新入队（含目录，因为目录 L0 是子项摘要的聚合，
    // 子项摘要变了目录摘要也必须跟着变，否则分层会自相矛盾）
    if (forceRegenerate) {
      const root = projectRoot(project.id);
      const all = [repo.get(root), ...repo.listSubtree(root)].filter((n): n is NonNullable<typeof n> => !!n);
      for (const n of all) queue.enqueue(n.uri, n.projectId, "reindex");
    }

    const worker = new SemanticWorker({
      repo,
      indexer,
      queue,
      settings,
      summarize: summarizerFrom(settings),
    });
    const stats = queue.stats();
    const total = stats.pending + stats.failed;
    let guard = 0;
    while (guard++ < 1000) {
      const n = await worker.runBatch();
      processed += n;
      onProgress?.(processed, total);
      if (n === 0) break;
      // 批次间留一点间隔，避免触发上游限流
      if (n >= batchSize) await sleep(200);
    }
  }

  return {
    projectId: project.id,
    projectPath: corpus.projectPath,
    uriByKey,
    written: corpus.memories.length,
    processed,
    elapsedMs: Date.now() - t0,
  };
}

/** 库是否支持 FTS5（用探针表检测，避免依赖 DbHandle 传参）。 */
function hasFts(db: DatabaseSync): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS __fts_probe2 USING fts5(a)");
    db.exec("DROP TABLE IF EXISTS __fts_probe2");
    return true;
  } catch {
    return false;
  }
}

/** 库是否已加载 sqlite-vec 扩展。 */
function hasVec(db: DatabaseSync): boolean {
  try {
    db.prepare("SELECT COUNT(*) FROM fs_nodes_vec").get();
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
