import { describe, expect, it } from "vitest";
import { renderArbited, rescueEmptyEntries } from "../src/memory/recall.js";
import type { AssembledEntry, BucketName, Tier } from "../src/assemble/assembler.js";

const entry = (
  uri: string,
  bucket: BucketName,
  tier: Tier,
  text: string,
  l0?: string,
  tokens = 0,
): AssembledEntry => ({
  uri,
  bucket,
  score: 1,
  sim: 0.5,
  tier,
  text,
  l0,
  tokens,
  origin: "self",
});

describe("rescueEmptyEntries：无正文条目先用 L0 摘要兜底", () => {
  it("退档到 uri 的条目用 l0 救回，并标记为 abstract 档", () => {
    // 装配阶段 perEntryCap 只有 16~24 tokens 时，摘要塞不进就整体退到 uri 档（text=""）。
    // 这些条目是靠 l0 通过重排阈值的，剔除等于丢掉模型认可的相关内容。
    const out = rescueEmptyEntries([
      entry("vlam://p/a.md", "entities", "uri", "", "网关监听端口 8792，配置在 appsettings。"),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toContain("网关监听端口 8792");
    expect(out[0]!.tier).toBe("abstract");
    // tokens 必须重算：shrinkToBudget 按它收敛，留 0 会让预算估算失真
    expect(out[0]!.tokens).toBeGreaterThan(0);
  });

  it("正文与摘要都没有才剔除", () => {
    const out = rescueEmptyEntries([
      entry("vlam://p/a.md", "events", "uri", "", undefined),
      entry("vlam://p/b.md", "preferences", "uri", "   ", "  "),
    ]);
    expect(out).toHaveLength(0);
  });

  it("有正文的条目原样保留（不改档位、不重算 token）", () => {
    const src = entry("vlam://p/c.md", "events", "full", "完整正文", "摘要", 123);
    const out = rescueEmptyEntries([src]);
    expect(out[0]).toEqual(src);
    expect(out[0]!.tier).toBe("full");
    expect(out[0]!.tokens).toBe(123);
  });
});

describe("renderArbited 空正文闸门", () => {
  it("不产出空正文子弹", () => {
    const block = renderArbited([
      entry("vlam://p/a.md", "experiences", "uri", ""),
      entry("vlam://p/b.md", "entities", "abstract", "网关监听端口 8792。"),
    ]);
    expect(block).not.toContain("vlam://p/a.md");
    expect(block).toContain("网关监听端口 8792。");
    expect(block).not.toMatch(/^- \[[^\]]+\][ \t]*$/m);
    expect(block.split("\n").filter((l) => l.startsWith("- ["))).toHaveLength(1);
  });

  it("摘要档条目在 uri 行标注「摘要」，让模型知道可读全文", () => {
    const block = renderArbited([
      entry("vlam://p/a.md", "entities", "abstract", "这是摘要内容。"),
      entry("vlam://p/b.md", "events", "full", "这是已展开的正文。"),
    ]);
    expect(block).toContain("vlam://p/a.md（摘要）");
    expect(block).not.toContain("vlam://p/b.md（摘要）");
  });

  it("全部无正文时不产出块", () => {
    expect(renderArbited([entry("vlam://p/a.md", "events", "uri", "")])).toBe("");
  });

  it("有正文条目不被误删", () => {
    const block = renderArbited([
      entry("vlam://p/a.md", "events", "full", "正文"),
      entry("vlam://p/b.md", "entities", "overview", "概览"),
      entry("vlam://p/c.md", "profile", "abstract", "摘要"),
    ]);
    expect(block.split("\n").filter((l) => l.startsWith("- ["))).toHaveLength(3);
  });
});
