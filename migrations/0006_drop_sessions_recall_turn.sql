-- 删除 sessions.recall_turn。
--
-- 这一列原本打算作为跨轮去重的时钟基准，但实际实现里轮次由 recall_ledger
-- 自己按会话累计（currentTurn/nextTurn 走 MAX(turn)），sessions.recall_turn
-- 从未被读取或推进，属于死列。留着会让人误以为存在第二套轮次口径。
--
-- SQLite 3.35+ 支持 DROP COLUMN；本项目的 node:sqlite 内置 3.54，直接用。

ALTER TABLE sessions DROP COLUMN recall_turn;
