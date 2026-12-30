---
paths:
  - server/src/collab/sessionMsg.ts
  - server/src/collab/mailbox.ts
  - server/src/collab/db.ts
  - server/src/engine/host/appTools.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
  - shared/src/peerHeader.ts
  - web/src/ui/flow/UserMessage.tsx
  - web/src/core/localMachine.ts
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/core/sessionRefs.ts
  - web/src/ui/flow/SessionRef.tsx
  - web/src/ui/flow/remarkSessionRefs.tsx
  - web/src/ui/flow/Markdown.tsx
  - web/src/ui/composer/sessionChip.ts
  - web/src/ui/composer/editorDom.ts
  - web/src/ui/flow/TalkPanel.tsx
  - web/src/ui/flow/sessionTalk.ts
  - web/src/ui/flow/sessionTalk.css
---

# 会话间消息（session_send）

## 概要

会话 A 调 `mcp__cosyee__session_send` 把一段文字发给本机或其他机器上的会话 B，立即返回 `消息 id：<msgId>`，不等对方处理。**不传 `session_id` 时新建会话**：发送方预生成新会话 UUID，作为 `toSession` 随 `create: true` 信令发过去，返回文本里给出新会话 id（`消息 id：…；已新建会话，sessionId：…`）。

- **工具注册**：`server/src/engine/host/appTools.ts` 的宿主工具通道（与 `request_compaction` 同结构、常驻加载），回调 `RunnerInit.sessionSend` 由 `Manager.buildRunner` 注入，发送方 sessionId 绑定当前主会话。只有主会话与跨机执行方会话有这个工具；委派子代理不挂编排工具，`DELEGATE_TOOL_NAMES` 里也没有它。`toolLoad.ts` always-load 名单与 `context.ts` 的 `COSYEE_DEFS` 同步加入。
- **参数**：`message`（必填）、`session_id`、`machine`、`cwd`、`mode`。`required` 只有 `message`。另有显式绑定新建参数 `account_id`、`model`、`engine`。
- **显式新建 Pi 会话**：给出任一绑定参数即要求 `machine`（本机也填）、目标机器绝对路径 `cwd`、非空 `account_id` 和 `model`，`engine` 只接受 `pi`，省略默认 `pi`。禁止同时给 `session_id` 或 `handoff`。只返回请求入箱和预分配的 sessionId，不代表目标已受理。普通新建和已有会话的返回文本不变。
- **绑定与回执**：使用独立信封 `session.create.bound`，旧端不识别会拒收，不能降级为普通新建。收件沿用 `session.msg` 的规范来源、失败通知和同号重放，复核新建、绝对目录与 `bound: {accountId, model, engine:'pi'}` 后交给 `entries.session`。`bad_binding` 永久失败，不回退默认账号或模型。仅 `ok` 后给来源发系统通知，本机直接通知，跨机用 `session.create.accepted` 回传 msgId；来源按原发件核对机器并定位会话。回执重放按稳定通知编号去重。受理仅指首条消息进目标会话信箱，不代表已经运行或运行成功。
- **新建会话的目录（cwd）**：调用方显式给 `cwd` 就用它；不给时——本机目标用**发送方会话的工作目录**（`cwdOfSession`，内存或磁盘记录），跨机目标不填、交给对端用**协作工作空间**。本机新建时找不到发送方目录则直接报错「新建会话需要工作目录」；本机目录不存在报「工作目录不可用」。目标会话已存在时 `cwd` 被忽略。
- **发送**（`SessionMessenger.send`，`server/src/collab/sessionMsg.ts`）：同步校验（session_id、message、mode、发给自己、本机目标不存在、未知机器）失败直接返回 isError 文本，不进信箱。通过后生成 msgId（UUID，同时作为邮件 id 和 task_id），本机走 `Mailbox.receiveLocal`（与远端收件同一个 `mail_in INSERT OR IGNORE`），跨机走 `Mailbox.enqueue(..., fixedId)` 进 `mail_out`。写盘成功才返回。
- **邮件类型**：`session.msg`（msgId、fromSession、fromMachine、fromTitle、toSession、`create?`、`cwd?`、text、mode）与失败回执 `session.msg.failed`（msgId、toSession、reason、fromSession）。
- **接收**（`handleMsg`）：先写 `collab.db` 的 `local_turn`（msg_id 主键，历史接口经 `peerMsgIdsOf` 合并它标 fromPeer），再调 `Manager.entries.session`。新建（`create: true`）且 payload 缺 `cwd` 时用 `SessionMessengerOptions.collabWorkspace()` 兜底（显式给了不可用的 `cwd` 仍按 `bad_cwd` 永久失败），带 `createCwd` 建**普通会话**（不进 peerSessions / peers），并回调 `onSessionCreated(id, cwd)` 通知侧栏（若 `cwd` 非协作工作空间还会加入工作空间列表）；若来源是其他机器（非本机），新建成功后经 `onRemoteSessionCreated` 在 `StateStore.sessionCreatedBy` 持久化 `sessionId → 来源机器名`（永久删除时由 `Trash.purge` 清理），并随 `SessionSummary.createdBy` 下发。已有会话走 `sendInternal(toId, cwd, 正文+来源行, config, { isNew:false, msgId, mode: steer→next / queue→later, source:'peer' })`。普通新建使用服务端默认配置，显式绑定新建除外。投递遇到临时故障时处理器返回 `'retry'`，信箱保留未处理，30s 后或下次分发/启动时重试；格式无效、目标不存在、目录不可用和明确拒绝的交接在通知后返回 `{error}`，信箱登记永久失败；未捕获的数据库异常则保留来信退避重试。
- **来源机器**：跨机 `session.*`（含受理、失败回执）的 `mail.peer` 是信箱校验 IP 时确定的规范机器名。显式创建和两类回执每次发件都复核目标规范名，别名改指或目标与本机同名时退避，不改投。来源行、`local_turn`、触发方和 `createdBy` 均以它为准，不采信正文 `fromMachine`。远端别名与本机名相同也不授予本机交接权限。
- **本机新建来源**：`receiveLocal` 直接以本机名入箱，不解析别名。`handleMsg` 按信箱的 `mail.peer` 判断本机。新建且 `fromSession` 为合法 id 时，`Manager.entries.session` 在新建成功后、通知侧栏前写入 `sendOrigins`。交接分支写 `handoffOrigins`，优先于普通 send。服务端以 `SessionSummary.origin` 下发，侧栏在来源会话空闲后归并。跨机新建仍只记录来源机器，已有会话和旧记录不补写 send 来源。
- **失败通知**：按发送方会话和原消息编号派生稳定通知编号，来信重放由主信箱去重。本机来源直接给发送方会话以 `next`、`source:'system'` 插入 `⟦会话间消息送达失败｜…⟧`；跨机来源回发 `session.msg.failed`，来源机器收到后同样插入。发件箱永久失败（包括旧端 404 / 400）与本机 `session.msg.failed` 入箱在同一事务提交，通知暂时失败可重试，回执自身不再触发回执。发送方会话也不在时只记日志。
- **回执核验**：按 msgId 查本机原发件，核对类型、taskId、turn、来源机器及 `failed_at`，只按原信定位两个会话。远端回执不得覆盖永久失败，但可先于 HTTP 确认；受理仅适用于显式创建。只有本机失败回执要求原信已永久失败，原因取发件箱记录。缺原信或不匹配的回执不通知。
- **来源行**：`shared/src/peerHeader.ts` 的 `buildSessionMsgFooter` / `parseSessionMsgFooter`，两行放在正文末尾：来源行 `⟦会话间消息｜来自会话「标题」｜machine: X｜sessionId: Y⟧`，紧跟给模型看的说明行「来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（session_id: Y，machine: X）。」。说明行的作用：接收方不附加会话级 peer 提示（`peerPrompt` 是空串，见 `manager.ts` 的 `peerPromptOf`），模型只能从消息本身知道这是别的会话发来的、以及该用哪个工具回。标题去换行和 `⟧`、截断 80 字，为空时省略「来自会话」段。`parseSessionMsgFooter` 末尾有说明行时先跳过它，再匹配来源行，没有说明行的旧消息同样能解析。
- **跨机交接纪要**　接收旧设备发来的纪要包，`session.msg` 可选 `notesBundle: {path,data}[]`（相对路径、base64），正文保留旧端可读的纪要。接收方仅对新会话导入，先校验全包，非法路径不落盘，已有内容不覆盖。旧端无字段仍按普通消息接收。跨机不套用发送方账号和模型。
- **本机交接分支**　[交接整理](../accounts/handoff.md)由程序新建，整理轮调用工具新建会被拒绝，发给已有会话不受影响。旧信件中的 `handoff` 仅在本机新建时生效。这类消息的说明行换成 `SESSION_MSG_HANDOFF_NOTE`：原会话已停止、一切以新会话为准，除非用户明确要求不要给原会话发任何消息（进度、状态、完成通知都不发；原会话多半是上下文过大或缓存过期才交接的）。说明行由 `appendSessionMsgFooter(..., {handoff:true})` 写入，故意不含 `session_send` 字样；`isSessionMsgNoteLine` 同时认普通说明行、新交接说明行和旧版交接说明行（历史记录里的「…不需要回复原会话。」）。
- **前端**：`UserMessage` 解析末尾来源行，用跨机气泡样式显示来源会话标题、机器（等于本机名时显示「本机」，本机名由 `core/localMachine.ts` 问一次 `/api/collab/info`），来源会话用会话标识 `SessionRef`（标题取本机会话列表，查不到用来源行里的标题，都没有时退回 sessionId 前 8 位），正文去掉来源行；实时与历史都按文本解析，不依赖会话级 peer。侧栏行菜单有「复制标题」（有标题时）和「复制会话 ID」。
- **侧栏刷新与会话标记**：`Manager` 的 `onSessionCreated` 回调（`server.ts` 装配）在 `cwd` 非协作工作空间时才调 `workspaces.add(cwd)`，协作工作空间跳过加入列表（避免变成新建会话默认目录），并标记新会话目录；仅工作空间新增时附 `workspaces`，技能优化会话附 `stage`。前端 `MainApp` 按 `sessions.changed` 的目录与集合重取。侧栏行（`SessionRow.tsx`，含置顶区）在标题前展示标记，统一为 13px 弱色线条图标（`MARK_SIZE`），顺序为跨机 → 互动 → 计划（`PlanMark`，待审批用强调色）：① 跨机图标 `collab-pc`（`s.peer` 或 `s.createdBy`，标题下小字去掉 `⇄ ` 只显示来源机器名）；② 互动图标 `Icon` 的 `talk`（线条双气泡，`s.talk === true`；会话往来面板头仍用彩色动画的 `TalkIcon`）。`SessionSummary.talk` 在 `server/src/session/transcripts.ts` / `engine/shared/history.ts` 摘要扫描时顺带检测（调用过 `mcp__cosyee__session_send` 工具或收到过 `⟦会话间消息｜` 来源行，大文件头尾外区间在冷缓存 / 大幅增长时流式快扫并随 `SCAN_CACHE_VERSION=3` 落盘缓存），同时结合 `collab.db` 的 `local_turn`（`hasLocalTurnForSession`）覆盖占位摘要。

## 会话 id 识别显示

- **识别函数**：`web/src/core/sessionRefs.ts`。`splitSessionRefs(text, lookup)` / `findSessionRefs` 按 Markdown 规则跳过围栏代码块和行内代码，认两种写法：裸的完整 UUID（前后不贴字母数字、`-`、`_`），以及整段 `会话「标题」（sessionId: id）`（`sessionRefText` 生成）。整段写法算一个标识，标题按当前会话表显示，避免出现两次。查不到标题或标题为空白的 id 原样保留。`scanSessionRefs` 只找候选，不查标题。
- **组件**：`web/src/ui/flow/SessionRef.tsx`（样式 `sessionRef.css`）显示会话图标、标题和复制按钮，悬停 title 给完整 id，复制按钮调用 `copyText(id)`，复制后对勾显示 1.5s。`useSessionTitleLookup` 取 `FlowMeta.findSession`，即侧栏已加载的 allSessions 与 pins，不含已删除的会话；没有 FlowMetaContext 时不转换。
- **会话流 markdown**：`remarkSessionRefs.tsx` 只处理 mdast 的 text 节点，跳过 code、inlineCode、link 和 html，把候选包成 `<cz-sref>`，由 `sessionRefComponents` 在渲染时查标题。插件本身不查表，所以会话列表变化时不用重新解析 markdown。`Markdown.tsx` 在有 baseFile 时不挂这个插件（预览浮窗里的 .md 文件不转换）；`UserMessage.tsx` 的 buildComponents 合入了这组组件。
- **输入框**：`composer/sessionChip.ts` 的 `chipifySessionRefs` 在 `afterChange` 和恢复草稿时运行，输入法组合期间不运行。它在 scanEditor 的扁平文本上找已知 id，换成 `.cz-chip.cz-sref--edit[data-sid][data-stitle]` 芯片，并按偏移挪回光标。`editorDom.readSegments` 把会话芯片还原成 `会话「标题」（sessionId: id）` 文字：不编号、不进 attachments，`relabelChips` 也跳过它。点芯片不打开附件预览；芯片里的复制按钮自己监听 click 并 stopPropagation。
- **踩坑**：lint 规则 `no-custom-component` 按类名末段识别 chip、btn 等字样，所以会话芯片的附加样式只用 `.cz-sref--edit` / `.cz-sref__*`，不写 `.cz-chip--session`。

## 会话往来面板

会话流底部活动区（`SessionDock`）最上面一块，在子代理面板上方，展示本会话经 session_send 与其他会话的全部收发。

- **数据**：`web/src/ui/flow/sessionTalk.ts`。`collectSessionMsgs` 从已加载轮收集：收到的取轮的 `userText`，用 `splitSessionMsgs` 拆出全部来源行（空闲时排队的几条消息会拼进同一条用户消息）；发出的取 `mcp__cosyee__session_send` 工具步骤，状态跟着工具结果走（无结果且轮进行中 = 发送中，轮已结束 = 失败）；不传 `session_id`（新建会话）的发送也收集，对方 id 取自结果文本的「已新建会话，sessionId：…」（`parseSessionSendNewId`），结果回来前对方为空、`groupTalkThreads` 跳过它避免出现空标题行；`⟦会话间消息送达失败｜消息 id: …⟧` 通知按消息 id 把对应发送标为失败。没加载的轮由服务端汇总 `SessionActivity.sessionMsgs` 补齐（`server/src/activity.ts`，开轮条目即 user 或 queued_command 附件，同样按 `parseSessionSendNewId` 补新建会话的对方 id），`mergeSessionMsgs` 合并：早于 `turnOffset` 的用汇总，已加载的用实时数据，时间取汇总里的精确时间戳。`groupTalkThreads` 按对方 sessionId 分组，组按最近一条消息先后排列。
- **解析函数**：`shared/src/peerHeader.ts` 的 `splitSessionMsgs`、`parseSessionMsgFailures`、`parseSessionSendMsgId`，前后端共用。第一条消息前若有用户自己的文字无法区分，会算进第一条的正文。
- **界面**：`TalkPanel.tsx`（样式 `sessionTalk.css`），面板头图标 `StatusIcons.tsx` 的 `TalkIcon`（两个气泡，有消息发送中时三个点跳动）。每个对方会话一行：本机 / 跨机图标、标题（本机会话表 → 来源行标题 → id 前 8 位）、机器、发出 / 收到条数、失败数、最近时间；点开是对话流：左边对方（冷色）、右边本会话（暖色），间隔超过 10 分钟插时间分隔，长消息折叠，发出的消息标插话 / 排队和发送状态；本机已知会话有「打开这个会话」按钮（`FlowMeta.onJumpSession`）。预览页 `/?dev=session-talk`。
- `MainApp` 的 `hasDockActivity` 也看用户消息里有没有来源行、汇总里有没有 sessionMsgs，否则只有会话往来的会话不显示活动区。

## 踩坑

- `mail_in` 主键去重网络和本机重复入箱，主会话信箱按会话和固定消息编号持久去重。受理后、`markMailInProcessed` 前断电，重启重放仍用原编号，只补登记，不重复开轮。跨机任务另在消息元数据中保留来源机器。
- 发给有信箱但没有 session.msg 的旧版对端：对端信封校验返回 400，原先只有 404 算永久失败，400 被当临时错误无限重试，发送方永远收不到失败通知 → 发件箱把 400 也标永久失败（`MAIL_REJECTED_ERROR`）。

## 关键变更

- 新做一个工具，不扩展 `delegate_send`：会话 id 是 UUID 形状，会被 `jobs.ts` 的 `LEGACY_CONV_RE`（:345，:2001 处使用）当成旧版 agy 会话 id 解析。
- 默认 `steer`（并入对方当前这一轮）：主要用途是纠正或补充对方手上的任务；交给对方独立的事用 `queue`。
- 经信箱保证送达：对端离线一直退避重试，不算失败、不设超时；404 / 400、413、发件超限和接收方永久失败会通知发送方。
- 消息发送方随每条消息记录。普通会话不写 `peers` 或 `peerSessions`，Pins 的 isPeer 因此不受影响。本机新建时的接续来源独立用于侧栏归并。
- 跨机执行方会话不特殊处理。已知并接受的边角：若会话间消息那一轮失败，而其后正排着一条跨机追问，`CollabExecutor` 会把这次失败记到该追问上。
- **新建会话而不是扩展 delegate**：`session_send` 不传 `session_id` 即可新建会话，否则调用方只能借 `delegate` 跑到协作工作空间里。新建走预生成 UUID + `create: true` 信令，接收方按普通会话建，保留每条消息的发送方。
- **执行方 cwd 持久化**：跨机 `task.new` 的 cwd 写进 `collab_task.cwd`，`task.append` 即使 payload 不再给 cwd 也沿用任务建立时的目录；任务原本用默认协作工作空间时不预检目录，缺了让启动阶段报真实错误。
