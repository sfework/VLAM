/**
 * 清理退化 L0 摘要（一次性维护脚本）。
 *
 * 背景：LLM 摘要失败时走程序化降级，而旧版切句把标识符里的 ASCII 点
 * （`WPF.Shell`、`TemplateWPF.Web`、`SSH.NET`、ISO 时间戳）当成句子结束，
 * 产出 `WPF.`、`T06:32:27.`、`{` 这类无意义 L0。L0 是唯一进向量索引的层，
 * 且降级会被队列记为成功不再重算——坏值会永久粘住并让该条记忆检索失效。
 *
 * 做法（不依赖 LLM，可离线跑）：
 *  - memories/ resources/ skills/ 下的节点：用新规则重算 L0，重建 FTS 与向量；
 *  - sessions/ 下的归档节点（.done / memory_diff.json / messages.md）：
 *    它们不参与召回（见 memory/recall.ts 的 contentTargetUris），清空 L0/L1 与索引。
 *
 * 用法：
 *   node --import tsx --liftoff-only scripts/clean-degenerate-abstract.ts --dry-run
 *   node --import tsx --liftoff-only scripts/clean-degenerate-abstract.ts --apply
 */

import { openDb } from "../src/db/client.js";
import { FsRepo } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SettingsService } from "../src/settings/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { isDegenerateAbstract, programmaticSummary } from "../src/extract/summary.js";
import { isSessionNode } from "../src/extract/semantic-worker.js";
import { embedText, type EmbeddingConfig } from "../src/utils/embedding.js";
import { getRows } from "../src/db/rows.js";

const apply = process.argv.includes("--apply");
const dryRun = !apply;

interface Row {
  uri: string;
  projectId: string | null;
}

const handle = openDb();
const repo = new FsRepo(handle.raw);
const indexer = new FsIndexer(handle.raw, repo, handle.fts5Available, handle.vecAvailable);
const settings = new SettingsService(handle.raw, new ModelRepo(handle.raw));
settings.init();

const abstractMax = settings.getInt("semantic_abstract_max_chars");
const overviewMax = settings.getInt("semantic_overview_max_chars");
const sampleLimit = settings.getInt("semantic_overview_sample_limit");

function embeddingConfig(): EmbeddingConfig | null {
  if (!indexer.vectorEnabled) return null;
  return settings.getResolvedLlmConfig("embedding_model");
}

const rows = getRows(
  handle.raw,
  `SELECT uri, project_id FROM fs_nodes
   -- 文件先于目录，且深层目录先于浅层：目录 L0 由子项摘要聚合而来，
   -- 子项没重算完就重算父目录，得到的仍是"子项未提供摘要"这种过期文案。
   WHERE deleted_at IS NULL AND (abstract <> '' OR overview <> '')
   ORDER BY is_dir ASC, (length(uri) - length(replace(uri, '/', ''))) DESC, uri ASC`,
) as unknown as Row[];

let cleared = 0;
let regenerated = 0;
let skipped = 0;
let unchanged = 0;
let embedFailed = 0;
const report: string[] = [];

for (const r of rows) {
  const node = repo.get(r.uri);
  if (!node) continue;

  // 会话归档：本就不参与召回，只清掉明显的碎片（时间戳、单字符、标识符残片），
  // 长文本 L0 留着无害，不做破坏性处理
  if (isSessionNode(node.uri)) {
    const junk = !!node.abstract && (node.abstract.length <= 40 || isDegenerateAbstract(node.abstract));
    if (!node.abstract || !junk) {
      skipped++;
      continue;
    }
    report.push(`[清空] ${node.uri}  L0="${node.abstract}"`);
    if (!dryRun) {
      repo.setSummary(node.uri, "", "");
      const updated = repo.get(node.uri);
      if (updated) {
        indexer.reindexFts(updated);
        indexer.reindexVector(updated, null);
      }
    }
    cleared++;
    continue;
  }

  if (node.meta["abstractManual"] === true) {
    skipped++;
    continue;
  }

  /**
   * 目录 L0 过期：文案说"目录为空 / 子项未提供摘要 / 只有一个哈希命名文件"，
   * 但实际有子项、子项也已有摘要。
   *
   * 两个来源：目录刚建（还没写记忆）时算过一次 L0，之后写入子项不触发父目录
   * 重算；以及摘要失败/顺序问题让聚合结果停在旧状态。ls/tree 的导航依赖这一层，
   * 过期文案会误导模型逐个 read 子项。命中这些"没看过内容瞎猜"的措辞就重算
   * （LLM 写好的正常描述不会命中）。
   */
  const children = node.isDir ? repo.listChildren(node.uri) : [];
  const vagueDir =
    /未提供摘要|缺少可用描述|没有提供摘要|未在摘要中体现|子项未提供|无法判断|无法确定|暂不明确|无法归纳|需打开文件|需要查看具体内容|以哈希值?命名|按哈希命名|仅收录|仅有一份|只包含|推测为|从目录名推测|空目录|为空|没有子项|子项数为 0|无内容|暂无任何|尚未存放/;
  const staleDir = node.isDir && children.length > 0 && vagueDir.test(node.abstract);
  /**
   * 摘要只是正文开头的"标题"，内容都在它后面。
   *
   * 例：`VLAM 的血缘与参考源（三个本地路径）` 的正文紧接 `：\n1) E:\temp\OpenViking…`，
   * 三条路径全被丢掉；`…定义文件位于 %APPDATA%` 的正文紧接 `\Code\User\globalStorage`，
   * 切在 token 中间。判据：摘要是正文的逐字前缀、自身没停在句子或小句边界，
   * 且紧跟的字符还在同一小句里。LLM 写的摘要通常是改写而非逐字前缀，不会误伤。
   */
  const bodyText = node.body.trim();
  const nextChar = node.isDir || !node.abstract || !bodyText.startsWith(node.abstract)
    ? undefined
    : bodyText[node.abstract.length];
  const headingCut =
    nextChar !== undefined &&
    // 紧跟冒号＝标题后接展开内容（小句边界 `；`/`，` 结尾不算，那已是完整小句）
    (["：", ":"].includes(nextChar) ||
      // 否则要求摘要自身没停在句子/小句边界，且下一字符仍在同一小句内
      (!/[。！？!?.；;)）\]]$/.test(node.abstract) && /[、（({[\w\\/.%\-“「\n]/.test(nextChar)));
  if (!isDegenerateAbstract(node.abstract) && !staleDir && !headingCut) {
    skipped++;
    continue;
  }

  const input = { node, children, abstractMaxChars: abstractMax, overviewMaxChars: overviewMax, sampleLimit };
  const next = programmaticSummary(input);
  if (next.abstract === node.abstract) {
    // 程序化规则已尽力（正文本身没有可用句子边界，典型是单行超长枚举），
    // 重算拿不到更好的结果——不写，避免无意义改动与索引重建
    unchanged++;
    continue;
  }
  report.push(`[重算] ${node.uri}\n    旧 L0="${node.abstract}"\n    新 L0="${next.abstract}"`);

  if (dryRun) {
    regenerated++;
    continue;
  }
  repo.setSummary(node.uri, next.abstract, next.overview);
  const updated = repo.get(node.uri);
  if (!updated) continue;
  indexer.reindexFts(updated);

  if (next.abstract) {
    const cfg = embeddingConfig();
    if (cfg) {
      try {
        const vec = await embedText(cfg, next.abstract);
        indexer.reindexVector(updated, vec);
      } catch (err) {
        // 向量留在旧的坏 L0 上比删掉更糟（会以错误语义参与召回），清空靠关键词兜底
        indexer.reindexVector(updated, null);
        embedFailed++;
        console.warn(`  向量化失败（已清空向量）: ${node.uri} -> ${String(err).slice(0, 120)}`);
      }
    }
  } else {
    indexer.reindexVector(updated, null);
  }
  regenerated++;
}

console.log(report.join("\n"));
console.log(
  `\n${dryRun ? "（dry-run，未写入）" : "（已写入）"}清空会话归档 L0: ${cleared}｜重算: ${regenerated}｜无更好结果: ${unchanged}｜跳过: ${skipped}｜向量化失败: ${embedFailed}`,
);
handle.close();
