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

- 统一额度窗口类型与唯一严重度规则在 `shared/src/quota.ts`：`UnifiedQuotaWindow` / `UnifiedQuotaSnapshot` 统一承载 `kind`、`label`、`usedPercent`、`resetsAt`、`sampledAt`、`severity`、`rejected`、`unavailableReason`；严重度全仓库只算一处（`quotaSeverity` / `quotaRemainTone`：`usedPercent >= 75` 为 `warning`/黄、`>= 90` 为 `critical`/红，即剩余 `<= 25%` 黄、`<= 10%` 红），同时集中提供 Codex/Agy 窗口分类、过期过滤与看板窗口筛选。七类账号（Claude、Kiro、Antigravity、Codex、CodeBuddy、DeepSeek、Pi）原始额度转统一窗口的纯函数在 `server/src/accounts/quota.ts`（`usage.ts`、`agy-status.ts`、账本采集与前端展示均共用此口径）。 上游明确给出的状态（`rejected`、`allowed_warning`、限额自带的 `severity`）作为 `quotaSeverity` 第二个参数传入，只加重颜色、不减轻。已到重置时间的窗口保留并在该窗口标 `expired`，隐藏还是提示「重置待确认」由使用方决定。上游明确拒绝另用 `rejected` 标出，不能由红色反推；任一有效窗口被拒绝，换号就显示「上游拒绝」且不推荐。
- `AccountSnapshotIndex` 在整帧和增量行上投影 `unifiedQuota`。圆环、换号、看板和菜单详情共用窗口；Kiro 原始计数、CodeBuddy 积分与 DeepSeek 钱包明细放在 `detail`。管理页采集状态、侧栏卡片和 `accountView` 仍依赖 `quota` 或 `credits`。换号和圆环过滤到点窗口，看板保留并显示「待确认」。整行和圆环颜色由 `worstQuotaSeverity` 取有效窗口中最严重的，数字仍取剩余最少的，两者可以来自不同窗口。换号只用采集成功的额度：`failed`、`expired` 不参与，`resetPending` 只排除已到点的窗口。
- `QuotaService` 尚未装配到 HTTP。`peek` 只读内存投影；`get` 在 60 秒后先给旧值并后台取新，失败退避 30 秒，轮末按完整采集时间节流 180 秒，请求取消只结束自身等待。成败以采集返回值为准，时效一律由 `fullSample` 判断：看 `fullAt`，CodeBuddy 只看积分的抓取时间，从未取到积分就算没采集过。采集走 `AccountService.collectQuota`，不复制当前额度、不重复写账本。Claude 流事件和 Codex 额度推送只改对应窗口（`partialQuota`），`fullAt` 保留最近一次完整采集时间。
- 引擎 HTTP 接口不提供额度直读；网页从账号快照取值。VM 桥和 Agy 连通性测试仍通过 `LocalEngine.quota` 读取。Claude、Agy 的 VM 账号采集由 `AccountCollector` 按账号合并；Agy 会话额度由 `UsageProvider` 合并在途请求，成功缓存 60 秒、失败退避 30 秒、轮末间隔 180 秒。Agy 本机连通性测试按账号合并，成功后独立回读一次，不复用周期额度。
- `fetchVmQuota` 状态检查与额度请求共用 20 秒期限，不启动虚拟机。取消或超时桥接层返回空结果，迟到响应不经此处写回；生产桥未向驱动传递取消。Codex 账号采集的两次 RPC 共用采集期限。Agy、Codex 驱动不再缓存额度，每次实际调用都读上游；Codex 的限额推送仍转交账号侧，不替代查询。LocalEngine 的停机回退仍在。虚拟机 Kiro 不支持余额读取。
- 网页对统一快照中未知的百分比按[看板规则](quota-panel.md)展示、筛选，不当作已用零；旧 `usage.ts` 解析仍可能先把缺失值转成零，待与旧换号入口一起切换。
- 网页额度圆环只读[共享快照](account-snapshot.md)。`MainApp` 按引擎的 `family` 和账号 ID 取未停用、已登录的行，以行上的认证字段排除非订阅账号。`MAIN_ENGINES` 的 `ui.meter` 区分轮末通知采集（Claude 订阅、Codex ChatGPT）、只展示快照（Agy）与不展示。`snapshotUsageForMeter` 只接收 `ok` 和 `resetPending`，排除百分比无效或已到重置点的窗口。没有有效窗口就不显示，不拿 Kiro 或 CodeBuddy 余额当订阅额度。
- `Composer` 把 `usageTarget` 传给 `UsageMeter`。会话从运行转为空闲时，只有授权仍有效、当前会话与视图一致且目标未变，才为 Claude 订阅或 Codex ChatGPT 发 `GET /api/usage?turn=1` 采集通知。响应不回填圆环。切草稿、切会话不发额度查询，换目标后丢弃迟到结果。`UsageProvider.afterTurn` 距上次真正抓取成功不足 3 分钟用缓存。Claude `rate_limit_event` 合并 5h / weekly，保留 shares 和模型窗口，不推进 provider 的抓取时钟，符合当前身份与代次的事件可更新快照。
- Agy 管理器不存额度副本。列表和重置窗口从账号库读，核对原址身份；检测复查走 `AccountCollector.immediate`，必须有新的完整成功样本。停用诊断的回读只随本次结果返回，不成为重新启用后的当前额度。
- Agy 主会话的 `usage` 表示上下文用量，主会话 PID 不能证明仍是同一身份和代次。网页轮末不为 Agy 另起额度 CLI。新引擎 Agy 适配器在进程就绪（`onProcReady`）或一轮结束（`turn.end`）时调用 `agyAccounts.refreshFromLiveProc`从存活进程读取语言服务（LSP）补采额度，并按账号身份和代次校验。主会话和其他文本任务不保证轮末即时刷新，另靠常规采集或按项刷新。Agy CLI 1.6.5+ 内置 Language Server HTTP 接口（`GetUserStatus` / `RetrieveUserQuotaSummary`）强制校验 `x-codeium-csrf-token` 请求头，`agy-status.ts` 与 `engine/adapters/agy/protocol.ts` 先从 `log/acp-server-*-<pid>.log` 取 `httpPort`，再读取 `<accountDir>/daemon/cli_<httpPort>.json` 校验 `pid` 与 `httpPort` 一致后携带 `csrfToken` 请求，不兼容无 `daemon` 文件的旧版。
- Agy 主会话命中额度时，从回复原文的 `Resets in …` 解析重置时长，换算为 Unix 秒写入停止信息和 `rateLimit` 事件的 `resetsAt`。原文未写时长且未达自动重试上限时，按 `RATE_LIMIT_FALLBACK_MS` 兜底等 5 分钟。
- Pi 无额度查询接口。快照额度状态是 `unavailable`，兼容列表的 `quota` 与会话 usage 为 null，不表示已耗尽。RPC 错误或回复开头的 429 等文本仍可触发 rate_limit 停止（`server/src/engine/adapters/pi/`、`server/src/accounts/pi.ts`）。

### 采集与时效

- `accounts/sources` 中各族的 `parseQuota`、`parseCredits` 决定观测通道，`resetProbe` 决定是否接受重置探测状态。`mergeObservation` 统一合并时间和失败状态。Pi 没有额度通道，能否刷新取决于注入的本地登录读取能力。
- 启动和重新启用先限并发补本地身份，不靠打开管理页触发。`AccountCollector` 按键登记，默认并发 2，正常间隔 5 分钟，暂停会推迟采集，失败翻倍退避至 60 分钟。暂停和退避只管周期采集，手动刷新照常执行，失败也不改还没到点的周期计划；暂停只撤下在途的周期采集，排在后面的手动请求接着执行。`POST /api/accounts/refresh` 只刷新一项。收到 `refreshed: false` 先应用回执中的观测，再提示未能刷新。
- [按位置去重与默认选择](account-snapshot.md)以快照为准。侧栏 DeepSeek、CodeBuddy 已安装或有账号就展示，`installed` 只代表本机。
- DeepSeek 列表和账本从同一账号库观测读取钱包，按目录、身份、登录和凭据变化过滤。平台凭据没有可直接比对的稳定用户标识，成功核实身份并取得钱包时随观测保存 `credKey` 的不可逆摘要，不对外投影。重启也要核对；摘要缺失或不符就隐藏，明确异身份则撤销对应凭据的证明。令牌续期写回后不沿用旧证明，列表补采或周期采集重新确认同号并取得余额后恢复展示。官方密钥仍核登记摘要。管理器只缓存探测状态和联系信息，不保存钱包。列表补采和轮末刷新在绑定后进入 `AccountCollector`，未绑定不直连。
- DeepSeek 虚拟机账号通过 `placement.vmFetch` 在账号沙箱并行读取平台身份和钱包，官方密钥只查余额，自定义接口不查官方余额。运行中超时、断网或读正文失败只更新失败检查时间，保留上次余额和采样时间，普通列表 60 秒后才重试；重启后也可展示数据库的原采样。停机（含请求返回 `vm_not_running` 后已重启）、主动取消、账号移除、换代或换位置不记失败，不延迟下次重试。只有主动测试连接申请启动，模型和会话沿用 ACP 的位置路由。
- Codex 列表的 `installed` 只表示本机安装；虚拟机账号独立参与默认选择和同位置去重。模型、账号、额度经账号位置读取，续期交给对应位置的 CLI。列表和重置窗口只读同身份的账号库额度，推送只合并命中的窗口。列表按最近完整查询判断：成功从 `fullAt` 起保鲜 60 秒，失败从 `fullFailureAt` 起退避 30 秒，局部推送不改这两个时间。额度或登录检查时间仍在未来时，列表按单调时间每 60 秒最多发起一次完整查询，写入时间越过发起时已知的未来检查时间。重置回读与手动测试成功后的缺额补采共用 `AccountCollector`，没有新的完整观测就不把旧值当回读结果。停机不更新登录或额度检查时间，保留已有快照；API Key 没有订阅额度。自动重置探测在停机时延后，不申请开机；用户点“测试连接”（订阅账号走手动探测）和发送消息可按需启动。
- Claude 本机订阅和 Codex 重启恢复、绑定前开启探测都只登记账号和代次，等 `AccountService` 建好索引并绑定 runner 后复核资格，每个有效计划启动一次。Claude 订阅窗口只读当前已登录身份的账号库观测，真实 0 有效；回读与测试成功后的补采只有在同代完整观测 `fullAt` 推进且成功时才返回新值，局部更新不算。`subscriptionProbe` 遇到已发出的周期采集要排在后面再做一次完整查询，与手动刷新合并；停用、已删除、独立目录和同族 API（含 Kiro）不走此入口。
- 周期、手动和 Claude/Agy/Codex/DeepSeek 管理器的后台补采在 `AccountCollector` 内按账号合并；旧 `directUsage`、部分重置和测试后查询仍独立。以下是上述 Claude 完整探测以外的通用规则：非手动请求共用在途结果；手动请求遇到未出队的就地升级，遇到已发出的非手动采集则等它结束再追加一次，多个手动只追加一次。`immediate` 是即时查询入口，不受暂停和退避限制，但仍查资格和代次，也不改周期节奏。共享采集通过 `SharedProbe` 分别等待，暂停周期任务或调用方取消只退出自己的等待，最后一个等待者退出才因取消中止请求；整体关停、账号失效或超时仍可中止整次采集。出队后计时 30 秒。取消可先应答，采集回调退出才释放名额和采集租约，不代表桥接后的驱动已退出。
- 先核登记、原址、代次与登录。隐藏的本机默认只核身份，Pi、API Key 等只更新适用的本地观测。后台可跳过 3 分钟内的新鲜额度，手动不走此捷径。Claude 订阅、Agy、Codex 直读要防等待期间身份变化或更新的事件被旧请求覆盖。账本记录与当前观测分开，不能用旧账本反推当前可用。
- `checkedAt` 是检查时间，`fetchedAt` 是有效样本时间。登录、资料各字段、额度、积分、测试与探测分开比较时间，同一通道同刻先到者保留。CodeBuddy 按模型自己的 `at` 合并。新检查带回旧缓存不能续时或清除失败。失败保留旧值和抓取时间，没有成功样本就没有数值。时效投影保留失败，成功样本满 15 分钟或积分组到期标 `expired`，未过期但窗口到点标 `resetPending`，不自行恢复到满额。短令牌到期不代替登录检查。
- CodeBuddy 快照和默认选择按位置区分身份；本机没有 CLI 且存在虚拟机账号时只在虚拟机中选默认，未知登录仍可候选。主账号的绑定登录观测只来自本机。
- CodeBuddy 的模型额度和签到积分分开。管理器在客体用 `vmProbe` 探测，签到服务按来源位置经 `vmFetch` 查询状态、提交签到、查余额和积分包。停机时总览跳过客体凭据预检，自动调度只排可用账号；开机按当天记录重排，不重复提交。单独换位置不一定换代，自动签到等待后、状态和签到返回时复核位置及客体代次，余额写入前也核位置，丢弃旧请求结果。网关候选、主账号绑定和密钥解析仅接受本机来源。`checkin` 按 `balanceGeneration` 核来源，无归属、旧代或迟到的余额不显示、不挡新代首次刷新。新代首次成功不继承旧代日期基线、分组或失败侧的积分包，同代失败保留旧值和时间。签到历史和开关不随余额清空。Claude 主代理关联源账号，不复制积分。
- Kiro 只认当代原目录、同一代理周期里核实的凭据。确认值失去时效后当前状态是 `unknown`。只有代理就绪、仍已登录、非旧版配置核验有效时才可能展示 `lastCredential`，不从上一行、登录或余额补造。余额刷新后重验目标与采样时间，过期、到重置点或未更新的历史余额不能充作本次成功。同一凭据及分组核实后只校正邮箱不换代，真实重登换代。

### 兼容查询

- `GET /api/usage?session=&account=&engine=` 保留旧客户端的单账号查询，优先按 `engine`，未传时按会话绑定分发。Agy 直读仍可由 `fetchAgyUsage` 在临时 HOME 执行 `agy usage --json`，解析各 bucket 的 `remaining_fraction` 和 `reset_time`。取消也等进程退出，先清令牌再重试清理目录。Codex 和 Agy 的 `cached=1` 只读即时缓存，未命中也不补读凭据，不能据此发现尚未观测到的私下换号。
- Codex 和 Agy 的 `directUsage` 发起前核实身份。返回或报错时先排除已取消、已换代或已有更新观测的请求，再复核原身份。确认失证时旧结果不入库，只作废该请求原有的即时缓存，不清等待期间合入的新值或其它账号的缓存。没有新观测就不写失败，也不推进检查或采样时间。身份仍有效但网络查询失败时保留旧值和原采样时间。
- `GET /api/usage` 调 `deps.usage.get(mode, session, account, engine)`，依次优先 `cached=1`、`turn=1`、`refresh=1`，默认 `normal`。旧账号批量额度路由和专用窗口转换已删除，账号页从快照读取统一额度，不经登录状态查询。
- 手动建议账号 `suggestAccountFromQuota`（stop 记录的 `suggest`）保留，换号弹框默认选中它；rate_limit 仍记 `delegateQuota.noteFailure`（委派路线用），下一轮成功 `noteSuccess`。
- `suggestAccount` 在 `rate_limit` 停止时从可用目标和已有额度提出建议，用户选了[到点切换](handoff.md)才在执行时重选。观测变化不触发切号。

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
