# VLAM — 本地 Agent 上下文数据库

把 Agent 需要知道的**一切**（记忆、资源、技能、会话）放进一个可寻址、可检索、可审计的虚拟文件系统，
用 `vlam://` URI 统一访问。单用户本地部署，业务配置全存 SQLite，零外部服务依赖。

架构参考 [OpenViking](https://github.com/volcengine/OpenViking) 的上下文数据库模型，但按本地单机场景重写：
不引入 account / user / peer 三层（单用户恒为 1），用**项目**作为隔离维度。

## 为什么不是"一张表 + 检索"

项目前身 [NLAM](https://github.com/sfework/LAM) 用"整段记忆正文算向量 + 余弦阈值过滤"做召回，
实测结果是 42% 的请求注入了与当前问题无关的内容，而真正该召回的记忆一次都没出现。根因有三条：

| 根因 | 后果 | VLAM 的做法 |
|---|---|---|
| **表示尺度失配**：用户提问 5-15 字，记忆正文几十到几百字 | 同一条记忆的余弦随措辞在 0.38~0.57 间跳变，任何绝对阈值都会漏掉正确条目 | 向量索引打在 **L0 摘要**上——摘要本身是"这条内容回答什么问题"的陈述，与提问同尺度 |
| **分数不可作判据**：RRF 分数 `2/(60+rank)` 前 5 名挤在 85%~100% | 比例阈值数学上无效，119/150 次注满 5 条 | 分数只做**粗筛**，相关性交给 **LLM 裁决**（可判"全部无关"→ 本轮不注入） |
| **无跨轮记忆**：同一记忆每轮反复注入 | 覆盖率停滞（688 条只有 45.7% 曾注入过） | **去重冷却账本**：已注入的条目在后续 N 次召回中跳过 |

## 核心模型

### `vlam://` 虚拟文件系统

```text
vlam://
├── global/                                跨项目共享区（通用技能、全局资源）
└── projects/{projectId}/                  项目隔离区（跨项目不可见）
    ├── memories/
    │   ├── profile.md                     项目画像（常驻注入，不参与检索）
    │   ├── soul.md                        静态指令（常驻注入，不参与提取）
    │   ├── preferences/                   偏好与约定
    │   ├── entities/                      实体知识（模块、表、服务、路径）
    │   ├── events/                        事件与决策
    │   ├── cases/                         任务案例
    │   ├── experiences/                   可复用经验
    │   └── rules/                         强约束
    ├── resources/                         资料、文档、代码说明
    ├── skills/{name}/SKILL.md             可复用工作流程 + 附件
    └── sessions/{sessionKey}/
        └── history/archive_NNN/
            ├── messages.md
            ├── memory_diff.json           本次提取的审计记录
            └── .done
```

### L0 / L1 / L2 三层上下文

| 层 | 载体 | 上限 | 用途 |
|---|---|---|---|
| **L0** 摘要 | 节点 `abstract` 列 | 256 字 | **向量检索打在这一层**，粗相关性判断 |
| **L1** 概览 | 节点 `overview` 列 | 4000 字 | 导航、预算不足时代替正文 |
| **L2** 全文 | 节点 `body` 列 | 无 | 按需 `read` 读取，**绝不截断** |

`read(uri, level)` 可取任意档位；`read(uri/.abstract.md)` 做虚拟映射到父节点的 L0。
目录的 L0/L1 自底向上聚合子项摘要——先有子项摘要，才写得出"这个目录装的是什么"。

### 每轮召回链路

```mermaid
flowchart TD
  A[最后一条 user 文本] --> R{同一条消息<br/>已召回过?}
  R -->|是，工具循环| R2[复用整块注入结果<br/>字节一致，不推进轮次]
  R -->|否| B{闲聊/空?}
  B -->|是| Z1[本轮不注入]
  B -->|否| M{元请求?<br/>通知/上下文压缩}
  M -->|是| Z1
  M -->|否| C{续接指令?}
  C -->|是| D[复用上轮查询词]
  C -->|否| E[查询规划<br/>LLM 拆 0~5 条查询]
  D --> E
  E -->|0 条| Z1
  E --> F[多查询扇出检索<br/>L0 向量 + FTS 关键词，RRF 融合]
  F --> G[剔除冷却条目]
  G --> H[配额分桶 + token 预算<br/>full→overview→abstract→uri 逐级退档]
  H --> I[LLM 相关性裁决<br/>可判全部无关]
  I -->|无相关| Z1
  I --> J[无正文条目用 L0 摘要兜底<br/>兜不住则剔除]
  J --> K[渲染注入块 + 记账]
```

每一步都有失败降级路径，任一环挂掉都不会让本轮请求失败——最坏退化为"不注入"，等同纯代理。

**注入决策记录（`injections` 表）**：整轮复用不只在内存里——注入块按 `(项目, 会话, 锚点)` 落库，锚点是用户消息内容哈希，另存 `fs_nodes` 版本位。同一句话的后续请求（工具循环）与**进程重启后**的同一条消息，都回放逐字节相同的块；版本位变了（任务中途写入新记忆）即视为过期、重新召回。对齐 OpenViking 网关的 INJECTION 不可变记录（`kernel.py:415/566`、`records.py:10`）。

**退档条目用 L0 摘要兜底**：装配的单条上限 `perEntryCap = floor(预算/候选数)×2`，候选 130~200 时只有 16~24 tokens，一条 200 字摘要（≈300 tokens）塞不进去就整体退到 `uri` 档，而该档正文是空串。这些条目**靠 L0 摘要通过了重排 0.5 阈值**（`rerank.ts` 送评用「L0 + 正文」组合文本），属于"模型已判定相关、只是正文没预算展开"，直接剔除等于丢掉有效内容——实测 14 轮真实流量因此少注入 26.9%，而预算平均还剩 1038 tok/轮。收尾时改用 L0 兜底并把档位记为 `abstract`（如实反映深浅，且让冷却账本按"已提供内容"处理：`ledger.ts` 的 `detail <> 'uri'` 判定意味着 uri 档原本不冷却）；L0 与正文都空的才剔除。实测 477 个记忆节点里 95.0% 的 L0 是独立改写摘要而非正文截断，97.9% 保留标识符/路径/数字锚点。

**冷却抽干池子时补量**（移植 `gather.py:308-316` 的意图）：冷却在检索返回后才过滤，若前 200 名全在冷却窗口内本轮就空手；此时按 `cooled.size` 加深一次取数。与 OV 不同处是**懒触发**（候选池 200 是实测标定值，无差别加深会让 per-entry cap 变紧、档位退化）且**不写候选缓存**（缓存键不含会话，写入会让别的会话拿不到这些条目）。

## 快速开始

```bash
pnpm install
pnpm dev                 # 默认 http://127.0.0.1:8790
```

首次启动后打开 `http://127.0.0.1:8790`：

1. **模型** → 新增 LLM 条目（如 `http://127.0.0.1:11434/v1` + `qwen2.5:14b`），Embedding 条目（维度必须 1024）
2. **设置 → 模型绑定** → `gateway_llm`、`memory_llm`、`embedding_model` 各选一个
3. **项目** → 手工登记，或直接给网关发一轮对话

> 没有配置模型也能跑：摘要退化为程序化截断（首句 / 前 N 字），检索降级为纯关键词，网关与 MCP 面照常工作。

## 客户端接入

网关是**透明 OpenAI 兼容代理**，客户端只需把 Base URL 指向 `http://127.0.0.1:8790/v1`。

项目识别按以下优先级（识别失败不报错，降级为纯透传）：

1. **自定义 header** `x-project-path: <绝对路径>` —— 最可靠，任意客户端可用
2. **正文解析** `<workspace_info>` 段（VS Code Copilot）
3. **正文解析** `<cwd>` 段 / `Working directory:` 行（Claude Code、pi 等 CLI）

| 客户端 | 可行性 |
|---|---|
| VS Code Copilot | 开箱即用（`workspace_info`） |
| Claude Code / pi | 开箱即用（工作目录行 / cwd 段） |
| 支持自定义 header 的任意客户端 | 配 `x-project-path` |
| 提示词不含工作区信息的客户端 | 只能透传；或先经管理端登记 + 传 header |

### 项目识别的两个坑（实测）

**1. `<workspace_info>` 只认指令消息、且必须有闭合标签**

Agent 客户端会把工具返回原样带回请求正文。若扫描范围含 user / tool 消息，
工具输出里的代码行就会被当成工作目录：

```
e:/code/vlam/src/mcp/tool-defs.ts:32:    name: "search",   ← 被登记成项目
e:/code/vlam/frontend/src/views/sessions.jsx:28:  tab: 'messages',
```

因此解析器有三层收紧：**只扫 system/developer** → **缺 `</workspace_info>` 直接放弃**
（不能切到文末）→ **每个路径段单独校验**（拒绝含空白/引号/`<>|*?`/冒号/逗号的段）。
只用末段扩展名判断不够：`name: "search",` 没有扩展名，反而通过了校验。

**2. 对话落库必须过「final 闸门 + 游标增量」**

OpenAI 协议每轮全量重传 messages，Agent 的工具循环会在一次任务里发出十几次请求，
最后一条 user 文本始终是同一句。无条件 `append` 会把一句话记成十几条：

| 闸门 | 挡住什么 |
|---|---|
| **final**（响应无 `tool_calls`） | 工具循环的中间轮次 |
| **游标**（`sessions.handled_count` 之后的新增尾部） | 全量重传的历史 |
| **内容去重**（同会话同 role+content 跳过） | 客户端把同一句话重复带到尾部 |

判 final 必须看**响应**而不是请求尾部：工具循环最后一轮请求仍以 `tool` 消息收尾，
真正的文本回答在响应里。

### MCP 工具面

挂载 `http://127.0.0.1:8790/mcp`（Streamable HTTP，无状态）。工具清单：

**检索** `search`（装配式，首选）/ `find`（原始列表）/ `grep` / `glob`
**浏览** `ls` / `tree` / `read` / `download`
**写入** `write` / `edit` / `rm` / `mv` / `remember` / `add_resource` / `add_skill`
**会话** `session_history`
**数据库** `list_db_connections` / `sql_query`

`project_path` 必须指向已登记项目（审计口径，防凭空出现无历史数据）。

**project_path 的三种给法**（优先级从高到低）：

| 方式 | 说明 |
|---|---|
| 工具入参 `project_path` | 已在 `search` / `remember` / `add_resource` / `add_skill` / `session_history` / `list_db_connections` / `sql_query` 的 schema 里标为必填；`find` / `grep` / `glob` / `ls` / `tree` 为可选（传了 `uri` / `target_uri` 就不必传） |
| 请求头 `x-project-path` | 单项目客户端配一次即可，不必指望模型每轮记得带参数；显式入参优先于请求头 |
| —— | `read` / `download` / `write` / `edit` / `rm` / `mv` 不需要：URI 自带 `vlam://projects/{id}/` |

匹配是**规范化后的精确等值**（小写、`/` 分隔、去尾斜杠），不做前缀或祖先推断——传子目录会明确报「未登记」并列出已登记路径，而不是静默归到父项目。

> 历史坑：`project_path` 曾只在服务端校验、没写进 `inputSchema`。客户端严格按 schema 填参，于是检索与写入族工具**必然**报「无法解析 project_path」。声明与 `needsProject` 判定的一致性由 `test/internal.test.ts` 守住。

## 参数调优

全部参数在 **设置** 页可改。说明里写的是**实测取值依据**，因为这几个参数的表现与直觉相反：

| 参数 | 默认 | 为什么是这个值 |
|---|---|---|
| `retrieval_score_threshold` | 0.3 | **只做粗筛**。实测同一条记忆的余弦随措辞在 0.38~0.57 波动，定高必漏答。精准判定交给裁决 |
| `recall_max_tokens` | 1600 | 用**预算**而不是 `top_k` 控制条数。固定 top_k 会强迫系统凑数 |
| `recall_arbiter_input_limit` | 60 | **名字带 arbiter，实际同时门控 cross-encoder 重排的入组名单**：装配产出近 200 条，只有前 N 条能送到模型面前。旧值 12 实测截断 11.1% 的正确答案（含装配第 34、100 名的），是漏答的首要原因；而重排是单次批量请求，12 条 117ms、200 条 367ms，放宽几乎无代价。若改用 pointwise（每条一次调用，单批约 6s）或开启 listwise 裁决，需调回 30 |
| `recall_arbiter_timeout_ms` | 15000 | 需覆盖 429 退避重试。实测单次约 1s，退避后 3~6s；定 4000 会频繁超时 |
| `recall_total_timeout_ms` | 8000 | 单轮总预算。剩余不足 500ms 时跳过裁决直接注入（优先牺牲裁决而非检索）|
| `recall_dedup_turns` | 5 | 已注入条目在后续 N 次召回中跳过，提升有效覆盖率。**轮次 = 用户消息数**（`recall_turn_reuse` 开启后同一条消息的重复请求不再推进时钟） |
| `recall_turn_reuse` | true | 同一条用户消息的重复请求（Agent 工具循环）复用整块注入结果。实测一条消息平均触发 41 次、最多 483 次召回，且重排分数抖动会让同一句话一次注入一次跳过；复用后注入块逐字节一致并省掉重复模型调用。对齐 OpenViking 网关的 anchor + replay |
| `recall_meta_request_skip` | true | 跳过客户端元请求（`<system_notification>`、`<tools_changed_notice>`、上下文压缩请求）。这类消息无检索锚点，实测占注入总量 58.4% |
| `recall_priority_floor` | 0 | 剔除 `meta.priority` 低于此值的记忆。**只作用于显式带该字段的节点**，资源/技能不受影响 |
| `recall_priority_weight` | 15 | 装配阶段按 priority 挪动的**名次数**（满分差时的上限）。设成 100 等于让 priority 接管排序 |
| `profile_refine_enabled` | true | 提交后自动凝练 `profile.md`。画像是常驻注入、不参与检索与裁决，这是它唯一的自我纠错通道 |

### 记忆的有效性维护

没有 TTL 与时间衰减——记忆不按"多久没被提到"淘汰，而是靠两条通道保持有效：

| 通道 | 触发 | 机制 |
|---|---|---|
| **冲突替换** | 每次会话提交提取后 | 新记忆检索相似旧记忆 → LLM 判 `add/update/skip/delete`，被推翻的旧条目软删并留 `memory_diff.json` 审计 |
| **画像凝练** | 同上（`profile_refine_enabled`） | 把本轮增删改合并重写进 `profile.md`，提示词明确要求"删除已过时的内容" |

第二条是必需的，不是优化：`profile.md` / `soul.md` 走快照**常驻注入**，不参与检索、不参与裁决、不参与冷却账本——召回链路里所有无效内容过滤都绕过了它。写进过时内容就会每轮误导模型且无法自我纠正。凝练取**极度保守**策略：调用失败、返回空、输出超过上限 120% 时一律保留原画像，绝不覆盖。

`recall_priority_floor` / `recall_priority_weight` 则让提取时打的 0-100 分真正生效（此前只写进 `meta` 无人读取）：低于下限的记忆被剔除，其余按 priority 在装配阶段做**名次级**软偏置。

### 三个与直觉相反的设计

**1. 不裁决比裁决更好（默认关闭 LLM 裁决）**

实测同语料（1727 条真实记忆 + 18 条人工探针）：

| 方案 | 命中率 | 精确率 | 平均注入 | 耗时 |
|---|---|---|---|---|
| 无裁决 + top-5 | 77.8% | 23.3% | 5.00 | ~200ms |
| LLM 裁决 | 77.8% | 35.4% | 2.67 | **7738ms** |
| **无裁决 + top-3** | **77.8%** | **38.9%** | 3.00 | **2442ms** |

**裁决不提升命中率**（正确答案早已在候选里），它只压缩注入条数。而"按 top-k 硬截断"在相同命中率下精确率更高，且**零模型调用**（省掉每轮 4-8 秒）。

因此 `recall_arbiter_enabled` 默认 **false**，用 `recall_inject_top_k=3` 控制精度。裁决保留为可选项，适合"候选同主题干扰特别严重"的语料。

**2. 检索用「规划结果 + 原话」双通道**

规划器会把原意改写错，而且错得很自然。实测：

```
原问题：「能不能顺手修别的问题」（问的是"允许边界"这条规则）
规划为：["当前正在修复的问题是什么", "还有哪些待修的技术债",
         "项目待办清单和已知缺陷记录", "最近改动涉及的模块与代码说明"]
```

规划器把它读成了"有哪些问题要修"，跑去找待办清单——正确答案 `pf-no-fix`（一条"不要顺手修无关问题"的规则）**从未进入候选池**。

因此检索集合 = 规划结果 + **原话本身**。效果：8 道难题的漏答率从 **53% 降到 4%**。

**3. 裁决前的装配必须覆盖全部候选池**

候选池 200 条时，若按 `auto` 档位装配，events/experiences 类别会用 `overview` 档（每条约 400 tokens），40 条就吃光预算，**后面 160 条降级为 `uri` 档（只有引用没有内容）**。裁决器看到一堆空条目会全部丢弃，实测命中率直接归零。

修法：裁决前强制用 `abstract` 档（每条约 50 tokens），200 条约 10000 tokens 能完整装下，每条都有实际内容。

**4. MMR 多样性重排是有害的（默认关闭）**

实测 λ=0.75 时「已重启」的正确答案从第 8 名退到第 11 名、「数据库连接」从第 2 名退到第 6 名。原因：**正确答案本身与已选条目同主题**，MMR 的多样性惩罚正好把它压下去。

`recall_mmr_lambda` 默认 0（关闭）。

## 质量测试

`scripts/quality-test.ts` 是一个**自带 ground truth** 的三层仿真测试：

```bash
node --import tsx scripts/quality-test.ts                      # 全量（L1+L2+L3）
node --import tsx scripts/quality-test.ts --layer=l1           # 只测检索层
node --import tsx scripts/quality-test.ts --regenerate         # 换模型后必须加：重生成全部摘要
node --import tsx scripts/quality-test.ts --throttle=800       # 低配额上游需要节流
node --import tsx scripts/quality-test.ts --no-arbiter         # 关闭裁决做对比
node --import tsx scripts/quality-test.ts --load-only          # 只装载语料
```

| 层 | 测什么 |
|---|---|
| **L1 检索层** | Retriever 单次检索：正确答案能否召回、排第几 |
| **L2 召回层** | 完整链路：规划 → 扇出 → 冷却 → 装配 → 裁决 |
| **L3 会话层** | 多轮序列：跨轮冷却、跨项目隔离、续接指令、闲聊跳过 |

**为什么不用 LLM 判定**：不可复现、受额度限流。这里让语料自带答案（每条记忆绑定"该回答哪些提问"），判定是集合运算，结果确定。

**难度分级**：`literal`（词面重合）/ `paraphrase`（语义改写）/ `terse`（2-6 字极短）/ `colloquial`（口语化），另加 `skip`（应跳过的闲聊）。每个主题内多条记忆共享主语词，构成**同主题干扰组**，用来测区分力。

报告写入 `data/Logs/quality-report-*.md`，含指标表、分难度明细、失败清单与全部注入内容。


## 与 NLAM 的功能对应

| NLAM | VLAM |
|---|---|
| Agents（智能体定义） | **移除** → `skills/` 承载可复用工作流程 |
| 知识库 | **移除** → `resources/` 承载资料 |
| memory_items 表 + kind 枚举 | `memories/{type}/` 目录树，8 类内置分类 |
| 画像全文常驻 | `profile.md` + `soul.md` 常驻（语义不变，位置改到 FS） |
| 累计 N 条消息触发提取 | **两阶段提交**：归档（同步）/ 提取（异步），带 `memory_diff.json` 审计 |
| 模型 / 设置 / 除噪 / 日志 | 保留（设置项按上下文数据库模型重构） |
| 数据库 MCP 工具 | 保留（`list_db_connections` / `sql_query`） |

## 目录结构

```text
migrations/         手写 SQL（唯一事实源，按文件名升序应用）
src/
  fs/               vlam:// URI 规范 + 虚拟文件系统仓储与服务
  db/               连接、FTS5、sqlite-vec、语义队列、索引同步
  extract/          L0/L1 生成、语义 worker、后台调度器、提示词
  retrieve/         混合检索、查询规划、去重账本
  assemble/         配额 + 预算 + 档位退场 + 相关性裁决
  memory/           召回编排、对话、提交、记忆提取
  gateway/          OpenAI 兼容网关（除噪 → 快照 → 召回 → 转发 → 回流）
  api/              管理 API + MCP 内部实现
  mcp/              MCP Server 与工具定义
  projects/         项目登记、路径解析、外部数据库连接
  settings/         注册表 + 服务
frontend/           管理前端（React + Semi UI + react-router-dom，Vite 构建）
test/               单元与端到端测试
```

### 管理前端

技术栈与 NLAM 一致：`react-router-dom` + Semi `Layout/Nav/Breadcrumb`，菜单 / 路由 / 面包屑
由 `Common/MenuItems.jsx` 单一数据源驱动；通用表格、搜索区、表单弹窗、删除确认、Toast
来自 `Common/Component.jsx` 套件。

首页是**项目**（`/`）。项目是 VLAM 的一级隔离维度，先选项目再看记忆 / 会话 / 文件系统；
原先的总览页已取消（其健康度信息并入文件系统的索引状态与召回诊断页，`/api/health` 一并移除）。

| 路由 | 视图 | 说明 |
|---|---|---|
| `/` | 项目 | 登记 / 改名换目录 / 软删 + 每项目数据库连接 |
| `/Memories` | 记忆 | 按类型分组 + `profile.md` / `soul.md` 常驻上下文编辑，可手工触发画像凝练 |
| `/FileSystem` | 文件系统 | `vlam://` 树浏览，L0/L1/L2 三档对照与正文编辑 |
| `/Sessions` | 会话与提交 | 待归档消息、手工触发提交、`memory_diff` 审计 |
| `/Diagnostics` | 召回诊断 | 单句走完整链路，逐环节暴露规划 / 候选 / 冷却 / 裁决 / 耗时 |
| `/Models` | 模型 | 提供商条目（llm / embedding / rerank 三类，自动获取或手输模型清单） |
| `/Settings` | 设置 | 按注册表自动渲染控件，说明里写实测取值依据 |
| `/Tools` | 工具库 | MCP 端点实际开放的工具清单（数据源即 `TOOL_DEFS`） |
| `/DenoiseRules` | 除噪规则 | 起止标记对，转发 / 记忆通道独立开关 |
| `/Logs` | 日志 | 按小时分片浏览，召回链路每请求一行 |

### 三类模型条目

`models` 表按 `category` 区分三种用途，结构完全同构（地址 + 凭据 + 模型清单），
具体用哪个模型由**设置 → 模型绑定**选择（`gateway_llm` / `memory_llm` / `query_planner` /
`embedding_model` / `rerank_model`）：

| category | 用途 | 额外字段 |
|---|---|---|
| `llm` | 网关转发、记忆提取、查询规划与裁决 | — |
| `embedding` | 向量化（维度固定 1024） | — |
| `rerank` | Cross-encoder 重排 | `provider`：`dashscope`（服务化路径 `/api/v1/services/rerank/...`）或 `openai`（通用 `/rerank`） |

`rerank` 单列一类而不复用设置里的散装字符串，是因为协议包装层各家不同
（dashscope 的 `input.documents` / `output.results` vs 通用 `{query, documents}`），
把协议交给条目承载后，**换重排供应商只需在「模型」页新增/切换条目，不需要改代码**。

`provider` 只决定请求/响应的包装形状，不绑定具体厂商：
dashscope 形态覆盖 DashScope 及其兼容网关，openai 形态覆盖 Cohere / Jina / 本地 vLLM 等。
模型名、地址、凭据全部来自条目，因此任何符合这两种协议之一的重排模型都可直接接入。

## 开发

```bash
pnpm typecheck        # tsc --noEmit
pnpm test             # vitest run
pnpm build:web        # 构建 frontend/dist（由主服务托管）
```

环境变量只有进程级的三个：`PORT`（默认 8790）、`DATA_DIR`（默认 `./data`）、`FRONTEND_DIST`。

监听地址固定 `127.0.0.1`（IPv4 回环），不可配置也不应改成 `0.0.0.0`——`/api` 与 `/internal`
无鉴权。绑 IPv4 而不是 `localhost` 的原因：`localhost` 的解析结果由 DNS 顺序决定，
Node 17+ 在 Windows 上会优先 `::1`，届时只监听 IPv6 回环，客户端连 `127.0.0.1` 会直接被拒。

## License

MIT
