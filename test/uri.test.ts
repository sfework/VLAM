import { describe, expect, it } from "vitest";
import {
  asDirUri,
  asFileUri,
  baseName,
  isUnder,
  joinUri,
  memoryTypeOf,
  normalizeUri,
  parentUri,
  parseUri,
  relPath,
  sidecarUri,
  UriError,
  contextTypeOf,
} from "../src/fs/uri.js";

describe("URI 规范化", () => {
  it("补 scheme 并统一斜杠", () => {
    expect(normalizeUri("projects/p1/memories")).toBe("vlam://projects/p1/memories");
    expect(normalizeUri("vlam://projects//p1///memories/")).toBe("vlam://projects/p1/memories/");
    expect(normalizeUri("vlam://")).toBe("vlam://");
  });

  it("拒绝非法段与相对路径", () => {
    expect(() => normalizeUri("vlam://projects/../etc")).toThrow(UriError);
    expect(() => normalizeUri("vlam://projects/p1/a b")).toThrow(UriError);
    expect(() => normalizeUri("file://etc/passwd")).toThrow(UriError);
  });

  it("scope 根保留尾斜杠", () => {
    expect(normalizeUri("vlam://projects")).toBe("vlam://projects/");
    expect(normalizeUri("vlam://global")).toBe("vlam://global/");
  });
});

describe("URI 解析", () => {
  it("项目作用域解析出 projectId 与类型", () => {
    const p = parseUri("vlam://projects/prj_a/memories/preferences/style.md");
    expect(p.scope).toBe("projects");
    expect(p.projectId).toBe("prj_a");
    expect(p.contextType).toBe("memory");
    expect(p.isDir).toBe(false);
    expect(p.isSidecar).toBe(false);
    expect(p.segments).toEqual(["memories", "preferences", "style.md"]);
  });

  it("侧车文件识别", () => {
    expect(parseUri("vlam://projects/p/memories/.abstract.md").isSidecar).toBe(true);
    expect(parseUri("vlam://projects/p/memories/.overview.md").isSidecar).toBe(true);
    expect(parseUri("vlam://projects/p/memories/.meta.json").isSidecar).toBe(true);
    expect(parseUri("vlam://projects/p/memories/normal.md").isSidecar).toBe(false);
  });

  it("目录判断：尾斜杠或无扩展名", () => {
    expect(parseUri("vlam://projects/p/memories/").isDir).toBe(true);
    expect(parseUri("vlam://projects/p/memories").isDir).toBe(true);
    expect(parseUri("vlam://projects/p/memories/a.md").isDir).toBe(false);
  });

  it("global 作用域无 projectId", () => {
    const p = parseUri("vlam://global/skills/foo/SKILL.md");
    expect(p.scope).toBe("global");
    expect(p.projectId).toBeNull();
    expect(p.contextType).toBe("skill");
  });

  it("未知作用域抛错", () => {
    expect(() => parseUri("vlam://users/x/memories")).toThrow(UriError);
  });
});

describe("URI 关系运算", () => {
  it("parentUri 逐级上溯", () => {
    expect(parentUri("vlam://projects/p/memories/a/b.md")).toBe("vlam://projects/p/memories/a/");
    expect(parentUri("vlam://projects/p/memories/")).toBe("vlam://projects/p/");
    expect(parentUri("vlam://projects/p/")).toBe("vlam://projects/");
    expect(parentUri("vlam://global/")).toBeNull();
  });

  it("isUnder 判定子树", () => {
    expect(isUnder("vlam://projects/p/memories/a/b.md", "vlam://projects/p/memories")).toBe(true);
    expect(isUnder("vlam://projects/p/memories", "vlam://projects/p/memories")).toBe(true);
    expect(isUnder("vlam://projects/p/resources/a.md", "vlam://projects/p/memories")).toBe(false);
    // 前缀陷阱：`memories2` 不是 `memories` 的子节点
    expect(isUnder("vlam://projects/p/memories2/a.md", "vlam://projects/p/memories")).toBe(false);
  });

  it("asDirUri / asFileUri 规范化", () => {
    expect(asDirUri("vlam://projects/p/memories")).toBe("vlam://projects/p/memories/");
    expect(asFileUri("vlam://projects/p/memories/a.md/")).toBe("vlam://projects/p/memories/a.md");
  });

  it("joinUri / sidecarUri / baseName / relPath", () => {
    expect(joinUri("vlam://projects/p/memories", "a.md")).toBe("vlam://projects/p/memories/a.md");
    expect(sidecarUri("vlam://projects/p/memories", "abstract")).toBe("vlam://projects/p/memories/.abstract.md");
    expect(baseName("vlam://projects/p/memories/a.md")).toBe("a.md");
    expect(relPath("vlam://projects/p/memories/a/b.md", "vlam://projects/p/memories")).toBe("a/b.md");
    expect(relPath("vlam://projects/p/memories", "vlam://projects/p/memories")).toBe("");
  });
});

describe("类型推断", () => {
  it("contextTypeOf", () => {
    expect(contextTypeOf(["memories"])).toBe("memory");
    expect(contextTypeOf(["resources", "docs"])).toBe("resource");
    expect(contextTypeOf(["skills", "x"])).toBe("skill");
    expect(contextTypeOf(["sessions"])).toBe("session");
    expect(contextTypeOf(["unknown"])).toBe("system");
  });

  it("memoryTypeOf 识别内置分类", () => {
    expect(memoryTypeOf(["memories", "preferences", "a.md"])).toBe("preferences");
    expect(memoryTypeOf(["memories", "profile.md"])).toBe("profile");
    expect(memoryTypeOf(["memories", "soul.md"])).toBe("profile");
    expect(memoryTypeOf(["memories", "events"])).toBe("events");
    expect(memoryTypeOf(["memories", "unknown"])).toBeNull();
    expect(memoryTypeOf(["resources", "a.md"])).toBeNull();
  });
});
