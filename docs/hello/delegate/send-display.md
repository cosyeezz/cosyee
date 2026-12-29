---
paths:
  - server/src/delegate/jobs.ts
  - server/src/delegate/updates.ts
  - server/src/delegate/jobTypes.ts
  - server/src/delegate/store.ts
  - server/src/delegate/turn.ts
  - server/src/delegate/job.ts
  - server/src/delegate/tools.ts
  - server/src/delegate/notifications.ts
  - server/src/delegate/notifications.test.ts
  - server/src/delegate/persistence.ts
  - server/src/delegate.test.ts
  - server/src/delegate/record.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/ui/flow/SubagentOverlay.tsx
  - shared/src/view.ts
---

## 概要

- 委派列表、订阅、未读、追加和停止（含工具别名）只认当前创建会话；WS 找不到时回「委派不存在」。过程和系统提示先按当前会话的工具索引查归属，读取后再核对。分叉保留历史文字、费用和账本，不沿来源查委派过程。活动汇总用 ownedIndex 和实时索引标记 owned；非本会话卡片仅显示历史，不运行、不计时、不可打开或停止。会话流、分页、浮层和用量树统一要求明确归属，或有本会话任务且未被否认。汇总未到或失败时无任务的历史不运行、不计时；主轮新发出的委派可先显示标题，但任务快照到达前不进列表和进度；状态行沿用列表合并状态，已结束或否认归属的不再等待。执行前拒绝显示出错和正文，不可打开。本会话超过 50 条或续聊换号的旧卡仍能打开，停止仍需活动任务。标题执行数不含暂停和已结束，进度仍为已结束/总数。原生子代理的历史查询不变。
- 分叉费用：usage、subagentCosts 都按 forkOf.until 逐级取最早界限，Claude 与其他引擎在复制前均登记 fork 意图（开始时间、可选目标消息号），整份复制恢复沿用该时间；指定消息取目标前一毫秒与复制开始时间的较早者，恢复从来源重算，未保存开始时间则不继承。原生、委派、翻译均在同编号用量合并前截断。at 仅表示创建时间；旧分叉缺少有效 until 只看历史，不继承来源费用，无时间点仅计本会话。继承委派只用 toolUseId 作键；查询不写账本。

- `updates.ts` 的 `RunUpdates` 处理进度、工具监控、文字截取、路线去重和提示存档。最后一个工具到终态时只执行一项：排空取消优先，其次压缩打断，最后追加打断。

delegate_send 追加的消息（steer 插话 / queue 排队 / 已结束续接）在子代理浮层以用户气泡开新轮显示，实时与刷新后一致。

- 服务端（后端无关，覆盖所有后端与跨机 remote）：`jobTypes.ts` 的 `QItem.visible` 标记用户可见项——`updates.ts` 的 `RunUpdates.append` 在 steer/queue 入队时、`tools.ts` 的 `toolSend` 在续接 `start(..., {userVisible:true})` 时都带 visible；原始首条、`RESTART_RESUME_PROMPT`、compact handoff/resume 不带。`job.ts` 的 `nextItem` 返回 `parts`（合并前原始项），`runTurns` 等换号迁移结束且通过 `beforeSend` 后，在首次调用后端前对每个 visible 项经 `onEvents` 发 `{type:'user', parent_tool_use_id, steer, message:{content:[{type:'text', text:原文}]}}`；相邻 steer 合并成一次后端调用但各发一条。已发 user 事件的追加如果因无会话暂停放回队首，`visible` 置为 false，恢复重发不再显示。`manager.onEvents` 同时推前端并由 `record.write` 落进 `<toolUseId>.jsonl`（user 条目保留 `steer`）。
- 首条 prompt 不进记录：前端从主会话 `mcp__cosyee__delegate` 的 tool_use input 取（`core.ts` `addSubagent` → `run.turn.userText`），记录回放时首轮 userText 保留页面值。
- 前端多轮：`SubagentRun.prevTurns` + `run.turn`（末轮）。live：委派子代理的 scoped 纯文本 user 事件把当前轮收尾进 `prevTurns` 并 `makeTurn(...,{steer})` 开新轮；history：子代理记录首条 user 文本开首轮，之后按 `steer` 开新轮，`buildSubagentHistory` 返回 `turn + prevTurns`（id `sub-<id>` / `sub-<id>-<i>`）。`withRecord`/`recordFuller` 按轮数合并；`MainApp` 调 `subagentHistoryFromHistory` 必须传 `running`，否则末轮被收尾成 done。浮层 `turns=[...prevTurns, turn]`，插话样式沿用 `mergeSteer`。

- **同号恢复**　简报优先取待发的最后一条插话。交后端时只把合并前最后一条记入 `deliveredSteer`，随在办任务快照保存；已显示的插话仍可恢复。该字段不进入 `followUps`，不触发重发；暂停或重启沿用，结束不再持久化，同一子会话新任务清空。
- **阈值换段首件**　有普通队首时暂缓窗口内已落盘、归属本会话的待发编号。首件实时复查引用，送达提交才签收实际带回的结果并保留未读；未覆盖、撤回、明确未投或无首件走普通通知。后到的结果不继承暂缓。信箱受理会在签收前触发补投；即时通知和补投按会话与消息编号共用在途标记，失败后清除标记并保留待发结果。
- **通知与未读**　`jobs.ts` 保留 `DelegateJobs` 入口，`notifications.ts` 的 `DelegateNotifications` 独占待投递、未读、收尾目标和本次收尾已签收编号。`persistence.ts` 通过只读视图取通知快照，另存结果全文。签收不向目标会话授权，新库不建授权表，旧表保留但不再读写。后台结束先入队并安排落盘，再通知 Manager；注入失败保留待投递，受理后 `ackNotification` 移出队列并登记未读，不删正文。`delegate_result` 读到指定结果末页才清未读；空正文仅零偏移算读完。未读引用和落盘失败的待重试正文不受 `MAX_JOBS` 淘汰。`sameSessionBrief` 按本会话归属和实时授权筛选，按子会话归组列角色、任务编号、目标、运行/排队/暂停状态及最近 steer；已签收且仍未读的终态结果须在结果库中能读到才给编号与字符数。缓存命中（含空串）必须同步处理，以免同轮关闭漏写。压缩后 `mainEngine` 为七种引擎注入本会话未读编号，不带正文、不重发通知。
- **交接时等待委派**　`DelegateJobs.beginWrapUp` 记录活跃委派，阻止新建、续跑和追加。原有本地、跨机、前台、后台和已排队的任务按原顺序自然执行。交接不向子代理插话、不发停止请求、不额外开轮。主会话暂停时若 CLI 关闭前台调用，原委派转后台继续同一轮。后续取消交接也能收到这项结果。
- **等待与取消**　`Manager` 依据真实委派列表变化和主轮安全点继续交接，无交接超时。整理期间也保持冻结，结束或取消由 `endWrapUp` 解除。等待期间取消不改变已经在跑的子代理。
- **结果汇总**　`handoffDigest` 合并待投通知、本次交接期间已签收但仍未读的结果，以及本轮前台委派输出。按结果编号去重，保留状态和改动文件，正文过长可用 `delegate_result` 读取全文。只有历史未读的空闲会话沿用原交接说明。确认新建后只签收仍待投的通知，取消和失败按原通道补投。

## 踩坑

- 普通 steer 有自己的等待与中断规则。交接不触发 steer 或远端 task.cancel，等待期间也不发收尾消息。

- 追加消息不显示 → 三条路径只写 `job.queue` 不发事件、前端单轮 → 本次改为下发时发 user 事件 + 前端多轮。
- 事件不能在 `append` 入队时发：queue 消息会显示在上一轮输出之前。
- job 被回收后续接 `create` 用的是 delegate_send 的 tool_use id，记录写到别的文件浮层读不到 → `DelegateIdRecord.toolUseId` 保存原 id，续接用 `rec?.toolUseId ?? toolUseId`。
