---
paths:
  - server/src/collab/
  - server/src/delegate/remote.ts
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
  - 收件箱按 `POST /api/collab/mail` 校验来源 IP（tailnet 或本机回环，且匹配 `from` 机器在 `CollabPeers` 解析出的 IP，未命中/不匹配强制刷新一次，否则 403），`INSERT OR IGNORE` 写盘成功才回 200（重复带 `dup: true`），再串行异步分发；启动时重分发 `processed_at` 为空的邮件。
  - `/api/collab/info` 暴露 `mailbox: 1` 与 `vault: 1` 能力标记（`CollabPeer` 同步透传 `vault?: 1`）。
  - `vault.*` 邮件（`vault.change`、`vault.key.request`、`vault.key.grant`）：`POST /api/collab/mail` 在 `verifyMailSource` 之后额外做 tailscale whois 核对（不通过回 403）；发件箱超过 7 天直接 `markMailOutFailed`（由 GitHub 兜底）；禁止本机自投。
  - 处理器正常返回或返回 `{error}`（永久失败）才写 `processed_at`。异常、写确认失败及任务信返回 `retry` 时保留来信，按 `1/2/5/15/30/60s` 封顶退避；同 `task_id` 后信不得越过队头，其他任务继续。按入箱 `rowid` 分页扫描，跳过暂扣信不读正文；重启从未处理记录重试，不持久化等待时间。非任务信主动返回 `retry` 仍按 `redispatchMs`（默认 30s）或下次分发重试。`receiveLocal` 让本机发给本机的邮件走同一套入箱去重；`enqueue` 可传固定邮件 id。
  - 会话间消息类型 `session.msg` / `session.msg.failed` 由 `server/src/collab/sessionMsg.ts` 处理，404 / 400 永久失败经 `onDeliveryFailed` 给发送方会话插入失败通知，见 session-send.md。
- **B 侧执行器**（`server/src/collab/executor.ts`）：消费 `task.new` / `task.append` / `task.cancel`；消息正文直传不拼信封头；中断恢复队尾含协同消息时，续接头单独执行，队尾保持顺序逐条开轮；调用 `Manager.startPeerTurn`（内部以 `source: 'peer'` 发出 `cosyee_user`） / `cancelPeerTurn` 并挂 `setPeerTurnListener`（只对 peer 会话触发）；角色说明由 `engine/host/appResources.ts` 经 `assembleMainPrompt` 注入 `--append-system-prompt`（`peerPrompt` 不一致且进程空闲时自动重建）；历史接口由 `collab_turn.msg_id` 经 `peerMsgIds` 标记跨机轮次（前端 `Turn.fromPeer` + 会话 `peer` 渲染跨机气泡，旧消息仍用 `parsePeerHeader` 兼容）；轮结束和重启补发只取该轮或其续接编号对应的正文（见下）、用 `ClaudeUsageAdapter` 汇总用量并回发 `task.result`；开闸前清理缺失或非法来源会话的排队消息，已确认或缺失直接在本地收尾，未决回执隔离至核销，取消请求仅在内存登记、不跨重启；无可中断回合时走空闲补发，忙时保留取消请求，核销确认或续接开轮后按当前回合号定向中断；撤回或中断抛错等下次空闲或匹配开轮重试。异步读取后写库前再核对消息号和凭证；换号清除原编号的取消标记与跟踪；旧收尾不能终结新轮，也不挡新编号开轮。运行层与手动核销均按会话和消息号查来源，来源无效或协同库不可读的远端消息拒绝重发。合法轮重发换号、放弃回传取消、确认按运行轮等待或补发；非法轮确认或放弃只在本地记错。信箱先落凭证，协同库后更新，启动沿替换号补做，重复扫描不重复回传。执行端不能判断来源会话在对端是否已删除。同会话多轮运行不猜归属，结束后再查该会话；开轮、取消待决或已中断、核销后仍运行以及忽略早段结束时登记会话，即使缺少精确结束也能在空闲时补发。运行、恢复检查、待续跑、压缩或借号压缩释放后串行复查，监听异常告警但不打断释放，无登记不查库。结果入箱事务成功后才清本轮取消和用量；单行补发故障不阻断后续行，查询或收尾异常留待外部通知重试。正常运行时按会话串行补发，主会话停机期间不推断收尾，精确结束仍可回传内存中的取消和用量；空闲与启动共用逐轮补发，按编号读正文，扫描联查执行目录，不逐条回查任务；写库前复核原号凭证，有凭证才再查续接链尾，防止读正文期间发生续接；没有原号凭证就没有递归起点，缺正文记错。启动扫描只处理来源合法的任务，补发已空闲 `running` 轮的结果并调用 `deliverPeerQueue` 补投 `queued` 轮。
- **执行方目录**：`task.new` 的 payload 带 `cwd` 时按它建执行方会话并写进 `collab_task.cwd`；不带则用协同工作空间。新建执行方会话（`isNew: true`）后若 `cwd` 不是协作工作空间，`CollabExecutor` 调用注入的 `onSessionCreated(sessionId, cwd)`（与 `session_send` 同一套回调）将目录加入工作空间并刷新侧栏，保证指定目录的执行方会话在侧栏可见。`task.append` 首次处理和断电补受理都优先使用来信 `payload.cwd`，未指定则沿用 `task.cwd`，再缺省才用协作工作空间。来信显式目录及非默认任务目录均预检；默认目录缺了留给启动阶段报真实错误。显式目录在建立时和后续轮不可用都按本轮 `task.result` 永久失败回执（`工作目录不可用：…`），不悄悄换目录。
- **A 侧远端后端与恢复**（`server/src/delegate/remote.ts`、`server/src/delegate/jobs.ts`）：新任务先查对方 `mailbox` 能力（离线不阻断入箱，推「等待送达」），写 `collab_task`/`collab_turn` 并入箱等待 `task.result`；收到 `task.status` 后 `onSession` 并尽力而为 WS 订阅按 `msgId` 过滤进度；`jobs.ts` 重启时若 `collab_task` 有未消费任务则以 `attach: true` 恢复为运行中而不重发信，无记录旧任务仍标中断；远端任务不设硬超时。
- **delegate 的 cwd**：`delegate` 工具新增 `cwd`（仅新任务可传，续聊带 cwd 直接报错）。本机后端要求目录存在；跨机委派的显式目录也先经 `normalizeDir` 规范化，再交对端检查是否存在。`jobs.ts` 用 `job.cwdExplicit` 标记调用方显式指定，只有它为 true 时 `RemoteBackend` 才把 `cwd` 放进 `task.new`；不指定时对端用协作工作空间。`cwd` / `cwdExplicit` 随 job 持久化，重启恢复时保留。
- **本机作为委派目标**：delegate 的 agent 填本机机器名时，在本机新建完整执行方会话（侧栏可见，与远端执行方同一套逻辑）。`CollabPeers.selfPeer()` 给出本机条目（name=`selfName()`，agent 撞本地代理名时加 `remote-` 前缀，url=本服务回环 `http://127.0.0.1:<actualPort>`，由 server.ts 经 `selfUrl` 注入），`resolve()` 可能先命中同名远端代理，所以本机进度订阅直接取 `selfPeer()`； `list()` / `/api/collab/peers` / 协同面板仍只列远端；`setRemoteAgentsProvider` 在远端机器后追加本机代理，`resolveAgent` 在名字不匹配时也按 `remote.machine` 匹配。`Mailbox.deliverOne` 对 `isSelfPeer(row.peer)` 的邮件直接 `receiveLocal` 并按 acked 处理，不走 HTTP / 来源 IP 校验。`RemoteBackend` 对本机跳过 mailbox 能力探测；进度 WS 照常连回环地址（若服务启用 authToken 则握手被拒，仅少实时进度，结果仍走信箱）；本机目标不显示「等待送达」。前端 peer.machine 等于本机名（`/api/collab/info`，`core/localMachine.ts` 的 `machineLabel`）时气泡、侧栏行、协同面板、委派卡片显示「本机」。
- **同库主键冲突与派生 id**：本机委派本机时 A 侧（`RemoteBackend` 写 role='out'）与 B 侧（`CollabExecutor` 写 role='in'）共用同一个 collab.db，而 `collab_task` 主键只有 `task_id`、`collab_turn` 主键 `(task_id, turn)`，不分 role。`receiveLocal` 直接以 `selfName()` 入箱，不走发现解析。执行器按落库的完整机器名判断自投，只对本机的 `task.new`、`task.append`、`task.cancel` 在库内使用派生 id `${taskId}#local`（`toInId` / `toWireId` 成对集中在 executor.ts），所有读写、去重、启动恢复扫描都用派生 id，回发 `task.status` / `task.result` 时还原为原 task_id；远端来源行为不变。不迁移表结构。
- **协同工作空间**（`StateStore.collabWorkspace`，`server/src/workspaces.ts`）：B 侧新建协同会话的 cwd。设置里指定且目录存在就用它；否则用 `defaultCollabWorkspace()`（`server/src/paths.ts`，即 `<cosyeeHome>/collab-workspace`，按需创建），创建失败才回落用户主目录。协作工作空间**不加入**工作空间列表（`onSessionCreated` 按 `pathKey(normalizeDir(...))` 跳过 `workspaces.add`，只标记会话目录变化），避免成为新建会话默认目录；前端 `MainApp` 将协作目录内全部会话纳入 `allSessions`，侧栏「跨机协作」虚拟组（`sidebarUtil.ts` 的 `isCollabSession` / `collabGroup`）收纳 `s.peer` 或 `cwd` 在协作目录的全部会话（常驻显示，没有会话也有空组头，搜索无匹配时隐藏），工作空间分组同步排除它们避免重复。
- **置顶豁免**（`server/src/pins.ts`）：`Pins` 注入 `isPeer`，`onStatus` / `autoPin` / `kind` 对 peer 会话跳过自动置顶（含历史 `autoPinned` 立即失效），手动置顶不受影响。

## 踩坑

- 接收端必须「写盘成功再回 200」，且业务处理器按 `(task_id, turn)` 再次幂等去重：`mail_in` 主键防网络重试重复，业务去重防进程在分发中途崩溃重启后重分发产生重复会话或重复轮次。
- 任务归属只认校验过的信封 `from`（入库 `mail_in.peer`），不信正文 `origin.machine`。远端任务来信入箱时用 `CollabPeers.resolve` 固定机器名（信封别名撞本机名仍取远端机器名；解析后仍与本机同名则登记永久失败），后续只去首尾空白、忽略大小写；不再解析库内名称（包括旧任务），也不按点号截断。`server.ts` 把 `peer.name` 写入 `remote.machine`，`appToolsDelegate.ts` 以它路由，发起侧不存代理名。目标离线时同名代理可能指向其他机器，任务发件、能力探测和进度订阅也要比对解析结果的 `name`。新建、追加和重放传给会话的 `peer.machine` 均取信封，正文只提供会话号和标题。执行侧重发新任务、追加、取消与发起侧状态、结果均须匹配 `collab_task.peer`，不符只记任务号和两台机器名。
- 已受理轮次由协调器按原消息编号停止，旧轮取消不得中断当前轮；已排队轮次启动恢复调用 `resume`，不重新发送。
- `task.cancel` 早于任务或轮次时，按来源、任务和轮次记 `early_cancel`。任务信无重投期限，不能按 7 天清理。命中时只回取消结果，同事务用终态轮次接替去重；追加也早于首轮时先记已回执，不抢占任务号，首轮确定归属再转终态并清理异机记录。首轮取消不建会话，后续首个未取消的追加轮才新建。
- 执行器等待 `entries.peer` 受理后才确认来信，串行分发时后到的取消信排在受理之后。`queued` 轮用原 `msg_id` 作排队回执编号；重放时若缺回执，用原会话、原来源和原编号补受理，主信箱按编号去重。已开轮或终态不重投。
- A 重启恢复 `attach` 时，对端 B 可能正离线导致 `remoteAgentsProvider` 里查不到该机器；`resumeInterruptedJob` 需按 `collab_task.peer` 补齐 `job.agent.remote` 并直接路由到 `remote` 后端，否则会错误落回本地后端或标中断。
- B 侧 `recoverInterrupted` 重启续跑会发出新的 `msgId`，不能仅按原始 `msgId` 匹配轮结束；onDelivery 只为引擎当前回合首个输入编号通知开轮，插话不重置用量，系统帧不向界面转发。开轮与结束只认同会话原编号或 continuations 链，按精确开轮跟踪流式用量和错误，取消请求或中断优先于失败，补发从续接尾号回溯至原号，采用最后已提交的结果和正文；先排除已放弃的尾号，早段结束即使带正文也不能越过有效尾号；未决等核销，已确认但未提交结果时忙则等空闲，空闲也不能凭早段或历史正文判成功，未匹配的开轮清掉跟踪，流式错误须精确开轮且结束编号也匹配；无编号结束可让唯一 `running` 按自己的编号取回复；其他未匹配结束只触发空闲复查，不用该事件的正文、错误或中断状态，已重发旧号的迟到结束直接忽略。结束事件从引擎轮号查开轮输入，先按编号保留任务、轮号和用量的引用再串行收尾，等待核销不摘除跟踪器；不猜排队队首。取消与空闲补发不占用结束编号，读完历史若精确结束已排队就让给它，否则带上匹配开轮的用量；同链旧结束不抢后段快照；有效编号精确匹配且未被未决或忙态拦下时，优先用结束事件正文（包括空闲时尚未提交结果的确认尾号），再查引擎已提交的同轮正文（原生记录可能尚未落盘），否则 `sessions.detail` 带 `full`、`replyTo` 读取活跃分支上该消息到下一次真实开轮前的回复；按结构划界，不用分页或展示文本过滤；图片、与系统续接同文的普通输入也截断。插话、工具结果、带 continue 标记的压缩续接和投递凭证关联的重启续接不另开轮。找不到正文报错，不借用会话最新回复。已确认消息不撤回，来源非法的未决凭证禁止恢复重发。

## 关键变更

- 用 HTTP 信箱 + SQLite 替代原 WS 直发任务与 10 分钟重连预算 / detail 兜底，使 A/B 任意一方离线或重启都不丢任务与结果；跨机委派改为正文直传 + `--append-system-prompt` 注入角色说明 + 实时 `cosyee_user.source='peer'` / 历史 `peerMsgIds` 结构化标记，避免污染自动标题与重复信封头，`shared/src/peerHeader.ts` 仅保留 `parsePeerHeader` 兼容旧消息。
