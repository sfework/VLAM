/**
 * 项目术语词表：从项目记忆的 L0 摘要里抽取"专有名词型"标识符。
 *
 * 用途：混合路由判断。
 *
 * 为什么需要它（实测依据）：
 *   - 探针型查询（含专有名词）：NLAM 纯余弦 94.4% vs VLAM 77.8%
 *     → 术语本身已足够精确，查询规划反而稀释原话
 *   - 语义漂移查询（口语化、无术语）：NLAM 62.5% vs VLAM 87.5%
 *     → 必须靠查询规划把口语翻译成检索语言
 *
 * 判据就是**提问里是否出现项目自己的专有名词**：
 *   - 命中（如「fs_nodes 表有哪些字段」）→ 跳过规划，原话直查
 *   - 未命中（如「怎么防止手滑把库删了」）→ 走完整规划
 *
 * 抽取规则刻意保守——只认"一眼能看出是技术标识符"的形态，
 * 避免把普通中文词当术语（那会让判定退化成"总是跳过规划"）。
 */

import type { FsRepo } from "../fs/repo.js";
import { projectRoot } from "../fs/service.js";

/** 术语词表（按项目缓存）。 */
export interface TermIndex {
  projectId: string;
  /** 提取到的术语集合（小写）。 */
  terms: Set<string>;
  /** 词表对应的记忆版本位（用于失效判断）。 */
  stamp: string;
  /** 构建时间。 */
  at: number;
}

/**
 * 判定"像专有名词"的 token 形态。
 *
 * 命中任一条即认为是技术标识符：
 *  1. 含下划线且长度 ≥ 4       → fs_nodes、gateway_llm、memory_recall_top_k
 *  2. 驼峰（小写+大写交替）     → WebView2、GroupRunExecutor、CanRevoke
 *  3. 全大写缩写（≥2 字母）     → NSMS、RRF、SQL、TTS
 *  4. 含点号的多段标识          → ProtocolProcessor.cs、AoI.csproj
 *  5. 纯拉丁词且长度 ≥ 5        → undici、esbuild、Godot（普通英文单词也算，
 *                                因为它们是本地检索的强信号）
 *  6. 数字+字母混合             → WebView2、M4a、ENota
 */
const IDENT_PATTERNS: readonly RegExp[] = [
  /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/i, // snake_case
  /^[a-z]+([A-Z][a-z0-9]*)+$/, // camelCase / PascalCase
  /^[A-Z]{2,}$/, // 全大写缩写
  /^[\w-]+\.[a-z]{2,4}$/i, // file.ext
  /^[a-z][a-z0-9]{4,}$/i, // 纯拉丁长词
  /^[a-z]+\d+[a-z0-9]*$/i, // 字母+数字
];

/** 从文本中抽取术语候选。 */
export function extractTerms(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  // 只取拉丁/数字/下划线/点 组成的片段；中文不参与（中文无法区分"术语"与"普通词"）
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.-]*/g)) {
    const raw = m[0];
    const tok = raw.replace(/[.-]+$/, "");
    if (tok.length < 3) continue;
    if (isNoiseToken(tok)) continue;
    if (IDENT_PATTERNS.some((re) => re.test(tok))) out.push(tok.toLowerCase());
  }
  return out;
}

/**
 * 排除噪音 token。
 *
 * 实测词表里混进过这些（会污染路由判定）：
 *   - `l1_002fd8c0a9b4488a.md` 记忆 id 当文件名进了正文
 *   - `false` / `true` / `null`  布尔字面量，被"纯拉丁长词"规则命中
 *   - `action` / `handler` / `delete`  泛化动词，几乎每个项目都有
 * 排除后词表只保留真正能标识本项目的技术名词。
 */
const NOISE_TOKENS = new Set([
  // 布尔/空值字面量
  "true", "false", "null", "undefined", "none", "void",
  // 泛化动词/名词（出现在几乎所有技术文档里，没有区分力）
  "action", "handler", "delete", "update", "create", "select", "insert",
  "value", "values", "string", "number", "boolean", "object", "array",
  "error", "result", "results", "index", "indexes", "data", "item", "items",
  "config", "setting", "settings", "option", "options", "param", "params",
  "class", "method", "function", "return", "import", "export", "default",
  "async", "await", "const", "let", "var", "public", "private", "static",
  "http", "https", "json", "yaml", "html", "css", "markdown",
  "localhost", "server", "client", "request", "response", "status",
  // 通用技术栈与协议名（跨项目存在，无区分力）
  "api", "sql", "url", "uri", "uuid", "guid", "id", "ids", "html5",
  "dotnet", "gitignore", "publish", "uploads", "timestamp", "localtimestamp",
  "without", "with", "from", "into", "where", "group", "order", "limit",
  "pascalcase", "camelcase", "snakecase", "kebabcase",
  "now", "today", "yesterday", "time", "date", "datetime", "utc", "iso",
  "read", "write", "load", "save", "send", "get", "set", "add", "remove",
  "list", "page", "pageindex", "pagesize", "total", "count", "sum", "max", "min",
  "user", "users", "name", "names", "title", "description", "content", "text",
  "type", "types", "mode", "modes", "flag", "flags", "enable", "enabled",
  "success", "failed", "failure", "message", "messages", "code", "codes",
  // 常见英文单词（会被"纯拉丁长词"规则误收）
  "should", "could", "would", "might", "must", "shall", "will", "does", "doing",
  "have", "has", "had", "been", "being", "were", "was", "are", "is", "be",
  "this", "that", "these", "those", "there", "here", "when", "then", "than",
  "about", "after", "before", "between", "during", "through", "under", "over",
  "also", "only", "just", "each", "every", "some", "any", "all", "both",
  "more", "less", "most", "least", "many", "much", "very", "same", "other",
  "first", "last", "next", "prev", "new", "old", "current", "previous",
  "start", "end", "begin", "finish", "stop", "continue", "pause", "resume",
]);

/** 判断是否噪音 token。 */
function isNoiseToken(tok: string): boolean {
  const lower = tok.toLowerCase();
  if (NOISE_TOKENS.has(lower)) return true;
  // 记忆 id 形态：l1_xxx / mem_xxx / prj_xxx 后跟长十六进制（带不带 .md 都算）
  if (/^(l1|mem|prj|ses|cnv|dr|mdl)_[0-9a-f]{8,}(\.md)?$/i.test(tok)) return true;
  // 纯数字或以数字为主
  if (/^\d+$/.test(tok)) return true;
  return false;
}

/**
 * 构建项目术语词表。
 *
 * 数据来源：项目内所有记忆节点的 **L0 摘要 + 名称**（不读全文，避免长文档里的
 * 普通英文单词污染词表；摘要已保留专有名词，这是 L0 的设计目标之一）。
 */
export function buildTermIndex(repo: FsRepo, projectId: string): TermIndex {
  const root = projectRoot(projectId);
  const nodes = repo.list(root, { recursive: true, limit: 5000 });
  const terms = new Set<string>();
  for (const n of nodes) {
    if (n.isDir) continue;
    for (const t of extractTerms(n.abstract)) terms.add(t);
    for (const t of extractTerms(n.name)) terms.add(t);
  }
  return {
    projectId,
    terms,
    stamp: repo.versionStamp(projectId),
    at: Date.now(),
  };
}

/**
 * 判断提问是否含项目术语。
 *
 * 返回命中的术语（空数组 = 无术语，判定为"口语化/漂移查询"）。
 *
 * 只匹配长度 ≥ 3 的术语，且要求提问里的形态与词表一致（小写比较）。
 * 额外要求：命中术语长度 ≥ 4 或包含分隔符——
 * 避免 "sql"、"api" 这类过短通用缩写导致误判（它们在几乎所有项目里都出现）。
 */
/**
 * 判断提问是否含项目术语。
 *
 * 返回命中的术语（空数组 = 无术语，判定为"口语化/漂移查询"）。
 *
 * 匹配口径：
 *  1. **精确相等**（小写）——最常见，如 `fs_nodes`。
 *  2. **术语包含提问 token**——如词表有 `protocolprocessor`，提问写 `ProtocolProcessor`
 *     已是精确相等；若提问只写 `protocol`，也视为命中（长度 ≥4 才允许）。
 *  3. **提问 token 包含术语**——如词表有 `nsms`，提问写 `NSMS项目` 分词后仍是 `nsms`。
 *
 * 短术语（<4 字符）只允许精确相等：`sql`、`api` 这类几乎每个项目都有，
 * 放宽会退化成"总是跳过规划"。
 */
export function matchTerms(question: string, index: TermIndex): string[] {
  const tokens = question.toLowerCase().match(/[a-z][a-z0-9_.-]*/g);
  if (!tokens) return [];
  const hits: string[] = [];
  for (const raw of tokens) {
    const tok = raw.replace(/[.-]+$/, "");
    if (!tok || tok.length < 3) continue;
    if (isNoiseToken(tok)) continue;

    for (const term of index.terms) {
      if (term === tok) {
        hits.push(term);
        break;
      }
      // 短术语不做模糊匹配，避免 `api`/`sql` 这类泛化命中
      if (term.length < 4 && tok.length < 4) continue;
      // 长术语：允许双向包含（≥4 字符）
      if (term.length >= 4 && tok.includes(term)) {
        hits.push(term);
        break;
      }
      if (tok.length >= 4 && term.includes(tok)) {
        hits.push(term);
        break;
      }
    }
  }
  return [...new Set(hits)];
}

/** 词表缓存：按项目 + 版本位失效。 */
export class TermIndexCache {
  private readonly cache = new Map<string, TermIndex>();

  get(repo: FsRepo, projectId: string): TermIndex {
    const stamp = repo.versionStamp(projectId);
    const hit = this.cache.get(projectId);
    if (hit && hit.stamp === stamp) return hit;
    const built = buildTermIndex(repo, projectId);
    this.cache.set(projectId, built);
    // 防止长期运行无界增长
    if (this.cache.size > 64) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
    return built;
  }

  clear(): void {
    this.cache.clear();
  }
}
