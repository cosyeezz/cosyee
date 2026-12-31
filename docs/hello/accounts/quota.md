---
paths:
  - server/src/claude/manager.ts
  - server/src/stops.ts
  - server/src/workspaces.ts
  - server/src/server.ts
  - server/src/accounts/pi.ts
  - server/src/engine/adapters/pi/
  - server/src/engine/adapters/agy/
  - server/src/usage.ts
  - server/src/engine/adapters/claude/protocol.ts
  - server/src/engine/adapters/codex/pool.ts
  - shared/src/engine/contract.ts
  - web/src/core/accountStore.ts
  - shared/src/quota.ts
  - server/src/accounts/quota.ts
  - server/src/accounts/quotaService.ts
  - server/src/accounts/account-snapshot.ts
  - shared/src/accountSnapshot.ts
  - web/src/app/useEngineData.ts
  - web/src/ui/header/accountAvail.ts
  - web/src/ui/sidebar/AccountMenu.tsx
  - web/src/ui/sidebar/AccountQuota.tsx
  - web/src/ui/sidebar/quotaBoardData.ts
  - server/src/checkin/service.ts
  - server/src/checkin/guestCodeBuddy.ts
  - server/src/accounts/account-observation.ts
  - server/src/accounts/sources/
  - server/src/accounts/account-collector.ts
  - server/src/accounts/shared-probe.ts
  - server/src/accounts/index.ts
  - server/src/accounts/account-service.ts
  - server/src/accounts/agy-status.ts
  - server/src/accounts/agy.ts
  - server/src/accounts/codex.ts
  - server/src/accounts/dsh.ts
  - web/src/ui/composer/Composer.tsx
  - web/src/ui/usage/UsageMeter.tsx
  - server/src/http.ts
  - shared/src/protocol.ts
---

## 概要
- [客体 Claude 订阅](guest-credentials.md)的采样绑定使用 VM、账号 ID 和仓库代次，不采宿主凭据文件时间戳。停机时不为刷新启动虚拟机。

- 统一额度窗口类型与唯一严重度规则在 `shared/src/quota.ts`：`UnifiedQuotaWindow` / `UnifiedQuotaSnapshot` 统一承载 `kind`、`label`、`usedPercent`、`resetsAt`、`sampledAt`、`severity`、`rejected`、`unavailableReason`；严重度全仓库只算一处（`quotaSeverity` / `quotaRemainTone`：`usedPercent >= 75` 为 `warning`/黄、`>= 90` 为 `critical`/红，即剩余 `<= 25%` 黄、`<= 10%` 红），同时集中提供 Codex/Agy 窗口分类、过期过滤与看板窗口筛选。七类账号（Claude、Kiro、Antigravity、Codex、CodeBuddy、DeepSeek、Pi）原始额度转统一窗口的纯函数在 `server/src/accounts/quota.ts`（`usage.ts`、`agy-status.ts`、账本采集与前端展示均共用此口径）。 上游明确给出的状态（`rejected`、`allowed_warning`、限额自带的 `severity`）作为 `quotaSeverity` 第二个参数传入，只加重颜色、不减轻。已到重置时间的窗口保留并在该窗口标 `expired`，隐藏还是提示「重置待确认」由使用方决定。Claude、Agy、Codex 的本机和 VM 窗口用 `quotaRejected` 识别明确拒绝，明确允许用 `quotaAllowed`，转换及观测白名单保留 `rejected`，不能由红色反推。Agy 本机和 VM、Codex 查询与推送遇到明确拒绝但无百分比时保留 null，显示「上游拒绝」，不以旧值回填；任一有效窗口被拒绝，换号就显示「上游拒绝」且不推荐。
- `AccountSnapshotIndex` 在整帧和增量行上投影 `unifiedQuota`。圆环、换号、看板和菜单详情共用窗口；Kiro 原始计数、CodeBuddy 积分与 DeepSeek 钱包明细放在 `detail`。公开的 `quota`、`credits` 仅含状态和时间，不含原始值；管理页、侧栏与 `accountView` 的额度数值也来自统一投影。换号和圆环过滤到点窗口，看板保留并显示「待确认」。整行和圆环颜色由 `worstQuotaSeverity` 取有效窗口中最严重的，数字仍取剩余最少的，两者可以来自不同窗口。两端用共享 `quotaAdviceUntil` 判断推荐期限，按采样时间老化；`failed`、`expired`、没有完整成功或完整失败后只有局部更新（保留 `fullFailureAt`）不参与，`resetPending` 只排除已到点的窗口。网页在推荐时复核截止时间。
- 轮末通知、Claude 限额事件与停止换号建议使用同一个 `QuotaService`。完整采集绑定原址凭据指纹（Claude 订阅凭据、Agy 令牌、Codex 登录文件、CodeBuddy 积分凭据及退出标志（`.logged-out` 或 `.logout-origin.json` 均停止推荐）、Kiro 代理的本地绑定配置）。Claude 另核对 `.claude.json` 的 `oauthAccount` 身份（优先账号 UUID，缺失时用归一化邮箱），Claude 和 Agy 只在文件修改及变更时间均已稳定两秒且元数据未变时复用身份缓存；启动次数、项目记录和显示名改写不失效、不写库、不推送。观测、采集、轮末和建议即时读取核对；增量提交后在投影栈外复核。凭据改写（包括续期）、身份变化或失证就推送 `bindingLost`，两端保留历史窗口但停止推荐，直到新的完整成功。普通快照建好索引后整帧投影不读盘；首次为可读的 VM Kiro 账号建索引时，同步检查路径元数据（`lstatSync`、`realpathSync.native`）。指纹不进公开帧。`get` 在 60 秒后先给旧值并后台取新，失败退避 30 秒，轮末按完整采集时间节流 180 秒，绑定失效可立即补采，成功后重新计时，失败仍退避 30 秒；请求取消只结束自身等待。成败以采集返回值为准，时效一律由 `fullSample` 判断：看 `fullAt`，CodeBuddy 只看积分的抓取时间，从未取到积分就算没采集过。采集走 `AccountService.collectQuota`，不复制当前额度、不重复写账本。Claude 流事件、Codex 额度推送、CodeBuddy 模型帧与回填只改对应窗口（`partialQuota`），`fullAt` 保留最近一次完整采集时间；CodeBuddy 模型窗口随积分推荐期限一起失效。
- 引擎 HTTP 接口不提供额度直读；网页从账号快照取值。VM 桥和 Agy 连通性测试仍通过 `LocalEngine.quota` 读取。Claude、Agy 的 VM 账号采集由 `AccountCollector` 按账号合并，Agy 会话不另起额度查询。Agy 本机连通性测试按账号合并，成功后独立回读一次，不复用周期额度。
- 登记和旧库补验异步解析目录真实位置，`directory_place` 与用户选择的 `place` 分存；推断标记独立于本次核验成败，未明确选择的隔离别名重启补验也可纠正为 VM，冲突不改用户选择，拒绝采集和换号。隔离订阅列表、换号校验和停止建议使用已登记位置与登录观测，不同步探文件、不唤醒虚拟机。停止建议复用同一次列表去重和登录判断，另按当前凭据复核额度绑定。同步停止建议排除隔离订阅；异步并行核对同一采样的凭据，首轮共享在途检查，整批最多等五秒，证明只用于当次选择。单选只强制重验非最后完成的获选账号，失效则剔除重选；自定义聚合并发重验全部持证候选。同批微任务内完成就收尾；若等待慢同伴跨过了本批微任务且仍有存活证明，则在原五秒预算内再并发复验一次，即使慢同伴失证后只剩一个候选也要复验。预算耗尽后不再发起复验。超时舍弃本批隔离证明。仍是原停止记录才补发建议；自动换号取候选、执行前分别复核。旧复核不能撤销新采样。隔离 Claude 订阅完整采集前后异步核对公开身份和凭据指纹，一致时建立绑定并恢复最多 15 分钟的推荐；异步查询、启动播种和周期采集再核验（在三分钟节流判断前），无法同步证明归属的实时事件不写回。除单独验凭的钱包外，未绑定采样凭据一律只展示历史，不因缺绑定反复提前补采，未登记身份也不豁免。
- `fetchVmQuota` 状态检查与额度请求共用 20 秒期限，不启动虚拟机。取消信号经账号门、位置检查和链路请求传给客体驱动，不把信号对象写进 JSON。Codex 从虚拟机检查到最后一次 RPC 共用 20 秒。Agy、Codex 驱动不再缓存额度，每次实际调用都读上游；Codex 的限额推送仍转交账号侧，不替代查询。停机或出口不可用时保留账号库原观测和检查时间，不记失败；引擎只缓存模型列表，远端注册中心不提供额度方法。虚拟机 Kiro 不支持余额读取。
- 网页对统一快照中未知的百分比按[看板规则](quota-panel.md)展示、筛选，不当作已用零；`usage.ts` 对 Claude 本机和 VM 缺失的百分比都保留 `null`，不影响真实零值。
- 网页额度圆环只读[共享快照](account-snapshot.md)。`MainApp` 按引擎的 `family` 和账号 ID 取未停用、已登录的行，以行上的认证字段排除非订阅账号。`MAIN_ENGINES` 的 `ui.meter` 区分轮末通知采集（Claude 订阅、Codex ChatGPT）、只展示快照（Agy）与不展示。`snapshotUsageForMeter` 只接收 `ok` 和 `resetPending`，排除百分比无效或已到重置点的窗口。没有有效窗口就不显示，不拿 Kiro 或 CodeBuddy 余额当订阅额度。
- `Composer` 把 `usageTarget` 传给 `UsageMeter`。会话从运行转为空闲时，只有授权仍有效、当前会话与视图一致且目标未变，才为 Claude 订阅或 Codex ChatGPT 发 `POST /api/accounts/turn-end`。只收本机界面会话的 `{ session }`，拒绝代理令牌和远端请求。服务端按当前绑定复核引擎、账号和登录状态，返回 202，不回额度。切草稿、切会话不查询。Claude `rate_limit_event` 只更新当代账号的 5h / weekly，保留 shares 和模型窗口，不推进完整采集时钟。
- Agy 管理器不存额度副本。列表和重置窗口从账号库读，核对原址身份；检测复查走 `AccountCollector.immediate`，必须有新的完整成功样本。停用诊断的回读只随本次结果返回，不成为重新启用后的当前额度。
- Agy 主会话的 `usage` 表示上下文用量，主会话 PID 不能证明仍是同一身份和代次。网页轮末不为 Agy 另起额度 CLI。新引擎 Agy 适配器在进程就绪（`onProcReady`）或一轮结束（`turn.end`）时调用 `agyAccounts.refreshFromLiveProc`从存活进程读取语言服务（LSP）补采额度，并按账号身份和代次校验。主会话和其他文本任务不保证轮末即时刷新，另靠常规采集或按项刷新。Agy CLI 1.6.5+ 内置 Language Server HTTP 接口（`GetUserStatus` / `RetrieveUserQuotaSummary`）强制校验 `x-codeium-csrf-token` 请求头，`agy-status.ts` 与 `engine/adapters/agy/protocol.ts` 先从 `log/acp-server-*-<pid>.log` 取 `httpPort`，再读取 `<accountDir>/daemon/cli_<httpPort>.json` 校验 `pid` 与 `httpPort` 一致后携带 `csrfToken` 请求，不兼容无 `daemon` 文件的旧版。
- Agy 主会话命中额度时，从回复原文的 `Resets in …` 解析重置时长，换算为 Unix 秒写入停止信息和 `rateLimit` 事件的 `resetsAt`。原文未写时长且未达自动重试上限时，按 `RATE_LIMIT_FALLBACK_MS` 兜底等 5 分钟。
- Pi 无额度查询接口。快照 `quota.status` 是 `unavailable`，统一额度无窗口；兼容列表不提供原始 `quota` 字段，会话 usage 为 null，不表示已耗尽。RPC 错误或回复开头的 429 等文本仍可触发 rate_limit 停止（`server/src/engine/adapters/pi/`、`server/src/accounts/pi.ts`）。

### 采集与时效

- `accounts/sources` 中各族的 `parseQuota`、`parseCredits` 决定观测通道，`resetProbe` 决定是否接受重置探测状态。`mergeObservation` 统一合并时间和失败状态。Pi 没有额度通道，能否刷新取决于注入的本地登录读取能力。
- 启动和重新启用先限并发补本地身份，不靠打开管理页触发。`AccountCollector` 按键登记，默认并发 2，正常间隔 5 分钟，暂停会推迟采集，失败翻倍退避至 60 分钟。暂停和退避只管周期采集，手动刷新照常执行，失败也不改还没到点的周期计划；暂停只撤下在途的周期采集，排在后面的手动请求接着执行。`POST /api/accounts/refresh` 只刷新一项。收到 `refreshed: false` 先应用回执中的观测，再提示未能刷新。
- [按位置去重与默认选择](account-snapshot.md)以快照为准。侧栏 DeepSeek、CodeBuddy 已安装或有账号就展示，`installed` 只代表本机。
- DeepSeek 列表和账本从同一账号库观测读取钱包，按目录、身份、登录和凭据变化过滤。平台凭据没有可直接比对的稳定用户标识，成功核实身份并取得钱包时随观测保存 `credKey` 的不可逆摘要，不对外投影。重启也要核对；摘要缺失或不符就隐藏，明确异身份则撤销对应凭据的证明。令牌续期写回后不沿用旧证明，列表补采或周期采集重新确认同号并取得余额后恢复展示。官方密钥仍核登记摘要。管理器只缓存探测状态和联系信息，不保存钱包。列表补采和轮末刷新在绑定后进入 `AccountCollector`，未绑定不直连。
- DeepSeek 虚拟机账号通过 `placement.vmFetch` 在账号沙箱并行读取平台身份和钱包，官方密钥只查余额，自定义接口不查官方余额。运行中超时、断网或读正文失败只更新失败检查时间，保留上次余额和采样时间，普通列表 60 秒后才重试；重启后也可展示数据库的原采样。停机（含请求返回 `vm_not_running` 后已重启）、主动取消、账号移除、换代或换位置不记失败，不延迟下次重试。只有主动测试连接申请启动，模型和会话沿用 ACP 的位置路由。
- Codex 列表的 `installed` 只表示本机安装；虚拟机账号独立参与默认选择和同位置去重。模型、账号、额度经账号位置读取，续期交给对应位置的 CLI。列表和重置窗口只读同身份的账号库额度，推送只合并命中的窗口。列表按最近完整查询判断：成功从 `fullAt` 起保鲜 60 秒，失败从 `fullFailureAt` 起退避 30 秒，局部推送不改这两个时间。额度或登录检查时间仍在未来时，列表按单调时间每 60 秒最多发起一次完整查询，写入时间越过发起时已知的未来检查时间。重置回读与手动测试成功后的缺额补采共用 `AccountCollector`，没有新的完整观测就不把旧值当回读结果。停机不更新登录或额度检查时间，保留已有快照；API Key 没有订阅额度。自动重置探测在停机时延后，不申请开机；用户点“测试连接”（订阅账号走手动探测）和发送消息可按需启动。
- Claude 本机订阅和 Codex 重启恢复、绑定前开启探测都只登记账号和代次，等 `AccountService` 建好索引并绑定 runner 后复核资格，每个有效计划启动一次。Claude 订阅窗口只读当前已登录身份的账号库观测，真实 0 有效；回读与测试成功后的补采只有在同代完整观测 `fullAt` 推进且成功时才返回新值，局部更新不算。`subscriptionProbe` 遇到已发出的周期采集要排在后面再做一次完整查询，与手动刷新合并；停用、已删除、独立目录和同族 API（含 Kiro）不走此入口。
- 周期、手动和 Claude/Agy/Codex/DeepSeek 管理器的后台补采在 `AccountCollector` 内按账号合并；轮末通知和按项刷新也走同一采集器。以下是上述 Claude 完整探测以外的通用规则：非手动请求共用在途结果；手动请求遇到未出队的就地升级，遇到已发出的非手动采集则等它结束再追加一次，多个手动只追加一次。`immediate` 是即时查询入口，不受暂停和退避限制，但仍查资格和代次，也不改周期节奏。共享采集通过 `SharedProbe` 分别等待，暂停周期任务或调用方取消只退出自己的等待，最后一个等待者退出才因取消中止请求；整体关停、账号失效或超时仍可中止整次采集。出队后计时 30 秒。取消可先应答，采集回调退出才释放名额和采集租约，不代表桥接后的驱动已退出。
- 先核登记、原址、代次与登录。Claude 来源必须提供 `currentUsageGeneration`，核验异常不能放行。隐藏的本机默认只核身份，Pi、API Key 等只更新适用的本地观测。后台可跳过 3 分钟内的新鲜额度，手动不走此捷径。Claude 订阅、Agy、Codex 直读要防等待期间身份变化或更新的事件被旧请求覆盖。账本记录与当前观测分开，不能用旧账本反推当前可用。
- `checkedAt` 是检查时间，`fetchedAt` 是有效样本时间。登录、资料各字段、额度、积分、测试与探测分开比较时间，同一通道同刻先到者保留。CodeBuddy 按模型自己的 `at` 合并。新检查带回旧缓存不能续时或清除失败。失败保留旧值和抓取时间，没有成功样本就没有数值。时效投影保留失败，成功样本满 15 分钟或积分组到期标 `expired`，未过期但窗口到点标 `resetPending`，不自行恢复到满额。短令牌到期不代替登录检查。
- CodeBuddy 快照和默认选择按位置区分身份；本机没有 CLI 且存在虚拟机账号时只在虚拟机中选默认，未知登录仍可候选。主账号的绑定登录观测只来自本机。
- CodeBuddy 的模型额度和签到积分只读账号库，按各自的观测时间判断成败。模型响应和会话记录回填不改变积分状态；不再读写或删除 `codebuddy-quota.json`。列表不另查积分，手动刷新必须向上游取新；失败保留上次成功值和时间。`checkin.json` 只在正常保存时去掉当前余额、采样时间、分组和积分包；保留签到记录、开关和每日首末值。仅有旧文件时余额未知，首次采集不以旧副本计算差额。
- CodeBuddy 的模型额度和签到积分分开。管理器与签到服务均由 `placement.vmProbe` 在账号绑定线路上启动短时客体进程。`checkin/guestCodeBuddy.ts` 只接受固定入口，在客体核对 UID 摘要和登出标记，用 CLI 同名目录锁刷新，原文未变才原子替换。宿主只接收白名单状态、业务码和积分，不接收令牌、上游错误或请求头；采样绑定为仓库代次。停机时总览跳过客体凭据预检，自动调度只排可用账号；开机按当天记录重排，不重复提交。单独换位置不一定换代，自动签到等待后、状态和签到返回时复核位置及客体代次，读取签到凭据时就固定采样指纹，查余额前、回包和写库时复核，位置或指纹变化静默丢弃旧请求结果，不把旧余额记给续期后的凭据。网关候选、主账号绑定和密钥解析仅接受本机来源。`checkin` 按 `balanceGeneration` 核来源，无归属、旧代或迟到的余额不显示、不挡新代首次刷新。新代首次成功不继承旧代日期基线、分组或失败侧的积分包，同代失败保留旧值和时间。签到历史和开关不随余额清空。Claude 主代理关联源账号，不复制积分。
- Kiro 主会话和委派轮末共用 `QuotaService` 的完整查询时钟及账号采集器。余额只查已就绪代理的单个凭据，不启动代理；手动刷新另核对邮箱。引擎和账本不另存当前余额，验收通过后才记一次账。
- Kiro 只认当代原目录、同一代理周期里核实的凭据。确认值失去时效后当前状态是 `unknown`。只有代理就绪、仍已登录、非旧版配置核验有效时才可能展示 `lastCredential`，不从上一行、登录或余额补造。余额刷新后重验目标与采样时间，过期、到重置点或未更新的历史余额不能充作本次成功。同一凭据及分组核实后只校正邮箱不换代，真实重登换代。

### 停止换号建议

- 百分比缺失或不是有限数字时按未知保存，不当作已用 0%。Claude 同周期事件独立合并百分比和拒绝状态，缺字段沿用旧值；子窗口缺状态时采纳对应顶层状态，首次只补重置时间保留旧百分比和拒绝；重置时间双向相差不超过 30 秒算同周期（与重置探测共用 `sameQuotaCycle`），早超过 30 秒的局部窗口忽略（Codex 推送同样逐窗口忽略），晚超过 30 秒或旧窗口到点不继承，完整查询仍权威。未知不参与账本数值采样和重置比较，真实已用 0% 仍有 100% 余量。
- `suggestAccountByQuota` 只比较可运行且最近完整查询成功的账号。超过 60 秒只表示应刷新，最近完整成功满 15 分钟就不再推荐，局部事件只更新展示和拒绝，不延长推荐期限；两端共用 `quotaDecision`；排除到点或不可用的窗口后，任一窗口被拒绝、百分比未知或无余量，都不推荐该账号。停止记录的 `suggest` 仅在当前快照仍有有效额度且未停用时用于摘要和弹框初选，截止时重新判断；rate_limit 仍记 `delegateQuota.noteFailure`（委派路线用），下一轮成功 `noteSuccess`。
- `suggestSessionAccount` 在 `rate_limit` 停止和[到点切换](handoff.md)执行时分别按当前会话引擎筛选，排除当前账号、其它引擎及当前位置不能运行的账号，再按所属账号族读取 `QuotaService.peek`。Claude 仍只推荐订阅账号；Pi 还须匹配当前模型的提供方，目前没有可靠额度时不推荐。观测变化不触发切号。

### 额度停止后压缩再继续

- `Manager.executeQuotaCompact` 处理 `retry.compact` 和到点的 `executeResetCompact`。只接受等待额度重置的空闲会话，核对同一主引擎下的其它已登录账号及模型。先把 `state: 'compacting'` 和 `quotaCompact` 写入停止记录并等落盘，再临时换号。快照记切出、压缩、切回阶段，以及原账号、绑定形态、完整配置和目标；cloneQuotaCompact/workspaces 清洗保留 Pi 动态 effort（none/minimal/自定义安全值）与 Codex 扩展档位，其他引擎仍保持原档位规则，重启恢复不丢原配置。
- `stops.ts` 校验旧快照强度时先看原配置，再看绑定中的引擎，缺失才用 `DEFAULT_MAIN_ENGINE`。绑定格式不随默认引擎改变：`kind: 'claude'` 配 `boundAccount`，不能混用其他引擎的 `engine.binding`。
- `startDirectCompact` 直接发 `/compact`，等待上限 10 分钟。只有回合正常完成并收到主线程压缩边界才算成功。切回后恢复停止记录，由 `executeRetry` 用原配置续跑，再放行暂存消息。借号时新排队的消息使用原账号配置。续跑同步返回再次限额或发送异常时，保留新的停止原因，暂存消息等重试成功或用户解除停止后再放行。
- 失败、中断、取消或重启均尝试切回，切回成功才回到 `waiting` 并显示 `error`。临时账号期间一直暂扣普通消息；切回失败保留 `compacting`、原账号快照和错误，重启再尝试切回。已到点而失败的动作等用户重新选择，避免每轮轮询重复借号。重启时先按实际绑定判断是否需要反向迁移，避免重复覆盖原生历史。

## 踩坑

- 管理行可保留上次有效值，不等于看板、建议和后台采集可以继续用该账号。停用规则见[停用](disable.md)。
- Antigravity CLI 升级到 1.6.5 后管理账号面板额度显示「查询失败」→ 内置 Language Server HTTP 接口新增 CSRF 校验，未带 `x-codeium-csrf-token` 返回 HTTP 401 `missing CSRF token`，且 `daemon/cli_<httpPort>.json` 在旧进程退出后可能残留 → 在 `agy-status.ts` 与 `engine/adapters/agy/protocol.ts` 读取 `daemon/cli_<httpPort>.json` 并校验 `pid` 与 `httpPort` 后附带 `x-codeium-csrf-token`。

## 关键变更

- 额度用尽时默认只建议其它账号，避免未经选择就切换并重写缓存。用户显式选了到点换号或借号压缩时，由服务端按停止记录执行。
