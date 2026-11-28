# 改动点清单

下面用「符号名」定位，不写行号，因为行号会过时。用 `git grep -n <符号>` 找具体位置。
**权威核对方式**：`git grep -nE "'codex'|\"codex\"" -- server/src shared/src web/src client`（`'agy'` 同理）。凡是 codex 或 agy 出现、新后端也需要的地方，都要逐个过一遍。也可以 `git show --stat 57393d3`，查看 Codex 完整接入改过的文件。

图例：**[必]** 表示最小接入就要改；**[全]** 表示完整接入才改。

## shared/src

- **[必]** `protocol.ts`：`DelegateBackendId`、`DELEGATE_BACKEND_IDS`、`SubagentAccountOption['group']`、`SubagentCost['source']`
- **[全]** `protocol.ts`：`ComponentId`、`COMPONENT_IDS`；该后端的 `CliStatus`、`LoginMethod`、`Quota`、`AccountEntry`、`AccountList` 类型，以及 `ServerMsg` 推送消息
- **[全]** `ledger.ts`：`LedgerBackend`（以及 `LedgerAccountKind`、`LedgerWindowKind`，如有需要）
- **[必/全]** `pricing.ts`：在 `BUILTIN_PRICES` 里补新模型单价，补 `MODEL_KEY_ALIASES` 和 `modelKey()` 归一化。没有缓存写价时，`write5m = write1h = input`。没有价格时花费会显示 0，最小接入可以先不补，但要告诉用户
- **[必]** `usage.ts`：`contextWindowOf()`。CLI 不报窗口、模型又不属于已知系列时要补

## server/src

### 后端本体（新建）
- **[必]** `delegate/<id>.ts`：可执行文件定位，优先级为 `COSYEE_<ID>` > PATH > 默认目录；处理 Windows 垫片穿透；`probe<Id>Version()`
- **[必]** `delegate/<id>Backend.ts`（stream-json 类）或 `<id>Protocol.ts` + `<id>Events.ts` + `<id>AppServer.ts`（常驻协议类）：实现 `DelegateBackend`
- **[必]** `delegate/usage/<id>Usage.ts`：实现 `UsageAdapter`（`push`、`window`、`reasoningOf`），`CachePoint.id` 带 `<id>:` 前缀
- **[全]** `delegate/<id>Cli.ts`：版本检查（按文件 `mtimeMs+size` 缓存）、查最新版、安装和升级（npm 用绝对路径）、日志脱敏、`retireAll()`
- **[全]** `components/<id>.ts`：`ComponentAdapter`

### 装配（已有文件，补分支）
- **[必]** `server.ts`：在 `delegateBackends` 映射表里注册实例；`delegateAccounts` 回调至少返回一个账号条目，否则路线下拉选不到这个后端；`delegateModels` 的分发目前写成三元表达式，改成查表
- **[必]** `claude/manager.ts`：`subagentState()` 里的 `backendFor` 写死了三个 id
- **[必]** `claude/runner.ts`：`backendFor()`、`anyAvailableBackend()`
- **[必]** `http.ts`：`GET /api/delegate/models` 的 `backend` 白名单
- **[必]** `delegate/routes.ts`：`LABEL` 映射
- **[必]** `delegate/record.ts`：`DelegateUsageSource`、`DELEGATE_SOURCES`；`inferSourceFromPoints`（看 id 前缀）
- **[必]** `delegate/jobs.ts`：确认新后端的默认参数分支。`'claude'` 会继承主会话的 model 和 effort，非 claude 走 `defaults` + `agent.effort`。`tools`/`disallowedTools` 目前只有 ClaudeBackend 消费；新后端如果兼容 Claude 的工具参数，需要在自己的 `run()` 里消费，并禁掉 `NATIVE_SUBAGENT_TOOLS`（`mcp.ts`）
- **[必]** `workspaces.ts`：`sanitizeRoute()` 依赖 `DELEGATE_BACKEND_IDS`，会自动生效；注意强度集合，`backend === 'claude' ? EFFORT_IDS : DELEGATE_EFFORTS`
- **[全]** `paths.ts`：`<id>AccountsRoot()`（支持 `COSYEE_<ID>_ACCOUNTS_DIR` 覆盖，方便测试）
- **[全]** `workspaces.ts`：`PersistedState`/`StateStore` 字段和 `sanitize()`，要防路径遍历、symlink、非绝对路径
- **[全]** `accounts/<id>-env.ts`、`<id>-status.ts`、`<id>.ts`：隔离 env、解析凭据元信息（不下发 token）、登录、去重、缓存探测、删除清理
- **[全]** `http.ts`：`/api/<id>-accounts*` 路由；`/api/ledger/windows` 参数校验
- **[全]** `claude/manager.ts`：WS 通知（`notify<Id>()`），以及 `resolveLedgerAccountKind`
- **[全]** `server.ts`：`ComponentUpdater` 注册（`onUpdated` 时调用 `retireAll()`）、`heldAccountsFor('<id>')` 保活、`createLedger` 的 `accountInfo` 回调、退出时 `dispose()`
- **[全]** `components/cli.ts`：`standaloneAdapters()`
- **[全]** `ledger/collect/delegate.ts`：`isLedgerBackend`、`resolveDelegateRequestId`
- **[全]** `ledger/windows.ts`：`parseWindowId`
- **[全]** `ledger/collect/<id>.ts`：额度快照 `ledger.snapshot(...)`

## web/src

- **[必]** `ui/icons/BrandIcon.tsx` + `ui/icons/brand/<id>.svg`：单色图标内联 `<svg fill="currentColor">`，跟随主题变色；带渐变或 id 的彩色图标放 svg 文件，用 `<img>` 引入
- **[必]** `ui/context/Subagents.tsx`：`ACCOUNT_GROUPS`
- **[必]** `ui/flow/SubagentStatsDock.tsx`：`BACKEND_LABEL`（`Record` 类型，漏补会编译报错）、`resolveSubagentBilling`（订阅还是 API）
- **[必]** `ui/context/cost.ts`：`CostSource`、`emptyBySource()`、`inferRunSource()`、`isSubSourceSubscription()`、来源循环数组、`COST_SOURCES`
- **[必]** `core/api.ts`：`delegateModels` 的 `backend` 参数类型，建议直接改成 `DelegateBackendId`
- **[可选]** `ui/flow/format.ts`：后端显示名
- **[可选]** `core/reducer/foreignTool.ts`：CLI 的工具名不是 Claude 风格（如 `read_file`）时，在这里归一化，否则界面和文件变更统计会失真
- **[全]** `ui/sidebar/AccountManager.tsx`（`AddDialogKind`、`SECTIONS`、`REMOVE_NOTE`）、`AccountMenu.tsx`、`AddTargetSeg.tsx`（`AddTarget`、`TARGETS`）、`AccountCard.tsx`、`AccountQuota.tsx`、`accountParts.tsx`，并新建 `<Id>AccountDialog.tsx`
- **[全]** `app/useSubagents.ts`、`app/MainApp.tsx`：按 `backend:account` 缓存模型列表，响应 WS 推送
- **[全]** `ui/ledger/LedgerPanel.tsx`、`ui/context/usageStats.ts`、`UsageBoard.tsx`
- **[全]** dev mock：`dev/shell.tsx`、`dev/account.tsx`、`dev/account-mock-data.ts`、`dev/ledger.tsx`

## client/

- **[全]** `client/src-tauri/src/local.rs`：`COMPONENT_IDS` 白名单，以及单测 `component_id_whitelist`
- **[全]** `client/ui/index.html`：组件列表 UI 数组
- `desktop/`：一般不用改

## 推荐顺手重构

每次接入都要在 `server.ts`、`runner.ts`、`manager.ts`、`http.ts` 的三元表达式和白名单里各补一个分支。碰到这些地方就改成查 `delegateBackends` 映射或 `DELEGATE_BACKEND_IDS`，这样以后再接新后端，「必改·装配」这一节会越来越短。改完后更新本文件。
