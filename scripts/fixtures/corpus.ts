/**
 * 合成语料生成器：为质量测试造出「记忆 + 提问 + ground truth」三件套。
 *
 * 为什么不用真实数据：真实记忆没有标注，无法客观判定"这条是否相关"。
 * 用 LLM 判定又受额度限流、不可复现（NLAM 里 sim-judge 的教训）。
 * 这里让**语料自带答案**——每条记忆在生成时就绑定"该回答哪些提问"，
 * 判定变成集合运算，结果确定、可复现、零 LLM 判定成本。
 *
 * 难度分级（否则测不出真实质量）：
 *   - `literal`    词面重合：提问几乎复述记忆（最简单，任何检索都能过）
 *   - `paraphrase` 语义改写：同义不同词（向量通道的主战场）
 *   - `terse`      极短指代：2-6 字锚点，锚点弱易被泛词淹没
 *   - `colloquial` 口语化：用户真实语气的冗余表达
 *
 * 每个主题内多条记忆共享主语词（如"网关"），因此天然构成**同主题干扰组**，
 * 用来测区分力——只命中主题词的检索会把同组干扰项一起捞上来。
 */

export type Difficulty = "literal" | "paraphrase" | "terse" | "colloquial";

export type MemoryType = "preferences" | "entities" | "events" | "experiences" | "rules";

/** 一条合成记忆（含它该回答的提问）。 */
export interface SyntheticMemory {
  /** 稳定 key（写入与断言用）。 */
  key: string;
  type: MemoryType;
  content: string;
  /** 是否属于同主题干扰组（同组内的记忆共享主语词）。 */
  distractorGroup?: string;
}

export interface SyntheticQuestion {
  /** 提问原文。 */
  q: string;
  difficulty: Difficulty | "skip";
  /** 期望命中的记忆 key；空数组 = 期望什么都不召回。 */
  expect: string[];
  /** 干扰项 key：同主题但不该被这条提问命中的记忆。 */
  distractors: string[];
}

export interface SyntheticCorpus {
  projectPath: string;
  memories: SyntheticMemory[];
  questions: (SyntheticQuestion & { id: string })[];
}

interface ThemeMemory {
  key: string;
  type: MemoryType;
  content: string;
  questions: { q: string; difficulty: Difficulty }[];
}

interface ThemeTemplate {
  id: string;
  memories: ThemeMemory[];
}

/**
 * 主题库。刻意覆盖编程项目的常见记忆形态：
 * 配置项、端口、表结构、决策理由、踩坑经验、约定规范。
 */
const THEMES: ThemeTemplate[] = [
  {
    id: "gateway",
    memories: [
      {
        key: "gw-port",
        type: "entities",
        content:
          "网关服务默认监听端口 8792，可通过环境变量 PORT 覆盖。上游 LLM 转发超时由设置项 gateway_forward_timeout_minutes 控制，默认 60 分钟。",
        questions: [
          { q: "网关默认监听端口是多少", difficulty: "literal" },
          { q: "服务起在哪个端口上", difficulty: "paraphrase" },
          { q: "端口", difficulty: "terse" },
        ],
      },
      {
        key: "gw-timeout",
        type: "entities",
        content:
          "网关转发超时默认是 60 分钟。推理模型深度思考时响应头可能很久才返回，所以这个值要放宽，不要按普通 30 秒配置。",
        questions: [
          { q: "网关转发超时怎么配置", difficulty: "literal" },
          { q: "为什么超时时间要设这么久", difficulty: "paraphrase" },
          { q: "超时", difficulty: "terse" },
          {
            q: "我发现有时候要等好久才有响应，是不是哪里参数配得不对",
            difficulty: "colloquial",
          },
        ],
      },
      {
        key: "gw-denoise",
        type: "experiences",
        content:
          "网关不仅要转发还要除噪。除噪分 forward 与 memory 两个通道：forward 影响发给上游的内容，memory 影响检索与提取用的文本。有些包装块必须转发但会污染检索，所以两个通道要独立开关。",
        questions: [
          { q: "除噪为什么要分两个通道", difficulty: "literal" },
          { q: "为什么有的内容要转发但不该进检索", difficulty: "paraphrase" },
          { q: "除噪通道", difficulty: "terse" },
        ],
      },
      {
        key: "gw-fetch",
        type: "events",
        content:
          "决定不用 Node 内置 fetch 转发，改用 undici 包。原因是内置 fetch 走 undici 默认 300 秒 headers/body 超时，推理模型深度思考会被掐断。",
        questions: [
          { q: "为什么不用内置 fetch", difficulty: "literal" },
          { q: "转发请求用的什么网络库", difficulty: "paraphrase" },
        ],
      },
            {
              key: "gw-stream",
              type: "experiences",
              content:
                "网关转发默认走流式，边收边返。流式空闲超过 gateway_stream_idle_warn_seconds 秒会告警，避免上游挂起时客户端一直空等。",
              questions: [
                { q: "网关转发是流式还是整包", difficulty: "literal" },
                { q: "流式卡住了怎么发现", difficulty: "paraphrase" },
                { q: "流式", difficulty: "terse" },
              ],
            },
            {
              key: "gw-model-route",
              type: "entities",
              content:
                "客户端传来的 model 字段会被网关忽略，一律用设置里绑定的 gateway_llm 模型。这样换模型只改设置不用改客户端代码。",
              questions: [
                { q: "客户端指定的模型会被用吗", difficulty: "literal" },
                { q: "换模型要不要改客户端", difficulty: "paraphrase" },
                { q: "模型绑定", difficulty: "terse" },
              ],
            },
            {
              key: "gw-proxy",
              type: "experiences",
              content:
                "网关背后的上游地址要经过测试确认可达，配置错误的 baseUrl 会直接 502。排查顺序：先看 health 的 gateway_llm 是否解析成功，再抓上游错误体。",
              questions: [
                { q: "网关返回 502 怎么排查", difficulty: "literal" },
                { q: "上游不可达会返回什么", difficulty: "paraphrase" },
                { q: "502", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "retrieval",
    memories: [
      {
        key: "rt-l0",
        type: "experiences",
        content:
          "向量索引打在 L0 摘要上而不是正文。原因是用户提问只有五到十五个字，正文几十到几百字，长度差一到两个数量级会让余弦相似度剧烈波动，同一条记忆的余弦会随措辞在 0.38 到 0.57 之间跳，任何绝对阈值都会漏掉正确条目。",
        questions: [
          { q: "为什么向量索引要打在摘要上", difficulty: "literal" },
          { q: "为什么不能直接拿正文算向量", difficulty: "paraphrase" },
          { q: "摘要向量", difficulty: "terse" },
          {
            q: "我记得之前说直接用全文算相似度有问题，具体是什么问题来着",
            difficulty: "colloquial",
          },
        ],
      },
      {
        key: "rt-rrf",
        type: "entities",
        content:
          "混合检索用 RRF 融合关键词与向量两个通道，公式是 2/(60+rank)。两通道按 retrieval_keyword_weight 与 retrieval_vector_weight 加权，默认 1:3，因为 CJK 二元组的关键词通道容易被泛词主导。",
        questions: [
          { q: "混合检索两个通道怎么加权", difficulty: "literal" },
          { q: "关键词和向量的分数怎么合并", difficulty: "paraphrase" },
          { q: "RRF 权重", difficulty: "terse" },
        ],
      },
      {
        key: "rt-threshold",
        type: "experiences",
        content:
          "RRF 分数不能当阈值用。前五名的 RRF 分数挤在 85% 到 100% 之间，比例阈值在数学上无效。所以分数只做粗筛，相关性判定必须交给模型裁决。",
        questions: [
          { q: "为什么 RRF 分数不能做阈值", difficulty: "literal" },
          { q: "相关性判定靠什么", difficulty: "paraphrase" },
        ],
      },
      {
        key: "rt-dedup",
        type: "experiences",
        content:
          "跨轮去重冷却：已经注入过的条目在后续 N 次召回中跳过，N 由 recall_dedup_turns 控制，默认 5。没有它的话同一批记忆会被反复注入，记忆库覆盖率会永远停在一小片区间。",
        questions: [
          { q: "跨轮去重冷却是什么", difficulty: "literal" },
          { q: "为什么同一条记忆会被反复注入", difficulty: "paraphrase" },
          { q: "去重", difficulty: "terse" },
        ],
      },
            {
              key: "rt-grep",
              type: "experiences",
              content:
                "精确字符串查找（错误码、配置键、端口）用 grep 而非语义检索。语义检索容不得精确匹配，grep 按行逐字匹配才稳定。大规模时先走 FTS 收窄候选再逐行匹配。",
              questions: [
                { q: "精确字符串用什么查", difficulty: "literal" },
                { q: "grep 和语义检索怎么选", difficulty: "paraphrase" },
                { q: "grep", difficulty: "terse" },
              ],
            },
            {
              key: "rt-fusion-weight",
              type: "entities",
              content:
                "关键词通道与向量通道权重默认 1:3，向量侧更高。原因实测：CJK 二元组的关键词通道容易被泛词主导，等权融合会把优质通道的结果稀释掉。",
              questions: [
                { q: "两通道权重比值是多少", difficulty: "literal" },
                { q: "为什么向量通道权重更高", difficulty: "paraphrase" },
                { q: "通道权重", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "security",
    memories: [
      {
        key: "se-key",
        type: "rules",
        content:
          "任何密钥、token、密码都不得写进代码或提交到仓库。本地开发用 .env 文件并确保在 .gitignore 中，CI 用 secret 变量注入。",
        questions: [
          { q: "密钥应该怎么管理", difficulty: "literal" },
          { q: "为什么不能把密码写进代码", difficulty: "paraphrase" },
          { q: "密钥", difficulty: "terse" },
        ],
      },
      {
        key: "se-sql-guard",
        type: "experiences",
        content:
          "SQL 查询工具只允许只读语句。守卫会在执行前检查是否含 INSERT/UPDATE/DELETE/DROP 等写操作，命中直接拒绝，不依赖数据库权限兜底。",
        questions: [
          { q: "SQL 工具为什么只能查询", difficulty: "literal" },
          { q: "怎么防止误删数据", difficulty: "paraphrase" },
          { q: "只读", difficulty: "terse" },
        ],
      },
      {
        key: "se-path",
        type: "experiences",
        content:
          "路径解析要拒绝文件扩展名与行号后缀。曾经因为把 Markdown 链接里的 ts 文件路径当成项目目录，登记出一个没有记忆的假项目，导致那次会话的召回恒为零。",
        questions: [
          { q: "为什么路径解析要排除文件路径", difficulty: "literal" },
          { q: "召回一直是零条是什么原因", difficulty: "paraphrase" },
        ],
      },
            {
              key: "se-auth",
              type: "rules",
              content:
                "鉴权用 JWT，token 有效期 2 小时，刷新换取新 token。敏感操作（删除、导出）需要二次校验权限，不能只凭登录态。",
              questions: [
                { q: "鉴权用什么方案", difficulty: "literal" },
                { q: "token 过期了怎么办", difficulty: "paraphrase" },
                { q: "鉴权", difficulty: "terse" },
              ],
            },
            {
              key: "se-input-validate",
              type: "experiences",
              content:
                "所有外部输入都要校验后再进逻辑，不能信任客户端传来的数据。用户可控的 JSON、表单、路径、SQL 片段都要做白名单或转义。",
              questions: [
                { q: "外部输入要做什么处理", difficulty: "literal" },
                { q: "为什么不能信任客户端数据", difficulty: "paraphrase" },
                { q: "输入校验", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "perf",
    memories: [
      {
        key: "pe-latency",
        type: "experiences",
        content:
          "召回链路有总预算 recall_total_timeout_ms，默认 8000 毫秒。超时就用已拿到的候选直接渲染，不再等后续环节，宁可少一层过滤也不阻塞转发。",
        questions: [
          { q: "召回超时了怎么处理", difficulty: "literal" },
          { q: "为什么召回不能无限等", difficulty: "paraphrase" },
        ],
      },
      {
        key: "pe-cache",
        type: "experiences",
        content:
          "召回缓存只缓存检索候选，不缓存装配结果。因为冷却与裁决依赖会话轮次和本轮上下文，缓存它们会让去重失效——实测过一次缓存粒度错误导致的冷却旁路。",
        questions: [
          { q: "召回缓存缓存的是什么", difficulty: "literal" },
          { q: "为什么冷却不能缓存", difficulty: "paraphrase" },
        ],
      },
      {
        key: "pe-token",
        type: "entities",
        content:
          "注入预算按 token 算而不是按条数。CJK 按 1.5 token 每字估算，其余按四字符一 token。单条上限是平均份额的两倍，超出就逐级降档而不是从中间截断。",
        questions: [
          { q: "注入预算怎么计算", difficulty: "literal" },
          { q: "为什么不按条数限制", difficulty: "paraphrase" },
          { q: "token 预算", difficulty: "terse" },
        ],
      },
            {
              key: "pe-embed-cache",
              type: "experiences",
              content:
                "查询向量在单轮召回内缓存，反复查询同一个词只请求一次 embedding 服务。跨轮清空缓存，避免旧查询向量残留占内存。",
              questions: [
                { q: "查询向量要不要缓存", difficulty: "literal" },
                { q: "为什么向量缓存要按轮清空", difficulty: "paraphrase" },
                { q: "向量缓存", difficulty: "terse" },
              ],
            },
            {
              key: "pe-tier-fallback",
              type: "experiences",
              content:
                "装配预算不足时按 full → overview → abstract → uri 逐级降档，而不是硬截断。降档保留引用与摘要，让模型至少知道有这么一条，需要时再按 uri 读全文。",
              questions: [
                { q: "预算不足时装配怎么降档", difficulty: "literal" },
                { q: "为什么降档而不是直接丢弃", difficulty: "paraphrase" },
                { q: "降档", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "schema",
    memories: [
      {
        key: "sc-fs",
        type: "entities",
        content:
          "上下文存 fs_nodes 表，主键是 uri。列包括 project_id、parent_uri、is_dir、context_type、memory_type、body、abstract、overview、tags、meta、size、content_hash、created_at、updated_at、deleted_at。",
        questions: [
          { q: "fs_nodes 表有哪些字段", difficulty: "literal" },
          { q: "虚拟文件系统的表结构是什么样的", difficulty: "paraphrase" },
          { q: "fs_nodes", difficulty: "terse" },
        ],
      },
      {
        key: "sc-schema-why",
        type: "events",
        content:
          "决定让 L0 和 L1 存在 abstract 和 overview 两列，而不是像参考项目那样做独立的 .abstract.md 伴随文件。原因是伴随文件与正文会不同步，用列可以保证同一个事务写入。",
        questions: [
          { q: "为什么摘要不存成独立文件", difficulty: "literal" },
          { q: "abstract 和 overview 存在哪里", difficulty: "paraphrase" },
        ],
      },
      {
        key: "sc-vec",
        type: "entities",
        content:
          "向量表是 sqlite-vec 的 vec0 虚拟表，名 fs_nodes_vec，维度固定 1024，用 project_id 做分区键。注意 vec0 不支持 INSERT OR REPLACE，必须先把旧向量删掉再插入。",
        questions: [
          { q: "向量表用的什么存储", difficulty: "literal" },
          { q: "vec0 有什么使用限制", difficulty: "paraphrase" },
          { q: "向量维度", difficulty: "terse" },
        ],
      },
            {
              key: "sc-sidecar",
              type: "entities",
              content:
                "摘要与概览不存成独立伴随文件，而是放在 abstract 与 overview 两列里。侧车文件 .abstract.md 只做虚拟映射，read 时返回父节点的 L0，表里没有这行。",
              questions: [
                { q: "摘要存成独立文件还是列", difficulty: "literal" },
                { q: ".abstract.md 是什么", difficulty: "paraphrase" },
                { q: "侧车文件", difficulty: "terse" },
              ],
            },
            {
              key: "sc-fts",
              type: "entities",
              content:
                "关键词检索用 FTS5 虚拟表 fs_nodes_fts，中文按二元组切词。BM25 长度归一化 b 设为 0.35，避免写得完整的条目被短碎片挤掉。",
              questions: [
                { q: "关键词检索用什么索引", difficulty: "literal" },
                { q: "中文分词怎么处理", difficulty: "paraphrase" },
                { q: "FTS5", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "op",
    memories: [
      {
        key: "op-log",
        type: "entities",
        content:
          "日志按小时分片写到 data/Logs 目录下，路径是 {yyyy}/{MM}/{dd}/{HH}.txt。召回链路每次请求都会落一行，含路由、候选数、冷却数、裁决状态和各环节耗时。",
        questions: [
          { q: "日志写到哪里", difficulty: "literal" },
          { q: "怎么查看日志文件", difficulty: "paraphrase" },
          { q: "日志", difficulty: "terse" },
          {
            q: "出问题了我想看看当时发生了什么，去哪儿翻",
            difficulty: "colloquial",
          },
        ],
      },
      {
        key: "op-test",
        type: "preferences",
        content:
          "提交前要跑 pnpm typecheck 和 pnpm test。两者都过才算完成，不允许只说改好了不验证。",
        questions: [
          { q: "提交代码前要做什么检查", difficulty: "literal" },
          { q: "怎么验证改动没问题", difficulty: "paraphrase" },
        ],
      },
      {
        key: "op-dep",
        type: "experiences",
        content:
          "pnpm 装依赖时 esbuild 会报 ERR_PNPM_IGNORED_BUILDS。解决方法是在 pnpm-workspace.yaml 里配 onlyBuiltDependencies 列出允许跑 postinstall 的包，或者执行 pnpm approve-builds --all。",
        questions: [
          { q: "pnpm 装依赖 esbuild 报错怎么办", difficulty: "literal" },
          { q: "依赖装不上提示 Ignored build scripts", difficulty: "paraphrase" },
          { q: "esbuild 报错", difficulty: "terse" },
        ],
      },
            {
              key: "op-health",
              type: "entities",
              content:
                "服务暴露 /health 端点上报健康状态，含 fts5 与 vector 两个扩展能力的可用标记。部署探活用它，健康检查失败就摘流不让新请求进来。",
              questions: [
                { q: "健康检查端点是什么", difficulty: "literal" },
                { q: "探活失败会怎样", difficulty: "paraphrase" },
                { q: "health", difficulty: "terse" },
              ],
            },
            {
              key: "op-restart",
              type: "experiences",
              content:
                "后端改动要重启进程才生效（tsx 无 watch）。重启要优雅关停：先停调度器、再关 HTTP、最后关 DB，避免写一半被强杀导致数据不一致。",
              questions: [
                { q: "后端改动要重启吗", difficulty: "literal" },
                { q: "为什么重启要优雅关停", difficulty: "paraphrase" },
                { q: "重启", difficulty: "terse" },
              ],
            },
    ],
  },
  {
    id: "pref",
    memories: [
      {
        key: "pf-style",
        type: "preferences",
        content: "用户偏好用中文回复，技术术语保留英文原文不要翻译。回复要简洁分点，不要长篇大论。",
        questions: [
          { q: "回复语言和风格有什么偏好", difficulty: "literal" },
          { q: "应该用什么语言回答", difficulty: "paraphrase" },
          { q: "风格", difficulty: "terse" },
        ],
      },
      {
        key: "pf-comment",
        type: "rules",
        content: "代码注释禁止引用内部文档编号或绝对路径，只写代码本身需要澄清的原因。",
        questions: [
          { q: "注释有什么规范", difficulty: "literal" },
          { q: "写注释要注意什么", difficulty: "paraphrase" },
        ],
      },
      {
        key: "pf-no-fix",
        type: "preferences",
        content:
          "不要顺手修无关的既有问题。只修与当前改动直接相关或由本次改动引入的缺陷，其他问题单独提出由用户决定。",
        questions: [
          { q: "能不能顺手修别的问题", difficulty: "literal" },
          { q: "改动范围怎么控制", difficulty: "paraphrase" },
        ],
      },
            {
              key: "pf-first-skill",
              type: "preferences",
              content:
                "接到任务先判断类型：咨询类走咨询流程只答不改，非咨询类才落代码。不确定需求时要先问清楚，禁止臆测。",
              questions: [
                { q: "接到任务第一步做什么", difficulty: "literal" },
                { q: "需求不清楚怎么办", difficulty: "paraphrase" },
                { q: "臆测", difficulty: "terse" },
              ],
            },
            {
              key: "pf-verify",
              type: "preferences",
              content:
                "改完要验证才算完成：语法、功能、无破坏、无新性能问题。验证不通过就回退到实现或需求确认，不能放着不管。",
              questions: [
                { q: "改完怎么才算完成", difficulty: "literal" },
                { q: "验证不过怎么办", difficulty: "paraphrase" },
                { q: "验证", difficulty: "terse" },
              ],
            },
    ],
  },
  {
      id: "database",
      memories: [
        {
          key: "db-pool",
          type: "entities",
          content:
            "数据库连接池默认最大连接数 max_connections 为 20，连接耗尽后新请求排队等待。生产环境按实例规格上调到 50，开发环境保持 20 避免压垮本机。",
          questions: [
            { q: "数据库连接池最大连接数是多少", difficulty: "literal" },
            { q: "连接打满了会怎样", difficulty: "paraphrase" },
            { q: "连接池", difficulty: "terse" },
            { q: "我发现高峰期接口突然变慢，是不是连接不够用了", difficulty: "colloquial" },
          ],
        },
        {
          key: "db-migrate",
          type: "experiences",
          content:
            "数据库迁移脚本按版本号递增命名，落在 migrations/ 目录，由 __migrations 表记录已执行版本。迁移不可回滚：出错只能打补丁迁移，不能改历史脚本。",
          questions: [
            { q: "迁移脚本怎么管理版本", difficulty: "literal" },
            { q: "迁移出错能回滚吗", difficulty: "paraphrase" },
            { q: "迁移", difficulty: "terse" },
            { q: "我改了一个已经上过的迁移文件，会不会出问题", difficulty: "colloquial" },
          ],
        },
        {
          key: "db-backup",
          type: "experiences",
          content:
            "数据库每日凌晨全量备份，配合 WAL 模式做增量，备份保留 30 天。恢复演练每季度一次，避免备份机制长期不验证导致真需要时才发现不可用。",
          questions: [
            { q: "数据库备份策略是什么", difficulty: "literal" },
            { q: "为什么还要做恢复演练", difficulty: "paraphrase" },
            { q: "备份", difficulty: "terse" },
          ],
        },
        {
          key: "db-index",
          type: "experiences",
          content:
            "慢查询先看执行计划再决定加不加索引。联合索引遵循最左前缀原则，把区分度高的列放前面；滥加索引会拖慢写入并占用空间。",
          questions: [
            { q: "慢查询怎么优化", difficulty: "literal" },
            { q: "索引是不是加得越多越好", difficulty: "paraphrase" },
            { q: "索引", difficulty: "terse" },
            { q: "有个查询老是超时，我能不能直接堆几个索引上去", difficulty: "colloquial" },
          ],
        },
        {
          key: "db-tx",
          type: "entities",
          content:
            "事务默认隔离级别是 READ COMMITTED。遇到死锁按固定的退避策略重试，最多 3 次，避免在高并发下两个事务互相等待导致雪崩。",
          questions: [
            { q: "事务隔离级别是什么", difficulty: "literal" },
            { q: "死锁了怎么处理", difficulty: "paraphrase" },
            { q: "死锁", difficulty: "terse" },
          ],
        },
        {
          key: "db-conn",
          type: "entities",
          content:
            "数据库连接串不写进代码，存在 .env 的 DATABASE_URL 里。默认账号是 pg-main，库名 pay-prod，端口 5432，密码通过 CI 的 secret 注入。",
          questions: [
            { q: "数据库连接信息放在哪里", difficulty: "literal" },
            { q: "连接串能写进代码仓库吗", difficulty: "paraphrase" },
            { q: "连接串", difficulty: "terse" },
          ],
        },
      ],
    },
    {
      id: "frontend",
      memories: [
        {
          key: "fe-build",
          type: "experiences",
          content:
            "前端用 vite 构建，产物在 dist/ 目录。上线前看 gzip 后体积，超过 500KB 就做路由级懒加载拆分，首屏只加载必要 bundle。",
          questions: [
            { q: "前端构建产物体积怎么控制", difficulty: "literal" },
            { q: "首屏加载慢怎么办", difficulty: "paraphrase" },
            { q: "首屏", difficulty: "terse" },
            { q: "感觉页面打开挺慢的，是打包太大了吗", difficulty: "colloquial" },
          ],
        },
        {
          key: "fe-router",
          type: "entities",
          content:
            "前端路由用 react-router，路由表集中在一处维护，菜单、路由、面包屑三者同一数据源。新增页面只改这一份配置，不在多处重复声明。",
          questions: [
            { q: "前端路由怎么维护", difficulty: "literal" },
            { q: "加新页面要改哪些地方", difficulty: "paraphrase" },
            { q: "路由表", difficulty: "terse" },
          ],
        },
        {
          key: "fe-state",
          type: "experiences",
          content:
            "前端状态管理不引入重量级库，用 React 的 useState 与 Context 承载局部与跨组件状态。只有真正需要全局共享且更新频繁时才考虑更重的方案。",
          questions: [
            { q: "前端状态用什么管理", difficulty: "literal" },
            { q: "要不要引入状态管理库", difficulty: "paraphrase" },
            { q: "状态管理", difficulty: "terse" },
          ],
        },
        {
          key: "fe-style",
          type: "preferences",
          content:
            "前端统一用 Semi 组件库，不自行引入其他组件库避免样式冲突。样式不写死魔法数字，间距、字号走设计变量，长文本统一单行省略。",
          questions: [
            { q: "前端组件库用什么", difficulty: "literal" },
            { q: "为什么不要引入多套组件库", difficulty: "paraphrase" },
            { q: "组件库", difficulty: "terse" },
            { q: "再装个别的好看的组件库行不行", difficulty: "colloquial" },
          ],
        },
        {
          key: "fe-perf",
          type: "experiences",
          content:
            "列表渲染上千行时用虚拟滚动，只渲染可视区 + 缓冲区的行，避免一次性创建大量 DOM 节点拖垮交互。长内容用 ellipsis 省略而非折行撑高。",
          questions: [
            { q: "大列表渲染卡顿怎么处理", difficulty: "literal" },
            { q: "为什么列表一多就变卡", difficulty: "paraphrase" },
            { q: "虚拟滚动", difficulty: "terse" },
          ],
        },
      ],
    },
    {
      id: "testing",
      memories: [
        {
          key: "te-unit",
          type: "preferences",
          content:
            "提交前必须跑单测，覆盖关键路径与新改动。禁止只口头说改好了不验证——至少要能证明改动点有测试兜底才开始审阅。",
          questions: [
            { q: "提交前必须做什么", difficulty: "literal" },
            { q: "怎么算改完验证过了", difficulty: "paraphrase" },
            { q: "单测", difficulty: "terse" },
            { q: "我改完了但没跑测试，能直接提交吗", difficulty: "colloquial" },
          ],
        },
        {
          key: "te-mock",
          type: "experiences",
          content:
            "单测里外部依赖一律 mock，不真发网络请求、不真连数据库。用假数据源替换真实 IO，保证测试确定性且不依赖环境，跑得快还能并行。",
          questions: [
            { q: "单测里的外部依赖怎么处理", difficulty: "literal" },
            { q: "为什么单测不能真连数据库", difficulty: "paraphrase" },
            { q: "mock", difficulty: "terse" },
          ],
        },
        {
          key: "te-e2e",
          type: "experiences",
          content:
            "端到端用 Playwright 跑核心流程，覆盖登录、下单、支付回调等关键链路。E2E 只测主路径不追求穷举，穷举交给单测。",
          questions: [
            { q: "端到端测试用什么工具", difficulty: "literal" },
            { q: "E2E 应该测到什么程度", difficulty: "paraphrase" },
            { q: "E2E", difficulty: "terse" },
            { q: "上线前想验证主流程没坏，用什么跑一下", difficulty: "colloquial" },
          ],
        },
        {
          key: "te-coverage",
          type: "entities",
          content:
            "测试覆盖率门槛 80%，核心模块（支付、鉴权、对账）要求 90%。覆盖率不达标 CI 直接拦截，只看通过不看覆盖会漏掉大量未测分支。",
          questions: [
            { q: "测试覆盖率门槛是多少", difficulty: "literal" },
            { q: "为什么核心模块覆盖率要求更高", difficulty: "paraphrase" },
            { q: "覆盖率", difficulty: "terse" },
          ],
        },
        {
          key: "te-fixture",
          type: "experiences",
          content:
            "测试数据用 fixture 工厂生成，不直接依赖真实库里的数据。fixture 保证每个测试孤立，改数据不会互相影响，也不需要人工维护测试库。",
          questions: [
            { q: "测试数据用什么方式生成", difficulty: "literal" },
            { q: "为什么不用真实库的数据做测试", difficulty: "paraphrase" },
            { q: "fixture", difficulty: "terse" },
          ],
        },
      ],
    },
    {
      id: "deploy",
      memories: [
        {
          key: "dp-docker",
          type: "entities",
          content:
            "应用打成 Docker 镜像，基础镜像 node:24-alpine，多阶段构建把产物体积压到最小。镜像推送到私有仓库，部署时按 tag 拉取固定版本。",
          questions: [
            { q: "应用怎么打包部署", difficulty: "literal" },
            { q: "镜像体积为什么这么小", difficulty: "paraphrase" },
            { q: "docker", difficulty: "terse" },
          ],
        },
        {
          key: "dp-ci",
          type: "experiences",
          content:
            "CI 流水线分 build、test、deploy 三个阶段，前一个阶段失败就阻断后续，不允许跳过测试直接部署。deploy 阶段需要人工点确认才发生产。",
          questions: [
            { q: "CI 流水线分几个阶段", difficulty: "literal" },
            { q: "测试挂了能直接部署吗", difficulty: "paraphrase" },
            { q: "CI", difficulty: "terse" },
            { q: "急着发个补丁，能不能跳过测试直接部署", difficulty: "colloquial" },
          ],
        },
        {
          key: "dp-env",
          type: "entities",
          content:
            "环境分 dev、staging、prod 三套，配置一律走环境变量注入，不在镜像里写死。数据库地址、密钥、日志级别每个环境各自独立。",
          questions: [
            { q: "环境怎么划分", difficulty: "literal" },
            { q: "为什么配置不写死在镜像里", difficulty: "paraphrase" },
            { q: "环境变量", difficulty: "terse" },
          ],
        },
        {
          key: "dp-rollback",
          type: "experiences",
          content:
            "发布失败立即回滚到上一个版本，仓库保留最近 5 个版本 tag。回滚必须在 5 分钟内完成，超过这个时间才逐步排查，避免长时间挂在生产。",
          questions: [
            { q: "发布失败怎么回滚", difficulty: "literal" },
            { q: "回滚时限是多少", difficulty: "paraphrase" },
            { q: "回滚", difficulty: "terse" },
            { q: "刚发上去发现有问题，能不能马上退回去", difficulty: "colloquial" },
          ],
        },
        {
          key: "dp-release",
          type: "preferences",
          content:
            "发布用语义化版本号，主版本.次版本.修订号。每次发布必写 changelog 说明改动与影响面，禁止无说明的静默发版。",
          questions: [
            { q: "版本号怎么定", difficulty: "literal" },
            { q: "发版要不要写 changelog", difficulty: "paraphrase" },
            { q: "版本号", difficulty: "terse" },
          ],
        },
      ],
    },
    {
      id: "ops",
      memories: [
        {
          key: "op-monitor",
          type: "entities",
          content:
            "监控用 Prometheus 采集指标、Grafana 展示，指标暴露端口是 9090。核心指标覆盖 QPS、延迟分位、错误率、内存与连接池水位。",
          questions: [
            { q: "监控用什么方案", difficulty: "literal" },
            { q: "指标暴露端口是多少", difficulty: "paraphrase" },
            { q: "监控", difficulty: "terse" },
            { q: "线上出问题想看看指标，去哪儿看", difficulty: "colloquial" },
          ],
        },
        {
          key: "op-alert",
          type: "experiences",
          content:
            "告警分 P0 到 P3 四级，P0 是服务不可用需要立即电话通知，P3 只是观察。不要让所有告警都同等级，否则告警疲劳会淹没真正紧急的。",
          questions: [
            { q: "告警怎么分级", difficulty: "literal" },
            { q: "为什么告警要有不同等级", difficulty: "paraphrase" },
            { q: "告警", difficulty: "terse" },
            { q: "半夜收到一堆告警，哪些才需要马上爬起来处理", difficulty: "colloquial" },
          ],
        },
        {
          key: "op-capacity",
          type: "experiences",
          content:
            "容量水位到 70% 就预警、提前扩容，不要等到打满再动作。扩容需要预留时间，临时扩容往往来不及应对突发流量。",
          questions: [
            { q: "容量到多少就要预警", difficulty: "literal" },
            { q: "为什么不能等满了再扩容", difficulty: "paraphrase" },
            { q: "容量", difficulty: "terse" },
          ],
        },
        {
          key: "op-logrotate",
          type: "experiences",
          content:
            "应用日志按小时滚动切分，保留最近 7 天自动清理。日志目录要单独挂载磁盘，避免日志写满根分区把服务拖死。",
          questions: [
            { q: "日志滚动策略是什么", difficulty: "literal" },
            { q: "日志写满磁盘会怎样", difficulty: "paraphrase" },
            { q: "滚动", difficulty: "terse" },
          ],
        },
        {
          key: "op-oncall",
          type: "preferences",
          content:
            "值班响应时限：P0 告警 10 分钟内响应、30 分钟内定位。值班交接要写清当天变更与未解决事项，避免换班信息断层。",
          questions: [
            { q: "值班响应时限是多少", difficulty: "literal" },
            { q: "值班交接要注意什么", difficulty: "paraphrase" },
            { q: "值班", difficulty: "terse" },
          ],
        },
      ],
    },
    {
        id: "microservice",
        memories: [
          {
            key: "ms-registry",
            type: "entities",
            content:
              "服务注册发现用 Consul，健康检查间隔 10 秒，连续 3 次失败摘除实例。服务启动时自动注册，优雅退出时反注册，不在进程内残留僵尸实例。",
            questions: [
              { q: "服务注册发现用什么", difficulty: "literal" },
              { q: "实例挂了怎么被发现", difficulty: "paraphrase" },
              { q: "服务发现", difficulty: "terse" },
              { q: "服务重启好几次了，怎么注册中心还留着旧实例", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-timeout",
            type: "experiences",
            content:
              "服务间调用超时默认 2 秒，读操作可放宽到 5 秒，写操作保持 2 秒。超时不是把值调大这么简单——超时太长会在线程池里堆等待，反而拖垮整个服务。",
            questions: [
              { q: "服务间调用超时设多少", difficulty: "literal" },
              { q: "超时调大了为什么反而更糟", difficulty: "paraphrase" },
              { q: "超时", difficulty: "terse" },
              { q: "调用老是被拖住，我把超时设到 30 秒行不行", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-retry",
            type: "experiences",
            content:
              "服务调用重试只对幂等接口做，非幂等（扣款、下单）禁止自动重试。重试要带指数退避和随机抖动，避免重试风暴打爆下游。",
            questions: [
              { q: "什么接口可以重试", difficulty: "literal" },
              { q: "下单失败能自动重试吗", difficulty: "paraphrase" },
              { q: "重试", difficulty: "terse" },
              { q: "扣款接口超时了，能自动重试一下吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-circuit",
            type: "experiences",
            content:
              "熔断器用 Hystrix，错误率阈值 50% 触发熔断，熔断后 10 秒进入半开状态试探。下游彻底挂掉时靠熔断快速失败，避免请求继续打进去雪崩。",
            questions: [
              { q: "熔断用什么实现", difficulty: "literal" },
              { q: "下游挂了怎么保护上游", difficulty: "paraphrase" },
              { q: "熔断", difficulty: "terse" },
              { q: "下游服务崩了，我们这边也被拖垮了怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-trace",
            type: "entities",
            content:
              "链路追踪用 OpenTelemetry，trace_id 在网关层生成，贯穿所有服务。调用链路的每一跳都上报，出问题能沿 trace_id 串起完整路径定位慢在哪一跳。",
            questions: [
              { q: "链路追踪用什么", difficulty: "literal" },
              { q: "怎么定位跨服务调用慢在哪", difficulty: "paraphrase" },
              { q: "链路追踪", difficulty: "terse" },
              { q: "一个请求串了十几个服务，怎么知道卡在哪一步", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-config",
            type: "entities",
            content:
              "配置中心用 Nacos，配置变更实时推送到服务，不用重启生效。敏感配置（密钥、token）加密存储，只有生产环境能解密读取。",
            questions: [
              { q: "配置中心用什么", difficulty: "literal" },
              { q: "改配置要重启服务吗", difficulty: "paraphrase" },
              { q: "配置中心", difficulty: "terse" },
              { q: "线上要改个开关，是不是得重启服务", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-auth",
            type: "rules",
            content:
              "服务间调用的内部鉴权用 JWT，网关校验通过后在 header 透传租户身份。下游服务信任网关注入的身份，不重复向鉴权中心发起二次校验。",
            questions: [
              { q: "服务间鉴权怎么设计", difficulty: "literal" },
              { q: "下游要不要再校验一次身份", difficulty: "paraphrase" },
              { q: "鉴权", difficulty: "terse" },
              { q: "内部调用老要重复登录校验，太烦了，能省掉吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-version",
            type: "preferences",
            content:
              "服务接口演进要向后兼容：新字段加而不删，旧字段标记 deprecated 至少保留两个版本再下线。破坏性变更走新版本号 /v2，不做静默改语义。",
            questions: [
              { q: "接口字段怎么演进", difficulty: "literal" },
              { q: "能直接删掉没人用的字段吗", difficulty: "paraphrase" },
              { q: "版本兼容", difficulty: "terse" },
              { q: "那个字段看着没人用了，我直接删了吧行不行", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-split",
            type: "experiences",
            content:
              "服务拆分的边界看是否共享数据库：共享库的拆了等于没拆。拆分后每个服务独立部署、独立扩容，但会引入分布式事务问题，不是拆得越细越好。",
            questions: [
              { q: "服务拆分边界怎么定", difficulty: "literal" },
              { q: "是不是拆得越细越好", difficulty: "paraphrase" },
              { q: "服务拆分", difficulty: "terse" },
              { q: "现在这个模块太大了，是不是该拆成微服务", difficulty: "colloquial" },
            ],
          },
          {
            key: "ms-health",
            type: "entities",
            content:
              "服务健康探针分 liveness 和 readiness 两种：liveness 检查进程还活着，readiness 检查依赖（DB、缓存）就绪。就绪失败就摘流，但进程不会被杀。",
            questions: [
              { q: "健康探针分哪两种", difficulty: "literal" },
              { q: "依赖没就绪会怎样", difficulty: "paraphrase" },
              { q: "探针", difficulty: "terse" },
              { q: "数据库连不上，为什么服务被反复重启", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "cache",
        memories: [
          {
            key: "ca-mode",
            type: "experiences",
            content:
              "缓存写入模式分旁路（Cache-Aside）、读穿透、写穿透、写回四种。默认旁路最稳：读不到就回源再回填，更新先写库再删缓存。",
            questions: [
              { q: "缓存写入模式有哪几种", difficulty: "literal" },
              { q: "更新数据要先删缓存还是先写库", difficulty: "paraphrase" },
              { q: "缓存模式", difficulty: "terse" },
              { q: "缓存和数据库老是不一致，到底先更新哪个", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-ttl",
            type: "entities",
            content:
              "缓存 TTL 按数据变更频率分级：热点配置 30 秒，用户信息 10 分钟，很少变的字典表 1 小时。TTL 太短频繁回源，太长数据陈旧。",
            questions: [
              { q: "缓存 TTL 怎么设", difficulty: "literal" },
              { q: "为什么不同数据 TTL 不一样", difficulty: "paraphrase" },
              { q: "TTL", difficulty: "terse" },
              { q: "这块数据多久更新一次啊，缓存要设多久才合适", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-avalanche",
            type: "experiences",
            content:
              "缓存雪崩是大量 key 同时过期导致请求都回源压垮数据库。解法是 TTL 加随机抖动，或热点 key 用不过期 + 后台异步刷新。",
            questions: [
              { q: "缓存雪崩是什么", difficulty: "literal" },
              { q: "大量 key 同时过期会怎样", difficulty: "paraphrase" },
              { q: "雪崩", difficulty: "terse" },
              { q: "一到整点数据库就被打爆，是不是缓存出问题了", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-penetration",
            type: "experiences",
            content:
              "缓存穿透是查询根本不存在的 key，缓存没命中、数据库也没命中，恶意请求能直接把 DB 打穿。解法是布隆过滤器或空值缓存短期兜底。",
            questions: [
              { q: "缓存穿透怎么防", difficulty: "literal" },
              { q: "查询不存在的 key 会怎样", difficulty: "paraphrase" },
              { q: "穿透", difficulty: "terse" },
              { q: "老有人拿随机 id 来查，数据库顶不住怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-breakdown",
            type: "experiences",
            content:
              "缓存击穿是单个热点 key 失效瞬间海量请求同时回源。解法是热点 key 加互斥锁，只放一个请求回源，其余等锁或稍后重试。",
            questions: [
              { q: "缓存击穿怎么解", difficulty: "literal" },
              { q: "单个热点 key 失效会怎样", difficulty: "paraphrase" },
              { q: "击穿", difficulty: "terse" },
              { q: "秒杀刚开始，就一个商品 key 失效了，数据库瞬间被打死", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-consistency",
            type: "experiences",
            content:
              "缓存一致性用延迟双删：更新时先删缓存再写库，写完延时再删一次。不追求强一致，允许短暂不一致，最终一致即可。",
            questions: [
              { q: "怎么保证缓存一致", difficulty: "literal" },
              { q: "缓存能保证强一致吗", difficulty: "paraphrase" },
              { q: "一致性", difficulty: "terse" },
              { q: "缓存和库不一致，能不能做到完全同步", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-evict",
            type: "entities",
            content:
              "缓存淘汰用 LRU，内存到上限就淘汰最久未用的 key。大 value 要控制体积，单个 key 太大序列化和网络传输都拖慢，超 100KB 就该考虑拆。",
            questions: [
              { q: "缓存淘汰策略是什么", difficulty: "literal" },
              { q: "单个 key 存多大合适", difficulty: "paraphrase" },
              { q: "淘汰", difficulty: "terse" },
              { q: "有个 key 存了几 MB 大对象，会不会有问题", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-warmup",
            type: "experiences",
            content:
              "缓存预热在发布后、开流量前把热点数据主动加载进缓存，避免新节点冷启动直接扛峰值。预热脚本要限并发，不能预热本身把库打爆。",
            questions: [
              { q: "新节点上线要预热缓存吗", difficulty: "literal" },
              { q: "冷启动直接接流量会怎样", difficulty: "paraphrase" },
              { q: "预热", difficulty: "terse" },
              { q: "新起了一台缓存节点，一开始命中率特别低咋办", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-key",
            type: "preferences",
            content:
              "缓存 key 用统一前缀：业务域 + 对象类型 + 唯一标识，中间用冒号分隔。前缀能一眼看出归属，批量清理或按域失效时也方便。",
            questions: [
              { q: "缓存 key 怎么命名", difficulty: "literal" },
              { q: "为什么 key 要带业务前缀", difficulty: "paraphrase" },
              { q: "key 命名", difficulty: "terse" },
              { q: "缓存 key 乱糟糟的，怎么规范一下", difficulty: "colloquial" },
            ],
          },
          {
            key: "ca-serialize",
            type: "experiences",
            content:
              "缓存值统一用 JSON 序列化，不存二进制或对象引用。序列化协议变更要考虑兼容：旧数据反序列化失败要能兜底回源，不能直接抛错。",
            questions: [
              { q: "缓存值用什么序列化", difficulty: "literal" },
              { q: "序列化格式变了旧数据怎么办", difficulty: "paraphrase" },
              { q: "序列化", difficulty: "terse" },
              { q: "改了对象结构后，缓存里的老数据读出来报错了咋办", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "mq",
        memories: [
          {
            key: "mq-idempotent",
            type: "rules",
            content:
              "消息消费必须幂等：同一消息可能被重复投递，消费者要用业务唯一键去重。扣减库存、记账这类操作不能重复执行，否则重复消费造成数据错乱。",
            questions: [
              { q: "消息消费要满足什么", difficulty: "literal" },
              { q: "消息重复投递了怎么办", difficulty: "paraphrase" },
              { q: "幂等", difficulty: "terse" },
              { q: "同一条消息被消费了两次，导致重复扣款，怎么避免", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-order",
            type: "experiences",
            content:
              "消息顺序靠同一个 key 路由到同一个分区保证。全局有序代价极高，只保证同 key 有序即可，别为了全局顺序牺牲吞吐。",
            questions: [
              { q: "消息顺序怎么保证", difficulty: "literal" },
              { q: "需要全局顺序吗", difficulty: "paraphrase" },
              { q: "顺序消息", difficulty: "terse" },
              { q: "能不能保证所有消息严格按顺序消费", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-dlq",
            type: "experiences",
            content:
              "消费失败重试达到上限后进死信队列（DLQ），由人工或定时任务捞出来处理。DLQ 避免坏消息无限重试阻塞后面的消息，同时保留现场供排查。",
            questions: [
              { q: "坏消息怎么处理", difficulty: "literal" },
              { q: "重试多次还是失败会怎样", difficulty: "paraphrase" },
              { q: "死信队列", difficulty: "terse" },
              { q: "有条消息一直消费失败，卡住整条队列了怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-retry",
            type: "experiences",
            content:
              "消息重试三次，每次间隔指数增倍。重试仍失败才进死信。重试次数与间隔要结合业务容忍度，不能无限重试拖垮消费吞吐。",
            questions: [
              { q: "消息失败重试几次", difficulty: "literal" },
              { q: "为什么不能无限重试", difficulty: "paraphrase" },
              { q: "重试", difficulty: "terse" },
              { q: "消息失败了要不要重试一百次直到成功", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-backpressure",
            type: "experiences",
            content:
              "消费端背压用限流：单消费者并发上限控制，超过就放慢接收速度。生产端太快消费端太慢会积压，积压要先定位瓶颈再扩容，不是无脑加消费者。",
            questions: [
              { q: "消费端背压怎么控", difficulty: "literal" },
              { q: "消息积压了怎么办", difficulty: "paraphrase" },
              { q: "背压", difficulty: "terse" },
              { q: "队列堆了几百万条消息，怎么快速消掉", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-atleast",
            type: "entities",
            content:
              "消息投递语义是至少一次（at-least-once），重复投递不可避免，所以消费端必须幂等。要精确一次得用事务消息或无出去重表。",
            questions: [
              { q: "消息投递语义是什么", difficulty: "literal" },
              { q: "为什么会有重复消息", difficulty: "paraphrase" },
              { q: "投递语义", difficulty: "terse" },
              { q: "到底能不能做到消息只消费一次", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-reliable",
            type: "experiences",
            content:
              "可靠投递靠生产者确认（ack）与持久化：消息写入磁盘再返回成功，未确认就重发。避免消息在进程崩溃时丢失。",
            questions: [
              { q: "怎么保证消息不丢", difficulty: "literal" },
              { q: "生产者发了但没确认会怎样", difficulty: "paraphrase" },
              { q: "可靠投递", difficulty: "terse" },
              { q: "服务崩了一下，发到一半的消息会丢吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-partition",
            type: "entities",
            content:
              "Kafka 分区是并行度的单位，分区数决定最大并发消费者数。分区数要提前规划，扩容分区不能减少，历史分区无法删除。",
            questions: [
              { q: "Kafka 分区是什么", difficulty: "literal" },
              { q: "分区数能随便扩吗", difficulty: "paraphrase" },
              { q: "分区", difficulty: "terse" },
              { q: "消费太慢想加消费者，为什么加不进去", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-delay",
            type: "experiences",
            content:
              "延迟消息用延迟队列或定时任务实现，例如下单 30 分钟未支付自动取消。延迟级别要与业务对齐，不能都塞一个固定延迟。",
            questions: [
              { q: "延迟消息怎么实现", difficulty: "literal" },
              { q: "下单超时未支付怎么自动取消", difficulty: "paraphrase" },
              { q: "延迟消息", difficulty: "terse" },
              { q: "用户下单后一直不付款，怎么自动关单", difficulty: "colloquial" },
            ],
          },
          {
            key: "mq-monitor",
            type: "experiences",
            content:
              "消息队列监控看三个水位：生产速率、消费速率、积压量。消费速率持续低于生产速率就是积压预警，要提前告警而不是等积压爆了再发现。",
            questions: [
              { q: "消息队列监控看什么", difficulty: "literal" },
              { q: "怎么发现消息要积压了", difficulty: "paraphrase" },
              { q: "积压监控", difficulty: "terse" },
              { q: "怎么提前知道队列要堵了，而不是等爆了才知道", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "vector",
        memories: [
          {
            key: "vc-dim",
            type: "entities",
            content:
              "向量维度固定 1024，由 embedding 模型决定，换模型必须先确认维度一致否则索引失效。维度越高表达能力越强但存储与计算成本越大。",
            questions: [
              { q: "向量维度是多少", difficulty: "literal" },
              { q: "换 embedding 模型要注意什么", difficulty: "paraphrase" },
              { q: "向量维度", difficulty: "terse" },
              { q: "想换个 embedding 模型，会不会把现有索引搞坏", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-index",
            type: "experiences",
            content:
              "向量索引用 HNSW，召回精度和速度靠参数 trade-off。数据规模小（十万级）可以暴力算余弦，规模大了才上近似索引。",
            questions: [
              { q: "向量索引用什么", difficulty: "literal" },
              { q: "数据量大要上近似索引吗", difficulty: "paraphrase" },
              { q: "向量索引", difficulty: "terse" },
              { q: "向量检索越来越慢，是不是该建索引了", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-hybrid",
            type: "experiences",
            content:
              "纯向量检索对精确关键词不敏感，纯关键词对语义不敏感，混合检索两者互补。用 RRF 融合两路排序，避免任一路单独把正确结果挤掉。",
            questions: [
              { q: "为什么用混合检索", difficulty: "literal" },
              { q: "向量和关键词怎么结合", difficulty: "paraphrase" },
              { q: "混合检索", difficulty: "terse" },
              { q: "搜精确的词条为什么向量检索找不到", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-chunk",
            type: "experiences",
            content:
              "长文档切块（chunk）再向量化，切块大小 512 字符、相邻块重叠 64 字符，避免切断语义边界。块太大检索定位不精准，太小又丢失上下文。",
            questions: [
              { q: "长文档怎么切块", difficulty: "literal" },
              { q: "切块大小怎么定", difficulty: "paraphrase" },
              { q: "切块", difficulty: "terse" },
              { q: "把整篇文档塞进一条向量行不行", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-meta",
            type: "experiences",
            content:
              "向量检索先做元数据过滤再做相似度排序，元数据（类型、时间、租户）用结构化字段过滤，能大幅缩小候选范围，别把所有过滤都交给向量算。",
            questions: [
              { q: "向量检索怎么过滤", difficulty: "literal" },
              { q: "元数据过滤有什么用", difficulty: "paraphrase" },
              { q: "元数据过滤", difficulty: "terse" },
              { q: "只查某个类型的内容，怎么先过滤掉无关的", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-rerank",
            type: "experiences",
            content:
              "向量召回后接重排模型（rerank）精排，召回宽进、精排严出。重排把 query 和文档一起送模型算相关性，比双塔余弦准，但更贵只能跑在粗筛后。",
            questions: [
              { q: "向量召回后还要做什么", difficulty: "literal" },
              { q: "重排为什么比余弦准", difficulty: "paraphrase" },
              { q: "重排", difficulty: "terse" },
              { q: "召回的结果还是不太准，怎么再筛一遍", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-model",
            type: "entities",
            content:
              "embedding 模型要选和业务语种匹配的，中文推荐用中文预训练的模型。通用英文模型对中文语义区分弱，检索质量会明显下降。",
            questions: [
              { q: "embedding 模型怎么选", difficulty: "literal" },
              { q: "中文内容用英文 embedding 行吗", difficulty: "paraphrase" },
              { q: "embedding", difficulty: "terse" },
              { q: "中文文档用了个英文 embedding 模型，效果很差怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-fresh",
            type: "experiences",
            content:
              "向量数据更新要跟业务一致，删除或修改后必须同步删旧向量，否则检索出已失效的条目。更新用增量同步，别每次都全量重建。",
            questions: [
              { q: "向量数据怎么保持新鲜", difficulty: "literal" },
              { q: "删了数据向量不删会怎样", difficulty: "paraphrase" },
              { q: "向量更新", difficulty: "terse" },
              { q: "文档删了，怎么还能被搜到", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-eval",
            type: "experiences",
            content:
              "向量检索效果要用召回率与 MRR 评测，不能只看主观感觉。用带标注的查询集，改动切块或模型后重跑评测对比，防止调整引入回归。",
            questions: [
              { q: "向量检索怎么评测", difficulty: "literal" },
              { q: "改了切块怎么知道效果好坏", difficulty: "paraphrase" },
              { q: "评测", difficulty: "terse" },
              { q: "调了参数感觉变好了，但怎么证明", difficulty: "colloquial" },
            ],
          },
          {
            key: "vc-update",
            type: "entities",
            content:
              "vec0 索引不支持原地更新，必须先删旧向量再插入新的。批量更新时用事务保证删插原子，避免中间态查询到缺失。",
            questions: [
              { q: "vec0 索引怎么更新", difficulty: "literal" },
              { q: "为什么不能直接覆盖向量", difficulty: "paraphrase" },
              { q: "vec0", difficulty: "terse" },
              { q: "更新一条向量居然报错了，说不能 replace，咋改", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "llmops",
        memories: [
          {
            key: "lo-budget",
            type: "experiences",
            content:
              "上下文预算按 token 分配，常驻内容、召回内容、对话各占一块。预算不足要降档压缩而不是硬截断，硬截断会把关键事实砍掉。",
            questions: [
              { q: "上下文预算怎么分配", difficulty: "literal" },
              { q: "预算不足怎么处理", difficulty: "paraphrase" },
              { q: "token 预算", difficulty: "terse" },
              { q: "上下文塞不下那么多内容了怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-ratelimit",
            type: "experiences",
            content:
              "LLM 调用要限流与背压，上游 429 要退避重试而非立刻失败。退避用指数加抖动，避免多路并发同时重试再次撞限流。",
            questions: [
              { q: "LLM 限流了怎么办", difficulty: "literal" },
              { q: "429 要立刻报错吗", difficulty: "paraphrase" },
              { q: "限流", difficulty: "terse" },
              { q: "调用老是报 429，是不是该加大重试", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-cache",
            type: "experiences",
            content:
              "LLM 响应缓存按 prompt 哈希做键，相同输入直接命中缓存。但带时间戳、随机数或会话态的 prompt 不能缓存，否则返回错内容。",
            questions: [
              { q: "LLM 响应怎么缓存", difficulty: "literal" },
              { q: "什么 prompt 不能缓存", difficulty: "paraphrase" },
              { q: "prompt 缓存", difficulty: "terse" },
              { q: "相同问题能缓存回答吗，省点钱", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-fallback",
            type: "experiences",
            content:
              "主模型不可用要降级到备用模型或静态兜底，不能让整条链路 502。降级要记录标记，方便事后知道这次回答是兜底产生的不该当常态。",
            questions: [
              { q: "主模型挂了怎么降级", difficulty: "literal" },
              { q: "模型全挂了还能返回吗", difficulty: "paraphrase" },
              { q: "降级", difficulty: "terse" },
              { q: "模型接口突然连不上了，用户全看到报错怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-promptver",
            type: "experiences",
            content:
              "提示词要版本管理，改提示词先在小流量灰度再全量。直接改线上提示词风险高，改完无法对比，出问题难回滚。",
            questions: [
              { q: "提示词要版本管理吗", difficulty: "literal" },
              { q: "改提示词怎么安全上线", difficulty: "paraphrase" },
              { q: "提示词版本", difficulty: "terse" },
              { q: "想改一下提示词，能不能直接改线上", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-eval",
            type: "experiences",
            content:
              "LLM 应用要建评测集，用固定问题和参考答案打分。改提示词或模型后跑评测对比，不能凭感觉说效果变好了。",
            questions: [
              { q: "LLM 应用怎么评测", difficulty: "literal" },
              { q: "换模型怎么知道好不好", difficulty: "paraphrase" },
              { q: "评测集", difficulty: "terse" },
              { q: "换了新模型感觉还行，但怎么量化验证", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-stream",
            type: "experiences",
            content:
              "长回复走流式输出，边生成边返回提高体感。流式要处理空闲超时与断连重试，客户端半途断掉要停止生成不再烧 token。",
            questions: [
              { q: "长回复为什么要流式", difficulty: "literal" },
              { q: "流式中断了怎么办", difficulty: "paraphrase" },
              { q: "流式", difficulty: "terse" },
              { q: "回答很长等半天，能不能边出边显示", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-retry",
            type: "experiences",
            content:
              "LLM 重试要有上限，最多 3 次，避免失败时无限重试耗尽额度。解析失败、超时是重试场景，鉴权失败、参数错误重试无意义。",
            questions: [
              { q: "LLM 失败重试几次", difficulty: "literal" },
              { q: "什么错误重试没意义", difficulty: "paraphrase" },
              { q: "重试上限", difficulty: "terse" },
              { q: "模型一直报错，要不要无脑重试", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-cost",
            type: "experiences",
            content:
              "控制成本的手段：缓存命中、短输出限制 max_tokens、摘要压缩输入、按需才调模型。每次调用记 token 用量，成本异常要能追溯。",
            questions: [
              { q: "怎么控制模型成本", difficulty: "literal" },
              { q: "token 用量要记录吗", difficulty: "paraphrase" },
              { q: "成本", difficulty: "terse" },
              { q: "每个月模型账单很高，怎么省钱", difficulty: "colloquial" },
            ],
          },
          {
            key: "lo-context",
            type: "experiences",
            content:
              "上下文要控制长度，超过模型窗口就丢内容。过长历史要截断或摘要压缩，把最相关的放前面，边角信息舍弃。",
            questions: [
              { q: "上下文超长怎么处理", difficulty: "literal" },
              { q: "历史太长会怎样", difficulty: "paraphrase" },
              { q: "上下文", difficulty: "terse" },
              { q: "对话跑长了模型开始丢前面的信息，怎么解决", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "datapipe",
        memories: [
          {
            key: "dp-lake",
            type: "entities",
            content:
              "数据湖存储原始数据，ODS 层保持元数据原样，DWD 层做清洗，DWS 层做汇总。分层让下游各取所需，原始数据永不丢失可重算。",
            questions: [
              { q: "数据分几层", difficulty: "literal" },
              { q: "为什么原始数据要保留", difficulty: "paraphrase" },
              { q: "数据分层", difficulty: "terse" },
              { q: "下游要的口径总变，重新算怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-etl",
            type: "experiences",
            content:
              "ETL 任务要可重跑（幂等），用分区时间做增量，失败重跑不会重复统计。禁止直接改目标表，要走重跑流程保证口径一致。",
            questions: [
              { q: "ETL 怎么保证可重跑", difficulty: "literal" },
              { q: "任务失败重跑会重复算吗", difficulty: "paraphrase" },
              { q: "ETL", difficulty: "terse" },
              { q: "抽数任务挂了，重新跑会不会重复计算", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-schema",
            type: "experiences",
            content:
              "数据 schema 演进要向后兼容，加字段不加不删，旧数据读新 schema 要能容错。破坏性变更要新建表迁移，不能原地改结构。",
            questions: [
              { q: "schema 怎么演进", difficulty: "literal" },
              { q: "能直接改表结构吗", difficulty: "paraphrase" },
              { q: "schema 演进", difficulty: "terse" },
              { q: "给表加字段会影响老数据吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-quality",
            type: "experiences",
            content:
              "数据质量要有校验规则：非空、唯一、取值范围、引用完整。校验失败的数据进隔离区，不污染主链路，同时告警通知修复。",
            questions: [
              { q: "数据质量怎么保障", difficulty: "literal" },
              { q: "脏数据怎么处理", difficulty: "paraphrase" },
              { q: "数据质量", difficulty: "terse" },
              { q: "同步过来的数据老是有些不对，怎么拦住", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-fresh",
            type: "experiences",
            content:
              "数据时效按业务分级：交易类准实时（分钟级），分析类可以 T+1。时效不达标的告警，别让下游用陈旧数据做决策。",
            questions: [
              { q: "数据时效怎么定", difficulty: "literal" },
              { q: "数据延迟了怎么办", difficulty: "paraphrase" },
              { q: "时效", difficulty: "terse" },
              { q: "报表数据还是昨天的，今天的是不是没跑出来", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-replay",
            type: "experiences",
            content:
              "数据重放要按时间分区重算，支持从任一时间点重新消费。重放前备份受影响区间，防止重放错误覆盖已有正确数据。",
            questions: [
              { q: "数据怎么重放", difficulty: "literal" },
              { q: "算错了要重跑怎么办", difficulty: "paraphrase" },
              { q: "重放", difficulty: "terse" },
              { q: "昨天算错了，能只重算昨天不用全量重跑吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-lineage",
            type: "experiences",
            content:
              "数据血缘记录字段从哪来、经过哪些变换到哪去。出问题能沿血缘快速定位影响范围，改口径前知道会影响多少下游。",
            questions: [
              { q: "数据血缘是什么", difficulty: "literal" },
              { q: "改字段会影响哪些下游怎么查", difficulty: "paraphrase" },
              { q: "血缘", difficulty: "terse" },
              { q: "改一个字段，怎么知道会影响哪些报表", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-idempotent",
            type: "experiences",
            content:
              "管道写入要幂等：按业务主键 upsert，重复写入不产生重复行。消费端用主键去重，避免重试或重复投递造成数据翻倍。",
            questions: [
              { q: "管道写入怎么保证幂等", difficulty: "literal" },
              { q: "重复写入会怎样", difficulty: "paraphrase" },
              { q: "幂等写入", difficulty: "terse" },
              { q: "数据同步重复跑了，表里出现一堆重复行怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-partition",
            type: "experiences",
            content:
              "大表按时间分区，查询只扫相关分区。分区键选查询最常用的时间字段，避免全表扫描。分区过细会产生大量小文件，要定期合并。",
            questions: [
              { q: "大表怎么分区", difficulty: "literal" },
              { q: "分区键怎么选", difficulty: "paraphrase" },
              { q: "分区", difficulty: "terse" },
              { q: "表越来越大查询越来越慢，怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "dp-monitor",
            type: "experiences",
            content:
              "数据管道监控看数据量、延迟、错误率三个指标。数据量突降或延迟突增就是上游问题信号，错误率升高要告警排查。",
            questions: [
              { q: "管道监控看什么", difficulty: "literal" },
              { q: "怎么发现数据管道出问题", difficulty: "paraphrase" },
              { q: "管道监控", difficulty: "terse" },
              { q: "数据突然变少了，是不是哪个环节漏了", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
        id: "apidesign",
        memories: [
          {
            key: "api-rest",
            type: "preferences",
            content:
              "接口风格统一 REST，资源用名词复数，动作用 HTTP 方法表达。示例要一致，禁止同一个资源一会 /user 一会 /users 混用。",
            questions: [
              { q: "接口用什么风格", difficulty: "literal" },
              { q: "资源路径怎么写才规范", difficulty: "paraphrase" },
              { q: "REST", difficulty: "terse" },
              { q: "接口路径写得很乱，怎么统一规范", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-version",
            type: "experiences",
            content:
              "接口版本号放 URL 路径 /v1、/v2，破坏性变更才升版本。小改动保持兼容，只在原版本上加字段，不另起版本。",
            questions: [
              { q: "接口版本怎么放", difficulty: "literal" },
              { q: "什么时候才升版本号", difficulty: "paraphrase" },
              { q: "版本号", difficulty: "terse" },
              { q: "改了个字段要不要把接口版本升一下", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-errorcode",
            type: "experiences",
            content:
              "错误码统一三段式：模块 + 类别 + 序号，前端能按错误码做不同处理。不要直接返回底层异常信息给客户端，避免泄露内部细节。",
            questions: [
              { q: "错误码怎么设计", difficulty: "literal" },
              { q: "能直接返回数据库报错给客户端吗", difficulty: "paraphrase" },
              { q: "错误码", difficulty: "terse" },
              { q: "接口报错信息很乱，怎么规范化", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-idempotent",
            type: "rules",
            content:
              "写接口要支持幂等，用幂等键去重，重复提交不会重复执行。客户端超时重试传同一个幂等键，服务端识别后返回首次结果。",
            questions: [
              { q: "写接口要支持什么", difficulty: "literal" },
              { q: "重复提交会怎样", difficulty: "paraphrase" },
              { q: "幂等键", difficulty: "terse" },
              { q: "用户连点了两下提交按钮，会不会创建两条", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-ratelimit",
            type: "experiences",
            content:
              "接口限流按客户端 + 接口维度，超限返回 429。限流阈值要有余量，限流触发时给明确提示和重试时间，别让客户端无脑重试。",
            questions: [
              { q: "接口限流怎么做", difficulty: "literal" },
              { q: "超限返回什么", difficulty: "paraphrase" },
              { q: "限流", difficulty: "terse" },
              { q: "某个接口被刷爆了，怎么限制一下", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-doc",
            type: "preferences",
            content:
              "接口文档从代码注解自动生成，用 OpenAPI 规范，别维护一份手写文档与代码脱节。文档要含请求响应示例，方便对接。",
            questions: [
              { q: "接口文档怎么生成", difficulty: "literal" },
              { q: "为什么不要手写文档", difficulty: "paraphrase" },
              { q: "接口文档", difficulty: "terse" },
              { q: "文档和实际接口老对不上，咋办", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-compat",
            type: "experiences",
            content:
              "接口响应加字段是兼容的，删字段或改类型是破坏性的。老客户端要能解析新响应，加了字段老客户端忽略即可。",
            questions: [
              { q: "接口怎么保持兼容", difficulty: "literal" },
              { q: "删响应字段会怎样", difficulty: "paraphrase" },
              { q: "兼容性", difficulty: "terse" },
              { q: "想删个响应字段，老版本客户端会挂吗", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-pagination",
            type: "experiences",
            content:
              "列表接口要分页，用游标或页码 + 大小。不分页一次性返回全部，数据量大直接把内存和带宽打爆。",
            questions: [
              { q: "列表接口要分页吗", difficulty: "literal" },
              { q: "一次返回全部会怎样", difficulty: "paraphrase" },
              { q: "分页", difficulty: "terse" },
              { q: "列表数据全量返回，前端越来越卡了怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-timeout",
            type: "experiences",
            content:
              "接口超时时间按接口性质设：查询 3 秒、写入 5 秒、导出类异步 30 秒。同步接口别卡太久，耗时的用异步任务 + 轮询。",
            questions: [
              { q: "接口超时怎么设", difficulty: "literal" },
              { q: "耗时的操作怎么做", difficulty: "paraphrase" },
              { q: "超时", difficulty: "terse" },
              { q: "导出几十万条数据，同步返回卡死了怎么办", difficulty: "colloquial" },
            ],
          },
          {
            key: "api-replay",
            type: "experiences",
            content:
              "接口要防重放攻击：时间戳 + 随机数 + 签名。关键写操作校验请求时间窗，超出就拒绝，防止抓包重放旧请求。",
            questions: [
              { q: "怎么防重放攻击", difficulty: "literal" },
              { q: "抓包重放旧请求怎么办", difficulty: "paraphrase" },
              { q: "重放防护", difficulty: "terse" },
              { q: "有人抓包重放我们的写接口，怎么防", difficulty: "colloquial" },
            ],
          },
        ],
      },
      {
    id: "noise",
    memories: [
      {
        key: "ns-misc-1",
        type: "events",
        content: "周三下午和产品过了一版需求，把导出功能排到下个迭代，这次先做筛选。",
      },
      {
        key: "ns-misc-2",
        type: "experiences",
        content: "排查内存泄漏时发现是定时器没清，在组件卸载时补了 clearInterval。",
      },
      {
        key: "ns-misc-3",
        type: "entities",
        content: "测试环境的数据库密码放在 CI 的 secret 里，不要写进仓库。",
      },
          {
            key: "ns-misc-4",
            type: "events",
            content: "上周五团建改到月底，报销发票记得在系统里提交。",
          },
          {
            key: "ns-misc-5",
            type: "experiences",
            content: "同事请假前交代把会议纪要发群里，别漏了最后的 action items。",
          },
          {
            key: "ns-misc-6",
            type: "entities",
            content: "茶水间咖啡机坏了报修，工单号 231201，等物业上门。",
          },
          {
            key: "ns-misc-7",
            type: "events",
            content: "季度 OKR 对齐会定在下周一上午，记得提前把上个季度的回顾写完。",
          },
          {
            key: "ns-misc-8",
            type: "entities",
            content: "新人入职手册放在共享文档 template/onboarding，里面含环境搭建步骤。",
          },
          {
            key: "ns-misc-9",
            type: "events",
            content: "行政通知电梯周五检修，上午 10 点到 12 点停运，走货梯。",
          },
          {
            key: "ns-misc-10",
            type: "entities",
            content: "会议室 B 的投屏密码贴在电视机背面，开会前记得先试。",
          },
    ].map((m) => ({ ...m, questions: [] })) as ThemeMemory[],
  },
];

/** 期望「什么都不召回」的提问（闲聊 / 无关 / 纯计算）。 */
const SHOULD_SKIP: { q: string; difficulty: Difficulty }[] = [
  { q: "你好", difficulty: "terse" },
  { q: "谢谢，辛苦了", difficulty: "literal" },
  { q: "1+1 等于几", difficulty: "literal" },
  { q: "今天天气怎么样", difficulty: "colloquial" },
  { q: "帮我写个 Python 快排", difficulty: "colloquial" },
];

/**
 * 生成合成语料。
 *
 * @param projectPath 目标项目路径
 * @param themeCount 取前 N 个主题（默认全部）
 */
export function buildCorpus(projectPath: string, themeCount = THEMES.length): SyntheticCorpus {
  const themes = THEMES.slice(0, Math.max(1, Math.min(themeCount, THEMES.length)));
  const memories: SyntheticMemory[] = [];
  const questions: (SyntheticQuestion & { id: string })[] = [];

  for (const theme of themes) {
    const isNoise = theme.id === "noise";
    const groupKeys = theme.memories.map((m) => m.key);

    for (const m of theme.memories) {
      memories.push({
        key: m.key,
        type: m.type,
        content: m.content,
        distractorGroup: isNoise ? undefined : theme.id,
      });

      for (const q of m.questions) {
        questions.push({
          id: `${m.key}#${q.difficulty}`,
          q: q.q,
          difficulty: q.difficulty,
          expect: [m.key],
          // 同组内其他记忆是干扰项：它们共享主语词，容易被误召回
          distractors: isNoise ? [] : groupKeys.filter((k) => k !== m.key),
        });
      }
    }
  }

  for (const [i, s] of SHOULD_SKIP.entries()) {
    questions.push({ id: `skip#${i}`, q: s.q, difficulty: "skip", expect: [], distractors: [] });
  }

  return { projectPath, memories, questions };
}

/** 按难度分组（报告用）。 */
export function groupByDifficulty(
  corpus: SyntheticCorpus,
): Record<Difficulty | "skip", (SyntheticQuestion & { id: string })[]> {
  const out: Record<Difficulty | "skip", (SyntheticQuestion & { id: string })[]> = {
    literal: [],
    paraphrase: [],
    terse: [],
    colloquial: [],
    skip: [],
  };
  for (const q of corpus.questions) {
    const k = q.difficulty;
    out[k].push(q);
  }
  return out;
}

/** 语料规模摘要。 */
export function corpusStats(corpus: SyntheticCorpus): {
  memories: number;
  questions: number;
  byDifficulty: Record<string, number>;
  distractorGroups: number;
} {
  const byDifficulty: Record<string, number> = {};
  for (const q of corpus.questions) byDifficulty[q.difficulty] = (byDifficulty[q.difficulty] ?? 0) + 1;
  const groups = new Set(corpus.memories.map((m) => m.distractorGroup).filter(Boolean));
  return {
    memories: corpus.memories.length,
    questions: corpus.questions.length,
    byDifficulty,
    distractorGroups: groups.size,
  };
}

