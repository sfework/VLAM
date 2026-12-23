-- VLAM 初始结构：单用户本地部署，业务配置全存 SQLite。
-- 核心思想来自 OpenViking 上下文数据库：vlam:// 虚拟文件系统 + L0/L1/L2 分层上下文。
-- 与 OpenViking 的差异：不引入 account/user/peer 三层（单用户恒为 1），
-- 用 projects 作为隔离维度并映射为 URI 路径段。

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE TABLE project_db_connections (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  driver TEXT NOT NULL CHECK (driver IN ('mssql', 'mysql', 'pg')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  database_name TEXT NOT NULL,
  username TEXT NOT NULL,
  password TEXT NOT NULL,
  extra TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (project_id, name)
);
--> statement-breakpoint

-- ── 虚拟文件系统 ──
-- 全部上下文（记忆、资源、技能、会话归档）都是 fs_nodes 里的一个节点。
-- URI 是主键：一个路径只能有一个节点，天然保证唯一性。
-- 目录节点 body 为空；正文节点 body 存 L2 原文。
-- L0/L1 不作为独立行，而是目录/文件节点上的两列，避免"伴随文件与正文不同步"。
CREATE TABLE fs_nodes (
  uri TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  parent_uri TEXT NOT NULL,
  name TEXT NOT NULL,
  is_dir INTEGER NOT NULL DEFAULT 0,
  context_type TEXT NOT NULL CHECK (context_type IN ('memory', 'resource', 'skill', 'session', 'system')),
  memory_type TEXT,
  body TEXT NOT NULL DEFAULT '',
  abstract TEXT NOT NULL DEFAULT '',
  overview TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',
  size INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE INDEX idx_fs_parent ON fs_nodes(parent_uri, name);
--> statement-breakpoint
CREATE INDEX idx_fs_project_type ON fs_nodes(project_id, context_type, updated_at DESC);
--> statement-breakpoint
CREATE INDEX idx_fs_uri_prefix ON fs_nodes(uri);
--> statement-breakpoint

-- ── 语义队列：L0/L1 生成与向量化的异步状态 ──
CREATE TABLE semantic_queue (
  uri TEXT PRIMARY KEY,
  project_id TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('write', 'dir_refresh', 'reindex', 'manual')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  enqueued_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_semantic_queue_status ON semantic_queue(status, enqueued_at);
--> statement-breakpoint

-- ── 跨轮召回去重账本（对齐 OpenViking .recall_log.json 的语义，改为表） ──
CREATE TABLE recall_ledger (
  project_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  turn INTEGER NOT NULL,
  uri TEXT NOT NULL,
  detail TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_key, uri)
);
--> statement-breakpoint
CREATE INDEX idx_recall_ledger_turn ON recall_ledger(project_id, session_key, turn);
--> statement-breakpoint

-- ── 会话（网关侧，服务端持有注入快照以保字节一致） ──
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL UNIQUE,
  project_id TEXT REFERENCES projects(id),
  source TEXT NOT NULL CHECK (source IN ('derived', 'header')),
  inject_snapshot TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  handled_count INTEGER NOT NULL DEFAULT 0,
  recall_turn INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint

-- ── 对话与提交归档 ──
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_key TEXT NOT NULL,
  turn_seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archive_batch TEXT,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE INDEX idx_conv_project_turn ON conversations(project_id, turn_seq);
--> statement-breakpoint
CREATE INDEX idx_conv_archive ON conversations(project_id, archive_batch);
--> statement-breakpoint

-- ── 提交状态（等价 OpenViking 的 session commit 两阶段） ──
CREATE TABLE session_commits (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_key TEXT NOT NULL,
  archive_uri TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'completed', 'failed')),
  memory_diff TEXT NOT NULL DEFAULT '{}',
  message_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  accepted_at INTEGER NOT NULL,
  completed_at INTEGER,
  UNIQUE (project_id, session_key, archive_uri)
);
--> statement-breakpoint

-- ── 提示词（系统提示词与各类 LLM 模板，可在管理端编辑） ──
CREATE TABLE prompts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

-- ── 模型（LLM / embedding 提供商） ──
-- 对齐 NLAM 的形状：一个条目是一份"提供方凭据 + 模型清单"，
-- 具体用哪个模型由设置里的绑定值（`mdl_xxx:model-name`）决定。
CREATE TABLE models (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('llm', 'embedding')),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  model_mode TEXT NOT NULL DEFAULT 'auto' CHECK (model_mode IN ('auto', 'manual')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

-- ── 设置 ──
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

-- ── 除噪规则（保留 NLAM 的起止标记对实现，两通道独立开关） ──
CREATE TABLE denoise_rules (
  id TEXT PRIMARY KEY,
  start_text TEXT NOT NULL,
  end_text TEXT NOT NULL,
  extract INTEGER NOT NULL DEFAULT 0,
  apply_forward INTEGER NOT NULL DEFAULT 1,
  apply_memory INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint

-- ── 日志索引（正文仍落 data/Logs 按小时分片，这里只存检索索引） ──
CREATE TABLE log_entries (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  scope TEXT NOT NULL,
  message TEXT NOT NULL,
  payload TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_log_created ON log_entries(created_at DESC);

