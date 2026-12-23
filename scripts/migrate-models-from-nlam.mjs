/**
 * 从 NLAM 迁移模型配置到 VLAM。
 *
 * 迁移内容（仅模型，不含记忆/对话/项目）：
 *   - models 表全部行（保留原 id，使绑定值可原样照搬）
 *   - 设置中的模型绑定项 gateway_llm / memory_llm / embedding_model
 *
 * 不迁移 query_planner：NLAM 没有这个概念，留空时 VLAM 会自动回退 memory_llm
 * （见 src/llm/adapters.ts 的 resolvePlannerConfig）。若希望规划用独立模型，
 * 迁移后到「设置 → 模型绑定 → query_planner」单独选。
 *
 * 幂等：默认 INSERT OR IGNORE，已存在的模型 id 不覆盖；--force 时覆盖。
 *
 * 用法：
 *   node scripts/migrate-models-from-nlam.mjs
 *   node scripts/migrate-models-from-nlam.mjs --force
 *   NLAM_DB=path VLAM_DB=path node scripts/migrate-models-from-nlam.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const nlamDbPath = process.env.NLAM_DB || path.resolve(root, "..", "NLAM", "data", "nlam.db");
const vlamDbPath = process.env.VLAM_DB || path.join(root, "data", "vlam.db");
const force = process.argv.includes("--force");

/** 需要迁移的模型绑定项（NLAM 中也存在的同名字段）。 */
const BINDING_KEYS = ["gateway_llm", "memory_llm", "embedding_model"];

function die(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

if (!existsSync(nlamDbPath)) die(`找不到 NLAM 数据库：${nlamDbPath}`);
if (!existsSync(vlamDbPath)) {
  die(
    `找不到 VLAM 数据库：${vlamDbPath}\n` +
      `  VLAM 需先启动过一次（建立 data/vlam.db 与表结构）后再迁移。`,
  );
}

const src = new DatabaseSync(nlamDbPath, { readOnly: true });
const dst = new DatabaseSync(vlamDbPath);
dst.exec("PRAGMA busy_timeout = 10000;");
dst.exec("PRAGMA foreign_keys = ON;");

// 结构校验：两边的 models 列必须一致，否则不做静默猜测
const cols = (db) => db.prepare("PRAGMA table_info(models)").all().map((r) => r.name);
const srcCols = cols(src);
const dstCols = cols(dst);
const missing = srcCols.filter((c) => !dstCols.includes(c));
if (missing.length) die(`VLAM models 表缺少列：${missing.join(", ")}`);

const models = src
  .prepare(
    "SELECT id, category, name, url, key, model, models_json, model_mode, created_at, updated_at FROM models ORDER BY category, name",
  )
  .all();
if (!models.length) die("NLAM models 表为空，无可迁移内容");

console.log(`源：${nlamDbPath}`);
console.log(`目标：${vlamDbPath}`);
console.log(`模式：${force ? "覆盖已存在的模型 id (--force)" : "跳过已存在的模型 id"}`);
console.log(`待迁移模型：${models.length} 条\n`);

const insertSql = force
  ? `INSERT INTO models (id, category, name, url, key, model, models_json, model_mode, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       category=excluded.category, name=excluded.name, url=excluded.url, key=excluded.key,
       model=excluded.model, models_json=excluded.models_json, model_mode=excluded.model_mode,
       updated_at=excluded.updated_at`
  : `INSERT INTO models (id, category, name, url, key, model, models_json, model_mode, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO NOTHING`;

const insertModel = dst.prepare(insertSql);
const existingBindings = new Map(
  dst
    .prepare(`SELECT key, value FROM settings WHERE key IN (${BINDING_KEYS.map(() => "?").join(",")})`)
    .all(...BINDING_KEYS)
    .map((r) => [r.key, r.value]),
);
const upsertSetting = dst.prepare(
  `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
);

const now = Date.now();
let inserted = 0;
let updated = 0;
let skipped = 0;

dst.exec("BEGIN");
try {
  for (const m of models) {
    const before = dst.prepare("SELECT 1 AS x FROM models WHERE id = ?").get(m.id);
    insertModel.run(
      m.id,
      m.category,
      m.name,
      m.url,
      m.key ?? "",
      m.model ?? "",
      m.models_json ?? "[]",
      m.model_mode ?? "auto",
      m.created_at ?? now,
      m.updated_at ?? now,
    );
    if (!before) {
      inserted++;
      console.log(`  + [${m.category}] ${m.name} → ${m.model || "（未指定模型）"}`);
    } else if (force) {
      updated++;
      console.log(`  ~ [${m.category}] ${m.name} → ${m.model || "（未指定模型）"}`);
    } else {
      skipped++;
      console.log(`  = [${m.category}] ${m.name}（已存在，跳过）`);
    }
  }

  console.log("\n模型绑定：");
  let bound = 0;
  for (const key of BINDING_KEYS) {
    const row = src.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    const value = (row?.value ?? "").trim();
    if (!value) {
      console.log(`  - ${key}：NLAM 未配置，跳过`);
      continue;
    }

    // 绑定值形如 `mdl_xxx` 或 `mdl_xxx:model-name`；id 部分必须真实存在
    const modelId = value.split(":")[0];
    const target = dst.prepare("SELECT category, name FROM models WHERE id = ?").get(modelId);
    if (!target) {
      console.log(`  ! ${key} = ${value}：目标库无此模型（${modelId}），跳过`);
      continue;
    }

    // 分类校验：VLAM 的 modelRef 有分类约束，写错会导致设置读取返回 null
    const expected = key === "embedding_model" ? "embedding" : "llm";
    if (target.category !== expected) {
      console.log(
        `  ! ${key} = ${value}：模型分类为 ${target.category}，与期望 ${expected} 不符，跳过`,
      );
      continue;
    }

    const prev = existingBindings.get(key) ?? "";
    if (prev && prev !== value && !force) {
      console.log(`  = ${key}：目标库已有绑定 ${prev}，跳过（--force 可覆盖）`);
      continue;
    }
    upsertSetting.run(key, value, now);
    bound++;
    console.log(`  + ${key} = ${value}（${target.name}）`);
  }

  // query_planner 显式说明为留空（回退 memory_llm），避免用户以为漏迁
  const planner = dst.prepare("SELECT value FROM settings WHERE key = 'query_planner'").get();
  if (!planner?.value) {
    console.log("  · query_planner：留空 → 自动回退 memory_llm（如需独立模型请到设置中指定）");
  }

  dst.exec("COMMIT");
  console.log(
    `\n✓ 完成：新增 ${inserted} 条模型，覆盖 ${updated} 条，跳过 ${skipped} 条，写入 ${bound} 项绑定。`,
  );
  console.log("  重启 VLAM 后生效（设置项在启动时载入内存缓存）。");
} catch (err) {
  dst.exec("ROLLBACK");
  die(`迁移失败已回滚：${String(err)}`);
} finally {
  src.close();
  dst.close();
}
