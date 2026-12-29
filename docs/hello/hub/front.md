---
paths:
  - server/src/hub/front.ts
  - server/src/hub/front.test.ts
---

## 概要

`FrontInbox(databasePath, port, notify)` 在 `HubStore` 打开同一文件后初始化。把 `inbox.routeAuto` 交给 `HubApi`；同步返回仅代表原文已持久收件，不代表回答端已受理。只接受用户，不碰账号、会话、任务创建或网络。未装配受信回答端时不要开放入口。

- `hub:merge:` 前缀仅供宿主合并账本使用。`routeAuto` 在重放查询前直接返回 403，不占用 `hub_front` 操作号，以免阻断合并终证写入。
- `hub_front` 按操作号唯一，指纹和原文均需一致，重试不改首次时间。写事务内查 `hub_journal`；反向由触发器兜底拒绝，任务入口需在收据查询时主动判冲突才能稳定返回 409。
- 宿主按 `unsettled(after)` 的末条 seq 分页，显式调用 `await reconcile(id)`。一次只调用一个端口方法。首次发送前持久改为 unknown，断线后只用原号、原文、原时间 `inspect`。只有明确无在途且未受理的 absent 才退回 pending，由恢复器安排一次原号重发。accepted 仍待答复，若查得 absent 报 503。端口必须按原号幂等；答复只允许同号 answer 或 clarify。版本条件更新拒绝迟到结果。
- `inspect(id)` 只查 unknown / accepted 并落库，缺失、已结、pending 均不访问端口。它和 `reconcile` 返回本次效果而非当前状态：未写入（含迟到 CAS）为 unchanged；absent 成功退回 pending 且有预算为 retry，预算用完为 blocked；其他有效回执为 updated。普通 pending 不能当作刚查得 absent。`reconcile` 遇到已发两次的 pending 直接返回 blocked，不再调用端口；`inspect` 遇到 pending 则返回 unchanged。
- `sends` 在领取 pending 写 unknown 的同一条条件更新中计次，最多首发和一次重发；断线或重启不返还额度。旧表缺列时迁移，旧记录按已发一次保守处理，旧待发最多再发一次。预算用尽仍保留待发事实，不伪造答复。
- `snapshot()` 返回前台局部 revision 和按收件顺序排列的完整 records。宿主需与任务快照一致读取、合成全局序号，内部用 seq 排序和分页，展示键取操作号摘要，不向客户端透出 seq 或操作号。全量读取成本随历史增长，不能用于轮询找待办。

## 踩坑

通知只用于提示变化，失败不撤回收件。恢复要按页对账，不在通知回调内循环重发。宿主关闭前等在途调用结束，再 `close()`。两个独立的 `:memory:` 连接不是同一库。
