---
paths:
  - server/src/session/coordinator/handoff.ts
  - server/src/session/coordinator/directHandoff.ts
  - server/src/session/coordinator/handoffNote.ts
  - server/src/claude/runnerTypes.ts
  - server/src/session/coordinator/handoffInstruction.ts
  - server/src/session/coordinator/handoffStore.ts
  - server/src/engine/host/mainEngine.ts
  - server/src/engine/runtime/session.ts
  - server/src/engine/adapters/
  - server/src/delegate/jobs.ts
  - server/src/handoff.test.ts
  - server/src/claude/manager.ts
  - server/src/collab/sessionMsg.ts
  - server/src/http.ts
  - server/src/server.ts
  - server/src/workspaces.ts
  - shared/src/protocol.ts
  - shared/src/peerHeader.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/app/MainApp.tsx
  - web/src/core/api.ts
  - web/src/ui/header/HandoffDialog.tsx
  - web/src/ui/flow/HandoffNotice.tsx
  - web/src/ui/header/accountAvail.ts
  - web/src/ui/header/AccountAvailRow.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/header/handoffDefaults.ts
  - web/src/ui/header/modelPick.ts
  - web/src/core/effort.ts
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/flow/StopNotice.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/dev/shell.tsx
  - web/src/dev/flow.tsx
---

## 概要

`session/coordinator/index.ts` 的 `run` 统一接收手动、到点和 Agy 迁移失败后的交接。

旧整理轮的正文提取（不用于直接交接）：七引擎的 `TurnEndInfo` 携带 `turn.end.text`。`saveHandoffNote` 只取最后一次工具之后的末条助手正文，排除思考和子代理；轮末全文须以当前正文为严格前缀，且去掉空白后不含本轮任何已识别的旧消息正文或工具前正文（同样去空白），才补尾。带新原生消息编号的思考也会切换消息，只有思考时不沿用上一条正文。空正文、中断、报错分开存原因，不生成目标。Claude 用消息编号；Pi 按原生消息起止归组；CodeBuddy、DSH、Kiro 用 ACP 消息编号；Codex 用 item 编号。实时增量和投影行的 `assistant_id` 与显示编号分离，合并块的 `assistant_start` 标记末条起点。Agy 及缺少原生编号的 ACP 分块仍按显示编号和工具边界判断；它们和 Codex 的思考没有原生消息编号，不据此切换。Codex 的 agentMessage、plan 和 Pi 的正文、思考在条目完成时只补发已流出文字之后的尾巴，全文相同或前缀不一致时不再发。

直接交接只等主轮安全点，不请旧模型整理，也不等委派完成。`directHandoff.ts` 沿登记的交接来源链读取活跃分支，取最初用户原话和最近三轮对话（含未答），附传入的完整纪要、委派状态和历次原始历史文件入口。首问重叠时引用原话，不复制工具内容。

`Manager` 已装配 `buildDirectHandoff`，从 `handoffNotesText` 和 `delegateStatus()` 取完整纪要及活跃、未读委派编号；纪要读取异常时告警并按空处理。目标信箱受理后、首次唤醒前，`targetAccepted` 同步触发 `DelegateJobs.transferDelegates`，未完成任务转后台，沿用原编号和运行时，历史补确认不重复转移。

- **入口**：标题下方操作行的「交给新会话」按钮（`SessionHeader` 的 `onHandoff`，在工作目录与终端按钮之后）；左侧会话行「⋯」菜单的「交给新会话…」（`RowAccountMenu.onHandoff`，在「切换账号」之后；只有一个账号时也有）；停止提示条下拉选「交给新会话」后的「设置」（`StopNotice` 的 `onHandoff`，打开 settings 模式）。
- **交接框** `web/src/ui/header/HandoffDialog.tsx`：只读显示来源会话标题，标题空时回退到账号说明。只编辑新会话的引擎、账号、模型和思考程度；按弹窗正文可用宽度切换标签在左或在上的布局。手动交接在主轮执行中也能确认，失败保留表单供重试。停止提示条「设置」打开同一弹窗的 `mode='settings'`，只保存、不执行。同一会话「更换引擎」的整理配置是独立功能。
- **目标选择**：传入 `targets` 时由 `DraftEnginePicker` 切换引擎；原引擎优先原账号，其他引擎按 `recommendAccount` 推荐，同引擎才标「当前」。`AccountAvailRow` 显示额度，低于 5% 提示换号。切换引擎或账号时不携带旧模型，也不预取目录；展开模型选择才调 `onNeedModels`。`resolveTarget` 统一显示和提交值；不校验来源模型。非 Claude 目录明确为空时禁交接；非空时按精确 ID 核对，失效模型回退到可用的账号默认、目录默认或首项。Pi 目录未读仅复用该账号的模型记忆或同账号会话实际选择，不用全局占位值；缺加载回调且缺表时禁止确认。动态强度和 Codex 默认档见 `core/effort.ts`、`modelPick.ts`。
- **默认与记忆**：`handoffDefaults.ts` 优先记住的目标，无记忆时取原账号及其默认模型与强度。`state.handoffPrefs[handoffPrefKey(原引擎, 原账号)] = {target}`；`target.engine` 缺省沿用原引擎。`http.ts` 解析 POST/PUT、`workspaces.ts` 的 `sanitizeHandoffPrefs` 及 `StateStore.setHandoffPref` 均只取目标，忽略旧 `organize`（即使已失效）。偏好键仍按原引擎校验来源账号，目标账号、模型及强度按目标引擎校验；偏好不会修复失效的原绑定。Pi 短名迁移只处理目标。手动交接成功经 `onHandoffStarted` 写入；「设置」经 `PUT /api/handoff-prefs/:account` 发送 `{engine, target}`，外层引擎用于来源键。到点、上下文阈值及 Agy 迁移失败的内部交接不写偏好。`GET /api/handoff-prefs` 返回整张表。
- **接线** `useSessionAccount.tsx`：交接框按引擎组装 `HandoffTargetSource`。账号和额度取[共享快照](account-snapshot.md)，排除停用，区分登录未知、未登录及 Claude 登录失效。Pi 无额度。非 Claude 用 `api.engines(account, false, e)` 只查目标引擎，按引擎和账号复用缓存及在途请求。记忆按 `engineConfigs[引擎:账号]`，默认取 `engineConfigs[引擎:]`，不继承 Claude 配置。停止提示条小字跨类型时写成「新会话 Agy 账号·模型」。`onHandoff`（当前会话）、`handoffDialog`（框节点，`MainApp` 渲染）、`stopHandoff`（给 `ConversationView` → `StopNotice`：`onOpen`（打开 settings 模式）/ `onRunNow`（按服务端预览调 `handoffSession`，带 `reset:true`）/ `onSwitchNow`（多账号时打开 `SwitchAccountDialog`，默认选中 `stop.suggest?.account`）/ `onResetAction / summary / switchSummary`）。打开框时读 `handoffPrefs`，不主动探测登录或额度，读到偏好后才渲染框（框内默认值只在打开时算一次）。提交调 `api.handoffSession(id, {target})`。
- **发起交接**　`POST /api/sessions/:id/handoff` 和到点交接均走 `session/coordinator/handoff.ts` 的 `Handoff.handoffSession`，换号迁移失败改用交接时也调用它。直接交接的目标按 `target.engine ?? 原引擎` 校验。协调器在异步加载模型表前冻结原会话新增、续跑和追加委派。校验会话、绑定、目标账号和模型，Pi 根据模型元数据校验 effort。校验失败解除冻结。重复点击返回当前进度。
- **主会话安全点**　`waitForHandoff` 跟随换号、压缩、暂存解除和引擎事件继续。主轮生成中请求暂停，有并行工具时先等它们返回，待确认的卡片按拒绝处理。Claude 与原生引擎用 `setDraining(true, 'handoff')`，不启用交接强停计时器。执行中、待回应、已有排队消息以及其他后台任务均可发起。
- **等待与取消**　`Manager.startHandoff` 等待时返回 202 和 `{ok:true,wrapping:数量}`。直接交接的等待数为 0，不按运行中的委派计数。WS `handoff` 在订阅和重连时补发，`wrapping.remaining=0` 表示只等主会话安全点。同路径不带参数的 DELETE 只在等待时取消，解除冻结，已有委派照常执行。
- **知道了**　失败横幅立即隐藏并调用 `DELETE /api/sessions/:id/handoff?dismiss=1`，请求失败恢复横幅供重试。与普通消息一样，服务端记录忽略并广播 `clear`，不取消交接。消费当前补确认自身的旧错误时，更新活动快照并用新版本继续确认，同一次迟到的相同失败不重弹。若提示来自同一来源较新的中断，批量忽略按编号排除正在后台补确认的历史交接，不改其版本或 `dismissed`。永久遗忘时协调器清除活动项和 `lost`。
- **交接原文与受理**　`HandoffStore.prepare` 持久化 `direct`，无既有主轮时用空串标识。相同来源主轮重试复用原文和两个编号；目标仍复制纪要文件，但不再附加旧整理提示和重复正文。委派转移失败时同步暂扣已受理的目标原件，重试核对同号受理后先转移再放行，不再发信。仅旧交接按通知编号补签。重启遗留待答卡只在来源没有运行实例、在途轮和最近轮都匹配、目标同号确认提交时撤销；随后 `clearColdPrompts` 清理外部卡片和在途提示，不代答。
- **交接暂存**　交接前已排队和后来新增的用户消息留在原会话，结束后放行。信箱持久记录 `handoff`，叠加的原因保存在 `meta.holdReasons`。交接结束只解除交接扣，其他原因仍阻止投递；未预留的暂存消息可以撤回。
- **恢复异常**　交接记录语法或结构损坏时按版本作废，数据只留固定错误，放行来源。目标原件损坏仍算受理，隔离目标、保留交接说明；两者同时损坏时无法恢复说明，来源会话的完整历史仍在，可重新整理。来源信箱自己损坏时保留隔离提示。
- **提醒与重试**　中断立即标未读并发事件，未读和去重键一起落盘后，才按原编号和版本在交接库记已提醒，不推进版本。启动不等记账，失败只告警、下次补做，关闭后不写库，迟到记账不覆盖后续状态。交接编号和提醒次数组成去重键。查看后即使记账前断电，再次确认失败也不再标未读。`Manager.startHandoff` 正式重试清内存失败态和旧意图，不代用户忽略。进度广播独立于未读去重：同目标再次确认失败时，实时订阅仍收到 `clear → preparing → failed`，无论首次提醒已记账还是仍在途。已存说明按引擎、账号、模型、强度比较目标，仅改选或显式忽略后重试才重置提醒并递增次数；已受理交接在确认错误变化或显式忽略后下次确认失败时递增。同来源仅最近交接决定进度和提醒，只按插入顺序（rowid），时钟回拨不改变结果；旧记录仍保留，旧投递补确认不覆盖较新的中断。冷恢复首次还原未忽略的已提醒失败时，向已有订阅广播 `failed`，中途和恢复后订阅读取同一快照。仅已同步的相同失败静默；首次失败、错误变化或确认成功都广播新终态，不因已提醒而漏发 `failed` 或 `done`。已送达后登记或确认失败，释放占用，保留 `delivered` 和说明，重新订阅仍可查失败进度。手动重试或重启只补登记和确认，不重发。此时目录路径只用于标识工作区，原目录不存在也能完成；缺少路径标识则保留记录并提示。
- **断电恢复**　原会话未完成的整理不能重发：在旧发送意图迁移前，按整理消息编号在同一事务清掉对应的未决回执、旧发送意图与中断回合。目标会话的首条如果已受理但还没建会话行，按信箱中的开场绑定恢复，不把状态点当作已经执行的回合。取消后返回的旧整理任务不能覆盖接替者。
- **说明保存失败**　轮末写库失败不建目标，只发一次失败并解除来源暂扣；失败标记也写不进时，重启按整理中断处理；写库恢复后可立即重试。新请求独占来源后按版本结束残留 `writing` 再整理，活动请求只并入，不抢占。记录写入失败返回交接提示，不展示数据库错误。
- **确认完成**　`delivered` 仅记录待确认阶段，不能单独证明受理。无目标原件也无回执时不占用、不自动重投、不确认，保留说明与编号供重试；旧版已经删除说明时提示重新整理。正常投递、手动重试和启动补确认均由 `Handoff.deliverSaved` 调用 `registerTarget`：只补缺失的同引擎绑定与配置（已有选择优先，缺配置先取首条原件的实际配置，再用记录目标）；用说明登记标题种子、写来源、继承阶段、通知目录。等 `SessionStore.idle()` 成功后重查受理再转交委派结果；转交落盘后，在写 `done` 的事务内再核受理和正文。期间断电按原编号补确认；若转交后证据消失，已落盘的转交不撤销，交接退回可重试并保留说明。占用、恢复、复用和投递统一只查目标原件或任意状态回执是否存在。原件 JSON 损坏、内容为空数组或没有非空文字也算受理：隔离目标，不改写、不重投，按记录目标补缺失配置，完成后保留说明正文；原件含非空文字或正常消费后完成时清除正文。开闸前也核对交接队首，完成后重启仍隔离空原件；普通信箱空数组不变。登记或确认写入失败只报失败并放行来源，保留 `delivered` 供下次补齐，不重发。标题种子按会话去重，目标已有不同技能或阶段标记时不覆盖也不移动指针，缺失或相同时仍可从原会话补移阶段指针，目录刷新可以重复。
- **直接投递**　构造原文后复核来源末轮、安全点和目标设置，`delegateStatus()` 仅提供在办状态和当前可读的未读结果引用，结果正文由目标获授权后用 `AgentResult` 分页读取，按 `peer` 来源送入目标信箱。目标设置随本次交接保留，不按时间失效。`HandoffStore` 共享引擎库连接，外部动作前以 FULL 同步提交。一次保存说明、最后回合、目标设置、两个编号和委派通知引用，再按固定编号投递。目标已受理后抛错仍保留投递中记录。即使旧版退回了带失败标记的 `prepared`，重试和恢复也先核对目标信箱中的同编号消息，已受理直接转 `delivered` 补确认，不改选、不重新整理或投递。未受理的失败后用户再次发起可改选目标并复用说明，有新回合则重写。重启只看信箱受理证据，不看失败标记。已受理待确认仍占用来源；未受理的 `prepared` / `delivering` / `delivered` 一律不占用、不续投，标未读并提示交接中断，重订阅和再次重启仍可见。用户发消息或重新发起时清除，`dismissed` 只消除提示，不销毁说明和编号；来源排队消息已开新回合时，重试须重新整理。因新回合作废或取消进入 `interrupted` / `cancelled` 时同步清除说明正文。只有永久删除来源或目标才清除关联记录；移入回收站不清除，已受理的仍可补登记和确认。本机实际创建后确认结果并推送 `done` 和 `newSessionId`。取消或失败会补投待送达通知。未受理时即使预写和失败标记都没写进库，也不自动重投；投递前断电同样给出中断提示。
- **新会话套用与纪要提示**：`Handoff.deliverSaved` 将目标设置和带来源的说明交给新会话信箱；接收方只信本机发来的 `handoff`（跨机消息不能指定本机新会话的账号 / 模型），`entries.session` 新建会话时按 `handoff.engine ?? 原会话引擎` 建：Claude 走 `applyHandoffTarget` 绑定账号并写模型配置，带交接来源或已接入账号服务时目标复核失败即拒绝，不能改派默认账号；Agy / Codex / Pi 独立构造 `{engine, model, effort}` 后 `validateSessionConfig` 绑定账号：Codex 接受 `CODEX_EFFORTS` 或 `'default'`（缺省/非法落 `'default'`），Agy 仍限 low..xhigh（缺省/非法落 `medium`），Pi 按目标模型元数据保留动态 effort（安全语法；缺省用模型 defaultEffort/声明顺序首选，efforts 为空时用 none，不补四档）并按模型表再校验。来源行后的说明行换成交接文案（`appendSessionMsgFooter(..., {handoff:true})`）。旧整理指令的 `notesCopied` 不代表直接交接正文省略纪要；`entries.session` 新建时复制整个目录并通过 `queueInitNote` 注入 `HANDOFF_NOTES_COPIED_NOTE`。空目录或复制失败用 `HANDOFF_DECISIONS_NOTE`，晚到的复制失败另补原纪要。普通新建不复制。程序传入 `handoffFrom`，协调器在受理后经 `SessionStore.setOrigin` 写持久化 `handoffOrigins[新会话id]={sessionId:原会话id}`（`forget` 时清理）；普通本机新建通过同一 `Handoff.created` / `registerTarget` 登记 `sendOrigins`、继承阶段并通知目录，不触发交接确认或覆盖标题。跨机消息只走 `entries.peer`，登记来源时同步通知自动置顶变化，不通过普通用户发送指定对端。会话摘要 `SessionSummary.origin` 下发 handoff 或 send 来源，侧栏据此把原会话收在新会话下。
- **额度到点自动动作**。只有 `rate_limit` 且 `waiting` 时才能通过 `POST /api/sessions/:id/retry-action` 设置 `retry / handoff / switch / compact`，服务端广播并落盘。选择 `retry` 清除 `onReset`。
  - `compact` 需同时传 `compact: {account, model}`，保存为 `onResetCompact`。取消或改选其它动作清除目标。立即执行用 WS `retry.compact`，与到点执行共用[额度压缩流程](quota.md)。
  - `onReset==='handoff'` 到点即登记，不要求原会话空闲。`Retry.reset` 调用 Manager 提供的 `handoff` 动作，按 `resetHandoffRequest` 取记忆中的目标，目标无效时回退到原账号及其默认模型与强度，失败时 stop 转 `stopped`，原因「交接失败：…」。
  - `onReset==='switch'` 走 `Retry.reset` 的 `switch` 动作：按当前会话引擎重新比较[额度](quota.md)，不直接沿用停止时的建议。取目标账号在该引擎的 `defaultConfigForAccount(id, pick.account)`；非 Claude 没有模型记忆和缓存时只加载目标模型，加载后复核候选，没有可用模型不换号。异步选号和补查后，复核获选账号、引擎，并由 `Retry.canSwitch` 按原停止记录重算到点条件和临时占用。压缩、进程替换等占用保留原排期，释放后下次轮询重新选号；记录已换新则不提交。通过后向 `coordinator.run` 提交 `switch-account`（`by: 'system', reason: 'quota'`，携带模型、强度及 `run: true`） 切号并重跑原请求，不改交接设置；人工未决等正式准入拒绝不按忙碌处理；无可用账号、切换失败或返回后未进入重试时，仅将仍有效的原停止记录转为 `stopped`（清 `onReset`），原因「切换账号失败：…」。
- **停止提示条** `StopNotice.tsx`：传了 `onHandoff` + `onHandoffNow` 时，额度等待、请求异常等待、stopped、gave_up 用同一套操作：[下拉 重试 /（传了 `onSwitchNow` 时）切换账号执行 / 交给新会话][立即执行]，选「交给新会话」时多出 [设置]，waiting 时末尾保留 [取消]。
  - 额度等待时（`rate_limit`、`waiting`、有 `retryAt` 和 `onResetAction`），提示「已达额度上限 · {倒计时}后重置」。在「到点后」下拉中选自动重试、切换账号执行、交给新会话或压缩后继续执行。当前值取 `stop.onReset ?? 'retry'`，修改后先在本地选中，再调 `api.setRetryAction`，失败时动作和目标一起退回。选交接时下方显示 `handoffSummaryText`，选切换账号时显示 `switchSummary`。
  - 有可用目标时才提供「压缩后继续执行」。`useSessionAccount` 在原绑定失效时不提供借号选项，否则排除当前解析账号，只列同一主引擎下其它已登录且未停用账号。选择压缩账号或展开模型下拉才加载目标模型。Claude 复用 `/api/models` 缓存与映射名，Agy / Codex / Pi 复用交接框按引擎和账号加载的模型表。`ConversationView` 把 `compactAccounts`、`compactChoices`、`compactModelState` 和 `onNeedCompactModels` 传给 `StopNotice`。保存到点压缩目标时校验非 Claude 模型，执行时缺少该账号的非空模型表再按目标补查。
  - 压缩账号、模型分开选。显式选账号后等待模型，优先沿用匹配的保存项，否则取首项。换模型也保存。挂载、广播和单独展开下拉不改写到点动作。立即执行由 `MainApp.onCompactNow` 发 `retry.compact`。已保存目标缺失或失效时在卡内提示，不自动改选。压缩进度仍由 `CompressionStatus` 展示，`stop.error` 在卡内显示至再次操作。
  - 其余状态下拉只在本地生效，选项「重试 / 切换账号执行 / 交给新会话」；选中「切换账号执行」当场调 `onSwitchNow` 打开切换账号框（与侧栏「切换账号」同一能力，框内默认选中 `stop.suggest` 账号、可改选、可改模型 / 思考程度），主按钮随之变成「切换账号…」，再点一次也能打开框。
  - 「立即执行」：选重试调 `onRetryNow`；选切换账号执行调 `onSwitchNow`（打开切换账号框，不进入异步 busy）；选交接等待 `onHandoffNow`，进行中按钮「正在交接…」并禁用，失败原因显示在提示条下方（`.cz-flow__stop-sub--error`）。
  - 没有 `onHandoffNow` 时退回旧按钮（waiting [立即重试][取消]，stopped [重试]）。`retrying` 和 `compacting` 只显示进行态。提示条用 `flex-wrap` 适应窄屏。
- **预览**：`/?dev=shell&handoff=1`（无记忆）、`&handoff=saved`（有记忆）、`&handoff=running`（运行中，无委派）、`&handoff=delegates`（运行中，固定 3 个活跃委派）、`&handoff=settings`（只保存设置）、`&handoff=engines`（可切引擎）、`&handoff=long`（长会话名与账号名）、`&handoff=agy`（记忆为 Agy）、`&handoff=empty`（Agy 无可用账号）、`&handoff=claude-only`（不给 targets 的旧样子）；`/?dev=flow&stop=rate_limit`（额度倒计时）、`&stop=rate_limit_switch`（到点切号 + 小字）、`&stop=rate_limit_handoff`（到点交接 + 小字）、`&stop=quota_stopped`（额度停止）。其他场景、等待提示条及失败模拟见[交给新会话](../sessions/stream-load.md#交给新会话)。预览模拟提交结果。活动委派不计入等待，主轮运行时提示将等待安全点。

## 踩坑

- 首轮按信箱原件使用正确模型，不代表下次发送仍有配置。`state.json` 异步写入，受理后立即断电可能同时丢失来源和配置；不能只查首轮启动参数，须在第二次重启后再查绑定、配置与来源。旧版已经清掉正文的 `delivered` 仍补来源等登记，但没有正文时不补标题种子。

- Codex 的 waiting 为 null 时仍可能有委派。Agy 和 Pi 每 500 毫秒轮询一次，Agy 还会把同一批委派同时计入 delegates 和 awaited。准入和最后一项结束时用引擎的 syncJobs 复核旧计数，额外的后台任务仍阻塞。Claude 的 idle 注入到实际开轮之间仍显示空闲，准入用 `waitingDetail(true)` 核实排队和后台任务。只等委派时用 `settleWaiting()` 复核，必须收到主轮 result 才能结束等待。

- 到点交接与「立即执行」只使用新会话设置，「设置」只保存。`GET /api/sessions/:id/handoff-prefs` 只返回本次停止来源键的有效目标；摘要、立即执行和到点均走 `Manager.resetHandoff` → `resetHandoffRequest`。立即执行 POST 带 `reset:true`，服务端重算，不信任预览值、不写回；普通手动 POST 仍只传 `{target}` 并记录。预览不探测模型；执行时冷目录才发现模型失效，立即和到点均只回退一次。原会话不启动整理轮，不更换账号或模型。
- 交接框默认值只在挂载时算：prefs 没读到就挂载会用错默认值，所以 `useSessionAccount` 等原始 `handoffPrefs` 返回后才渲染框，失败提示重新打开。停止条预览单独防迟到，加载时禁交接，失败点「重试读取」不执行。换号等待条取消或强制停止失败时显示原因并恢复按钮。
- 只有程序交接可复制本机纪要。整理轮禁止用 AgentStart 新建独立会话，仍可向已有普通会话追加；普通信件不能指定交接配置或导入纪要包。

## 关键变更

- 第一批（fcf66b2）：会话绑定账号、换号接口带模型与思考程度、去掉自动换号。
- 第二批：交接框、交接设置记忆、到点自动交接、停止提示条改造、标题栏「交给新会话」按钮。
- 第三批：停止提示条统一为「下拉 + 立即执行 + 设置」、交接设置 PUT 接口、到点交接使用记忆的新会话组、会话行菜单「交给新会话…」、下拉全部换成项目 `Select`。
