/**
 * MCP 工具定义（供 server 注册）。
 *
 * 工具清单按 OpenViking 的 `/mcp` 端点对齐（`openviking/server/mcp_endpoint.py`）：
 *   search / find / read / ls / tree / glob / grep / write / edit / rm / mv /
 *   remember / add_resource / add_skill / session_history / download
 * 加上 VLAM 保留的数据库工具（list_db_connections / sql_query）。
 *
 * 与 OpenViking 的取舍：
 *  - 不提供 `find_mcp_tools` / `invoke_mcp_tool`（live context 需要挂载外部 MCP server，
 *    单机部署下收益低于复杂度，暂不实现）；
 *  - 不提供 `privacy_*`（单用户无隐私分域需求）；
 *  - `remember` 直接写 memories，不经过会话（MCP 主动记录的自然入口）。
 */

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** JSON Schema（inputSchema）。 */
  schema: Record<string, unknown>;
}

const str = (description: string) => ({ type: "string", description });
const optStr = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });

/**
 * 项目归属参数。
 *
 * 必须在这里声明：服务端 `resolveContext` 只认 `args.project_path`，
 * 客户端按 inputSchema 填参——schema 不声明它就没人会传，
 * 于是所有项目作用域的工具必然报「无法解析 project_path」。
 * 声明与 `needsProject` 的判定必须保持同步（有测试守住）。
 */
const projectPath = str("项目绝对路径（工作区根目录，即常驻上下文 <project> 段的值）");

export const TOOL_DEFS: readonly ToolDef[] = [
  // ── 检索 ──
  {
    name: "search",
    title: "上下文检索（装配模式）",
    description:
      "检索本项目上下文并按预算装配成可注入块返回。这是首选的检索入口：会做查询规划、配额分配、token 预算与相关性裁决，直接返回带 uri 的要点。用户问题涉及历史决策、约定、偏好、项目事实时使用。",
    schema: {
      type: "object",
      properties: {
        query: str("用户问题原文。不要缩短成关键词——会丢掉偏好类记忆"),
        max_tokens: num("本次返回的 token 预算，默认读设置 recall_max_tokens"),
        purpose: optStr("配额预设：coding（侧重资源与技能）或 chat（侧重事件与实体）"),
        detail: optStr("档位：auto / abstract / overview / full"),
        session_id: optStr("会话 id，用于跨轮去重（可选）"),
        context_type: optStr("限定上下文类型：memory / resource / skill（可选）"),
        project_path: projectPath,
      },
      required: ["query", "project_path"],
    },
  },
  {
    name: "find",
    title: "语义检索（原始列表）",
    description:
      "直接向量+关键词混合检索，返回原始命中列表（带分数与摘要），不做装配与裁决。需要自己筛选用它；需要可直接使用的上下文用 search。",
    schema: {
      type: "object",
      properties: {
        query: str("检索文本"),
        limit: num("最多返回条数，默认 10"),
        target_uri: optStr("限定检索目录 URI，如 vlam://projects/xxx/memories/"),
        context_type: optStr("限定类型：memory / resource / skill"),
        score_threshold: num("余弦粗筛下限"),
        project_path: optStr("项目绝对路径；已用 target_uri / context_type 限定作用域时可省略"),
      },
      required: ["query"],
    },
  },
  {
    name: "grep",
    title: "内容正则搜索",
    description: "按正则逐行匹配正文，返回 uri + 行号 + 行内容。查找精确字符串（错误码、配置键、端口号）时用它",
    schema: {
      type: "object",
      properties: {
        pattern: str("正则表达式"),
        uri: optStr("限定目录，默认全项目"),
        case_insensitive: bool("是否忽略大小写，默认 true"),
        limit: num("最多返回行数，默认 100"),
        project_path: optStr("项目绝对路径；已用 uri 限定目录时可省略"),
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    title: "路径模式匹配",
    description: "按 glob 模式匹配路径（`*` 单段、`**` 跨段、`?` 单字符、`[]` 字符集）",
    schema: {
      type: "object",
      properties: {
        pattern: str("glob 模式，如 **/*.md"),
        uri: optStr("起始目录，默认项目根"),
        limit: num("最多返回条数，默认 100"),
        project_path: optStr("项目绝对路径；已用 uri 限定目录时可省略"),
      },
      required: ["pattern"],
    },
  },

  // ── 浏览 ──
  {
    name: "ls",
    title: "列出目录",
    description: "列出目录直接子项，每项附 L0 摘要——先看摘要再决定要不要 read 全文",
    schema: {
      type: "object",
      properties: {
        uri: optStr("目录 URI，默认项目根"),
        recursive: bool("是否递归"),
        directories_only: bool("是否只列目录"),
        limit: num("最多返回条数"),
        project_path: optStr("项目绝对路径；未传 uri 时用于定位项目根"),
      },
      required: [],
    },
  },
  {
    name: "tree",
    title: "目录树",
    description: "以扁平数组返回目录后代，附相对路径",
    schema: {
      type: "object",
      properties: {
        uri: optStr("起始目录 URI"),
        level_limit: num("最大深度，默认 3"),
        directories_only: bool("是否只列目录"),
        project_path: optStr("项目绝对路径；未传 uri 时用于定位项目根"),
      },
      required: [],
    },
  },
  {
    name: "read",
    title: "读取内容",
    description:
      "读取指定 URI 的内容。level=0 取 L0 摘要、1 取 L1 概览、2 取全文。需要精确细节（字段名、命令、配置值）时用 level=2",
    schema: {
      type: "object",
      properties: {
        uri: str("要读取的 URI"),
        level: num("档位 0/1/2，默认 2（全文）"),
      },
      required: ["uri"],
    },
  },
  {
    name: "download",
    title: "下载文件",
    description: "以原始字节返回文件内容（导出、备份用）。一般读取用 read",
    schema: {
      type: "object",
      properties: { uri: str("要下载的文件 URI") },
      required: ["uri"],
    },
  },

  // ── 写入 ──
  {
    name: "write",
    title: "写入文件",
    description:
      "写入或覆盖文件内容。父目录自动创建。写入后系统会异步生成 L0/L1 摘要并建索引，因此新内容几秒内即可被检索到",
    schema: {
      type: "object",
      properties: {
        uri: str("目标 URI（不能是 .abstract.md / .overview.md 等侧车）"),
        content: str("完整正文"),
        tags: { type: "array", items: { type: "string" }, description: "检索标签" },
      },
      required: ["uri", "content"],
    },
  },
  {
    name: "edit",
    title: "局部编辑",
    description: "按字符串替换修改文件。默认要求唯一匹配；需要改多处时设 replace_all=true",
    schema: {
      type: "object",
      properties: {
        uri: str("目标 URI"),
        old_string: str("要被替换的原文（含足够上下文以保证唯一）"),
        new_string: str("替换后的内容"),
        replace_all: bool("是否替换全部匹配"),
      },
      required: ["uri", "old_string", "new_string"],
    },
  },
  {
    name: "rm",
    title: "删除",
    description: "软删文件或目录。删除非空目录必须 recursive=true",
    schema: {
      type: "object",
      properties: {
        uri: str("目标 URI"),
        recursive: bool("目录是否递归删除"),
      },
      required: ["uri"],
    },
  },
  {
    name: "mv",
    title: "移动/重命名",
    description: "移动文件或目录。目录移动会整棵子树重写 URI，索引同步重建",
    schema: {
      type: "object",
      properties: {
        from_uri: str("源 URI"),
        to_uri: str("目标 URI"),
      },
      required: ["from_uri", "to_uri"],
    },
  },
  {
    name: "remember",
    title: "记录记忆",
    description:
      "主动记录一条长期记忆（偏好、决策、事实、经验、规则）。用户明确说\"记住…\"或陈述了未来仍有用的信息时调用。写入 memories/{type}/ 下，系统会自动去重合并",
    schema: {
      type: "object",
      properties: {
        content: str("要记住的内容，写成自包含的一句或几句（未来单独看也能懂）"),
        type: optStr("类型：profile / preferences / entities / events / cases / experiences / rules，默认 preferences"),
        priority: num("优先级 0-100，默认 70。90+ 核心约束，70-89 重要约定，50-69 一般事实"),
        project_path: projectPath,
      },
      required: ["content", "project_path"],
    },
  },
  {
    name: "add_resource",
    title: "导入资源",
    description:
      "把文档/代码/说明导入为资源，写入 resources/ 下并建索引。支持直接给内容，或给本地路径由服务端读取",
    schema: {
      type: "object",
      properties: {
        name: str("资源名称（决定 URI 路径，可用子目录如 api/auth）"),
        content: optStr("资源正文；与 path 二选一"),
        path: optStr("本地文件路径；与 content 二选一"),
        tags: { type: "array", items: { type: "string" }, description: "检索标签" },
        project_path: projectPath,
      },
      required: ["name", "project_path"],
    },
  },
  {
    name: "add_skill",
    title: "安装技能",
    description: "安装一个技能包：写入 skills/{name}/SKILL.md，可附附件。技能用于承载可复用的工作流程",
    schema: {
      type: "object",
      properties: {
        name: str("技能名（决定 URI：skills/{name}/）"),
        content: str("SKILL.md 正文（步骤与约束）"),
        project_path: projectPath,
        files: {
          type: "array",
          description: "附件列表",
          items: {
            type: "object",
            properties: { path: str("相对路径"), content: str("文件内容") },
            required: ["path", "content"],
          },
        },
      },
      required: ["name", "content", "project_path"],
    },
  },

  // ── 会话 ──
  {
    name: "session_history",
    title: "会话历史",
    description: "读取会话的归档摘要与提交记录（memory_diff 审计）",
    schema: {
      type: "object",
      properties: {
        session_id: optStr("会话 id；不给则返回最近会话"),
        limit: num("返回条数，默认 10"),
        project_path: projectPath,
      },
      required: ["project_path"],
    },
  },

  // ── 数据库（保留 NLAM 能力） ──
  {
    name: "list_db_connections",
    title: "列出数据库连接",
    description: "列出本项目已配置的外部数据库连接（名称与类型，不含连接串）。执行 SQL 前先调它拿连接名",
    schema: {
      type: "object",
      properties: {
        project_path: projectPath,
      },
      required: ["project_path"],
    },
  },
  {
    name: "sql_query",
    title: "只读 SQL 查询",
    description:
      "对项目已配置的外部数据库执行只读查询（仅 SELECT/WITH/SHOW/EXPLAIN）。返回行数受 sql_query_max_rows 限制",
    schema: {
      type: "object",
      properties: {
        project_path: projectPath,
        conn: str("连接名（先用 list_db_connections 获取）"),
        sql: str("只读 SQL"),
      },
      required: ["project_path", "conn", "sql"],
    },
  },
];

export const TOOL_NAMES = new Set(TOOL_DEFS.map((t) => t.name));
