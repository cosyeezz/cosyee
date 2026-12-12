---
paths:
  - server/src/engine/
  - server/src/claude/manager.ts
  - server/src/sessions.ts
  - server/src/http.ts
  - shared/src/protocol.ts
---

## 概要

- GET /api/engines 返回各引擎的 id、name、caps、models。Pi 用 account 查询账号模型表，模型标识含 provider/ 前缀。POST /api/sessions 分配草稿 id，WS 首条 send 或草稿 config 也可用 config.engine 选引擎。
- Manager.createEngine 查 SessionEngines。无绑定沿用 createRunner。Agy 和 Pi 的账号及原生 id 存在 session-engines.json，Pi 用绝对路径。buildRunner 共用初始化字段与事件处理。
- TranscriptStore 写 engine-projects。Sessions.list 合并两棵目录，历史、活动和回收站走 locate。分支时先取得原生分支，再复制同目录的历史。Agy 只支持整会话，Pi 以用户消息顺序对齐原生 entryId。
- Agy 的 usage_update 达到 firstThreshold 后由宿主在轮末启动清单。Pi 的 /compact 走 RPC。两个引擎的 request_compaction 都向 CompactAdvisor 提交 focus。
- ensureAgyToolGuard 原子安装主会话和委派共用的 hooks.json。主会话需同时有 COSYEE_AGY_MAIN_HOOK 和 COSYEE_SESSION_ID。Pi 扩展直接传工具 id，Agy 桥按 delegate 开始顺序关联进度。

## 踩坑

- 错误停止时 EngineCore.resume 先保留队列再收尾。直接派发会让 beginTurn 清掉额度停止信息。
- 续接依赖保存的 config。Pi 模型名带斜线，加载 sessionConfigs 时要按引擎处理。

## 关键变更

- 0b1e5d7e 保留无绑定时的 Claude 路径，ae59ec42 将非 Claude 的历史与 Claude 项目目录分开。
