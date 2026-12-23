/**
 * sim-real.ts —— 真实使用场景仿真（HTTP 全链路）。
 *
 * 与 quality-test.ts 的分工：
 *   quality-test.ts 进程内直连 DB，测的是「算法本身」；
 *   本脚本通过真实 HTTP 与运行中的服务交互，测的是「整个服务的工作效果」——
 *   从 MCP 工具面写入、经语义队列生成 L0/L1+向量、真实 API 召回、
 *   真实网关注入与转发，到会话提交归档与记忆提取，一路走到黑。
 *
 * 数据装载走 /internal/tools/write（MCP 工具的后端入口），
 * 召回评测走 /api/diagnostics/recall（真实 API 层），
 * 端到端走 /v1/chat/completions（真实网关），
 * 提交闭环走 /api/sessions/:sessionKey/commit（两阶段提交）。
 *
 * 用法（服务必须先运行在 http://127.0.0.1:8790）：
 *   node --import tsx scripts/sim-real.ts                 # 全量
 *   node --import tsx scripts/sim-real.ts --reset         # 先清理仿真项目再跑
 *   node --import tsx scripts/sim-real.ts --themes=3      # 小规模快跑
 *   node --import tsx scripts/sim-real.ts --only=recall    # 只跑召回评测（跳过端到端）
 *   VLAM_URL=http://localhost:8799 node --import tsx scripts/sim-real.ts
 *
 * 判分复用 fixtures/scorer.ts 的确定性集合运算（不含 LLM 判定），
 * 语料复用 fixtures/corpus.ts 的 ground truth。
 */

import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { buildCorpus, corpusStats } from "./fixtures/corpus.js";
import { logsDir } from "../src/infra/paths.js";
import {
  aggregate,
  aggregateByDifficulty,
  failures,
  scoreQuestion,
  type Aggregate,
  type QuestionResult,
} from "./fixtures/scorer.js";

// ── 参数解析 ──
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);

const BASE = process.env.VLAM_URL ?? "http://127.0.0.1:8790";
const PROJECT_PATH = opt("project") ?? "E:/Code/vlam-sim/acme-pay";
const THEMES = Number(opt("themes") ?? "99");
const RESET = flag("reset");
const ONLY = opt("only") ?? "all"; // all | recall | e2e
const THROTTLE_MS = Number(opt("throttle") ?? "300");
/** 语义队列就绪超时（毫秒）：首次装载每条记忆要 2 次摘要 + 1 次 embedding。 */
const SEMANTIC_TIMEOUT_MS = Number(opt("semantic-timeout") ?? "300000");

// ── 通用 ──

interface HttpResult {
  status: number;
  json: any;
}

async function http(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
  }).catch((e) => {
    throw new Error(`请求失败 ${path}：${String(e)}`);
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function throttle(): Promise<void> {
  return THROTTLE_MS > 0 ? sleep(THROTTLE_MS) : Promise.resolve();
}

function banner(title: string): void {
  console.log("=".repeat(64));
  console.log(`  ${title}`);
  console.log("=".repeat(64));
}

/** 从 URI 反查记忆 key（ground truth 判定用）。 */
function reverseMap(uriByKey: Map<string, string>): Map<string, string> {
  const m = new Map<string, string>();
  for (const [k, uri] of uriByKey) m.set(uri, k);
  return m;
}

// ── 阶段 0：造项目 ──

async function resetProject(path: string): Promise<void> {
  // 先找 path 匹配的项目（/api/projects 返回含 path），软删它们。
  const { json } = await http("/api/projects");
  const projects = json?.projects ?? [];
  const norm = `/${String(path).trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "")}`;
  // 用根的规范化比较，路径可能在项目列表里是全小写
  const lower = path.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  for (const p of projects) {
    const pnorm = String(p.path ?? "").replace(/\/+$/, "");
    if (pnorm === lower) {
      const r = await http(`/api/projects/${p.id}`, { method: "DELETE" });
      console.log(`  · 已清理旧仿真项目 ${p.id}（${p.path}）→ removed=${r.json?.removed ?? "?"}`);
    }
  }
}

async function ensureProject(path: string): Promise<{ id: string; path: string; created: boolean }> {
  const { status, json } = await http("/api/projects", { method: "POST", body: { path } });
  if (status !== 200 || !json?.project) throw new Error(`登记项目失败：${JSON.stringify(json)}`);
  return { id: json.project.id, path: json.project.path, created: json.created === true };
}

// ── 阶段 1：装语料（走 MCP write 工具入口） ──

const SOUL = `你是 acme-pay 项目的开发助手。\n必须遵守：\n1. 涉及支付、退款、对账的代码改动先说明影响面。\n2. 端口与配置项改动要同步更新本项目的记忆。\n3. 回答用中文，保留英文术语原文。`;

const PROFILE = `acme-pay：一个支付收单服务，技术栈 Node.js + TypeScript。\n偏好：回复简洁分点；改动前先读相关记忆；不顺手修无关问题。`;

async function loadCorpusOverHttp(
  projectId: string,
  corpus: ReturnType<typeof buildCorpus>,
): Promise<Map<string, string>> {
  const uriByKey = new Map<string, string>();
  const root = `vlam://projects/${projectId}`;

  // 记忆：memories/{type}/{key}.md（key 命名，URI 可控，便于 ground truth 反查）
  let written = 0;
  for (const m of corpus.memories) {
    const uri = `${root}/memories/${m.type}/${m.key}.md`;
    const r = await http("/internal/tools/write", {
      method: "POST",
      body: { uri, content: m.content, tags: [m.type] },
    });
    if (r.status !== 200 || !r.json?.ok) throw new Error(`写入记忆失败 ${m.key}：${JSON.stringify(r.json)}`);
    uriByKey.set(m.key, uri);
    written++;
  }

  // 画像与灵魂（常驻注入，不参与检索）
  await http("/internal/tools/write", {
    method: "POST",
    body: { uri: `${root}/memories/profile.md`, content: PROFILE, tags: [] },
  });
  await http("/internal/tools/write", {
    method: "POST",
    body: { uri: `${root}/memories/soul.md`, content: SOUL, tags: [] },
  });

  console.log(`  · 写入 ${written} 条记忆 + profile/soul，等待语义队列生成 L0/L1+向量…`);
  return uriByKey;
}

// ── 阶段 2：等语义就绪 ──

async function waitSemanticReady(timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  let last = "";
  while (Date.now() - t0 < timeoutMs) {
    const { json } = await http("/internal/stats");
    const q = json?.data?.queue ?? {};
    const stats = `pending=${q.pending} running=${q.running} failed=${q.failed} vectors=${json?.data?.vectors ?? "?"}`;
    if (q.pending === 0 && q.running === 0) {
      if (last) console.log(`  ✓ 语义队列已就绪（${stats}）`);
      return true;
    }
    if (stats !== last) {
      last = stats;
      process.stdout.write(`\r  · 语义队列处理中：${stats}  `);
    }
    await sleep(2000);
  }
  console.log(`\n  ⚠ 语义队列超时未清空（${last}），继续跑但召回可能不全`);
  return false;
}

// ── 阶段 3：召回质量评测（走真实 diagnostics API） ──

async function runRecallEval(
  projectId: string,
  corpus: ReturnType<typeof buildCorpus>,
  uriByKey: Map<string, string>,
  onProgress: (done: number, total: number) => void,
): Promise<QuestionResult[]> {
  const reverse = reverseMap(uriByKey);
  const results: QuestionResult[] = [];
    // 每题独立会话：冷却影响要在多轮场景单独测，这里只测单轮召回质量。
    // 会话键带时间戳：冷却账本按 (projectId, sessionKey) 持久化到 DB，
    // 复用固定键会让上一轮注入过的 URI 被去重冷却全部跳过，命中率假性暴跌。
    const runTag = Date.now();
  for (const [i, q] of corpus.questions.entries()) {
    const t0 = Date.now();
    const { json } = await http("/api/diagnostics/recall", {
      method: "POST",
        body: { projectId, message: q.q, sessionKey: `sim-l2-${runTag}-${i}` },
    });
    const items: any[] = json?.items ?? [];
    const keys = items.map((it) => reverse.get(it.uri)).filter((k): k is string => !!k);
    const texts = items.map((it) => it.text ?? "");
    results.push(
      scoreQuestion(q, keys, texts, (json?.count ?? 0) === 0, json?.route ?? "error", Date.now() - t0),
    );
    onProgress(i + 1, corpus.questions.length);
    await throttle();
  }
  console.log("");
  return results;
}

// ── 阶段 4：端到端 + 提交闭环 ──

interface E2eResult {
  ok: boolean;
  answers: string[];
  commit: { ok: boolean; status?: string; archived?: boolean; diffAdds?: number; diffUpdates?: number; error?: string };
  notes: string[];
}

async function runE2e(projectId: string): Promise<E2eResult> {
  const notes: string[] = [];
  const sessionId = `sim-e2e-${Date.now()}`;
  const answers: string[] = [];

  // 多轮对话走网关：每轮全量重传历史是 OpenAI 协议的真实姿势，
  // 但这里为贴近"首条 user 稳定决定 sessionKey"，首条保持不变。
  const turns = [
    "我们支付回调服务对账跑批的脚本名是什么？",
    "回调监听端口改到 9001 了，帮我记住这个变更。",
    "再说一遍端口是多少？",
  ];
  for (const msg of turns) {
    const { json } = await http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-project-path": "E:/Code/vlam-sim/acme-pay", "x-session-id": sessionId },
      body: {
        model: "ignored",
        stream: false,
        messages: [
          { role: "system", content: "你是 acme-pay 的测试助手，回答简短。" },
          { role: "user", content: msg },
        ],
      },
      timeoutMs: 300_000,
    });
    const answer = json?.choices?.[0]?.message?.content ?? "";
    answers.push(answer || "（空回复）");
    await throttle();
  }

  // 迎合作者：首个 user 文本决定派生 sessionKey 的机制。
  // 手动提交（刚修复的 skipped/commit 端点在这里接受验收）。
  const commit = await http(`/api/sessions/${sessionId}/commit?projectId=${projectId}`, { method: "POST", timeoutMs: 300_000 });
  const j = commit.json ?? {};
  const completed = j.completed ?? {};
  const e2eOk = j.ok === true && completed?.status === "completed";

  // 回读会话确认归档
  let archived = false;
  { const s = await http(`/api/sessions?projectId=${projectId}`);
    const row = (s.json?.sessions ?? []).find((x: any) => x.sessionKey === sessionId);
    archived = row?.archived === true;
    if (j.ok === true && !row) notes.push("提交返回 ok 但会话列表未找到该会话（可能 header sessionId 与派生键不一致）");
  }

  const diff = completed?.diff ?? {};
  const summary = diff?.summary ?? {};

  return {
    ok: e2eOk,
    answers,
    commit: {
      ok: j.ok === true,
      status: completed?.status ?? j.status ?? "unknown",
      archived,
      diffAdds: summary.totalAdds ?? 0,
      diffUpdates: summary.totalUpdates ?? 0,
      error: j.error ?? completed?.error,
    },
    notes,
  };
}

// ── 报告 ──

function writeReport(
  agg: Aggregate,
  byDiff: Record<string, Aggregate>,
  results: QuestionResult[],
  e2e: E2eResult | null,
  meta: { projectId: string; projectPath: string; corpus: ReturnType<typeof corpusStats>; elapsedMs: number },
): string {
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `sim-report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);

  const fails = failures(results);
  const lines: string[] = [
    "# VLAM 真实使用场景仿真报告",
    "",
    `生成时间：${new Date().toLocaleString("zh-CN")}`,
    `服务：${BASE}（projectId=${meta.projectId}）`,
    `项目路径：${meta.projectPath}`,
    `语料：${meta.corpus.memories} 条记忆 / ${meta.corpus.questions} 个提问 / ${meta.corpus.distractorGroups} 个干扰组`,
    `总耗时：${(meta.elapsedMs / 1000).toFixed(1)}s`,
    "",
    "## 召回质量（真实 /api/diagnostics/recall）",
    "",
    `- 命中率 **${agg.hitRate}%**（Top1 ${agg.top1Rate}% / Top3 ${agg.top3Rate}%），平均名次 ${agg.avgRank}`,
    `- 漏答 ${agg.missed}/${agg.shouldHit}（${agg.missRate}%）　精确率 ${agg.precision}%　干扰率 ${agg.distractorRate}%`,
    `- 跳过正确率 ${agg.skipCorrectRate}%（误注入 ${agg.falseInjects}/${agg.shouldSkip}）　平均注入 ${agg.avgInjected} 条　平均耗时 ${agg.avgMs}ms`,
    "",
    "| 难度 | 题数 | 命中率 | 漏答 | 精确率 | 干扰率 | 平均名次 |",
    "|---|---|---|---|---|---|---|",
    ...Object.entries(byDiff).map(
      ([d, a]) => `| ${d} | ${a.total} | ${a.hitRate}% | ${a.missed} | ${a.precision}% | ${a.distractorRate}% | ${a.avgRank} |`,
    ),
    "",
  ];

  if (e2e) {
    lines.push("## 端到端 + 提交闭环（真实网关）", "");
    lines.push(`- 网关 + 提交 + 归档：**${e2e.ok ? "✓ 通过" : "✗ 未通过"}**`);
    lines.push(`- 提交状态：${e2e.commit.status}；归档标记：${e2e.commit.archived ? "是" : "否"}`);
    lines.push(
      `- 记忆提取：新增 ${e2e.commit.diffAdds} 条 / 更新 ${e2e.commit.diffUpdates} 条` +
        (e2e.commit.error ? `；错误：${e2e.commit.error}` : ""),
    );
    lines.push("", "网关回答：");
    e2e.answers.forEach((a, i) => lines.push(`${i + 1}. ${a}`));
    for (const n of e2e.notes) lines.push(`> ${n}`);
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

  lines.push("", "## 全部结果（供人工抽查）", "");
  for (const r of results) {
    lines.push(
      `- [${r.difficulty}] ${r.q} → 期望 ${r.expect.join(",") || "跳过"}；实际 ${r.got.join(",") || "无"}（route=${r.route}，${r.ms}ms）`,
    );
  }

  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

function printAgg(agg: Aggregate, byDiff: Record<string, Aggregate>): void {
  console.log(
    `  命中率 ${agg.hitRate}%  (Top1 ${agg.top1Rate}% / Top3 ${agg.top3Rate}%)  平均名次 ${agg.avgRank}`,
  );
  console.log(
    `  漏答 ${agg.missed}/${agg.shouldHit} (${agg.missRate}%)   精确率 ${agg.precision}%   干扰率 ${agg.distractorRate}%`,
  );
  console.log(
    `  跳过正确率 ${agg.skipCorrectRate}% (误注入 ${agg.falseInjects}/${agg.shouldSkip})   平均注入 ${agg.avgInjected} 条   平均耗时 ${agg.avgMs}ms`,
  );
  for (const [d, a] of Object.entries(byDiff)) {
    console.log(
      `    ${d.padEnd(11)} 命中 ${String(a.hitRate).padStart(5)}%  漏答 ${String(a.missed).padStart(2)}  精确 ${String(a.precision).padStart(5)}%  名次 ${a.avgRank}`,
    );
  }
}

// ── 主流程 ──

async function main(): Promise<void> {
  banner("VLAM 真实使用场景仿真（HTTP 全链路）");
  const t0 = Date.now();
  console.log(`服务：${BASE}`);
  console.log(`项目：${PROJECT_PATH}`);
  console.log(`范围：${ONLY}　throttle=${THROTTLE_MS}ms\n`);

  // 阶段 0：项目
  if (RESET) await resetProject(PROJECT_PATH);
  const project = await ensureProject(PROJECT_PATH);
  console.log(`✓ 项目就绪：${project.id}（${project.path}）${project.created ? "（新建）" : "（复用）"}\n`);

  // 阶段 1 + 2：语料 + 语义
  const corpus = buildCorpus(PROJECT_PATH, THEMES);
  const stats = corpusStats(corpus);
  console.log(
    `语料：${stats.memories} 条记忆 / ${stats.questions} 个提问 / ${stats.distractorGroups} 个干扰组（难度 ${Object.entries(stats.byDifficulty).map(([k, v]) => `${k}=${v}`).join("  ")}）`,
  );
  const uriByKey = await loadCorpusOverHttp(project.id, corpus);
  await waitSemanticReady(SEMANTIC_TIMEOUT_MS);
  console.log("");

  let results: QuestionResult[] = [];
  let agg: Aggregate | null = null;
  let byDiff: Record<string, Aggregate> = {};
  let e2e: E2eResult | null = null;

  // 阶段 3：召回质量
  if (ONLY === "all" || ONLY === "recall") {
    banner("阶段 3：召回质量（真实 /api/diagnostics/recall）");
    results = await runRecallEval(project.id, corpus, uriByKey, (done, total) => {
      if (done % 5 === 0 || done === total) process.stdout.write(`\r  进度 ${done}/${total}`);
    });
    agg = aggregate(results);
    byDiff = aggregateByDifficulty(results);
    printAgg(agg, byDiff);
    console.log("");
  }

  // 阶段 4：端到端 + 提交闭环
  if (ONLY === "all" || ONLY === "e2e") {
    banner("阶段 4：端到端 + 提交闭环（真实网关 + 提交端点）");
    e2e = await runE2e(project.id);
    if (e2e.ok) {
      console.log(`  ✓ 网关转发 + 提交 + 归档通过（status=${e2e.commit.status}）`);
    } else {
      console.log(`  ✗ 端到端未通过（status=${e2e.commit.status}${e2e.commit.error ? `，${e2e.commit.error}` : ""}）`);
    }
    console.log(`  提取：新增 ${e2e.commit.diffAdds} / 更新 ${e2e.commit.diffUpdates}`);
    e2e.answers.forEach((a, i) => console.log(`  回答${i + 1}：${a.slice(0, 100)}`));
    for (const n of e2e.notes) console.log(`  ⚠ ${n}`);
    console.log("");
  }

  // 报告
  const reportPath = writeReport(agg ?? { hitRate: 0, top1Rate: 0, top3Rate: 0, avgRank: 0, missed: 0, shouldHit: 0, missRate: 0, precision: 0, distractorRate: 0, skipCorrectRate: 0, falseInjects: 0, shouldSkip: 0, avgInjected: 0, avgMs: 0, total: 0 }, byDiff, results, e2e, {
    projectId: project.id,
    projectPath: project.path,
    corpus: stats,
    elapsedMs: Date.now() - t0,
  });
  console.log(`\n✓ 报告已写入：${reportPath}`);
}

main().catch((err) => {
  console.error("\n✗ 仿真失败：", err);
  process.exit(1);
});