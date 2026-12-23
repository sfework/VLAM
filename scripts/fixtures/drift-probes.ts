/**
 * 语义漂移探针：提问与记忆正文**措辞完全不重合**，但语义指向同一条记忆。
 *
 * 为什么需要这类探针（与"探针型"查询的本质区别）：
 *
 * 探针型查询（如「网关转发为什么不用内置 fetch」）几乎逐字复述记忆正文，
 * 纯向量/关键词检索都能轻松命中——NLAM 在这类查询上是 94% 命中率。
 * 但它测不出"用户真实提问方式"下的表现，因为真实用户不会复述你的文档。
 *
 * 语义漂移查询的特征：
 *   1. 问题里的术语与记忆正文**没有交集**（如问"怎么防止手滑删库"而非"只读守卫"）
 *   2. 需要理解意图才能对应到正确记忆（"省钱" → "缓存策略"）
 *   3. 往往指向记忆里的**结论**而非主题词（"为什么会那样" → "决策理由"）
 *
 * 这类查询是纯向量检索的盲区，也是 VLAM 那套
 * （查询规划 → 原话双通道 → 装配）应当体现价值的地方。
 *
 * 每条探针都基于 NLAM 真实记忆（1727 条）标注。
 */

export interface DriftProbe {
  /** 提问（措辞与记忆正文刻意不重合）。 */
  q: string;
  /** 期望命中的记忆 id（NLAM 原 id）。 */
  expect: string[];
  /** 漂移类型（用于分组分析）。 */
  drift: DriftType;
  /** 为什么算漂移（人工标注依据，也是人工复核时的判据）。 */
  why: string;
}

export type DriftType =
  /** 口语化：把技术术语换成大白话 */
  | "colloquial"
  /** 意图化：问"要达成什么"而不是"是什么" */
  | "intent"
  /** 追问原因：问"为什么"而不含术语 */
  | "why"
  /** 场景迁移：描述使用场景而非概念名 */
  | "scenario"
  /** 极短指代：2-4 字，靠上下文才能定位 */
  | "terse";

/**
 * 探针集：基于 NLAM 1717 条真实记忆标注。
 *
 * 标注原则（严格）：**提问里不能出现记忆正文里的关键术语**。
 * 例如记忆讲"权限码判定"，提问必须是"怎么判断谁能看哪些数据"，
 * 而不能是"权限码怎么判定"——后者是探针型，不属于漂移。
 */
export const DRIFT_PROBES: DriftProbe[] = [
  // ── 口语化：技术术语 → 大白话 ──
  {
    q: "怎么防止手滑把库删了",
    expect: ["l1_21eec9494d19496c"],
    drift: "colloquial",
    why: "记忆讲的是「访问数据库前必须确认可访问性、禁止擅自用连接串」，提问用'手滑删库'描述风险场景，无术语重合",
  },
  {
    q: "前端弹窗里那个保存按钮为什么要分两个页签",
    expect: ["l1_f57a6513e5ab41ef"],
    drift: "colloquial",
    why: "记忆讲的是「models 表结构 + 弹窗双页签独立存态」，提问只说'保存按钮分两页签'",
  },
  {
    q: "页面加载时那个转圈动画是怎么做的",
    expect: ["l1_3e0e3196981b478a"],
    drift: "colloquial",
    why: "记忆讲「双环对旋 + WebView2 加载动画 + Border 负 Margin」，提问用'转圈动画'",
  },
  {
    q: "后端报错的时候前端会看到什么",
    expect: ["l1_d1cc5c0cbfea4962"],
    drift: "colloquial",
    why: "记忆讲「禁止 ?? throw、统一 return Error、避免 500」，提问问'前端看到什么'，是同一约束的用户视角",
  },

  // ── 意图化：问要达成什么 ──
  {
    q: "怎么让长对话不要每次都从头发一遍",
    expect: ["l1_35607ee25b3c4c65"],
    drift: "intent",
    why: "语义上接近「复用/预热」类记忆（AudioContext 预解锁与复用）；提问问'怎么避免重复'，不含'复用''预热'",
  },
  {
    q: "怎么保证两个人不会同时操作同一个阀门",
    expect: ["l1_728e3af85f2f4689"],
    drift: "intent",
    why: "记忆讲「开关阀全链路 9 层 + 互斥规则 + 双开脏数据降级」，提问问'如何保证互斥'",
  },
  {
    q: "怎么让搜索能搜到带加号的号码",
    expect: ["l1_9ca1f95cc2b641f2"],
    drift: "intent",
    why: "记忆讲「号码搜索匹配规范：Name 用原始关键词、Phone 用归一化」，提问只描述现象'带加号'",
  },

  // ── 追问原因：问为什么 ──
  {
    q: "为什么要把两个目录合成一个工程",
    expect: ["l1_759c0b5176c24686"],
    drift: "why",
    why: "记忆讲「Sim 与 Game 合并为单一 Godot 工程，AoI.csproj 统一编译」，提问问'为什么合并'",
  },
  {
    q: "为什么代码里不能写我们的内部编号",
    expect: ["mem_49b01fb51be4415c"],
    drift: "why",
    why: "记忆讲「注释引用内部文档（§号/决策编号/TAM）需改为自解释描述，绝对路径改相对路径」，提问用'内部编号'泛化，无'注释改革/语义化'术语",
  },
  {
    q: "为什么要把毫秒时间戳切一段出来",
    expect: ["mem_bf884faf67be44f0"],
    drift: "why",
    why: "记忆讲「NewID 分布式节点支持：NODE_ID 1-255、15 位布局」，提问只描述'切一段时间戳'",
  },

  // ── 场景迁移：描述使用场景 ──
  {
    q: "我要加一个新的管理接口，权限该写在哪",
    expect: ["l1_2e6217e742b744a3"],
    drift: "scenario",
    why: "记忆讲「NSMS 权限判定：取消 RoleId、统一 Permissions 权限码、前后端同步」，提问是'我要加接口'的场景",
  },
  {
    q: "新来的同事想知道哪些数据他能看到",
    expect: ["l1_e44a21d1868e4214"],
    drift: "scenario",
    why: "记忆讲「权限码分段 + 主副管理员 + GetAccountOptions 例外」，提问是'新同事'场景",
  },
  {
    q: "要发一条能撤回的通知，得满足什么条件",
    expect: ["l1_b70946d354be4c22", "l1_a750bd208e4c42fc"],
    drift: "scenario",
    why: "记忆讲「eNota 撤回鉴权：1002 权限/本部门/创建人」，提问描述'要发通知'场景",
  },

  // ── 极短指代 ──
  {
    q: "那三个权限码是哪几个",
    expect: ["mem_21b972e3bff447fe"],
    drift: "terse",
    why: "记忆讲「角色预设 Admin/ViceAdmin/Main/Sub + 权限码分段」，提问是极短指代",
  },
  {
    q: "轮灌隔夜怎么办",
    expect: ["l1_977e1297a5cc4ebc"],
    drift: "terse",
    why: "记忆讲「GroupRunExecutor 轮灌次日启动 + LastGroupKeepOpen 过夜」，提问压缩为 6 字",
  },
  {
    q: "12px 是哪来的",
    expect: ["l1_841ae19e2a684d0f"],
    drift: "terse",
    why: "记忆讲「UI 遵循 WPF 规范、全局基准字号 12px、10-17 批准实施」，提问只问来源",
  },
];

/** 可以直接用于两边的探针（过滤掉 NLAM 中不存在的期望 id）。 */
export function usableProbes(existingIds: ReadonlySet<string>): DriftProbe[] {
  return DRIFT_PROBES.map((p) => ({
    ...p,
    expect: p.expect.filter((id) => existingIds.has(id)),
  })).filter((p) => p.expect.length > 0);
}
