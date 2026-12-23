-- 数据库连接改造：对齐 NLAM 的「裸连接串 + 四库方言（含 sqlite）」模型。
-- 旧表：driver(mssql/mysql/pg) + host/port/database_name/username/password/extra 结构化字段 + deleted_at 软删。
-- 新表：db_type(sqlite/mysql/postgresql/sqlserver) + connection_string 裸连接串，物理删除。
-- 连接不再有启停状态，多条连接平等可用，调用方按连接名选择。
DROP TABLE project_db_connections;
--> statement-breakpoint
CREATE TABLE project_db_connections (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  db_type TEXT NOT NULL CHECK (db_type IN ('sqlite', 'mysql', 'postgresql', 'sqlserver')),
  connection_string TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, name)
);