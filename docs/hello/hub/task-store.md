---
paths:
  - server/src/hub/store.ts
  - server/src/hub/store.test.ts
  - server/src/hub/contract.ts
---

## 概要

`HubStore(databasePath)` 实现 `TaskStore`。宿主传入独立 `hub.sqlite` 文件路径，负责认证发起人、核验工作空间、计算语义指纹、调用业务规则和信箱。库只保存事实和明确指定收件人的信，不按任务状态分派工作，不启动会话。

- `create` 仅接受用户。SQLite 分配正整数任务号，两个固定 UUID 在 `hub_owners` 共用唯一键。原文既进入首条 `create` 事件，又原样写入唯一一封给分析员的信。`bySession` 查任一负责人都返回本任务当前版本。
- `commit` 在 `BEGIN IMMEDIATE` 内按库中原身份核验角色和会话、原文、工作空间及两位负责人。新写入要求库版本为 `expected`，新版本为 `expected + 1`。`hub_journal` 每条含事件和完整任务快照，操作号全局唯一，日志、收据和所有信同事务提交。`replay` 返回该操作当时的快照，不是当前版本；同号异指纹报 409。宿主应把身份、目标、`handledLetterId` 和请求语义纳入指纹，不包含重试时间。`replay` 只有操作号和指纹，无法另外核对来信。
- `hub:merge:` 只供合并账本写终证，普通建单和提交不能抢号。普通同义重放先返回原收据。新 `commit` 在同一 `BEGIN IMMEDIATE` 内、结信之前，按任务查 `hub_merge_ledger` 的活动占号：`unknown`、`accepted`、`merged` 拒绝变更（409），避免外部合入后任务版本被抢先推进，导致终证无法写入。`stale` 不阻止新版本；没有账本表时正常提交，不代建表，也不缓存缺表结果。
- 任务与前台共用操作号。任务收据未命中时，若同库 `hub_front.operation` 已占用该号，`replay`、`create`、`commit` 均报 409。前台表可晚建，不缓存缺表结果。前台自身重试走 `FrontInbox`，不能用任务收据代查。
- `snapshot` 按日志序号单次读取，最后一条序号是任务日志版本而非网页全局版本，按任务保留最后一版。接口要求返回完整日志，耗时和内存随累计快照总量增长，不适合高频轮询。单任务读取用 `get` 或 `history`。`letterProof.ts` 核实时用 `HubStore.letterById(id)` 按信件主键取实时 `state`，用 `entryAt(taskId, revision)` 按 `(task, revision)` 唯一索引取指定日志，未命中返回 `undefined`，不遍历信箱或历史。回执不推进业务版本。
- 宿主在同库 `FrontInbox` 建表后，用同一份展示数据调用 `HubStore.checkedSnapshotRevision(journal, front, workspaces)`：依次传任务日志版本、前台版本、当前授权工作空间列表的稳定指纹。`hub_snapshot_revision` 单行持久化最近三元组与全局序号，首版为 1，任一来源变化只升一次，授权列表切回旧值也升号。相同输入只读，跨连接和重开复用；变化时取得写锁再核对。达到安全整数上限后拒绝升号（503），不回绕。该方法不改变任务日志，也不属于 `TaskStore`。

## 踩坑

- 旧连接晚到时，不能给过期展示数据分配更新的序号。`checkedSnapshotRevision` 以同一条查询读取合成值、日志主键 `seq` 和前台唯一索引 `version` 的末项（空表为 0）。读缓存前核对，升号前在写事务中再核对；不符报 503，调用方重读整份快照，不要只替换序号。前台答复可改旧行，不能按最后一条 `seq` 推断版本。工作空间指纹仍由宿主保证最新。`snapshotRevision` 仅作独立合成，不核来源，不能作为总装失败时的回退。

- `unsettled()` 包含 `pending`、`unknown` 和 `accepted`，不是可直接发送的队列。发送前先 `mark(id, 'pending', 'unknown')`，只有 CAS 成功者才发，消息编号即投递编号。重开不重置；未知先按原号查证，明确已受理改 `accepted`。仅 `pending` 可直接取消。投递后只有 `dispatch` 从 `deliverLetter` 或 `inspectLetter` 收到原号的权威 `cancelled` 回执，才可调用 `mark(id, 'unknown', 'cancelled')`。超时、断线或结果不明保留 `unknown`，不得推断取消。`cancelled` 是终态，重开或迟到回执都不能使其重投。
- `mark` 不能写 `handled`。原收件人提交业务结果时由宿主在 `Operation.handledLetterId` 带上原信编号，不能由用户或建单操作代结。`commit` 先检查重放和版本，再按本任务、原角色和会话核对收件人，仅将该封 `accepted` 信改为 `handled`。处理编号随操作存入日志，不另增版本；日志或新信失败则原信仍为 `accepted`。同号重放不能更换或漏掉来信编号，换操作号也不能重复处理。
- **只有查证未受理才允许 `unknown → pending`**。当前 `mark` 只有编号和前后状态，没有证明参数；查证及避免与在途发送竞态由宿主保证。查不到结果、超时或断线均不能当作未受理。回执 CAS 失败应重新读取，不换号重发。

## 关键变更

用最新日志作为任务快照，避免另一张可变快照表与历史、收据不一致。消息状态单独保存，迟到回执不会覆盖用户刚提交的修订。
