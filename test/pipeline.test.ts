import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openMemoryDb } from "../src/db/client.js";
import { ensureFtsTable } from "../src/db/fts.js";
import { runMigrations } from "../src/db/migrate.js";
import { FsRepo } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SemanticQueue } from "../src/db/semantic-queue.js";
import { FsService } from "../src/fs/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { SettingsService } from "../src/settings/service.js";
import { getSettingDef } from "../src/settings/registry.js";
import { Retriever } from "../src/retrieve/retriever.js";
import { RecallLedger } from "../src/retrieve/ledger.js";
import { RecallPipeline } from "../src/memory/recall.js";
import { ProfileRefiner } from "../src/memory/profile-refiner.js";
import { InjectionRepo } from "../src/gateway/injections.js";
import { looksLikeMetaRequest } from "../src/utils/client-noise.js";
import type { LlmFn, MemoryDiff } from "../src/memory/extractor.js";
import { ProjectRepo } from "../src/projects/repo.js";
import { SemanticWorker } from "../src/extract/semantic-worker.js";
import { assemble, QUOTA_PRESETS, estimateTokens, bucketOf, type Tier } from "../src/assemble/assembler.js";
import { shrinkToBudget } from "../src/memory/recall.js";
import { arbitrate, parseArbiterResponse } from "../src/assemble/arbiter.js";
import { rerankEntries } from "../src/assemble/rerank.js";
import { pointwiseRerank } from "../src/assemble/pointwise.js";
import { parseQueryPlan, planQueries } from "../src/retrieve/intent.js";
import { programmaticSummary, truncate, cleanSummary, isDegenerateAbstract, pickAbstract, type SummarizeFn } from "../src/extract/summary.js";
import { isTransientSummaryError } from "../src/extract/semantic-worker.js";
import { parseArbiterResponse as _parseArb } from "../src/assemble/arbiter.js";
import type { Hit } from "../src/retrieve/retriever.js";
import type { FsNode } from "../src/fs/repo.js";

/** 搭一套内存栈（无 LLM、无向量，纯关键词链路）。 */
function makeStack(opts: { persistInjections?: boolean } = {}) {
  const h = openMemoryDb();
  runMigrations(h.raw);
  if (h.fts5Available) ensureFtsTable(h.raw);

  const models = new ModelRepo(h.raw);
  const settings = new SettingsService(h.raw, models);
  settings.init();

  const repo = new FsRepo(h.raw);
  const indexer = new FsIndexer(h.raw, repo, h.fts5Available, false);
  const queue = new SemanticQueue(h.raw);
  const fs = new FsService(repo, indexer, queue, settings);
  const projects = new ProjectRepo(h.raw);
  const retriever = new Retriever(repo, indexer, settings);
  const ledger = new RecallLedger(h.raw);
  const semantic = new SemanticWorker({ repo, indexer, queue, settings, summarize: null });
  const injections = opts.persistInjections ? new InjectionRepo(h.raw) : undefined;

  const { project } = projects.ensure("E:/test/demo");
  fs.mkdir(`vlam://projects/${project.id}/memories/`);

  /** 每次新建一个 pipeline 实例（模拟进程重启：内存缓存清空、DB 记录仍在）。 */
  const makeRecaller = () =>
    new RecallPipeline({
      settings,
      projects,
      fs,
      retriever,
      ledger,
      injections,
      planner: null,
      arbiter: null,
    });
  const recaller = makeRecaller();

  return {
    h,
    db: h.raw,
    settings,
    repo,
    indexer,
    queue,
    fs,
    projects,
    retriever,
    ledger,
    injections,
    semantic,
    project,
    recaller,
    makeRecaller,
  };
}

describe("装配器", () => {
  const makeHit = (uri: string, bucketContent: string, score: number): Hit => {
    const node = {
      uri,
      projectId: "p",
      parentUri: "",
      name: uri.split("/").pop()!,
      isDir: false,
      contextType: "memory",
      memoryType: "preferences",
      body: bucketContent,
      abstract: bucketContent.slice(0, 40),
      overview: bucketContent.slice(0, 120),
      tags: [],
      meta: {},
      size: bucketContent.length,
      contentHash: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    } as FsNode;
    return { node, score, source: "both", sim: 0.6 };
  };

  it("估算 token：CJK 按 1.5，其余按 4 字符", () => {
    expect(estimateTokens("你好")).toBe(3);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("")).toBe(0);
  });

  it("桶归属映射", () => {
    const node = { contextType: "resource", memoryType: null } as FsNode;
    expect(bucketOf(node)).toBe("resources");
    const skillNode = { contextType: "skill", memoryType: null } as FsNode;
    expect(bucketOf(skillNode)).toBe("skills");
    const eventNode = { contextType: "memory", memoryType: "events" } as FsNode;
    expect(bucketOf(eventNode)).toBe("events");
  });

  it("预算约束生效：超预算的候选被丢弃", () => {
    const long = "很长的内容".repeat(500);
    const hits = Array.from({ length: 10 }, (_, i) => makeHit(`vlam://projects/p/memories/${i}.md`, long, 1 - i * 0.01));
    const r = assemble({
      maxTokens: 200,
      quotas: { ...QUOTA_PRESETS.coding, preferences: 10 },
      candidates: hits,
      detail: "abstract",
    });
    expect(r.stats.usedTokens).toBeLessThanOrEqual(200);
    // 每条 abstract 都很长，超过 per-entry cap（200/10*2=40），因此全被丢弃或降为 uri 档
    expect(r.entries.every((e) => e.tier === "uri" || e.tokens <= 200)).toBe(true);
  });

  it("超 cap 的条目降为 uri 档而不是塞进预算", () => {
    const long = "很长内容".repeat(200);
    const hits = Array.from({ length: 5 }, (_, i) => makeHit(`vlam://projects/p/memories/${i}.md`, long, 1 - i * 0.01));
    const r = assemble({
      maxTokens: 600,
      quotas: { ...QUOTA_PRESETS.coding, preferences: 5 },
      candidates: hits,
      detail: "abstract",
    });
    expect(r.stats.usedTokens).toBeLessThanOrEqual(600);
    expect(r.entries.length).toBeLessThanOrEqual(5);
  });

  it("配额约束生效：同类超配额不再进入", () => {
    const hits = Array.from({ length: 6 }, (_, i) => makeHit(`vlam://projects/p/memories/${i}.md`, `短内容${i}`, 1 - i * 0.01));
    const r = assemble({
      maxTokens: 10000,
      quotas: { ...QUOTA_PRESETS.coding, preferences: 2 },
      candidates: hits,
      detail: "abstract",
    });
    expect(r.entries.length).toBe(2);
  });

  it("超 cap 的单条降档而不是截断", () => {
    const huge = "巨大正文".repeat(2000);
    const hits = [makeHit("vlam://projects/p/memories/big.md", huge, 1)];
    const r = assemble({ maxTokens: 400, quotas: { ...QUOTA_PRESETS.coding, preferences: 5 }, candidates: hits, detail: "full" });
    // full 放不下 → 降到 overview/abstract，绝不出现半句
    expect(r.entries.length).toBe(1);
    expect(["abstract", "overview"]).toContain(r.entries[0]!.tier);
    expect(r.entries[0]!.text).not.toContain("截断");
  });

  it("渲染输出带 uri 与档位", () => {
    const hits = [makeHit("vlam://projects/p/memories/a.md", "内容A", 1)];
    const r = assemble({ maxTokens: 500, quotas: QUOTA_PRESETS.coding, candidates: hits, detail: "abstract" });
    expect(r.rendered).toContain("<recalled>");
    expect(r.rendered).toContain('uri="vlam://projects/p/memories/a.md"');
    expect(r.rendered).toContain(`detail="${r.entries[0]!.tier}"`);
  });

  /** 带 meta.priority 的候选（记忆条目才写该字段）。 */
  const makePrioritisedHit = (uri: string, score: number, priority?: number): Hit => {
    const h = makeHit(uri, `内容-${uri.slice(-6)}`, score);
    if (priority !== undefined) h.node = { ...h.node, meta: { priority } };
    return h;
  };

  it("priority 下限只过滤显式带 priority 的节点", () => {
    const hits = [
      makePrioritisedHit("vlam://projects/p/memories/hi.md", 1, 90),
      makePrioritisedHit("vlam://projects/p/memories/lo.md", 0.9, 30),
      makePrioritisedHit("vlam://projects/p/memories/none.md", 0.8),
    ];
    const r = assemble({
      maxTokens: 10000,
      quotas: { ...QUOTA_PRESETS.coding, preferences: 10 },
      candidates: hits,
      detail: "abstract",
      priorityFloor: 50,
    });
    const uris = r.entries.map((e) => e.uri);
    expect(uris).toContain("vlam://projects/p/memories/hi.md");
    expect(uris).not.toContain("vlam://projects/p/memories/lo.md");
    // 未标注 = 未参与打分，不能当成低价值误杀（资源/技能走这条）
    expect(uris).toContain("vlam://projects/p/memories/none.md");
  });

  /** 装配结果的 URI 序列（只留文件名，便于断言顺序）。 */
  const urisOf = (r: { entries: { uri: string }[] }) => r.entries.map((e) => e.uri.split("/").pop());
  const baseOpts = (candidates: Hit[]) => ({
    maxTokens: 10000,
    quotas: { ...QUOTA_PRESETS.coding, preferences: 10 },
    candidates,
    detail: "abstract" as const,
  });

  it("偏置强度就是名次挪动数：weight=15 时末位升到第 1", () => {
    // 分数刻意做成几乎无差的窄带（RRF 前几名就是这种形状）
    const hits = Array.from({ length: 8 }, (_, i) =>
      makePrioritisedHit(`vlam://projects/p/memories/${i}.md`, 1 - i * 0.001, i === 7 ? 100 : 0),
    );
    expect(assemble(baseOpts(hits)).entries[0]!.uri).toBe("vlam://projects/p/memories/0.md");
    // 满分差 × weight=15 → 允许挪 15 个名次，末位（第 8 名）因此直接上位
    expect(assemble({ ...baseOpts(hits), priorityWeight: 15 }).entries[0]!.uri).toBe("vlam://projects/p/memories/7.md");
  });

  it("weight=2.5 时只挪 2 个名次，不接管排序", () => {
    const hits = Array.from({ length: 8 }, (_, i) =>
      makePrioritisedHit(`vlam://projects/p/memories/${i}.md`, 1 - i * 0.001, i === 7 ? 100 : 0),
    );
    const r = assemble({ ...baseOpts(hits), priorityWeight: 2.5 });
    // 名次 7 − 2.5 = 4.5，落在 4 与 5 之间 → 排到第 6 位（下标 5）
    expect(urisOf(r)[5]).toBe("7.md");
    expect(r.entries[0]!.uri).toBe("vlam://projects/p/memories/0.md");
  });

  it("偏置只调顺序，不改变入选条数", () => {
    const hits = Array.from({ length: 8 }, (_, i) =>
      makePrioritisedHit(`vlam://projects/p/memories/${i}.md`, 1 - i * 0.001, i % 2 ? 20 : 90),
    );
    const off = assemble(baseOpts(hits));
    const on = assemble({ ...baseOpts(hits), priorityWeight: 15 });
    expect(on.entries.length).toBe(off.entries.length);
    // 偶数下标 priority=90（挪 13.5 名）、奇数 20（挪 3 名）→ 高优先整体前置，组内保持原序
    expect(urisOf(on)).toEqual(["0.md", "2.md", "4.md", "6.md", "1.md", "3.md", "5.md", "7.md"]);
  });

  it("priorityWeight=0 时顺序与不传完全一致", () => {
    const hits = Array.from({ length: 5 }, (_, i) =>
      makePrioritisedHit(`vlam://projects/p/memories/${i}.md`, 1 - i * 0.01, i * 20),
    );
    const a = assemble({ maxTokens: 10000, quotas: { ...QUOTA_PRESETS.coding, preferences: 10 }, candidates: hits, detail: "abstract" });
    const b = assemble({ maxTokens: 10000, quotas: { ...QUOTA_PRESETS.coding, preferences: 10 }, candidates: hits, detail: "abstract", priorityWeight: 0 });
    expect(b.entries.map((e) => e.uri)).toEqual(a.entries.map((e) => e.uri));
  });
});

describe("裁决器解析", () => {
  it("解析正常输出", () => {
    const raw = JSON.stringify({ keep: [{ uri: "vlam://projects/p/memories/a.md", bullet: "- 要点" }], reason: "相关" });
    const p = parseArbiterResponse(raw);
    expect(p?.keep).toHaveLength(1);
    expect(p?.reason).toBe("相关");
  });

  it("容忍 markdown 围栏", () => {
    const raw = "```json\n" + JSON.stringify({ keep: [], reason: "无关" }) + "\n```";
    expect(parseArbiterResponse(raw)?.keep).toHaveLength(0);
  });

  it("容忍 keep 为 uri 字符串数组", () => {
    const raw = JSON.stringify({ keep: ["vlam://projects/p/a.md"], reason: "" });
    expect(parseArbiterResponse(raw)?.keep[0]!.uri).toBe("vlam://projects/p/a.md");
  });

  it("过滤非 vlam URI（拒绝幻觉路径）", () => {
    const raw = JSON.stringify({ keep: [{ uri: "/etc/passwd", bullet: "x" }, { uri: "vlam://ok/a.md", bullet: "y" }] });
    const p = parseArbiterResponse(raw);
    expect(p?.keep).toHaveLength(1);
    expect(p?.keep[0]!.uri).toBe("vlam://ok/a.md");
  });

  it("无模型时保守全注入", async () => {
    const entries = [{ uri: "vlam://a/b.md", bucket: "preferences" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "x", tokens: 1, origin: "self" as const }];
    const r = await arbitrate({ query: "q", entries, maxBullets: 6, input: "x", timeoutMs: 100 }, null);
    expect(r.applied).toBe(false);
    expect(r.kept).toHaveLength(1);
    expect(r.status).toBe("skipped");
  });

  it("模型调用失败时保守全注入", async () => {
    const entries = [{ uri: "vlam://a/b.md", bucket: "preferences" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "x", tokens: 1, origin: "self" as const }];
    const r = await arbitrate(
      { query: "q", entries, maxBullets: 6, input: "x", timeoutMs: 100 },
      async () => {
        throw new Error("boom");
      },
    );
    expect(r.kept).toHaveLength(1);
    expect(r.applied).toBe(false);
  });

  it("判定全部无关时清空（多候选且分数接近）", async () => {
    // 两个候选分数接近 → 不存在"top1 显著领先"，尊重模型的空判断
    const entries = [
      { uri: "vlam://a/b.md", bucket: "preferences" as const, score: 1.0, sim: 0.65, tier: "abstract" as Tier, text: "x", tokens: 1, origin: "self" as const },
      { uri: "vlam://a/c.md", bucket: "preferences" as const, score: 0.9, sim: 0.60, tier: "abstract" as Tier, text: "y", tokens: 1, origin: "self" as const },
    ];
    const r = await arbitrate(
      { query: "q", entries, maxBullets: 6, input: "x", timeoutMs: 1000 },
      async () => JSON.stringify({ keep: [], reason: "与本问题无关" }),
    );
    expect(r.kept).toHaveLength(0);
    expect(r.applied).toBe(true);
  });


  it("保留其他条目但丢弃 top1 时救回 top1", async () => {
    const entries = [
      { uri: "vlam://a/top.md", bucket: "preferences" as const, score: 1.0, sim: 0.65, tier: "abstract" as Tier, text: "正确答案", tokens: 1, origin: "self" as const },
      { uri: "vlam://a/weak.md", bucket: "preferences" as const, score: 0.3, sim: 0.32, tier: "abstract" as Tier, text: "弱相关", tokens: 1, origin: "self" as const },
    ];
    const r = await arbitrate(
      { query: "q", entries, maxBullets: 6, input: "x", timeoutMs: 1000 },
      async () => JSON.stringify({ keep: [{ uri: "vlam://a/weak.md", bullet: "w" }], reason: "只留弱项" }),
    );
    expect(r.kept.some((e) => e.uri === "vlam://a/top.md")).toBe(true);
    expect(r.reason).toContain("安全网");
  });
});

describe("查询规划解析", () => {
  it("解析多查询并按 priority 排序", () => {
    const raw = JSON.stringify({
      reasoning: "需要记忆与资源",
      queries: [
        { query: "低优先", context_type: "resource", priority: 2 },
        { query: "高优先", context_type: "memory", priority: 5 },
      ],
    });
    const p = parseQueryPlan(raw, 5);
    expect(p?.queries[0]!.query).toBe("高优先");
    expect(p?.queries[1]!.query).toBe("低优先");
  });

  it("空数组视为无需检索", () => {
    const p = parseQueryPlan(JSON.stringify({ reasoning: "闲聊", queries: [] }), 5);
    expect(p?.queries).toHaveLength(0);
    expect(p?.status).toBe("empty");
  });

  it("非法 context_type 归一为 memory", () => {
    const p = parseQueryPlan(JSON.stringify({ queries: [{ query: "x", context_type: "unknown", priority: 3 }] }), 5);
    expect(p?.queries[0]!.contextType).toBe("memory");
  });

  it("超过上限截断", () => {
    const queries = Array.from({ length: 10 }, (_, i) => ({ query: `q${i}`, context_type: "memory", priority: 3 }));
    expect(parseQueryPlan(JSON.stringify({ queries }), 3)?.queries).toHaveLength(3);
  });

  it("无模型时透传原话", async () => {
    const p = await planQueries({ message: "混合检索怎么实现", timeoutMs: 100, maxQueries: 5 }, null);
    expect(p.status).toBe("passthrough");
    expect(p.queries[0]!.query).toBe("混合检索怎么实现");
  });
});

describe("摘要器", () => {
  const node = (body: string): FsNode =>
    ({
      uri: "vlam://projects/p/memories/a.md",
      projectId: "p",
      parentUri: "",
      name: "a.md",
      isDir: false,
      contextType: "memory",
      memoryType: "preferences",
      body,
      abstract: "",
      overview: "",
      tags: [],
      meta: {},
      size: body.length,
      contentHash: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    }) as FsNode;

  it("程序化摘要取首句", () => {
    const r = programmaticSummary({ node: node("第一句话。第二句话。"), abstractMaxChars: 256, overviewMaxChars: 4000, sampleLimit: 32 });
    expect(r.abstract).toBe("第一句话。");
  });

  it("truncate 停在标点不腰斩", () => {
    const t = truncate("一二三四五。六七八九十。", 8);
    expect(t.endsWith("。")).toBe(true);
    expect(t.length).toBeLessThanOrEqual(10);
  });

  it("cleanSummary 去围栏与前缀", () => {
    expect(cleanSummary("```\n摘要：内容\n```")).toBe("内容");
    expect(cleanSummary('"引号内容"')).toBe("引号内容");
  });

  it("目录摘要聚合子项", () => {
    const dirNode = { ...node(""), isDir: true, uri: "vlam://projects/p/memories/", name: "memories" } as FsNode;
    const children = [
      { ...node("偏好A内容。"), uri: "vlam://projects/p/memories/1.md", name: "1.md", abstract: "摘要1" } as FsNode,
      { ...node("偏好B内容。"), uri: "vlam://projects/p/memories/2.md", name: "2.md", abstract: "摘要2" } as FsNode,
    ];
    const r = programmaticSummary({ node: dirNode, children, abstractMaxChars: 256, overviewMaxChars: 4000, sampleLimit: 32 });
    expect(r.abstract).toContain("memories");
    expect(r.overview).toContain("摘要1");
  });
});

describe("端到端：写入 → 语义 → 检索 → 装配 → 召回", () => {
  it("写入的记忆能被召回，且路由与条目正确", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/preferences/style.md`, "用户偏好简洁分点的回复，不要长篇大论。");
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/db.md`, "项目数据库是 PostgreSQL，连接名 pg-main，端口 5432。");
    // 跑语义队列（无 LLM → 程序化摘要；无向量 → 仅关键词）
    await s.semantic.runBatch();

    const outcome = await s.recaller.recall({
      projectId: s.project.id,
      sessionKey: "sess-1",
      message: "项目用的什么数据库",
    });
    // 无向量时仍应通过关键词命中 db 那条
    expect(outcome.count).toBeGreaterThan(0);
    expect(outcome.items.some((i) => i.uri.includes("db.md"))).toBe(true);
    expect(outcome.route).toBe("hybrid");
    expect(outcome.block).toContain("<recalled>");
  });

  it("闲聊跳过检索", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/a.md`, "某条记忆");
    for (const msg of ["你好", "谢谢", "1+1", "好的"]) {
      const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: msg });
      expect(o.route).toBe("skipped_chat");
      expect(o.count).toBe(0);
    }
  });

    it("闲聊客套与求值算术也跳过（回归：注入噪音）", async () => {
      const s = makeStack();
      s.fs.write(`vlam://projects/${s.project.id}/memories/preferences/style.md`, "用户偏好简洁分点的回复。");
      await s.semantic.runBatch();
      for (const msg of ["谢谢，辛苦了", "多谢，麻烦了", "1+1 等于几", "2 乘 3 是多少"]) {
        const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: msg });
        expect(o.route, `「${msg}」应判为闲聊`).toBe("skipped_chat");
        expect(o.count).toBe(0);
      }
    });

    it("纯数字错误码/端口号不判闲聊（回归：502/8792 被误杀）", async () => {
      const s = makeStack();
      s.fs.write(`vlam://projects/${s.project.id}/memories/experiences/gw502.md`, "网关返回 502 说明上游不可达，先查 gateway_llm 配置。");
      await s.semantic.runBatch();
      // 纯数字（如错误码/端口）应正常检索，不能因为"看起来像算术"被判闲聊
      for (const msg of ["502", "8792", "404"]) {
        const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: msg });
        expect(o.route, `「${msg}」不应判为闲聊`).not.toBe("skipped_chat");
      }
    });

    it("会话归档与常驻注入文件不进入召回候选（回归：精确率被污染）", async () => {
      const s = makeStack();
      // 常驻注入文件：profile/soul
      s.fs.write(`vlam://projects/${s.project.id}/memories/profile.md`, "项目画像：偏好简洁。");
      s.fs.write(`vlam://projects/${s.project.id}/memories/soul.md`, "项目指令：先读记忆。");
      // 会话归档文件（仿提交产物）
      s.fs.write(
        `vlam://projects/${s.project.id}/sessions/abc/history/archive_001/messages.md`,
        "用户说谢谢，辛苦了。",
      );
      // 真正的知识记忆
      s.fs.write(`vlam://projects/${s.project.id}/memories/entities/port.md`, "网关监听端口 8792。");
      // 语义队列异步：循环跑完，确保 L0 摘要（retrieval_level_default=0 要求有 abstract）生成
      while (await s.semantic.runBatch()) {}

      const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: "网关端口" });
      const uris = o.items.map((i) => i.uri);
      expect(uris.some((u) => u.includes("port.md"))).toBe(true);
      expect(uris.some((u) => u.includes("profile.md"))).toBe(false);
      expect(uris.some((u) => u.includes("soul.md"))).toBe(false);
      expect(uris.some((u) => u.includes("messages.md"))).toBe(false);
    });

  it("空消息不注入", async () => {
    const s = makeStack();
    const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: "   " });
    expect(o.route).toBe("empty_query");
    expect(o.block).toBe("");
  });

  it("跨轮冷却：同一 URI 不在连续轮次重复注入", async () => {
    const s = makeStack();
    s.settings.set("recall_dedup_turns", "5");
    s.fs.write(`vlam://projects/${s.project.id}/memories/preferences/style.md`, "用户偏好简洁分点的回复风格，不要长篇大论。");
    s.fs.write(`vlam://projects/${s.project.id}/memories/preferences/lang.md`, "用户偏好用中文回复，技术术语保留英文原文。");
    await s.semantic.runBatch();

    const seen: string[] = [];
    for (let turn = 0; turn < 3; turn++) {
      // 每轮换措辞：同一句话会被当作「同一轮」复用整块结果（见 recall_turn_reuse），
      // 本例要测的是跨轮冷却，必须让每次成为独立的一轮。
      const o = await s.recaller.recall({
        projectId: s.project.id,
        sessionKey: "cool",
        message: ["回复风格偏好", "回复风格是什么样的", "关于回复风格的要求"][turn]!,
      });
      for (const item of o.items) {
        expect(seen, `第 ${turn + 1} 轮重复注入了 ${item.uri}`).not.toContain(item.uri);
        seen.push(item.uri);
      }
    }
    expect(seen.length).toBeGreaterThan(0);

    // 另一会话不受影响：冷却按 (项目, 会话) 隔离
    const other = await s.recaller.recall({ projectId: s.project.id, sessionKey: "other", message: "回复风格偏好" });
    expect(other.count).toBeGreaterThan(0);
  });

  it("版本位变化使缓存失效（新增记忆后候选增多）", async () => {
    const s = makeStack();
    const q = "网关超时配置";
    s.fs.write(`vlam://projects/${s.project.id}/memories/a.md`, "网关转发超时由 gateway_forward_timeout_minutes 控制。");
    await s.semantic.runBatch();
    const before = await s.recaller.recall({ projectId: s.project.id, sessionKey: "v1-a", message: q });

    s.fs.write(`vlam://projects/${s.project.id}/memories/b.md`, "网关超时默认 60 分钟，推理模型需要放宽超时。");
    await s.semantic.runBatch();
    const after = await s.recaller.recall({ projectId: s.project.id, sessionKey: "v1-b", message: q });
    expect(after.diag.candidates).toBeGreaterThanOrEqual(before.diag.candidates);
    expect(after.items.length).toBeGreaterThanOrEqual(1);
  });

  it("跨项目隔离：其他项目的记忆不出现", async () => {
    const s = makeStack();
    const { project: other } = s.projects.ensure("E:/test/other");
    s.fs.mkdir(`vlam://projects/${other.id}/memories/`);
    s.fs.write(`vlam://projects/${other.id}/memories/x.md`, "这是另一个项目的机密内容 alpha");
    s.fs.write(`vlam://projects/${s.project.id}/memories/y.md`, "这是本项目的 alpha 内容");
    await s.semantic.runBatch();

    const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: "alpha 内容" });
    const uris = o.items.map((i) => i.uri);
    expect(uris.some((u) => u.includes(s.project.id))).toBe(true);
    expect(uris.some((u) => u.includes(other.id))).toBe(false);
  });

  it("注入记录落库后，跨进程（新建 pipeline 实例）仍能复用同一块", async () => {
    const s = makeStack({ persistInjections: true });
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/port.md`, "网关监听端口 8790，配置项 listenPort。");
    await s.semantic.runBatch();
    const q = "网关监听哪个端口";

    const first = await s.recaller.recall({ projectId: s.project.id, sessionKey: "persist", message: q });
    expect(first.count).toBeGreaterThan(0);

    // 模拟进程重启：新的 pipeline 实例（内存缓存为空），但注入表还在
    const restarted = s.makeRecaller();
    const again = await restarted.recall({ projectId: s.project.id, sessionKey: "persist", message: q });
    expect(again.reused).toBe(true);
    expect(again.block).toBe(first.block);
  });

  it("注入记录随记忆变更失效（stamp 不一致即重新召回）", async () => {
    const s = makeStack({ persistInjections: true });
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/a.md`, "端口 8790 是网关默认监听端口。");
    await s.semantic.runBatch();
    const q = "端口配置";
    await s.recaller.recall({ projectId: s.project.id, sessionKey: "stale", message: q });

    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/b.md`, "端口占用用 netstat -ano 查 PID。");
    await s.semantic.runBatch();

    const restarted = s.makeRecaller();
    const after = await restarted.recall({ projectId: s.project.id, sessionKey: "stale", message: q });
    expect(after.reused).toBeUndefined();
  });

  it("整轮复用：同一条用户消息的重复请求复用注入块，不重复推进冷却", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/port.md`, "网关监听端口 8790，配置项 listenPort。");
    await s.semantic.runBatch();

    const q = "网关监听哪个端口";
    const first = await s.recaller.recall({ projectId: s.project.id, sessionKey: "loop", message: q });
    expect(first.count).toBeGreaterThan(0);
    expect(first.reused).toBeUndefined();

    const turnAfterFirst = s.ledger.currentTurn(s.project.id, "loop");
    const second = await s.recaller.recall({ projectId: s.project.id, sessionKey: "loop", message: q });
    expect(second.reused).toBe(true);
    // 注入块逐字节一致（消除工具循环内的注入抖动）
    expect(second.block).toBe(first.block);
    // 复用不推进轮次时钟：轮次 = 用户消息数，而不是 HTTP 请求数
    expect(s.ledger.currentTurn(s.project.id, "loop")).toBe(turnAfterFirst);
  });

  it("整轮复用：写入新记忆后版本位变化，缓存失效并重新召回", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/a.md`, "端口 8790 是网关默认监听端口。");
    await s.semantic.runBatch();
    const q = "端口配置";
    const first = await s.recaller.recall({ projectId: s.project.id, sessionKey: "v", message: q });

    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/b.md`, "端口占用时用 netstat -ano 查到 PID 再结束进程。");
    await s.semantic.runBatch();
    const after = await s.recaller.recall({ projectId: s.project.id, sessionKey: "v", message: q });
    expect(after.reused).toBeUndefined();
    expect(after.diag.candidates).toBeGreaterThanOrEqual(first.diag.candidates);
  });

  it("整轮复用可关闭（回到每请求重跑）", async () => {
    const s = makeStack();
    s.settings.set("recall_turn_reuse", "false");
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/a.md`, "端口 8790 是网关默认监听端口。");
    await s.semantic.runBatch();
    const q = "端口配置";
    await s.recaller.recall({ projectId: s.project.id, sessionKey: "off", message: q });
    const second = await s.recaller.recall({ projectId: s.project.id, sessionKey: "off", message: q });
    expect(second.reused).toBeUndefined();
    // 不复用时每次都是独立一轮，冷却会把上一轮的条目挡掉
    expect(s.ledger.currentTurn(s.project.id, "off")).toBe(2);
  });

  it("元请求跳过召回（回归：通知与上下文压缩占注入量 58%）", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/doc.md`, "NSMS 方案文档位于 Docs/工作日志20261224.md。");
    while (await s.semantic.runBatch()) {}

    const metas = [
      '<system_notification> Shell command "Detect junctions" has completed </system_notification>',
      "<tools_changed_notice> The model has been switched from gpt-6 to LAM. </tools_changed_notice>",
      "Some of the conversation history has been summarized to free up context.",
      "Please create a detailed summary of the conversation so far.",
      "The history is being compacted so moving forward, all conversation history will be removed",
    ];
    for (const msg of metas) {
      const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "meta", message: msg });
      expect(o.route, `「${msg.slice(0, 40)}」应判为元请求`).toBe("meta_request");
      expect(o.count).toBe(0);
      expect(o.block).toBe("");
    }

    // 开关关闭后走正常检索（证明闸门确实起作用）
    s.settings.set("recall_meta_request_skip", "false");
    const on = await s.recaller.recall({
      projectId: s.project.id,
      sessionKey: "meta2",
      message: "Some of the conversation history has been summarized. 工作日志文档在哪里",
    });
    expect(on.route).not.toBe("meta_request");
  });

  it("元请求规则：移植的客户端噪音特征命中，真实提问不误伤", () => {
    const hits = [
      "Some of the conversation history has been summarized to free up context.",
      "Please create a detailed summary of the conversation so far.",
      "You are now acting as a compaction engine for this AI coding assistant",
      "Generate a short 2-3 word name that describes this task",
      "Suggest 3-5 relevant follow-up questions or prompts that the user might naturally",
      "<system_notification> Shell command \"x\" has completed </system_notification>",
      "[System: Background process finished]",
      "A new session was started via /new or /reset",
      "请生成一份对话摘要",
    ];
    for (const t of hits) expect(looksLikeMetaRequest(t), `应判元请求: ${t.slice(0, 40)}`).toBe(true);

    // 真实开发提问：OV 在网关侧判 auxiliary 是对的，这里判「跳过召回」会漏答
    const misses = [
      "帮我写个 commit message",
      "给这个模块生成摘要函数",
      "总结一下这个项目的架构",
      "标题栏样式怎么改",
      "这个命令执行失败了，输出见附件",
      "Predict 3 个业务的库存模型怎么设计",
    ];
    for (const t of misses) expect(looksLikeMetaRequest(t), `不应判元请求: ${t}`).toBe(false);
  });

  it("真实用户消息不被元请求规则误伤", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/a.md`, "摘要队列重试策略见 semantic-queue.ts。");
    await s.semantic.runBatch();
    for (const msg of ["总结一下这个项目的架构", "帮我写一份变更说明", "通知模块怎么配置", "compaction 阈值是多少"]) {
      const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "real", message: msg });
      expect(o.route, `「${msg}」不应判为元请求`).not.toBe("meta_request");
    }
  });

  it("常驻画像目录不进入召回候选（回归：profile/ 子树重复注入）", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/profile/zzz-alpha.md`, "画像分片：alpha 特征描述。");
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/other.md`, "另一个也含 alpha 的实体条目。");
    while (await s.semantic.runBatch()) {}

    const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "prof", message: "alpha 特征" });
    const uris = o.items.map((i) => i.uri);
    expect(uris.some((u) => u.includes("/profile/"))).toBe(false);
  });

  it("补量检索不污染候选缓存：某会话冷却耗尽池子后，其他会话仍能取到条目", async () => {
    const s = makeStack();
    s.settings.set("recall_turn_reuse", "false");
    s.settings.set("recall_dedup_turns", "5");
    for (const [i, t] of ["端口 8790 说明", "端口 8791 说明", "端口 8792 说明"].entries()) {
      s.fs.write(`vlam://projects/${s.project.id}/memories/entities/p${i}.md`, `${t}，网关 listenPort 配置。`);
    }
    while (await s.semantic.runBatch()) {}

    const q = "端口 listenPort";
    // 同一会话连问足够多次，把全部条目推进冷却
    let last = { count: 1 } as { count: number };
    for (let i = 0; i < 6; i++) {
      last = await s.recaller.recall({ projectId: s.project.id, sessionKey: "drain", message: q });
    }
    expect(last.count).toBe(0); // 冷却已抽干，本轮不注入

    // 新会话不受该会话冷却影响：缓存键不含会话，补量结果也不得写入缓存
    const fresh = await s.recaller.recall({ projectId: s.project.id, sessionKey: "fresh", message: q });
    expect(fresh.count).toBeGreaterThan(0);
  });

  it("召回日志字段完整（可审计）", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/memories/a.md`, "关于端口 8792 的说明");
    await s.semantic.runBatch();
    const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: "端口是多少" });
    expect(o.timing.total).toBeGreaterThanOrEqual(0);
    expect(o.diag).toHaveProperty("candidates");
    expect(o.diag).toHaveProperty("planStatus");
    expect(o.diag).toHaveProperty("arbiterStatus");
  });
});

describe("摘要质量（回归：Markdown 标题不应作为 L0）", () => {
  const node = (body: string) =>
    ({
      uri: "vlam://projects/p/resources/doc.md",
      projectId: "p",
      parentUri: "",
      name: "doc.md",
      isDir: false,
      contextType: "resource",
      memoryType: null,
      body,
      abstract: "",
      overview: "",
      tags: [],
      meta: {},
      size: body.length,
      contentHash: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    }) as FsNode;

  it("跳过 # 标题，取正文首句", () => {
    const r = programmaticSummary({
      node: node("# 架构\n\nVLAM 由网关层、上下文层、索引层组成。"),
      abstractMaxChars: 256,
      overviewMaxChars: 4000,
      sampleLimit: 32,
    });
    expect(r.abstract).not.toBe("架构");
    expect(r.abstract).toContain("VLAM 由网关层");
  });

  it("多个标题也能找到正文", () => {
    const r = programmaticSummary({
      node: node("## 第一节\n\n### 小节\n\n真正的正文内容在这里。"),
      abstractMaxChars: 256,
      overviewMaxChars: 4000,
      sampleLimit: 32,
    });
    expect(r.abstract).toContain("真正的正文内容");
  });

  it("跳过列表符号", () => {
    const r = programmaticSummary({
      node: node("- 第一项要点内容。\n- 第二项。"),
      abstractMaxChars: 256,
      overviewMaxChars: 4000,
      sampleLimit: 32,
    });
    expect(r.abstract).toContain("第一项要点内容");
    expect(r.abstract).not.toMatch(/^-\s/);
  });
});

describe("语义队列重试与末次降级（回归：坏 L0 永久粘住）", () => {
  const makeRetryStack = (summarize: SummarizeFn) => {
    const h = openMemoryDb();
    runMigrations(h.raw);
    if (h.fts5Available) ensureFtsTable(h.raw);
    const models = new ModelRepo(h.raw);
    const settings = new SettingsService(h.raw, models);
    settings.init();
    const repo = new FsRepo(h.raw);
    const indexer = new FsIndexer(h.raw, repo, h.fts5Available, false);
    const queue = new SemanticQueue(h.raw);
    const fs = new FsService(repo, indexer, queue, settings);
    const projects = new ProjectRepo(h.raw);
    const { project } = projects.ensure("E:/test/retry");
    fs.mkdir(`vlam://projects/${project.id}/memories/`);
    const semantic = new SemanticWorker({ repo, indexer, queue, settings, summarize });
    return { repo, queue, fs, semantic, uri: `vlam://projects/${project.id}/memories/entities/a.md` };
  };
  const alwaysFail = (): Promise<string> => Promise.reject(new Error("fetch failed"));

  it("瞬时错误退回队列重试而不是就地降级", async () => {
    const s = makeRetryStack(alwaysFail);
    s.fs.write(s.uri, "WPF.Shell 是外壳类库，提供窗口基类与宿主桥接能力。");
    await s.semantic.runBatch();
    const st = s.queue.stats();
    expect(st.failed + st.pending + st.running).toBeGreaterThan(0);
    expect(s.repo.get(s.uri)?.abstract).toBe("");
  });

  it("最后一次尝试强制落地程序化摘要（不再抛错）", async () => {
    const s = makeRetryStack(alwaysFail);
    s.fs.write(s.uri, "WPF.Shell 是外壳类库，提供窗口基类与宿主桥接能力。");
    await s.semantic.processOne(s.uri, true);
    expect(s.repo.get(s.uri)?.abstract).toContain("WPF.Shell 是外壳类库");
  });

  it("永久错误（403 权限）直接降级，不占用重试次数", async () => {
    const s = makeRetryStack(() => Promise.reject(new Error('LLM 上游 403: {"error":{"message":"Access to model denied"}}')));
    s.fs.write(s.uri, "WPF.Shell 是外壳类库，提供窗口基类与宿主桥接能力。");
    await s.semantic.runBatch();
    expect(s.repo.get(s.uri)?.abstract).toContain("WPF.Shell 是外壳类库");
    expect(s.queue.stats().total).toBe(0);
  });
});

describe("L0 切句与质量闸门（回归：标识符点号被当成句子结束）", () => {
  const node = (body: string) =>
    ({
      uri: "vlam://projects/p/memories/entities/x.md",
      projectId: "p",
      parentUri: "",
      name: "x.md",
      isDir: false,
      contextType: "memory",
      memoryType: "entities",
      body,
      abstract: "",
      overview: "",
      tags: [],
      meta: {},
      size: body.length,
      contentHash: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    }) as FsNode;

  const sum = (body: string) =>
    programmaticSummary({ node: node(body), abstractMaxChars: 256, overviewMaxChars: 4000, sampleLimit: 32 }).abstract;

  it("英文标识符中的点号不再截断摘要", () => {
    expect(sum("WPF.Shell 项目位于 E:/TemplateCode/WPF.Shell，是 WPF 桌面外壳类库。"))
      .toBe("WPF.Shell 项目位于 E:/TemplateCode/WPF.Shell，是 WPF 桌面外壳类库。");
    expect(sum("TemplateWPF 与 TemplateWPF.Web 是配套模板项目，分别位于两个目录。"))
      .toBe("TemplateWPF 与 TemplateWPF.Web 是配套模板项目，分别位于两个目录。");
    expect(sum("SSH.NET 的 BaseClient.KeepAliveInterval 默认值为 InfiniteTimeSpan。"))
      .toBe("SSH.NET 的 BaseClient.KeepAliveInterval 默认值为 InfiniteTimeSpan。");
  });

  it("版本号与 URL 中的点号不截断", () => {
    expect(sum("相似度阈值 0.35，低于该值视为不相关条目。")).toContain("相似度阈值 0.35");
    expect(sum("服务挂在 http://127.0.0.1:8790/mcp 上，无状态。")).toContain("127.0.0.1:8790");
  });

  it("冒号不算停顿：标题式开头要连着内容一起留", () => {
    const a = sum("TemplateWPF 开发联调约定：在 TemplateWPF.Web 目录运行 npm run dev 启动前端 3000 端口");
    expect(a).toBe("TemplateWPF 开发联调约定：在 TemplateWPF.Web 目录运行 npm run dev 启动前端 3000 端口");
    expect(isDegenerateAbstract(a)).toBe(false);
  });

  it("标题行与首个内容句拼成一条 L0（主题与锚点都在）", () => {
    const a = sum("VLAM 的血缘与参考源（三个本地路径）：\nE:\\temp\\OpenViking 是 VLAM 的架构蓝本，已核实存在。");
    expect(a).toContain("血缘与参考源");
    expect(a).toContain("OpenViking");
    expect(a).not.toMatch(/[:：]$/);
  });

  it("路径与 key:value 中的冒号不再截断", () => {
    const b = sum("WPF.Shell.csproj（路径 E:/TemplateCode/WPF.Shell/WPF.Shell.csproj）是发布为 NuGet 包的组件，当前版本 4.0.0。");
    expect(b).not.toBe("WPF.Shell.csproj（路径 E:/TemplateCode/WPF.Shell/WPF.Shell.csproj）是 E");
    expect(isDegenerateAbstract(b)).toBe(false);
  });

  it("括号内的逗号不作为停顿，切在闭合括号之后", () => {
    const a = sum("VLAM 管理前端（frontend/，React + Semi UI）的菜单由 Common/MenuItems.jsx 单一数据源驱动（itemKey 稳定唯一，url 对应 react-router 路径），通用表格来自 Common/Component.jsx。");
    expect(a).toContain("MenuItems.jsx");
    // 不能切在括号内部（未闭合）
    expect((a.match(/（/g) ?? []).length).toBe((a.match(/）/g) ?? []).length);
    expect(isDegenerateAbstract(a)).toBe(false);
  });

  it("顿号并列项不被截断成单个名称", () => {
    const c = sum("E:/TemplateCode 中的 SfeWork.ConfigService、SfeWork.EntityFrameworkCore、SfeWork.Log 为同族 NuGet 类库组件");
    expect(c).not.toMatch(/SfeWork\.EntityFrame$/);
    expect(c).not.toBe("E:/TemplateCode 中的 SfeWork.ConfigService");
  });

  it("质量闸门拦住碎片、放过有内容的短句", () => {
    for (const junk of ["WPF.", "TemplateWPF.", "SSH.NET.", "T06:32:27.", "{", "VLAM 可调参数默认值：retrieval_score_threshold=0."]) {
      expect(isDegenerateAbstract(junk)).toBe(true);
    }
    expect(isDegenerateAbstract("第一句话。")).toBe(false);
    expect(isDegenerateAbstract("这条记录说明了 WAL 模式下的并发读行为。")).toBe(false);
  });

  it("pickAbstract 对时间戳正文返回空串（不产出碎片 L0）", () => {
    expect(pickAbstract("2026-12-21T06:32:27.702Z", 120)).toBe("");
    expect(pickAbstract("", 120)).toBe("");
  });

  it("瞬时错误判定：超时/断网重试，权限错误不重试", () => {
    expect(isTransientSummaryError(new Error("fetch failed"))).toBe(true);
    expect(isTransientSummaryError(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))).toBe(true);
    expect(isTransientSummaryError(new Error("LLM 上游 429: too many requests"))).toBe(true);
    expect(isTransientSummaryError(new Error('LLM 上游 403: {"error":{"message":"Access to model denied"}}'))).toBe(false);
    expect(isTransientSummaryError(new Error("LLM 上游 404: model not found"))).toBe(false);
  });
});

describe("检索默认排除目录（回归：中间层目录挤掉文件）", () => {
  it("目录不参与排名，只返回知识载体", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/resources/docs/a.md`, "VLAM 由网关层、上下文层、索引层组成。");
    await s.semantic.runBatch();
    const hits = await s.retriever.search("架构由哪几层组成", {
      targetUris: [`vlam://projects/${s.project.id}/resources/`],
      limit: 10,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => !h.node.isDir)).toBe(true);
    expect(hits[0]!.node.uri.endsWith("a.md")).toBe(true);
  });

  it("显式 includeDirs 时才返回目录", async () => {
    const s = makeStack();
    s.fs.write(`vlam://projects/${s.project.id}/resources/docs/a.md`, "架构说明内容。");
    await s.semantic.runBatch();
    const withDirs = await s.retriever.search("架构说明", {
      targetUris: [`vlam://projects/${s.project.id}/resources/`],
      limit: 10,
      includeDirs: true,
    });
    expect(withDirs.some((h) => h.node.isDir)).toBe(true);
  });
});

describe("裁决解析容错（回归：模型输出结构不稳定）", () => {
  it("标准结构", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: [{ uri: "vlam://a/b.md", bullet: "- x" }], reason: "r" }));
    expect(p?.keep).toHaveLength(1);
    expect(p?.keep[0]!.bullet).toBe("- x");
  });

  it("直接是数组", () => {
    const p = parseArbiterResponse(JSON.stringify([{ uri: "vlam://a/b.md", bullet: "y" }]));
    expect(p?.keep).toHaveLength(1);
    expect(p?.keep[0]!.uri).toBe("vlam://a/b.md");
  });

  it("keep 为 uri 字符串数组", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: ["vlam://a/b.md", "vlam://a/c.md"] }));
    expect(p?.keep).toHaveLength(2);
  });

  it("keep 是单个对象而非数组", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: { uri: "vlam://a/b.md", bullet: "z" } }));
    expect(p?.keep).toHaveLength(1);
  });

  it("字段名用 path/summary", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: [{ path: "vlam://a/b.md", summary: "s" }] }));
    expect(p?.keep[0]!.uri).toBe("vlam://a/b.md");
    expect(p?.keep[0]!.bullet).toBe("s");
  });

  it("结构完全不符时从文本兜底捞 URI", () => {
    // 实测模型曾返回 {"answer":"8792"}，此时不能判为失败（会导致全注入）
    const p = parseArbiterResponse('{"answer":"vlam://a/b.md 是答案","reason":"ok"}');
    expect(p?.keep).toHaveLength(1);
  });

  it("从裸文本里捞 URI", () => {
    const p = parseArbiterResponse("保留 vlam://a/b.md 这条，其余丢弃。");
    expect(p?.keep[0]!.uri).toBe("vlam://a/b.md");
  });

  it("真的无关（无任何 URI）返回空 keep 而非 null", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: [], reason: "无关" }));
    expect(p).not.toBeNull();
    expect(p?.keep).toHaveLength(0);
  });

  it("过滤非 vlam URI", () => {
    const p = parseArbiterResponse(JSON.stringify({ keep: [{ uri: "/etc/passwd" }, { uri: "vlam://ok/a.md" }] }));
    expect(p?.keep).toHaveLength(1);
  });
});

describe("装配放宽 + 裁决后收敛（回归：正确答案被配额截断）", () => {
  const node = (uri: string, abstract: string): Hit => ({
    node: {
      uri, projectId: "p", parentUri: "", name: uri.split("/").pop()!, isDir: false,
      contextType: "memory", memoryType: "entities", body: abstract, abstract, overview: "",
      tags: [], meta: {}, size: abstract.length, contentHash: null, createdAt: 0, updatedAt: 0, deletedAt: null,
    } as FsNode,
    score: 1, source: "both", sim: 0.5,
  });

  it("shrinkToBudget 按 token 预算收敛（不按类别配额）", () => {
    // 关键回归：类别配额曾被用来硬截断，导致"类别内排第 2 的正确条目被剔除"。
    // 现在它只受 token 预算约束，同类多条可以同时入选。
    const entries = [
      { uri: "vlam://p/a.md", bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "a", tokens: 10, origin: "self" as const },
      { uri: "vlam://p/b.md", bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "b", tokens: 10, origin: "self" as const },
      { uri: "vlam://p/c.md", bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "c", tokens: 10, origin: "self" as const },
    ];
    const out = shrinkToBudget(entries, 10000);
    expect(out).toHaveLength(3); // 全部保留（旧实现会因 entities 配额 2 砍掉第 3 条）
    expect(out[0]!.uri).toBe("vlam://p/a.md"); // 保持原顺序
  });

  it("shrinkToBudget 按 token 预算截止", () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      uri: `vlam://p/${i}.md`, bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "x".repeat(40), tokens: 40, origin: "self" as const,
    }));
    const out = shrinkToBudget(entries, 100);
    expect(out.length).toBeLessThan(10);
    expect(out.length).toBeGreaterThan(0);
  });

  it("至少保留一条（即使单条超预算）", () => {
    const entries = [
      { uri: "vlam://p/huge.md", bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text: "x".repeat(9999), tokens: 9999, origin: "self" as const },
    ];
    expect(shrinkToBudget(entries, 10)).toHaveLength(1);
  });

  it("精排入组条数由 recall_arbiter_input_limit 决定（回归：漏答首要原因）", async () => {
    // 实测归因：462 条真实记忆 + 35 条探针，旧值 12 截断了 11.1% 的正确答案
    // （装配第 34、100 名的条目根本没送到重排模型面前）。
    // 这个上限的名字带 "arbiter"，但它同时门控 cross-encoder 重排——
    // 本测试锁定这层耦合，避免改名/重构时把它当成只管裁决的参数。
    const s = makeStack();
    s.settings.set("recall_turn_reuse", "false");
    s.settings.set("recall_pointwise_enabled", "false");
    // 开启裁决开关：装配走 unlimited 配额 + 预算 ×8，让 40 条都能入选
    s.settings.set("recall_arbiter_enabled", "true");
    for (let i = 0; i < 40; i++) {
      s.fs.write(`vlam://projects/${s.project.id}/memories/entities/e${String(i).padStart(2, "0")}.md`, `网关端口第 ${i} 条说明，用于占满候选池。`);
    }
    while (await s.semantic.runBatch()) {}

    const seen: number[] = [];
    const runWithLimit = async (limit: string, sessionKey: string) => {
      s.settings.set("recall_arbiter_input_limit", limit);
      const recaller = new RecallPipeline({
        settings: s.settings,
        projects: s.projects,
        fs: s.fs,
        retriever: s.retriever,
        ledger: s.ledger,
        planner: null,
        arbiter: null,
        rerank: {
          cfg: { baseUrl: "http://x", apiKey: "", model: "m", provider: "openai" },
          // 记录送进来的文档条数；全部给 0 分（不注入），只关心入组规模
          fn: async (_c, _q, docs) => {
            seen.push(docs.length);
            return docs.map((_, i) => ({ index: i, score: 0 }));
          },
        },
      });
      await recaller.recall({ projectId: s.project.id, sessionKey, message: "网关端口" });
    };

    await runWithLimit("60", "wide");
    await runWithLimit("12", "narrow");

    expect(seen).toHaveLength(2);
    const [wide, narrow] = seen as [number, number];
    expect(narrow).toBe(12);
    expect(wide).toBeGreaterThan(narrow);
    // 装配只产出 40 条时，60 的上限不应虚增
    expect(wide).toBeLessThanOrEqual(40);
  });

  it("精排候选上限是可修改的设置项（回归：曾被 locked 挡住调参）", () => {
    // 它就是漏答的首要闸门，必须能在设置页随时改；
    // 越界值仍要被拒（上限 200 = CANDIDATE_POOL，再大没有意义）。
    const s = makeStack();
    const def = getSettingDef("recall_arbiter_input_limit");
    expect(def?.locked, "该项不应再是锁定项").toBeFalsy();

    expect(() => s.settings.set("recall_arbiter_input_limit", "30")).not.toThrow();
    expect(s.settings.getInt("recall_arbiter_input_limit")).toBe(30);

    // 热更新：写入即改缓存，无需重启就能被下一次召回读到
    s.settings.set("recall_arbiter_input_limit", "120");
    expect(s.settings.getInt("recall_arbiter_input_limit")).toBe(120);

    expect(() => s.settings.set("recall_arbiter_input_limit", "0")).toThrow();
    expect(() => s.settings.set("recall_arbiter_input_limit", "201")).toThrow();
    expect(() => s.settings.set("recall_arbiter_input_limit", "abc")).toThrow();
    // 被拒的写入不得污染当前值
    expect(s.settings.getInt("recall_arbiter_input_limit")).toBe(120);
  });

  it("默认上限 60 且迁移会把旧的 12 抬上来", () => {
    // 光改注册表默认值不生效：SettingsService.init 用 ON CONFLICT DO NOTHING 播种，
    // 库里已存在的 12 会一直赢。这条测试同时守住默认值与迁移 0008。
    const s = makeStack();
    expect(s.settings.getInt("recall_arbiter_input_limit")).toBe(60);

    s.db.prepare("UPDATE settings SET value='12' WHERE key='recall_arbiter_input_limit'").run();
    s.db.prepare("DELETE FROM __migrations WHERE name='0008_widen_rerank_candidate_limit'").run();
    runMigrations(s.db);
    const after = new SettingsService(s.db, new ModelRepo(s.db));
    after.init();
    expect(after.getInt("recall_arbiter_input_limit")).toBe(60);

    // 运维显式调大的值不应被迁移覆盖
    s.db.prepare("UPDATE settings SET value='100' WHERE key='recall_arbiter_input_limit'").run();
    s.db.prepare("DELETE FROM __migrations WHERE name='0008_widen_rerank_candidate_limit'").run();
    runMigrations(s.db);
    const kept = new SettingsService(s.db, new ModelRepo(s.db));
    kept.init();
    expect(kept.getInt("recall_arbiter_input_limit")).toBe(100);
  });

  it("退档到 uri 的空正文条目用 L0 摘要兜底（回归：丢内容与空子弹）", async () => {
    // 复现生产场景：预算很紧时装配把条目降到 tier:"uri"，tierText(node,"uri") 返回 ""。
    // 两个坏结果都要挡住：
    //   1) 修复前 renderArbited 渲染出「- [experiences] ⏎ uri: ...」空子弹；
    //   2) 只剔除又会丢掉重排认可的条目（实测少注入 26.9%）。
    // 现在：有 l0 就用 l0 兜底并记 abstract 档，两者皆无才剔除。
    const s = makeStack();
    s.settings.set("recall_turn_reuse", "false");
    s.settings.set("recall_max_tokens", "80");
    s.settings.set("recall_inject_top_k", "5");
    // 走「不放宽装配」的截断路径：放宽后预算 ×8，uri 档根本不会出现
    s.settings.set("recall_arbiter_enabled", "false");
    s.settings.set("recall_arbiter_on_drift", "false");
    for (let i = 0; i < 6; i++) {
      s.fs.write(
        `vlam://projects/${s.project.id}/memories/experiences/e${i}.md`,
        `网关端口 ${i}：` + "网关端口相关的退档行为验证记录".repeat(30),
      );
    }
    s.fs.write(`vlam://projects/${s.project.id}/memories/entities/port.md`, "网关监听端口 8792。");
    while (await s.semantic.runBatch()) {}

    const o = await s.recaller.recall({ projectId: s.project.id, sessionKey: "s", message: "网关监听端口" });
    expect(o.items.length, "场景未生效：候选未被装配").toBeGreaterThan(0);
    // 不再出现 uri 档（要么兜底成 abstract，要么被剔除）
    expect(o.items.every((i) => i.tier !== "uri"), "不应以 uri 档注入").toBe(true);
    expect(o.items.every((i) => i.text.trim().length > 0), "不应注入空正文条目").toBe(true);
    expect(o.block).not.toMatch(/^- \[[^\]]+\][ \t]*$/m);
  });
});




describe("空 keep 不被安全网覆盖（回归：无关问题误注入）", () => {
  it("模型判定全部无关时，即使 top1 分数领先也不注入", async () => {
    // 实测场景：语料里只有一条讲"召回链路"的记忆，
    // 问"帮我解释量子纠缠"时它成为 top1 且 sim 领先（无竞争者），
    // 安全网若强行救回，就是给完全无关的问题注入了一条内容。
    const entries = [
      { uri: "vlam://a/top.md", bucket: "entities" as const, score: 1.0, sim: 0.65, tier: "abstract" as Tier, text: "召回链路", tokens: 1, origin: "self" as const },
      { uri: "vlam://a/weak.md", bucket: "entities" as const, score: 0.3, sim: 0.32, tier: "abstract" as Tier, text: "其他", tokens: 1, origin: "self" as const },
    ];
    const r = await arbitrate(
      { query: "量子纠缠", entries, maxBullets: 6, input: "x", timeoutMs: 1000 },
      async () => JSON.stringify({ keep: [], reason: "全部无关" }),
    );
    expect(r.kept).toHaveLength(0);
    expect(r.applied).toBe(true);
  });
});

describe("重排兜底（回归：无关查询不应强制保一条）", () => {
  const entry = (uri: string, text: string) => ({
    uri, bucket: "entities" as const, score: 1, sim: 0.5, tier: "abstract" as Tier, text, tokens: 10, origin: "self" as const,
  });

  it("全部低于分数下限时返回空（不再保 top1）", async () => {
    // 实测：闲聊查询 rerank 最高分只有 0.32，低于 0.5 下限
    // 旧逻辑 (above.length ? above : ranked.slice(0,1)) 会强制注入最高分那条噪音
    const entries = [entry("vlam://a/1.md", "无关条目一"), entry("vlam://a/2.md", "无关条目二")];
    const r = await rerankEntries(
      { query: "谢谢，辛苦了", entries, minScore: 0.5, maxKeep: 5, timeoutMs: 5000 },
      { baseUrl: "http://x", apiKey: "", model: "m", provider: "openai" },
      async () => [{ index: 0, score: 0.32 }, { index: 1, score: 0.18 }],
    );
    expect(r.status).toBe("reranked");
    expect(r.kept).toHaveLength(0);
  });

  it("达标的条目正常保留", async () => {
    const entries = [entry("vlam://a/good.md", "正确答案"), entry("vlam://a/bad.md", "干扰项")];
    const r = await rerankEntries(
      { query: "端口", entries, minScore: 0.5, maxKeep: 5, timeoutMs: 5000 },
      { baseUrl: "http://x", apiKey: "", model: "m", provider: "openai" },
      async () => [{ index: 0, score: 0.88 }, { index: 1, score: 0.2 }],
    );
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]!.uri).toBe("vlam://a/good.md");
  });

  it("pointwise 同样不保底：全部低于下限返回空", async () => {
    const entries = [entry("vlam://a/1.md", "无关一"), entry("vlam://a/2.md", "无关二")];
    const r = await pointwiseRerank(
      { query: "天气", entries, minScore: 4, maxKeep: 5, timeoutMs: 5000 },
        async () => 1,
    );
    expect(r.kept).toHaveLength(0);
  });
});

describe("画像凝练", () => {
  const emptyDiff = (): MemoryDiff => ({
    archiveUri: "vlam://projects/p/sessions/s/history/archive_001/",
    extractedAt: "2026-12-19T00:00:00.000Z",
    operations: { adds: [], updates: [], deletes: [], skips: [] },
    summary: { totalAdds: 0, totalUpdates: 0, totalDeletes: 0, totalSkips: 0 },
  });

  const makeRefiner = (llm: LlmFn | null) => {
    const s = makeStack();
    const refiner = new ProfileRefiner({ settings: s.settings, fs: s.fs, llm });
    return { s, refiner, projectId: s.project.id };
  };

  it("无变更的提交不触发凝练（省一次模型调用）", async () => {
    let calls = 0;
    const { refiner, projectId } = makeRefiner(async () => { calls++; return "新画像"; });
    const r = await refiner.refineFromDiff(projectId, emptyDiff());
    expect(r.status).toBe("skipped");
    expect(calls).toBe(0);
  });

  it("未配置模型时跳过而不是报错", async () => {
    const { refiner, projectId } = makeRefiner(null);
    const diff = emptyDiff();
    diff.summary.totalAdds = 1;
    diff.operations.adds.push({ uri: "vlam://x.md", memoryType: "entities", after: "新事实" });
    expect((await refiner.refineFromDiff(projectId, diff)).status).toBe("skipped");
  });

  it("有变更时写入凝练结果", async () => {
    const { refiner, projectId } = makeRefiner(async () => "# 项目画像\n\n技术栈：Node 24 + Hono。");
    const diff = emptyDiff();
    diff.summary.totalAdds = 1;
    diff.operations.adds.push({ uri: "vlam://x.md", memoryType: "entities", after: "用 Hono 做网关" });
    const r = await refiner.refineFromDiff(projectId, diff);
    expect(r.status).toBe("updated");
    expect(refiner.readProfile(projectId)).toContain("Node 24");
  });

  it("模型调用失败时保留原画像（常驻段写坏比不更新更糟）", async () => {
    const { s, refiner, projectId } = makeRefiner(async () => { throw new Error("429 rate limit"); });
    const uri = refiner.profileUri(projectId);
    s.fs.write(uri, "原有正确画像", { meta: { kind: "profile" } });
    const diff = emptyDiff();
    diff.summary.totalUpdates = 1;
    diff.operations.updates.push({ uri: "vlam://x.md", memoryType: "entities", before: "a", after: "b" });
    const r = await refiner.refineFromDiff(projectId, diff);
    expect(r.status).toBe("failed");
    expect(refiner.readProfile(projectId)).toBe("原有正确画像");
  });

  it("返回空视为无需变更，不覆盖", async () => {
    const { s, refiner, projectId } = makeRefiner(async () => "   ");
    s.fs.write(refiner.profileUri(projectId), "原画像", { meta: { kind: "profile" } });
    const r = await refiner.refine(projectId, [{ kind: "新增", uri: "vlam://x.md", type: "entities", content: "事实" }]);
    expect(r.status).toBe("unchanged");
    expect(refiner.readProfile(projectId)).toBe("原画像");
  });

  it("输出明显超长时拒绝覆盖", async () => {
    const { s, refiner, projectId } = makeRefiner(async () => "冗".repeat(5000));
    s.fs.write(refiner.profileUri(projectId), "原画像", { meta: { kind: "profile" } });
    const r = await refiner.refine(projectId, [{ kind: "新增", uri: "vlam://x.md", type: "entities", content: "事实" }]);
    expect(r.status).toBe("unchanged");
    expect(refiner.readProfile(projectId)).toBe("原画像");
  });

  it("force 路径按现有记忆清单重整", async () => {
    let seen = "";
    const { s, refiner, projectId } = makeRefiner(async (_sys, user) => { seen = user; return "# 重整后的画像"; });
    s.fs.write(`vlam://projects/${projectId}/memories/entities/a.md`, "实体事实一条。", { meta: { priority: 80 } });
    const r = await refiner.refine(projectId, []);
    expect(r.status).toBe("updated");
    expect(seen).toContain("项目记忆清单");
    expect(seen).toContain("实体事实一条");
  });

  it("force 路径下没有记忆时跳过", async () => {
    const { refiner, projectId } = makeRefiner(async () => "不该被调用");
    const r = await refiner.refine(projectId, []);
    expect(r.status).toBe("skipped");
  });

  it("开关关闭时不凝练", async () => {
    const { s, refiner, projectId } = makeRefiner(async () => "新画像");
    s.settings.set("profile_refine_enabled", "false");
    const r = await refiner.refine(projectId, [{ kind: "新增", uri: "vlam://x.md", type: "entities", content: "事实" }]);
    expect(r.status).toBe("skipped");
  });
});


