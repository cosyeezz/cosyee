---
paths:
  - server/src/claude/handoff.ts
  - server/src/claude/runner.ts
  - server/src/engine/agy/index.ts
  - server/src/engine/pi/index.ts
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
  - web/src/ui/header/accountAvail.ts
  - web/src/ui/header/AccountAvailRow.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/header/handoffDefaults.ts
  - web/src/ui/header/modelPick.ts
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/flow/StopNotice.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/dev/shell.tsx
  - web/src/dev/flow.tsx
---

## 概要

「整理后交给新会话」：原会话先用「整理用」的账号 / 模型把未完成的工作写成交接说明，再用 `session_send`（不传 `session_id`）新建会话，新会话首轮就用「新会话用」的账号 / 模型继续。

- **入口**：标题下方操作行的「交给新会话」按钮（`SessionHeader` 的 `onHandoff`，在工作目录与终端按钮之后）；左侧会话行「⋯」菜单的「交给新会话…」（`RowAccountMenu.onHandoff`，在「切换账号」之后；只有一个账号时也有）；停止提示条下拉选「整理到新会话执行」后的「设置」（`StopNotice` 的 `onHandoff`，打开 settings 模式）。
- **交接框** `web/src/ui/header/HandoffDialog.tsx`：两组「整理用 / 新会话用」，顶部「当前会话 {账号}」；每组有账号（项目 `Select`，选项用 `AccountAvailRow` 显示能不能用、标「当前」「推荐」，低于 5% 出警告）、模型、思考程度下拉（都不用原生 `<select>`）；初开、切账号或切类型都不预取模型，展开某组模型下拉才经 `onNeedModels` 加载该目标，关框或切换目标后旧回包不覆盖新选择。两组都须有模型，目录未加载时只沿用该账号已有的合法模型映射，不借用其他账号的选择；Pi 没有加载回调且缺表时仍阻止确认。非 Claude 目录已加载为空时不能提交。下拉选项共用 `modelPick.ts`。Codex 强度下拉只列实际档位，默认项标模型实际默认，未知不补档；换号框同规则。主轮独自忙且确认委派为零时提示「会话正在执行，停下后再交接」。有活跃委派或等待人数为正可请求收尾；重连后人数未知时不拿旧快照阻塞，由服务端判定。提交失败错误显示在框内、不关框。按钮 [取消][交给新会话]。**跨引擎类型**：给了 `targets`（`useSessionAccount` 总会给）时「新会话用」组顶部有「类型」分段控件（复用 `DraftEnginePicker` / `ENGINE_ITEMS`：Claude / Agy / Pi / Codex），「整理用」始终是原会话类型（`sourceEngine`，原会话要 resume 写交接说明）。切类型后账号换成该类型的（原类型优先原账号，其它类型取 `recommendAccount` 额度最多的），模型 / 思考程度取该类型的默认；账号列表没读到显示「正在读取账号…」，没有可用账号显示警告并禁用主按钮；只有同类型才把原账号标「当前」（各引擎账号 id 可能重名）。提交的 `target` 带 `engine`。`mode='settings'`（提示条「设置」打开）：标题「整理到新会话执行 · 设置」，按钮 [取消][保存]，只保存不执行、不受执行中限制，调 `api.saveHandoffPref` → `PUT /api/handoff-prefs/:account`（账号须为 `default` 或已登记账号）。
- **默认值** `handoffDefaults.ts`：有原账号（会话交接前的账号）的记忆就用记忆；没有时整理 = 原账号 + 会话当前模型 / 思考程度，新会话 = 原账号 + 该账号默认模型（`defaultModelConfig`：`accountConfigs[账号]` → `defaults` → 首项）。偏好不能修复失效绑定，原绑定不可用须显式改绑。Pi 按可用档位、defaultEffort 和声明顺序拟合，不补四档。Codex 用 fitCodexEffort 收敛，空默认 `'default'`，能力未知保留。
- **记忆**：服务端 `state.handoffPrefs[handoffPrefKey(原引擎, 原账号)] = {organize, target}`，`target.engine` 缺省 = 原引擎（旧数据兼容）（`workspaces.ts` 的 `sanitizeHandoffPrefs` 丢弃已删账号：organize 按键里的原引擎、target 按 `target.engine ?? 原引擎` 校验；Pi 的 effort 按安全字符集保留动态值，其他引擎仍按原档位规则；`StateStore.setHandoffPref`）。`sanitizeHandoffChoice` / `parseHandoff` 对 Codex 接受 `CODEX_EFFORTS` 与 `'default'`，Pi 按安全字符集保留动态 effort，Agy/Claude 仍 `EFFORT_IDS`。手动交接成功后经 `Manager.onHandoffStarted` 写入，提示条「设置」保存时经 PUT 写入；到点自动交接不写。`GET /api/handoff-prefs` 返回整张表，前端取当前账号那一条。
- **接线** `useSessionAccount.tsx`：交接框按引擎组装 `HandoffTargetSource`。账号和额度取[共享快照](account-snapshot.md)，排除停用，区分登录未知、未登录及 Claude 登录失效。Pi 无额度。非 Claude 用 `api.engines(account, false, e)` 只查目标引擎，按引擎和账号复用缓存及在途请求。记忆按 `engineConfigs[引擎:账号]`，默认取 `engineConfigs[引擎:]`，不继承 Claude 配置。停止提示条小字跨类型时写成「新会话 Agy 账号·模型」。`onHandoff`（当前会话）、`handoffDialog`（框节点，`MainApp` 渲染）、`stopHandoff`（给 `ConversationView` → `StopNotice`：`onOpen`（打开 settings 模式）/ `onRunNow`（按 `resetHandoffChoices` 立即调 `handoffSession`）/ `onSwitchNow`（多账号时打开 `SwitchAccountDialog`，默认选中 `stop.suggest?.account`）/ `onResetAction / summary / switchSummary`）。打开框时读 `handoffPrefs`，不主动探测登录或额度，读到偏好后才渲染框（框内默认值只在打开时算一次）。提交调 `api.handoffSession(id, {organize, target})`。
- **交接准入**　`POST /api/sessions/:id/handoff` 先校验会话、两组账号和模型，整理限原引擎，目标按 `target.engine ?? 原引擎` 校验；保存设置与手动交接都经 `validateHandoffModels` 按目标引擎分别校验。非 Claude 账号先加载对应账号模型表，缺表、空表或模型不匹配均拒绝；Pi 的 effort 按模型声明 efforts / unsupportedEfforts 校验。以 `DelegateJobs.list()` 的 running / resuming 为准，前台后台都算。只要有活跃委派，主轮执行中、纯等委派、已空闲都能请求收尾。无委派仍忙、正在换号或压缩、已有排队消息、待回应卡片、其他后台任务都返回 409，说明具体原因。
- **等待与取消**　`Manager.startHandoff` 有委派时立即返回 202 和 `{ok:true,wrapping:数量}`。同一原会话同时只接受一次交接，期间不接新委派，后来用户消息暂存原队列，结束后放行。WS `handoff` 订阅补发当前进度，无交接发 null。wrapping 的 remaining 为 0 表示仍等主轮，deadlineAt 是毫秒时间戳。主轮和子代理共用 120 秒，超时退出本次交接。同路径 DELETE 只在 wrapping 时取消，返回 cancelled，已发的收尾消息不能撤回。
- **交接暂存**　`Manager.mergedQueueItems` 仅将原会话本次 `heldIds` 中标为 `restart` 的消息在队列快照里改标 `handoff`，含义为「交接结束后发到原会话」。可撤回，不能立即发送。磁盘仍存 `restart`，重启恢复沿用原规则。其他重启暂存、压缩暂存和普通排队消息保持原标记。
- **整理与投递**　主轮和委派都就绪、复核通过后进入 preparing。取消原请求自动重试，同账号调用 `applyModelToSession`，不同账号走原 `performAccountSwitch`，不带 run；Pi 动态 effort 经 pickPiEffort 保留或按模型拟合。暂留的委派结果由 `handoffDigest` 去重后随纪要写入 `buildHandoffInstruction`，压缩卡的原文在整理前按队列复核，仅将未撤回的部分附在末尾。通过 `sendInternal` 以 system 来源发送，清 stop，按原规则记设置。目标配置保留 30 分钟。写信箱失败可在整理轮内重试，本机实际创建后才确认结果、推 done 和 newSessionId。取消或失败会补投待送达通知。
- **新会话套用与纪要提示**：原会话调 `session_send` 不带 `session_id` 也不带 `machine` 时，`SessionMessenger.send` 调 `Manager.takePendingHandoff` 取出 target 放进 `session.msg` 的 `handoff` 字段；接收方只信本机发来的 `handoff`（跨机消息不能指定本机新会话的账号 / 模型），`deliverSessionMessage` 新建会话时按 `handoff.engine ?? 原会话引擎` 建：Claude 走 `applyHandoffTarget` 绑定账号并写模型配置，带交接来源、已接入账号服务或指定 `strictAccount` 时目标复核失败即拒绝，不能改派默认账号；Agy / Codex / Pi 独立构造 `{engine, model, effort}` 后 `validateSessionConfig` 绑定账号：Codex 接受 `CODEX_EFFORTS` 或 `'default'`（缺省/非法落 `'default'`），Agy 仍限 low..xhigh（缺省/非法落 `medium`），Pi 按目标模型元数据保留动态 effort（安全语法；缺省用模型 defaultEffort/声明顺序首选，efforts 为空时用 none，不补四档）并按模型表再校验。来源行后的说明行换成交接文案（`appendSessionMsgFooter(..., {handoff:true})`）。带 `handoff` 的新会话纪要从空白开始，旧决策与约束由交接说明传递。`deliverSessionMessage` 通过 `queueInitNote` 将 `HANDOFF_DECISIONS_NOTE` 注入首轮，提醒只记新决定、压缩时将仍有效的约束写进 `focus`；提示不拼进可见消息，普通新建不注入。`handleMsg` 把 `fromSession` 作为 `handoffFrom` 传入，`deliverSessionMessage` 经 `PlanStore.setHandoffOrigin` 写持久化 `handoffOrigins[新会话id]={sessionId:原会话id}`（清洗、条数上限同 `planOrigins`，`forget` 时清理）；普通本机新建另写 `sendOrigins`。会话摘要 `SessionSummary.origin` 按 plan、handoff、send 的优先顺序下发，侧栏据此把原会话收在新会话下。
- **额度到点自动动作**。只有 `rate_limit` 且 `waiting` 时才能通过 `POST /api/sessions/:id/retry-action` 设置 `retry / handoff / switch / compact`，服务端广播并落盘。选择 `retry` 清除 `onReset`。
  - `compact` 需同时传 `compact: {account, model}`，保存为 `onResetCompact`。取消或改选其它动作清除目标。立即执行用 WS `retry.compact`，与到点执行共用[额度压缩流程](quota.md)。
  - `onReset==='handoff'` 走 `executeResetHandoff`：取值 `resetHandoffRequest`（两组都取原账号交接记忆，target 按其 `engine` 校验，账号失效时整理 = 原账号 + 会话当前模型、新会话 = 原账号 + 该账号默认模型），失败时 stop 转 `stopped`，原因「交接失败：…」。
  - `onReset==='switch'` 走 `executeResetSwitch`：用 `suggestAccount(fromAccount)` 选剩余额度最多的其它可用账号，取 `defaultConfigForAccount(id, pick.account)`，调 `switchSessionAccount(id, pick.account, {model, effort, run: true})` 切号并重跑原请求，不改交接设置；无可用账号、切换失败或返回后 stop 仍为 `waiting` 时转 `stopped`（清 `onReset`），原因「切换账号失败：…」。靠 `activeAccountSwitches` 防止跨轮询重复进入。
- **停止提示条** `StopNotice.tsx`：传了 `onHandoff` + `onHandoffNow` 时，额度等待、请求异常等待、stopped、gave_up 用同一套操作：[下拉 重试 /（传了 `onSwitchNow` 时）切换账号执行 / 整理到新会话执行][立即执行]，选「整理到新会话执行」时多出 [设置]，waiting 时末尾保留 [取消]。
  - 额度等待时（`rate_limit`、`waiting`、有 `retryAt` 和 `onResetAction`），提示「已达额度上限 · {倒计时}后重置」。在「到点后」下拉中选自动重试、切换账号执行、整理到新会话执行或压缩后继续执行。当前值取 `stop.onReset ?? 'retry'`，修改后先在本地选中，再调 `api.setRetryAction`，失败时动作和目标一起退回。选整理时下方显示 `handoffSummaryText`，选切换账号时显示 `switchSummary`。
  - 有可用目标时才提供「压缩后继续执行」。`useSessionAccount` 在原绑定失效时不提供借号选项，否则排除当前解析账号，只列同一主引擎下其它已登录且未停用账号。选择压缩账号或展开模型下拉才加载目标模型。Claude 复用 `/api/models` 缓存与映射名，Agy / Codex / Pi 复用交接框按引擎和账号加载的模型表。`ConversationView` 把 `compactAccounts`、`compactChoices`、`compactModelState` 和 `onNeedCompactModels` 传给 `StopNotice`。保存到点压缩目标时校验非 Claude 模型，执行时缺少该账号的非空模型表再按目标补查。
  - 压缩账号、模型分开选。显式选账号后等待模型，优先沿用匹配的保存项，否则取首项。换模型也保存。挂载、广播和单独展开下拉不改写到点动作。立即执行由 `MainApp.onCompactNow` 发 `retry.compact`。已保存目标缺失或失效时在卡内提示，不自动改选。压缩进度仍由 `CompressionStatus` 展示，`stop.error` 在卡内显示至再次操作。
  - 其余状态下拉只在本地生效，选项「重试 / 切换账号执行 / 整理到新会话执行」；选中「切换账号执行」当场调 `onSwitchNow` 打开切换账号框（与侧栏「切换账号」同一能力，框内默认选中 `stop.suggest` 账号、可改选、可改模型 / 思考程度），主按钮随之变成「切换账号…」，再点一次也能打开框。
  - 「立即执行」：选重试调 `onRetryNow`；选切换账号执行调 `onSwitchNow`（打开切换账号框，不进入异步 busy）；选整理等 `onHandoffNow`，进行中按钮「正在交接…」并禁用，失败原因显示在提示条下方（`.cz-flow__stop-sub--error`）。
  - 没有 `onHandoffNow` 时退回旧按钮（waiting [立即重试][取消]，stopped [重试]）。`retrying` 和 `compacting` 只显示进行态。提示条用 `flex-wrap` 适应窄屏。
- **预览**：`/?dev=shell&handoff=1`（无记忆）、`&handoff=saved`（有记忆）、`&handoff=running`（运行中，无委派）、`&handoff=delegates`（运行中，固定 3 个活跃委派）、`&handoff=settings`（只保存设置）、`&handoff=engines`（可切类型）、`&handoff=agy`（记忆为 Agy）、`&handoff=empty`（Agy 无可用账号）、`&handoff=claude-only`（不给 targets 的旧样子）；`/?dev=flow&stop=rate_limit`（额度倒计时）、`&stop=rate_limit_switch`（到点切号 + 小字）、`&stop=rate_limit_handoff`（到点交接 + 小字）、`&stop=quota_stopped`（额度停止）。其他场景、收尾提示条及失败模拟见[交给新会话](../sessions/stream-load.md#交给新会话)。预览模拟委派人数和提交结果。验收时选中真实会话，从会话头打开交接框，核对实际活跃委派数和按钮状态。从侧栏为运行或等待中的非当前会话打开交接框时，只显示通用提示。

## 踩坑

- Codex 的 waiting 为 null 时仍可能有委派。Agy 和 Pi 每 500 毫秒轮询一次，Agy 还会把同一批委派同时计入 delegates 和 awaited。准入和最后一项结束时用引擎的 syncJobs 复核旧计数，额外的后台任务仍阻塞。Claude 的 idle 注入到实际开轮之间仍显示空闲，准入用 `waitingDetail(true)` 核实排队和后台任务。只等委派时用 `settleWaiting()` 复核，必须收到主轮 result 才能结束等待。

- 到点交接与「立即执行」都按交接设置（记忆）的两组执行，「设置」只保存；服务端 `resetHandoffRequest` 与前端 `resetHandoffChoices` 必须同规则，否则小字和实际执行不一致。
- 交接框默认值只在挂载时算：prefs 没读到就挂载会用错默认值，所以 `useSessionAccount` 等 `handoffPrefs` 返回后才渲染框。
- `handoff` 字段只在本机新建时生效：带 `session_id` 或 `machine` 的 `session_send` 不消费待交接记录；接收方对跨机来的 `handoff` 直接忽略。

## 关键变更

- 第一批（fcf66b2）：会话绑定账号、换号接口带模型与思考程度、去掉自动换号。
- 第二批：交接框、交接设置记忆、到点自动交接、停止提示条改造、标题栏「交给新会话」按钮。
- 第三批：停止提示条统一为「下拉 + 立即执行 + 设置」、交接设置 PUT 接口、到点交接使用记忆的新会话组、会话行菜单「交给新会话…」、下拉全部换成项目 `Select`。
