---
paths:
  - server/src/collab/sessionMsg.ts
  - server/src/collab/mailbox.ts
  - server/src/collab/db.ts
  - server/src/claude/runner.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
  - shared/src/peerHeader.ts
  - web/src/ui/flow/UserMessage.tsx
  - web/src/core/localMachine.ts
  - web/src/ui/sidebar/SessionRowMenu.tsx
---

# 会话间消息（session_send）

## 概要

会话 A 调 `mcp__cosyee__session_send` 把一段文字发给本机或其他机器上的会话 B，立即返回 `消息 id：<msgId>`，不等对方处理。

- **工具注册**：`server/src/claude/runner.ts` 的 cosyee MCP `extra` 通道（与 `request_compaction` 同结构、`anthropic/alwaysLoad`），回调 `RunnerInit.sessionSend` 由 `Manager.createRunner` 注入，发送方 sessionId 用闭包 `this.sessionId`。只有 Runner 跑的会话（主会话、跨机执行方会话）有这个工具；委派子代理（delegate 后端）不挂 cosyee MCP，`DELEGATE_TOOL_NAMES` 里也没有它。`toolLoad.ts` always-load 名单与 `context.ts` 的 `COSYEE_DEFS` 同步加入。
- **发送**（`SessionMessenger.send`，`server/src/collab/sessionMsg.ts`）：同步校验（session_id、message、mode、发给自己、本机目标不存在、未知机器）失败直接返回 isError 文本，不进信箱。通过后生成 msgId（UUID，同时作为邮件 id 和 task_id），本机走 `Mailbox.receiveLocal`（与远端收件同一个 `mail_in INSERT OR IGNORE`），跨机走 `Mailbox.enqueue(..., fixedId)` 进 `mail_out`。写盘成功才返回。
- **邮件类型**：`session.msg`（msgId、fromSession、fromMachine、fromTitle、toSession、text、mode）与失败回执 `session.msg.failed`（msgId、toSession、reason、fromSession）。
- **接收**（`handleMsg`）：先写 `collab.db` 的 `local_turn`（msg_id 主键，历史接口经 `peerMsgIdsOf` 合并它标 fromPeer），再调 `Manager.deliverSessionMessage` → `sendInternal(toId, cwd, 正文+来源行, config, { isNew:false, msgId, mode: steer→next / queue→later, source:'peer' })`。投递抛错时处理器返回 `'retry'`，信箱保留未处理，30s 后或下次分发/启动时重试；目标不存在为永久失败。
- **失败通知**：本机来源直接给发送方会话以 `next`、`source:'system'` 插入 `⟦会话间消息送达失败｜…⟧`；跨机来源回发 `session.msg.failed`，来源机器收到后同样插入。发件箱 404 / 400（对端版本过旧，400 是有信箱但不认识 session.msg 的旧版）由 `onDeliveryFailed` 生成失败通知。发送方会话也不在时只记日志。
- **来源行**：`shared/src/peerHeader.ts` 的 `buildSessionMsgFooter` / `parseSessionMsgFooter`，格式 `⟦会话间消息｜来自会话「标题」｜machine: X｜sessionId: Y⟧` 放在正文末尾；标题去换行和 `⟧`、截断 80 字，为空时省略「来自会话」段。
- **前端**：`UserMessage` 解析末尾来源行，用跨机气泡样式显示来源会话标题、机器（等于本机名时显示「本机」，本机名由 `core/localMachine.ts` 问一次 `/api/collab/info`）、sessionId 前 8 位（悬停 title 给完整值），正文去掉来源行；实时与历史都按文本解析，不依赖会话级 peer。侧栏行菜单有「复制会话 ID」。

## 踩坑

- 业务幂等靠三层：`mail_in` 主键去重网络/本机重复入箱；`Manager.deliveredSessionMsgs`（进程内）加 queueStore / runner 排队项按 msgId 查重，防临时失败重试与重分发产生重复轮次。进程在 `sendInternal` 之后、`markMailInProcessed` 之前被杀的窄窗口里，重启后若该消息已离开 queueStore，仍可能重投一次。
- 发给有信箱但没有 session.msg 的旧版对端：对端信封校验返回 400，原先只有 404 算永久失败，400 被当临时错误无限重试，发送方永远收不到失败通知 → 发件箱把 400 也标永久失败（`MAIL_REJECTED_ERROR`）。

## 关键变更

- 新做一个工具，不扩展 `delegate_send`：会话 id 是 UUID 形状，会被 `jobs.ts` 的 `LEGACY_CONV_RE`（:345，:2001 处使用）当成旧版 agy 会话 id 解析。
- 默认 `steer`（并入对方当前这一轮）：主要用途是纠正或补充对方手上的任务；交给对方独立的事用 `queue`。
- 经信箱保证送达：对端离线一直退避重试，不算失败、不设超时；只有 404 / 400 和接收方永久失败才通知发送方。
- 不写会话级来源（不 `peers.set`、不 `peerSessions.add`）：一个会话可能收到多个来源的消息，来源只跟着单条消息走；Pins 的 isPeer 因此不受影响。
- 跨机执行方会话不特殊处理。已知并接受的边角：若会话间消息那一轮失败，而其后正排着一条跨机追问，`CollabExecutor` 会把这次失败记到该追问上。
