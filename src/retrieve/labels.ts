import type { ProjectRepo } from "../projects/repo.js";
import type { FsNode } from "../fs/repo.js";

/**
 * 展示用标签辅助。
 *
 * 记录在 `fs_nodes.meta.label` 上的可读标签（如"会话摘要""Windows 服务"），
 * 与 URI 一起用于日志与 MCP 输出——URI 对人不友好，但在检索里必须保留。
 */

/** 节点标签：优先 meta.label，其次名称，最后 URI 末段。 */
export function hitLabel(node: FsNode): string {
  const label = node.meta["label"];
  if (typeof label === "string" && label.trim()) return label.trim();
  if (node.name) return node.name;
  return node.uri;
}

/** 按 URI 前缀找最近的已登记项目（用于日志里把 URI 还原成人能看懂的路径）。 */
export function nearestProject(projects: ProjectRepo, uri: string): { id: string; path: string } | null {
  const hit = projects.list().find((p) => uri.includes(`/projects/${p.id}/`));
  return hit ? { id: hit.id, path: hit.path } : null;
}
