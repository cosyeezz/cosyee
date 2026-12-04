# 左下角账户模块修复方案

三个问题：点击偶发白屏、切换模式整页刷新、加载慢。

## 1. 点击白屏

**原因**：前端没有任何错误边界（`web/src/main.tsx:15` 直接渲染 `<App/>`），渲染期任何异常都会卸载整棵树。账户模块有两类异常源：

- 账户菜单是点击时才加载的懒加载分块（`web/src/ui/sidebar/Sidebar.tsx:12`），发版后旧页面引用的分块已不存在、或网络失败时 `import()` 抛错。
- 多处直接解引用接口字段：`AccountMenu.tsx:339` `info.limits`、`AccountMenu.tsx:943` / `AccountQuota.tsx:46` / `AccountCard.tsx:350` / `AccountManager.tsx:468` `quota.groups`、`KiroAccountDialog.tsx:203,417` `status.imports` / `status.service`、`AccountQuota.tsx:36` `info.limits`、`AccountManager.tsx:858,879,899,919,939` `XData.list`、`AccountQuota.tsx:280` `currency`、`AccountManager.tsx:272,279` `svc.accounts`。

**改法**：

1. 新增通用 `ErrorBoundary` 组件；`main.tsx` 根部包一层（显示「界面出错，点此刷新」）；`Sidebar.tsx` 账户区域单独包一层（出错只降级账户按钮，侧栏其余不受影响，点击可重试）。
2. 账户菜单改用带重试的懒加载：`import()` 失败先重试一次；仍失败且判定为分块缺失时整页刷新一次（用 sessionStorage 标记防止循环刷新）。
3. 侧栏空闲时（`requestIdleCallback`）预加载账户菜单分块，首次点击不再等下载。
4. 上述字段统一补 `?? []` / 可选链 / 默认值。

## 2. 切换模式整页刷新

**原因**：并行模式 → 切换模式时两处 `window.location.reload()`：前端 `AccountModeSwitch.tsx:44`；服务端 `server/src/accounts/index.ts:1041` 发 `notify:'reload'`，所有窗口在 `MainApp.tsx:768` 整页刷新。该方向当前账号（`activeId`）不变，不需要刷新。

**改法**：

1. `AccountModeSwitch.tsx:44` 改为调用 `onChanged()`（重读模式与账号列表）。
2. `accounts/index.ts:1041` 改为 `notify:'refresh'`，与反方向 `:1031` 一致；`MainApp.tsx:769-774` 的轻量刷新会重读当前账号、账号列表、会话列表与置顶。
3. 切换当前账号（`accounts/index.ts:1010`，`activeId` 真的变了）保留整页刷新，不在本次范围。
4. 更新 `AccountMenu.test.tsx:549-589`：切回切换模式不再刷新页面。

## 3. 加载慢

**原因**：Claude 订阅额度每个账号要起一个 `claude` 子进程查询，冷取实测约 5.5 秒（`server/src/usage.ts:73`）；前端每次打开弹层都重新请求，没有先显示已有值。

### 规则

- **对话时更新**：对话自带额度的，用推送值覆盖；不自带的，每轮结束后查一次覆盖，距上次查询不足 3 分钟跳过。
- **打开弹层时**：先显示已保存的值，同时对所有账号主动查一次，回来后覆盖。不设跳过规则（只保留同一账号在途请求合并）。
- **不做定时后台查询**。

### 各后端

| 后端 | 对话时 | 打开弹层时 |
|---|---|---|
| Claude 订阅 | `rate_limit_event` 只带 5 小时、每周两个窗口，不带按模型每周额度。事件到达即覆盖已带回的窗口；另外每轮结束查一次 `get_usage` 补全按模型额度，3 分钟间隔 | 先读已保存值，再强制查一次 |
| Codex | `account/rateLimits/updated` 推送，已写入弹层缓存（现状） | 先读缓存，再强制探测一次 |
| agy | 委派进程就绪 / 每轮结束读存活进程额度（现状） | 先读缓存，再强制刷新一次 |
| CodeBuddy | 委派 `usage_update` 帧带额度（现状） | 只读缓存（没有查询接口） |
| Kiro | 不带。每轮结束查余额，节流由 60 秒改为 3 分钟，结果写入弹层可读的缓存 | 先读缓存，再查一次 |
| DSH | 不带。每轮结束查余额（现状），加 3 分钟间隔 | 先读缓存，再强制查一次 |
| Pi | 无额度接口 | 不变 |

### 改动

**服务端**

1. Claude：`UsageProvider` 新增 `mergeEvent()`，`rate_limit_event`（主会话 `claudeSession.ts:135`、委派 `claudeBackend.ts:866`）按窗口覆盖 `session` / `weekly`，按模型窗口保留上次 `get_usage` 结果。
2. Claude：`/api/usage` 新增 `cached=1`，只返回已保存值不触发查询；`refresh=1` 去掉 10 秒最小间隔以外的跳过（在途合并保留）。
3. Claude：输入框额度圆环每轮结束的强制查询（`web/src/ui/usage/UsageMeter.tsx:64-82`）改为距上次查询满 3 分钟才查。
4. Kiro：新增按账号的余额缓存；`ledger/collect/kiro.ts:9` 节流改 3 分钟，轮末查询和弹层查询都写入缓存；`/api/kiro/balance` 新增 `cached=1`。
5. DSH：轮末刷新（`server.ts:343-346`）加 3 分钟间隔。
6. 删除 Claude 每 5 分钟空闲补点定时器（`ledger/collect/probes.ts:82`，启动处 `server.ts:1188-1200`），保留 `/api/usage` 写账本的包装。
7. 服务端内部读账号列表（委派选路 `server.ts:633-661`、账本账号名 `server.ts:1149-1166`）不再触发 Codex / agy / DSH 的额度后台探测；额度探测只由弹层打开（`refresh=1`）、对话事件、轮末查询触发。登录态探测不变。

**前端**

1. 弹层打开：先并行请求各列表与 Claude / Kiro `cached=1`（毫秒级），立即渲染；再并行发起强制查询，逐个覆盖。
2. 额度状态在两次打开之间保留；强制查询失败时保留旧值，不显示失败。
3. 已有值时不显示骨架屏；只有从没拿到过数据才显示。

**不改**：签到每日任务（查积分，不是额度）、Kiro 凭据状态（判断额度是否用完，用于委派选路）、切换账号菜单里的额度读取（用户打开时才查）。

**已知限制**：服务端缓存在内存，重启后第一次打开弹层仍要等实时查询返回。

**副作用**：去掉空闲补点后，账本在对话停止后不再补点；轮末 3 分钟间隔的查询与对话事件仍会写账本快照，窗口统计精度略降。

## 验证

- 单测：错误边界、懒加载重试、字段兜底；模式切换不刷新；`UsageProvider.mergeEvent`；Kiro / DSH 3 分钟节流；空闲补点删除；列表读取不触发额度探测。
- 类型检查、前后端构建、重启服务。
- 内置浏览器实测：打开弹层首帧即显示额度、之后刷新覆盖；切换模式不刷新页面；屏蔽账户菜单分块请求时不白屏。

## 提交

`Sidebar.tsx`、`MainApp.tsx`、`server.ts`、`http.ts` 等文件已有与本次无关的未提交改动，提交时只暂存本次改动的代码块。按三个问题分三次提交。
