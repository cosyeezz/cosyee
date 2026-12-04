---
paths:
  - server/src/collab/
  - server/src/delegate/remote.ts
  - server/src/delegate/jobs.ts
  - server/src/claude/manager.ts
  - server/src/claude/runner.ts
  - server/src/sessions.ts
  - server/src/pins.ts
  - server/src/http.ts
  - shared/src/peerHeader.ts
  - server/src/workspaces.ts
  - server/src/paths.ts
  - web/src/ui/collab/
---

# 跨机协作信箱

## 概要

跨机委派（A 委派 B）的控制与结果通道由持久化信箱承载，不再依赖长连 WS 存活；WS 仅保留为尽力而为的实时进度流。

- **持久化层**（`server/src/collab/db.ts`）：惰性加载 `node:sqlite`，库文件 `<stateDir>/collab.db`（WAL），包含 `mail_out`、`mail_in`、`collab_task`、`collab_turn`、`local_turn`（会话间消息落到接收方的轮次，供历史标 fromPeer）五张表。
- **信箱核心**（`server/src/collab/mailbox.ts`）：
  - 发件箱按对端机器一条 FIFO 串行 `POST /api/collab/mail`，保证 `task.new → task.append → task.cancel` 不乱序；失败按 `1/2/5/15/30/60s` 封顶无限退避；`CollabPeers.onPeerOnline` 上线回调和启动时立即冲刷；对方回 404 标永久失败并报错「对方版本过旧，不支持跨机信箱」；回 400（信封校验不过，多半是旧版不认识新邮件类型）也标永久失败，报「对方拒收（HTTP 400）…」。
  - 收件箱按 `POST /api/collab/mail` 校验来源 IP（tailnet 或本机回环，且匹配 `from` 机器在 `CollabPeers` 解析出的 IP，未命中/不匹配强制刷新一次，否则 403），`INSERT OR IGNORE` 写盘成功才回 200（重复带 `dup: true`），再串行异步分发；启动时重分发 `processed_at` 为空的邮件。
  - `/api/collab/info` 暴露 `mailbox: 1` 能力标记。
  - 处理器可返回 `'retry'` 表示临时失败：邮件保持未处理，30s 后（`redispatchMs`）或下次分发 / 启动时重试。`receiveLocal` 让本机发给本机的邮件走同一套入箱去重；`enqueue` 可传固定邮件 id。
  - 会话间消息类型 `session.msg` / `session.msg.failed` 由 `server/src/collab/sessionMsg.ts` 处理，404 / 400 永久失败经 `onDeliveryFailed` 给发送方会话插入失败通知，见 session-send.md。
- **B 侧执行器**（`server/src/collab/executor.ts`）：消费 `task.new` / `task.append` / `task.cancel`；消息正文直传不拼信封头；调用 `Manager.startPeerTurn`（内部以 `source: 'peer'` 发出 `cosyee_user`） / `cancelPeerTurn` 并挂 `setPeerTurnListener`（只对 peer 会话触发）；角色说明由 `Runner` 通过 `--append-system-prompt` 注入（`peerPrompt` 不一致且进程空闲时自动重建）；历史接口由 `collab_turn.msg_id` 经 `peerMsgIds` 标记跨机轮次（前端 `Turn.fromPeer` + 会话 `peer` 渲染跨机气泡，旧消息仍用 `parsePeerHeader` 兼容）；轮结束从 `sessions.detail(..., { full: true })` 取 `lastReplyFull`、用 `ClaudeUsageAdapter` 汇总用量并回发 `task.result`；启动扫描补发已空闲 `running` 轮的结果并调用 `deliverPeerQueue` 补投 `queued` 轮。
- **A 侧远端后端与恢复**（`server/src/delegate/remote.ts`、`server/src/delegate/jobs.ts`）：新任务先查对方 `mailbox` 能力（离线不阻断入箱，推「等待送达」），写 `collab_task`/`collab_turn` 并入箱等待 `task.result`；收到 `task.status` 后 `onSession` 并尽力而为 WS 订阅按 `msgId` 过滤进度；`jobs.ts` 重启时若 `collab_task` 有未消费任务则以 `attach: true` 恢复为运行中而不重发信，无记录旧任务仍标中断；远端任务不设硬超时。
- **协同工作空间**（`StateStore.collabWorkspace`，`server/src/workspaces.ts`）：B 侧新建协同会话的 cwd。设置里指定且目录存在就用它；否则用 `defaultCollabWorkspace()`（`server/src/paths.ts`，即 `<cosyeeHome>/collab-workspace`，按需创建），创建失败才回落用户主目录。
- **置顶豁免**（`server/src/pins.ts`）：`Pins` 注入 `isPeer`，`onStatus` / `autoPin` / `kind` 对 peer 会话跳过自动置顶（含历史 `autoPinned` 立即失效），手动置顶不受影响。

## 踩坑

- 接收端必须「写盘成功再回 200」，且业务处理器按 `(task_id, turn)` 再次幂等去重：`mail_in` 主键防网络重试重复，业务去重防进程在分发中途崩溃重启后重分发产生重复会话或重复轮次。
- A 重启恢复 `attach` 时，对端 B 可能正离线导致 `remoteAgentsProvider` 里查不到该机器；`resumeInterruptedJob` 需按 `collab_task.peer` 补齐 `job.agent.remote` 并直接路由到 `remote` 后端，否则会错误落回本地后端或标中断。
- B 侧 `recoverInterrupted` 重启续跑会发出新的 `msgId`，不能仅按原始 `msgId` 匹配轮结束；会话内同时最多一轮 `running`，轮结束统一归给当前 `running` 轮即可兼容续跑。

## 关键变更

- 用 HTTP 信箱 + SQLite 替代原 WS 直发任务与 10 分钟重连预算 / detail 兜底，使 A/B 任意一方离线或重启都不丢任务与结果；跨机委派改为正文直传 + `--append-system-prompt` 注入角色说明 + 实时 `cosyee_user.source='peer'` / 历史 `peerMsgIds` 结构化标记，避免污染自动标题与重复信封头，`shared/src/peerHeader.ts` 仅保留 `parsePeerHeader` 兼容旧消息。
