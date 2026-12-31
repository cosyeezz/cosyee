---
paths:
  - server/src/hub/intentRouter.ts
  - server/src/hub/intentRouter.test.ts
---

## 概要

`IntentRouter` 是受信任务宿主的同步分流服务，不是 HTTP 路由或模型工具。对齐 `docs/architecture/fleet.md` 的入口分流，不接管独立问答，不替代分析员意图确认、技术复审、实施许可或合并批准。没有自动确认计时器。

### 宿主接入

- `new IntentRouter(databasePath, { api, store, scope })`：在任务库初始化后打开本机持久 SQLite 文件；传同一宿主的 `HubApi`、对应 `HubStore`，退出调用 `close()`。仅分流器自己的 `hub_intents` 表存卡，不直接写任务、日志、负责人或信件。宿主负责隔离用户、数据库文件和原号，重启保留原号索引。
- `scope()` 每次从当前可信授权返回 `{ workspaces: [{workspaceId, generation}], taskIds: [1, 2] }`，各最多 100 个。只给当前用户可选择的范围，不接受模型或请求体指定；代次是稳定字符串，撤销重授不得复用。任务按 ID 点查，交集内只保留可补充任务，绑定工作空间、代次和任务 revision。不可把快照序号当任务版本。
- `stage(clientId, text, signal)` 在任务入口用用户原号和原文建卡。模型只可提供 `new | supplement | answer | clarify` 字符串，无权提供目标、改写原文或确认。`answer` 无候选、不能提交，回答仍走原问答链；不要先把任务原号写入 `auto` 前台收件表。`clarify` 等用户消歧，其他信号也不自动选目标。`read(clientId)` 重开读卡；相同原号不能换原文或信号。
- 只接受认证用户操作：`select(clientId, card.version, {kind:'new', workspaceId})` 或 `{kind:'task', itemId}` 返回新版本的 `review` 卡。展示原文、目标、绑定版本，用户再次明确复核后调用 `confirm(clientId, review.version)`。重新选择会作废旧版本。撤权、代次变化或写前任务换版不得自动改投；需重新核对，过期卡不自动刷新授权。
- 受信总装走 `api.sendReviewed`，对补充目标保存复核版本并核对写入 CAS 的同一任务对象，不在 HTTP 开放该内部参数。授权代次与外部写入仍须由受信宿主串行管理；仅有 `handle` 的测试端口不提供同等版本保障。

## 踩坑

- 先 CAS 冻结为 `sending` 再走同一发送逻辑；持久的前台原号与最终任务号分属不同记录，后者由 routeCards 从前者稳定派生。崩溃恢复按原号 `read`，仅 `sending` 可按已复核版本续投，不从 `pending/review` 自动提交。先按 `HubApi.operation` 的用户命名空间和排序指纹查 `store.replay`；有回执记 `sent`，无回执才复核任务版本并同号投递。补充成功本身推进版本，不能先按旧 revision 拒绝回执。总装恢复调用 `reconcileReceipts` 只收起有确切回执的 sending 卡，不重发；同一选择的原 key 重试返回既有复核版本，换目标或拿旧 key 确认仍拒绝。接口指纹变更须同步验证两种目标。
- 响应失败不代表未写入；已提交后快照读取也可能失败。重试不能生成新号。撤权后即使有回执也不回显旧卡。

## 关键变更

分流卡版本与任务版本独立。原号只绑定一份原文，选择另发卡版本，防止旧确认落到新目标。
