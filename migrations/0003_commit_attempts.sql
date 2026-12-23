-- 提交流程增加失败重试计数。
--
-- 背景：调度器每 60 秒扫描一次 `status IN ('accepted','failed')` 并重试。
-- 若某次失败是**永久性**的（模型未配置、内容超长、格式必然解析失败），
-- 该记录会被无限重试：每个周期一次模型调用，永不停止，日志也被刷满。
-- 因此需要记录已失败次数，达到上限后视为终态，仅保留记录供人工排查。
--
-- 默认 0：已有的 accepted/completed 记录保持原样；
-- 历史 failed 记录重置为 0，允许它们再获得完整重试预算。

ALTER TABLE session_commits ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint

-- 历史失败记录已失败过一次，置 1 更贴近事实（避免升级后再多跑一轮满额重试）
UPDATE session_commits SET attempts = 1 WHERE status = 'failed';
