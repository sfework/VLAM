/**
 * 客户端噪音规则（移植自 OpenViking `openviking_gateway/client-rules.json`）。
 *
 * 单一事实源：召回闸门（`isMetaRequest`）与入库净化（`shouldCaptureConversation`）
 * 都从这里取，避免两处各写一份、规则漂移。
 *
 * 与 OpenViking 的口径差异（有意为之）：
 *  - OV 的 `auxiliary_patterns` 约 90 条、**子串匹配**，用于把请求分类成
 *    auxiliary（不参与会话记账）。VLAM 没有请求分类体系，这些规则只用于
 *    「这条 user 消息是不是用户真实意图」，因此**一律加 `^` 锚定**：
 *    子串匹配会误伤真实提问（「帮我写个 commit message」「给这个模块生成摘要」
 *    都是正当的开发请求，OV 在网关侧把它们判 auxiliary 是对的，
 *    在这里判「跳过召回」则是漏答）。
 *  - 只移植与本地实测流量同族的特征（compact / 摘要 / 标题生成 / 心跳 /
 *    后台任务完成通知），Claude Code 专属的（dream、widget、HOLE FILLER 等）不移植。
 */

/**
 * 噪音标签：客户端拼进 user 消息的框架段，整段剥离。
 *
 * 与 `sanitize.ts` 的 INJECTION_TAGS 不同——那些是**本服务自己**注入的块
 * （防回流），这些是**客户端**注入的（防污染查询词与记忆提取）。
 */
export const NOISE_TAGS = [
  "system-reminder",
  "system_reminder",
  "system_notification",
  "tools_changed_notice",
  "subagent_notification",
  "turn-context",
  "environment_context",
  "environment_details",
  "ide_selection",
  "tagged_files",
  "current_datetime",
  "command-name",
  "command-message",
  "command-args",
  "local-command-caveat",
  "local-command-stdout",
  "skills_instructions",
  "available_skills",
] as const;

/**
 * 元请求文本特征（**必须锚定行首**，见文件头说明）。
 *
 * 三类：上下文压缩 / 摘要与标题生成 / 后台任务与心跳通知。
 * 每条都对应实测出现过的真实流量。
 */
export const META_TEXT_PATTERNS: readonly RegExp[] = [
  // ── 上下文压缩（/compact）──
  /^\s*(?:some of the )?conversation history has been (?:summarized|compacted)/i,
  /^\s*the history is being compacted\b/i,
  /^\s*you (?:were )?originally (?:given|asked) a task\b/i,
  /^\s*(?:please\s+)?(?:create|write|generate|produce)\s+a\s+(?:detailed\s+|concise\s+|brief\s+|short\s+)*(?:summary|checkpoint)\b/i,
  /^\s*(?:summarize|compact)\s+(?:the\s+|this\s+)?(?:conversation|chat|session|context)\b/i,
  /^\s*you are now acting as a compaction engine\b/i,
  /^\s*(?:create|write)\s+a\s+structured summary\b/i,
  /^\s*this message is a direct task, not part of the above conversation\b/i,
  /**
   * 中文同族（客户端本地化时会用）。
   *
   * **不要给中文加 `\b`**：JS 的 `\w` 只含 ASCII，汉字算非单词字符，
   * 「摘要」结尾处不存在词边界，加了 `\b` 会让整条规则永不匹配（实测踩过）。
   * 中文规则改用「后面不再接实义词」的方式收紧，或直接依赖行首锚定。
   */
  // 「（请）生成/写/输出 + （对话）+ 摘要/总结」——必须同时有动词与宾语，
  // 否则「总结这个项目的问题」这类真实提问会被误判。
  /^\s*(?:请|帮我|麻烦)?\s*(?:生成|写|输出|创建|做)\s*(?:一份|一个|一段)?\s*(?:详细的?)?\s*(?:对话|会话|上下文|历史)?\s*(?:总结|摘要)/,
  // 「（对）本次对话 + 做总结」——必须出现对话类宾语。
  /^\s*(?:请|帮我)?\s*(?:对|把)?\s*(?:本次|当前|这段|整个|我们)?\s*(?:对话|会话|上下文|聊天记录)\s*(?:做|进行)?\s*(?:一份|一个)?\s*(?:详细的?)?\s*(?:总结|摘要)/,

  // ── 标题 / 标签 / 跟进建议生成 ──
  // 必须同时出现「命名类名词」与「会话/任务类宾语」：只写动词+name 会误伤
  // 「Generate a name for this function」这类真实开发请求。
  /^\s*(?:generate|create|write|produce|suggest|output)\b[\s\S]{0,60}?\b(?:title|name|slug|label|tags?)\b[\s\S]{0,60}?\b(?:task|session|chat|conversation|branch)\b/i,
  /^\s*reply with a title\b/i,
  /^\s*you are (?:naming|a (?:summarization|focused|permission|autocompletion))/i,
  /^\s*you output only a thread title\b/i,
  /^\s*(?:predict|suggest)\s+\d+-\d+\s+(?:relevant\s+|useful\s+)?(?:follow-up\s+)?(?:questions|messages|prompts)\b/i,

  // ── 后台任务 / 子代理 / 心跳 / 系统通知 ──
  /^\s*<(?:system_notification|tools_changed_notice|system[-_]reminder|subagent_notification|turn-context)\b/i,
  /^\s*\[System[:\s]/,
  /^\s*\[ASYNC (?:DELEGATION|SUBAGENT COMPLETE)/i,
  /^\s*(?:an? )?(?:async |background )?(?:command|task|process|agent|subagent)[\s\S]{0,80}?has (?:completed|finished|failed)/i,
  /^\s*a scheduled (?:reminder|cron event) was triggered\b/i,
  /^\s*this is a periodic heartbeat\b/i,
  /^\s*a new session was started via \/(?:new|reset)\b/i,
];

/** 文本是否命中元请求特征（锚定匹配，行中不作弊）。 */
export function looksLikeMetaRequest(text: string): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  return META_TEXT_PATTERNS.some((re) => re.test(t));
}
