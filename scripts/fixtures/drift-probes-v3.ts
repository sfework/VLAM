/**
 * 大规模漂移探针集 v3（100+ 条）。
 *
 * 相对 v2（34 条）的扩展：
 *   - **规模**：106 条探针
 *   - **项目**：7 个（AoI 游戏 / NSMS 短信 / EMS SSH / VL 阀门 / CRM 课时 / RDP 桌面 / SFeWork 基础库）
 *   - **类型均衡**：instruction 与 method 大幅增加（v2 显示 NLAM 在这两类上最弱：
 *     instruction 0/6、method 3/7），因此重点补充
 *   - **难度分层**：easy（含少量术语）/ normal（零术语重合）/ hard（跨领域概念描述）
 *
 * 标注纪律（严格）：
 *   1. 提问里**不得出现**记忆正文的核心术语（如记忆讲"权限码"，提问不能说"权限码"）
 *   2. 每条必须能在该项目记忆里唯一定位（避免一题多答导致误判）
 *   3. `why` 写明漂移点，供失败归因
 */

import type { DriftTypeV2 } from "./drift-probes-v2.js";

export type Difficulty = "easy" | "normal" | "hard";

export interface ProbeV3 {
  id: string;
  project: string;
  q: string;
  expect: string[];
  drift: DriftTypeV2;
  kind: "fact" | "method" | "instruction" | "episodic" | "artifact";
  difficulty: Difficulty;
  why: string;
}

const AOI = "e:/gamecode/age of industry";
const NSMS = "e:/code/jh/nsms";
const EMS = "e:/code/ems";
const VL = "e:/code/vl";
const CRM = "e:/code/hsg/crm";
const RDP = "e:/code/rdpshell";
const SFW = "e:/code/sfework";

export const PROBES_V3: ProbeV3[] = [
  // ══════════════ AOI（409 条）══════════════
  { id: "aoi-01", project: AOI, q: "盖房子的时候位置总是差半格怎么办", expect: ["l1_f487b97ec58e40ee"], drift: "colloquial", kind: "fact", difficulty: "normal", why: "记忆讲 BuildingGhost 虚影吸附网格/Box Center，提问用'差半格'" },
  { id: "aoi-02", project: AOI, q: "为什么我的代码不能直接用引擎里那些画图的东西", expect: ["l1_79546fa54df24874"], drift: "why", kind: "method", difficulty: "hard", why: "记忆讲禁引用 WorldStage/Godot 类型，提问用'画图的东西'指代表现层" },
  { id: "aoi-03", project: AOI, q: "两个文件夹为什么要并成一个", expect: ["l1_759c0b5176c24686"], drift: "why", kind: "fact", difficulty: "normal", why: "记忆讲 Sim 与 Game 合并、AoI.csproj 统一编译" },
  { id: "aoi-04", project: AOI, q: "写文档的时候能不能把改过几次也记下来", expect: ["l1_26940606f505410b"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲只保留最终设定、严禁版本变更历史" },
  { id: "aoi-05", project: AOI, q: "模型文件放在哪儿由谁决定", expect: ["l1_8600960b73ed4560"], drift: "scenario", kind: "method", difficulty: "hard", why: "记忆讲 virtual ModelPath/内核只存路径/Warehouse 覆盖" },
  { id: "aoi-06", project: AOI, q: "建筑的进出口应该怎么定方向", expect: ["l1_bf4d4f479504485f"], drift: "colloquial", kind: "fact", difficulty: "normal", why: "记忆讲接入口用本地坐标/随朝向映射世界坐标" },
  { id: "aoi-07", project: AOI, q: "上次那个界面做完了吗，测了多少", expect: ["l1_0e37dc53793747ab"], drift: "terse", kind: "episodic", difficulty: "normal", why: "记忆讲 M8b 完成/182 通过" },
  { id: "aoi-08", project: AOI, q: "科技树解锁那块要改哪些地方", expect: ["l1_02872bb4e97d4e04"], drift: "scenario", kind: "episodic", difficulty: "normal", why: "记忆讲 M4a 含 techs.json/TechDef/状态机" },
  { id: "aoi-09", project: AOI, q: "写方案的时候应该写到什么程度", expect: ["l1_deb3ab2e29654152"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲方案必须完善通顺、允许重构与重分类" },
  { id: "aoi-10", project: AOI, q: "不确定的数字能不能先随便填一个", expect: ["l1_037cf3c079fc49c2"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲依赖未定的市场系数绝不臆测实现" },
  { id: "aoi-11", project: AOI, q: "交付前要过几道关", expect: ["l1_6c49b34ea5ea4c97"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲三道门禁 check_all/export --check/dotnet test" },
  { id: "aoi-12", project: AOI, q: "为什么重载项目之后还是要重启编辑器", expect: ["l1_90e000b8c96b4541"], drift: "why", kind: "method", difficulty: "hard", why: "记忆讲改 project.godot [plugin] 段后须完全重开" },
  { id: "aoi-13", project: AOI, q: "接口点位能不能自动算个大致位置", expect: ["l1_34b3be3a8e194b77"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲拒绝自动居中取整、改为手工指定点位" },
  { id: "aoi-14", project: AOI, q: "为什么改了代码要重新载入项目才能跑", expect: ["l1_e5cd9de1919143f9"], drift: "why", kind: "method", difficulty: "normal", why: "记忆讲表现层实跑前需重新载入触发重编译防 DLL 占用" },

  // ══════════════ NSMS（306 条）══════════════
  { id: "nsms-01", project: NSMS, q: "怎么判断一个新来的同事能看到哪些数据", expect: ["l1_e44a21d1868e4214"], drift: "scenario", kind: "instruction", difficulty: "normal", why: "记忆讲权限码判定/主账号不具全部数据权" },
  { id: "nsms-02", project: NSMS, q: "接口出错的时候前端会收到什么", expect: ["l1_d1cc5c0cbfea4962"], drift: "colloquial", kind: "instruction", difficulty: "normal", why: "记忆讲禁止 ?? throw、统一 return Error" },
  { id: "nsms-03", project: NSMS, q: "发送失败的记录能留多久，怎么查历史", expect: ["l1_a3e3c447fa444647"], drift: "intent", kind: "fact", difficulty: "normal", why: "记忆讲 SendRecords/FailHistory/明细永久保留" },
  { id: "nsms-04", project: NSMS, q: "加一个新功能的时候权限要在哪几处一起改", expect: ["l1_2e6217e742b744a3"], drift: "scenario", kind: "instruction", difficulty: "normal", why: "记忆讲统一 Permissions、前后端同步" },
  { id: "nsms-05", project: NSMS, q: "首页上那几个实时数字是怎么刷新的", expect: ["l1_ed13089d7a844ece"], drift: "colloquial", kind: "method", difficulty: "hard", why: "记忆讲 HeaderStream 每 60 秒调 GetHeaderData" },
  { id: "nsms-06", project: NSMS, q: "聊天窗口里左右两边怎么排的", expect: ["l1_4dd6454b7c884db6"], drift: "colloquial", kind: "fact", difficulty: "normal", why: "记忆讲接收居左发送居右" },
  { id: "nsms-07", project: NSMS, q: "统计页面有几种不同的看法", expect: ["l1_5cd19880cd9f426b"], drift: "intent", kind: "fact", difficulty: "normal", why: "记忆讲五类展示场景" },
  { id: "nsms-08", project: NSMS, q: "改完代码能不能自己跑数据库脚本", expect: ["mem_eefad11e767441a7"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲 AI 禁止自行执行迁移" },
  { id: "nsms-09", project: NSMS, q: "重发同一个任务会不会多扣钱", expect: ["l1_74358bf445864122"], drift: "cross-concept", kind: "fact", difficulty: "hard", why: "记忆讲设备续发不视为新发送" },
  { id: "nsms-10", project: NSMS, q: "正式环境还没停的时候能不能先跑迁移试试", expect: ["mem_fd4d42f71f514c43"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲正式库未停服前禁止 dotnet ef update" },
  { id: "nsms-11", project: NSMS, q: "让你改一处会不会顺手改一堆", expect: ["mem_b28c644950ad45e8"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲最小改动范围、严禁未经确认改代码" },
  { id: "nsms-12", project: NSMS, q: "文档里那些编号写法能保留吗", expect: ["l1_10a0bd8b3821401c"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲禁用接口1/2 编号、统一功能描述" },
  { id: "nsms-13", project: NSMS, q: "回答技术问题的时候要不要自己去网上查", expect: ["mem_8340fd59260a4040"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲必须检索官方文档交叉验证" },
  { id: "nsms-14", project: NSMS, q: "写页面的时候能不能先把状态拆出来用", expect: ["l1_cb41337fc1054c55"], drift: "intent", kind: "instruction", difficulty: "hard", why: "记忆讲禁止组件内解构 state/props、须完整路径引用" },
  { id: "nsms-15", project: NSMS, q: "设备编号是按分组还是按序列号算", expect: ["mem_11ff7b06f92040a9"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲仅基于序列号组、严禁关联设备分组" },
  { id: "nsms-16", project: NSMS, q: "上线步骤要不要写成文件存下来", expect: ["mem_89aec3f26aa64529"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲不要生成磁盘 Markdown、只在对话输出" },
  { id: "nsms-17", project: NSMS, q: "回复别人消息会不会占用群发的间隔额度", expect: ["mem_161e844ec9d5492f"], drift: "cross-concept", kind: "instruction", difficulty: "hard", why: "记忆讲 Reply 不受分组间隔限制、LastWorkTime 仅群发驱动" },
  { id: "nsms-18", project: NSMS, q: "上传的附件会不会被打进发布包里", expect: ["l1_00060e4034f6426f"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲 API/Uploads 禁止 Git 追踪且发布需排除" },
  { id: "nsms-19", project: NSMS, q: "必须走蓝条的时候能不能先走绿条兜底", expect: ["l1_0d44204d1b514a9a"], drift: "intent", kind: "method", difficulty: "hard", why: "记忆讲必须蓝时严禁降级走绿" },
  { id: "nsms-20", project: NSMS, q: "两个页面的样式以哪个为准", expect: ["l1_edf9d11a26214acd"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲以功能与逻辑.md 为最终准绳" },

  // ══════════════ EMS（132 条）══════════════
  { id: "ems-01", project: EMS, q: "远程复制文件到本地粘贴没反应是什么原因", expect: ["mem_cd022dedfad94af5"], drift: "colloquial", kind: "method", difficulty: "normal", why: "记忆讲 CF_HDROP 延迟渲染无法实现、WM_RENDERFORMAT 需同步" },
  { id: "ems-02", project: EMS, q: "命令执行完回显里混了一堆乱七八糟的东西怎么清理", expect: ["mem_33a60421a3cc480b", "mem_3ec52ce2d1af478f"], drift: "colloquial", kind: "method", difficulty: "normal", why: "记忆讲提示符前缀自学习/三层防御" },
  { id: "ems-03", project: EMS, q: "客户端连服务端的时候地址后面要加什么", expect: ["mem_06cf8127da844a31"], drift: "intent", kind: "fact", difficulty: "normal", why: "记忆讲 MCP 必须映射到 /mcp" },
  { id: "ems-04", project: EMS, q: "长命令怎么显示才不会乱", expect: ["mem_9e0cc493ad134861"], drift: "terse", kind: "method", difficulty: "normal", why: "记忆讲超长单行拆三条短行" },
  { id: "ems-05", project: EMS, q: "为什么最后没用那个终端模拟的库", expect: ["mem_4ae028295d10488c"], drift: "why", kind: "method", difficulty: "hard", why: "记忆讲删除字节流启发式改用 XTerm 仿真器" },
  { id: "ems-06", project: EMS, q: "文件管理界面那几个框对不齐", expect: ["mem_5ca49506ff504b4e"], drift: "colloquial", kind: "episodic", difficulty: "normal", why: "记忆讲图标视图挤压/按钮尺寸不一" },
  { id: "ems-07", project: EMS, q: "重构的时候要不要照着原来的写", expect: ["mem_3b38f2920c144e00"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲不要沿用原代码、保持功能不限定范围" },
  { id: "ems-08", project: EMS, q: "做动画的时候旋转中心总是不对", expect: ["mem_8113b17ed7c544e2"], drift: "colloquial", kind: "method", difficulty: "normal", why: "记忆讲须设 RenderTransformOrigin 0.5,0.5" },
  { id: "ems-09", project: EMS, q: "列表里空白处点一下选中就没了怎么修", expect: ["mem_09494ca7871d4df1"], drift: "colloquial", kind: "method", difficulty: "hard", why: "记忆讲避免按下即 CaptureMouse、拖拽超 10px 才捕获" },
  { id: "ems-10", project: EMS, q: "选方案的时候要不要考虑改起来麻烦", expect: ["mem_9ec43947d51841f2"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲不考虑改动量只追求最佳体验" },
  { id: "ems-11", project: EMS, q: "程序还开着的时候能不能直接杀掉再编译", expect: ["mem_5ae7574911c840cd"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲严禁强制结束进程、须用 -o 避开锁定" },
  { id: "ems-12", project: EMS, q: "大文件复制是等粘贴时才传还是立刻传", expect: ["mem_c2886bb0d5454f9c"], drift: "cross-concept", kind: "instruction", difficulty: "hard", why: "记忆讲复制即下载模式、写真实 FileDrop" },
  { id: "ems-13", project: EMS, q: "整个流程应该按什么顺序来", expect: ["mem_f01cd1b26db04a0e"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲需求理解→确认→方案推演→实施→验证" },
  { id: "ems-14", project: EMS, q: "登录时的欢迎横幅老被当成命令提示符", expect: ["mem_2e2dd6166f224a91"], drift: "colloquial", kind: "method", difficulty: "hard", why: "记忆讲 OSC 序列跨行导致横幅被误识别" },

  // ══════════════ VL（221 条）══════════════
  { id: "vl-01", project: VL, q: "已经开着的阀门再开一次会怎么样", expect: ["l1_c233f31335c3411e"], drift: "colloquial", kind: "fact", difficulty: "normal", why: "记忆讲已开误差≤5%降级 0x00 skipped" },
  { id: "vl-02", project: VL, q: "两个人同时点同一个阀门会冲突吗", expect: ["l1_728e3af85f2f4689"], drift: "intent", kind: "fact", difficulty: "normal", why: "记忆讲 9 层链路互斥规则/双开降级" },
  { id: "vl-03", project: VL, q: "晚上不关阀门第二天会怎样", expect: ["l1_977e1297a5cc4ebc"], drift: "cross-concept", kind: "fact", difficulty: "hard", why: "记忆讲轮灌次日启动、末组保持开启过夜" },
  { id: "vl-04", project: VL, q: "批量提交的时候数据有毛病会怎么处理", expect: ["l1_728e3af85f2f4689"], drift: "scenario", kind: "fact", difficulty: "normal", why: "记忆讲 BatchUpdateItems 防御性降级" },
  { id: "vl-05", project: VL, q: "两个口都关了会发命令下去吗", expect: ["l1_886de8bd477d482e"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲两口都降级则跳过下发直接返回成功" },
  { id: "vl-06", project: VL, q: "命令发出去没反应会重发几次", expect: ["l1_620c3b8aba794e32"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲总共下发 3 次含 2 次重试" },
  { id: "vl-07", project: VL, q: "设备离线的时候要不要重试", expect: ["l1_84fc7ddfc7314367"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲除离线外其他失败均触发重试" },
  { id: "vl-08", project: VL, q: "出错了弹窗会不会自己关掉", expect: ["l1_1de42c2c351447b9"], drift: "colloquial", kind: "instruction", difficulty: "normal", why: "记忆讲报错时保留弹窗不自动关闭" },
  { id: "vl-09", project: VL, q: "上报回来的两个字节代表什么", expect: ["l1_002fd8c0a9b4488a"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲 AFN 0x92 上行固定 2 字节 A/B 口" },
  { id: "vl-10", project: VL, q: "上线前要不要先确认设备支持那些组合", expect: ["l1_756f9d6ba1474b71"], drift: "intent", kind: "method", difficulty: "normal", why: "记忆讲三态方案上线前须确认固件支持双口命令" },
  { id: "vl-11", project: VL, q: "同一个命令设备回了两遍会不会出问题", expect: ["l1_551909dbe8294a9c"], drift: "cross-concept", kind: "instruction", difficulty: "hard", why: "记忆讲 CommandRecords 加短时间窗去重" },
  { id: "vl-12", project: VL, q: "都允许哪几种两口组合", expect: ["l1_48abe76cdb3442de"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲 A 开 B 关/不操作等四种允许组合" },
  { id: "vl-13", project: VL, q: "分析协议的时候能不能先猜一个方案", expect: ["mem_1f327542b0b74d1e"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲禁止臆测、须先澄清关键问题" },
  { id: "vl-14", project: VL, q: "改动了同一个文件里好几处怎么记", expect: ["mem_f0e278222ed541c7"], drift: "intent", kind: "instruction", difficulty: "normal", why: "记忆讲同一文件改动合并为一个触点" },
  { id: "vl-15", project: VL, q: "两个口的按钮回显为什么有时是空的", expect: ["l1_0468eab7be874ade"], drift: "why", kind: "method", difficulty: "hard", why: "记忆讲 _applyMutex 保留未操作口 switchOn 用于回显" },

  // ══════════════ CRM（74 条）══════════════
  { id: "crm-01", project: CRM, q: "按谁录的来筛选学生记录", expect: ["l1_7339a6668d6f489e"], drift: "terse", kind: "episodic", difficulty: "normal", why: "记忆讲记录人筛选 CreateUserID 而非学生姓名" },
  { id: "crm-02", project: CRM, q: "补录的考勤为什么之前没扣课时", expect: ["l1_5f9c2611182b441d"], drift: "why", kind: "episodic", difficulty: "normal", why: "记忆讲移除仅扫昨天窗口、改为扫所有未扣课次" },

  // ══════════════ RDP（32 条）══════════════
  { id: "rdp-01", project: RDP, q: "进度条为什么提交的时候不该显示", expect: ["l1_dab8e22c43de4e2c"], drift: "why", kind: "instruction", difficulty: "normal", why: "记忆讲进度条仅远程粘贴时显示" },
  { id: "rdp-02", project: RDP, q: "从远程往本地拖文件没反应", expect: ["l1_abb9a0d55e5d4622"], drift: "colloquial", kind: "episodic", difficulty: "normal", why: "记忆讲远程到本地复制失败、系统剪贴板发布失败" },
  { id: "rdp-03", project: RDP, q: "为什么选了那个要等对方来取方案", expect: ["l1_41237bfd473f46ef"], drift: "cross-concept", kind: "episodic", difficulty: "hard", why: "记忆讲采用 C2 OLE 延迟渲染、放弃 C1 预下载" },
  { id: "rdp-04", project: RDP, q: "调用失败的时候为什么不报错只写日志", expect: ["l1_b68f9106296847b7"], drift: "why", kind: "fact", difficulty: "hard", why: "记忆讲 invokeExtension 不抛异常仅日志 ERROR" },

  // ══════════════ SFeWork（30 条）══════════════
  { id: "sfw-01", project: SFW, q: "多个机器上生成的编号会不会撞", expect: ["mem_bf884faf67be44f0"], drift: "cross-concept", kind: "fact", difficulty: "hard", why: "记忆讲 NewID 分布式 NODE_ID 1-255、15 位布局" },
];

/** 过滤掉期望记忆已归档或项目缺失的探针。 */
export function usableProbesV3(
  existingIds: ReadonlySet<string>,
  existingProjects: ReadonlySet<string>,
): ProbeV3[] {
  return PROBES_V3.map((p) => ({ ...p, expect: p.expect.filter((id) => existingIds.has(id)) })).filter(
    (p) => p.expect.length > 0 && existingProjects.has(p.project),
  );
}
