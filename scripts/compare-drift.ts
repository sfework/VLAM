/**
 * 语义漂移场景对比：NLAM vs VLAM。
 *
 * 与 `compare-with-nlam.ts`（探针型查询）的区别：
 * 那份用的是 NLAM 自己的 18 条探针，问题措辞几乎逐字复述记忆正文，
 * 纯向量检索就能命中——NLAM 在那类查询上 94% 命中率，
 * 测不出"用户真实提问方式"下的差距。
 *
 * 这份用**语义漂移探针**：提问只描述意图/场景/现象，
 * 与记忆正文的术语零重合。这是纯向量检索的盲区，
 * 也是 VLAM 那套（查询规划 + 原话双通道）应当体现价值的地方。
 *
 * 用法：
 *   node --import tsx scripts/compare-drift.ts            # 两边都测
 *   node --import tsx scripts/compare-drift.ts --vlam     # 只测 VLAM
 *   node --import tsx scripts/compare-drift.ts --nlam     # 只测 NLAM
 */
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dbFilePath, logsDir } from "../src/infra/paths.js";
import { ensureFtsTable } from "../src/db/fts.js";
import { ensureVecTable } from "../src/db/vec.js";
import { runMigrations } from "../src/db/migrate.js";
import { FsRepo } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SemanticQueue } from "../src/db/semantic-queue.js";
import { FsService, projectRoot } from "../src/fs/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { SettingsService } from "../src/settings/service.js";
import { ProjectRepo } from "../src/projects/repo.js";
import { Retriever } from "../src/retrieve/retriever.js";
import { RecallLedger } from "../src/retrieve/ledger.js";
import { RecallPipeline } from "../src/memory/recall.js";
import { arbiterFrom, plannerFrom, rerankConfigFrom } from "../src/llm/adapters.js";
import { rerankFn } from "../src/assemble/rerank.js";
import { DRIFT_PROBES, usableProbes, type DriftProbe, type DriftType } from "./fixtures/drift-probes.js";

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const ONLY_VLAM = argv.includes("--vlam");
const ONLY_NLAM = argv.includes("--nlam");
const THROTTLE = Number(argv.find((a) => a.startsWith("--throttle="))?.split("=")[1] ?? "150");
const NLAM_DB = process.env.NLAM_DB ?? path.resolve(process.cwd(), "..", "NLAM", "data", "nlam.db");
const PARITY_PATH = "E:/Code/VLAM/fixtures/parity-project";

interface ProbeOutcome {
  id: string;
  q: string;
  drift: DriftType;
  expect: string[];
  got: string[];
  bestRank: number;
  relevant: number;
  ms: number;
  /** 命中方式（仅 VLAM 有：hybrid/carried/...）。 */
  route?: string;
}

async function main(): Promise<void> {
  banner("语义漂移场景对比：NLAM vs VLAM");
  if (!existsSync(NLAM_DB)) die(`找不到 NLAM 数据库：${NLAM_DB}`);

  // 校验探针期望的 id 是否仍存在
  const nlam = new DatabaseSync(NLAM_DB, { readOnly: true });
  const existing = new Set(
    (nlam.prepare("SELECT id FROM memory_items WHERE deleted_at IS NULL AND superseded_by IS NULL").all() as {
      id: string;
    }[]).map((r) => r.id),
  );
  const probes = usableProbes(existing);
  const dropped = DRIFT_PROBES.length - probes.length;
  nlam.close();

  console.log(`漂移探针：${probes.length} 条${dropped ? `（${dropped} 条因期望记忆已归档被剔除）` : ""}`);
  const byDrift: Record<string, number> = {};
  for (const p of probes) byDrift[p.drift] = (byDrift[p.drift] ?? 0) + 1;
  console.log(`漂移类型：${Object.entries(byDrift).map(([k, v]) => `${k}=${v}`).join("  ")}\n`);

  for (const p of probes) {
    console.log(`  [${p.drift}] ${p.q}`);
    console.log(`        → ${p.expect.join(", ")}`);
  }
  console.log("");

  const results: { who: string; outcomes: ProbeOutcome[] }[] = [];

  // ── NLAM ──
  if (!ONLY_VLAM) {
    console.log("── 测 NLAM（真实记忆 1727 条 + 漂移探针）──");
    const outcomes = await runNlam(probes);
    results.push({ who: "NLAM", outcomes });
    process.stdout.write("\n");
  }

  // ── VLAM ──
  if (!ONLY_NLAM) {
    console.log("── 测 VLAM（同一批记忆 + 同一批漂移探针）──");
    const outcomes = await runVlam(probes);
    results.push({ who: "VLAM", outcomes });
    process.stdout.write("\n");
  }

  printComparison(results);
  const file = writeReport(results);
  console.log(`\n报告：${file}`);
}

// ── NLAM ──

async function runNlam(probes: DriftProbe[]): Promise<ProbeOutcome[]> {
  // 动态导入 NLAM 的模块（同机不同仓库，路径明确）
  const nlamRoot = path.resolve(process.cwd(), "..", "NLAM");
  const { MemoryRepo } = await import(pathToUrl(path.join(nlamRoot, "src/memory/memory-repo.ts")));
  const { SettingsService: NlamSettings } = await import(
    pathToUrl(path.join(nlamRoot, "src/settings/service.ts"))
  );
  const { ModelRepo: NlamModels } = await import(pathToUrl(path.join(nlamRoot, "src/models/repo.ts")));
  const { MemoryRecaller } = await import(pathToUrl(path.join(nlamRoot, "src/memory/recall.ts")));
  const { ensureFtsTable: nlamFts } = await import(pathToUrl(path.join(nlamRoot, "src/db/fts.ts")));
  const { ensureVecTable: nlamVec } = await import(pathToUrl(path.join(nlamRoot, "src/db/vec.ts")));

  const db = new DatabaseSync(NLAM_DB, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ NLAM 侧 sqlite-vec 加载失败，仅关键词");
  }
  nlamFts(db);
  try {
    nlamVec(db);
  } catch {
    /* 扩展不可用 */
  }

  const models = new NlamModels(db);
  const settings = new NlamSettings(db, models);
  settings.init();
  const memories = new MemoryRepo(db, true, true);
  const recaller = new MemoryRecaller(memories, settings);

  // 探针期望的记忆落在哪个项目？NLAM recall 按 projectId 隔离，用第一个期望 id 反查
  const projectOf = (id: string): string => {
    const r = db.prepare("SELECT project_id FROM memory_items WHERE id = ?").get(id) as
      | { project_id: string }
      | undefined;
    return r?.project_id ?? "";
  };

  const outcomes: ProbeOutcome[] = [];
  for (const [i, p] of probes.entries()) {
    const projectId = projectOf(p.expect[0]!);
    const t0 = Date.now();
    let got: string[] = [];
    let route = "";
    try {
      // NLAM 的 recall 按项目 + 会话；每题独立会话避免冷却
      const o = await recaller.recall(projectId, p.q, `drift-${Date.now()}-${i}`);
      got = (o.items ?? []).map((it: { id: string }) => it.id);
      route = o.route ?? "";
    } catch (err) {
      console.log(`  ⚠ NLAM recall 失败（${p.q}）：${String(err).slice(0, 100)}`);
    }
    const bestRank = firstRank(got, p.expect);
    outcomes.push({
      id: p.expect[0]!,
      q: p.q,
      drift: p.drift,
      expect: p.expect,
      got,
      bestRank,
      relevant: got.filter((g) => p.expect.includes(g)).length,
      ms: Date.now() - t0,
      route,
    });
    process.stdout.write(`\r  ${i + 1}/${probes.length}`);
    await sleep(THROTTLE);
  }
  db.close();
  return outcomes;
}

// ── VLAM ──

async function runVlam(probes: DriftProbe[]): Promise<ProbeOutcome[]> {
  const db = openVlamDb();
  const ctx = buildVlamStack(db);

  /**
   * **公平对比的关键：按 NLAM 的项目边界隔离记忆**。
   *
   * NLAM 的 recall 以 projectId 为隔离单位——一条探针只在它所属那个项目的
   * 记忆里检索（多数项目 30~400 条）。如果把 1727 条全部混在一个项目里，
   * 等于给 VLAM 制造了几十倍的干扰项，对比就不公平。
   *
   * 因此这里为每个 NLAM 项目建一个对应的 VLAM 项目，
   * 只在**该项目自己的记忆**里检索——与 NLAM 的检索空间完全一致。
   */
  const nlamProjects = await readNlamProjectMap();
  const projectCache = new Map<string, string>(); // nlamProjectId → vlamProjectId

  const ensureProject = (nlamProjectId: string): { projectId: string; uriPrefix: string } => {
    const cached = projectCache.get(nlamProjectId);
    if (cached) return { projectId: cached, uriPrefix: `vlam://projects/${cached}/` };
    const path = nlamProjects.get(nlamProjectId);
    if (!path) die(`NLAM 项目 ${nlamProjectId} 无路径记录`);
    const vpath = `E:/Code/VLAM/fixtures/drift/${path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
    const { project } = ctx.projects.ensure(vpath);
    ctx.fs.mkdir(projectRoot(project.id));
    for (const kind of ["memories", "resources", "skills", "sessions"] as const) {
      ctx.fs.mkdir(`${projectRoot(project.id)}${kind}/`);
    }
    projectCache.set(nlamProjectId, project.id);
    return { projectId: project.id, uriPrefix: `vlam://projects/${project.id}/` };
  };

  // 预先把每个项目需要的记忆从 NLAM 拷进来
  const nlamDb = new DatabaseSync(NLAM_DB, { readOnly: true });
  const seeded = new Set<string>();
  for (const p of probes) {
    const projRow = nlamDb
      .prepare("SELECT project_id FROM memory_items WHERE id = ?")
      .get(p.expect[0]!) as { project_id: string } | undefined;
    if (!projRow) continue;
    const key = projRow.project_id;
    if (seeded.has(key)) continue;
    seeded.add(key);

    const { uriPrefix } = ensureProject(key);
    // 该项目全部活跃记忆（与 NLAM 检索空间一致）
    const rows = nlamDb
      .prepare(
        `SELECT id, kind, content, priority FROM memory_items
         WHERE project_id = ? AND deleted_at IS NULL AND superseded_by IS NULL AND TRIM(content) <> ''`,
      )
      .all(key) as { id: string; kind: string; content: string; priority: number }[];

    const dirCache = new Map<string, string>();
    for (const m of rows) {
      const t = typeOf(m.kind);
      let dir = dirCache.get(t);
      if (!dir) {
        dir = `${uriPrefix}memories/${t}/`;
        ctx.fs.mkdir(dir);
        dirCache.set(t, dir);
      }
      ctx.fs.write(`${dir}${m.id}.md`, m.content, {
        meta: { priority: m.priority, memoryType: t, nlamKind: m.kind },
        tags: [t],
      });
    }
    console.log(`  导入 ${path ?? key}：${rows.length} 条`);
  }
  nlamDb.close();

  // 跑语义管线（生成 L0/L1 与向量）
  const pendingCount = ctx.fs.semanticQueue.stats();
  if (pendingCount.pending > 0 || pendingCount.failed > 0) {
    console.log(`  生成摘要与向量（${pendingCount.pending + pendingCount.failed} 条待处理）…`);
    const worker = new (await import("../src/extract/semantic-worker.js")).SemanticWorker({
      repo: ctx.repo,
      indexer: ctx.indexer,
      queue: ctx.fs.semanticQueue,
      settings: ctx.settings,
      summarize: (await import("../src/llm/adapters.js")).summarizerFrom(ctx.settings),
    });
    let done = 0;
    for (let i = 0; i < 5000; i++) {
      const n = await worker.runBatch();
      done += n;
      if (n === 0) break;
      if (done % 50 === 0) process.stdout.write(`\r    ${done}`);
      await sleep(150);
    }
    process.stdout.write(`\r    完成 ${done}\n`);
  }

  const missing = probes.flatMap((p) => p.expect.filter((id) => !id));
  if (missing.length) console.log(`⚠ ${missing.length} 个期望缺失`);

  const runId = `drift-${Date.now()}`;
  const outcomes: ProbeOutcome[] = [];
  for (const [i, p] of probes.entries()) {
    // 找到该探针所属项目
    const nlamDb2 = new DatabaseSync(NLAM_DB, { readOnly: true });
    const projRow = nlamDb2
      .prepare("SELECT project_id FROM memory_items WHERE id = ?")
      .get(p.expect[0]!) as { project_id: string } | undefined;
    nlamDb2.close();
    if (!projRow) continue;
    const { projectId } = ensureProject(projRow.project_id);

    const t0 = Date.now();
    const o = await ctx.recaller.recall({
      projectId,
      sessionKey: `${runId}-${i}`,
      message: p.q,
    });
    const got = o.items.map((it) => it.uri.split("/").pop()!.replace(/\.md$/, ""));
    outcomes.push({
      id: p.expect[0]!,
      q: p.q,
      drift: p.drift,
      expect: p.expect,
      got,
      bestRank: firstRank(got, p.expect),
      relevant: got.filter((g) => p.expect.includes(g)).length,
      ms: Date.now() - t0,
      route: o.route,
    });
    process.stdout.write(`\r  ${i + 1}/${probes.length}`);
    await sleep(THROTTLE);
  }
  db.close();
  return outcomes;
}

/** 读 NLAM 的项目 id → 路径映射。 */
async function readNlamProjectMap(): Promise<Map<string, string>> {
  const db = new DatabaseSync(NLAM_DB, { readOnly: true });
  const rows = db.prepare("SELECT id, path FROM projects WHERE deleted_at IS NULL").all() as {
    id: string;
    path: string;
  }[];
  db.close();
  return new Map(rows.map((r) => [r.id, r.path]));
}

/** NLAM kind → VLAM memory type。 */
function typeOf(kind: string): string {
  switch (kind) {
    case "persona":
      return "profile";
    case "instruction":
      return "rules";
    case "episodic":
      return "events";
    case "method":
    case "artifact":
      return "experiences";
    default:
      return "entities";
  }
}

// ── 输出 ──

interface Summary {
  who: string;
  total: number;
  hit: number;
  top1: number;
  missed: number;
  precision: number;
  avgInjected: number;
  avgMs: number;
  byDrift: Record<string, { total: number; hit: number; avgRank: number; precision: number }>;
}

function summarize(who: string, outcomes: ProbeOutcome[]): Summary {
  const total = outcomes.length;
  const hits = outcomes.filter((o) => o.bestRank > 0);
  const injected = outcomes.reduce((s, o) => s + o.got.length, 0);
  const relevant = outcomes.reduce((s, o) => s + o.relevant, 0);

  const byDrift: Summary["byDrift"] = {};
  for (const o of outcomes) {
    const b = (byDrift[o.drift] ??= { total: 0, hit: 0, avgRank: 0, precision: 0 });
    b.total++;
    if (o.bestRank > 0) {
      b.hit++;
      b.avgRank += o.bestRank;
    }
  }
  for (const [k, b] of Object.entries(byDrift)) {
    b.avgRank = b.hit ? Number((b.avgRank / b.hit).toFixed(2)) : 0;
    const sub = outcomes.filter((o) => o.drift === k);
    const inj = sub.reduce((s, o) => s + o.got.length, 0);
    const rel = sub.reduce((s, o) => s + o.relevant, 0);
    b.precision = inj ? Number(((rel / inj) * 100).toFixed(1)) : 0;
  }

  return {
    who,
    total,
    hit: hits.length,
    top1: outcomes.filter((o) => o.bestRank === 1).length,
    missed: total - hits.length,
    precision: injected ? Number(((relevant / injected) * 100).toFixed(1)) : 0,
    avgInjected: Number((injected / Math.max(1, total)).toFixed(2)),
    avgMs: Math.round(outcomes.reduce((s, o) => s + o.ms, 0) / Math.max(1, total)),
    byDrift,
  };
}

function printComparison(results: { who: string; outcomes: ProbeOutcome[] }[]): void {
  const summaries = results.map((r) => summarize(r.who, r.outcomes));

  console.log("\n" + "=".repeat(72));
  console.log("  语义漂移场景：总体对比");
  console.log("=".repeat(72) + "\n");

  console.log(
    `  ${"系统".padEnd(8)} ${"命中率".padEnd(12)} ${"首位".padEnd(10)} ${"平均名次".padEnd(10)} ${"精确率".padEnd(10)} ${"平均注入".padEnd(10)} 耗时`,
  );
  for (const [i, s] of summaries.entries()) {
    const outcomes = results[i]!.outcomes;
    const ranks = outcomes.filter((o) => o.bestRank > 0).map((o) => o.bestRank);
    const avgRank = ranks.length ? (ranks.reduce((a, b) => a + b, 0) / ranks.length).toFixed(2) : "-";
    console.log(
      `  ${s.who.padEnd(8)} ${`${s.hit}/${s.total} (${pct(s.hit, s.total)}%)`.padEnd(12)} ${`${pct(s.top1, s.total)}%`.padEnd(10)} ${String(avgRank).padEnd(10)} ${`${s.precision}%`.padEnd(10)} ${String(s.avgInjected).padEnd(10)} ${s.avgMs}ms`,
    );
  }

  console.log("\n  按漂移类型：\n");
  for (const [i, s] of summaries.entries()) {
    console.log(`  ${s.who}：`);
    for (const [drift, b] of Object.entries(summaries[i]!.byDrift)) {
      console.log(
        `    ${drift.padEnd(12)} 命中 ${b.hit}/${b.total}  平均名次 ${b.avgRank || "-"}  精确率 ${b.precision}%`,
      );
    }
    console.log("");
  }

  // 逐条对照
  console.log("  逐条对照（名次，- 表示未召回）：\n");
  const header = results.map((r) => r.who.padEnd(6)).join(" ");
  console.log(`  ${"提问".padEnd(34)} ${header}`);
  for (let k = 0; k < results[0]!.outcomes.length; k++) {
    const q = results[0]!.outcomes[k]!.q;
    const cells = results
      .map((r) => {
        const o = r.outcomes[k];
        return String(o ? (o.bestRank > 0 ? o.bestRank : "-") : "?").padEnd(6);
      })
      .join(" ");
    console.log(`  ${truncate(q, 32).padEnd(34)} ${cells}`);
  }
}

function writeReport(results: { who: string; outcomes: ProbeOutcome[] }[]): string {
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `drift-report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  const summaries = results.map((r) => summarize(r.who, r.outcomes));

  const lines: string[] = [
    "# 语义漂移场景对比报告",
    "",
    `生成时间：${new Date().toLocaleString("zh-CN")}`,
    "",
    "## 什么是语义漂移探针",
    "",
    "提问只描述意图/场景/现象，与记忆正文的术语**零重合**，但语义指向同一条记忆。",
    "例：「怎么防止手滑把库删了」→ 记忆「访问数据库前必须确认可访问性、禁止擅自用连接串」。",
    "",
    "这与探针型查询（几乎逐字复述记忆正文）本质不同：后者纯向量检索就能命中。",
    "",
    "## 总体指标",
    "",
    "| 系统 | 命中率 | 首位命中 | 平均名次 | 精确率 | 平均注入 | 平均耗时 |",
    "|---|---|---|---|---|---|---|",
  ];

  for (const [i, s] of summaries.entries()) {
    const ranks = results[i]!.outcomes.filter((o) => o.bestRank > 0).map((o) => o.bestRank);
    const avgRank = ranks.length ? (ranks.reduce((a, b) => a + b, 0) / ranks.length).toFixed(2) : "-";
    lines.push(
      `| ${s.who} | ${s.hit}/${s.total} (${pct(s.hit, s.total)}%) | ${pct(s.top1, s.total)}% | ${avgRank} | ${s.precision}% | ${s.avgInjected} | ${s.avgMs}ms |`,
    );
  }

  lines.push("", "## 按漂移类型", "");
  for (const [i, s] of summaries.entries()) {
    lines.push(`### ${s.who}`, "");
    lines.push("| 漂移类型 | 题数 | 命中 | 平均名次 | 精确率 |");
    lines.push("|---|---|---|---|---|");
    for (const [drift, b] of Object.entries(summaries[i]!.byDrift)) {
      lines.push(`| ${drift} | ${b.total} | ${b.hit} | ${b.avgRank || "-"} | ${b.precision}% |`);
    }
    lines.push("");
  }

  lines.push("## 逐条明细", "");
  for (let k = 0; k < results[0]!.outcomes.length; k++) {
    const first = results[0]!.outcomes[k]!;
    lines.push(`### ${first.q}（${first.drift}）`, "");
    lines.push(`- 期望：${first.expect.join(", ")}`);
    const probe = DRIFT_PROBES.find((p) => p.q === first.q);
    if (probe) lines.push(`- 漂移理由：${probe.why}`);
    for (const r of results) {
      const o = r.outcomes[k];
      if (!o) continue;
      lines.push(
        `- **${r.who}**：名次 ${o.bestRank > 0 ? o.bestRank : "未召回"}（注入 ${o.got.length} 条：${o.got.slice(0, 4).join(", ") || "无"}）`,
      );
    }
    lines.push("");
  }

  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

// ── 辅助 ──

function openVlamDb(): DatabaseSync {
  const file = dbFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ VLAM 侧 sqlite-vec 加载失败，仅关键词");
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

interface VlamStack {
  db: DatabaseSync;
  settings: SettingsService;
  fs: FsService;
  repo: FsRepo;
  indexer: FsIndexer;
  projects: ProjectRepo;
  retriever: Retriever;
  recaller: RecallPipeline;
}

function buildVlamStack(db: DatabaseSync): VlamStack {
  const models = new ModelRepo(db);
  const settings = new SettingsService(db, models);
  settings.init();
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
    rerank: { cfg: rerankConfigFrom(settings), fn: rerankFn },
  });
  return { db, settings, fs, repo, indexer, projects, retriever, recaller };
}

function firstRank(got: readonly string[], expect: readonly string[]): number {
  for (let i = 0; i < got.length; i++) if (expect.includes(got[i]!)) return i + 1;
  return 0;
}

function pct(n: number, d: number): string {
  return d ? ((n / d) * 100).toFixed(1) : "0.0";
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pathToUrl(p: string): string {
  return `file:///${p.replace(/\\/g, "/")}`;
}

function banner(t: string): void {
  console.log("=".repeat(72));
  console.log(`  ${t}`);
  console.log("=".repeat(72) + "\n");
}

function die(m: string): never {
  console.error(`✗ ${m}`);
  process.exit(1);
}

main().catch((e) => {
  console.error("\n✗ 对比失败：", e);
  process.exit(1);
});


