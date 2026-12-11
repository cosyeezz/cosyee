---
paths:
  - server/src/delegate/jobs.ts
  - server/src/delegate/record.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/ui/flow/SubagentOverlay.tsx
  - shared/src/view.ts
---

## 概要

delegate_send 追加的消息（steer 插话 / queue 排队 / 已结束续接）在子代理浮层以用户气泡开新轮显示，实时与刷新后一致。

- 服务端（后端无关，覆盖所有后端与跨机 remote）：`jobs.ts` 的 `QItem.visible` 标记用户可见项——`append` 的 steer/queue 入队、`toolSend` 续接 `start(..., {userVisible:true})` 带 visible；原始首条、`RESTART_RESUME_PROMPT`、compact handoff/resume 不带。`nextItem` 返回 `parts`（合并前原始项），`loop` 在构造 `backendPrompt` 前对每个 visible 项经 `onEvents` 发 `{type:'user', parent_tool_use_id, steer, message:{content:[{type:'text', text:原文}]}}`；相邻 steer 合并成一次后端调用但各发一条。`manager.onEvents` 同时推前端并由 `record.write` 落进 `<toolUseId>.jsonl`（user 条目保留 `steer`）。
- 首条 prompt 不进记录：前端从主会话 `mcp__cosyee__delegate` 的 tool_use input 取（`core.ts` `addSubagent` → `run.turn.userText`），记录回放时首轮 userText 保留页面值。
- 前端多轮：`SubagentRun.prevTurns` + `run.turn`（末轮）。live：委派子代理的 scoped 纯文本 user 事件把当前轮收尾进 `prevTurns` 并 `makeTurn(...,{steer})` 开新轮；history：子代理记录首条 user 文本开首轮，之后按 `steer` 开新轮，`buildSubagentHistory` 返回 `turn + prevTurns`（id `sub-<id>` / `sub-<id>-<i>`）。`withRecord`/`recordFuller` 按轮数合并；`MainApp` 调 `subagentHistoryFromHistory` 必须传 `running`，否则末轮被收尾成 done。浮层 `turns=[...prevTurns, turn]`，插话样式沿用 `mergeSteer`。

## 踩坑

- 追加消息不显示 → 三条路径只写 `job.queue` 不发事件、前端单轮 → 本次改为下发时发 user 事件 + 前端多轮。
- 事件不能在 `append` 入队时发：queue 消息会显示在上一轮输出之前。
- job 被回收后续接 `create` 用的是 delegate_send 的 tool_use id，记录写到别的文件浮层读不到 → `DelegateIdRecord.toolUseId` 保存原 id，续接用 `rec?.toolUseId ?? toolUseId`。
