/**
 * 设置项注册表。
 *
 * 参数体系对齐 OpenViking 的四个模型段（embedding / vlm / query_planner / rerank）
 * 与四组行为配置（semantic / retrieval / recall / commit），并刻意保留
 * NLAM 已实测有效的几项（除噪、超时、SQL 行数上限）。
 *
 * 每个参数项声明：类型、默认值、可选校验、用途说明。description 里写明取值依据，
 * 因为这些值的调整依据通常来自实际日志统计而非直觉。
 */

export type SettingType = "int" | "float" | "bool" | "string" | "modelRef";

/** 模型分类（与 models.category 一致）。rerank 走独立协议，见 ModelProvider。 */
export type ModelCategory = "llm" | "embedding" | "rerank";

export interface SettingDef {
  key: string;
  /**
   * 界面显示名（简短中文名）。
   *
   * 为什么不直接用 `key` 或 `description` 当标题：
   *   - `key` 是内部存储变量名（如 gateway_llm），对使用者无意义；
   *   - `description` 写的是取值依据，动辄两三行，列表里会被压缩截断。
   * 因此标题与说明分开：标题负责「这是什么」，description 负责「为什么是这个值」。
   */
  title: string;
  type: SettingType;
  /** 模型绑定期望的分类（type=modelRef 时必填）。 */
  modelCategory?: ModelCategory;
  defaultValue: string;
  description: string;
  /** 可选范围校验（int/float 生效）。 */
  min?: number;
  max?: number;
  /**
   * 锁定：不向用户开放修改（内部实现参数）。
   *
   * 判断标准是「用户改了会不会静默变差」，而不是「重不重要」：
   *  - 纯内部实现细节（队列批大小、采样上限、引擎选择）→ 锁定
   *  - 实测调过之后效果变差的旋钮（MMR、RRF 权重、裁决内部配额）→ 锁定
   *  - 自由文本且格式脆弱、填错就整块功能失效（memory_types）→ 锁定
   *
   * 锁定项不是被删除：读取侧照常生效、当前值照常可见（便于排查），
   * 只是 `SettingsService.set()` 会拒绝写入，界面默认折叠。
   */
  locked?: boolean;
  /** 锁定原因（仅 locked=true 时有意义，展示给用户看）。 */
  lockedReason?: string;
}

/** 解析后的强类型值。 */
export type SettingValue = number | boolean | string;

const MODEL_REF = "modelRef" as const;

/** 设置分组（前端按组渲染）。 */
export const SETTING_GROUPS = [
  { id: "models", title: "模型绑定" },
  { id: "semantic", title: "语义处理（L0/L1）" },
  { id: "retrieval", title: "检索" },
  { id: "recall", title: "每轮召回与装配" },
  { id: "commit", title: "会话提交与提取" },
  { id: "gateway", title: "网关与运维" },
] as const;

export type SettingGroupId = (typeof SETTING_GROUPS)[number]["id"];

export type SettingEntryDef = SettingDef & { group: SettingGroupId };

export const SETTING_DEFS: readonly SettingEntryDef[] = [
  // ── 模型绑定 ──
  { group: "models", key: "gateway_llm", title: "网关主模型", type: MODEL_REF, modelCategory: "llm", defaultValue: "", description: "网关转发主 LLM（模型 id）。客户端传来的 model 会被忽略，一律用本次绑定" },
  { group: "models", key: "memory_llm", title: "记忆与提取模型", type: MODEL_REF, modelCategory: "llm", defaultValue: "", description: "记忆提取 / 冲突合并 / 画像凝练用 LLM" },
  { group: "models", key: "query_planner", title: "规划与裁决模型", type: MODEL_REF, modelCategory: "llm", defaultValue: "", description: "查询规划与召回裁决用 LLM。留空则回退 memory_llm——单模型也能跑，只是意图规划与提取会共用同一模型" },
  { group: "models", key: "embedding_model", title: "向量化模型", type: MODEL_REF, modelCategory: "embedding", defaultValue: "", description: "向量化模型（维度固定 1024）。未配置时检索降级为纯关键词" },
  { group: "models", key: "rerank_model", title: "重排模型", type: MODEL_REF, modelCategory: "rerank", defaultValue: "", description: "Cross-encoder 重排模型。与 LLM / 向量化同构：在「模型」页维护一条 rerank 条目（地址 + 凭据 + 模型名 + 协议），这里选具体模型。未配置时降级为 pointwise 逐条打分" },

  // ── 语义处理（L0/L1） ──
  { group: "semantic", key: "semantic_abstract_max_chars", title: "L0 摘要字数上限", type: "int", defaultValue: "256", min: 32, max: 2000, description: "L0 摘要字数上限。这一层进向量索引，必须短：摘要越长越接近正文，短查询的语义距离就越不稳定" },
  { group: "semantic", key: "semantic_overview_max_chars", title: "L1 概览字数上限", type: "int", defaultValue: "4000", min: 200, max: 20000, description: "L1 概览字数上限。用于导航与预算不足时的退档，不参与向量索引" },
  { group: "semantic", key: "semantic_auto_summary", title: "自动生成摘要", type: "bool", defaultValue: "true", description: "写入时异步生成 L0/L1。关闭则退化为程序化截断（首句/前 N 字），零模型调用但会失去摘要优于原文的检索收益" },
  { group: "semantic", key: "semantic_queue_batch", locked: true, lockedReason: "内部队列批大小，调大易触发上游限流并放大失败面", title: "队列并发批大小", type: "int", defaultValue: "8", min: 1, max: 100, description: "语义队列每批处理条数（并发上限）" },
  { group: "semantic", key: "semantic_queue_interval_ms", locked: true, lockedReason: "内部轮询节奏，调小会造成空转与 CPU 浪费", title: "队列轮询间隔", type: "int", defaultValue: "5000", min: 500, max: 600000, description: "语义队列轮询间隔（毫秒）" },
  { group: "semantic", key: "semantic_overview_sample_limit", locked: true, lockedReason: "确定性采样上限，改动会让同一目录的概览不稳定", title: "目录概览采样上限", type: "int", defaultValue: "32", min: 2, max: 500, description: "目录概览采样上限。子项超过此数时确定性采样，保证重复刷新选中相同样本" },

  // ── 检索 ──
  { group: "retrieval", key: "retrieval_intent_enabled", title: "查询规划开关", type: "bool", defaultValue: "false", description: "查询规划开关（LLM 把消息拆成 0~5 条检索查询）。**默认关闭**：实测关闭后各项指标均更好——探针型命中率 72.2%→83.3%、首位 50%→77.8%；漂移型命中率持平（75%）但精确率 31.7%→35.1%。原因：规划平均耗时 2~3 秒（占全链路 85% 延迟），且改写常偏离原意（把「已重启」写成「重启后需要验证什么」），而 cross-encoder 重排本就是按原话精排，不需要改写" },
  { group: "retrieval", key: "recall_router_enabled", title: "混合路由开关", type: "bool", defaultValue: "true", description: "混合路由：提问含项目专有名词（如 fs_nodes、gateway_llm）时跳过查询规划，原话直查；口语化提问才走规划。实测术语型查询跳过规划更好（NLAM 94.4% vs VLAM 77.8%），口语型必须规划（62.5% vs 87.5%）" },
  { group: "retrieval", key: "retrieval_intent_max_queries", title: "规划查询条数上限", type: "int", defaultValue: "5", min: 1, max: 10, description: "单次查询规划最多产出几条查询" },
  { group: "retrieval", key: "retrieval_intent_timeout_ms", title: "规划超时", type: "int", defaultValue: "3000", min: 200, max: 30000, description: "查询规划超时。超时直接用原始消息检索，不阻塞转发" },
  { group: "retrieval", key: "retrieval_random_chat_skip", title: "闲聊跳过检索", type: "bool", defaultValue: "true", description: "寒暄/闲聊/纯计算类消息跳过检索。这类消息没有可检索锚点，强行召回只会注入噪音" },
  { group: "retrieval", key: "retrieval_score_threshold", title: "向量粗筛下限", type: "float", defaultValue: "0.3", min: 0, max: 1, description: "向量余弦粗筛下限。只负责挡掉明显不相关，不做精准判据——精准判定交给召回裁决" },
  { group: "retrieval", key: "retrieval_level_default", title: "默认检索层级", type: "string", defaultValue: "0", description: "默认检索层级：0=只搜 L0 摘要（推荐），1=搜 L0+L1，2=搜全部。分层越窄召回越准，正文靠 read 按需读" },
  { group: "retrieval", key: "retrieval_keyword_weight", locked: true, lockedReason: "RRF 融合权重经实测标定，改动会直接破坏融合排序", title: "关键词通道权重", type: "float", defaultValue: "1", min: 0, max: 10, description: "RRF 融合中关键词通道权重（两通道按总和自动归一化）" },
  { group: "retrieval", key: "retrieval_vector_weight", locked: true, lockedReason: "RRF 融合权重经实测标定（关键词易被泛词主导，故向量侧更高）", title: "向量通道权重", type: "float", defaultValue: "3", min: 0, max: 10, description: "RRF 融合中向量通道权重。CJK 二元组关键词通道易被泛词主导，故向量侧给更高权重" },
  { group: "retrieval", key: "retrieval_bm25_b", locked: true, lockedReason: "BM25 长度归一化经实测标定为 0.35，改回默认 0.75 会让长条目被短碎片挤掉", title: "BM25 长度归一化", type: "float", defaultValue: "0.35", min: 0, max: 1, description: "BM25 长度归一化强度 b（FTS5 默认 0.75）。越小越不惩罚长文档，避免写得完整的条目被短碎片挤掉" },
  { group: "retrieval", key: "retrieval_single_channel_penalty", locked: true, lockedReason: "单通道惩罚影响两通道一致命中的优势，改动会打乱排序可信度", title: "单通道命中惩罚", type: "float", defaultValue: "0.5", min: 0, max: 1, description: "仅单通道命中（只有关键词或只有向量）的分数惩罚。两通道一致命中的可信度显著更高" },

  // ── 每轮召回与装配 ──
  { group: "recall", key: "recall_enabled", title: "每轮召回开关", type: "bool", defaultValue: "true", description: "每轮自动召回注入总开关" },
  {
    group: "recall",
    key: "recall_turn_reuse",
    title: "整轮注入复用",
    type: "bool",
    defaultValue: "true",
    description:
      "同一条用户消息的重复请求（Agent 工具循环）复用上一次算好的注入块，不再重跑检索与重排。" +
      "**必开**：客户端每轮全量重传历史，实测一条用户消息平均触发 41 次、最多 483 次召回，" +
      "而注入块拼在最后一条 user 消息上——重传会把旧块一起带回，同一块在历史里累积多份，" +
      "实测 92.5% 的注入 token 是重复。同时它消除「同一句话一次注入一次跳过」的自相矛盾" +
      "（实测同一句「我已重启vscode」12 秒内两次判定相反：0.524 注入 / 0.455 跳过），" +
      "并让冷却账本的轮次真正等于用户消息数（否则 recall_dedup_turns=5 实际只冷却 0.12 条消息）。" +
      "对齐 OpenViking 客户端的 promptHash → recallBlock 复用（examples/agent-hook-plugin/lib/flow/prompt.mjs:63）",
  },
  {
    group: "recall",
    key: "recall_meta_request_skip",
    title: "元请求跳过召回",
    type: "bool",
    defaultValue: "true",
    description:
      "识别客户端注入的**非用户意图**消息并跳过召回：`<system_notification>`（后台命令/子代理完成通知）、" +
      "`<tools_changed_notice>`（模型切换）、上下文压缩请求（“Some of the conversation history has been summarized”/" +
      "“Please create a detailed summary”）。这类消息没有检索锚点，实测占注入总量的 **58.4%**" +
      "（其中一条压缩元请求单独触发 467 次注入）。关闭后它们会走正常检索，" +
      "而重排阈值 0.5 挡不住“总结上下文”这种泛词——实测会注入项目文档摘要当噪音",
  },
  { group: "recall", key: "recall_purpose", title: "配额预设", type: "string", defaultValue: "coding", description: "配额预设：coding=侧重资源与技能，chat=侧重近期事件与实体" },
  { group: "recall", key: "recall_max_tokens", title: "注入 token 预算", type: "int", defaultValue: "1600", min: 64, max: 32000, description: "单次召回注入的 token 预算（CJK 按 1.5 token/字估算）。条数由预算自然决定，不是固定 top_k" },
  { group: "recall", key: "recall_detail", title: "档位策略", type: "string", defaultValue: "auto", description: "档位策略：auto=按类别默认档位（events 用 overview，其余用 abstract），abstract/overview/full=全局强制档位" },
  { group: "recall", key: "recall_priority_floor", title: "优先级下限", type: "int", defaultValue: "0", min: 0, max: 100, description: "剔除 `meta.priority` 低于此值的记忆条目（0=关闭）。提取时被要求打 0-100 分：90+ 核心约束、70-89 重要约定、50-69 一般事实、<50「不值一提」。提示词里写了 <50 宁可不输出，但存量脏数据与 MCP 手工写入不受约束，靠本项兜底。**只作用于显式带 priority 的节点**——资源与技能不写该字段，因此不会被误杀。建议 50：实测低于此分的条目既短又泛，注入后只会挤掉有效上下文" },
  { group: "recall", key: "recall_priority_weight", title: "优先级偏置强度", type: "float", defaultValue: "15", min: 0, max: 100, description: "装配阶段按 priority 微调候选顺序的强度（0=关闭），**单位是名次**：即 priority 相差 100 分时最多允许挪动多少个名次。默认 15 → 相差 40 分约挪动 6 个名次，足以让同分带里的核心约束上位，不足以把第 1 名换到最后。为什么不用分数做基数：RRF 融合分前几名挤在 85%~100% 的窄带里，乘在分数上会让 priority 反过来主导排序、等于推翻相关性判定；改成名次为单位后，取值含义与候选池规模（实测 40~200 条）无关。设成 100 等于让 priority 完全接管排序，不要这么用。**只影响装配顺序，不影响精排之后的顺序**：rerank / pointwise 的输出是模型给的相关性结论，再覆盖等于撤销那一步" },
  { group: "recall", key: "recall_dedup_turns", title: "跨轮去重轮数", type: "int", defaultValue: "5", min: 0, max: 100, description: "跨轮去重冷却轮数：已注入过的条目在后续 N 次召回中跳过。0=关闭（会导致同一记忆反复注入）" },
  { group: "recall", key: "recall_inject_top_k", title: "注入条数上限", type: "int", defaultValue: "3", min: 1, max: 50, description: "最终注入条数上限，**仅在精排未生效时**起作用（重排/逐条打分/LLM 裁决都失败或未配置）。实测：top-5 精确率 23.3%，top-3 精确率 37.0% 而命中率不变——截断越紧精确率越高。精排生效时条数由 `recall_rerank_max_keep` 决定（它输出的是模型的相关性结论，再套固定 top_k 等于撤销那一步）" },
  { group: "recall", key: "recall_arbiter_enabled", title: "LLM 裁决开关", type: "bool", defaultValue: "false", description: "LLM 相关性裁决**全局**开关。默认关闭：实测术语型查询用 top-3 截断（精确率 37%）优于裁决（35.4%）且省掉每轮 4-8 秒。若要只在漂移查询上裁决，保持本项 false 并开启 recall_arbiter_on_drift" },
  { group: "recall", key: "recall_rerank_enabled", title: "交叉编码器重排开关", type: "bool", defaultValue: "true", description: "用当前绑定的重排模型对候选逐条打分（query 与文档一起送进模型，而非分别编码）。实测正确答案得 0.768 排第 1、无关项 0.363，是解决语义漂移的主力手段。具体用哪个模型在「模型绑定 → 重排模型」中切换，条目里的「协议」需与供应商匹配（DashScope 服务化路径 / 通用 /rerank），选错会调用 404 并静默退回不重排——可在「召回诊断」页看裁决状态确认是否真的重排成功。未绑定时自动降级为逐条打分" },
  { group: "recall", key: "recall_rerank_min_score", title: "重排分数下限", type: "float", defaultValue: "0.5", min: 0, max: 1, description: "重排相关性分下限（0~1）。实测（qwen3.7-text-rerank）：正确答案 0.64~1.0、同主题干扰 0.32~0.54、无关/闲聊 0.18~0.36，0.5 能完整保留正确项而滤掉干扰与噪音。旧值 0.2 太松，加上旧逻辑\"至少保一条\"兜底，导致无关查询也稳定注入一条噪音" },
  { group: "recall", key: "recall_rerank_max_keep", title: "重排保留条数", type: "int", defaultValue: "5", min: 1, max: 20, description: "重排后最多保留条数（再受 recall_max_tokens 约束）" },
  { group: "recall", key: "recall_rerank_timeout_ms", title: "重排超时", type: "int", defaultValue: "30000", min: 1000, max: 120000, description: "重排调用超时。单次批量请求（所有候选一次送）通常 1~3 秒" },
  { group: "recall", key: "recall_arbiter_on_drift", title: "漂移查询放宽装配", type: "bool", defaultValue: "true", description: "按需装配：仅当提问**不含**项目术语（语义漂移查询）时，才放宽装配（配额置空、候选统一降到 abstract 档、预算 ×8）以便把深名次的答案送进后续精排。实测漂移查询里正确答案的向量余弦系统性低于无关项（0.436~0.547 vs 0.571~0.701），常排第 8~36 名，必须靠重排挑出来；术语型查询前几名就是答案，按配额收敛更快更省。**注意本项不控制重排本身**——cross-encoder 重排由 `recall_rerank_enabled` 独立决定，对所有路由都生效（实测 0.5 阈值是精确率的主要守卫：注入轮 top 分中位 0.715、跳过轮 0.455）" },
  { group: "recall", key: "recall_pointwise_enabled", title: "逐条打分开关", type: "bool", defaultValue: "true", description: "Pointwise 重排（推荐）：对每条候选**独立**问一次\"能否回答该问题\"并打分，并行执行。实测正确答案稳定得 10 分、无关项 0 分，8 条并发约 3.8 秒。相比 listwise 裁决（一次给多条让模型挑）更准且不随条数变慢" },
  { group: "recall", key: "recall_pointwise_concurrency", title: "逐条打分并发数", type: "int", defaultValue: "8", min: 1, max: 32, description: "Pointwise 打分的并发数。并发高则延迟低但更容易触发上游限流，实测 8 是平衡点" },
  { group: "recall", key: "recall_pointwise_timeout_ms", title: "逐条打分超时", type: "int", defaultValue: "30000", min: 1000, max: 120000, description: "单条打分超时。实测单条约 1~1.5 秒，30 秒足够覆盖限流退避" },
  { group: "recall", key: "recall_pointwise_min_score", title: "逐条打分下限", type: "int", defaultValue: "4", min: 0, max: 10, description: "Pointwise 保留分数下限（0-10）。低于此分视为不相关；实测正确答案 10 分、干扰项 1-5 分、无关项 0 分" },
  { group: "recall", key: "recall_pointwise_max_keep", title: "逐条打分保留条数", type: "int", defaultValue: "5", min: 1, max: 20, description: "Pointwise 重排后最多保留条数（再受 recall_max_tokens 约束）" },
  { group: "recall", key: "recall_arbiter_timeout_ms", title: "裁决超时", type: "int", defaultValue: "15000", min: 200, max: 120000, description: "召回裁决超时。需留足上游限流退避的余量：实测单次约 800ms，但遇到 429 退避重试会到 3-6 秒，定 4000 会导致裁决频繁超时并退化为全注入（等于放弃过滤）" },
  { group: "recall", key: "recall_arbiter_max_bullets", locked: true, lockedReason: "裁决输出条数直接等于注入条数，改动绕过 token 预算约束", title: "裁决要点上限", type: "int", defaultValue: "6", min: 1, max: 20, description: "裁决输出的要点上限。裁决同时承担摘要压缩，输出条数就是最终注入条数" },
  {
    group: "recall",
    key: "recall_arbiter_input_limit",
    /**
     * 曾设为 locked，现已开放：它就是漏答的首要闸门，调参时必然要动它。
     * 风险由 min/max（1~200，上限即 CANDIDATE_POOL）与下面的代价说明兜住。
     */
    title: "精排候选上限",
    type: "int",
    defaultValue: "60",
    min: 1,
    max: 200,
    /**
     * 数值依据（462 条真实记忆 + 35 条人工标注探针，NSMS 项目）：
     *
     * 漏答**不是**检索或重排的错——打开向量通道后，6 道漏答题的期望节点检索名次是
     * 1/2/6/34/1/3，全量送评时重排分 0.746~0.972 且都排第 1。真正卡住的是这个上限：
     * 装配产出 198 条，只送前 N 条进精排，排第 34 与第 100 名的正确答案根本没被
     * 送到模型面前。旧值 12 截断了 45 个期望节点中的 5 个（11.1%）。
     *
     * 为什么是 60 而不是 30：实测 30 仍救不回排第 34 名的那条，60 才够。
     *
     * 延迟代价可忽略（cross-encoder 是单次批量请求）：送 12 条 117ms、30 条 123ms、
     * 200 条 367ms（中位），单轮总预算 recall_total_timeout_ms=8000 远未触及。
     *
     * **注意本项也是 LLM 裁决（listwise）的候选上限**，而裁决的代价与重排完全不同：
     * 实测 30 条约 2400 tokens、单次 3-5 秒，200 条会超时并退化为全注入（精确率崩溃）。
     * 默认 `recall_arbiter_enabled=false` 时走不到裁决，若将来开启裁决需重新评估本值。
     */
    description:
      "送进精排的候选条数上限（装配后按相关度排序，超出部分根本没机会被模型看到）。" +
      "**cross-encoder 重排（当前生效路径）是单次批量请求，放宽代价可忽略**：实测送 12 条 117ms、60 条约 160ms、200 条 367ms。" +
      "实测旧值 12 会截断 11.1% 的正确答案（含装配第 34、100 名的），是漏答的首要原因；60 是覆盖到第 34 名的最小档位。" +
      "**但两条降级路径的代价完全不同，若启用需调回**：" +
      "① `recall_pointwise_enabled`（无重排端点时生效）是**每条一次调用**，实测单批（并发 8）约 6 秒，60 条 = 8 批 ≈ 48 秒，且该分支不受 `recall_total_timeout_ms` 拦截；" +
      "② `recall_arbiter_enabled` 的 listwise 裁决，60 条约 4800 tokens 易超时并退化为全注入（精确率崩溃），需回到 30 左右。",
  },
  { group: "recall", key: "recall_total_timeout_ms", title: "单轮召回总预算", type: "int", defaultValue: "8000", min: 500, max: 120000, description: "单轮召回总预算。超出则用已拿到的候选直接渲染，不再等后续环节" },
  { group: "recall", key: "recall_query_carry", title: "续接复用查询", type: "bool", defaultValue: "true", description: "续接指令（开始实施/继续/已重启等）复用同会话上一次有效查询词" },
  { group: "recall", key: "recall_profile_inject", title: "常驻画像注入", type: "bool", defaultValue: "true", description: "profile.md 与 soul.md 作为常驻上下文注入（不进检索）。这两份是恒定身份与规则，检索命中与否都该在" },
  { group: "recall", key: "recall_mmr_lambda", locked: true, lockedReason: "MMR 实测有害（λ=0.75 让正确答案从第 8 名退到第 11 名），默认必须关闭", title: "MMR 多样性强度", type: "float", defaultValue: "0", min: 0, max: 1, description: "MMR 多样性重排强度：0=关闭（推荐），越大越偏向去重同主题条目。**实测有害**：λ=0.75 时正确答案本身与已选条目同主题，多样性惩罚正好把它压下去——「已重启」的正确答案从第 8 名退到第 11 名、「数据库连接」从第 2 名退到第 6 名。故默认 0 且不开放修改" },

  // ── 会话提交与提取 ──
  { group: "commit", key: "commit_message_threshold", title: "提交消息阈值", type: "int", defaultValue: "20", min: 1, max: 1000, description: "累积多少条新消息触发一次提交（归档 + 记忆提取）" },
  { group: "commit", key: "commit_idle_minutes", title: "空闲提交分钟数", type: "int", defaultValue: "30", min: 1, max: 1440, description: "会话空闲多少分钟后自动提交，防长会话永不提取" },
  { group: "commit", key: "commit_keep_recent", title: "保留最近消息数", type: "int", defaultValue: "10", min: 0, max: 200, description: "提交时保留最近 N 条消息不归档，供下一轮上下文衔接" },
  { group: "commit", key: "commit_min_interval_seconds", locked: false, title: "最小提交间隔", type: "int", defaultValue: "300", min: 0, max: 86400, description: "两次提交的最小间隔，防频繁提交放大模型调用" },
  { group: "commit", key: "commit_max_retries", title: "失败重试上限", type: "int", defaultValue: "3", min: 0, max: 10, description: "同一提交连续失败几次后停止自动重试。调度器每 60 秒扫一次，若永久性失败（模型未配置、内容超长）不设上限，会无限重试并持续消耗模型调用；达到上限后记录保留为 failed，可在会话页手工重试" },
  { group: "commit", key: "conversation_tool_max_chars", title: "工具输出入库上限", type: "int", defaultValue: "0", min: 0, max: 1000000, description: "tool 角色内容入库的字符上限，0=不截断（默认，保留完整审计痕迹）。设为正数可防止超长工具输出挤占记忆提取的 60KB transcript 预算" },
  { group: "commit", key: "memory_types", locked: true, lockedReason: "自由文本格式（逗号分隔的类型名），填错会让记忆提取整块失效", title: "启用记忆类型", type: "string", defaultValue: "profile,preferences,entities,events,cases,experiences", description: "启用的记忆类型（逗号分隔）：profile/preferences/entities/events/cases/trajectories/experiences/rules。经验沉淀（experiences）也由本项控制，无需额外开关" },
  { group: "commit", key: "profile_refine_enabled", title: "画像自动凝练", type: "bool", defaultValue: "true", description: "每次会话提交提取到变更后，自动把新增/更新的记忆合并进 `profile.md`。**建议开启**：profile.md 走快照常驻注入，不参与检索、裁决与冷却账本——召回链路里所有无效内容过滤都绕过了它，写进过时内容就会每轮误导模型且无法自我纠正。凝练失败/返回空/输出超长时一律保留原文，不会写坏现有画像；代价是每次有变更的提交多一次模型调用" },
  { group: "commit", key: "profile_max_chars", title: "画像字数上限", type: "int", defaultValue: "1200", min: 200, max: 8000, description: "凝练后 `profile.md` 的字数上限。它是每轮都进提示词的常驻段，按 1.5 token/字估算，1200 字约 1800 tokens——与单次召回注入预算（recall_max_tokens 默认 1600）同量级，再大就会挤占真实上下文。模型输出超过本上限的 120% 时判定为未遵守约束，保留原文而不强行覆盖" },

  // ── 网关与运维 ──
  { group: "gateway", key: "session_max_age_hours", title: "会话最长寿命", type: "int", defaultValue: "12", min: 1, max: 720, description: "会话最长寿命（小时）。超龄即重建快照并重置游标，防跨天对话继承旧项目上下文。这是会话快照唯一的失效判据（原「TTL」项从未生效，已移除）" },
  { group: "gateway", key: "gateway_debug_payload", title: "诊断负载记录", type: "bool", defaultValue: "false", description: "诊断开关：记录消息骨架与项目路径解析来源，排查客户端协议差异时临时开启" },
  { group: "gateway", key: "gateway_forward_timeout_minutes", title: "上游等待超时", type: "int", defaultValue: "60", min: 0, max: 1440, description: "网关上游等待超时（分钟）。推理模型深度思考需宽超时" },
  { group: "gateway", key: "gateway_stream_idle_warn_seconds", title: "流式静默告警阈值", type: "int", defaultValue: "60", min: 0, max: 3600, description: "流式转发上游静默告警阈值（秒），仅记日志不断流" },
  { group: "gateway", key: "sql_query_max_rows", title: "SQL 返回行数上限", type: "int", defaultValue: "200", min: 1, max: 5000, description: "SQL 工具单次返回行数上限，超出截断并提示（防撑爆模型上下文）" },
  { group: "gateway", key: "log_retention_days", title: "日志保留天数", type: "int", defaultValue: "30", min: 1, max: 3650, description: "日志保留天数。调度器启动即清理一次，之后每 6 小时按天粒度删过期分片（{DATA_DIR}/Logs/yyyy/MM/dd 整目录）与 service/*.log" },
];

const DEF_MAP = new Map(SETTING_DEFS.map((d) => [d.key, d]));

export function getSettingDef(key: string): SettingDef | undefined {
  return DEF_MAP.get(key);
}

/** 校验字符串值是否符合定义；返回错误信息或 null。 */
export function validateSettingValue(def: SettingDef, raw: string): string | null {
  switch (def.type) {
    case "int": {
      const n = Number(raw);
      if (!Number.isInteger(n)) return `${def.key} 需为整数`;
      if (def.min !== undefined && n < def.min) return `${def.key} 不能小于 ${def.min}`;
      if (def.max !== undefined && n > def.max) return `${def.key} 不能大于 ${def.max}`;
      return null;
    }
    case "float": {
      const n = Number(raw);
      if (!Number.isFinite(n)) return `${def.key} 需为数字`;
      if (def.min !== undefined && n < def.min) return `${def.key} 不能小于 ${def.min}`;
      if (def.max !== undefined && n > def.max) return `${def.key} 不能大于 ${def.max}`;
      return null;
    }
    case "bool":
      return raw === "true" || raw === "false" ? null : `${def.key} 需为 true/false`;
    case "modelRef":
    case "string":
      return null;
  }
}

/** 按类型把字符串解析为强类型值（越界取默认值，保证读取侧永不抛错）。 */
export function parseSettingValue(def: SettingDef, raw: string): SettingValue {
  switch (def.type) {
    case "int": {
      const n = Number(raw);
      if (!Number.isInteger(n)) return Number(def.defaultValue);
      if (def.min !== undefined && n < def.min) return Number(def.defaultValue);
      if (def.max !== undefined && n > def.max) return Number(def.defaultValue);
      return n;
    }
    case "float": {
      const n = Number(raw);
      if (!Number.isFinite(n)) return Number(def.defaultValue);
      if (def.min !== undefined && n < def.min) return Number(def.defaultValue);
      if (def.max !== undefined && n > def.max) return Number(def.defaultValue);
      return n;
    }
    case "bool":
      return raw === "true";
    default:
      return raw;
  }
}
