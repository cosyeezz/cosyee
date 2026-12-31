---
paths:
  - server/src/collab/
  - server/src/delegate/remote.ts
  - server/src/delegate/turn.ts
  - server/src/delegate/resume.ts
  - server/src/delegate/jobs.ts
  - server/src/claude/manager.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/adapters/claude/session.ts
  - server/src/session/transcripts.ts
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

- **持久化层**（`server/src/collab/db.ts`）：惰性加载 `node:sqlite`，库文件 `<stateDir>/collab.db`（WAL），包含 `mail_out`、`mail_in`、`collab_task`、`collab_turn`、`early_cancel`、`local_turn`（会话间消息落到接收方的轮次，供历史标 fromPeer）六张表。
- **信箱核心**（`server/src/collab/mailbox.ts`）：
  - `collab.mailbox.redispatch` 只排最近一次收件重试，停机注销。`collab.mailbox.retry` 按对端排程发件重试。两项均为关键任务。`CollabPeers` 启动时立即发现对端，随后由 `collab.peers.refresh` 每 30 秒刷新。
  - 发件箱按对端机器一条 FIFO 串行 `POST /api/collab/mail`，保证 `task.new → task.append → task.cancel` 不乱序；失败按 `1/2/5/15/30/60s` 封顶无限退避；`CollabPeers.onPeerOnline` 上线回调和启动时立即冲刷；对方回 404 标永久失败并报错「对方版本过旧，不支持跨机信箱」；回 400（信封校验不过，多半是旧版不认识新邮件类型）也标永久失败，报「对方拒收（HTTP 400）…」；回 413 同样标永久失败，报「邮件体积超限（HTTP 413）」，队列继续投后面的邮件。`enqueue` 按序列化后的信封字节数对照 `MAIL_MAX_BODY_BYTES`（8 MiB，与对端请求体上限同值）预检，超限的邮件入队即失败并通知 `failedListeners`，不会堵住队首。
  - 收件箱按 `POST /api/collab/mail` 校验来源 IP（tailnet 或本机回环，且匹配 `from` 机器在 `CollabPeers` 解析出的 IP，未命中/不匹配强制刷新一次，否则 403）。`task.*` 和 `session.msg` 直接用本次 IP 校验命中的规范机器名入箱，不再解析别名；规范名与本机同名则登记永久失败，不分发。`INSERT OR IGNORE` 写盘成功才回 200（重复带 `dup: true`），再串行异步分发；启动时重分发 `processed_at` 为空的邮件。
  - `/api/collab/info` 暴露 `mailbox: 1` 与 `vault: 1` 能力标记（`CollabPeer` 同步透传 `vault?: 1`）。
  - `vault.*` 邮件（`vault.change`、`vault.key.request`、`vault.key.grant`）：`POST /api/collab/mail` 在 `verifyMailSource` 之后额外做 tailscale whois 核对（不通过回 403）；发件箱超过 7 天直接 `markMailOutFailed`（由 GitHub 兜底）；禁止本机自投。
  - 处理器正常返回或返回 `{error}`（永久失败）才写 `processed_at`。异常、写确认失败及任务信返回 `retry` 时保留来信，按 `1/2/5/15/30/60s` 封顶退避；同 `task_id` 后信不得越过队头，其他任务继续。按入箱 `rowid` 分页扫描，跳过暂扣信不读正文；重启从未处理记录重试，不持久化等待时间。非任务信主动返回 `retry` 仍按 `redispatchMs`（默认 30s）或下次分发重试。`receiveLocal` 让本机发给本机的邮件走同一套入箱去重；`enqueue` 可传固定邮件 id。
  - 会话间消息类型 `session.msg` / `session.msg.failed` 由 `server/src/collab/sessionMsg.ts` 处理，404 / 400 永久失败经 `onDeliveryFailed` 给发送方会话插入失败通知，见 session-send.md。
- **B 侧执行器**（`server/src/collab/executor.ts`）：消费 `task.new` / `task.append` / `task.cancel`；消息正文直传不拼信封头；调用 `Manager.entries.peer`（内部以 `source: 'peer'` 发出 `cosyee_user`） / `cancelPeerTurn` 并挂 `setPeerTurnListener`（只对 peer 会话触发）；角色说明由 `engine/host/appResources.ts` 经 `assembleMainPrompt` 注入 `--append-system-prompt`（`peerPrompt` 不一致且进程空闲时自动重建）；历史接口由 `collab_turn.msg_id` 经 `peerMsgIds` 标记跨机轮次（前端 `Turn.fromPeer` + 会话 `peer` 渲染跨机气泡，旧消息仍用 `parsePeerHeader` 兼容）；轮结束从 `sessions.detail(..., { full: true })` 取 `lastReplyFull`、用 `ClaudeUsageAdapter` 汇总用量并回发 `task.result`；启动扫描补发已空闲 `running` 轮的结果并调用 `deliverPeerQueue` 补投 `queued` 轮。
- **执行方目录**：`task.new` 的 payload 带 `cwd` 时按它建执行方会话并写进 `collab_task.cwd`；不带则用协同工作空间。新建执行方会话（`isNew: true`）后若 `cwd` 不是协作工作空间，`CollabExecutor` 调用注入的 `onSessionCreated(sessionId, cwd)`（与 独立会话新建 同一套回调）将目录加入工作空间并刷新侧栏，保证指定目录的执行方会话在侧栏可见。`task.append` 首次处理和断电补受理都优先使用来信 `payload.cwd`，未指定则沿用 `task.cwd`，再缺省才用协作工作空间。来信显式目录及非默认任务目录均预检；默认目录缺了留给启动阶段报真实错误。显式目录在建立时和后续轮不可用都按本轮 `task.result` 永久失败回执（`工作目录不可用：…`），不悄悄换目录。
- **A 侧远端后端与恢复**（`server/src/delegate/remote.ts`、`server/src/delegate/jobs.ts`）：新任务先查对方 `mailbox` 能力（离线不阻断入箱，推「等待送达」），写 `collab_task`/`collab_turn` 并入箱等待 `task.result`；收到 `task.status` 后 `onSession` 并尽力而为 WS 订阅按 `msgId` 过滤进度；远端任务不设硬超时。排空、强制排空和关服只断开本地等待，重启可 `attach` 原轮；主动停止或 steer 打断则尝试发 `task.cancel`，不代表对端已停。
- **跨机续聊与追加**　信箱 `task_id` 用子会话号，不等于每代工作 `taskId`。`turn.ts` 先把待发输入的 `mailId` 刷入委派快照（合并插话共用），再写本地发件箱，入箱回调后才标交付。恢复有 `pendingInitial` 或队首邮件号时不直接接旧轮：按同号查发件箱，已入箱须核对任务、对端、最新轮次和信种后接回，未入箱才投递，不能把旧结果当新指令的回答。两库不是一个事务，同号接回不保证业务恰好执行一次。
- **delegate 的 cwd**：`delegate` 工具新增 `cwd`（仅新任务可传，续聊带 cwd 直接报错）。本机后端要求目录存在；跨机委派的显式目录也先经 `normalizeDir` 规范化，再交对端检查是否存在。`jobs.ts` 用 `job.cwdExplicit` 标记调用方显式指定，只有它为 true 时 `RemoteBackend` 才把 `cwd` 放进 `task.new`；不指定时对端用协作工作空间。`cwd` / `cwdExplicit` 随 job 持久化，重启恢复时保留。
- **本机作为委派目标**：delegate 的 agent 填本机机器名时，在本机新建完整执行方会话（侧栏可见，与远端执行方同一套逻辑）。`CollabPeers.selfPeer()` 给出本机条目（name=`selfName()`，agent 撞本地代理名时加 `remote-` 前缀，url=本服务回环 `http://127.0.0.1:<actualPort>`，由 server.ts 经 `selfUrl` 注入），`resolve()` 可能先命中同名远端代理，所以本机进度订阅直接取 `selfPeer()`； `list()` / `/api/collab/peers` / 协同面板仍只列远端；`setRemoteAgentsProvider` 在远端机器后追加本机代理，`resolveAgent` 在名字不匹配时也按 `remote.machine` 匹配。`Mailbox.deliverOne` 对 `isSelfPeer(row.peer)` 的邮件直接 `receiveLocal` 并按 acked 处理，不走 HTTP / 来源 IP 校验。`RemoteBackend` 对本机跳过 mailbox 能力探测；进度 WS 照常连回环地址（若服务启用 authToken 则握手被拒，仅少实时进度，结果仍走信箱）；本机目标不显示「等待送达」。前端 peer.machine 等于本机名（`/api/collab/info`，`core/localMachine.ts` 的 `machineLabel`）时气泡、侧栏行、协同面板、委派卡片显示「本机」。
- **同库主键冲突与派生 id**：本机委派本机时 A 侧（`RemoteBackend` 写 role='out'）与 B 侧（`CollabExecutor` 写 role='in'）共用同一个 collab.db，而 `collab_task` 主键只有 `task_id`、`collab_turn` 主键 `(task_id, turn)`，不分 role。`receiveLocal` 直接以 `selfName()` 入箱，不走发现解析。执行器按落库的完整机器名判断自投，只对本机的 `task.new`、`task.append`、`task.cancel` 在库内使用派生 id `${taskId}#local`（`toInId` / `toWireId` 成对集中在 executor.ts），所有读写、去重、启动恢复扫描都用派生 id，回发 `task.status` / `task.result` 时还原为原 task_id；远端来源行为不变。不迁移表结构。
- **协同工作空间**（`StateStore.collabWorkspace`，`server/src/workspaces.ts`）：B 侧新建协同会话的 cwd。设置里指定且目录存在就用它；否则用 `defaultCollabWorkspace()`（`server/src/paths.ts`，即 `<cosyeeHome>/collab-workspace`，按需创建），创建失败才回落用户主目录。协作工作空间**不加入**工作空间列表（`onSessionCreated` 按 `pathKey(normalizeDir(...))` 跳过 `workspaces.add`，只标记会话目录变化），避免成为新建会话默认目录；前端 `MainApp` 将协作目录内全部会话纳入 `allSessions`，侧栏「跨机协作」虚拟组（`sidebarUtil.ts` 的 `isCollabSession` / `collabGroup`）收纳 `s.peer` 或 `cwd` 在协作目录的全部会话（常驻显示，没有会话也有空组头，搜索无匹配时隐藏），工作空间分组同步排除它们避免重复。
- **置顶豁免**（`server/src/pins.ts`）：`Pins` 注入 `isPeer`，`onStatus` / `autoPin` / `kind` 对 peer 会话跳过自动置顶（含历史 `autoPinned` 立即失效），手动置顶不受影响。`entries.peer` 记录跨机来源时通知置顶变化；客户端 `send.peer` 不能写来源或撤销自动置顶。

## 踩坑

- 接收端必须「写盘成功再回 200」，且业务处理器按 `(task_id, turn)` 再次幂等去重：`mail_in` 主键防网络重试重复，业务去重防进程在分发中途崩溃重启后重分发产生重复会话或重复轮次。
- 任务归属只认校验过的信封 `from`（入库 `mail_in.peer`），不信正文 `origin.machine`。远端任务来信入箱时用 `CollabPeers.resolve` 固定机器名（信封别名撞本机名仍取远端机器名；解析后仍与本机同名则登记永久失败），后续只去首尾空白、忽略大小写；不再解析库内名称（包括旧任务），也不按点号截断。`server.ts` 把 `peer.name` 写入 `remote.machine`，`appToolsDelegate.ts` 以它路由，发起侧不存代理名。目标离线时同名代理可能指向其他机器，任务发件、能力探测和进度订阅也要比对解析结果的 `name`。新建、追加和重放传给会话的 `peer.machine` 均取信封，正文只提供会话号和标题。执行侧重发新任务、追加、取消与发起侧状态、结果均须匹配 `collab_task.peer`，不符只记任务号和两台机器名。
- 已受理轮次由协调器按原消息编号停止，旧轮取消不得中断当前轮；已排队轮次启动恢复调用 `resume`，不重新发送。
- `task.cancel` 早于任务或轮次时，按来源、任务和轮次记 `early_cancel`。任务信无重投期限，不能按 7 天清理。命中时只回取消结果，同事务用终态轮次接替去重；追加也早于首轮时先记已回执，不抢占任务号，首轮确定归属再转终态并清理异机记录。首轮取消不建会话，后续首个未取消的追加轮才新建。
- 执行器等待 `entries.peer` 受理后才确认来信，串行分发时后到的取消信排在受理之后。`queued` 轮用原 `msg_id` 作排队回执编号；重放时若缺回执，用原会话、原来源和原编号补受理，主信箱按编号去重。已开轮或终态不重投。
- A 重启恢复 `attach` 时，对端 B 可能正离线导致 `remoteAgentsProvider` 里查不到该机器；`resumeInterruptedJob` 需按 `collab_task.peer` 补齐 `job.agent.remote` 并直接路由到 `remote` 后端，否则会错误落回本地后端或标中断。
- B 侧 `recoverInterrupted` 重启续跑会发出新的 `msgId`，不能仅按原始 `msgId` 匹配轮结束；会话内同时最多一轮 `running`，轮结束统一归给当前 `running` 轮即可兼容续跑。

## 关键变更

- 用 HTTP 信箱 + SQLite 替代原 WS 直发任务与 10 分钟重连预算 / detail 兜底，让 A/B 离线或重启后可继续投递已入箱的任务与结果；跨机委派改为正文直传 + `--append-system-prompt` 注入角色说明 + 实时 `cosyee_user.source='peer'` / 历史 `peerMsgIds` 结构化标记，避免污染自动标题与重复信封头，`shared/src/peerHeader.ts` 仅保留 `parsePeerHeader` 兼容旧消息。
