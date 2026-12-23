/**
 * vlam:// URI 规范。
 *
 * 作用域（对齐 OpenViking，但收敛为单用户 + 项目树）：
 *   vlam://global/...               跨项目共享区（全局技能、通用资源、用户级记忆）
 *   vlam://projects/{projectId}/... 项目隔离区（记忆、资源、技能、会话）
 *
 * 目录约定（与 OpenViking 一致，便于迁移认知）：
 *   vlam://projects/{pid}/memories/profile.md      用户/项目画像
 *   vlam://projects/{pid}/memories/soul.md         静态指令（不参与自动提取）
 *   vlam://projects/{pid}/memories/preferences/... 偏好
 *   vlam://projects/{pid}/memories/entities/...    实体
 *   vlam://projects/{pid}/memories/events/...      事件
 *   vlam://projects/{pid}/memories/cases/...       任务案例
 *   vlam://projects/{pid}/memories/trajectories/...执行轨迹
 *   vlam://projects/{pid}/memories/experiences/... 可复用经验
 *   vlam://projects/{pid}/memories/rules/...       规则
 *   vlam://projects/{pid}/resources/...            资源
 *   vlam://projects/{pid}/skills/{name}/SKILL.md   技能
 *   vlam://projects/{pid}/sessions/{sid}/...       会话归档
 *
 * 每个目录可带两个伴随文件（sidecar，不参与普通 ls）：
 *   .abstract.md   L0 摘要（≤256 字，向量检索打在这一层）
 *   .overview.md   L1 概览（≤4000 字，导航与退档用）
 */

export const URI_SCHEME = "vlam:";

/** 上下文类型：决定默认档位、配额桶与提取策略。 */
export type ContextType = "memory" | "resource" | "skill" | "session" | "system";

/** 层级：0=摘要 1=概览 2=正文。 */
export type ContextLevel = 0 | 1 | 2;

export const ABSTRACT_FILE = ".abstract.md";
export const OVERVIEW_FILE = ".overview.md";
export const META_FILE = ".meta.json";

/** 记忆子类型（对齐 OpenViking 内置分类）。 */
export const MEMORY_TYPES = [
  "profile",
  "preferences",
  "entities",
  "events",
  "cases",
  "trajectories",
  "experiences",
  "rules",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** 单个 URI 路径段允许的字符：字母数字、中文、`.`、`_`、`-`。 */
const SEGMENT_RE = /^[\p{L}\p{N}._-]+$/u;

export interface ParsedUri {
  /** 规范化后的完整 URI（无尾斜杠，除根与 scope 根）。 */
  uri: string;
  /** 作用域：global 或 projects。 */
  scope: string;
  /** 项目 id；global 作用域为 null。 */
  projectId: string | null;
  /** 作用域内路径段（不含 scope 与 projectId）。 */
  segments: string[];
  /** 上下文类型。 */
  contextType: ContextType;
  /** 是否为目录（URI 以 `/` 结尾或为空路径）。 */
  isDir: boolean;
  /** 是否为伴随文件（.abstract.md / .overview.md / .meta.json）。 */
  isSidecar: boolean;
}

/** URI 语法/语义错误。调用方应转成 400。 */
export class UriError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UriError";
  }
}

/**
 * 规范化 URI：补 scheme、压缩重复斜杠、拒绝非法段。
 *
 * 与 OpenViking 的差异：**保留尾斜杠语义**（目录），不做 `~` 别名展开——
 * 单用户本地部署没有"当前用户"可变身份，别名只会增加歧义。
 */
export function normalizeUri(input: string): string {
  let s = input.trim();
  if (!s) throw new UriError("URI 不能为空");

  // 允许省略 scheme（`projects/p1/memories` 视为 `vlam://projects/p1/memories`）
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `vlam://${s.replace(/^\/+/, "")}`;
  if (!s.startsWith(URI_SCHEME)) {
    throw new UriError(`不支持的 scheme：${s.split(":")[0]}://（仅支持 vlam://）`);
  }

  const rest = s.slice(URI_SCHEME.length).replace(/^\/+/, "");
  const hadTrailingSlash = rest.endsWith("/");
  const segs = rest.split("/").filter((x) => x.length > 0);

  for (const seg of segs) {
    if (seg === "." || seg === "..") throw new UriError(`URI 不允许相对路径段：${seg}`);
    if (!SEGMENT_RE.test(seg)) throw new UriError(`URI 路径段含非法字符：${seg}`);
  }

  const body = segs.join("/");
  const isRoot = body === "";
  const tail = hadTrailingSlash || isRoot || isScopeRoot(segs) ? "/" : "";
  if (isRoot) return `vlam://`;
  return `vlam://${body}${tail}`;
}

/** scope 根（`vlam://projects`、`vlam://global`）视为目录。 */
function isScopeRoot(segs: readonly string[]): boolean {
  return segs.length === 1 && (segs[0] === "projects" || segs[0] === "global");
}

/** 判断 URI 是否指向目录：无扩展名的路径或带尾斜杠。 */
function looksLikeDir(body: string, isRoot: boolean, isScope: boolean): boolean {
  if (isRoot || isScope) return true;
  if (body.endsWith("/")) return true;
  const last = body.replace(/\/+$/, "").split("/").pop() ?? "";
  return !last.includes(".");
}

/** 解析 URI 为结构化描述。 */
export function parseUri(input: string): ParsedUri {
  const uri = normalizeUri(input);
  const body = uri.slice(URI_SCHEME.length).replace(/^\/+/, "");
  const hadSlash = body.endsWith("/");
  const segs = body.split("/").filter((x) => x.length > 0);

  if (!segs.length) {
    return {
      uri: "vlam://",
      scope: "",
      projectId: null,
      segments: [],
      contextType: "system",
      isDir: true,
      isSidecar: false,
    };
  }

  const scope = segs[0]!;
  if (scope !== "global" && scope !== "projects") {
    throw new UriError(`未知作用域 ${scope}（仅支持 global / projects）`);
  }

  let projectId: string | null = null;
  let rest: string[];
  if (scope === "projects") {
    if (segs.length < 2) {
      // `vlam://projects/` 是作用域容器
      return {
        uri: "vlam://projects/",
        scope,
        projectId: null,
        segments: [],
        contextType: "system",
        isDir: true,
        isSidecar: false,
      };
    }
    projectId = segs[1]!;
    rest = segs.slice(2);
  } else {
    rest = segs.slice(1);
  }

  const lastSeg = segs[segs.length - 1]!;
  const isSidecar = lastSeg === ABSTRACT_FILE || lastSeg === OVERVIEW_FILE || lastSeg === META_FILE;
  const isDir = hadSlash || looksLikeDir(body, false, rest.length === 0);
  const contextType = contextTypeOf(rest);

  return { uri, scope, projectId, segments: rest, contextType, isDir, isSidecar };
}

/** 由路径段推断上下文类型（首个语义段决定）。 */
export function contextTypeOf(segments: readonly string[]): ContextType {
  const head = segments[0];
  switch (head) {
    case "memories":
      return "memory";
    case "resources":
      return "resource";
    case "skills":
      return "skill";
    case "sessions":
      return "session";
    default:
      return "system";
  }
}

/** 记忆子类型（`memories/preferences/x.md` → preferences）；profile/soul 特例。 */
export function memoryTypeOf(segments: readonly string[]): MemoryType | null {
  if (segments[0] !== "memories") return null;
  const second = segments[1];
  if (!second) return null;
  if (second === "profile.md" || second === "soul.md") return "profile";
  const known = MEMORY_TYPES as readonly string[];
  return known.includes(second) ? (second as MemoryType) : null;
}

/** 父目录 URI（根返回 null）。 */
export function parentUri(input: string): string | null {
  const p = parseUri(input);
  if (p.uri === "vlam://") return null;
  const body = p.uri.slice(URI_SCHEME.length).replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = body.split("/").filter(Boolean);
  if (segs.length <= 1) return null; // `vlam://global/`、`vlam://projects/`
  if (p.scope === "projects" && segs.length === 2) return "vlam://projects/";
  segs.pop();
  return `vlam://${segs.join("/")}/`;
}

/** 规范化目录 URI（补尾斜杠）。 */
export function asDirUri(input: string): string {
  const p = parseUri(input);
  return p.uri.endsWith("/") ? p.uri : `${p.uri}/`;
}

/** 规范化文件 URI（去尾斜杠）。 */
export function asFileUri(input: string): string {
  return normalizeUri(input).replace(/\/+$/, "");
}

/** 目录 URI 下的伴随文件 URI。 */
export function sidecarUri(dirUri: string, which: "abstract" | "overview" | "meta"): string {
  const base = asDirUri(dirUri).replace(/\/+$/, "");
  const name = which === "abstract" ? ABSTRACT_FILE : which === "overview" ? OVERVIEW_FILE : META_FILE;
  return `${base}/${name}`;
}

/** 拼接子 URI。 */
export function joinUri(dirUri: string, name: string): string {
  return normalizeUri(`${asDirUri(dirUri).replace(/\/+$/, "")}/${name}`);
}

/** `a` 是否是 `b` 的祖先目录（或相等）。用于子树排除与 glob 前缀匹配。 */
export function isUnder(uri: string, rootUri: string): boolean {
  const a = normalizeUri(uri).replace(/\/+$/, "");
  const b = normalizeUri(rootUri).replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`);
}

/** 文件名（URI 最后一段）。 */
export function baseName(uri: string): string {
  const p = parseUri(uri);
  const body = p.uri.replace(/\/+$/, "");
  return body.split("/").pop() ?? "";
}

/** 相对路径（相对给定根目录），用于 ls/tree 输出。 */
export function relPath(uri: string, rootUri: string): string {
  const a = normalizeUri(uri).replace(/\/+$/, "");
  const b = normalizeUri(rootUri).replace(/\/+$/, "");
  if (a === b) return "";
  return a.startsWith(`${b}/`) ? a.slice(b.length + 1) : a;
}
