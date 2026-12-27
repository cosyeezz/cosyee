# 改动点清单

下面用「符号名」定位，不写行号，因为行号会过时。用 `git grep -n <符号>` 找具体位置。
**权威核对方式**：`git grep -nE "'codex'|\"codex\"" -- server/src shared/src web/src client`（`'agy'` 同理）。凡是 codex 或 agy 出现、新后端也需要的地方，都要逐个过一遍。也可以 `git show --stat 57393d3`，查看 Codex 完整接入改过的文件。

下面的条目**全部都要做**，不分档（见 SKILL.md）。标了 **[有则做]** 的，只在 CLI 具备对应能力时才做，比如有额度接口。账号相关的细节以 [accounts.md](accounts.md) 为准。

## shared/src

- `protocol.ts`：`DelegateBackendId`、`DELEGATE_BACKEND_IDS`、`SubagentAccountOption['group']`、`SubagentCost['source']`
- `protocol.ts`：`ComponentId`、`COMPONENT_IDS`；该后端的 `CliStatus`、`LoginMethod`、`Quota`、`AccountEntry`、`AccountList` 类型，以及 `ServerMsg` 推送消息
- `ledger.ts`：`LedgerBackend`（以及 `LedgerAccountKind`、`LedgerWindowKind`，如有需要）
- `pricing.ts`：在 `BUILTIN_PRICES` 里补新模型单价，补 `MODEL_KEY_ALIASES` 和 `modelKey()` 归一化。没有缓存写价时，`write5m = write1h = input`。新模型必须补上价格，否则花费会显示 0。按 credits 计费的，要写清楚怎么换算成钱，或者直接标为订阅计费
- `usage.ts`：`contextWindowOf()`。CLI 不报窗口、模型又不属于已知系列时要补

## server/src

### 后端本体（新建）
- `delegate/<id>.ts`：可执行文件定位，优先级为 `COSYEE_<ID>` > PATH > 默认目录；处理 Windows 垫片穿透；`probe<Id>Version()`
- `delegate/<id>Backend.ts`（stream-json 类）或 `<id>Protocol.ts` + `<id>Events.ts` + `<id>AppServer.ts`（常驻协议类）：实现 `DelegateBackend`
- `delegate/usage/<id>Usage.ts`：实现 `UsageAdapter`（`push`、`window`、`reasoningOf`），`CachePoint.id` 带 `<id>:` 前缀
- `delegate/<id>Cli.ts`：版本检查（按文件 `mtimeMs+size` 缓存）、查最新版、安装和升级（npm 用绝对路径）、日志脱敏、`retireAll()`
- `components/<id>.ts`：`ComponentAdapter`
- 短进程类后端（如 Pi，每次委派一个进程）不需要进程池、`prewarm`/`hold` 和升级后的 `retireAll()`；没有额度接口时不建 `ledger/collect/<id>.ts`，界面显示「无额度接口」
- 订阅登录没有无头子命令时：参考 `delegate/piLoginHelper.ts`，直接调用 CLI 包里的登录模块，用 JSON 行把链接、设备码、问题交给 Cosyee

### 装配（已有文件，补分支）
- `server.ts`：在 `delegateBackends` 映射表里注册实例；`delegateAccounts` 回调至少返回一个账号条目，否则路线下拉选不到这个后端；`delegateModels` 的分发目前写成三元表达式，改成查表
- `claude/manager.ts`：`subagentState()` 里的 `backendFor` 写死了三个 id
- `claude/runner.ts`：`backendFor()`、`anyAvailableBackend()`
- `http.ts`：`GET /api/delegate/models` 的 `backend` 白名单
- `delegate/routes.ts`：`LABEL` 映射
- `delegate/record.ts`：`DelegateUsageSource`、`DELEGATE_SOURCES`；`inferSourceFromPoints`（看 id 前缀）
- `delegate/jobs.ts`：确认新后端的默认参数分支。`'claude'` 会继承主会话的 model 和 effort，非 claude 走 `defaults` + `agent.effort`。`tools`/`disallowedTools` 目前只有 ClaudeBackend 消费；新后端如果兼容 Claude 的工具参数，需要在自己的 `run()` 里消费，并禁掉 `NATIVE_SUBAGENT_TOOLS`（`mcp.ts`）
- `workspaces.ts`：`sanitizeRoute()` 依赖 `DELEGATE_BACKEND_IDS`，会自动生效；注意强度集合，`backend === 'claude' ? EFFORT_IDS : DELEGATE_EFFORTS`
- `paths.ts`：`<id>AccountsRoot()`（支持 `COSYEE_<ID>_ACCOUNTS_DIR` 覆盖，方便测试）
- `workspaces.ts`：`PersistedState`/`StateStore` 字段和 `sanitize()`，要防路径遍历、symlink、非绝对路径
- `accounts/<id>-env.ts`、`<id>-status.ts`、`<id>.ts`：隔离 env、解析凭据元信息（不下发 token）、登录、去重、缓存探测、删除清理
- `http.ts`：`/api/<id>-accounts*` 路由；`/api/ledger/windows` 参数校验
- `claude/manager.ts`：WS 通知（`notify<Id>()`），以及 `resolveLedgerAccountKind`
- `server.ts`：`ComponentUpdater` 注册（`onUpdated` 时调用 `retireAll()`）、`heldAccountsFor('<id>')` 保活、`createLedger` 的 `accountInfo` 回调、退出时 `dispose()`
- `components/cli.ts`：`standaloneAdapters()`
- `ledger/collect/delegate.ts`：`isLedgerBackend`、`resolveDelegateRequestId`
- `ledger/windows.ts`：`parseWindowId`
- **[有则做]** `ledger/collect/<id>.ts`：额度快照 `ledger.snapshot(...)`

## web/src

- `ui/icons/BrandIcon.tsx` + `ui/icons/brand/<id>.svg`：单色图标内联 `<svg fill="currentColor">`，跟随主题变色；带渐变或 id 的彩色图标放 svg 文件，用 `<img>` 引入
- `ui/context/Subagents.tsx`：`ACCOUNT_GROUPS`
- `ui/flow/SubagentStatsDock.tsx`：`BACKEND_LABEL`（`Record` 类型，漏补会编译报错）、`resolveSubagentBilling`（订阅还是 API）
- `ui/context/cost.ts`：`CostSource`、`emptyBySource()`、`inferRunSource()`、`isSubSourceSubscription()`、来源循环数组、`COST_SOURCES`
- `core/api.ts`：`delegateModels` 的 `backend` 参数类型，建议直接改成 `DelegateBackendId`
- **[可选]** `ui/flow/format.ts`：后端显示名
- **[可选]** `core/reducer/foreignTool.ts`：CLI 的工具名不是 Claude 风格（如 `read_file`）时，在这里归一化，否则界面和文件变更统计会失真
- `ui/sidebar/AccountManager.tsx`（`AddDialogKind`、`SECTIONS`、`REMOVE_NOTE`）、`AccountMenu.tsx`、`AddTargetSeg.tsx`（`AddTarget`、`TARGETS`）、`AccountCard.tsx`、`AccountQuota.tsx`、`accountParts.tsx`，并新建 `<Id>AccountDialog.tsx`
- `app/useSubagents.ts`、`app/MainApp.tsx`：按 `backend:account` 缓存模型列表，响应 WS 推送
- `ui/ledger/LedgerPanel.tsx`、`ui/context/usageStats.ts`、`UsageBoard.tsx`
- dev mock：`dev/shell.tsx`、`dev/manage.tsx`、`dev/manage/mock.ts`、`dev/accountSnapshotMock.ts`、`dev/ledger.tsx`

## client/

- `client/ui/index.html`：组件列表 `compRows` 里加一行（定显示顺序和图标）。不加也能用：服务端列表里有、`compRows` 没写的组件会按服务端给的 `name` 自动补一行，排在内置浏览器前面。所以接入新后端后，用户装的旧版客户端也能看到并管理它
- `client/src-tauri/src/local.rs`：不用改。`component_id` 只校验字符集，不再写死组件列表
- 注意：桌面组件页在客户端安装包里，改了 `index.html` 要等客户端发版、用户更新后才生效
- `desktop/`：一般不用改

## ACP 类 CLI 的快捷路线

如果 CLI 支持 ACP，后端本体就不用从头写了：新建 `delegate/<id>Acp.ts`，实现一个 `AcpFlavor`（定义在 `delegate/acpPool.ts`），再 `new AcpBackend` / `new AcpPool` 即可。可以参考 `agyAcp.ts`、`codebuddyAcp.ts` 和 `dshAcp.ts`。flavor 提供的钩子：

- 启动：`spawnArgs`、`spawnEnv`、`spawnCommand`（node 脚本入口用 node 直接跑）、`resolveBin`
- 进程变体：`variantOf`（按运行参数分进程，池子键为 `账号 + 变体`；不要用来分只读 / 可写）
- 会话：`initializeParams`、`newSessionParams`、`loadSessionParams`、`loadSessionMethod`（续聊方法名，默认 `session/load`，DSH 用 `session/resume`）、`sessionModels`（从 new / resume 的响应里取模型选项缓存，DSH 读 `configOptions`）、`configureSession`（模式、模型、强度）
- 提示词：`preparePromptText`（系统提示词被忽略时拼在首条 prompt 前）
- 权限：`handlePermissionRequest`（一律放行，用 `defaultPermissionResult`；子代理不做权限拦截）
- 重试与认证：`shouldReloadAndRetry`、`cancelSettleMs`、`isAuthStderr`、`isAuthError`、`notLoggedInMessage`
- 模型与用量：`parseModels`、`createUsageAdapter`。用量适配器（`AcpUsageAdapter`）另有两个可选钩子：`wants(sessionUpdate)` 声明还要吃哪些 update（比如带 messageId 的消息块），`settle()` 在 prompt 返回后异步补精确点（DSH 读会话日志）
- 文案：`cliMissingMessage`、`cliUnavailableReason`、`noAccountMessage`、`notLoggedInReason`、`accountNotFoundReason`、`accountRemovedReason`

## 复用已有账号的后端（Kiro CLI 模式）

CLI 的登录态来自 Cosyee 里已有的另一类账号时（Kiro CLI 复用 Kiro 账号和 kiro.rs 凭据），不新建账号空间、登录对话框和 `<id>-accounts` 目录：
- `accounts/<id>-env.ts`：写一个账号来源，从现有账号列表和它们的凭据状态推导可用性；CLI 自己的 home 放在 `<cosyee>/<id>/<账号 id>`
- 令牌要由客户端应答时（ACP 反向请求），用 flavor 的 `handleAgentRequest`；令牌来源单独成模块（`kiro/accessToken.ts`），只在内存里缓存
- `shared/src/protocol.ts`：在原账号的信息里加上这个 CLI 是否可用及原因（`AccountKiroInfo.kirocli` / `kirocliReason`，未安装用常量 `KIROCLI_NOT_INSTALLED`）
- 前端不加添加入口：在原账号卡片里加一条事实（`kirocliFact`），在原分组下加一行组件说明（`KiroEngineNote` 已通用化）
- 账本不建新窗口：`ledger/windows.ts` 的 `windowRequestBackends` 让原账号的窗口把新后端的请求一起算进来

## 只报 credits 的后端

- `protocol.ts` 的 `SubagentCost.credits`；`sessions.ts` 的 `pricePoints`（credits 点单独累计，不算请求花费）
- 账本：`ledger/sink.ts` 的 `credits`、`ledger/store.ts` 的 `requests.credits` 列（自动迁移）、`LedgerWindowSummary.credits` / `LedgerBreakdownRow.credits`
- 前端：`cost.ts`（`creditsOf`、`SessionCost.credits` / `creditRequests`、`formatCredits`）、`usageStats.ts` 的 `creditsOnly`、`UsageBoard.tsx` 用量卡、`CostSection.tsx` 说明、`WindowRow.tsx` / `BreakdownTable.tsx` 的 credits 显示
- dev mock：`dev/shell.tsx` 的 `overlay=kirocli`、`dev/ledger.tsx` 的 Kiro 月度窗口

## 推荐顺手重构

CodeBuddy 接入时，`runner.ts`（`backendFor`、`anyAvailableBackend`）、`manager.ts`（`subagentState`）和 `http.ts`（backend 白名单）已经改成遍历 `DELEGATE_BACKEND_IDS` 或查 `delegateBackends`。`server.ts` 里的 `delegateAccounts`、`delegateModels`、`heldAccountsFor` 仍然按后端分支写，因为各后端的账号形状不同，暂不强行抽象。下次接入前先 `git grep "'dsh'"`（或 `'codebuddy'`），看还剩哪些写死的分支。

每次接入都要在 `server.ts`、`runner.ts`、`manager.ts`、`http.ts` 的三元表达式和白名单里各补一个分支。碰到这些地方就改成查 `delegateBackends` 映射或 `DELEGATE_BACKEND_IDS`，这样以后再接新后端，「必改·装配」这一节会越来越短。改完后更新本文件。
