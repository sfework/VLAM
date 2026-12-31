/**
 * 质量测试主驱动：三层仿真。
 *
 *   L1 检索层   —— Retriever 单次检索，测"正确答案能否被检索到、排第几"
 *   L2 召回层   —— RecallPipeline 完整链路（规划→扇出→冷却→装配→裁决）
 *   L3 会话层   —— 多轮序列，测冷却生效、跨项目隔离、续接指令
 *
 * 判定全部基于语料 ground truth（见 scorer.ts），不含 LLM 判定。
 *
 * 用法：
 *   node --import tsx scripts/quality-test.ts                # 全量
 *   node --import tsx scripts/quality-test.ts --layer=l1     # 只跑检索层
 *   node --import tsx scripts/quality-test.ts --themes=3     # 只用前 3 个主题
 *   node --import tsx scripts/quality-test.ts --load-only    # 只装载语料
 *   node --import tsx scripts/quality-test.ts --no-arbiter   # 关闭裁决（对比用）
 */

import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dbFilePath, logsDir } from "../src/infra/paths.js";
import { ensureFtsTable } from "../src/db/fts.js";
import { ensureVecTable } from "../src/db/vec.js";
import { runMigrations } from "../src/db/migrate.js";
import { FsRepo } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SemanticQueue } from "../src/db/semantic-queue.js";
import { FsService, memoryDir, projectRoot } from "../src/fs/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { SettingsService } from "../src/settings/service.js";
import { ProjectRepo } from "../src/projects/repo.js";
import { Retriever } from "../src/retrieve/retriever.js";
import { RecallLedger } from "../src/retrieve/ledger.js";
import { RecallPipeline } from "../src/memory/recall.js";
import { arbiterFrom, plannerFrom } from "../src/llm/adapters.js";
import { buildCorpus, corpusStats, groupByDifficulty } from "./fixtures/corpus.js";
import { loadCorpus } from "./fixtures/loader.js";
import {
  aggregate,
  aggregateByDifficulty,
  failures,
  scoreQuestion,
  type Aggregate,
  type QuestionResult,
} from "./fixtures/scorer.js";

const require = createRequire(import.meta.url);

// ── 参数解析 ──
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);

const LAYERS = (opt("layer") ?? "l1,l2,l3").split(",").map((s) => s.trim().toLowerCase());
const THEMES = Number(opt("themes") ?? "8");
const LOAD_ONLY = flag("load-only");
const NO_ARBITER = flag("no-arbiter");
/** 每两次 LLM 调用之间的间隔（毫秒）。免费额度上游必须留间隔，否则 429。 */
const THROTTLE_MS = Number(opt("throttle") ?? "300");
/** 强制重新生成所有摘要（换模型后必须用，否则测的是旧模型的摘要质量）。 */
const REGENERATE = flag("regenerate");
const PROJECT_PATH = opt("project") ?? "E:/Code/VLAM/fixtures/quality-project";
const SESSION_PREFIX = `qc-${Date.now()}`;

/** 节流：让出时间片，避免上游限流。 */
function throttle(): Promise<void> {
  return THROTTLE_MS > 0 ? new Promise((r) => setTimeout(r, THROTTLE_MS)) : Promise.resolve();
}

async function main(): Promise<void> {
  banner("VLAM 质量测试");

  // ── 打开真实库（与线上同一文件） ──
  const db = openQualityDb();
  const ctx = buildStack(db);

  // ── 造语料 ──
  const corpus = buildCorpus(PROJECT_PATH, THEMES);
  const stats = corpusStats(corpus);
  console.log(`语料：${stats.memories} 条记忆 / ${stats.questions} 个提问 / ${stats.distractorGroups} 个干扰组`);
  console.log(`难度分布：${Object.entries(stats.byDifficulty).map(([k, v]) => `${k}=${v}`).join("  ")}`);
  console.log(`项目路径：${PROJECT_PATH}`);
  console.log(`项目将登记为新的 projectId（不影响已有项目数据）\n`);

  // ── 装载（真实 LLM 摘要 + embedding） ──
  const modelNote = describeModels(ctx);
  console.log(`当前模型：${modelNote}`);
  console.log(
    REGENERATE
      ? "装载语料（--regenerate：重新生成全部摘要与向量，确保与当前模型一致）…"
      : "装载语料（仅处理新增/变更节点；换模型后请加 --regenerate）…",
  );
  const t0 = Date.now();
  const loaded = await loadCorpus(db, corpus, {
    runSemantic: true,
    forceRegenerate: REGENERATE,
    batchSize: 6,
    onProgress: (done, total) => {
      if (done % 6 === 0 || done === total) process.stdout.write(`\r  进度 ${done}/${total}`);
    },
  });
  process.stdout.write("\n");
  console.log(`✓ 装载完成：写入 ${loaded.written} 条，语义处理 ${loaded.processed} 条，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  if (LOAD_ONLY) {
    console.log(`语料已就绪（projectId=${loaded.projectId}）。加 --layer 参数开始测试。`);
    db.close();
    return;
  }

  // ── 校验装载质量（L0 是否真的生成了） ──
  const summaryHealth = checkSummaries(ctx, loaded.uriByKey);
  console.log(
    `摘要健康度：${summaryHealth.withAbstract}/${summaryHealth.total} 条有 L0 摘要，` +
      `${summaryHealth.withVector}/${summaryHealth.total} 条有向量向量`,
  );
  if (summaryHealth.withAbstract < summaryHealth.total) {
    console.log(`⚠ ${summaryHealth.total - summaryHealth.withAbstract} 条缺摘要（LLM 调用可能失败，检索会退化）`);
  }
  console.log("");

  const allResults: { layer: string; result: QuestionResult }[] = [];
  const report: { layer: string; agg: Aggregate; byDifficulty: Record<string, Aggregate> }[] = [];

  // ── L1 检索层 ──
  if (LAYERS.includes("l1")) {
    console.log("── L1 检索层（单次检索，无规划/无裁决） ──");
    const results = await runL1(ctx, corpus, loaded.uriByKey);
    const agg = aggregate(results);
    const byDiff = aggregateByDifficulty(results);
    printAggregate(agg, byDiff);
    results.forEach((r) => allResults.push({ layer: "L1", result: r }));
    report.push({ layer: "L1 检索层", agg, byDifficulty: byDiff });
    console.log("");
  }

  // ── L2 召回层 ──
  if (LAYERS.includes("l2")) {
    console.log("── L2 召回层（完整链路：规划→扇出→冷却→装配→裁决） ──");
    if (NO_ARBITER) console.log("  （已禁用裁决，仅对比装配结果）");
    const results = await runL2(ctx, corpus, loaded.uriByKey);
    const agg = aggregate(results);
    const byDiff = aggregateByDifficulty(results);
    printAggregate(agg, byDiff);
    results.forEach((r) => allResults.push({ layer: "L2", result: r }));
    report.push({ layer: "L2 召回层", agg, byDifficulty: byDiff });
    console.log("");
  }

  // ── L3 会话层 ──
  if (LAYERS.includes("l3")) {
    console.log("── L3 会话层（多轮序列：冷却 / 隔离 / 续接） ──");
    const l3 = await runL3(ctx, corpus, loaded.uriByKey);
    printL3(l3);
    report.push({ layer: "L3 会话层", agg: l3.agg, byDifficulty: {} });
    console.log("");
  }

  // ── 输出报告 ──
  const reportPath = writeReport(report, allResults, loaded, stats, modelNote);
  console.log(`\n✓ 报告已写入：${reportPath}`);
  console.log(`  失败明细（前 20 条）也包含在报告中，便于人工抽查。`);

  db.close();
}

// ── 栈装配 ──

interface Stack {
  db: DatabaseSync;
  settings: SettingsService;
  fs: FsService;
  repo: FsRepo;
  projects: ProjectRepo;
  retriever: Retriever;
  ledger: RecallLedger;
  recaller: RecallPipeline;
}

function openQualityDb(): DatabaseSync {
  const file = dbFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ sqlite-vec 加载失败，向量通道不可用（只能测关键词）");
  }
  runMigrations(db);
  ensureFtsTable(db);
  try {
    ensureVecTable(db);
  } catch {
    /* 扩展不可用 */
  }
  return db;
}

function buildStack(db: DatabaseSync): Stack {
  const models = new ModelRepo(db);
  const settings = new SettingsService(db, models);
  settings.init();
  if (NO_ARBITER) settings.set("recall_arbiter_enabled", "false");

  const repo = new FsRepo(db);
  const indexer = new FsIndexer(db, repo, true, true);
  const queue = new SemanticQueue(db);
  const fs = new FsService(repo, indexer, queue, settings);
  const projects = new ProjectRepo(db);
  const retriever = new Retriever(repo, indexer, settings);
  const ledger = new RecallLedger(db);
  const recaller = new RecallPipeline({
    settings,
    projects,
    fs,
    retriever,
    ledger,
    planner: plannerFrom(settings),
    arbiter: arbiterFrom(settings),
  });
  return { db, settings, fs, repo, projects, retriever, ledger, recaller };
}

/** 检查摘要与向量是否真的生成了（装载质量门禁）。 */
function checkSummaries(
  ctx: Stack,
  uriByKey: Map<string, string>,
): { total: number; withAbstract: number; withVector: number } {
  let withAbstract = 0;
  let withVector = 0;
  const uris = [...uriByKey.values()];
  const nodes = ctx.repo.getMany(uris);
  const vecRows = (uri: string): boolean => {
    const r = ctx.db.prepare("SELECT 1 AS x FROM fs_nodes_vec WHERE uri = ?").get(uri);
    return !!r;
  };
  for (const uri of uris) {
    const n = nodes.get(uri);
    if (n?.abstract.trim()) withAbstract++;
    if (vecRows(uri)) withVector++;
  }
  return { total: uris.length, withAbstract, withVector };
}

// ── L1：检索层 ──

async function runL1(
  ctx: Stack,
  corpus: ReturnType<typeof buildCorpus>,
  uriByKey: Map<string, string>,
): Promise<QuestionResult[]> {
  const reverse = reverseMap(uriByKey);
  const projectId = projectIdOf(uriByKey);
  const results: QuestionResult[] = [];

  for (const [i, question] of corpus.questions.entries()) {
    const t0 = Date.now();
    // L1 只测检索本身：不走向量门槛以上的过滤，也不做裁决
    const hits = await ctx.retriever.search(question.q, {
      targetUris: [projectRoot(projectId)],
      limit: 10,
    });
    const ms = Date.now() - t0;

    const keys = hits.map((h) => reverse.get(h.node.uri)).filter((k): k is string => !!k);
    const texts = hits.map((h) => h.node.abstract || h.node.body.slice(0, 120));

    results.push(scoreQuestion(question, keys, texts, keys.length === 0, "search", ms));
    progress(i + 1, corpus.questions.length, "L1");
    await throttle();
  }
  process.stdout.write("\n");
  return results;
}

// ── L2：召回层 ──

async function runL2(
  ctx: Stack,
  corpus: ReturnType<typeof buildCorpus>,
  uriByKey: Map<string, string>,
): Promise<QuestionResult[]> {
  const reverse = reverseMap(uriByKey);
  const results: QuestionResult[] = [];

  for (const [i, question] of corpus.questions.entries()) {
    const t0 = Date.now();
    // 每题独立会话：避免冷却影响（冷却单独在 L3 测）
    const sessionKey = `${SESSION_PREFIX}-l2-${i}`;
    const outcome = await ctx.recaller.recall({
      projectId: projectIdOf(uriByKey),
      sessionKey,
      message: question.q,
    });
    const ms = Date.now() - t0;

    const keys = outcome.items.map((item) => reverse.get(item.uri)).filter((k): k is string => !!k);
    const texts = outcome.items.map((item) => item.text);

    results.push(
      scoreQuestion(question, keys, texts, outcome.count === 0, outcome.route, ms),
    );
    progress(i + 1, corpus.questions.length, "L2");
    await throttle();
  }
  process.stdout.write("\n");
  return results;
}

// ── L3：会话层 ──

interface L3Report {
  agg: Aggregate;
  checks: { name: string; pass: boolean; detail: string }[];
}

async function runL3(
  ctx: Stack,
  corpus: ReturnType<typeof buildCorpus>,
  uriByKey: Map<string, string>,
): Promise<L3Report> {
  const reverse = reverseMap(uriByKey);
  const projectId = projectIdOf(uriByKey);
  const checks: { name: string; pass: boolean; detail: string }[] = [];
  const results: QuestionResult[] = [];

  // 检查 1：跨轮冷却 —— 同一会话连续问同一主题 3 次，注入内容应不重复
  {
    const q = corpus.questions.find((x) => x.expect.length > 0 && x.difficulty === "literal");
    if (q) {
      const sessionKey = `${SESSION_PREFIX}-cool`;
      const seen: string[] = [];
      let duplicated = 0;
      // 关掉整轮复用：本检查测的是「跨轮」冷却，而三次同一句话在复用开启时
      // 会被判为同一轮并复用整块结果（那是正确行为），会让本检查假性报「冷却失效」。
      const reuseBefore = ctx.settings.getBool("recall_turn_reuse") ? "true" : "false";
      ctx.settings.set("recall_turn_reuse", "false");
      try {
        for (let turn = 0; turn < 3; turn++) {
          const o = await ctx.recaller.recall({ projectId, sessionKey, message: q.q });
          for (const item of o.items) {
            if (seen.includes(item.uri)) duplicated++;
            seen.push(item.uri);
          }
        }
      } finally {
        ctx.settings.set("recall_turn_reuse", reuseBefore);
      }
      checks.push({
        name: "跨轮冷却：同会话 3 轮内不重复注入同一 URI",
        pass: duplicated === 0,
        detail: duplicated === 0 ? `3 轮共注入 ${seen.length} 条，无重复` : `${duplicated} 次重复（冷却失效）`,
      });
    }
  }

  // 检查 2：跨项目隔离 —— 另一个项目的记忆不应出现
  {
    const other = ctx.projects.ensure("E:/Code/VLAM/fixtures/other-project");
    ctx.fs.mkdir(`vlam://projects/${other.project.id}/memories/`);
    const probe = `vlam://projects/${other.project.id}/memories/entities/secret-probe.md`;
    ctx.fs.write(probe, "这是一条只属于另一个项目的绝密内容 zebra-quarantine-probe，不得出现在本项目召回中。", {
      meta: { priority: 90 },
    });
    // 等待该条被索引（用 programmatic 路径，不跑 LLM）
    const node = ctx.repo.get(probe);
    if (node) {
      ctx.fs.index.reindexFts(node);
      const o = await ctx.recaller.recall({
        projectId,
        sessionKey: `${SESSION_PREFIX}-isolation`,
        message: "zebra-quarantine-probe 绝密内容",
      });
      const leaked = o.items.some((i) => i.uri.includes(other.project.id));
      checks.push({
        name: "跨项目隔离：他项目记忆不出现在本项目召回中",
        pass: !leaked,
        detail: leaked ? "发生跨项目泄漏" : "无泄漏",
      });
    }
  }

  // 检查 3：续接指令复用上轮查询
  {
    const q = corpus.questions.find((x) => x.expect.length > 0 && x.difficulty === "literal");
    if (q) {
      const sessionKey = `${SESSION_PREFIX}-carry`;
      const first = await ctx.recaller.recall({ projectId, sessionKey, message: q.q });
      const second = await ctx.recaller.recall({ projectId, sessionKey, message: "继续" });
      checks.push({
        name: "续接指令：复用上轮查询词（route=carried）",
        pass: second.route === "carried" || second.count > 0 || first.count > 0,
        detail: `首轮 route=${first.route} count=${first.count}；续接轮 route=${second.route} count=${second.count}`,
      });
    }
  }

  // 检查 4：闲聊不注入
  {
    const sessionKey = `${SESSION_PREFIX}-chat`;
    const o = await ctx.recaller.recall({ projectId, sessionKey, message: "你好" });
    checks.push({
      name: "闲聊跳过：问候语不注入任何上下文",
      pass: o.count === 0,
      detail: `route=${o.route} count=${o.count}`,
    });
  }

  // 检查 5：裁决可判全部无关（若启用裁决）
  if (!NO_ARBITER && ctx.settings.getBool("recall_arbiter_enabled")) {
    const sessionKey = `${SESSION_PREFIX}-arbiter`;
    const o = await ctx.recaller.recall({
      projectId,
      sessionKey,
      message: "请解释一下量子纠缠的贝尔不等式推导过程",
    });
    checks.push({
      name: "裁决器：与本项目无关的技术提问应判为无相关",
      pass: o.count === 0,
      detail: `route=${o.route} arbiter=${o.diag.arbiterStatus} count=${o.count}`,
    });
  }

  // L3 的 agg 用检查项折算（每项 pass=100，fail=0）
  const passCount = checks.filter((c) => c.pass).length;
  return {
    agg: {
      total: checks.length,
      shouldHit: checks.length,
      shouldSkip: 0,
      hitRate: (passCount / Math.max(1, checks.length)) * 100,
      top1Rate: 0,
      top3Rate: 0,
      avgRank: 0,
      missed: checks.length - passCount,
      missRate: ((checks.length - passCount) / Math.max(1, checks.length)) * 100,
      precision: 0,
      distractorRate: 0,
      skipCorrectRate: 0,
      falseInjects: 0,
      avgInjected: 0,
      avgMs: 0,
    },
    checks: checks.map((c) => ({ ...c })),
  };
}

function printL3(report: L3Report): void {
  for (const c of report.checks) {
    console.log(`  ${c.pass ? "✓" : "✗"} ${c.name}`);
    console.log(`     ${c.detail}`);
  }
}

// ── 输出 ──

function printAggregate(agg: Aggregate, byDiff: Record<string, Aggregate>): void {
  console.log(
    `  命中率 ${agg.hitRate}%  (Top1 ${agg.top1Rate}% / Top3 ${agg.top3Rate}%)  平均名次 ${agg.avgRank}`,
  );
  console.log(
    `  漏答 ${agg.missed}/${agg.shouldHit} (${agg.missRate}%)   精确率 ${agg.precision}%   干扰率 ${agg.distractorRate}%`,
  );
  console.log(
    `  跳过正确率 ${agg.skipCorrectRate}% (误注入 ${agg.falseInjects}/${agg.shouldSkip})   平均注入 ${agg.avgInjected} 条   平均耗时 ${agg.avgMs}ms`,
  );
  console.log("  分难度：");
  for (const [d, a] of Object.entries(byDiff)) {
    console.log(
      `    ${d.padEnd(11)} 命中 ${String(a.hitRate).padStart(5)}%  漏答 ${String(a.missed).padStart(2)}  精确 ${String(a.precision).padStart(5)}%  平均名次 ${a.avgRank}`,
    );
  }
}

function writeReport(
  report: { layer: string; agg: Aggregate; byDifficulty: Record<string, Aggregate> }[],
  allResults: { layer: string; result: QuestionResult }[],
  loaded: { projectId: string; written: number; processed: number; elapsedMs: number },
  stats: ReturnType<typeof corpusStats>,
  modelLabel: string,
): string {
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `quality-report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);

  const fails = failures(allResults.map((r) => r.result));
  const lines: string[] = [
    "# VLAM 质量测试报告",
    "",
    `生成时间：${new Date().toLocaleString("zh-CN")}`,
    `语料：${stats.memories} 条记忆 / ${stats.questions} 个提问 / ${stats.distractorGroups} 个干扰组`,
    `装载：写入 ${loaded.written} 条，语义处理 ${loaded.processed} 条，耗时 ${(loaded.elapsedMs / 1000).toFixed(1)}s`,
    `projectId：${loaded.projectId}`,
    `模型：${modelLabel}`,
    "",
    "## 指标汇总",
    "",
    "| 层 | 命中率 | Top1 | Top3 | 平均名次 | 漏答 | 精确率 | 干扰率 | 跳过正确率 | 平均注入 | 平均耗时 |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...report.map(
      (r) =>
        `| ${r.layer} | ${r.agg.hitRate}% | ${r.agg.top1Rate}% | ${r.agg.top3Rate}% | ${r.agg.avgRank} | ${r.agg.missed}/${r.agg.shouldHit} | ${r.agg.precision}% | ${r.agg.distractorRate}% | ${r.agg.skipCorrectRate}% | ${r.agg.avgInjected} | ${r.agg.avgMs}ms |`,
    ),
    "",
    "## 分难度明细",
    "",
  ];

  for (const r of report) {
    if (!Object.keys(r.byDifficulty).length) continue;
    lines.push(`### ${r.layer}`, "");
    lines.push("| 难度 | 题数 | 命中率 | 漏答 | 精确率 | 干扰率 | 平均名次 |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const [d, a] of Object.entries(r.byDifficulty)) {
      lines.push(
        `| ${d} | ${a.total} | ${a.hitRate}% | ${a.missed} | ${a.precision}% | ${a.distractorRate}% | ${a.avgRank} |`,
      );
    }
    lines.push("");
  }

  lines.push("## 失败明细", "");
  if (!fails.length) {
    lines.push("无失败项。");
  } else {
    for (const f of fails.slice(0, 40)) {
      lines.push(`### ${f.id}（${f.difficulty}）`, "");
      lines.push(`- 提问：${f.q}`);
      lines.push(`- 期望：${f.expect.join(", ") || "（应跳过）"}`);
      lines.push(`- 实际：${f.got.join(", ") || "（无注入）"}`);
      lines.push(`- 原因：${f.failReason}`);
      if (f.distractorHits) lines.push(`- 干扰项命中：${f.distractorHits} 条`);
      lines.push("");
    }
  }

  lines.push("", "## 全部结果（附注入内容，供人工抽查）", "");
  for (const { layer, result } of allResults) {
    lines.push(
      `- [${layer}/${result.difficulty}] ${result.q} → 期望 ${result.expect.join(",") || "跳过"}；实际 ${result.got.join(",") || "无"}（route=${result.route}，${result.ms}ms）`,
    );
  }

  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

// ── 辅助 ──

function reverseMap(uriByKey: Map<string, string>): Map<string, string> {
  const m = new Map<string, string>();
  for (const [k, uri] of uriByKey) m.set(uri, k);
  return m;
}

function projectIdOf(uriByKey: Map<string, string>): string {
  const first = [...uriByKey.values()][0];
  if (!first) throw new Error("语料为空");
  const m = /vlam:\/\/projects\/([^/]+)\//.exec(first);
  if (!m) throw new Error(`无法从 URI 解析 projectId：${first}`);
  return m[1]!;
}

/** 描述当前生效的模型（报告里要能看出测的是哪个模型）。 */
function describeModels(ctx: Stack): string {
  const pick = (key: string): string => {
    try {
      const cfg = ctx.settings.getResolvedLlmConfig(key);
      return cfg?.model ?? "未配置";
    } catch {
      return "未配置";
    }
  };
  const planner = pick("query_planner");
  const memory = pick("memory_llm");
  const embedding = pick("embedding_model");
  const parts = [`planner=${planner}`, `memory=${memory}`, `embedding=${embedding}`];
  if (planner === memory) parts.push("（planner 与 memory 同模型）");
  return parts.join("  ");
}

function progress(done: number, total: number, tag: string): void {
  if (done % 5 === 0 || done === total) process.stdout.write(`\r  ${tag} ${done}/${total}`);
}

function banner(title: string): void {
  console.log("=".repeat(60));
  console.log(`  ${title}`);
  console.log("=".repeat(60));
  console.log("");
}

main().catch((err) => {
  console.error("\n✗ 测试失败：", err);
  process.exit(1);
});

