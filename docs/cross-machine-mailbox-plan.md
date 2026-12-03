# 跨机协作信箱方案

## 目标

A 委派 B 的全过程不再依赖「A 进程一直在线、WS 一直连着」：
- A 或 B 任意一方重启、离线一段时间，任务、追加、取消、结果都不丢，对方回来后自动送达；
- 接收方按邮件 id 和（任务, 轮次）双重去重，重复投递只处理一次；
- 正常情况下实时（写库后立即投递，局域网亚秒级）；
- 界面：跨机会话归入「跨机协作」一组并固定在侧栏最下方；来自其它机器的用户消息用跨机样式显示。

已定：邮件走 HTTP POST + 确认，进度仍走现有 WS（尽力而为，丢了不影响结果）；A 侧不设硬超时；对方没有信箱能力直接报错，不兼容旧机制；接收方校验发件机器的 Tailscale IP；不把 A 的只读/工具限制传给 B。

## 一、信箱核心（每台服务端都有）

新模块 `server/src/collab/`：

- `db.ts`：`node:sqlite`（沿用 `server/src/browser/history.ts:25-41` 的 createRequire 惰性加载），库文件 `<stateDir>/collab.db`（stateDir 取 `StateStore.dir`，`server/src/workspaces.ts:1029`），WAL 模式，启动建表。
- 表：
  - `mail_out`：`id` PK（uuid）、`peer`、`type`、`task_id`、`turn`、`payload` JSON、`created_at`、`attempts`、`next_at`、`acked_at`、`last_error`
  - `mail_in`：`id` PK、`peer`、`type`、`task_id`、`turn`、`payload`、`received_at`、`processed_at`、`error`
  - `collab_task`：`task_id` PK、`role`（out=我是发起方 / in=我是执行方）、`peer`、`session_id`（B 侧会话 id）、`origin` JSON、`state`、`created_at`、`updated_at`
  - `collab_turn`：PK(`task_id`,`turn`)、`msg_id`（B 侧该轮用户消息 id）、`state`（sent/queued/running/done/error/cancelled）、`result_id`（A 侧）、`updated_at`
- `mailbox.ts`：
  - `enqueue(peer, type, taskId, turn, payload)`：同一事务写 `mail_out`，立即触发投递。
  - 投递 worker：按「每台对方机器一条 FIFO」顺序发送，保证同一任务 新任务→追加→取消 不乱序；失败退避 1/2/5/15/30/60 秒，60 秒封顶，无限重试直到确认；`CollabPeers` 增加「机器上线」回调（`server/src/collab/peers.ts:109-130` 刷新时对比新旧在线集合），上线时立即冲刷该机器的发件箱；启动时冲刷所有未确认邮件。
  - 对方返回 404（没有信箱接口）→ 该邮件标失败，对应任务直接报错「对方版本过旧，不支持跨机信箱」。
  - 接收：`POST /api/collab/mail`（加在 `server/src/http.ts:1742` 的 `collabRoutes`）。先校验：来源 IP 是 tailnet 地址（`security.ts:38` `isTailscaleAddr`）且等于 `from` 机器名在 `CollabPeers` 里解析出的 IP（缓存未命中强制刷新一次）；校验失败 403。通过后 `INSERT OR IGNORE` 写 `mail_in`，**写盘成功才回 200**（重复邮件也回 200，带 `dup:true`），然后异步分发。
  - 分发：按类型调用处理器，成功写 `processed_at`；启动时重新分发所有 `processed_at` 为空的邮件。处理器本身按（任务, 轮次）幂等，重复分发无副作用。
- `/api/collab/info` 增加 `mailbox: 1`（`http.ts:1743-1751`、`shared/src/protocol.ts:101-111`）；A 发新任务前检查，没有就直接报错。

邮件类型：

| 方向 | 类型 | payload | 接收方去重 |
|---|---|---|---|
| A→B | `task.new` | prompt、origin{machine, sessionId, title}、turn=1 | task_id 已存在则忽略 |
| A→B | `task.append` | text、turn=n | (task_id, turn) 已存在则忽略 |
| A→B | `task.cancel` | turn | 该轮已结束则忽略 |
| B→A | `task.status` | turn、state(queued/running)、sessionId、msgId | 状态只进不退 |
| B→A | `task.result` | turn、status(done/error/cancelled)、text、usage、sessionId | 该轮已有结果则忽略 |

## 二、B 侧（执行方）

新模块 `server/src/collab/executor.ts`，由 server.ts 注入 Manager：

- `task.new`：生成 B 会话 id（uuid）；cwd = `store.collabWorkspace()`（`workspaces.ts:1090`）；config = `state.defaults`；先写 `collab_task`/`collab_turn` 再发送；任务文本由 B 拼跨机说明头（格式不变，见第五节）；发送后回 `task.status`。
- `task.append`：同一会话排队发送（mode `later`），新轮 msgId 记入 `collab_turn`。
- `task.cancel`：该轮仍排队 → 撤回排队；正在执行 → 中断；之后照常产出 `task.result(status=cancelled)`。
- Manager 新增公开方法（内部复用私有的 `sendInternal`，`manager.ts:1583`，设置 peer 同 `manager.ts:1573`）：
  - `startPeerTurn({ sessionId, cwd, config, text, msgId, peer, isNew })`
  - `cancelPeerTurn(sessionId, msgId)`：内部走 `queueCancel`（`manager.ts:1802`）或 `runner.interrupt()`（`runner.ts:1987`）
  - 轮次事件钩子 `onPeerTurn(sessionId, { kind: 'start', msgId } | { kind: 'end', info })`：开始取自 `cosyee_user.id`（`runner.ts:1340-1348`、`1507-1525`）；结束挂在 `onRunnerTurnEnd`（`manager.ts:1947`）。只对 peer 会话触发。
- 轮结束 → 读 `sessions.detail(id, cwd, { full: true })` 的 `lastReplyFull`（`sessions.ts:691`），usage 从该轮 `result` 事件累计（复用 `ClaudeUsageAdapter`，`delegate/usage/claudeUsage.ts:50`），写入 `task.result` 发回 A。
- 轮与消息对应：会话内同时最多一轮 running；轮结束归给当前 running 的那一轮。这样 B 重启后由现有 `recoverInterrupted`（`manager.ts:3910`）用续接文案自动接着跑的那一轮，结束时也能正确归属。
- B 启动扫描：
  - running 的轮：会话在 inflight 续跑列表里 → 等它结束；不在且会话已空闲 → 取最后回复补发结果（续跑失败的标 error）。
  - queued 的轮：主动触发补投持久化队列（`deliverRecoveredQueue`，`manager.ts:3855`，现在只在订阅时触发）。
- 跨机会话不自动置顶：`Pins` 增加 `isPeer` 选项（`server.ts:229` 传入 `id => !!store.getSessionPeer(id)`），`onStatus`/`autoPin`/`kind`（`pins.ts:56-122`）对 peer 会话跳过自动置顶；手动置顶不受影响，历史自动置顶立即失效。

## 三、A 侧（发起方）

重写 `server/src/delegate/remote.ts` 的 `RemoteBackend.run`，对 jobs 的接口不变：

- `BackendRunOptions` 增加 `taskId`（= conversation_id，`jobs.ts:2695` 组装处传入）。
- 新任务：检查对方 `mailbox` 能力 → 写 `collab_task(role=out)` 与第 1 轮 → `task.new` 入发件箱 → 等待结果。
- `delegate_send` 续接：轮次 +1，`task.append` 入发件箱 → 等待结果。
- 等待结果：先查库（结果可能已到），否则挂内存等待器；收到 `task.result` 即 resolve 成 `BackendResult`（`backend.ts:60-70`）。之后由 jobs 现有收尾（`endGen` → `storeResult` → `notify`，`jobs.ts:3249-3424`）生成 result_id 并通知主会话，不改。
- `task.status` 到达 → `onSession(sessionId, machine)`；进度：拿到 B 的会话 id 后用现有 WS 订阅加 `ClaudeStreamTranslator` 推卡片进度（尽力而为，断了只影响进度），按 msgId 过滤本轮。
- 取消（signal abort，`delegate_stop`/steer 都走这里）：`task.cancel` 入发件箱，立即按现在的语义 reject「已取消」；之后迟到的 cancelled 结果按去重忽略。
- 删除：10 分钟重连预算、detail 兜底取结果、WS 发送任务（`remote.ts:39-46`、`240-292`、`465-478`）。
- 卡片状态：对方离线且邮件未送达时，进度显示「等待送达 <机器名>」。

A 重启（`jobs.ts:1320-1325`、`1349-1354` 的 remote 特判）：
- `collab_task` 里有未出结果的轮 → 恢复 job 为运行中，以「只等待不发信」模式重新进入 `RemoteBackend.run`（新增 `attach` 选项），结果到达后照常通知主会话。
- 没有 `collab_task` 记录（旧任务）→ 保持现在的标中断。
- 更新 `jobs.remote.test.ts:295` 对应用例。

## 四、共享：跨机说明头

新文件 `shared/src/peerHeader.ts`：`formatPeerHeader(origin, prompt)` 与 `parsePeerHeader(text) → { machine, title, body } | null`，格式保持现状：

```
⟦跨机协同｜来自 <machine>｜会话「<title>」⟧
以下是 <machine> 上的 agent 发来的委派任务……请在结尾给出完整结论。
---
<prompt>
```

解析只认固定前 3 行（正文里有 `---` 不受影响）。B 用它拼说明头，前端用它识别。这个文件在派发实现前由我先写好，前后端两路共用。

## 五、界面

侧栏（`web/src/ui/sidebar/`）：
- 删掉按「来源机器 · 来源会话」建虚拟组的 `groupByPeer`（`sidebarUtil.ts:47-85`）；所有带 `peer` 的会话归入一个「跨机协作」组，排在所有工作空间之后（`Sidebar.tsx:110` 改为 `[...wsGroups, collabGroup]`）。组头用跨机图标（`swap-h`），悬停显示协作目录路径；组没有会话时不显示。
- `collabDir` 已在 `MainApp.tsx:608` 有，传给 Sidebar。协作目录如果同时也是普通工作空间，非跨机会话仍留在原组。
- 行副标题：跨机会话显示「⇄ <机器名>」替代工作空间名（`SessionRow.tsx:30-31`）；置顶区里的跨机会话同样显示。
- 同步改 `Sidebar.test.tsx:190-234`、`sidebarUtil.test.ts:49-90`。

会话视图（`web/src/ui/flow/UserMessage.tsx`）：
- `parsePeerHeader` 命中 → 不显示说明头；气泡加 `cz-flow__bubble--peer` 变体：左侧跨机图标、顶部小字「来自 <机器> · 会话「<标题>」」、底色与描边用强调色的浅混色（只引用 token 变量，`tokens.css` 不新增）；正文、折叠、分叉等其余交互与普通消息一致。
- 按消息逐条识别，同一会话里来自不同机器的消息各自标注。
- 补 `UserMessage.test.tsx` 用例；明暗两套主题截图验收。

## 六、实施与验收

- 在独立 git worktree 开发（主工作区 `manager.ts`、`http.ts` 等有别的未提交改动，避免混提）。合并回 main 时如果这些文件仍有未提交改动、和本次冲突，先问你。
- 分两路并行实现、文件不交叉：服务端（第一～三节）、前端（第五节）；第四节由我先写。
- 单测：信箱（重复投递去重、乱序与重试、对方 404、重开库后续投、IP 校验）、执行器（新任务/追加/取消/轮结束取回复/启动扫描）、RemoteBackend（新任务/续接/取消/attach/对方无信箱报错）、jobs 重启恢复、Pins 跳过 peer、侧栏分组、跨机消息气泡。
- 全量 `npm test` 与类型检查通过后提交、推送、发版。
- 双机实测（本机 ↔ Mac，两台都升级后）：正常委派；执行中重启 A，结果在 A 回来后送达；执行中重启 B，任务续跑后结果送达；B 离线时派任务，B 上线后自动执行；取消与追加；侧栏分组与消息样式截图。Mac 如需手动升级，到时找你。
- 知识库：新建 `docs/hello/collab/`（index + mailbox 叶子），更新第一层索引。
- 旧方案文档 `docs/cross-machine-delegate-plan.md` 在开头注明传输层已被本方案替代。
