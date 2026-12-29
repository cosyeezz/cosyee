---
paths:
  - server/src/hub/callRegistry.ts
  - server/src/hub/callRegistry.test.ts
---

## 概要

`createCallRegistry({ current, mainCall })` 每个已核准的主回合创建一次，仅预制，未接入引擎。`current()` 提供管理器核准的当前负责人、账号、运行与回合代次、完整开轮消息 ID 和原信证明。`mainCall()` 从当前执行作用域独立提供正向主调用证明，含原工具号、原名、两级代次和本次执行唯一对象 `instance`。不能从模型参数、驱动查询或 `subagent === false` 构造。没有可信来源就不开通。

宿主在执行作用域内调用无参 `register()`，失败时拒绝调用；成功时将 `registration` 用作 `RoleChannelDeps.registration`，授权和执行均须保留同一作用域，finally 调用登记返回的释放函数。回合结束或撤换时 `close()`。每回合最多 1024 个不同工具号，释放后保留原名至关表；满表拒绝新号，不淘汰旧号。重放需新实例，登记代次不复用。

## 踩坑

`runtime/session.ts` 的 prompt 预留不是开轮证明，须等主回合核对预留与开轮消息 ID。只接受与原信完全相符的单信，或明确核实无信且列表为空；原信归属与状态仍由 `letterProof` 复核。

操作号只取原会话、账号、回合和工具号的 JSON 数组做 SHA-256，不含工具名、版本或代次。重开后内存表不提供历史证明，宿主必须按原记录重新核准原名、原信与绑定，不能按当前参数补签；持久化同号异义由 `HubApi` 复核。
