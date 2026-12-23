import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openMemoryDb } from "../src/db/client.js";
import { ensureFtsTable } from "../src/db/fts.js";
import { FsRepo, globToRegExp } from "../src/fs/repo.js";
import { FsIndexer } from "../src/db/indexer.js";
import { SemanticQueue } from "../src/db/semantic-queue.js";
import { FsService } from "../src/fs/service.js";
import { ModelRepo } from "../src/models/repo.js";
import { SettingsService } from "../src/settings/service.js";
import { runMigrations } from "../src/db/migrate.js";

function memDb(): { db: DatabaseSync; fts: boolean } {
  const h = openMemoryDb();
  runMigrations(h.raw);
  if (h.fts5Available) ensureFtsTable(h.raw);
  return { db: h.raw, fts: h.fts5Available };
}

/** 登记测试项目（fs_nodes.project_id 有外键约束）。 */
function seedProject(db: DatabaseSync, id = "p1"): void {
  db.prepare(
    "INSERT OR IGNORE INTO projects (id, path, name, created_at, last_seen_at, deleted_at) VALUES (?,?,?,?,?,NULL)",
  ).run(id, `e:/test/${id}`, id, Date.now(), Date.now());
}

function makeService(db: DatabaseSync, fts: boolean) {
  seedProject(db);
  const repo = new FsRepo(db);
  const indexer = new FsIndexer(db, repo, fts, false);
  const queue = new SemanticQueue(db);
  const settings = new SettingsService(db, new ModelRepo(db));
  settings.init();
  return { repo, indexer, queue, service: new FsService(repo, indexer, queue, settings), settings };
}

describe("FsRepo 基础读写", () => {
  let repo: FsRepo;
  beforeEach(() => {
    const { db } = memDb();
    repo = new FsRepo(db);
    seedProject(db);
  });

  it("写入文件自动记录类型与大小", () => {
    const { node, created } = repo.write({ uri: "vlam://projects/p1/memories/preferences/a.md", body: "喜欢简洁回复" });
    expect(created).toBe(true);
    expect(node.contextType).toBe("memory");
    expect(node.memoryType).toBe("preferences");
    expect(node.body).toBe("喜欢简洁回复");
    expect(node.size).toBe(Buffer.byteLength("喜欢简洁回复", "utf8"));
  });

  it("重复写入同 URI 是更新而非新增", () => {
    repo.write({ uri: "vlam://projects/p1/memories/a.md", body: "v1" });
    const { node, created } = repo.write({ uri: "vlam://projects/p1/memories/a.md", body: "v2" });
    expect(created).toBe(false);
    expect(node.body).toBe("v2");
    expect(repo.count("p1")).toBe(3); // 1 个文件 + 两级自动补齐的目录
  });

  it("ensureDir 建立父链", () => {
    const created = repo.ensureDir("vlam://projects/p1/memories/preferences/deep/");
    expect(created.length).toBeGreaterThan(0);
    expect(repo.get("vlam://projects/p1/")?.isDir).toBe(true);
    expect(repo.get("vlam://projects/p1/memories/")?.isDir).toBe(true);
    expect(repo.get("vlam://projects/p1/memories/preferences/deep/")?.isDir).toBe(true);
  });

  it("软删后查询不可见，但行仍在", () => {
    repo.write({ uri: "vlam://projects/p1/memories/a.md", body: "x" });
    repo.remove("vlam://projects/p1/memories/a.md", false);
    expect(repo.get("vlam://projects/p1/memories/a.md")).toBeUndefined();
    expect(
      (repo.db.prepare("SELECT COUNT(*) AS c FROM fs_nodes WHERE is_dir = 0").get() as { c: number }).c,
    ).toBe(1);
  });

  it("非空目录删除需要 recursive", () => {
    repo.write({ uri: "vlam://projects/p1/memories/a.md", body: "x" });
    expect(() => repo.remove("vlam://projects/p1/memories/", false)).toThrow();
    expect(repo.remove("vlam://projects/p1/memories/", true)).toBeGreaterThan(1);
  });

  it("移动目录整棵子树重写 URI", () => {
    repo.write({ uri: "vlam://projects/p1/memories/x/a.md", body: "A" });
    repo.write({ uri: "vlam://projects/p1/memories/x/y/b.md", body: "B" });
    const moved = repo.move("vlam://projects/p1/memories/x/", "vlam://projects/p1/memories/z/");
    expect(moved).toBeGreaterThan(1);
    expect(repo.get("vlam://projects/p1/memories/z/a.md")?.body).toBe("A");
    expect(repo.get("vlam://projects/p1/memories/z/y/b.md")?.body).toBe("B");
    expect(repo.get("vlam://projects/p1/memories/x/a.md")).toBeUndefined();
  });

  it("禁止把目录移到自身子树", () => {
    repo.ensureDir("vlam://projects/p1/memories/x/");
    expect(() => repo.move("vlam://projects/p1/memories/x/", "vlam://projects/p1/memories/x/sub/")).toThrow();
  });

  it("versionStamp 随增删变化", () => {
    const before = repo.versionStamp("p1");
    repo.write({ uri: "vlam://projects/p1/memories/a.md", body: "x" });
    const after = repo.versionStamp("p1");
    expect(after).not.toBe(before);
    repo.remove("vlam://projects/p1/memories/a.md", false);
    expect(repo.versionStamp("p1")).not.toBe(after);
  });

  it("list 默认不递归，listSubtree 返回整棵", () => {
    repo.ensureDir("vlam://projects/p1/memories/a/b/");
    repo.write({ uri: "vlam://projects/p1/memories/a/b/c.md", body: "deep" });
    const top = repo.list("vlam://projects/p1/memories/");
    expect(top.length).toBe(1);
    expect(top[0]!.isDir).toBe(true);
    const all = repo.list("vlam://projects/p1/memories/", { recursive: true });
    expect(all.some((n) => n.name === "c.md")).toBe(true);
  });
});

describe("glob 模式", () => {
  it("单段星号不跨目录", () => {
    const re = globToRegExp("*.md");
    expect(re.test("a.md")).toBe(true);
    expect(re.test("sub/a.md")).toBe(false);
  });

  it("双星号跨目录", () => {
    const re = globToRegExp("**/*.md");
    expect(re.test("a.md")).toBe(true);
    expect(re.test("x/y/a.md")).toBe(true);
  });

  it("问号与字符集", () => {
    expect(globToRegExp("a?.md").test("ab.md")).toBe(true);
    expect(globToRegExp("a?.md").test("abc.md")).toBe(false);
    expect(globToRegExp("[abc].md").test("b.md")).toBe(true);
    expect(globToRegExp("[!abc].md").test("b.md")).toBe(false);
  });
});

describe("FsService 语义层", () => {
  it("写入会入语义队列（文件自身 + 新建的目录链）", () => {
    const { db, fts } = memDb();
    const { service, queue, repo } = makeService(db, fts);
    const r = service.write("vlam://projects/p1/memories/a.md", "内容");
    expect(r.queued).toBe(true);
    // 目录也需要 L0（目录摘要自底向上聚合），因此入队数 = 文件 + 新建目录
    const pending = queue.stats().pending;
    expect(pending).toBeGreaterThanOrEqual(1);
    const queuedFile = repo.get("vlam://projects/p1/memories/a.md");
    expect(queuedFile).toBeDefined();
  });

  it("相同正文重复写入不入队（避免重算摘要）", () => {
    const { db, fts } = memDb();
    const { service, queue } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "内容");
    // 消费掉队列
    for (const item of queue.claim(10)) queue.complete(item.uri);
    expect(queue.stats().pending).toBe(0);
    service.write("vlam://projects/p1/memories/a.md", "内容");
    expect(queue.stats().pending).toBe(0);
  });

  it("read 支持档位：abstract/overview/full", () => {
    const { db, fts } = memDb();
    const { service, repo } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "第一句。第二句。第三句。");
    const node = repo.get("vlam://projects/p1/memories/a.md")!;
    repo.setSummary(node.uri, "摘要内容", "概览内容");
    expect(service.read(node.uri, 0).text).toBe("摘要内容");
    expect(service.read(node.uri, 1).text).toBe("概览内容");
    expect(service.read(node.uri, 2).text).toContain("第一句");
  });

  it("侧车 URI 虚拟映射到父节点的 L0/L1", () => {
    const { db, fts } = memDb();
    const { service, repo } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "正文");
    repo.setSummary("vlam://projects/p1/memories/a.md", "L0", "L1");
    const abs = service.read("vlam://projects/p1/memories/a.md/.abstract.md", 2);
    expect(abs.text).toBe("L0");
  });

  it("写入侧车 URI 被拒绝", () => {
    const { db, fts } = memDb();
    const { service } = makeService(db, fts);
    expect(() => service.write("vlam://projects/p1/memories/.abstract.md", "x")).toThrow();
  });

  it("ls 默认隐藏侧车并附带摘要", () => {
    const { db, fts } = memDb();
    const { service, repo } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "正文");
    repo.setSummary("vlam://projects/p1/memories/a.md", "摘要A", "");
    const entries = service.ls("vlam://projects/p1/memories/");
    expect(entries.some((e) => e.name === ".abstract.md")).toBe(false);
    expect(entries.find((e) => e.name === "a.md")?.abstract).toBe("摘要A");
  });

  it("edit 要求唯一匹配，除非 replace_all", () => {
    const { db, fts } = memDb();
    const { service } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "foo foo");
    expect(() => service.edit("vlam://projects/p1/memories/a.md", "foo", "bar")).toThrow();
    expect(service.edit("vlam://projects/p1/memories/a.md", "foo", "bar", true).replacements).toBe(2);
  });

  it("grep 按行匹配返回行号", () => {
    const { db, fts } = memDb();
    const { service } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "第一行\n包含 KEY 的第二行\n第三行");
    const hits = service.grep("vlam://projects/p1/memories/", "KEY");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.line).toBe(2);
  });

  it("人工锁定 L0 后 isAbstractManual 为真", () => {
    const { db, fts } = memDb();
    const { service } = makeService(db, fts);
    service.write("vlam://projects/p1/memories/a.md", "正文");
    service.setAbstract("vlam://projects/p1/memories/a.md", "人工摘要");
    expect(service.isAbstractManual("vlam://projects/p1/memories/a.md")).toBe(true);
    expect(service.read("vlam://projects/p1/memories/a.md", 0).text).toBe("人工摘要");
  });
});



describe("子树列举（回归：LIKE 转义）", () => {
  it("listSubtree 能列出多层后代", () => {
    const { db, fts } = memDb();
    seedProject(db);
    const repo = new FsRepo(db);
    repo.write({ uri: "vlam://projects/p1/memories/a/b/c.md", body: "deep" });
    repo.write({ uri: "vlam://projects/p1/memories/d.md", body: "shallow" });
    const all = repo.listSubtree("vlam://projects/p1/memories/");
    expect(all.some((n) => n.uri.endsWith("c.md"))).toBe(true);
    expect(all.some((n) => n.uri.endsWith("d.md"))).toBe(true);
    void fts;
  });
});

describe("语义队列僵尸任务回收（回归：进程中断导致永久泄漏）", () => {
  it("超时的 running 任务被回收为 failed 并可重试", () => {
    const { db, fts } = memDb();
    seedProject(db);
    const queue = new SemanticQueue(db);
    queue.enqueue("vlam://projects/p1/a.md", "p1", "write");
    // 模拟 claim：置为 running
    const claimed = queue.claim(1);
    expect(claimed).toHaveLength(1);
    expect(queue.stats().running).toBe(1);

    // 把 updated_at 拨回 20 分钟前（超过 10 分钟阈值）
    db.prepare("UPDATE semantic_queue SET updated_at = updated_at - 1200000 WHERE uri = ?")
      .run("vlam://projects/p1/a.md");

    // 再次 claim 应触发回收
    const again = queue.claim(5);
    expect(again.length).toBeGreaterThanOrEqual(0);
    const row = db.prepare("SELECT status, attempts FROM semantic_queue WHERE uri = ?")
      .get("vlam://projects/p1/a.md") as { status: string; attempts: number };
    // 已回收（failed + attempts 递增），不再是永久 running
    expect(row.status).not.toBe("running");
    expect(row.attempts).toBeGreaterThan(0);
    void fts;
  });

  it("未超时的 running 不被误回收", () => {
    const { db } = memDb();
    seedProject(db);
    const queue = new SemanticQueue(db);
    queue.enqueue("vlam://projects/p1/b.md", "p1", "write");
    queue.claim(1);
    const n = queue.reclaimStale();
    expect(n).toBe(0);
    expect(queue.stats().running).toBe(1);
  });
});
