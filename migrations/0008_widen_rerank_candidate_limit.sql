-- 放宽精排候选上限：12 → 60
--
-- 为什么需要迁移而不是只改注册表默认值：
--   SettingsService.init() 用 `ON CONFLICT(key) DO NOTHING` 播种（service.ts:68），
--   已存在的行不会被默认值覆盖。库里 12 是 2026-12-19 写入的，必须显式改。
--
-- 本项已同时取消 locked：它就是漏答的首要闸门，需要在设置页随时调参。
--   风险由注册表的 min/max（1~200，上限即 CANDIDATE_POOL）与校验拦住，
--   不再靠"禁止修改"。
--
-- 依据（462 条真实记忆 + 35 条人工标注探针，NSMS 项目实测）：
--   漏答不是检索或重排的问题。打开向量通道后，6 道漏答题的期望节点检索名次为
--   1/2/6/34/1/3；全量送评时重排分 0.746~0.972 且都排第 1。真正卡住的是这个上限：
--   装配产出 198 条，只送前 N 条进精排，排第 34 与第 100 名的正确答案从未被模型看到。
--   旧值 12 截断了 45 个期望节点中的 5 个（11.1%）。
--   30 仍救不回排第 34 名的那条，60 才够。
--
-- 延迟代价可忽略（cross-encoder 是单次批量 HTTP 请求）：
--   送 12 条 117ms / 30 条 123ms / 200 条 367ms（中位），
--   单轮总预算 recall_total_timeout_ms=8000 远未触及。
--   旧锁定理由（"30 条约 2400 tokens、单次裁决 3-5 秒"）是给 listwise 裁决标定的，
--   而默认 recall_arbiter_enabled=false 时走不到裁决，该理由对生效路径已失实。
--
-- 只抬高过紧的值，不覆盖运维显式调大的结果：
--   条件限定为当前值 <= 12，若已有人设成更大值则保持不变。
UPDATE settings
SET value = '60',
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE key = 'recall_arbiter_input_limit'
  AND CAST(value AS INTEGER) <= 12;
--> statement-breakpoint
-- 若该键尚不存在（新库由 init() 按注册表默认值 60 播种，此处兜底保证迁移自带完整语义）
INSERT INTO settings (key, value, updated_at)
SELECT 'recall_arbiter_input_limit', '60', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'recall_arbiter_input_limit');
