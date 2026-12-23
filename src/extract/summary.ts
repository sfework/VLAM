import type { FsNode } from "../fs/repo.js";
import type { FsRepo } from "../fs/repo.js";
import { ABSTRACT_FILE, OVERVIEW_FILE, asDirUri } from "../fs/uri.js";

/**
 * L0/L1 生成器：把节点正文压成摘要（abstract）与概览（overview）。
 *
 * 为什么必须做这件事（这是 VLAM 相对 NLAM 的核心改动）：
 * NLAM 直接用"整段记忆正文"算向量，而用户的提问通常只有 5-15 个字。
 * 两者长度差一到两个数量级，余弦相似度会剧烈波动——实测同一条记忆的余弦
 * 随提问措辞在 0.38~0.57 之间跳变，导致任何绝对阈值都会漏掉正确条目。
 * OpenViking 的解法是让向量索引打在"一句话摘要"上：
 * 摘要本身就是一个"这条内容回答什么问题"的陈述，与提问同尺度，距离才稳定。
 *
 * 目录的 L0 自底向上聚合：先有子项摘要，才能写出"这个目录装的是什么"。
 */

export interface SummaryInput {
  node: FsNode;
  /** 目录场景：子项（按名称排序，用于聚合）。 */
  children?: FsNode[];
  abstractMaxChars: number;
  overviewMaxChars: number;
  sampleLimit: number;
}

export interface SummaryOutput {
  abstract: string;
  overview: string;
}

/** LLM 调用签名（注入以便测试与降级）。 */
export type SummarizeFn = (systemPrompt: string, userContent: string, maxTokens: number) => Promise<string>;

/**
 * 程序化降级摘要。
 *
 * 这是**默认保障而非兜底**：没有配置 LLM 时也必须能跑起来，
 * 否则整个"未配置模型就无法使用"的门槛会劝退首次体验。
 * 质量确实不如 LLM 摘要，但仍优于"拿正文算向量"。
 */
export function programmaticSummary(input: SummaryInput): SummaryOutput {
  const { node, abstractMaxChars, overviewMaxChars } = input;

  if (node.isDir) {
    const children = input.children ?? [];
    if (!children.length) return { abstract: `${node.name}（空目录）`, overview: `# ${node.name}\n\n（无内容）` };
    // 目录 L0：聚合前若干子项摘要的要点，控制在一句
    const parts = children
      .slice(0, input.sampleLimit)
      .map((c) => c.abstract || firstSentence(c.body) || c.name)
      .filter(Boolean);
    const abstract = truncate(
      `${node.name}：包含 ${children.length} 项 —— ${parts.slice(0, 5).join("；")}`,
      abstractMaxChars,
    );
    const lines = [`# ${node.name}`, "", `共 ${children.length} 项。`, ""];
    for (const c of children.slice(0, input.sampleLimit)) {
      const label = c.abstract || firstSentence(c.body) || "";
      lines.push(`- ${c.isDir ? "📁" : "📄"} **${c.name}**${label ? ` — ${label}` : ""}`);
    }
    return { abstract, overview: truncate(lines.join("\n"), overviewMaxChars) };
  }

  const body = node.body.trim();
  if (!body) return { abstract: "", overview: "" };
  const abstract = pickAbstract(body, abstractMaxChars);
  const overview = truncate(body, overviewMaxChars);
  return { abstract, overview };
}

/** 首句最长取值（超过则截断，不腰斩句子）。 */
const SENTENCE_WINDOW = 120;
/** 短于此长度的候选视为切坏了，继续找下一个边界。 */
const MIN_SENTENCE = 4;
/** 找不到任何边界时的兜底长度。 */
const FALLBACK_SLICE = 60;

/**
 * 句末边界判定。
 *
 * 中文句末标点（。！？；）无条件生效。ASCII `.` 必须额外要求后接空白、行尾
 * 或中日韩字符——否则 `WPF.Shell`、`TemplateWPF.Web`、`SSH.NET`、`0.35`、
 * `E:/Code/x.cs` 里的点会被当成句子结束，切出 `WPF.` 这种无意义 L0。
 * 实测这正是本项目脏摘要的唯一来源：标识符与版本号里的点。
 */
function isSentenceEnd(text: string, i: number): boolean {
  const ch = text[i]!;
  if ("。！？；".includes(ch)) return true;
  if (ch !== "." && ch !== "!" && ch !== "?") return false;
  const next = text[i + 1];
  if (next === undefined || next === " " || next === "\t" || next === "\n") return true;
  // 只有紧跟汉字才算英文句末；紧跟标点（`xaml，`）不算，交给后面的停顿处理
  return /[\u4e00-\u9fff]/.test(next);
}

/** 取第一个硬句末边界（从 `from` 开始扫），返回含标点的结束位置（不含）。 */
function nextSentenceEnd(line: string, from: number): number {
  const stop = Math.min(line.length, from + SENTENCE_WINDOW);
  for (let i = from; i < stop; i++) {
    if (isSentenceEnd(line, i)) return i + 1;
  }
  return -1;
}

const OPEN_MARKS = "（([{“「《";
const CLOSE_MARKS = "）)]}”」》";

/** 括号深度增量：进入 `（…）` 内部时的逗号不是句子级停顿。 */
function depthDelta(ch: string): number {
  const o = OPEN_MARKS.indexOf(ch);
  if (o >= 0) return 1;
  return CLOSE_MARKS.indexOf(ch) >= 0 ? -1 : 0;
}

/**
 * 取下一个停顿位置（`from` 起，限定在窗口内）。
 *
 * 主停顿是逗号/分号。冒号**不算**停顿：这些正文里的 `:`/`：` 大量出现在
 * `E:/Code`、`http://127.0.0.1`、`key: value` 与「标题：内容」结构里，
 * 切上去会得到 `…是 E`、`…默认值` 这种丢掉全部信息的残段。
 * 行尾冒号（真标题）由调用方单独处理。
 *
 * 只在括号深度为 0 处收：`驱动（itemKey 稳定唯一，url 对应…）` 里的逗号
 * 切下去会得到未闭合的残段。
 */
function nextClauseEnd(line: string, from: number, marks = "，,；;"): number {
  const stop = Math.min(line.length, from + SENTENCE_WINDOW);
  let depth = 0;
  for (let i = from; i < stop; i++) {
    const ch = line[i]!;
    depth += depthDelta(ch);
    if (depth < 0) depth = 0;
    if (marks.includes(ch) && depth === 0) return i + 1;
  }
  return -1;
}

/** 停顿累积的目标长度：短于此就继续吃下一个分句，避免只留一个标题式短语。 */
const CLAUSE_TARGET = 60;

/**
 * 按句内停顿累积到可读长度。
 *
 * 例：`TemplateWPF 开发联调约定：在 TemplateWPF.Web 目录运行 npm run dev…`
 * 只取第一个停顿会得到 `TemplateWPF 开发联调约定`，丢了真正的约定内容；
 * 累积到 24 字以上才收，兼顾信息量与 L0 该有的短尺度。
 */
function sentenceByClauses(line: string): string {
  // 先只认逗号/分号（句子级停顿，切一处就是一个完整小句）；整行没有逗号时
  // 再放宽到顿号，但顿号分隔的是并列项，必须累积到目标长度才收——
  // 切在第一个顿号只会留下被截断的单个名称（`SfeWork.ConfigService`）。
  for (const [marks, minAccept] of [["，,；;", MIN_SENTENCE], ["，,；;、", CLAUSE_TARGET]] as const) {
    let best = "";
    let end = 0;
    for (let guard = 0; guard < 8; guard++) {
      const next = nextClauseEnd(line, end, marks);
      if (next <= 0) break;
      end = next;
      const cand = stripClauseTail(line.slice(0, end));
      if (cand.length < minAccept) continue;
      // 停在括号未闭合或介词悬空处等于切坏，继续找下一个停顿
      if (!isDegenerateAbstract(cand)) return cand;
      if (cand.length > best.length) best = cand;
      if (end >= CLAUSE_TARGET && best) break;
    }
    if (best) return best;
  }
  return "";
}

/** 去掉结尾的句内停顿标点（切在逗号后留着它只会干扰检索与阅读）。 */
function stripClauseTail(s: string): string {
  return s.replace(/[，,、；;：:—\s]+$/, "").trim();
}

/** 首句（跳过 Markdown 标题行，最多 120 字）。 */
export function firstSentence(text: string): string {
  // 跳过标题、分隔线、空行与列表符号：`# 架构` 不是内容摘要，
  // 拿它当 L0 会让向量语义严重退化（实测标题型摘要检索几乎无区分度）。
  const meaningful = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s/.test(l) && !/^[-*_=]{3,}$/.test(l) && !/^\|/.test(l));
  const line = stripListMarker(meaningful[0] ?? text.split("\n").find((l) => l.trim()) ?? "");
  if (!line) return "";

  /**
   * 以冒号收尾的行是"标题 + 换行展开"，不是句子。
   *
   * 例：`VLAM 的血缘与参考源（三个本地路径）：` 后面才是真正的三条路径。
   * 切在这里只会得到一个没有检索锚点的短语——与"拿 `# 架构` 当 L0"同样退化，
   * 所以直接判定无有效首句，让调用方继续看下一行。
   */
  if (/[:：]$/.test(line)) return "";

  // 候选过短或本身是碎片（切在括号内、结尾悬空），说明这个边界不是真正的
  // 句子结束，继续往后找下一个硬边界。
  let from = 0;
  for (let guard = 0; guard < 8; guard++) {
    const end = nextSentenceEnd(line, from);
    if (end < 0) break;
    const cand = line.slice(from, end).trim();
    if (cand.length >= MIN_SENTENCE && !isDegenerateAbstract(cand)) return cand;
    from = end;
  }
  // 窗口内没有可用硬边界：整行本就不长就整行留下（切它只会丢信息），
  // 除非整行本身就是碎片，那继续按停顿切或退回调用方换行。
  if (line.length <= SENTENCE_WINDOW && !isDegenerateAbstract(line)) return line;
  const clause = sentenceByClauses(line);
  if (clause && clause.length >= MIN_SENTENCE) return clause;
  return cleanTail(truncateChars(line, FALLBACK_SLICE));
}

/**
 * 去掉行首列表符号：`- `、`> `、`1. `、`1) `、`(1) `。
 *
 * 只剥 `[-*+>\d.\s]` 会让 `1) E:\temp\OpenViking…` 留下孤立的 `)`，
 * 摘要开头挂个括号既难看也影响关键词匹配。
 */
function stripListMarker(raw: string): string {
  return raw.trim().replace(/^(?:[-*+>]\s*|\(?[0-9]{1,3}[.)]\s*)+/, "").trim();
}

/** 收尾悬空标点：兜底切片停在逗号/冒号处不影响可读性，但会触发质量闸门，先去掉。 */
function cleanTail(s: string): string {
  return s.replace(/[，,、：:；;（(\[【—\s]+$/, "").trim();
}

/** 按长度截断并尽力停在标点处（不腰斩句子）。 */
function truncateChars(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = backOffIdentifier(t.slice(0, max), t[max]);
  let best = -1;
  for (let i = cut.length - 1; i >= max * 0.5; i--) {
    const ch = cut[i]!;
    if ("。！？；".includes(ch)) {
      best = i;
      break;
    }
    // ASCII 句点只有后接空白/行尾才是句子结束，否则是标识符或路径里的点
    if ((".!?".includes(ch) || "，、： ".includes(ch)) && (i === cut.length - 1 || /\s/.test(cut[i + 1]!))) {
      best = i;
      break;
    }
  }
  return (best >= 0 ? cut.slice(0, best + 1) : cut).trim();
}

/**
 * 收尾不落在标识符中间。
 *
 * 硬切长度最容易把 `github.copilot-chat\globalStorage` 切成 `...globalS`、
 * 把 `SfeWork.EntityFrameworkCore` 切成 `SfeWork.EntityFrame`——残缺 token
 * 既读不懂，也搜不到（关键词通道按完整 token 匹配）。退回到本段 ASCII 串之前。
 */
function backOffIdentifier(cut: string, next: string | undefined): string {
  const last = cut[cut.length - 1] ?? "";
  // 只有"切在字母/数字上、后面还接着标识符字符"才算腰斩 token；
  // 切在句点等分隔符上不算（`…WPF.` + `Shell` 那种已由句末判定处理）
  if (!next || !/[\w.\-\\/:]/.test(next) || !/[\w]/.test(last)) return cut;
  let i = cut.length - 1;
  while (i >= 0 && /[\w.\-\\/:]/.test(cut[i]!)) i--;
  // 整段都是标识符（没有可退的位置）时保持原样，别退成空串
  return i < 1 ? cut : cut.slice(0, i + 1);
}

/** 悬空结尾：句子被切在介词/连词/标点后，后半截丢了，语义不完整。 */
const DANGLING_TAIL = /[的和与在为把到从对跟及由让使得是了不，,、：:（(\[]$/;

function countOf(s: string, ch: string): number {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

/**
 * L0 质量闸门：判定摘要是否退化到不该进向量索引。
 *
 * L0 是唯一进向量索引的层，且降级路径会被队列记为成功、不再重算——
 * 一个 `WPF.` / `{` / `T06:32:27.` 会永久粘在节点上并让这条记忆检索失效。
 * 所以写入前必须挡一道。只判"结构上是不是碎片"，不判长短：正文本身可能
 * 就只有一句短话（`第一句话。`），那种短是有内容的短，不能一并否掉。
 */
export function isDegenerateAbstract(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (!/[\p{L}\p{N}]/u.test(t)) return true; // 纯符号（`{`、`—`）
  // 时间戳碎片：`T06:32:27.`、`2026-12-21T06:32:27.702Z`（.done 文件的正文就是它）
  if (/^[T]?\d{1,4}[:.\-]\d{1,2}([:.\-]\d{1,2})*[.]?Z?$/i.test(t)) return true;
  if (/^[\d\-:.TZ\s]+$/i.test(t)) return true;
  if (DANGLING_TAIL.test(t)) return true; // 悬空结尾 `…在 TemplateWPF.`
  // 结尾是孤立的单字符（`…csproj）是 E`、`…位于 %APPDATA%` 之类被硬切的残段）
  if (/(?:^|\s)[\w%]{1,2}$/.test(t)) return true;
  /**
   * 括号/引号未闭合：说明切在了结构中间，句子不完整。
   *
   * 也是 JSON / 代码片段被当成摘要的信号（`{"rows":[{"uri":"…` 这种
   * 归档正文切片必然左括号远多于右括号）。
   */
  for (const [open, close] of [["（", "）"], ["(", ")"], ["[", "]"], ["{", "}"], ["“", "”"], ["「", "」"]] as const) {
    if (countOf(t, open) !== countOf(t, close)) return true;
  }
  // 只剩一个标识符 + 句点：`WPF.`、`SSH.NET.`、`TemplateWPF.`
  if (/^[\w.\-+/\\:]{1,16}[.!?]$/.test(t) && !/\s/.test(t)) return true;
  /**
   * 含中文却以 ASCII 句点收尾：`TemplateWPF 与 TemplateWPF.`、`…quality-test.`
   *
   * 中文句子结束用「。」，混排正文里 ASCII `.` 后面紧跟的总是标识符的一部分
   * （`TemplateWPF.Web`、`test.ts`），所以这种收尾必然是切在点号上的碎片。
   */
  if (/[\u4e00-\u9fff]/.test(t) && /[A-Za-z0-9_\])][.]$/.test(t)) return true;
  return false;
}

/**
 * 从正文挑一条能过质量闸门的 L0。
 *
 * 逐行取首句，返回首个合格者；全都不合格就返回空串——空 L0 的节点靠关键词
 * 通道（FTS 索引了完整正文）命中，这比拿 `WPF.` 算向量更诚实：坏 L0 会以
 * 错误语义参与召回，把无关内容顶到前面。
 */
export function pickAbstract(body: string, abstractMaxChars: number): string {
  const text = body.trim();
  if (!text) return "";
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s/.test(l) && !/^[-*_=]{3,}$/.test(l) && !/^\|/.test(l));

  let heading = "";
  for (const line of lines) {
    /**
     * 以冒号收尾的行是"标题 + 换行展开列表"，本身不含可检索锚点。
     *
     * 例：`VLAM 的血缘与参考源（三个本地路径）：` 后面才是三条路径。
     * 只取标题会得到没有锚点的短语，只取第一条内容又会丢掉主题——
     * 所以把它留住，与首个可用句子拼成一条 L0。
     */
    if (/[:：]$/.test(line)) {
      if (!heading) heading = line;
      continue;
    }
    const cand = truncate(firstSentence(line), abstractMaxChars);
    if (!cand || isDegenerateAbstract(cand)) continue;
    if (heading) {
      const joined = truncate(`${heading}${cand}`, abstractMaxChars);
      return isDegenerateAbstract(joined) ? cand : joined;
    }
    return cand;
  }
  // 没有可用正文行（全是标题/表格/列表符号）时，取前若干字
  const flat = text.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim();
  const slice = cleanTail(truncateChars(flat, Math.min(FALLBACK_SLICE, abstractMaxChars)));
  return isDegenerateAbstract(slice) ? "" : slice;
}

/**
 * 按字符上限截断，停在边界上。
 *
 * 三级优先：句子结束 → 句内停顿 → 标识符边界。前两级保证不腰斩句子，
 * 第三级保证不出现 `…globalS`、`…是 E` 这种停在 token 中间的残段——
 * 残缺 token 既读不懂，也搜不到（关键词通道按完整 token 匹配）。
 */
export function truncate(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const floor = Math.floor(max * 0.5);
  for (let i = max - 1; i >= floor; i--) {
    if (t[i] === "\n" || isSentenceEnd(t, i)) return t.slice(0, i + 1).trim();
  }
  for (let i = max - 1; i >= floor; i--) {
    if ("，,；;、".includes(t[i]!)) return stripClauseTail(t.slice(0, i + 1));
  }
  return backOffIdentifier(t.slice(0, max), t[max]).trim();
}

/**
 * 构造 L0 生成用的提示词输入。
 *
 * 目录与文件的输入形态不同：目录给子项清单，文件给正文。
 * 统一成"名称 + 内容"两段，便于模型判断这是目录还是条目。
 */
export function buildSummaryPromptContent(input: SummaryInput): { isDir: boolean; content: string } {
  const { node, children, overviewMaxChars, sampleLimit } = input;
  if (node.isDir) {
    const list = (children ?? []).slice(0, sampleLimit);
    const lines = list.map((c) => `- ${c.isDir ? "[目录]" : "[文件]"} ${c.name}${c.abstract ? `：${c.abstract}` : ""}`);
    return { isDir: true, content: `目录名：${node.name}\n子项数：${children?.length ?? 0}\n子项列表：\n${lines.join("\n")}` };
  }
  const body = node.body.trim().slice(0, overviewMaxChars);
  return { isDir: false, content: `名称：${node.name}\n正文：\n${body}` };
}

/**
 * 解析 LLM 返回的 L0/L1。
 *
 * 摘要与概览分两次调用（成本换质量）：单次调用要模型同时输出两种粒度时，
 * 它通常会把概览也写成一句话，或把摘要写成一整段。
 */
export function compactWhitespace(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** 清理模型输出：去围栏、去"摘要："前缀、去引号。 */
export function cleanSummary(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/, "").trim();
  // 长前缀必须排在短前缀之前，否则 `摘要：` 会被 `摘要` 先吃掉一半，留下孤立的 `：`
  s = s.replace(/^(摘要：|概览：|摘要:|概览:|摘要|概览|Abstract:|Overview:)\s*/i, "").trim();
  s = s.replace(/^["'「『](.*)["'」』]$/s, "$1").trim();
  return compactWhitespace(s);
}

/** 目录是否需要刷新 L0（新鲜度阈值）。 */
export function shouldRefreshDir(
  repo: FsRepo,
  dirUri: string,
  ratio: number,
  pendingChanges: number,
): boolean {
  const children = repo.listChildren(asDirUri(dirUri));
  if (!children.length) return false;
  if (children.length <= 2) return true;
  return pendingChanges / children.length >= ratio;
}

/** 侧车文件判断（供 `read` 与 `ls` 复用）。 */
export function isSidecarName(name: string): boolean {
  return name === ABSTRACT_FILE || name === OVERVIEW_FILE;
}

