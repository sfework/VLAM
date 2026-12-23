/**
 * 大规模漂移对比（v2）：跨 7 个项目、46 条探针。
 *
 * 相比 v1 的改进：
 *   - **跨项目隔离**：每个 NLAM 项目在 VLAM 里建独立项目 + 独立检索空间，
 *     与 NLAM 的 `projectId` 隔离口径完全一致（v1 曾把多项目记忆混在一个项目里，
 *     那会让 VLAM 面对几十倍干扰项，对比不公平）
 *   - **规模**：46 条探针（v1 为 16 条），跨 7 个项目
 *   - **多样性**：5 种记忆类型 × 6 种漂移类型，含 `cross-concept`（跨领域概念描述）
 *
 * 用法：
 *   node --import tsx scripts/compare-drift-v2.ts              # 两边都测
 *   node --import tsx scripts/compare-drift-v2.ts --vlam       # 只测 VLAM
 *   node --import tsx scripts/compare-drift-v2.ts --nlam       # 只测 NLAM
 *   node --import tsx scripts/compare-drift-v2.ts --no-load    # 复用已导入数据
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
import { SemanticWorker } from "../src/extract/semantic-worker.js";
import { arbiterFrom, plannerFrom, rerankConfigFrom, summarizerFrom } from "../src/llm/adapters.js";
import { rerankFn } from "../src/assemble/rerank.js";
import { DRIFT_PROBES_V2, usableProbesV2, groupByProject, type DriftProbeV2 } from "./fixtures/drift-probes-v2.js";
import { PROBES_V3, usableProbesV3 } from "./fixtures/drift-probes-v3.js";

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const ONLY_VLAM = argv.includes("--vlam");
const ONLY_NLAM = argv.includes("--nlam");
const NO_LOAD = argv.includes("--no-load");
const THROTTLE = Number(argv.find((a) => a.startsWith("--throttle="))?.split("=")[1] ?? "100");
/** 探针集版本：v2（34 条）或 v3（70 条，更细的难度与类型分层）。 */
const PROBE_SET = (argv.find((a) => a.startsWith("--set="))?.split("=")[1] ?? "v3") as "v2" | "v3";
const NLAM_DB = process.env.NLAM_DB ?? path.resolve(process.cwd(), "..", "NLAM", "data", "nlam.db");

/** VLAM 侧的项目路径前缀（每 NLAM 项目映射成一个）。 */
const VLAM_FIXTURE_PREFIX = "E:/Code/VLAM/fixtures/v2";

interface Outcome {
  id: string;
  project: string;
  q: string;
  drift: string;
  kind: string;
  expect: string[];
  got: string[];
  bestRank: number;
  relevant: number;
  ms: number;
}

async function main(): Promise<void> {
  banner("大规模漂移对比 v2");

  if (!existsSync(NLAM_DB)) die(`找不到 NLAM 数据库：${NLAM_DB}`);
  const meta = new DatabaseSync(NLAM_DB, { readOnly: true });
  const existingIds = new Set(
    (meta.prepare("SELECT id FROM memory_items WHERE deleted_at IS NULL AND superseded_by IS NULL").all() as {
      id: string;
    }[]).map((r) => r.id),
  );
  const existingProjects = new Set(
    (meta.prepare("SELECT path FROM projects WHERE deleted_at IS NULL").all() as { path: string }[]).map(
      (r) => r.path,
    ),
  );
  const allProbes: DriftProbeV2[] =
    PROBE_SET === "v3"
      ? usableProbesV3(existingIds, existingProjects).map((p) => ({
          id: p.id,
          project: p.project,
          q: p.q,
          expect: p.expect,
          drift: p.drift,
          kind: p.kind,
          why: p.why,
        }))
      : usableProbesV2(existingIds, existingProjects);
  const dropped =
    (PROBE_SET === "v3" ? PROBES_V3.length : DRIFT_PROBES_V2.length) - allProbes.length;
  meta.close();
  const probes = allProbes;
  const byProject = groupByProject(probes);
  console.log(`探针集：${PROBE_SET}，共 ${probes.length} 条${dropped ? `（${dropped} 条因记忆归档/项目缺失被剔除）` : ""}`);
  console.log(`项目：${byProject.size} 个`);
  const driftStat: Record<string, number> = {};
  const kindStat: Record<string, number> = {};
  for (const p of probes) {
    driftStat[p.drift] = (driftStat[p.drift] ?? 0) + 1;
    kindStat[p.kind] = (kindStat[p.kind] ?? 0) + 1;
  }
  console.log(`漂移类型：${Object.entries(driftStat).map(([k, v]) => `${k}=${v}`).join("  ")}`);
  console.log(`记忆类型：${Object.entries(kindStat).map(([k, v]) => `${k}=${v}`).join("  ")}\n`);

  const results: { who: string; outcomes: Outcome[] }[] = [];

  if (!ONLY_VLAM) {
    console.log("── 测 NLAM ──");
    results.push({ who: "NLAM", outcomes: await runNlam(probes) });
    console.log("");
  }
  if (!ONLY_NLAM) {
    console.log("── 测 VLAM ──");
    results.push({ who: "VLAM", outcomes: await runVlam(probes, byProject) });
    console.log("");
  }

  printComparison(results);
  console.log(`\n报告：${writeReport(results)}`);
}

// ── NLAM ──

async function runNlam(probes: readonly DriftProbeV2[]): Promise<Outcome[]> {
  const root = path.resolve(process.cwd(), "..", "NLAM");
  const imp = (p: string) => import(pathToUrl(path.join(root, p)));
  const { MemoryRepo } = await imp("src/memory/memory-repo.ts");
  const { SettingsService: NS } = await imp("src/settings/service.ts");
  const { ModelRepo: NM } = await imp("src/models/repo.ts");
  const { MemoryRecaller } = await imp("src/memory/recall.ts");
  const { ensureFtsTable: nFts } = await imp("src/db/fts.ts");
  const { ensureVecTable: nVec } = await imp("src/db/vec.ts");

  const db = new DatabaseSync(NLAM_DB, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ NLAM 侧 sqlite-vec 加载失败");
  }
  nFts(db);
  try {
    nVec(db);
  } catch {
    /* 扩展不可用 */
  }
  const settings = new NS(db, new NM(db));
  settings.init();
  const recaller = new MemoryRecaller(new MemoryRepo(db, true, true), settings);

  const projectOf = (path: string): string => {
    const r = db.prepare("SELECT id FROM projects WHERE path = ? AND deleted_at IS NULL").get(path) as
      | { id: string }
      | undefined;
    return r?.id ?? "";
  };

  const outcomes: Outcome[] = [];
  for (const [i, p] of probes.entries()) {
    const projectId = projectOf(p.project);
    if (!projectId) continue;
    const t0 = Date.now();
    let got: string[] = [];
    try {
      const o = await recaller.recall(projectId, p.q, `v2-${Date.now()}-${i}`);
      got = (o.items ?? []).map((it: { id: string }) => it.id);
    } catch (err) {
      console.log(`\n  ⚠ NLAM recall 失败 ${p.id}: ${String(err).slice(0, 80)}`);
    }
    outcomes.push({ ...base(p), got, bestRank: firstRank(got, p.expect), relevant: got.filter((g) => p.expect.includes(g)).length, ms: Date.now() - t0 });
    process.stdout.write(`\r  ${i + 1}/${probes.length}`);
    await sleep(THROTTLE);
  }
  db.close();
  return outcomes;
}

// ── VLAM ──

async function runVlam(
  probes: readonly DriftProbeV2[],
  byProject: Map<string, DriftProbeV2[]>,
): Promise<Outcome[]> {
  const db = openVlamDb();
  const ctx = buildVlamStack(db);

  // 每个 NLAM 项目 → 一个 VLAM 项目（独立检索空间）
  const pidMap = new Map<string, string>();
  const nlam = new DatabaseSync(NLAM_DB, { readOnly: true });

  if (!NO_LOAD) {
    console.log(`  导入 ${byProject.size} 个项目（含摘要生成，请稍候）…`);
    const worker = new SemanticWorker({
      repo: ctx.repo,
      indexer: ctx.indexer,
      queue: ctx.queue,
      settings: ctx.settings,
      summarize: summarizerFrom(ctx.settings),
    });
    for (const [nlamPath] of byProject) {
      const row = nlam.prepare("SELECT id FROM projects WHERE path = ? AND deleted_at IS NULL").get(nlamPath) as
        | { id: string }
        | undefined;
      if (!row) continue;
      const vpath = `${VLAM_FIXTURE_PREFIX}/${nlamPath.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
      const { project } = ctx.projects.ensure(vpath);
      pidMap.set(nlamPath, project.id);
      ctx.fs.mkdir(projectRoot(project.id));
      for (const k of ["memories", "resources", "skills", "sessions"] as const) {
        ctx.fs.mkdir(`${projectRoot(project.id)}${k}/`);
      }

      const rows = nlam
        .prepare(
          `SELECT id, kind, content, priority FROM memory_items
           WHERE project_id = ? AND deleted_at IS NULL AND superseded_by IS NULL AND TRIM(content) <> ''`,
        )
        .all(row.id) as { id: string; kind: string; content: string; priority: number }[];

      const dirCache = new Map<string, string>();
      for (const m of rows) {
        const t = typeOf(m.kind);
        let dir = dirCache.get(t);
        if (!dir) {
          dir = `${projectRoot(project.id)}memories/${t}/`;
          ctx.fs.mkdir(dir);
          dirCache.set(t, dir);
        }
        ctx.fs.write(`${dir}${m.id}.md`, m.content, {
          meta: { priority: m.priority, memoryType: t, nlamKind: m.kind },
          tags: [t],
        });
      }
      console.log(`    ${nlamPath}: ${rows.length} 条`);
    }
    nlam.close();

    console.log("  生成摘要与向量…");
    let done = 0;
    for (let i = 0; i < 5000; i++) {
      const n = await worker.runBatch();
      done += n;
      if (n === 0) break;
      if (done % 100 === 0) process.stdout.write(`\r    ${done}`);
      await sleep(120);
    }
    process.stdout.write(`\r    完成 ${done}\n`);
  } else {
    // 复用已导入：按路径反查
    for (const [nlamPath] of byProject) {
      const vpath = `${VLAM_FIXTURE_PREFIX}/${nlamPath.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
      const p = ctx.projects.findByPath(vpath);
      if (p) pidMap.set(nlamPath, p.id);
    }
    nlam.close();
  }

  const runId = `v2-${Date.now()}`;
  const outcomes: Outcome[] = [];
  for (const [i, p] of probes.entries()) {
    const projectId = pidMap.get(p.project);
    if (!projectId) continue;
    const t0 = Date.now();
    const o = await ctx.recaller.recall({ projectId, sessionKey: `${runId}-${i}`, message: p.q });
    const got = o.items.map((it) => it.uri.split("/").pop()!.replace(/\.md$/, ""));
    outcomes.push({ ...base(p), got, bestRank: firstRank(got, p.expect), relevant: got.filter((g) => p.expect.includes(g)).length, ms: Date.now() - t0 });
    process.stdout.write(`\r  ${i + 1}/${probes.length}`);
    await sleep(THROTTLE);
  }
  db.close();
  return outcomes;
}

function base(p: DriftProbeV2) {
  return { id: p.id, project: p.project, q: p.q, drift: p.drift, kind: p.kind, expect: p.expect };
}

// ── 输出 ──

function printComparison(results: { who: string; outcomes: Outcome[] }[]): void {
  console.log("\n" + "=".repeat(78));
  console.log("  总体对比");
  console.log("=".repeat(78) + "\n");

  console.log(`  ${"系统".padEnd(7)} ${"命中率".padEnd(15)} ${"首位".padEnd(9)} ${"平均名次".padEnd(10)} ${"精确率".padEnd(9)} ${"平均注入".padEnd(9)} 耗时`);
  for (const r of results) {
    const s = summarize(r.outcomes);
    console.log(
      `  ${r.who.padEnd(7)} ${`${s.hit}/${s.total} (${pct(s.hit, s.total)}%)`.padEnd(15)} ${`${pct(s.top1, s.total)}%`.padEnd(9)} ${String(s.avgRank).padEnd(10)} ${`${s.precision}%`.padEnd(9)} ${String(s.avgInjected).padEnd(9)} ${s.avgMs}ms`,
    );
  }

  console.log("\n  按漂移类型：");
  const drifts = [...new Set(results[0]!.outcomes.map((o) => o.drift))];
  console.log(`    ${"类型".padEnd(16)} ${results.map((r) => r.who.padEnd(12)).join("")}`);
  for (const d of drifts) {
    const cells = results.map((r) => {
      const sub = r.outcomes.filter((o) => o.drift === d);
      const hit = sub.filter((o) => o.bestRank > 0).length;
      return `${hit}/${sub.length}`.padEnd(12);
    });
    console.log(`    ${d.padEnd(16)} ${cells.join("")}`);
  }

  console.log("\n  按记忆类型：");
  const kinds = [...new Set(results[0]!.outcomes.map((o) => o.kind))];
  console.log(`    ${"类型".padEnd(16)} ${results.map((r) => r.who.padEnd(12)).join("")}`);
  for (const k of kinds) {
    const cells = results.map((r) => {
      const sub = r.outcomes.filter((o) => o.kind === k);
      const hit = sub.filter((o) => o.bestRank > 0).length;
      return `${hit}/${sub.length}`.padEnd(12);
    });
    console.log(`    ${k.padEnd(16)} ${cells.join("")}`);
  }

  console.log("\n  按项目：");
  const projects = [...new Set(results[0]!.outcomes.map((o) => o.project))];
  console.log(`    ${"项目".padEnd(32)} ${results.map((r) => r.who.padEnd(12)).join("")}`);
  for (const p of projects) {
    const cells = results.map((r) => {
      const sub = r.outcomes.filter((o) => o.project === p);
      const hit = sub.filter((o) => o.bestRank > 0).length;
      return `${hit}/${sub.length}`.padEnd(12);
    });
    console.log(`    ${p.replace(/^e:\//, "").slice(0, 30).padEnd(32)} ${cells.join("")}`);
  }

  console.log("\n  漏答明细：");
  for (const r of results) {
    const missed = r.outcomes.filter((o) => o.bestRank === 0);
    if (!missed.length) {
      console.log(`    ${r.who}: 无漏答`);
      continue;
    }
    console.log(`    ${r.who}（${missed.length} 条）:`);
    for (const m of missed) console.log(`      ${m.id} [${m.drift}/${m.kind}] ${m.q.slice(0, 30)}`);
  }
}

function summarize(os: readonly Outcome[]) {
  const total = os.length;
  const hit = os.filter((o) => o.bestRank > 0);
  const inj = os.reduce((s, o) => s + o.got.length, 0);
  const rel = os.reduce((s, o) => s + o.relevant, 0);
  return {
    total,
    hit: hit.length,
    top1: os.filter((o) => o.bestRank === 1).length,
    avgRank: hit.length ? (hit.reduce((s, o) => s + o.bestRank, 0) / hit.length).toFixed(2) : "-",
    precision: inj ? ((rel / inj) * 100).toFixed(1) : "0.0",
    avgInjected: (inj / Math.max(1, total)).toFixed(2),
    avgMs: Math.round(os.reduce((s, o) => s + o.ms, 0) / Math.max(1, total)),
  };
}

function writeReport(results: { who: string; outcomes: Outcome[] }[]): string {
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `drift-v2-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  const lines: string[] = [
    "# 大规模漂移对比报告 v2",
    "",
    `生成时间：${new Date().toLocaleString("zh-CN")}`,
    `探针：${results[0]!.outcomes.length} 条`,
    "",
    "## 总体",
    "",
    "| 系统 | 命中率 | 首位 | 平均名次 | 精确率 | 平均注入 | 耗时 |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of results) {
    const s = summarize(r.outcomes);
    lines.push(
      `| ${r.who} | ${s.hit}/${s.total} (${pct(s.hit, s.total)}%) | ${pct(s.top1, s.total)}% | ${s.avgRank} | ${s.precision}% | ${s.avgInjected} | ${s.avgMs}ms |`,
    );
  }
  lines.push("", "## 逐条", "");
  for (const o of results[0]!.outcomes) {
    lines.push(`### ${o.id}（${o.drift} / ${o.kind}）`, "");
    lines.push(`- 项目：${o.project}`);
    lines.push(`- 提问：${o.q}`);
    lines.push(`- 期望：${o.expect.join(", ")}`);
    for (const r of results) {
      const x = r.outcomes.find((y) => y.id === o.id);
      if (!x) continue;
      lines.push(`- **${r.who}**：名次 ${x.bestRank > 0 ? x.bestRank : "未召回"}（${x.got.slice(0, 3).join(", ") || "无"}）`);
    }
    lines.push("");
  }
  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

// ── 栈 ──

function openVlamDb(): DatabaseSync {
  const file = dbFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ VLAM 侧 sqlite-vec 加载失败");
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

interface Stack {
  db: DatabaseSync;
  settings: SettingsService;
  fs: FsService;
  repo: FsRepo;
  indexer: FsIndexer;
  queue: SemanticQueue;
  projects: ProjectRepo;
  retriever: Retriever;
  recaller: RecallPipeline;
}

function buildVlamStack(db: DatabaseSync): Stack {
  const settings = new SettingsService(db, new ModelRepo(db));
  settings.init();
  const repo = new FsRepo(db);
  const indexer = new FsIndexer(db, repo, true, true);
  const queue = new SemanticQueue(db);
  const fs = new FsService(repo, indexer, queue, settings);
  const projects = new ProjectRepo(db);
  const retriever = new Retriever(repo, indexer, settings);
  const recaller = new RecallPipeline({
    settings,
    projects,
    fs,
    retriever,
    ledger: new RecallLedger(db),
    planner: plannerFrom(settings),
    arbiter: arbiterFrom(settings),
    rerank: { cfg: rerankConfigFrom(settings), fn: rerankFn },
  });
  return { db, settings, fs, repo, indexer, queue, projects, retriever, recaller };
}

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

function firstRank(got: readonly string[], expect: readonly string[]): number {
  for (let i = 0; i < got.length; i++) if (expect.includes(got[i]!)) return i + 1;
  return 0;
}

function pct(n: number, d: number): string {
  return d ? ((n / d) * 100).toFixed(1) : "0.0";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pathToUrl(p: string): string {
  return `file:///${p.replace(/\\/g, "/")}`;
}

function banner(t: string): void {
  console.log("=".repeat(78));
  console.log(`  ${t}`);
  console.log("=".repeat(78) + "\n");
}

function die(m: string): never {
  console.error(`✗ ${m}`);
  process.exit(1);
}

main().catch((e) => {
  console.error("\n✗ 失败：", e);
  process.exit(1);
});

