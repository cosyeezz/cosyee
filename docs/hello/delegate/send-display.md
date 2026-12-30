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
  - web/src/ui/flow/SubagentOverlay.tsx
  - shared/src/view.ts
---

## 概要

- `updates.ts` 的 `RunUpdates` 处理进度、工具监控、文字截取、路线去重和提示存档。最后一个工具到终态时只执行一项：排空取消优先，其次压缩打断，最后追加打断。

delegate_send 追加的消息（steer 插话 / queue 排队 / 已结束续接）在子代理浮层以用户气泡开新轮显示，实时与刷新后一致。

- 服务端（后端无关，覆盖所有后端与跨机 remote）：`jobTypes.ts` 的 `QItem.visible` 标记用户可见项——`updates.ts` 的 `RunUpdates.append` 在 steer/queue 入队时、`tools.ts` 的 `toolSend` 在续接 `start(..., {userVisible:true})` 时都带 visible；原始首条、`RESTART_RESUME_PROMPT`、compact handoff/resume 不带。`job.ts` 的 `nextItem` 返回 `parts`（合并前原始项），`runTurns` 等换号迁移结束且通过 `beforeSend` 后，在首次调用后端前对每个 visible 项经 `onEvents` 发 `{type:'user', parent_tool_use_id, steer, message:{content:[{type:'text', text:原文}]}}`；相邻 steer 合并成一次后端调用但各发一条。已发 user 事件的追加如果因无会话暂停放回队首，`visible` 置为 false，恢复重发不再显示。`manager.onEvents` 同时推前端并由 `record.write` 落进 `<toolUseId>.jsonl`（user 条目保留 `steer`）。
- 首条 prompt 不进记录：前端从主会话 `mcp__cosyee__delegate` 的 tool_use input 取（`core.ts` `addSubagent` → `run.turn.userText`），记录回放时首轮 userText 保留页面值。
- 前端多轮：`SubagentRun.prevTurns` + `run.turn`（末轮）。live：委派子代理的 scoped 纯文本 user 事件把当前轮收尾进 `prevTurns` 并 `makeTurn(...,{steer})` 开新轮；history：子代理记录首条 user 文本开首轮，之后按 `steer` 开新轮，`buildSubagentHistory` 返回 `turn + prevTurns`（id `sub-<id>` / `sub-<id>-<i>`）。`withRecord`/`recordFuller` 按轮数合并；`MainApp` 调 `subagentHistoryFromHistory` 必须传 `running`，否则末轮被收尾成 done。浮层 `turns=[...prevTurns, turn]`，插话样式沿用 `mergeSteer`。

- **通知与未读**　`jobs.ts` 保留 `DelegateJobs` 入口，`notifications.ts` 的 `DelegateNotifications` 独占待投递、未读、收尾目标和本次收尾已签收编号。`persistence.ts` 通过只读视图取通知快照，另存结果全文和交接授权。后台结束先入队并安排落盘，再通知 Manager；注入失败保留待投递，受理后 `ackNotification` 移出队列并登记未读，不删正文。`delegate_result` 读到末页才清未读，非空正文越界不清。缓存命中（含空串）必须同步处理，以免同轮关闭漏写。压缩后 `mainEngine` 为七种引擎注入本会话未读编号，不带正文、不重发通知。
- **直接交接**　`beginWrapUp` 冻结新建、续跑和追加，不等委派结束。前台调用被关闭时转后台，取消交接仍归原主会话。协调器确认同任务新主会话已受理、尚未唤醒时，调用 `sourceJobs.transferDelegates(targetJobs)`。只接受空目标，不接管受管任务。移动 `DelegateRuntime` 并更换会话端口，不重启后端、不丢追加队列；旧入口换成空运行体，迟到调用不得控制新主会话。
- **持久与去重**　`DelegateStore.transfer` 在同一事务保存目标、清空来源快照、移动会话编号映射并逐条授权待投及未读结果。按目标记录来源，重放不能再次搬走原会话后续任务。`delegateStatus()` 只给活跃、等待及未读编号、状态和简述；读到末页也会清除尚未补投的同编号通知，不因迟到签收再次提醒。旧版整理交接仍走 `handoffDigest` 和原授权核验。

## 踩坑

- 旧信箱交接确认时，来源通知或目标授权拒写不等于投递失败。保留原意图和收尾占位，等同一回执重试或重启补确认，不重新投递。冷恢复不能凭空待写集合判断成功：逐项核对来源通知和可读结果，已出队项还须核对同一来源和目标的精确授权。缺来源时保留意图，不发空授权；明确投递失败或确认成功才按原流程收尾。
- `results.body` 为 SQL NULL 只证明旧结果归属，不证明正文可读。`record.ts` 异步读取旧归档，空文件和库内空串均有效，不套用过程文件的大小上限。缺失、读取失败或核验期间文件、快照发生变化时保留意图；严格重试重新核验，再用当前快照提交，关库后不补写。
- `resolveNotices` 按结果编号并核对会话，兼容旧待投项的空工具编号；无结果编号时只匹配同会话、同工具编号的唯一无编号项，不能仅凭会话授权认定已签收。操作意图仍要求非空工具编号。混批只补签仍待投项，已有授权但仍待投也要出队；歧义或证据不足不签收。来源恢复普通投递与交接签收分开判断。
- 旧归档交接拒写后，普通新结果、通知和已读仍可保存，不附带授权。事务内只保护实际待签项，沿用库存内容并排除临时未读。`persistence.ts` 在出队前按对象记录邻项前方的保护项数，同键同文的无编号邻项也能保序；只合并仍存活的邻项，新项追加。位置不作身份或授权证据。关闸前已接收的普通变更由刷新屏障等到补写结束。
- 交接前须严格刷新并核对来源通知快照；后台吞错保留重试材料不代表提交成功。重启空队列不能证明已签收，须核对同一来源、目标及通知的持久授权。分支回溯结果和会话映射时按实际请求者判受管，不能借普通祖先的授权。

- 普通 steer 有自己的等待与中断规则。交接不触发 steer 或远端 task.cancel，等待期间也不发收尾消息。

- 追加消息不显示 → 三条路径只写 `job.queue` 不发事件、前端单轮 → 本次改为下发时发 user 事件 + 前端多轮。
- 事件不能在 `append` 入队时发：queue 消息会显示在上一轮输出之前。
- job 被回收后续接 `create` 用的是 delegate_send 的 tool_use id，记录写到别的文件浮层读不到 → `DelegateIdRecord.toolUseId` 保存原 id，续接用 `rec?.toolUseId ?? toolUseId`。
