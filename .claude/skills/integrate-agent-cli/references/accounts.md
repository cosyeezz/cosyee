# 账号、登录、登录态、额度：完整契约

这是每个新后端都必须实现的基础机制。以 Codex（`server/src/accounts/codex.ts`）为蓝本，Antigravity（`accounts/agy.ts`）作对照。
可以直接照抄这两份实现的结构。重复的部分如果明显可以抽出来，就在这次接入里一起抽到 `accounts/` 下的公共模块（见文末），并写进方案。

## 0. 原则

- **只管理在 Cosyee 里登录的账号**。新后端**不要**提供 Codex 那种 `default`（本机账号），统一按 agy 的方式来：没有账号时列表为空、后端不可用、不弹登录提示。
- 后端的可用性全部由账号状态推导出来（第 3 节）。
- `state.json` 里**绝不**存 token、apiKey、授权码或明文邮箱，只存 `identityHash`。
- 所有写操作（`switchTo`、`remove`、`dedupe`、登录收尾）都通过 `serial(...)` 串行执行。

## 1. 数据模型

- **目录**：
  - `paths.ts` 新增 `<id>AccountsRoot()`，取 `COSYEE_<ID>_ACCOUNTS_DIR`，没设置就用 `path.join(cosyeeHome(), '<id>-accounts')`。
  - 每个账号一个子目录 `<root>/<acctId>/`，作为 CLI 的完整配置目录。
  - 目录用 `mkdirPrivate()` 创建，权限 0700。
- **账号 id**：`crypto.randomBytes(5).toString('hex')`，要满足 `ACCOUNT_ID_RE = /^[a-z0-9]{4,32}$/`。分配目录时循环生成，直到 id 既不在列表里、磁盘上也不存在。
- **持久化**：
  - 在 `workspaces.ts` 的 `PersistedState` 里加 `<id>Accounts: { list: StoredAccount[]; active: string | null }`。
  - `StoredAccount` 的字段是 `{ id, label, dir, createdAt, identityHash? }`。
  - `active` 为 null 时，回落到 `list[0]`。
- **sanitize**：
  - 过滤掉不合法的 id 和非绝对路径的 dir；
  - 按 id 和 `pathKey(dir)` 去重；
  - `label` 截断到 40 个字符（`LABEL_MAX`）；
  - `identityHash` 必须满足 `IDENTITY_HASH_RE`（64 位十六进制），否则丢弃；
  - `active` 不在列表里时回落；
  - 旧的 `state.json` 没有这个字段时，也要能正常加载。
- **身份哈希**：用 `fs.ts` 的 `hashEmail()`，算 sha256。
  - 维度要能区分「同一个邮箱下的不同 workspace 或组织」。Codex 用的是 `email:accountId`。
  - API Key 账号用 `sha256('apikey:' + key)`。
  - 解析不出身份时，返回 null，并且**不参与去重**。
- **label**：用 `cleanLabel()` 清洗（换行和制表符换成空格，去掉首尾空白，截断）。没填时留空，前端按 `label || email || '<名称> 账号'` 显示。

## 2. 登录状态机

**共享类型**是 `AccountLogin`：

```
{ loginId, status: 'starting'|'waiting'|'done'|'failed', url, userCode?, method?, accountId, error }
```

**通用约束**：
- 同一时间只能有一个登录：`busy()` 为真时抛 `HttpError(409, '已有一个登录正在进行')`。
- CLI 没安装时抛 `HttpError(503)`。
- **先在一个临时目录里登录**，重新登录已有账号也一样。成功后才入库，或者原子替换凭据。

**驱动方式**（按探测结论选一种或几种，每种都要实现完整，并配测试）：

| 方式 | 做法 | 范例 |
|---|---|---|
| 协议层 OAuth | 常驻协议连上后调登录接口，拿到 `authUrl` 后进入 `waiting`，然后等 completed 通知 | Codex `launchChatGpt`：app-server 的 `account/login/start` 和 `account/login/completed`；ACP 类走 `authenticate` |
| 设备码 | 用 `stripAnsi` 清洗 CLI 输出，再用正则提取 url 和 userCode，两样都拿到后进入 `waiting` | Codex `launchDeviceAuth`、`findCodexDeviceAuth` |
| 粘贴授权码 | 拿到 url 后进入 `waiting`。前端提交授权码或回调网址，走 `POST .../login/:id/code`，后端写进 stdin。只能提交一次，重复提交返回 409 | agy `startLogin` 和 `submitCode`；用 `SSH_CONNECTION` 阻止弹出本机浏览器 |
| API Key | 校验长度不超过 512、不含控制字符。**只通过 stdin 或文件传入，不放在命令行参数和日志里**。内存里只保留哈希 | Codex `launchApiKey` |

- **远程访问**（`bootstrap.remote`）：优先用设备码或粘贴授权码。本地回调（例如 `127.0.0.1:1455`）只能在宿主机上完成，要在界面上提示用户。
- **成功的判定**：退出码为 0（或者收到协议的 success），**并且**凭据文件确实存在（例如 `hasCodexAuthFile`、`hasTokenFile`，不跟随 symlink）。退出码为 0 但没有凭据文件，要明确报「登录已取消」或说明原因。
- **判重**：算出 hash 后，和其他账号比较。命中就拒绝，报「这个账号已经添加过了」，并清理临时目录。
- **新账号**：入库后，如果是第一个账号，自动设为 active。
- **重新登录**：
  1. 调用 `resetAccount(id)`；
  2. 用 `replaceAuthFiles()` **只替换凭据白名单里的文件**（原文件改名为 `.bak-<stamp>`，失败就回滚），保留会话和历史；
  3. 再调用一次 `resetAccount(id)`；
  4. 清缓存，`bumpGen(id)`，强制重新探测一次。
- **取消**：
  - 设置 `cancelled` 标记；
  - 走协议的话先发 cancel；
  - 关闭 stdin，等 `CANCEL_KILL_GRACE_MS = 500` 后 `killTree`；
  - 状态改为 `failed`，`error` 填「已取消」。
- **超时**：`LOGIN_TIMEOUT_MS = 10 分钟`，超时后终止进程，并清理临时目录。
- **清理**：
  - 失败、取消、重复时，等进程 close 之后，再用 `safeRemoveAccountDir` 删除临时目录；
  - `init()` 时调用 `cleanupOrphanDirs()`，删掉同时满足以下条件的目录：名字合法、未入库、不是正在登录的目录、不是 symlink、修改时间超过 1 小时。
- **错误文案**：用中文写清楚原因（端口被占用、设备码功能没开、授权码错误等），不要加「登录失败：」前缀，也不要把原始堆栈透传给用户。

## 3. 登录态与可用性

- `loggedIn(id): boolean | 'unknown' | null`：**同步、不阻塞**，委派链路会调用它。判定顺序：
  1. 账号不存在，返回 null；
  2. 内存探测缓存命中，返回缓存值；
  3. 没有凭据文件，返回 false；
  4. 解析凭据元信息（比如 JWT 是否过期）；
  5. 判断不了就返回 `'unknown'`，并在后台触发一次探测。
- **探测**：只能用不调模型、不花钱的轻量调用（比如 Codex 的 `account/read`，ACP 的 `session/new` 看是否返回 auth 类错误，或者 CLI 的 status 命令）。**不能**为了判断登录态去发 prompt。
- **缓存**：
  - 成功的结果缓存 `PROBE_OK_TTL_MS = 30 分钟`；
  - 失败的结果缓存 `PROBE_FAIL_TTL_MS = 60 秒`；
  - 同一个账号的并发探测用 `probing` Map 合并成一次（单飞）；
  - 用 `gen` 代数防竞态：重新登录或移除时调用 `bumpGen`，旧代数的探测结果直接丢弃。
- **后端可用性**（`DelegateBackend`）：
  - `availability()` 按顺序检查：未安装 → 版本过低或协议不兼容 → 没有 active 账号（文案「没有 <名称> 账号」）→ active 账号未登录。
  - `accountAvailability(id)` 按顺序检查：未安装 → 版本或协议问题 → 账号已移除 → `loggedIn(id) === false`。`'unknown'` 视为可用，避免冷启动时误拦截。
- **路线**：`server.ts` 的 `delegateAccounts` 返回这个后端的全部账号，作为 `SubagentAccountOption` 选项，`group` 填新 id。`routeAvailability` 会逐个过滤；主会话固定只走 Cosyee 委派（不再有 native 模式，也没有 `effective`/`fallbackReason`），路线不可用时由 `SubagentState.routeStatus` 给出具体原因，新建派发会直接报错并提示配置可用路线或检查账号，不会静默换后端或回退原生。
- **委派中遇到认证失败**（CLI 返回 auth 类错误）：
  - 标记该账号 `loggedIn=false`，写入失败缓存；
  - 调用 `onChanged()`；
  - 给 `BackendError` 填中文原因「<名称> 账号登录已失效，请在账号管理里重新登录」。

## 4. 账号操作

| 操作 | 规则 | 对进程的影响 |
|---|---|---|
| `switchTo(id)` | 账号不存在返回 404，目录不存在返回 410，没有凭据返回 400 | 只影响新发起的委派 |
| `remove(id)` | 正在登录这个账号返回 409；`running(id) > 0` 返回 409；`stopAccount(id)` 返回 false 也是 409。删除前等探测清理完成（`waitDirCleanups`），再 `safeRemoveAccountDir`（只能删 root 的直接子目录；遇到 junction 或 symlink 只解除链接；Windows 上遇到 EPERM、EBUSY 要退避重试），然后 `bumpGen`。如果删的是 active 账号，就切到剩下的账号里最早的那个 | 只关掉这个账号空闲的常驻进程，并清掉它的模型缓存 |
| `setLabel(id, label)` | 先 `cleanLabel` | 不影响进程 |
| 重新登录 | 见第 2 节 | `resetAccount`：空闲进程立即关掉，忙的进程标记 `draining`，跑完再退 |
| `dedupe()` | `partition()` 算出哪些是隐藏的重复项，逐个调用 `removeOne`；正在登录或正在跑任务的跳过；返回 `{ removed, skipped }` | 同 remove |

- **`partition()` 的显示去重**：同一个 `identityHash` 只显示一个，保留优先级是 active > 最早创建 > 列表下标。`hash === null` 的不去重。被隐藏的数量通过 `duplicates` 返回给前端。
- **保活**：`server.ts` 的 `heldAccountsFor('<id>')` 会收集委派模式下各条路线用到的账号，进程池的 `sweep()` 不回收这些账号对应的进程桶。

## 5. 额度

- **来源**按优先级：
  1. 协议的 RPC 或推送（Codex 用 `account/rateLimits/read` 和 `account/rateLimits/updated`）；
  2. 读存活进程的内部服务（agy 用 language server）；
  3. 起一次性探测进程（读完立刻关掉，并在 `finally` 里清理探测产生的空会话）。
- **探测没有找到任何额度接口时**：`quota` 恒为 null，UI 显示套餐或「按量计费」。方案里要写明「无额度接口」。不要编造额度数据。
- **解析**：
  - 统一换算成「已用百分比」，限制在 [0, 100]；
  - `resetsAt` 小于 1e12 的乘以 1000；
  - 按窗口或分组 id 增量合并，保留本次没出现的分组；
  - `severity` 的阈值和现有 View 保持一致。
- **缓存**：`QUOTA_TTL_MS = 90 秒`，和登录态探测共用单飞；委派结束时不管 TTL 都刷新一次。
- **推送**：状态变化时调用 `onChanged()` → `manager.notify<Id>()`，通过 WS 广播 `{ t: '<id>.changed' }`。同时写账本：`ledger/collect/<id>.ts` 调用 `ledger.snapshot(...)`。

## 6. 环境隔离（`accounts/<id>-env.ts`）

- 起点是 `cleanEnv(base)`，它会去掉 `CLAUDE_CODE_*` 和 `CLAUDECODE`。
- 去掉 `COSYEE_SENSITIVE` 匹配的变量（各种 token、key、secret、accounts dir）。
- **不区分大小写**地删除这个 CLI 自己的「配置目录、API Key、Base URL」类环境变量，防止宿主环境的值泄漏进隔离账号。然后注入：配置目录指向账号目录，并设置强制把凭据存成文件的开关或参数。
- 导出三个函数：`<id>AccountEnv(dir)`、`<id>AccountArgs(dir)`、`<id>LoginEnv(dir)`。登录专用的环境变量（比如阻止弹浏览器）只放在 LoginEnv 里。
- **委派、探测、登录、组件版本检查，全部走这三个函数**，不允许在别处手写 env。

## 7. HTTP / WS 接口（`http.ts` 的 `<id>AccountRoutes`）

| 方法 | 路径 | Body | 响应 |
|---|---|---|---|
| GET | `/api/<id>-accounts[?refresh=1]` | — | `<Id>AccountList`：`{ installed, list, active, login, duplicates }`。不阻塞，需要时在后台探测 |
| POST | `/api/<id>-accounts/switch` | `{ id }` | `{ ok }` |
| POST | `/api/<id>-accounts/login` | `{ method?, label?, accountId?, apiKey? }` | `AccountLogin` |
| GET | `/api/<id>-accounts/login/:loginId` | — | `AccountLogin`，登录已结束或不存在时返回 404 |
| POST | `/api/<id>-accounts/login/:loginId/cancel` | — | `{ ok }` |
| POST | `/api/<id>-accounts/login/:loginId/code` | `{ code }` | `{ ok }`（只有粘贴授权码的方式才需要） |
| POST | `/api/<id>-accounts/remove` | `{ id }` | `{ ok }` |
| POST | `/api/<id>-accounts/dedupe` | `{}` | `AccountDedupeResult` |
| POST | `/api/<id>-accounts/label` | `{ id, label }` | `{ ok }` |

- **WS**：账号变化时广播 `{ t: '<id>.changed' }`；可用性变化时还要广播 `{ t: 'subagents.changed' }`。
- **前端**：`MainApp.tsx` 收到 `<id>.changed` 后，递增 `accountVersion` 和 `delegateEpoch`，清空模型缓存，再调用 `refreshSubagents()`。

## 8. 前端

- **添加入口**：`AddTargetSeg.tsx` 里加一个分段。CLI 没安装时禁用，并提示「没有安装 <名称> CLI，暂不能添加账号」。
- **`<Id>AccountDialog.tsx`**：
  - 登录方式用 radiogroup，支持方向键切换；远程访问时默认选设备码；备注名选填。
  - `waiting` 状态下展示：设备码加复制按钮、链接加打开按钮、粘贴授权码两步走（按实际支持的方式取舍）。
  - 每 1000 ms 轮询一次；网络出错时保留错误提示，继续重试；收到 404 就停止轮询。
  - 关掉对话框**不会**取消登录，下次打开时通过 `list().login` 接着显示。
  - API Key 提交后立刻清空输入框。
  - 成功后提供「完成」和「用于新的委派任务」两个按钮。
- **`AccountManager.tsx`**：
  - 分组标题、数量角标、说明 tip、「添加」按钮；有重复项时显示 `DuplicateNote`；CLI 没安装时隐藏卡片区，并显示提示文案；没有账号时留空，不提示去登录。
  - 卡片操作：没登录时显示「重新登录」，否则显示「切换」；另有「改名」、「用量」（打开 LedgerPanel）、「移除」（二次确认；`running > 0` 时禁用，并说明原因）。
- **`AccountMenu.tsx`**：左下角弹层的「仅展示」分组，只展示 `installed && loggedIn === true` 的账号（`DisplayRow` + `PlanChip` + `QuotaBrief` + 悬停卡片）。
- **额度展示**：复用 `AccountQuota.tsx` 里的 `QuotaWindow`、`QuotaBrief`、`QuotaLines`、`nearestWindow`；新写一个 `<id>Windows(quota)` 做转换。
- 对应的 dev mock 也要补：`dev/accountSnapshotMock.ts`、`dev/manage/mock.ts`、`dev/manage.tsx`。

## 9. 必须有的测试（`server/src/<id>Accounts.test.ts`）

参照 `codexAccounts.test.ts` 和 `agyAccounts.test.ts` 的 describe 结构，至少覆盖以下场景：
- env 隔离：不带目录时不加任何参数；带目录时宿主的 Key 不会泄漏。
- 凭据和身份解析：不能返回 token 原文。
- 没有账号时：列表为空，`available` 为 false。
- 未安装时：`installed=false`，登录返回 503。
- 每种登录方式各测一遍：成功落盘、第一个账号自动成为 active、`state.json` 里没有敏感字段。
- 失败、取消、超时都会清理临时目录；退出码为 0 但没有凭据文件时，不入库。
- 判重会拦截重复添加；重新登录只替换凭据文件，并且前后各调用一次 `resetAccount`。
- `switchTo` 的 404、410、400；`remove` 在登录中或运行中返回 409；删除 symlink 或 junction 时安全。
- `init()` 清理孤儿目录；sanitize 兼容旧的 `state.json`。
- 探测缓存的 TTL（30 分钟、60 秒、90 秒）、单飞、gen 防竞态。
- 额度解析与合并。
- HTTP 路由全覆盖，包括 authToken 鉴权和 dedupe。
- 委派中途 auth 失败时，账号变为未登录，并发出通知。

## 10. 公共抽象（可以顺手抽出来）

`codex.ts` 和 `agy.ts` 里有大量重复，可以在这次接入时抽成公共模块：
- `serial`、`busy`、`allocAccountDir`、`cleanupOrphanDirs`、`discardDir`、`dispose`；
- `find`、`setLabel`、`remove`、`removeOne`、`dedupe`、`partition`；
- 探测调度器：`probing`、`gen`、三个 TTL；
- `finishLogin` 的收尾模板；
- 账号 HTTP 路由注册器。

现成可以直接用的：
- `accounts/fs.ts`：`hashEmail`、`mkdirPrivate`、`safeRemoveAccountDir`、`replaceAuthFiles`、`renameRetry`；
- `accounts/index.ts`：`stripAnsi`；
- 前端的 `AccountQuota`、`AccountCard`、`accountParts`。

抽公共模块时**不能改变 Codex 和 agy 的现有行为**，它们原有的测试必须全部通过。
