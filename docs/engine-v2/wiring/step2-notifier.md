# engine-v2 第 2 步 notifier 接线说明

## 当前进度 / 剩余事项

- 已完成 `server/src/engine/host/notifier.ts`：
  - 导出 `createGlobalNotifier({ registry, broadcast, onError? })`（返回 `{ engineUpdated(type), dispose() }`），以及纯映射函数 `accountFrames(type)`、`changeFrames(change)`、`engineUpdatedFrames(type)`。
  - 只订阅 `registry.watch`，把新引擎层的全局变化映射为旧前端全局帧；逐帧同步 `broadcast`，不加去抖/合并（旧服务端没有，前端自己做 `sessions.changed` 150ms 尾部去抖）。
  - 不再直接订阅适配器的 `watchAccounts`；本机账号变化由 `LocalEngine` 在注册时转发为 registry 的 `accounts` 事件（方向 A 结论见下文）。旧 `adapters` 参数保留为可选兼容字段，但不读取。
  - 新增宿主方法 `engineUpdated(type)`，组件更新时逐帧还原旧 `ComponentUpdater.onUpdated` 的广播顺序。
  - `dispose()` 幂等取消 registry 订阅，之后（含广播重入 dispose）不再发帧；所有订阅/广播/取消回调异常均隔离。
- 已更新 `server/src/engine/host/notifier.test.ts`，34 例全部通过（假 registry、假适配器、假广播，不启动真实 CLI、服务、网络或用户目录；`adapters` 只作为兼容参数传入并断言不被读取）。
- 未修改任务禁止清单中的任何文件；未改 `server.ts`、`http.ts`、`manager.ts`，没有在宿主入口接线，也没有删除任何旧代码。
- 剩余事项（属后续第 2 步装配）：
  - 在宿主创建 registry/adapter 后调用 `createGlobalNotifier`，进程关闭时 `dispose()`；把旧账号/家族 watcher 和旧 `changed/notifySidebar/notifyAccount/notifyX` 的引擎侧调用替换为本模块，并在旧 `ComponentUpdater.onUpdated` 的引擎组件分支调用 `notifier.engineUpdated(id)`。宿主保留的非引擎来源和非广播副作用继续保留（见「非引擎层广播来源清单」）。
  - 接线时必须先把本机适配器 `registry.register(adapter)`（`LocalEngine` 会订阅其 `watchAccounts` 并转发为 registry 的 `accounts` 事件），再接 notifier；不要依赖旧 `adapters` 参数。
  - 真实入口切换、旧 manager/账号 watcher 删除、真实 CLI/多机联调与回归不在本包范围。
- 验证结果（在本工作树执行）：
  - `cd server && npx vitest run src/engine/host/notifier.test.ts`（`COSYEE_HOME` 指向工作树内临时目录、`COSYEE_PORT=0`）→ **1 个文件、34 例全部通过**。
  - `npx tsc -p server/tsconfig.json --noEmit`：本包改动完成时复跑退出码 0、全项目 0 条错误；提交前最终复跑仅其他并行改动的 `server/src/engine/adapters/pi/driver.test.ts(204,63)` 报 1 条 TS2769（非本包，未触碰），本包 `notifier.ts` / `notifier.test.ts` 0 条错误。
  - 变异自证 4 处全部先失败、恢复后 34 例全过；最终 `notifier.ts` sha256 与修复后基线一致（`09036D06FDAE54C14142B2A498230FFE922A7C8B7170E5977424A105B5D0569D`）。

## 模块与用法

| 文件 | 导出 / 职责 |
|---|---|
| `server/src/engine/host/notifier.ts` | `createGlobalNotifier(options): GlobalNotifier`：订阅注册中心，映射并广播旧全局帧；`GlobalNotifier.engineUpdated(type)` 处理组件更新广播；`GlobalNotifier.dispose()` 幂等退订；`accountFrames(type)`、`changeFrames(change)`、`engineUpdatedFrames(type)` 为纯映射（测试/文档对照用）。 |
| `server/src/engine/host/notifier.test.ts` | 对照表逐行、engineUpdated 七类已知类型+未知类型、无去抖同步时机、账号变化只走 registry（问题 1-4 等价断言）、dispose、异常隔离共 34 例。 |

### API

```ts
import { createGlobalNotifier } from './engine/host/notifier.js';

const notifier = createGlobalNotifier({
  registry,                 // 至少 { machine: string; watch(cb): () => void }
  broadcast: (msg) => broadcastGlobal(msg),
  onError: (context, error) => log?.('warn', context, error), // 可选；默认吞掉
});
// 组件更新时（装配层，替换旧 ComponentUpdater.onUpdated 的广播部分）：
notifier.engineUpdated(id);
// 进程关闭 / 热重载：
notifier.dispose();
```

- `registry` 结构上兼容 `RuntimeRegistry`（`machine` + `watch`）。本机适配器必须先注册进 registry；`adapters` 参数已废弃，保留为可选字段只为兼容旧调用方（`createGlobalNotifier` 不读取、不订阅它）。
- `broadcast` 直接接宿主现有 `server.ts:2104-2113` 的 `broadcastGlobal`；`notifier` 不创建 WebSocket，也不改发送格式。
- `engineUpdated(type)` 同步逐帧广播；`dispose()` 后调用不再发帧。
- `dispose()` 可重复调用；只取消 registry 订阅，即使取消函数抛错也继续完成并报告。
- 异常通过可选 `onError(context, error)` 报告，上下文包含 `broadcast`、`registry`、`registry.watch`、`engineUpdated:<type>`、`dispose:registry`；`onError` 自身抛错也不会外泄。

## 映射对照表（新引擎层 → 旧全局帧）

帧对象逐字段与旧版 `Manager.broadcast` 一致，顺序与旧版调用顺序一致，不附加 `machine` 等新字段。

### RegistryChange

| 新来源（`RegistryChange`） | 新层发出点 | 旧版对应位置 | 广播帧（按顺序） |
|---|---|---|---|
| `{ kind: 'session', machine, info }` | `server/src/engine/runtime/session.ts:99-101`（`describe()` 变化；仅 persistent 会话） | `server/src/claude/manager.ts:1634-1636` `changed(cwd)`；旧触发点含 `manager.ts` 标题/状态/计划/attention 等大量 `changed(cwd)` 调用（如 1037-1050、1079-1085、1819、1878 等） | `{ t: 'sessions.changed', cwd: info.cwd }`（原样使用 `info.cwd`） |
| `{ kind: 'session.removed', machine, sessionId }` | `server/src/engine/runtime/index.ts:192-197`（`forget`；ephemeral 不发） | `server/src/claude/manager.ts:5910-5970` `forgetSession` 末尾 `5969 notifySidebar()`（旧无 cwd 的 sessions.changed） | `{ t: 'sidebar.changed' }` |
| `{ kind: 'engines', machine }` | `server/src/engine/runtime/index.ts:120,123,140,161`（remote connect/disconnect、register、detach） | `server/src/server.ts:1901`（claude/agy 组件 updated 只 `notifySubagents()`）；`shared/src/protocol.ts:3531`（后端装上/卸载/登录状态变化也发 `subagents.changed`）；引擎组件更新的家族帧由 `engineUpdated(type)` 另行还原 | `{ t: 'subagents.changed' }` |
| `{ kind: 'accounts', machine, type }` | `server/src/engine/runtime/engine.ts:19-25`（LocalEngine 在注册时把 `adapter.watchAccounts` 同步转发到 registry `notify`）；远端机器注册中心事件 | 旧账号 watcher 组合，见下表 | 按 `type` 映射，见下表（不再直接订阅适配器、不去重跳过） |

### 账号 / 家族变化

表内适用于 `registry.watch` 的 `{ kind: 'accounts', type }`（本机适配器 `watchAccounts` 已由 `LocalEngine` 在注册时转发成该事件）；`<type>` 未知时返回空数组（旧版没有未知家族的 watcher 分支或 switch default）。

| 类型 `type` | 旧版对应位置 | 广播帧（按顺序） |
|---|---|---|
| `claude` | `server.ts:1461-1463` accounts `refresh`（`notifyAccount(false)` + `notifySubagents()`）；协议注释 `shared/src/protocol.ts:3519` 说明 `reload:true` 已不再发出 | `{ t: 'account.changed', reload: false }`、`{ t: 'subagents.changed' }` |
| `agy` | `server.ts:1527-1529` AgyAccounts `onChanged` | `{ t: 'agy.changed' }`、`{ t: 'subagents.changed' }` |
| `codex` | `server.ts:1306-1309` `notifyCodexChanged` | `{ t: 'codex.changed' }`、`{ t: 'subagents.changed' }` |
| `codebuddy` | `server.ts:1310-1314` `notifyCodeBuddyChanged`（`1313 checkin?.onAccountsChanged()` 为非广播副作用，宿主保留） | `{ t: 'codebuddy.changed' }`、`{ t: 'subagents.changed' }` |
| `dsh` | `server.ts:1315-1318` `notifyDshChanged` | `{ t: 'dsh.changed' }`、`{ t: 'subagents.changed' }` |
| `pi` | `server.ts:1319-1322` `notifyPiChanged` | `{ t: 'pi.changed' }`、`{ t: 'subagents.changed' }` |
| `kirocli` | `server.ts:1323-1327` `notifyKirocliChanged` | `{ t: 'kirocli.changed' }`、`{ t: 'subagents.changed' }`、`{ t: 'account.changed', reload: false }` |
| 其他 / 未知 | 旧版无该家族 watcher；`server.ts:1991-2018` `onDelegateDefaultChanged` 的 switch 也没有 default | `[]`（不发帧） |

### 组件更新 `engineUpdated(type)`

`server.ts:1864-1902` 旧 `ComponentUpdater.onUpdated` 在组件更新时调用 `notifyXChanged`/`notifySubagents`（定义在 `server.ts:1306-1327`；帧定义在 `manager.ts:7459-7496`）。`RegistryChange.engines` 不带引擎类型，无法还原家族帧，故由装配层在组件更新时调用 `engineUpdated(type)`：

| `type` | 旧版对应位置 | 广播帧（按顺序） |
|---|---|---|
| `claude` | `server.ts:1901` 只 `manager.notifySubagents()` | `{ t: 'subagents.changed' }` |
| `agy` | `server.ts:1901` 只 `manager.notifySubagents()` | `{ t: 'subagents.changed' }` |
| `codex` | `server.ts:1875-1879` → `notifyCodexChanged`（1306-1309） | `{ t: 'codex.changed' }`、`{ t: 'subagents.changed' }` |
| `codebuddy` | `server.ts:1881-1885` → `notifyCodeBuddyChanged`（1310-1314；checkin 副作用宿主保留） | `{ t: 'codebuddy.changed' }`、`{ t: 'subagents.changed' }` |
| `dsh` | `server.ts:1886-1890` → `notifyDshChanged`（1315-1318） | `{ t: 'dsh.changed' }`、`{ t: 'subagents.changed' }` |
| `pi` | `server.ts:1891-1895` → `notifyPiChanged`（1319-1322） | `{ t: 'pi.changed' }`、`{ t: 'subagents.changed' }` |
| `kirocli` | `server.ts:1896-1900` → `notifyKirocliChanged`（1323-1327：kirocli → subagents → account(false)） | `{ t: 'kirocli.changed' }`、`{ t: 'subagents.changed' }`、`{ t: 'account.changed', reload: false }` |
| 未知 | 按要求写明的约定（旧 `onUpdated` 非引擎组件分支不广播） | `{ t: 'subagents.changed' }` |

### 为什么账号变化只走 registry（方向 A 证据与结论）

已按 HEAD 已提交版本（`git show HEAD:...`）核对 `server/src/engine/runtime/`：

1. **是否注册时就开始转发，而不是等 open**：是。`RuntimeRegistry.register` 在 HEAD `server/src/engine/runtime/index.ts:134-141`（第 138 行 `new LocalEngine(this, adapter)`）同步构造 `LocalEngine`；其构造函数 HEAD `server/src/engine/runtime/engine.ts:19-25` 立即调用 `adapter.watchAccounts?.(() => registry.notify({ kind: 'accounts', type, machine }))`，不涉及 `open`。
2. **是否存在不经 registry 注册、只在 adapters 里出现的类型**：不存在这种 runtime 路径。HEAD 中 `new LocalEngine` 只有 `runtime/index.ts:138` 一处，引擎只能经 `register` 进入 registry（`contract.ts:113-118`，同类型可注销后再次注册）；registry 不会感知未注册的适配器。装配时适配器本来就逐个注册（`docs/engine-v2/wiring/B.md:13`、`server/src/engine/runtime/testing.ts:90`）；远端机器经 `connectRemote` 转发到 `registry.notify`（`runtime/index.ts:114-125`）。旧 `adapters` 参数只是为了再直接订一次同一批 `watchAccounts`；删掉后只要适配器先注册进 registry 就不会漏。
3. **转发是否有延迟或丢事件**：没有。适配器回调里同步调用 `registry.notify`（`engine.ts:22-24`）；`RuntimeRegistry.notify` 同步遍历监听器并 `structuredClone`，单个监听器异常被捕获（`runtime/index.ts:263-267`）；没有队列/去抖。注销时 `LocalEngine.unregister` 先 `this.off?.()` 再 detach（`engine.ts:31-35`），同类型重新注册会新建 `LocalEngine` 并重新订阅（`index.ts:138`）。`runtime.watch` 在创建时同步登记监听器（`index.ts:257-261`），notifier 创建后任何时刻到达的 registry `accounts` 事件都会映射（包括适配器内部异步登记完成前）；不重放 notifier 创建前的历史（直订同样不能）。若适配器违反契约（`watchAccounts` 抛错、返回 Promise 或内部登记异步完成），notifier 不再依赖它的返回值或回调，问题 1-4 一并消失。

**结论：选方向 B**，删除适配器直订与 `directTypes`，只保留 registry 映射；`adapters` 参数改为可选且不读取，兼容旧调用方。接线约束：每个需要账号帧的本机适配器必须先 `registry.register(adapter)`，由 `LocalEngine` 负责订阅并转发 `watchAccounts`；如果未来出现不经 registry 的适配器类型，需要先注册或重新评估直订。

### 读回调、dispose 与异常隔离

- 订阅 callback 内部全程 `try/catch`；映射异常（含畸形 change）或 `broadcast` 异常都不会抛回 registry 的事件循环，不会中断 `registry.watch` 的其他监听器（`RuntimeRegistry.notify` 自身也有 try/catch，`runtime/index.ts:263-267`）。
- `broadcast` 逐帧隔离：某一帧抛错只报告并继续发同组其余帧与后续事件。
- `dispose()`：先置 `disposed`（重入安全，广播中调用 dispose 会阻止同组剩余帧），再安全调用 registry 的取消函数；之后即使外部仍调用缓存的旧回调也不再发帧。
- 订阅阶段：`registry.watch` 抛错只报告 `registry.watch`，不影响 `engineUpdated` 的宿主方法；适配器的 `watchAccounts` 不会被调用，因此它抛错/返回 Promise 不会产生订阅或泄漏。
- 无去抖：`notifier` 不创建定时器；连续变化立即逐次广播（旧版无去抖，前端 `MainApp.tsx:1372-1414` 对 `sessions.changed` 自己做 150ms 合并）。

## 非引擎层广播来源清单（宿主保留）

以下来源不由 `notifier` 产生：它们不是引擎层 `RegistryChange`、registry `accounts` 转发或 `engineUpdated` 组件更新。第 2 步切换旧引擎时，宿主仍应保留 `broadcastGlobal` 调用（或在旧 `Manager` 保留期间继续通过这些入口广播）。

### 直接走 `broadcastGlobal` 的服务（`server/src/server.ts`）

- `288`：`let broadcastGlobal: (msg: ServerMsg) => void = () => {}`（初始化占位）；`2104-2113`：实现（遍历 `wss.clients`，OPEN 连接 `ws.send(JSON.stringify(msg))`，忽略单连接发送异常）。
- `289`：ProxyService `broadcast`（代理状态/节点等帧）。
- `617`：EvolveService `broadcast`。
- `649`：TransferService `broadcast`。
- `894`：translate `onState` → `translate.state`。
- `1585`：VaultService `onLockChange` → vault 锁事件；`1598`：VaultService `broadcast`。
- `1621`：`session.focus` 广播。
- `1632`：ScheduleService `broadcast`。
- `1647`：MailService `onSynced` → `mail.synced`；`1648`：`onNotice`；`1649`：`onNoticesChanged` → `mail.notices`；`1650`：`onDigest` → `mail.digest`。
- `1805`：browser login `onLoggedOut` → `browser.login`；`1806`：`onChanged` → `browser.login.changed`。

### 宿主经旧 `Manager` 发出的非引擎业务帧

- **排空状态 `drain.state`**：`server/src/server.ts:1297-1303`（`drain.onChange` → `manager.notifyDrain`）；新连接补发 `server/src/claude/manager.ts:1581`（`addClient`）；广播实现 `manager.ts:1587-1590`。
- **2FA `2fa.changed`**：`server.ts:1967`（`TwoFaService onChange` → `manager.notifyTwoFa`）；广播实现 `manager.ts:7499-7501`。
- **视频任务 `video.job`**：`server.ts:1956`（`onJob` → `manager.notifyVideoJob`）；广播实现 `manager.ts:1639-1640`。
- **提问/计划倒计时 `promptCountdown`**：`server/src/http.ts:3117`（→ `manager.notifyPromptCountdown`）；广播实现 `manager.ts:7504-7506`。
- **侧栏/置顶/回收站/工作空间等 `sidebar.changed`**：
  - `http.ts:3376,3410,3416,3426,3447,3464,3468,3627,3683`（会话创建/删除/恢复/清空/工作空间与置顶等路由）。
  - `server.ts:316`（pins `onExpire` → `notifySidebar`）；`server.ts:922`（`onSessionCreated`）；`server.ts:1285`（远端会话创建）。
  - `manager.ts:5787`（分叉自动置顶）、`5889`（计划交接自动置顶/取消置顶）、`5969`（`forgetSession`）、`6243`（清理幽灵会话）、`6943`/`7213`/`7312`（账号切换回滚/同账号/完成后的侧栏刷新）。
  - 旧会话侧栏状态点/状态变化路径仍会调用 `changed(cwd)` 或 `notifySidebar`：`manager.ts:1043-1051`（`stops.onChange`：stop 事件 + 状态点变化）、`1077-1085`（`dots` running/状态点 → `changed` 或 `notifySidebar`）；`changed`/`notifySidebar` 定义在 `manager.ts:1634-1636`/`1643-1646`。这些旧引擎会话事件在切换后应逐步由 `RegistryChange.session`/`session.removed` 接管，但其中的宿主状态点/置顶/回收站逻辑仍需保留。
- **子代理配置/默认委派/额度/组件可用性等 `subagents.changed` 与相关家族帧**：
  - `server.ts:1329-1336`（`delegateQuota.subscribe` → `notifySubagents()`，另有 codebuddy 额度记录副作用）。
  - `server.ts:1875-1901`（组件更新：各引擎组件的广播部分改由 `notifier.engineUpdated(id)` 出帧；`codexPool/codebuddyPool/dshPool/kirocliPool.retireAll()`、`codexBackend.clearIncompatible()`、`piBackend.invalidate()` 及 codebuddy `checkin.onAccountsChanged()` 等非广播副作用仍由宿主保留；非引擎组件按各自逻辑处理）。
  - `server.ts:1991-2018`（`onDelegateDefaultChanged`：先 `notifySubagents()`，再按 group 发 `account.changed(false)` / `kirocli.changed` / `agy/codex/codebuddy/dsh/pi.changed`）。
  - `http.ts:4001,4115,4179`（子代理设置路由 → `notifySubagents()`）。
  - `server/src/accountMaxRunsRoute.ts:43`、`server/src/quotaPanelRoute.ts:39`（账号最大并发/额度面板路由 → `notifySubagents()`）。
  - `manager.ts:5397`（会话子代理配置变更 → `notifySubagents()`）。
  - 旧账号服务/CLI 组件 watcher 中的家族+子代理组合调用：`server.ts:1306-1327`（`notifyCodexChanged`/`notifyCodeBuddyChanged`/`notifyDshChanged`/`notifyPiChanged`/`notifyKirocliChanged`）、`1470` 之后各账号服务 `onChanged`（如 `1527-1530` agy、`1533-1541` codex、`1543-1551` codebuddy、以及 dsh/pi/kirocli 对应 watcher）和第 2 步接线中被适配器 `watchAccounts`（经 `LocalEngine` 转发到 registry `accounts`）取代后由本模块发对应帧；`notifyCodeBuddyChanged` 的 `checkin?.onAccountsChanged()` 副作用不属于广播，若旧 watcher 删除需由宿主接线保留。
- **会话配置 `session.config`**：`manager.ts:6942`（换号回滚恢复配置）、`7039`（`alignConfigToAccount`）、`7061`（`applyModelToSession`）。该帧带 `config/account`，不能由 `RegistryChange.session` 的 `sessions.changed` 还原，宿主保留其触发路径。
- **旧 `Manager` 广播方法定义（供宿主来源调用）**：`manager.ts:7459-7506`（`notifyAccount`、`notifyAgy`、`notifyCodex`、`notifyCodeBuddy`、`notifyDsh`、`notifyPi`、`notifyKirocli`、`notifySubagents`、`notifyTwoFa`、`notifyPromptCountdown`）；`manager.ts:1587-1590`（`notifyDrain`）、`1634-1636`（`changed`）、`1639-1640`（`notifyVideoJob`）、`1643-1646`（`notifySidebar`）。

> 说明：上表「账号服务 watcher」中的账号变化帧在切换后由本模块（`registry.watch` 的 accounts 事件；本机适配器 `watchAccounts` 由 `LocalEngine` 在注册时转发）接管；组件更新的广播部分由 `engineUpdated(id)` 接管；宿主只需保留不属于引擎账号 watcher 与非引擎组件的来源、以及停旧池/清缓存/checkin 等非广播副作用，避免同一变化双发。

## 验收标准 ↔ 测试对应

| 验收点 | 测试（`server/src/engine/host/notifier.test.ts`） |
|---|---|
| 对照表每一行都触发真实映射路径并断言旧帧形状 | `全局帧对照表`：`session`、`session.removed`、`engines`、registry `accounts`（含传入适配器/远端）、registry `accounts` 七种已知类型、未知类型、独立帧对象，共 13 例（含逐字段 `toEqual`）。 |
| `engineUpdated` 覆盖 7 个已知类型和 1 个未知类型，与旧实现逐帧对照 | `组件更新 engineUpdated`：7 个已知类型 `it.each` 与旧 `onUpdated` 模型逐帧对照 + 未知类型只发 `subagents.changed` + 广播抛错隔离，共 9 例。 |
| 同步时机/无去抖 | `同步时机 > 旧版无去抖：每次变化立即广播，不创建定时器`（伪定时器计数 0、连续两次立即两次调用）。 |
| 账号变化只走 registry、适配器直订不重复 | `同步时机 > 只走 registry：适配器触发一次账号变化只发一组帧，不重复`（模拟 LocalEngine 转发，断言 `watchAccounts` 只被 LocalEngine 调用一次、帧只一组）；`适配器缺少 watchAccounts、抛错或返回 Promise：notifier 不直订，registry accounts 仍能映射`。 |
| 问题 1-3 的等价断言 | `账号变化只走 registry` 2 例：同类型重新注册后仍发帧（问题 1）、适配器异步注册完成前到达的 registry accounts 事件不丢（问题 2）；`异常隔离 > 适配器 watchAccounts 登记回调后抛错：不直订不双发，dispose 后不再收帧`（问题 3）。 |
| `dispose()` 取消全部订阅、幂等、后不再发帧 | `dispose > 取消全部订阅且幂等，dispose 后不再发帧`、`registry 取消函数抛错时仍完成 dispose 并报告，不外抛`、`广播第一帧时重入 dispose：同一组后续帧不再发`。 |
| 异常不影响其他订阅 | `异常隔离` 4 例：notifier 回调吞掉广播异常不影响同一 registry 其他监听器、广播抛错后同组其余帧与后续事件继续、适配器登记后抛错不双发且 dispose 后无帧、`registry.watch` 抛错后 `engineUpdated` 仍可用且畸形变化不外抛。 |
| 不启动真实 CLI/服务、不写用户目录 | 全部测试使用内存假 registry/适配器/广播，无临时文件、无子进程、无网络。 |

### 变异自证

修复后基线 `notifier.ts` sha256：`09036D06FDAE54C14142B2A498230FFE922A7C8B7170E5977424A105B5D0569D`。每处临时改坏 → 跑 `npx vitest run src/engine/host/notifier.test.ts` 确认失败 → 恢复 → 核对 sha256 一致：

1. **问题 1 等价**：增加 `seenAccounts` 集合，按 `type` 跳过本机重复的 registry `accounts` 事件（模拟直订标记只增不减导致后续事件被跳过）→ **2 failed / 32 passed**（`同一类型重新注册后 registry accounts 仍正常发帧`、`广播抛错后同组其余帧与后续事件继续发`）。
2. **问题 2 等价**：registry 回调对本地 `accounts` 事件一律 `return`（模拟直订标记在注册完成前就永久跳过）→ **16 failed / 18 passed**（含 `适配器异步注册完成前到达的本机 registry accounts 事件不丢`）。
3. **问题 3 等价**：在 registry 订阅之后重新加回直接遍历 `options.adapters` 订阅 `watchAccounts` 并 emit 的旧逻辑 → **14 failed / 20 passed**（含 `只走 registry：适配器触发一次账号变化只发一组帧，不重复`、`适配器 watchAccounts 登记回调后抛错：不直订不双发，dispose 后不再收帧`）。
4. **engineUpdated 帧顺序**：把 `kirocli` 帧顺序改成 `subagents.changed` → `kirocli.changed` → `account.changed`（旧顺序应为家族帧在前）→ **2 failed / 32 passed**（`已知类型 kirocli 与旧 onUpdated 逐帧一致`、`engineUpdated 广播抛错后同组其余帧与后续调用继续`）。

恢复后 `notifier.ts` sha256 与基线完全一致，34 例全过。本包未运行全量测试；未修改共享树中其他包正在进行的未跟踪文件。

## 未测项 / 风险 / 需复核选择

- **需复核映射选择**：
  1. `RegistryChange.engines` 仍映射为 `subagents.changed`：依据旧版组件装上/更新时 claude/agy 只发 `notifySubagents()`（`server.ts:1901`）以及协议注释（`protocol.ts:3531`，后端可用性变化走该帧）。组件更新的家族帧由新增 `engineUpdated(type)` 逐帧还原；如果主代理认为 `engines` 仅影响新 UI 引擎列表而旧前端无需重取子代理，可改为不发帧，但这样会丢失旧版引擎注册/注销触发的 `subagents.changed`。
  2. `RegistryChange.session.removed` 只发 `sidebar.changed`，不发 `sessions.changed`：旧 `forgetSession` 仅 `notifySidebar`（`manager.ts:5969`），且旧协议 `sessions.changed` 需要 `cwd` 字段而 `RegistryChange.session.removed` 不带 cwd；前端 `sidebar.changed` 会重取会话列表（`MainApp.tsx:1415-1416`）。
  3. `claude` 账号变化只发 `reload:false`：旧代码 `reload:true` 分支（`server.ts:1458-1460`）存在但当前没有生产者，协议注释（`protocol.ts:3519`）明确已不再发出。如未来恢复 `reload:true` 语义，需要新的引擎层信号，当前 `RegistryChange.accounts` 无法区分。
  4. 账号变化包含 `subagents.changed`（与旧 `notifyXChanged`/`notifySubagents` 组合一致）；宿主若在切换时同时保留旧账号 watcher，会双发，必须按「非引擎层来源」删掉被接管部分。
  5. 未知 `EngineType` 的账号变化不发帧：旧版无对应家族 watcher，`onDelegateDefaultChanged` switch 也无 default；新引擎若新增类型，需要在此表补行（或主代理确认用通用刷新帧）。
  6. `engineUpdated` 未知类型发 `subagents.changed`（任务约定）：旧 `onUpdated` 对未列出的非引擎组件（除 `gh` 特殊处理外）实际不广播；装配层只应对引擎组件 id 调用 `engineUpdated`，或接受未知类型统一刷新后端可用性。`kirocli` 按旧 `notifyKirocliChanged` 顺序为家族帧 → `subagents.changed` → `account.changed(false)`。
- **接线约束（方向 B）**：只走 registry 后，账号帧依赖适配器已 `registry.register`。旧测试中传入 `adapters` 的调用方仍可编译运行，但该参数不再产生订阅；如果未来存在不经 registry 的适配器类型，账号变化将不会到达 notifier，需要先注册或重新评估直订。`LocalEngine` 的转发逻辑在 HEAD `runtime/engine.ts:19-25`，本包未修改 runtime。
- **不直接产出（宿主必须保留）**：`drain.state`、`2fa.changed`、`video.job`、`promptCountdown`、`session.config`、`session.focus`、pins/trash/workspace 等 `sidebar.changed`、子代理配置/默认委派/额度等 `subagents.changed`、组件更新的旧池停用/缓存清理/codebuddy `checkin.onAccountsChanged` 副作用，以及非引擎服务的 `broadcastGlobal`（见上清单）。
- **未测项**：
  - 未做主代理/宿主的真实接线测试（`createGlobalNotifier` 在 `server.ts` 中的创建时机、`engineUpdated` 在 `ComponentUpdater.onUpdated` 的调用、进程关闭 `dispose`）；未与旧 manager 双跑验证旧/新全局帧是否完全一致（测试中用逐帧表与旧实现模型对照）。
  - 未用真实 `RuntimeRegistry`/`LocalEngine`/真实适配器做集成测试（本模块单测全部是假对象，`LocalEngine` 转发行为按 HEAD 代码核对，未在真实 runtime 中触发）；测试里的“适配器触发账号变化”用模拟转发验证。
  - 未测试远端机器 `accounts` 事件与 `machine` 过滤在部署拓扑下的实际帧（本模块对远端事件按 type 映射，但旧 `ServerMsg` 无 `machine` 字段，所有连接的旧前端都会刷新）。
  - 未测试多个 notifier 实例同时存在时的行为（各自独立订阅 registry）；未测试 `adapters` 传入一次性迭代器或迭代时抛错（该参数已不读取）。
  - 未做 WebSocket 真实发送/连接断开集成；`broadcast` 异常只在单测用抛错假函数验证。
  - 未启动真实 CLI、账号服务、浏览器或用户目录（按任务约束未运行真实 CLI）；未运行全量 `npm test`。
- **其他**：`server/src/engine/host/notifier.ts` 中 `onError` 默认吞掉异常（不依赖日志），生产接线若需可观测性应传入 `onError` 记录。`dispose()` 同步返回，不等待正在进行的异步操作；由于回调同步发帧且 `disposed` 标志在广播前后检查，dispose 后不会再有由本模块发起的帧。`engineUpdated` 与旧实现一样同步逐帧广播，不创建定时器。
