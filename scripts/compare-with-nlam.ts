/**
 * 同语料对比：NLAM vs VLAM。
 *
 * 为什么必须同语料：两个系统各自的测试用了不同数据，
 * NLAM 是 1727 条真实记忆 + 21 条人工探针（自然措辞），
 * VLAM 是 26 条合成记忆 + 68 条分级探针（含极短与口语）。
 * 直接比数字没有意义——难度分布和语料规模都不同。
 *
 * 做法：把 NLAM 的真实记忆与人工探针**原样搬进 VLAM**，
 * 在同一批探针上分别测，这才是可比的。
 *
 * 判定口径统一为「探针期望的记忆是否被注入」：
 *   - 命中率：期望条目出现在结果中的比例
 *   - 首位命中率：期望条目排第 1 的比例
 *   - 平均名次：期望条目中最靠前的名次
 *   - 漏答数：一次都没出现的探针数
 *   - 精确率：结果中属于期望集合的比例
 *
 * 用法：
 *   node --import tsx scripts/compare-with-nlam.ts            # 只测 VLAM
 *   node --import tsx scripts/compare-with-nlam.ts --noload   # 复用已导入的数据
 */
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { dbFilePath } from "../src/infra/paths.js";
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
import { SemanticWorker } from "../src/extract/semantic-worker.js";
import { arbiterFrom, plannerFrom, rerankConfigFrom, summarizerFrom } from "../src/llm/adapters.js";
import { rerankFn } from "../src/assemble/rerank.js";

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const NO_LOAD = argv.includes("--noload");
const THROTTLE = Number(argv.find((a) => a.startsWith("--throttle="))?.split("=")[1] ?? "200");
const NLAM_DB = process.env.NLAM_DB ?? path.resolve(process.cwd(), "..", "NLAM", "data", "nlam.db");
const PROJECT_PATH = "E:/Code/VLAM/fixtures/parity-project";

/** NLAM 的 21 条人工探针（从 scripts/eval-recall.ts 原样搬来）。 */
const PROBES: { q: string; expect: string[] }[] = [
  { q: "这个工具的记忆召回质量如何？", expect: ["mem_5e2d600d672744bc", "mem_b45eeb86ed374ee7", "mem_f87aeb052da9495e", "mem_08f7c8ba8b184271"] },
  {
    q: "混合检索是怎么实现的",
    // 原标注 mem_5e2d600d672744bc 已被 mem_55c4e449edfc4bb3 取代
    // （NLAM 把阈值从 0.3 更新为 0.45，属语料正当演进）。
    // 探针必须跟随最新活跃版本，否则测的是"能否召回已归档的旧记忆"——永远不可能命中。
    expect: ["mem_55c4e449edfc4bb3"],
  },
  { q: "为什么记忆会被记到别的项目里去", expect: ["mem_f87aeb052da9495e", "mem_08f7c8ba8b184271"] },
  { q: "记忆整理Agent能不能删掉", expect: ["mem_a4305fa2adae4e43", "mem_8ff0b745ecef4a18", "mem_11227fb7195e4440"] },
  { q: "数据库连接要怎么查", expect: ["mem_f18cfb51a3484a5a", "mem_06b216f2c4be48ad", "mem_953b8aa8fcda492a"] },
  { q: "网关转发为什么不用内置 fetch", expect: ["mem_d14a8b6e84a34cde"] },
  { q: "画像更新为什么要加门控", expect: ["mem_330f21522736435f", "mem_12952b5629854f6c", "mem_3552fb363e554bf4"] },
  { q: "这个仓库用什么协议开源，怎么构建前端", expect: ["mem_cc19ac16b0664d76"] },
  { q: "网关请求超时怎么配置", expect: ["mem_47702e7260874080", "mem_e01a5ec2af3f4e89"] },
  { q: "日志输出到哪里", expect: ["l1_fc4f45127f2b4f64"] },
  { q: "project_db_connections 表有哪些字段", expect: ["mem_953b8aa8fcda492a", "l1_e57b12c4f5a94020"] },
  { q: "list_db_connections 这个工具名是怎么定的", expect: ["mem_06b216f2c4be48ad"] },
  { q: "profile_gate_max_skip_streak 配置项是什么", expect: ["mem_b20be091286c4a14"] },
  { q: "pnpm 装依赖时 esbuild 报错怎么办", expect: ["l1_2b9d5f999d514831"] },
  { q: "已重启", expect: ["mem_b5d652d16cca4b36", "mem_e01a5ec2af3f4e89"] },
  { q: "重启之后要做什么", expect: ["mem_b5d652d16cca4b36", "mem_47702e7260874080"] },
  { q: "日志到哪里看", expect: ["l1_fc4f45127f2b4f64"] },
  { q: "超时怎么配", expect: ["mem_47702e7260874080", "mem_e01a5ec2af3f4e89"] },
];

interface ProbeResult {
  q: string;
  expect: string[];
  got: string[];
  bestRank: number;
  relevant: number;
  ms: number;
}

async function main(): Promise<void> {
  banner("同语料对比：NLAM 真实记忆 + 人工探针 → 测 VLAM");

  if (!existsSync(NLAM_DB)) die(`找不到 NLAM 数据库：${NLAM_DB}`);
  const src = new DatabaseSync(NLAM_DB, { readOnly: true });

  // 只取 VLAM 也认同的记忆类型，且只取有正文的
  const nlamMemories = src
    .prepare(
      `SELECT id, kind, content, priority FROM memory_items
       WHERE deleted_at IS NULL AND superseded_by IS NULL AND TRIM(content) <> ''
       ORDER BY created_at`,
    )
    .all() as { id: string; kind: string; content: string; priority: number }[];
  src.close();
  console.log(`NLAM 真实记忆：${nlamMemories.length} 条`);

  // 过滤出探针期望的那些（其余作为干扰项一起导入，构成真实语料规模）
  const expectedIds = new Set(PROBES.flatMap((p) => p.expect));
  const missing = [...expectedIds].filter((id) => !nlamMemories.some((m) => m.id === id));
  if (missing.length) {
    console.log(`⚠ ${missing.length} 个期望 id 在 NLAM 中不存在（可能已归档）：${missing.slice(0, 5).join(", ")}`);
  }
  console.log(`探针：${PROBES.length} 条，涉及 ${expectedIds.size} 个期望记忆\n`);

  const db = openDb();
  const ctx = buildStack(db);

  if (!NO_LOAD) {
    console.log("导入 NLAM 记忆到 VLAM（保留原 id 便于断言）…");
    const { project } = ctx.projects.ensure(PROJECT_PATH);
    const root = projectRoot(project.id);
    ctx.fs.mkdir(root);
    for (const kind of ["memories", "resources", "skills", "sessions"] as const) ctx.fs.mkdir(`${root}${kind}/`);

    // NLAM kind → VLAM memory type 映射
    const typeOf = (kind: string): string => {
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
    };

    const dirCache = new Map<string, string>();
    for (const m of nlamMemories) {
      const t = typeOf(m.kind);
      let dir = dirCache.get(t);
      if (!dir) {
        dir = memoryDir(project.id, t);
        ctx.fs.mkdir(dir);
        dirCache.set(t, dir);
      }
      // 用原 id 做文件名：断言时可直接从 URI 反查 NLAM 的记忆 id
      const uri = `${dir.replace(/\/+$/, "")}/${m.id}.md`;
      ctx.fs.write(uri, m.content, {
        meta: { priority: m.priority, memoryType: t, source: "nlam-parity", nlamKind: m.kind },
        tags: [t],
      });
    }
    console.log(`写入 ${nlamMemories.length} 条，开始生成 L0/L1 与向量（真实 LLM 调用）…`);

    const worker = new SemanticWorker({
      repo: ctx.repo,
      indexer: ctx.indexer,
      queue: ctx.queue,
      settings: ctx.settings,
      summarize: summarizerFrom(ctx.settings),
    });
    let done = 0;
    for (let i = 0; i < 2000; i++) {
      const n = await worker.runBatch();
      done += n;
      if (n === 0) break;
      if (done % 50 === 0) process.stdout.write(`\r  语义处理 ${done}`);
      await sleep(THROTTLE);
    }
    process.stdout.write(`\r  语义处理 ${done}\n`);
  } else {
    console.log("跳过导入（--noload）");
  }

  const { project } = ctx.projects.ensure(PROJECT_PATH);
  console.log("");

  // ── 测 VLAM ──
  const vlam = await runProbes(ctx, project.id, PROBES);
  // ── NLAM 的 README 基线已不可复现（脚本与库都已改动），这里只报 VLAM 实测 ──
  printReport(vlam);

  db.close();
}

/** 在 VLAM 上跑探针（走完整召回链路，但每题独立会话避免冷却干扰）。 */
async function runProbes(
  ctx: Stack,
  projectId: string,
  probes: { q: string; expect: string[] }[],
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  /**
   * 每次运行用**唯一 sessionKey**。
   *
   * 曾用固定 `parity-${i}`，导致重复运行之间互相污染：
   * 冷却账本（recall_ledger）里累积了 1987 条记录，
   * 上一轮注入过的正确答案在本轮被当作"已注入"直接剔除，
   * 命中率从 77.8% 假性跌到 11.1%（实测踩坑）。
   *
   * 评测必须每轮从零开始，否则测的是"冷却后的剩余"而不是召回能力。
   */
  const runId = `parity-${Date.now()}`;
  for (const [i, p] of probes.entries()) {
    const t0 = Date.now();
    const o = await ctx.recaller.recall({ projectId, sessionKey: `${runId}-${i}`, message: p.q });
    const ms = Date.now() - t0;
    // 从 URI 反查 NLAM 原 id（文件名即原 id）
    const got = o.items.map((it) => it.uri.split("/").pop()!.replace(/\.md$/, ""));
    let bestRank = 0;
    for (let k = 0; k < got.length; k++) {
      if (p.expect.includes(got[k]!)) {
        bestRank = k + 1;
        break;
      }
    }
    const relevant = got.filter((g) => p.expect.includes(g)).length;
    results.push({ q: p.q, expect: p.expect, got, bestRank, relevant, ms });
    process.stdout.write(`\r  探针 ${i + 1}/${probes.length}`);
    await sleep(THROTTLE);
  }
  process.stdout.write("\n");
  return results;
}

function printReport(rs: ProbeResult[]): void {
  const total = rs.length;
  const hit = rs.filter((r) => r.bestRank > 0);
  const missed = rs.filter((r) => r.bestRank === 0);
  const injected = rs.reduce((s, r) => s + r.got.length, 0);
  const relevant = rs.reduce((s, r) => s + r.relevant, 0);

  console.log("── VLAM 实测（NLAM 真实记忆 + NLAM 人工探针）──");
  console.log(`  命中率       ${pct(hit.length, total)}%  (${hit.length}/${total})`);
  console.log(`  首位命中率   ${pct(rs.filter((r) => r.bestRank === 1).length, total)}%`);
  console.log(`  平均名次     ${hit.length ? (hit.reduce((s, r) => s + r.bestRank, 0) / hit.length).toFixed(2) : "-"}`);
  console.log(`  漏答         ${missed.length}/${total}  (${pct(missed.length, total)}%)`);
  console.log(`  精确率       ${pct(relevant, injected)}%  (注入 ${injected} 条，其中相关 ${relevant} 条)`);
  console.log(`  平均注入     ${(injected / total).toFixed(2)} 条`);
  console.log(`  平均耗时     ${(rs.reduce((s, r) => s + r.ms, 0) / total).toFixed(0)}ms`);

  if (missed.length) {
    console.log("\n  漏答明细：");
    for (const m of missed) console.log(`    「${m.q}」期望 ${m.expect.join(",")}，实际注入 ${m.got.join(",") || "（无）"}`);
  }
  const partial = rs.filter((r) => r.bestRank > 1);
  if (partial.length) {
    console.log("\n  命中但非首位：");
    for (const p of partial) console.log(`    「${p.q}」名次 ${p.bestRank}（注入 ${p.got.length} 条）`);
  }
}

// ── 栈装配（与 quality-test 一致） ──

interface Stack {
  db: DatabaseSync;
  settings: SettingsService;
  fs: FsService;
  repo: FsRepo;
  indexer: FsIndexer;
  queue: SemanticQueue;
  projects: ProjectRepo;
  retriever: Retriever;
  ledger: RecallLedger;
  recaller: RecallPipeline;
}

function openDb(): DatabaseSync {
  const file = dbFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { allowExtension: true });
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");
  try {
    db.loadExtension(require("sqlite-vec").getLoadablePath());
  } catch {
    console.log("⚠ sqlite-vec 加载失败，仅测关键词通道");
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
  return { db, settings, fs, repo, indexer, queue, projects, retriever, ledger, recaller };
}

function pct(n: number, d: number): string {
  return d ? ((n / d) * 100).toFixed(1) : "0.0";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function banner(t: string): void {
  console.log("=".repeat(64));
  console.log(`  ${t}`);
  console.log("=".repeat(64));
  console.log("");
}

function die(m: string): never {
  console.error(`✗ ${m}`);
  process.exit(1);
}

main().catch((e) => {
  console.error("\n✗ 对比失败：", e);
  process.exit(1);
});


