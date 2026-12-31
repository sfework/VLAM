-- 注入决策记录（对齐 OpenViking 网关的 INJECTION 不可变记录）。
--
-- 作用：把「某条用户消息 → 本次召回注入块」持久化，使同一 turn 的后续请求
-- （Agent 工具循环，实测平均 41 次、最多 483 次）拿到**逐字节相同**的注入块，
-- 且**跨进程重启仍成立**（内存缓存做不到）。
--
-- 与 recall_ledger 的分工：ledger 记「哪些 URI 在冷却窗口内」，本表记
-- 「这一轮最终注入了什么」——前者是检索侧状态，后者是交付侧快照。
CREATE TABLE injections (
  project_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  -- 锚点：用户消息内容的哈希。同一句话（含工具循环重传）命中同一锚点。
  anchor TEXT NOT NULL,
  -- 版本位（fs_nodes 的 max(updated_at)-count）。写入时记录，读取时不一致即视为失效，
  -- 保证「任务中途新增记忆」后不会继续回放旧块。
  stamp TEXT NOT NULL,
  -- 完整 RecallOutcome 的 JSON（block/count/tokens/route/items/queries/diag/timing）。
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_key, anchor)
);
--> statement-breakpoint
CREATE INDEX idx_injections_created ON injections(project_id, session_key, created_at);
