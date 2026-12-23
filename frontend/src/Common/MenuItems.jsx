import Projects from '../Views/Projects';
import Models from '../Views/Models';
import Settings from '../Views/Settings';
import DenoiseRules from '../Views/DenoiseRules';
import Logs from '../Views/Logs';
import Memories from '../Views/Memories';
import Sessions from '../Views/Sessions';
import FileSystem from '../Views/FileSystem';
import Diagnostics from '../Views/Diagnostics';
import Tools from '../Views/Tools';
import Prompts from '../Views/Prompts';

/**
 * 菜单 = 路由 = 面包屑的单一数据源。
 * itemKey 稳定唯一；url 对应 react-router 路径；element 为页面组件。
 * 本项目无鉴权，故不做 permissions 过滤。
 *
 * 顺序即数组顺序（itemKey 只作身份标识，与顺序无关）：
 * 项目 → 提示词 → 会话 → 记忆 → 文件系统 → 召回诊断 → 模型 → 设置 → 降噪规则 → 工具库 → 日志。
 *
 * 首页是「项目」：项目是 VLAM 的一级隔离维度，先选项目再看记忆/会话/文件系统，
 * 与 OpenViking Studio 的入口一致。总览页已取消（其健康度信息并入文件系统的
 * 索引状态与召回诊断页）。
 */
const MenuItems = [
    { itemKey: '100001', text: '项目', url: '/', element: <Projects /> },
    { itemKey: '100011', text: '提示词', url: '/Prompts', element: <Prompts /> },
    { itemKey: '100004', text: '会话', url: '/Sessions', element: <Sessions /> },
    { itemKey: '100002', text: '记忆', url: '/Memories', element: <Memories /> },
    { itemKey: '100003', text: '文件系统', url: '/FileSystem', element: <FileSystem /> },
    { itemKey: '100005', text: '召回诊断', url: '/Diagnostics', element: <Diagnostics /> },
    { itemKey: '100006', text: '模型', url: '/Models', element: <Models /> },
    { itemKey: '100007', text: '设置', url: '/Settings', element: <Settings /> },
    { itemKey: '100008', text: '降噪规则', url: '/DenoiseRules', element: <DenoiseRules /> },
    { itemKey: '100010', text: '工具库', url: '/Tools', element: <Tools /> },
    { itemKey: '100009', text: '日志', url: '/Logs', element: <Logs /> },
];

export { MenuItems };
