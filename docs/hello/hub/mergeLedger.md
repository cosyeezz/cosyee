---
paths:
  - server/src/hub/mergeLedger.ts
  - server/src/hub/mergeLedger.test.ts
---

## 概要

`HubMergeLedger(databasePath, now = Date.now)` 实现 `MergeLedger`，须先由 `HubStore` 初始化同一份 `hub.sqlite`，独立连接用完调用 `close()`。时钟由宿主提供。账本不执行 Git，不写信、不扫描派单、不自动开工。

- `load(taskId, revision)` 在一致读事务内查最新任务、批准及其前两版、原号台账。用 `transition` 重算原分析员验收和用户 `deliver/merge`，对比完整快照。不接受只有 `merging` 或 `approved` 的记录。操作号固定为 `hub:merge:任务号:批准版本`，请求从不可变批准日志恢复。
- `cas(expected, next)` 用 `BEGIN IMMEDIATE` 重新核验当前任务、批准、请求和旧台账。首次只能占 `unknown` 或封存 `stale`；已占号可记受理、合入或失效，断线后可从未知直接按事实结算。终态不可覆盖。同任务仅允许一条未作废记录，已合入不能再占号。

## 踩坑

- 重开后使用同一批准版本调用 `executeMerge`，未知和受理只查原号，不改变任务。终态按原号和批准版本加一查 `hub_journal`，从原批准、回执及终证时间重算并比对整条记录。旧库只有台账或终证不符时拒绝认定成功，不补写。失效后即使有新交付，仍核验旧批准对应的终证。
- `HubStore` 保留 `hub:merge:` 前缀；普通操作同义重放仍可读，未知、受理、已合入期间的新普通写返回 409。

## 关键变更

- 终态 CAS 在账本连接的同一写事务中追加唯一 `mergeHost` 事实，使用原请求号、`approvalRevision`、宿主时间及原请求与事件的 SHA-256 指纹。任一步失败整体回滚，恢复仍按原号查证。
- `merged` 只推进一版，记录实际 `mergeCommit`。`stale` 仅用于占号前权威检查确认失效，或占号后 Git 权威证明未执行且无在途，不能由超时推断。`mergeStale` 撤销批准、旧交付和交付卡，回到 `build`，保留提交计数、基线和已复审契约。须带证据交回下一版、重新验收并由用户重新确认。
