---
paths:
  - server/src/delegate/jobs.ts
  - server/src/delegate/updates.ts
  - server/src/delegate/jobTypes.ts
  - server/src/delegate/job.ts
  - server/src/delegate/tools.ts
  - server/src/delegate/notifications.ts
  - server/src/delegate/notifications.test.ts
  - server/src/delegate/persistence.ts
  - server/src/delegate.test.ts
  - server/src/delegate/record.ts
  - server/src/delegate/store.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/core/delegateState.ts
  - web/src/ui/flow/SubagentList.tsx
  - web/src/ui/flow/SubagentOverlay.tsx
  - shared/src/view.ts
---

## 概要

- `result_id` 也是系统通知的信箱编号；签收只解除投递占用。`tools.ts` 授权读取至 EOF 后，`DelegateStore` 在保存已读时记待补写回执，`Manager.completeDelegateResult` 幂等完成引擎库对应消息。启动先用 `recoverResultReceipts` 对账，交接保留原接收者的完成关联；任何中间页均保留未读。

- `updates.ts` 的 `RunUpdates` 处理进度、工具监控、文字截取、路线去重和提示存档。最后一个工具到终态时只执行一项：排空取消优先，其次压缩打断，最后追加打断。

AgentAppend 追加的消息（steer 插话 / queue 排队 / 已结束续接）在子代理浮层以用户气泡开新轮显示，实时与刷新后一致。

- 服务端（后端无关，覆盖所有后端与跨机 remote）：`jobTypes.ts` 的 `QItem.visible` 标记用户可见项——`updates.ts` 的 `RunUpdates.append` 在 steer/queue 入队时、`tools.ts` 的 `append` 在续接 `start(..., {userVisible:true})` 时都带 visible；原始首条、`RESTART_RESUME_PROMPT`、compact handoff/resume 不带。`job.ts` 的 `nextItem` 返回 `parts`（合并前原始项），`runTurns` 等换号迁移结束且通过 `beforeSend` 后，在首次调用后端前对每个 visible 项经 `onEvents` 发 `{type:'user', parent_tool_use_id, steer, message:{content:[{type:'text', text:原文}]}}`；相邻 steer 合并成一次后端调用但各发一条。已发 user 事件的追加如果因无会话暂停放回队首，`visible` 置为 false，恢复重发不再显示。`manager.onEvents` 同时推前端并由 `record.write` 落进 `<toolUseId>.jsonl`（user 条目保留 `steer`）。
- 首条 prompt 不进记录：前端从主会话 `AgentStart` 的 tool_use input 取（`core.ts` `addSubagent` → `run.turn.userText`），记录回放时首轮 userText 保留页面值。
- 前端多轮：`SubagentRun.prevTurns` + `run.turn`（末轮）。live：委派子代理的 scoped 纯文本 user 事件把当前轮收尾进 `prevTurns` 并 `makeTurn(...,{steer})` 开新轮；history：子代理记录首条 user 文本开首轮，之后按 `steer` 开新轮，`buildSubagentHistory` 返回 `turn + prevTurns`（id `sub-<id>` / `sub-<id>-<i>`）。`withRecord`/`recordFuller` 按轮数合并；`MainApp` 调 `subagentHistoryFromHistory` 必须传 `running`，否则末轮被收尾成 done。浮层 `turns=[...prevTurns, turn]`，插话样式沿用 `mergeSteer`。

- 结果页脚 `tool_uses` 按 `task_id` 统计。`job.ts` 的 `resetRun` 在空闲续接新任务时清零，同一任务重启续跑保留计数；不能用累计值推断最近一次尝试有输出。`execute.ts` 的静默提醒以本次开始监控时的工具次数为基线，只看本次新增调用和输出，不影响引擎的停滞超时判定。
- `agentSchemas.ts` 的 `managedAgentFields` 供 Hub 和普通受管委派共用，独立会话走信箱。通知模板不得伪造 `session_id` 或 `task_id`；历史过滤只识别现行 `<delegate-notification>` 委派信封。
- **主会话插话**　`entries.delegate` 以 `source: 'system'` 投递 `<delegate-notification>`。通知与用户消息共用持久信箱，重启后仍可投给主代理，但不出现在输入框的排队列表，也不能手动加急或撤回编辑。用户粘贴相同标签仍按普通消息处理。`stopped` 通知排到当前轮之后，避免 `AgentCancel` 回执尚未返回时抢插话而触发投递不明；合成 Pi/Codex 四种主子组合见 `engine/acceptance/direct.ts`。
- **终态和未读**　`notifications.ts` 区分待投和已送达未读。通知携带 `session_id`、`task_id`、`result_id`。`AgentResult` 的 `body` 为当前页，`offset` 为续页位置；读出正文后复核授权，失败不返回正文、不推进位置。读尽后再取结果也重查当前归属、分支来源和直接授权，不能靠缓存继续读。只读到末页才消除该结果的未读，读取不代表验收。
- **恢复**　同号恢复、压缩或确认切换模型后，`mainEngine.ts` 在下一次合适输入前查询 `delegateStatus()`。按子会话归组在办任务和各代未读引用，区分原任务恢复尝试和待发数量；在办任务带回角色、目标和最近受理的追加摘要（`updates.ts` 按实际模式写入 `latestAppend`，重启保留、换任务清除，不表示已执行）。待投和未读引用按 `canReadResult` 校验当前归属与授权，带回续读位置，不复制结果正文，不随近期任务缓存淘汰；失败提示状态未知、不得重派，保留重试，输入提交后才清除本次同步。
- **直接交接**　`beginWrapUp` 冻结新建、续跑和追加，不等委派结束。取消交接仍归原主会话。协调器确认同任务新主会话已受理、尚未唤醒时，调用 `sourceJobs.transferDelegates(targetJobs)`。只接受空目标，不接管受管任务。移动 `DelegateRuntime` 并更换会话端口，不重启后端、不丢追加队列；旧入口换成空运行体，迟到调用不得控制新主会话。
- **持久与去重**　`DelegateStore.transfer` 在同一事务保存目标、清空来源快照、移动会话编号映射并逐条授权待投及未读结果。按目标记录来源，重放不能再次搬走原会话后续任务。`delegateStatus()` 只给活跃、等待及未读编号、状态和简述；读到末页也会清除尚未补投的同编号通知，不因迟到签收再次提醒。

- **结果换源**　SQLite 的结果键是 `(owner,id)`。`AgentResult` 异步取回正文后，按当前授权来源和读取顺序再核对正文；来源切换时不能用另一份同号结果放行旧正文。恢复摘要只查引用资格，不读取正文。
- **运行中控制**　`JobTable.runningByToolUse` 同时匹配有效 `taskId` 和主调用号或本任务别名。任务换代先清旧别名，再登记本次 `AgentAppend` 的调用号。停止和追加都不能只凭调用号定位。
- **Claude 调用号**　`server/src/engine/adapters/claude/session.ts` 先取请求的 `tool_use_id`，缺失时读取 MCP `params._meta['claudecode/toolUseId']`，不拿 RPC 编号替代，不改主会话授权证明。
- **快照缺项**　近期快照缺少在办委派时，视图标为 `unconfirmed`「状态未确认」，保留已有回答，不计入运行或已结束，不写回服务端。后续真实快照或终态通知优先按受理回执中的 `taskId` 和 `conversationId` 校正同代副本，即使 Claude SDK 没带 `toolUseId` 也能恢复状态，不改写原生调用号或放宽停止权限；缺少子会话号时仍要求调用号一致；快照必须有任务号，同代迟到的运行中快照不能重开终态。调用号复用时按任务号匹配各轮副本；受理前仅可绑定唯一且未归属旧轮的候选，已知子会话号冲突时拒绝。列表和浮层只允许停止同代在办任务，服务端也拒绝缺任务号的停止和追加。索引也携带 `taskId`，不能拿同一子会话旧代的结果结算新代。Pi 等后端的真实超时由服务端明确报错，不能从缺项推断。
- **结果保存和补投**　`delegates-v3.sqlite` 在同一事务保存结果和通知，保存失败不能按任务缓存容量裁剪待提交正文。`Manager.flushPending` 补投前严格刷盘并按当前归属确认正文仍可读，不可读则保留待投。主信箱按固定结果号持久受理后才移出 pending，未读只供续查。按主会话合并并发补投；不拉起进程的一轮遇到允许拉起的请求，只在收尾升级一轮，新到通知另补，不因同批失败自旋。启动过期清理保留待投或未读结果及其合法授权，读完移除引用后再按保留期清除。

## 踩坑

- 交接前须严格刷新并核对来源通知快照；后台吞错保留重试材料不代表提交成功。重启空队列不能证明已签收，须核对同一来源、目标及通知的持久授权。分支回溯结果和会话映射时按实际请求者判受管，不能借普通祖先的授权。

- 普通 steer 有自己的等待与中断规则。交接不触发 steer 或远端 task.cancel，等待期间也不发收尾消息。

- 追加消息不显示 → 三条路径只写 `job.queue` 不发事件、前端单轮 → 本次改为下发时发 user 事件 + 前端多轮。
- 事件不能在 `append` 入队时发：queue 消息会显示在上一轮输出之前。
- job 被回收后续接 `create` 用的是 AgentAppend 的 tool_use id，记录写到别的文件浮层读不到 → `DelegateIdRecord.toolUseId` 保存原 id，续接用 `rec?.toolUseId ?? toolUseId`。
