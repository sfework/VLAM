/**
 * 大规模语义漂移探针集（v2）。
 *
 * 相比 v1（16 条，基于 1 个 NSMS 项目）的扩展：
 *   - **跨项目**：覆盖 6 个项目（AoI 游戏 / NSMS 短信 / EMS SSH / CRM 课时 / RDP / SFeWork），
 *     每项目 8~12 条，测"项目隔离下的检索质量"
 *   - **跨类型**：fact / method / instruction / episodic / artifact 五类均衡
 *   - **跨长度**：短（<50 字）中（50-150）长（150-400）各占一定比例
 *   - **漂移类型细分**：colloquial / intent / why / scenario / terse 五类，另加
 *     `cross-concept`（用另一个领域的概念描述本领域的事，最难的漂移）
 *
 * 标注原则（严格）：**提问里不能出现记忆正文的关键术语**。
 * 例：记忆讲"权限码判定"，提问必须是"怎么判断谁能看哪些数据"，
 * 不能是"权限码怎么判定"——后者属探针型，不算漂移。
 *
 * 每条探针的 `why` 写明漂移点，供人工复核与失败归因。
 */

import type { DriftType as BaseDriftType } from "./drift-probes.js";

export type DriftTypeV2 = BaseDriftType | "cross-concept";

export interface DriftProbeV2 {
  /** 稳定 id（项目前缀 + 序号），便于报告引用。 */
  id: string;
  /** 所属 NLAM 项目路径（检索空间 = 该项目的全部记忆）。 */
  project: string;
  /** 提问（措辞与记忆正文刻意不重合）。 */
  q: string;
  /** 期望命中的记忆 id（NLAM 原 id）。 */
  expect: string[];
  /** 漂移类型。 */
  drift: DriftTypeV2;
  /** 记忆类型（用于分组统计）。 */
  kind: "fact" | "method" | "instruction" | "episodic" | "artifact";
  /** 漂移点说明（人工复核判据）。 */
  why: string;
}

/**
 * 探针集。
 *
 * 项目路径用 NLAM 的原始 path（脚本会据此定位 project_id 与检索空间）。
 */
export const DRIFT_PROBES_V2: DriftProbeV2[] = [
  // ══════════════════════════════════════════════════════════════
  // AOI（Age of Industry，Godot 游戏）— 409 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "aoi-01",
    project: "e:/gamecode/age of industry",
    q: "游戏里盖房子的时候位置总是差半格怎么办",
    expect: ["l1_f487b97ec58e40ee"],
    drift: "colloquial",
    kind: "fact",
    why: "记忆讲「BuildingGhost 虚影吸附网格、Box Center、偶数尺寸无法真中心吸附」，提问用'差半格'描述现象",
  },
  {
    id: "aoi-02",
    project: "e:/gamecode/age of industry",
    q: "为什么我的代码不能直接用引擎里那些画图的东西",
    expect: ["l1_79546fa54df24874"],
    drift: "why",
    kind: "method",
    why: "记忆讲「Sim/Core 层禁止引用 WorldStage 与 Godot 类型、只用 cell 单位」，提问用'画图的东西'指代表现层",
  },
  {
    id: "aoi-03",
    project: "e:/gamecode/age of industry",
    q: "两个文件夹为什么要并成一个",
    expect: ["l1_759c0b5176c24686"],
    drift: "why",
    kind: "fact",
    why: "记忆讲「Sim 与 Game 合并为单一 Godot 工程、AoI.csproj 统一编译」，提问只说'两个文件夹'",
  },
  {
    id: "aoi-04",
    project: "e:/gamecode/age of industry",
    q: "写文档的时候能不能把改过几次也记下来",
    expect: ["l1_26940606f505410b"],
    drift: "intent",
    kind: "instruction",
    why: "记忆讲「只保留最终设定结果，严禁保留版本变更历史/修改记录」，提问从'能不能'的许可角度问",
  },
  {
    id: "aoi-05",
    project: "e:/gamecode/age of industry",
    q: "模型文件放在哪儿由谁决定",
    expect: ["l1_8600960b73ed4560"],
    drift: "scenario",
    kind: "method",
    why: "记忆讲「Sim/Core/Building.cs 加 virtual ModelPath、内核只存路径、Warehouse 覆盖本地路径」，提问问职责归属",
  },
  {
    id: "aoi-06",
    project: "e:/gamecode/age of industry",
    q: "建筑的进出口应该怎么定方向",
    expect: ["l1_bf4d4f479504485f"],
    drift: "colloquial",
    kind: "fact",
    why: "记忆讲「接入口使用建筑本地坐标、随朝向映射到世界坐标、可在同侧定义多个」，提问用'进出口'口语表述",
  },
  {
    id: "aoi-07",
    project: "e:/gamecode/age of industry",
    q: "上次那个界面做完了吗，测了多少",
    expect: ["l1_0e37dc53793747ab"],
    drift: "terse",
    kind: "episodic",
    why: "记忆讲「M8b 表现层模块完成、182/182 通过、commit ec4c5d4」，提问是 12 字口语追问",
  },
  {
    id: "aoi-08",
    project: "e:/gamecode/age of industry",
    q: "科技树解锁那块要改哪些地方",
    expect: ["l1_02872bb4e97d4e04"],
    drift: "scenario",
    kind: "episodic",
    why: "记忆讲「M4a 含 techs.json 管线、TechDef/ResearchSystem、Locked→Available→Researching→Unlocked 状态机」，提问用'科技树解锁'概括",
  },

  // ══════════════════════════════════════════════════════════════
  // NSMS（短信平台，C#）— 306 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "nsms-01",
    project: "e:/code/jh/nsms",
    q: "怎么判断一个新来的同事能看到哪些数据",
    expect: ["l1_e44a21d1868e4214"],
    drift: "scenario",
    kind: "instruction",
    why: "记忆讲「权限码判定、主账号不具全部数据权、素材400101/任务400201/明细4003xx」，提问是新人场景",
  },
  {
    id: "nsms-02",
    project: "e:/code/jh/nsms",
    q: "接口出错的时候前端会收到什么",
    expect: ["l1_d1cc5c0cbfea4962"],
    drift: "colloquial",
    kind: "instruction",
    why: "记忆讲「禁止 ?? throw，统一 return Error，避免 500」，提问问'前端收到什么'",
  },
  {
    id: "nsms-03",
    project: "e:/code/jh/nsms",
    q: "发送失败的记录能留多久，怎么查历史",
    expect: ["l1_a3e3c447fa444647"],
    drift: "intent",
    kind: "fact",
    why: "记忆讲「SendRecords 含 RetryCount/FailHistory(jsonb)、无软删过滤器、明细永久保留」，提问问保留与查询",
  },
  {
    id: "nsms-04",
    project: "e:/code/jh/nsms",
    q: "加一个新功能的时候，权限要在哪几处一起改",
    expect: ["l1_2e6217e742b744a3"],
    drift: "scenario",
    kind: "instruction",
    why: "记忆讲「取消 RoleId 判定、统一 Permissions、前端清单与后端 Authorize 同步」，提问是'加功能'场景",
  },
  {
    id: "nsms-05",
    project: "e:/code/jh/nsms",
    q: "首页上那几个实时数字是怎么刷新的",
    expect: ["l1_ed13089d7a844ece"],
    drift: "colloquial",
    kind: "method",
    why: "记忆讲「HeaderStream 每 60 秒调 GetHeaderData、载荷 runningTaskCount/unreadMessageCount」，提问用'实时数字'",
  },
  {
    id: "nsms-06",
    project: "e:/code/jh/nsms",
    q: "聊天窗口里左右两边怎么排的",
    expect: ["l1_4dd6454b7c884db6"],
    drift: "colloquial",
    kind: "fact",
    why: "记忆讲「接收类居左、发送/回复居右、气泡内禁止显示类型文案」，提问用'左右两边'",
  },
  {
    id: "nsms-07",
    project: "e:/code/jh/nsms",
    q: "统计页面有几种不同的看法",
    expect: ["l1_5cd19880cd9f426b"],
    drift: "intent",
    kind: "fact",
    why: "记忆讲「五类展示场景：项目首页/本账号首页/子账号统计页/任务统计弹窗/未展示字段」，提问用'几种看法'",
  },
  {
    id: "nsms-08",
    project: "e:/code/jh/nsms",
    q: "改完代码能不能自己跑数据库脚本",
    expect: ["mem_eefad11e767441a7"],
    drift: "intent",
    kind: "instruction",
    why: "记忆讲「AI 禁止自行执行数据库迁移/批量修改、重启须用 launch 调试、列表查询先投影再分页」，提问问许可",
  },
  {
    id: "nsms-09",
    project: "e:/code/jh/nsms",
    q: "重发同一个任务会不会多扣钱",
    expect: ["l1_74358bf445864122"],
    drift: "cross-concept",
    kind: "fact",
    why: "记忆讲「设备续发不视为新发送、不扣额度不累加限流」，提问用'多扣钱'这种业务口径描述技术规则",
  },

  // ══════════════════════════════════════════════════════════════
  // EMS（SSH 远程管理，C#/WPF）— 132 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "ems-01",
    project: "e:/code/ems",
    q: "远程复制文件到本地粘贴没反应是什么原因",
    expect: ["mem_cd022dedfad94af5"],
    drift: "colloquial",
    kind: "method",
    why: "记忆讲「Win32 延迟渲染 CF_HDROP 无法实现、WM_RENDERFORMAT 需同步应答而下载是异步」，提问描述现象",
  },
  {
    id: "ems-02",
    project: "e:/code/ems",
    q: "命令执行完回显里混了一堆乱七八糟的东西怎么清理",
    expect: ["mem_33a60421a3cc480b", "mem_3ec52ce2d1af478f"],
    drift: "colloquial",
    kind: "method",
    why: "记忆讲「提示符前缀自学习、三层防御剔除唯一 ID 行/特征行/前缀行」，提问用'乱七八糟的东西'",
  },
  {
    id: "ems-03",
    project: "e:/code/ems",
    q: "客户端连服务端的时候地址后面要加什么",
    expect: ["mem_06cf8127da844a31"],
    drift: "intent",
    kind: "fact",
    why: "记忆讲「MCP 端点必须映射到 /mcp 而非根路径、app.MapMcp(\"/mcp\")」，提问用'地址后面加什么'",
  },
  {
    id: "ems-04",
    project: "e:/code/ems",
    q: "长命令怎么显示才不会乱",
    expect: ["mem_9e0cc493ad134861"],
    drift: "terse",
    kind: "method",
    why: "记忆讲「超长单行拆三条短行、起始哨兵/命令/结束哨兵、\\r 修正为终端覆盖语义」，提问 9 字",
  },
  {
    id: "ems-05",
    project: "e:/code/ems",
    q: "为什么最后没用那个终端模拟的库",
    expect: ["mem_4ae028295d10488c"],
    drift: "why",
    kind: "method",
    why: "记忆讲「删除字节流与正则启发式、改用 XTerm.NET 仿真器网络缓冲」，提问反着问'为什么没用'",
  },
  {
    id: "ems-06",
    project: "e:/code/ems",
    q: "文件管理界面那几个框对不齐",
    expect: ["mem_5ca49506ff504b4e"],
    drift: "colloquial",
    kind: "episodic",
    why: "记忆讲「文件名长度不同导致图标视图挤压、保存/取消按钮 22px 小于其他 30px」，提问用'对不齐'",
  },

  // ══════════════════════════════════════════════════════════════
  // CRM（学生课时，C#）— 74 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "crm-01",
    project: "e:/code/hsg/crm",
    q: "按谁录的来筛选学生记录",
    expect: ["l1_7339a6668d6f489e"],
    drift: "terse",
    kind: "episodic",
    why: "记忆讲「记录人筛选：目标字段 CreateUserID 而非学生姓名、StudentServices.Models.cs」，提问 11 字",
  },
  {
    id: "crm-02",
    project: "e:/code/hsg/crm",
    q: "补录的考勤为什么之前没扣课时",
    expect: ["l1_5f9c2611182b441d"],
    drift: "why",
    kind: "episodic",
    why: "记忆讲「移除'仅扫描昨天排课日期'窗口、改为扫描所有审核通过未扣课次」，提问问原因",
  },

  // ══════════════════════════════════════════════════════════════
  // VL（阀门控制，C#）— 221 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "vl-01",
    project: "e:/code/vl",
    q: "已经开着的阀门再开一次会怎么样",
    expect: ["l1_c233f31335c3411e"],
    drift: "colloquial",
    kind: "fact",
    why: "记忆讲「已开且角度误差≤5% 降级为 0x00 skipped、调整角度须>5%、最多重发3次」，提问描述场景",
  },
  {
    id: "vl-02",
    project: "e:/code/vl",
    q: "两个人同时点同一个阀门会冲突吗",
    expect: ["l1_728e3af85f2f4689"],
    drift: "intent",
    kind: "fact",
    why: "记忆讲「9 层全链路、互斥规则、双开脏数据降级为无效」，提问问并发冲突",
  },
  {
    id: "vl-03",
    project: "e:/code/vl",
    q: "晚上不关阀门第二天会怎样",
    expect: ["l1_977e1297a5cc4ebc"],
    drift: "cross-concept",
    kind: "fact",
    why: "记忆讲「轮灌次日启动、LastGroupKeepOpen=true 时末组阀门保持开启过夜」，提问描述跨夜场景",
  },
  {
    id: "vl-04",
    project: "e:/code/vl",
    q: "批量提交的时候数据有毛病会怎么处理",
    expect: ["l1_728e3af85f2f4689"],
    drift: "scenario",
    kind: "fact",
    why: "记忆讲「批量接口 BatchUpdateItems 非同时型号防御性降级、B 口降级为无效」，提问用'数据有毛病'",
  },

  // ══════════════════════════════════════════════════════════════
  // RDP（远程桌面 Shell）— 32 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "rdp-01",
    project: "e:/code/rdpshell",
    q: "进度条为什么提交的时候不该显示",
    expect: ["l1_dab8e22c43de4e2c"],
    drift: "why",
    kind: "instruction",
    why: "记忆讲「本地复制到远程方向的进度条仅在远程执行粘贴（收到取用请求）时显示」，提问用'提交的时候'指代清单提交时点",
  },
  {
    id: "rdp-02",
    project: "e:/code/rdpshell",
    q: "从远程往本地拖文件没反应",
    expect: ["l1_abb9a0d55e5d4622"],
    drift: "colloquial",
    kind: "episodic",
    why: "记忆讲「远程到本地复制失败、文件 Tab 能列出但资源管理器无粘贴选项、系统剪贴板发布失败」，提问用'没反应'",
  },
  {
    id: "rdp-03",
    project: "e:/code/rdpshell",
    q: "为什么选了那个要等对方来取方案",
    expect: ["l1_41237bfd473f46ef"],
    drift: "cross-concept",
    kind: "episodic",
    why: "记忆讲「采用 C2（OLE 延迟渲染）实现双向复制，放弃 C1（预下载落盘）」，提问用'等对方来取'描述延迟渲染语义",
  },
  {
    id: "rdp-04",
    project: "e:/code/rdpshell",
    q: "调用失败的时候为什么不报错只写日志",
    expect: ["l1_b68f9106296847b7"],
    drift: "why",
    kind: "fact",
    why: "记忆讲「initiate_file_copy 失败时 invokeExtension 不抛异常、仅日志 ERROR、try/catch 捕不到」，提问问原因",
  },

  // ══════════════════════════════════════════════════════════════
  // SFeWork（基础库）— 30 条记忆
  // ══════════════════════════════════════════════════════════════
  {
    id: "sfw-01",
    project: "e:/code/sfework",
    q: "多个机器上生成的编号会不会撞",
    expect: ["mem_bf884faf67be44f0"],
    drift: "cross-concept",
    kind: "fact",
    why: "记忆讲「NewID 分布式节点支持：NODE_ID 1-255、15 位布局」，提问用'会不会撞'描述唯一性",
  },
];

/** 按项目分组（脚本按项目建检索空间）。 */
export function groupByProject(probes: readonly DriftProbeV2[]): Map<string, DriftProbeV2[]> {
  const out = new Map<string, DriftProbeV2[]>();
  for (const p of probes) {
    const arr = out.get(p.project) ?? [];
    arr.push(p);
    out.set(p.project, arr);
  }
  return out;
}

/** 过滤掉期望记忆已归档的探针，并校验项目存在。 */
export function usableProbesV2(existingIds: ReadonlySet<string>, existingProjects: ReadonlySet<string>): DriftProbeV2[] {
  return DRIFT_PROBES_V2.map((p) => ({ ...p, expect: p.expect.filter((id) => existingIds.has(id)) })).filter(
    (p) => p.expect.length > 0 && existingProjects.has(p.project),
  );
}
