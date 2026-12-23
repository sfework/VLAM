import type { FsService } from "../fs/service.js";
import { memoryDir, projectDir, projectRoot } from "../fs/service.js";
import { mergeContentText } from "../utils/content.js";
import { parseUri } from "../fs/uri.js";
import type { PromptRepo } from "../prompts/repo.js";

/**
 * 常驻上下文快照。
 *
 * 对应 OpenViking 网关的 `gateway-session-start` 初始上下文：
 * 新会话开头加载一次，包含 soul.md（全文）、profile.md、以及记忆/资源/技能目录清单。
 *
 * 为什么这些内容不参与检索而常驻：
 *  - `soul.md` 是静态 Agent 指令（"必须/禁止"类），漏掉一次就是违规；
 *  - `prompts` 是全局可切换的指令集（启用互斥，至多一条生效），同一理由；
 *  - `profile.md` 是用户/项目画像，几乎每轮都相关，检索命中率不上它常驻稳；
 *  - 目录清单（L0 摘要）让模型知道"去哪找"，比逐条检索更省 token。
 *
 * 字节稳定性要求：首轮生成一次并缓存到 `sessions.inject_snapshot`，
 * 之后每轮原样复用。任何内容变化（画像更新、新增资源）都不会改动已有会话的
 * 快照——这会让上游提示词缓存前缀失效，实测代价是整段提示词重新计费。
 *
 * 注入顺序：soul → prompts → profile。soul 是项目级恒定指令，优先级最高；
 * 提示词是全局可切换指令集，排在项目级之后、画像之前。
 */

export interface SnapshotInput {
  projectId: string;
  /** 项目磁盘路径（供 MCP 工具回传 project_path）。 */
  projectPath: string;
  /** 是否包含 soul/profile/prompts（recall_profile_inject）。 */
  includeProfile: boolean;
  /** 是否包含目录清单。 */
  includeCatalog: boolean;
  /** 目录清单条数上限。 */
  catalogLimit: number;
}

export class SnapshotBuilder {
  readonly fs: FsService;
  private readonly prompts: PromptRepo;

  constructor(fs: FsService, prompts: PromptRepo) {
    this.fs = fs;
    this.prompts = prompts;
  }

  /** 构建快照文本（各节独立，空节省略）。 */
  build(input: SnapshotInput): string {
    const sections: string[] = [];

    if (input.includeProfile) {
      const soul = this.readOrEmpty(`${memoryDir(input.projectId)}/soul.md`);
      if (soul.trim()) sections.push(`<soul>\n${soul.trim()}\n</soul>`);

      // 提示词是全局的（与项目无关），启用互斥保证至多一条
      const prompt = this.prompts.active();
      if (prompt && prompt.content.trim()) {
        sections.push(`<prompts>\n${prompt.content.trim()}\n</prompts>`);
      }

      const profile = this.readOrEmpty(`${memoryDir(input.projectId)}/profile.md`);
      if (profile.trim()) sections.push(`<profile>\n${profile.trim()}\n</profile>`);
    }

    if (input.includeCatalog) {
      const catalog = this.buildCatalog(input.projectId, input.catalogLimit);
      if (catalog.trim()) sections.push(`<context-map>\n${catalog.trim()}\n</context-map>`);
    }

    // 项目路径：MCP 工具需要它回传 project_path，必须每轮可见
    sections.push(`<project>\n${input.projectPath}\n</project>`);

    if (!sections.length) return "";
    return [
      "<context>",
      "以下是本项目的常驻上下文（静态指令、画像与目录导航）。需要具体内容时用 MCP 工具按 uri 读取；不要把这些当成当前问题的答案。",
      ...sections,
      "</context>",
    ].join("\n");
  }

  /** 目录清单：各类别的顶层条目 + L0 摘要。 */
  private buildCatalog(projectId: string, limit: number): string {
    const lines: string[] = [];
    const groups: { title: string; dir: string }[] = [
      { title: "记忆", dir: memoryDir(projectId) },
      { title: "资源", dir: projectDir(projectId, "resources") },
      { title: "技能", dir: projectDir(projectId, "skills") },
    ];

    for (const g of groups) {
      let entries;
      try {
        entries = this.fs.ls(g.dir, { limit });
      } catch {
        continue;
      }
      // profile/soul 已在常驻段里，清单里不重复
      const filtered = entries.filter((e) => !/\/(profile|soul)\.md$/.test(e.uri));
      if (!filtered.length) continue;
      lines.push(`${g.title}（${filtered.length} 项）：`);
      for (const e of filtered) {
        const label = e.abstract || (e.isDir ? `包含 ${e.count ?? 0} 项` : "");
        lines.push(`- ${e.isDir ? "📁" : "📄"} ${e.name} — ${label || "（无摘要）"}`);
        lines.push(`  uri: ${e.uri}`);
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  private readOrEmpty(uri: string): string {
    try {
      return this.fs.read(uri, 2).text;
    } catch {
      return "";
    }
  }
}

/** 把快照拼进 system 消息（首条 system，无则新建一条）。 */
export function injectSnapshot(
  messages: readonly { role: string; content?: unknown }[],
  snapshot: string,
): { role: string; content?: unknown }[] {
  if (!snapshot.trim()) return messages.slice();
  const out = messages.map((m) => ({ ...m }));
  for (const m of out) {
    if (m.role !== "system") continue;
    m.content = mergeContentText(m.content, snapshot, false);
    return out;
  }
  return [{ role: "system", content: snapshot }, ...out];
}

export { projectRoot, parseUri };

