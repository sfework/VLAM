import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { createLogger } from "./logger.js";

const log = createLogger("infra:log-retention");

/**
 * 日志过期清理（`log_retention_days`）。
 *
 * 小时分片的目录结构是 `{root}/yyyy/MM/dd/HH.txt`，分片按天成组落在 `dd` 目录里，
 * 所以清理粒度就是删掉整个 `dd` 目录——不能按文件 mtime 删，否则跨天分片
 * 会被删得只剩零散几小时。
 *
 * `{root}/service/` 下是 NSSM 重定向的 stdout/stderr（扁平文件），按 mtime 判。
 *
 * 只删结构完全匹配 `数字/数字/数字` 的目录：任何认不出的路径一律跳过，
 * 让本函数在最坏情况下"什么都不删"，而不是误删。
 */

/** 判定是否过期：本地日期早于 cutoff（当天 00:00）。 */
function expired(y: number, m: number, d: number, cutoff: number): boolean {
  const t = new Date(y, m - 1, d).getTime();
  return t < cutoff;
}

function numeric(name: string): number {
  return /^\d+$/.test(name) ? Number.parseInt(name, 10) : NaN;
}

/** 返回删除的文件/目录数（诊断用）。 */
export function purgeExpiredLogs(root: string, retentionDays: number, now = Date.now()): number {
  if (!(retentionDays > 0)) return 0;
  const cutoff = new Date(now);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();

  let removed = 0;

  // ── 小时分片：yyyy/MM/dd/ ──
  try {
    for (const yearName of readdirSync(root)) {
      const y = numeric(yearName);
      if (!Number.isFinite(y)) continue;
      const yearDir = path.join(root, yearName);
      for (const monthName of readdirSync(yearDir)) {
        const m = numeric(monthName);
        if (!Number.isFinite(m)) continue;
        const monthDir = path.join(yearDir, monthName);
        for (const dayName of readdirSync(monthDir)) {
          const d = numeric(dayName);
          if (!Number.isFinite(d)) continue;
          const dayDir = path.join(monthDir, dayName);
          if (!expired(y, m, d, cutoffMs)) continue;
          try {
            rmSync(dayDir, { recursive: true, force: true });
            removed++;
          } catch (err) {
            log.warn({ dir: dayDir, err: String(err) }, "删除过期日志分片失败");
          }
        }
        // 月度目录空了就一并清掉（避免留下空树）
        try {
          if (!readdirSync(monthDir).length) rmSync(monthDir, { recursive: true, force: true });
        } catch {
          /* 忽略：目录可能已被并发清理 */
        }
      }
      try {
        if (!readdirSync(yearDir).length) rmSync(yearDir, { recursive: true, force: true });
      } catch {
        /* 同上 */
      }
    }
  } catch (err) {
    // root 不存在（首次启动）或不可读：不视为错误
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log.warn({ root, err: String(err) }, "日志目录扫描失败");
    }
  }

  // ── 服务日志：service/*.log（扁平，按 mtime）──
  const serviceDir = path.join(root, "service");
  try {
    for (const f of readdirSync(serviceDir)) {
      if (!f.endsWith(".log")) continue;
      const full = path.join(serviceDir, f);
      try {
        if (statSync(full).mtimeMs < cutoffMs) {
          rmSync(full, { force: true });
          removed++;
        }
      } catch (err) {
        log.warn({ file: full, err: String(err) }, "删除过期服务日志失败");
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log.warn({ dir: serviceDir, err: String(err) }, "服务日志目录扫描失败");
    }
  }

  if (removed > 0) log.info({ removed, retentionDays }, "清理过期日志");
  return removed;
}
