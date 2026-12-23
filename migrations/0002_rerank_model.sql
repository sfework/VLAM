-- 模型分类新增 rerank，并把原先散落在设置里的三项重排参数收敛为一条模型条目。
--
-- 背景：重排此前由三个独立设置项拼出（rerank_endpoint / rerank_api_key / rerank_model_name），
-- 且 key 留空时回退复用 embedding 条目的凭据。这带来两个问题：
--   1) 无法像 LLM / embedding 那样在「模型」页统一维护与切换；
--   2) 回退逻辑藏在代码里，界面上看不出实际用的是谁的凭据。
-- 本迁移把它改成与 LLM / embedding 同构的 models 条目 + rerank_model 绑定。
--
-- provider 列：仅 rerank 使用，决定请求协议（dashscope 走服务化路径，
-- openai 走 OpenAI/Cohere 风格的 /rerank）。LLM / embedding 恒为默认值，不参与判断。
--
-- SQLite 不支持修改 CHECK 约束，故重建表。

CREATE TABLE models_new (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('llm', 'embedding', 'rerank')),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  model_mode TEXT NOT NULL DEFAULT 'auto' CHECK (model_mode IN ('auto', 'manual')),
  provider TEXT NOT NULL DEFAULT 'dashscope' CHECK (provider IN ('dashscope', 'openai')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

INSERT INTO models_new (id, category, name, url, key, model, models_json, model_mode, provider, created_at, updated_at)
SELECT id, category, name, url, key, model, models_json, model_mode, 'dashscope', created_at, updated_at FROM models;
--> statement-breakpoint

DROP TABLE models;
--> statement-breakpoint

ALTER TABLE models_new RENAME TO models;
--> statement-breakpoint

-- 把旧的三项设置搬迁为一条 rerank 模型条目。
-- key 的取法与旧代码完全一致：先取 rerank_api_key，为空则回退 embedding 条目的 key
-- （实测同一账号的凭据即可调用重排服务），因此迁移后行为不变。
-- 无凭据时不插入（新装环境不该出现一条空 key 的占位条目），此时重排自动降级。
INSERT INTO models (id, category, name, url, key, model, models_json, model_mode, provider, created_at, updated_at)
SELECT
  'mdl_rerank_legacy',
  'rerank',
  'Qwen Rerank',
  COALESCE(NULLIF((SELECT value FROM settings WHERE key = 'rerank_endpoint'), ''), 'https://cn-beijing.maas.qianwenaiapi.com'),
  COALESCE(
    NULLIF((SELECT value FROM settings WHERE key = 'rerank_api_key'), ''),
    (SELECT m.key FROM models m WHERE m.id = (SELECT value FROM settings WHERE key = 'embedding_model')),
    ''
  ),
  COALESCE(NULLIF((SELECT value FROM settings WHERE key = 'rerank_model_name'), ''), 'qwen3.7-text-rerank'),
  '["' || COALESCE(NULLIF((SELECT value FROM settings WHERE key = 'rerank_model_name'), ''), 'qwen3.7-text-rerank') || '"]',
  'manual',
  'dashscope',
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM models WHERE category = 'rerank')
  AND COALESCE(
    NULLIF((SELECT value FROM settings WHERE key = 'rerank_api_key'), ''),
    (SELECT m.key FROM models m WHERE m.id = (SELECT value FROM settings WHERE key = 'embedding_model')),
    ''
  ) <> '';
--> statement-breakpoint

-- 绑定新的 rerank_model 设置项。仅在刚插入了条目时执行，避免覆盖用户已有配置。
INSERT INTO settings (key, value, updated_at)
SELECT 'rerank_model', 'mdl_rerank_legacy', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM models WHERE id = 'mdl_rerank_legacy')
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'rerank_model');
--> statement-breakpoint

-- 旧设置项随注册表收口自动清理（SettingsService.init 会删除注册表外的键），
-- 这里显式删除是为了让迁移自带完整语义，不依赖启动顺序。
DELETE FROM settings WHERE key IN ('rerank_endpoint', 'rerank_api_key', 'rerank_model_name');
