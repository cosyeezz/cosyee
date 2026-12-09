---
paths:
  - web/src/app/useSessionStream.ts
  - web/src/core/api.ts
  - web/src/app/MainApp.tsx
  - web/src/ui/flow/FlowSkeleton.tsx
  - server/src/server.ts
  - server/src/http.ts
---

## 概要

- 打开会话：`useSessionStream` 先 `socket.on` 挂监听（未载入时 event/replay/status 排队），再 `socket.send` subscribe，同时 `loadHistory` 调 `api.history` 拉首页；finally 置 `loading=false`。
- 骨架：`MainApp` 以 `view.loading` 驱动 `useFlowSkeleton`，phase 只由 loading 推导；`FlowSkeleton.tsx`。
- 预取：`selectSession` 点击即 `api.prefetchHistory`，单次消费、15s TTL，点当前会话不预取（`api.ts`）。
- WS：`Socket.connect` 只在 onclose 后指数退避重连，`onReconnect` 触发 `loadHistory(quiet)` 后台补拉；服务端 `HEARTBEAT_MS=30_000` 每 30s ping，上轮无 pong 即 terminate（`server.ts`）。
- 客户端 `req` 是裸 fetch，没有超时；也没有应用层心跳。

## 踩坑

- 手机锁屏 / 切后台回来打开会话，骨架屏久不消失 → 初判是 history 请求悬挂（req 无超时）且 WS 无应用层心跳，但未在手机复现；实测 `/history` 6.7ms，怀疑手机走中继加首屏排版开销 → 落地修复为点击即预取历史首页，数据常早于骨架出现（3c53401）。请求超时与应用层心跳至今未加。
- 断线重连白屏 / 少一轮：自动续轮 replay 不带 cosyee_user，被 `applyReplay` 丢掉最后一轮（`reducer.ts`）→ 重连后台补拉历史、空历史报错、只重开最后一轮（1d86cc0）。

- Skill 面板发起阶段（如结构检查「重新检查」）后右栏显示「加载会话失败：会话不存在」→ 右栏按已有会话打开（`fresh: false`）先拉历史，CLI 进程已起但会话 jsonl 还没写出来，`historyVersioned` 抛 404 → `GET /api/sessions/:id/history` 遇 404 且 `manager.hasLiveRunner(id)` 时返回 `{ entries: [] }`，内容随 WS 实时事件到达。

## 关键变更

- 3c53401：预取放在 `selectSession`，不等渲染提交与订阅 effect，模拟手机点击到内容 1670ms → 909ms。
- a676f4e：历史首页只取一页，是 `loadHistory` 分页的基础。
