/**
 * 从请求正文解析工作区路径（无法传自定义 header 的客户端兜底定位项目）。
 *
 * VS Code 类客户端会把 <workspace_info> 段（形如 "- d:\Work\MyProject"）放进提示词；
 * pi / Claude Code 等 CLI 类客户端无该段，但在 system 提示中固定注入工作目录：
 *   - pi v1.x：`<cwd>\nD:/Work/MyProj\n</cwd>` 段（反斜杠已转正斜杠）；
 *   - pi 旧版/扩展、Claude Code（<env> 块）：`Working directory: <path>` 行
 *     （含 Primary/Current 前缀变体，大小写不敏感）。
 * 均为 Windows/Unix 绝对路径，段缺失时按此顺序解析。
 *
 * 收紧口径：只认 <workspace_info> 段内的路径；段缺失时仅在指令消息
 * （system 或其别名 developer）内兜底。用户消息与工具返回常含目录列表等
 * "- C:\..." 文本，纳入扫描会被登记成垃圾项目。
 */

import { stripInjectionTags } from "../utils/sanitize.js";

interface MessageLike {
  role?: unknown;
  content?: unknown;
}

/** 指令角色：system 或其别名 developer（pi 等 reasoning 客户端发 developer）。 */
function isInstructionRole(role: unknown): boolean {
  return role === "system" || role === "developer";
}

/** 路径解析结果：path 为 null 表示解析失败；source 标明命中的分支，便于诊断归属跳变。 */
export interface WorkspacePathHit {
  path: string | null;
  source:
    | "workspace_info"
    | "cwd_section"
    | "cwd_line"
    | "sys_path"
    | "none";
}

/** 从 OpenAI chat body 解析工作区路径；解析不到返回 null，任何异常都吞掉。 */
export function parseWorkspacePath(body: unknown): string | null {
  return parseWorkspacePathDetailed(body).path;
}

/**
 * 同 parseWorkspacePath，但返回命中分支。
 *
 * 归属跳变排查需要知道"路径是从哪来的"：<workspace_info> 段的路径与
 * system 里兜底扫出来的路径可信度不同，只看最终值无法区分是客户端换了工作区，
 * 还是兜底扫描扫到了残留文本。
 */
export function parseWorkspacePathDetailed(body: unknown): WorkspacePathHit {
  try {
    const messages = (body as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages)) return { path: null, source: "none" };

    // 只在 system/developer（指令消息）里找环境段：用户消息与工具返回常含
    // 目录列表、代码行、注入块的原文，扫它们会把工具输出登记成项目。
    const system: string[] = [];
    for (const item of messages) {
      if (!item || typeof item !== "object") continue;
      const msg = item as MessageLike;
      if (isInstructionRole(msg.role)) collectText(msg.content, system);
    }

    // <workspace_info> 取**最后一处**：客户端每轮全量重传历史，"第一处"可能是
    // 几天前另一项目留下的环境段——实测一条 11-17 的 NSMS workspace_info
    // 让后续全部请求都被判成 NSMS 项目。
    const sysText0 = system.join("\n");
    const fromSystem = lastWorkspaceInfoPath(sysText0);
    if (fromSystem) return { path: fromSystem, source: "workspace_info" };

    // 兜底扫描前先剥掉网关注入段（<prompts>/<memory>/<project>/<recalled> 等）：
    // 客户端会把上一轮注入内容原样带回，其中的 `<project> path: ...` 与画像正文里的
    // 路径会被误判成本轮工作目录，造成项目归属跳变（2026-12-18 归属错乱排查）。
    const sysText = stripInjectionTags(sysText0);
    // pi 类 CLI：<cwd> 段 > cwd 标注行 > 行首盘符兜底
    const cwdSection = matchCwdSection(sysText);
    if (cwdSection) return { path: cwdSection, source: "cwd_section" };
    const cwdLine = matchCwdLine(sysText);
    if (cwdLine) return { path: cwdLine, source: "cwd_line" };
    const sysPath = matchPath(sysText);
    if (sysPath) return { path: sysPath, source: "sys_path" };
    return { path: null, source: "none" };
  } catch {
    return { path: null, source: "none" };
  }
}

/**
 * 从文本里取**最后一处** `<workspace_info>` 段内的路径。
 *
 * 用最后一处而不是第一处：客户端每轮重传历史，靠前的位置可能是旧项目残留；
 * 最新一轮的环境段才代表当前工作区。段内以 `</workspace_info>` 收口，
 * 避免越界扫到后续对话正文。
 *
 * **缺闭合标签时直接放弃**：早先的实现按 `slice(tag)` 切到文末，一旦客户端
 * 或工具返回里出现未闭合的开标签，后续所有正文都会被当成工作区段扫描。
 * 实测（2026-12-19）：一次 grep 返回的行 `tool-defs.ts:32:    name: "search",`
 * 被切成路径登记成了伪项目 `e:/code/vlam/src/mcp/tool-defs.ts:32:...`。
 */
function lastWorkspaceInfoPath(text: string): string | null {
  if (!text) return null;
  const OPEN = "<workspace_info>";
  const CLOSE = "</workspace_info>";
  const tag = text.lastIndexOf(OPEN);
  if (tag < 0) return null;
  const close = text.indexOf(CLOSE, tag);
  if (close < 0) return null;
  return matchPath(text.slice(tag + OPEN.length, close));
}

/** content 可能是字符串，或 [{type:"text",text:"..."}] 块数组。 */
function collectText(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    if (content) out.push(content);
    return;
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        out.push((block as { text: string }).text);
      }
    }
  }
}

/**
 * 匹配形如 "- d:\Work\MyProject"（或裸 Windows 盘符路径）的行。
 *
 * 必须停在行尾或成对/空白分隔的中文标点处：客户端会把上一轮回复原样带回，
 * 而回复里常含 Markdown 链接（`[x.ts](E:/Code/NLAM/scripts/x.ts:10)`）与
 * 代码引用，贪婪吃到行尾会把"文件路径 + 行号"整个当成项目登记——
 * 实测因此产生垃圾项目 `e:/code/nlam/scripts/eval-recall.ts:10`，其记忆为空、
 * 召回恒为 0 条。
 */
export function matchPath(text: string): string | null {
  if (!text) return null;
  const re = /(?:^|\n)[ \t]*(?:[-*][ \t]*)?([a-zA-Z]:[\\/][^\r\n]*)/;
  const m = re.exec(text);
  if (!m) return null;
  const p = trimPathTail((m[1] ?? "").trim());
  return isUsableProjectPath(p) ? p : null;
}

/**
 * 裁掉路径尾部夹带的非路径内容：
 *  - 行号后缀（`:12`、`:32:`、`#L12`）——遇 `:数字` 即截断，但**不吃盘符** `e:`；
 *  - Markdown 链接/标签的闭合括号与 `>`；
 *  - 中文标点（客户端提示词里常见"路径，说明"式写法）；
 *  - 反引号、引号、分号等代码块残留。
 *
 * 行号必须按「`:` 紧跟数字」识别，且不能是路径首段的盘符冒号：
 * 早先用 `[:#]L?\d+$` 只匹配串尾，`tool-defs.ts:32:    name: "search",`
 * 这种串的 `:32` 在中间，正则不命中，尾部的 `name: "search",` 就被当成目录名。
 */
function trimPathTail(raw: string): string {
  let p = raw.replace(/[`"'’”]+$/, "");
  // 行号/列号：第一个「非盘符冒号 + 数字」处截断
  const lineNo = firstLineNumberColon(p);
  if (lineNo > 0) p = p.slice(0, lineNo);
  // 遇到中文标点即视为路径结束
  const cut = p.search(/[，。；：、！？（）【】「」《》]/);
  if (cut >= 0) p = p.slice(0, cut);
  // 括号/标签闭合
  p = p.replace(/[)\]}>]+$/, "");
  return p.trim();
}

/**
 * 找出「行号冒号」的位置（`x.ts:32` 的 `:`），无则返回 -1。
 *
 * 不能用负向前瞻排除盘符：`e:` 与 `.ts:32` 的前一个字符都是字母。
 * 盘符只能按**位置**排除——索引 1 且前一位是字母、后一位是 `/` 或 `\` 才是盘符。
 */
function firstLineNumberColon(p: string): number {
  for (let i = 0; i < p.length - 1; i++) {
    if (p[i] !== ":" || !/\d/.test(p[i + 1]!)) continue;
    const isDrive = i === 1 && /[a-zA-Z]/.test(p[0]!) && /[\\/]/.test(p[2] ?? "");
    if (isDrive) continue;
    return i;
  }
  return -1;
}

/**
 * 是否像"项目目录"而不是"某个文件"。
 *
 * 三层校验（任一层不过即拒绝）：
 *  1) 必须是绝对路径；
 *  2) **每个路径段**都得是合法目录名——含空白、引号、`<>|*?`、非盘符冒号、
 *     中文标点的段一律拒绝。早先只检查末段扩展名，于是
 *     `e:/code/vlam/src/mcp/tool-defs.ts:32:    name: "search",`（grep 的返回行）
 *     末段是 `name: "search",`（无扩展名）反而通过了校验，登记成伪项目；
 *  3) 首段（盘符/UNC 宿主）之外不接受带点的段，末段另做源码扩展名黑名单。
 */
export function isUsableProjectPath(p: string | null | undefined): p is string {
  if (!p) return false;
  if (!isAbsolutePath(p)) return false;
  // 盘符后必须有内容（`e:/` 允许）
  if (/^[a-zA-Z]:[\\/]?$/.test(p)) return true;
  const trimmed = trimPathTail(p);
  const segs = trimmed.split(/[\\/]/).filter(Boolean);
  if (!segs.length) return false;
  // 除首段（`e:` 或 UNC 宿主）外，每段都必须是合法目录名
  for (let i = 1; i < segs.length; i++) {
    if (!isDirSegment(segs[i]!)) return false;
  }
  const lastSeg = segs[segs.length - 1]!;
  if (lastSeg === "." || lastSeg === "..") return false;
  // 文件扩展名黑名单（目录名极少带这些后缀）
  return !/\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|cs|csproj|sln|slnx|py|go|rs|java|cshtml|html|css|scss|yml|yaml|sql|sh|bat|ps1|dll|exe|png|jpe?g|gif|svg|pdf|log|config|xml|toml|lock)$/i.test(lastSeg);
}

/**
 * 单个目录名是否合法。
 *
 * 拒绝集来自实测踩坑：工具返回的代码行、JSON 片段、Markdown 链接被当成路径段。
 * 允许空格（`C:\Program Files`、`My Projects` 这类真实目录），
 * 但拒绝引号、通配符、重定向符、冒号、逗号分号与中文标点——这些只可能出现在
 * 被误抓的代码/文本行里，不可能是真实目录名。
 */
function isDirSegment(seg: string): boolean {
  if (!seg) return false;
  if (/["'`<>|*?:;,，。；：、！？]/.test(seg)) return false;
  // 连续空白、首尾空白、以括号引号收尾：都是抓行抓歪的特征
  if (/\s{2,}/.test(seg) || seg !== seg.trim()) return false;
  return /^[\p{L}\p{N}._@+\-()\[\] ]+$/u.test(seg);
}

/**
 * 匹配 system 内的 <cwd> 段（pi v1.x 系统提示固定渲染为
 * `<cwd>\nD:/Work/MyProj\n</cwd>`）。取段内首行，仅当值为绝对路径时采用。
 */
export function matchCwdSection(text: string): string | null {
  if (!text) return null;
  const m = /<cwd>[ \t]*\r?\n?[ \t]*([^\r\n<]*)/.exec(text);
  if (!m) return null;
  const p = trimPathTail((m[1] ?? "").trim());
  return isUsableProjectPath(p) ? p : null;
}

/**
 * 匹配 cwd 标注行：pi（"Current working directory: ..."，含行尾括号注释）、
 * Claude Code（"Working directory: ..."、"Primary working directory: ..."）与
 * VS Code 智能体（同文案但带 "- " / "* " bullet 前缀）。值非绝对路径时返回 null。
 */
export function matchCwdLine(text: string): string | null {
  if (!text) return null;
  const re = /^[ \t]*(?:[-*][ \t]*)?(?:(?:primary|current) )?working directory:[ \t]*(.+?)[ \t]*$/im;
  const m = re.exec(text);
  if (!m) return null;
  const p = trimPathTail((m[1] ?? "").replace(/\s*\([^)]*\)[ \t]*$/, "").trim());
  return isUsableProjectPath(p) ? p : null;
}

/** 绝对路径判定：Windows 盘符 / UNC / Unix 根起头。 */
function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}

/** 路径解析的兜底入口：能拿到路径但不像项目目录时，按解析失败处理。 */
export function isProjectPathLike(p: string | null | undefined): boolean {
  return isUsableProjectPath(p);
}

