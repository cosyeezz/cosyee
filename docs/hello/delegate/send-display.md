---
paths:
  - server/src/delegate/jobs.ts
  - server/src/delegate.test.ts
  - server/src/delegate/record.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/ui/flow/SubagentOverlay.tsx
  - shared/src/view.ts
---

## 概要

delegate_send 追加的消息（steer 插话 / queue 排队 / 已结束续接）在子代理浮层以用户气泡开新轮显示，实时与刷新后一致。

- 服务端（后端无关，覆盖所有后端与跨机 remote）：`jobs.ts` 的 `QItem.visible` 标记用户可见项——`append` 的 steer/queue 入队、`toolSend` 续接 `start(..., {userVisible:true})` 带 visible；原始首条、`RESTART_RESUME_PROMPT`、compact handoff/resume 不带。`nextItem` 返回 `parts`（合并前原始项），`loop` 在构造 `backendPrompt` 后、运行后端前对每个 visible 项经 `onEvents` 发 `{type:'user', parent_tool_use_id, steer, message:{content:[{type:'text', text:原文}]}}`；相邻 steer 合并成一次后端调用但各发一条。`manager.onEvents` 同时推前端并由 `record.write` 落进 `<toolUseId>.jsonl`（user 条目保留 `steer`）。
- 首条 prompt 不进记录：前端从主会话 `mcp__cosyee__delegate` 的 tool_use input 取（`core.ts` `addSubagent` → `run.turn.userText`），记录回放时首轮 userText 保留页面值。
- 前端多轮：`SubagentRun.prevTurns` + `run.turn`（末轮）。live：委派子代理的 scoped 纯文本 user 事件把当前轮收尾进 `prevTurns` 并 `makeTurn(...,{steer})` 开新轮；history：子代理记录首条 user 文本开首轮，之后按 `steer` 开新轮，`buildSubagentHistory` 返回 `turn + prevTurns`（id `sub-<id>` / `sub-<id>-<i>`）。`withRecord`/`recordFuller` 按轮数合并；`MainApp` 调 `subagentHistoryFromHistory` 必须传 `running`，否则末轮被收尾成 done。浮层 `turns=[...prevTurns, turn]`，插话样式沿用 `mergeSteer`。

- **交给新会话时催收尾**　`DelegateJobs.beginWrapUp` 按任务对象记录仍在运行或恢复的委派，阻止新建、续跑和追加。已建立后端会话的本地任务等所有工具结束，在微任务中复核后用现有插话通道发一次收尾要求。启动或恢复中的任务在首次实际下发提示时附带要求。已有队列顺序不动，已结束任务不续跑。真实下发才发 user 事件。已发的消息无法撤回。
- **取消与重试**　收尾插话不向用户队列塞占位。若后端返回 end_turn，任务已正常结束，无需恢复。只有后端确认被交接插话打断，才在原委派会话续一轮。下发前复核当前请求，已取消就恢复原任务一次，已重新发起就仅送新请求的收尾要求。原有追加仍按原顺序执行。
- **结果汇总**　`handoffDigest` 合并待投通知、本次交接期间已签收但仍未读的结果，以及本轮前台委派输出。按结果编号去重，保留状态和改动文件，正文过长可用 `delegate_result` 读取全文。只有历史未读的空闲会话沿用原交接说明。确认新建后只签收仍待投的通知，取消和失败按原通道补投。

## 踩坑

- 普通 steer 在工具长时间未结束时会超时打断。交接不能用这个计时器，也不能排空或强停工作中的工具。跨机 abort 会触发 task.cancel，远端只用原追加通道。

- 追加消息不显示 → 三条路径只写 `job.queue` 不发事件、前端单轮 → 本次改为下发时发 user 事件 + 前端多轮。
- 事件不能在 `append` 入队时发：queue 消息会显示在上一轮输出之前。
- job 被回收后续接 `create` 用的是 delegate_send 的 tool_use id，记录写到别的文件浮层读不到 → `DelegateIdRecord.toolUseId` 保存原 id，续接用 `rec?.toolUseId ?? toolUseId`。
