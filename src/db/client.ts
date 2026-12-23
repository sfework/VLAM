import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { dbFilePath } from "../infra/paths.js";
import { createLogger } from "../infra/logger.js";
import { runMigrations } from "./migrate.js";
import { ensureFtsTable } from "./fts.js";
import { ensureVecTable } from "./vec.js";

const log = createLogger("db");
const requireCjs = createRequire(import.meta.url);

export interface DbHandle {
  raw: DatabaseSync;
  fts5Available: boolean;
  vecAvailable: boolean;
  close(): void;
}

/** 打开内存库（测试用）：不跑迁移文件，由调用方手工建表。 */
export function openMemoryDb(): DbHandle {
  const raw = new DatabaseSync(":memory:", { allowExtension: true });
  raw.exec("PRAGMA foreign_keys = ON;");
  const fts5Available = detectFts5(raw);
  const vecAvailable = tryLoadVec(raw);
  return {
    raw,
    fts5Available,
    vecAvailable,
    close() {
      try {
        raw.close();
      } catch {
        /* 忽略 */
      }
    },
  };
}

function detectFts5(raw: DatabaseSync): boolean {
  try {
    raw.exec("CREATE VIRTUAL TABLE __fts_probe USING fts5(a, b)");
    raw.exec("DROP TABLE __fts_probe");
    return true;
  } catch (err) {
    log.warn({ err: String(err) }, "FTS5 不可用，关键词召回将降级");
    return false;
  }
}

function tryLoadVec(raw: DatabaseSync): boolean {
  try {
    const vec = requireCjs("sqlite-vec");
    const loadablePath: string | undefined =
      typeof vec?.getLoadablePath === "function" ? vec.getLoadablePath() : undefined;
    if (!loadablePath) {
      log.warn("sqlite-vec 未提供可加载路径，向量能力关闭");
      return false;
    }
    raw.loadExtension(loadablePath);
    return true;
  } catch (err) {
    log.warn({ err: String(err) }, "sqlite-vec 加载失败，向量能力关闭（降级纯关键词）");
    return false;
  }
}

/**
 * 打开数据库、配置 pragma、探测扩展、应用迁移。
 *
 * 迁移与虚表创建分离：迁移只建普通表（含索引），FTS/vec 虚表由这里按
 * 扩展可用性决定是否创建——扩展不可用时整个管线仍能跑（降级纯关键词）。
 */
export function openDb(): DbHandle {
  const file = dbFilePath();
  mkdirSync(path.dirname(file), { recursive: true });

  const raw = new DatabaseSync(file, { allowExtension: true });
  raw.exec("PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec("PRAGMA busy_timeout = 5000;");
  raw.exec("PRAGMA synchronous = NORMAL;");

  const fts5Available = detectFts5(raw);
  const vecAvailable = tryLoadVec(raw);

  runMigrations(raw);
  if (fts5Available) ensureFtsTable(raw);
  if (vecAvailable) ensureVecTable(raw);

  return {
    raw,
    fts5Available,
    vecAvailable,
    close() {
      try {
        raw.close();
      } catch (err) {
        log.warn({ err: String(err) }, "关闭数据库异常");
      }
    },
  };
}
