import type { SettingsService } from "../settings/service.js";
import { MAX_ATTEMPTS, type QueueItem, type SemanticQueue } from "../db/semantic-queue.js";
import type { FsIndexer } from "../db/indexer.js";
import type { FsRepo } from "../fs/repo.js";
import type { FsNode } from "../fs/repo.js";
import { asDirUri } from "../fs/uri.js";
import { embedText, type EmbeddingConfig } from "../utils/embedding.js";
import { createLogger } from "../infra/logger.js";
import {
  ABSTRACT_SYSTEM_PROMPT,
  DIR_ABSTRACT_SYSTEM_PROMPT,
  OVERVIEW_SYSTEM_PROMPT,
  renderTemplate,
} from "./prompts.js";
import {
  buildSummaryPromptContent,
  cleanSummary,
  isDegenerateAbstract,
  programmaticSummary,
  truncate,
  type SummarizeFn,
  type SummaryInput,
} from "./summary.js";

const log = createLogger("extract:semantic");

/**
 * 会话归档 URI 判定（`.../sessions/{key}/...`）。
 *
 * 按 URI 片段匹配，不用项目根拼接：全局根（vlam://）下的节点 projectId 可能为 null。
 */
export function isSessionNode(uri: string): boolean {
  return /\/sessions\//.test(uri);
}

/**
 * 会话归档的 L0 是否属于该清掉的碎片。
 *
 * 归档里少数 L0 是有内容的长文本（凝练过的归档摘要），清掉会丢导航信息；
 * 只有碎片（时间戳、单字符、截断残片）才该抹掉。清理脚本与运行时共用本判定，
 * 避免两边口径漂移。
 */
export function isJunkSessionAbstract(abstract: string): boolean {
  const t = abstract.trim();
  if (!t) return false; // 本来就空，不动
  return t.length <= 40 || isDegenerateAbstract(t);
}

/**
 * 上游瞬时故障判定。
 *
 * 超时与网络中断（`fetch failed`）过一会儿就能成，403/401/404 这类权限与配置错误
 * 重试一百次也一样。区分开来的意义：瞬时错误必须**抛出**让队列按退避重试，
 * 而不是就地降级成程序化摘要——降级会被记为成功并出队，坏 L0 就永久粘住了。
 */
export function isTransientSummaryError(err: unknown): boolean {
  const s = `${(err as Error)?.name ?? ""} ${(err as Error)?.message ?? String(err)}`;
  if (/403|401|404|Access to model denied|unauthorized|not eligible/i.test(s)) return false;
  return /timeout|timed out|aborted due to timeout|TimeoutError|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|429|rate.?limit|overload|5\d\d/i.test(s);
}

export type EmbedFn = (cfg: EmbeddingConfig, text: string) => Promise<Float32Array>;

export interface SemanticWorkerDeps {
  repo: FsRepo;
  indexer: FsIndexer;
  queue: SemanticQueue;
  settings: SettingsService;
  /** LLM 摘要（未配置时传 null，自动走程序化降级）。 */
  summarize: SummarizeFn | null;
  embed?: EmbedFn;
}

/**
 * 语义 worker：消费队列，生成 L0/L1 并重建索引。
 *
 * 三个必须处理的边界：
 *  1) **节点在排队期间被删除** —— 跳过，不能把已删节点写回索引；
 *  2) **正文在排队期间又变了** —— 用最新正文重算（读时取当前值，不缓存快照），
 *     否则索引会落后于正文；
 *  3) **L0 被人工锁定**（`meta.abstractManual`） —— 保留人工摘要，只更新 L1，
 *     对应 OpenViking 的 `maintenance: manual` 保护。
 */
export class SemanticWorker {
  private readonly deps: Required<Pick<SemanticWorkerDeps, "repo" | "indexer" | "queue" | "settings">> & {
    summarize: SummarizeFn | null;
    embed: EmbedFn;
  };

  constructor(deps: SemanticWorkerDeps) {
    this.deps = {
      repo: deps.repo,
      indexer: deps.indexer,
      queue: deps.queue,
      settings: deps.settings,
      summarize: deps.summarize,
      embed: deps.embed ?? embedText,
    };
  }

  /** 处理一批（返回处理条数）。 */
  async runBatch(): Promise<number> {
    const batch = this.deps.settings.getInt("semantic_queue_batch");
    const items: QueueItem[] = this.deps.queue.claim(batch);
    if (!items.length) return 0;

    /**
     * 并发处理：批内并行，批间串行。
     *
     * 为什么不逐条串行：单条要 2 次 LLM 摘要 + 1 次 embedding，
     * 串行时 1700 条记忆需要 40 分钟以上（实测 40 条/分钟）。
     * 并发度由 `semantic_queue_batch` 控制，默认 8——
     * 对 qwen/deepseek 这类能承受并发的上游是安全的；
     * 对严格限流的免费层，把该设置调小即可（发:1 等于串行）。
     *
     * 每条独立 try/catch：单条失败不影响同批其他条目。
     */
    const results = await Promise.allSettled(
      items.map(async (item) => {
        try {
          await this.processOne(item.uri, item.attempts + 1 >= MAX_ATTEMPTS);
          this.deps.queue.complete(item.uri);
          return true;
        } catch (err) {
          log.warn({ uri: item.uri, err: String(err) }, "语义处理失败，稍后重试");
          this.deps.queue.fail(item.uri, String(err));
          return false;
        }
      }),
    );
    return results.filter((r) => r.status === "fulfilled" && r.value).length;
  }

  /** 处理单个节点：生成摘要 → 落库 → 重建 FTS 与向量。 */
  async processOne(uri: string, lastAttempt = false): Promise<void> {
    const node = this.deps.repo.get(uri);
    if (!node) return; // 排队期间被删除

    /**
     * 会话归档只清碎片 L0，有内容的长摘要保留。
     *
     * sessions/ 下是 messages.md / memory_diff.json / .done 这类提交快照，
     * 召回侧本就用 contentTargetUris 把它们排除在检索根之外（见 memory/recall.ts）。
     * 给它们算 L0 只有坏处：正文是时间戳或 JSON，切句得到 `T06:32:27.`、`{`
     * 这种碎片，还白占一次 LLM + 一次 embedding。新写入的归档直接跳过；
     * 历史遗留的碎片在这里清掉，凝练过的长摘要则留着当导航。
     */
    if (!node.isDir && isSessionNode(node.uri)) {
      if (!isJunkSessionAbstract(node.abstract)) return;
      this.deps.repo.setSummary(node.uri, "", node.overview);
      const cleared = this.deps.repo.get(node.uri);
      if (cleared) {
        this.deps.indexer.reindexFts(cleared);
        this.deps.indexer.reindexVector(cleared, null);
      }
      return;
    }

    const input: SummaryInput = {
      node,
      children: node.isDir ? this.deps.repo.listChildren(asDirUri(node.uri)) : undefined,
      abstractMaxChars: this.deps.settings.getInt("semantic_abstract_max_chars"),
      overviewMaxChars: this.deps.settings.getInt("semantic_overview_max_chars"),
      sampleLimit: this.deps.settings.getInt("semantic_overview_sample_limit"),
    };

    const abstractManual = node.meta["abstractManual"] === true;
    const useLlm = this.deps.settings.getBool("semantic_auto_summary") && !!this.deps.summarize;
    const generated = useLlm
      ? await this.generateWithLlm(input, lastAttempt)
      : programmaticSummary(input);

    const abstract = abstractManual ? node.abstract : generated.abstract;
    const overview = generated.overview;

    this.deps.repo.setSummary(node.uri, abstract, overview);
    const updated = this.deps.repo.get(node.uri);
    if (!updated) return;

    this.deps.indexer.reindexFts(updated);

    // 向量只打在 L0 上（这是分层设计的核心：摘要与提问同尺度）
    if (abstract.trim()) {
      const cfg = this.embeddingConfig();
      if (cfg) {
        try {
          const vec = await this.deps.embed(cfg, abstract);
          this.deps.indexer.reindexVector(updated, vec);
        } catch (err) {
          log.warn({ uri, err: String(err) }, "摘要向量化失败，保留既有向量");
        }
      }
    } else {
      this.deps.indexer.reindexVector(updated, null);
    }
  }

  /** 只重建向量（补嵌入用），不改摘要。 */
  async reindexVectorOnly(node: FsNode): Promise<boolean> {
    const text = node.abstract || node.body.slice(0, 300);
    if (!text.trim()) return false;
    const cfg = this.embeddingConfig();
    if (!cfg) return false;
    try {
      const vec = await this.deps.embed(cfg, text);
      this.deps.indexer.reindexVector(node, vec);
      return true;
    } catch (err) {
      log.warn({ uri: node.uri, err: String(err) }, "补嵌入失败");
      return false;
    }
  }

  private async generateWithLlm(
    input: SummaryInput,
    lastAttempt = false,
  ): Promise<{ abstract: string; overview: string }> {
    const summarize = this.deps.summarize;
    if (!summarize) return programmaticSummary(input);
    const { isDir, content } = buildSummaryPromptContent(input);

    try {
      const abstractSystem = renderTemplate(
        isDir ? DIR_ABSTRACT_SYSTEM_PROMPT : ABSTRACT_SYSTEM_PROMPT,
        { max_chars: input.abstractMaxChars },
      );
      const abstractRaw = await summarize(abstractSystem, content, 256);
      const abstract = truncate(cleanSummary(abstractRaw), input.abstractMaxChars);

      const overviewSystem = renderTemplate(OVERVIEW_SYSTEM_PROMPT, { max_chars: input.overviewMaxChars });
      const overviewRaw = await summarize(overviewSystem, content, 1200);
      const overview = truncate(cleanSummary(overviewRaw), input.overviewMaxChars);

      /**
       * 模型输出也要过质量闸门。
       *
       * 小模型偶发只回一个标识符或标点（实测 `WPF.` 有两种来源：程序化切句与模型偷懒），
       * 这种 L0 进向量索引等于让这条记忆永久检索失效，必须换成程序化结果。
       */
      const usable = abstract && !isDegenerateAbstract(abstract) ? abstract : "";
      if (!usable) {
        const fb = programmaticSummary(input);
        return { abstract: fb.abstract, overview: overview || fb.overview };
      }
      return { abstract: usable, overview: overview || usable };
    } catch (err) {
      // 瞬时故障（超时、网络中断、限流）交给队列退避重试，不在这里降级：
      // 降级会被 runBatch 记为成功并出队，坏 L0 就再也无人重算。
      // 但最后一次尝试必须落地一个可用摘要，否则节点会停在空/坏 L0 上永远不再处理。
      if (isTransientSummaryError(err) && !lastAttempt) {
        log.warn({ uri: input.node.uri, err: String(err) }, "LLM 摘要瞬时失败，退回队列重试");
        throw err;
      }
      log.warn({ uri: input.node.uri, err: String(err) }, "LLM 摘要失败（永久错误），降级程序化");
      return programmaticSummary(input);
    }
  }

  private embeddingConfig(): EmbeddingConfig | null {
    if (!this.deps.indexer.vectorEnabled) return null;
    return this.deps.settings.getResolvedLlmConfig("embedding_model");
  }
}
