import type { SettingsService } from "../settings/service.js";
import type { ProjectRepo } from "../projects/repo.js";
import type { SemanticWorker } from "../extract/semantic-worker.js";
import type { CommitService } from "../memory/commit-service.js";
import { createLogger } from "../infra/logger.js";
import { logsDir } from "../infra/paths.js";
import { purgeExpiredLogs } from "../infra/log-retention.js";

const log = createLogger("scheduler");

/** 日志清理周期：6 小时一次（清理按天粒度，频率不必高）。 */
const LOG_CLEANUP_INTERVAL_MS = 6 * 3_600_000;

export interface SchedulerDeps {
  settings: SettingsService;
  projects: ProjectRepo;
  semantic: SemanticWorker;
  commits: CommitService;
}

/**
 * 后台调度器。
 *
 * 三条独立循环，间隔可分别配置：
 *  1) 语义队列（L0/L1 生成 + 向量化）：默认 5 秒轮询，处理完即停；
 *  2) 会话提交（归档 + 记忆提取）：默认 60 秒扫描一次触发条件；
 *  3) 日志清理（`log_retention_days`）：启动即跑一次，之后每 6 小时。
 *
 * 为什么不合并成一条：语义队列要快（新写入的内容应该几秒内就能被检索到），
 * 提交要慢（一次提交会跑多次模型调用，频繁扫描纯浪费），日志清理最慢
 * （按天粒度，跑得勤只会白扫目录）。合并只能取最严的间隔，等于全都变贵。
 *
 * 前两条循环都用"单飞"保护：上一轮没结束就跳过本轮，避免堆积。
 */
export class BackgroundScheduler {
  private readonly deps: SchedulerDeps;
  private semanticTimer: ReturnType<typeof setTimeout> | null = null;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private logTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = true;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    log.info("后台调度器启动");
    this.scheduleSemantic(0);
    this.scheduleCommit(this.deps.settings.getInt("commit_idle_minutes") * 10_000);
    this.startLogCleanup();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.semanticTimer) clearTimeout(this.semanticTimer);
    if (this.commitTimer) clearTimeout(this.commitTimer);
    if (this.logTimer) clearInterval(this.logTimer);
    this.semanticTimer = null;
    this.commitTimer = null;
    this.logTimer = null;
    // 等待进行中的一轮结束（最多 10 秒），避免关库时写一半
    const deadline = Date.now() + 10_000;
    while (this.running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    log.info("后台调度器已停止");
  }

  /**
   * 日志清理循环。
   *
   * 启动即跑一次：进程可能刚重启，上一次运行留下的过期分片要尽快清掉；
   * 若等到 6 小时后，长驻服务可能整周都不清理。
   */
  private startLogCleanup(): void {
    this.cleanupLogs();
    this.logTimer = setInterval(() => this.cleanupLogs(), LOG_CLEANUP_INTERVAL_MS);
    this.logTimer.unref?.();
  }

  private cleanupLogs(): void {
    try {
      purgeExpiredLogs(logsDir(), this.deps.settings.getInt("log_retention_days"));
    } catch (err) {
      log.warn({ err: String(err) }, "日志清理异常");
    }
  }

  private scheduleSemantic(delayMs: number): void {
    if (this.stopped) return;
    this.semanticTimer = setTimeout(() => {
      void this.tickSemantic();
    }, delayMs);
  }

  private scheduleCommit(delayMs: number): void {
    if (this.stopped) return;
    this.commitTimer = setTimeout(() => {
      void this.tickCommit();
    }, delayMs);
  }

  /** 语义队列一拍：有活就尽快再来一次，没活就按配置间隔等。 */
  private async tickSemantic(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.scheduleSemantic(1000);
      return;
    }
    this.running = true;
    let processed = 0;
    try {
      processed = await this.deps.semantic.runBatch();
      if (processed > 0) log.debug({ processed }, "语义队列处理完成");
    } catch (err) {
      log.warn({ err: String(err) }, "语义队列异常");
    } finally {
      this.running = false;
    }
    const interval = this.deps.settings.getInt("semantic_queue_interval_ms");
    // 还有积压时快速续跑（1 秒），否则按常规间隔（避免空转）
    const backlog = processed >= this.deps.settings.getInt("semantic_queue_batch");
    this.scheduleSemantic(backlog ? 800 : interval);
  }

  /** 提交扫描一拍：逐项目检查会话触发条件。 */
  private async tickCommit(): Promise<void> {
    if (this.stopped) return;
    try {
      // 先补完已接受但未完成的（含上一轮失败的）
      const repaired = await this.deps.commits.tick();
      if (repaired > 0) log.info({ repaired }, "补完待处理提交");

      // 再扫描触发条件
      const now = Date.now();
      for (const project of this.deps.projects.list()) {
        const results = await this.deps.commits.tickProject(project.id, now);
        for (const r of results) {
          if (r.status === "completed") {
            log.info(
              { projectId: project.id, archiveUri: r.archiveUri, messageCount: r.messageCount },
              "会话提交完成",
            );
          } else if (r.status === "failed") {
            log.warn({ projectId: project.id, err: r.error }, "会话提交失败，稍后重试");
          }
        }
      }
    } catch (err) {
      log.warn({ err: String(err) }, "提交扫描异常");
    }
    if (this.stopped) return;
    // 提交循环固定 60 秒（触发条件本身有时长判据，不必高频）
    this.scheduleCommit(60_000);
  }

  /** 立即跑一轮（测试与手工触发用）。 */
  async runOnce(): Promise<{ semantics: number; commits: number }> {
    const semantics = await this.deps.semantic.runBatch();
    const repaired = await this.deps.commits.tick();
    return { semantics, commits: repaired };
  }
}
