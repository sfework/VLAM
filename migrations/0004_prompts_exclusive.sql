-- 提示词启用互斥：同一时刻最多一条 is_active=1。
--
-- 0001_init 建表时 `is_active` 默认 1，表示"每条默认都生效"，与互斥语义相反。
-- 这里把默认改为 0（新建的提示词默认不启用），并把存量数据收敛为只有最新一条启用，
-- 避免升级后旧数据出现多条同时生效。
--
-- 注意：SQLite 不支持 ALTER COLUMN DEFAULT，只能重建表。

CREATE TABLE prompts_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

-- 存量：只保留 updated_at 最新的一条为启用状态；空表时该语句不插入任何行。
INSERT INTO prompts_new (id, name, content, is_active, created_at, updated_at)
SELECT id, name, content,
       CASE WHEN updated_at = (SELECT MAX(updated_at) FROM prompts) THEN 1 ELSE 0 END,
       created_at, updated_at
FROM prompts;
--> statement-breakpoint

DROP TABLE prompts;
--> statement-breakpoint

ALTER TABLE prompts_new RENAME TO prompts;
--> statement-breakpoint

-- 互斥靠部分唯一索引在数据库层强制：即使并发写入两条启用也会被拒绝。
CREATE UNIQUE INDEX IF NOT EXISTS idx_prompts_active ON prompts(is_active) WHERE is_active = 1;
