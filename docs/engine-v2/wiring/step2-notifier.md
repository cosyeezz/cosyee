# engine-v2 第 2 步 notifier 接线说明

## 当前进度 / 剩余事项

- 已完成 `server/src/engine/host/notifier.ts`：
  - 导出 `createGlobalNotifier({ registry, adapters, broadcast, onError? })`（返回 `{ dispose() }`），以及纯映射函数 `accountFrames(type)`、`changeFrames(change)`。
  - 订阅 `registry.watch` 与各适配器的 `watchAccounts`，把新引擎层的全局变化映射为旧前端全局帧；逐帧同步 `broadcast`，不加去抖/合并（旧服务端没有，前端自己做 `sessions.changed` 150ms 尾部去抖）。
  - 本机适配器直订与 `LocalEngine` 的 registry `accounts` 转发去重（见下文）；`dispose()` 幂等取消全部订阅，之后（含广播重入 dispose）不再发帧；所有订阅/广播/取消回调异常均隔离。
- 已新增 `server/src/engine/host/notifier.test.ts`，23 例全部通过（假 registry、假适配器、假广播，不启动真实 CLI、服务、网络或用户目录）。
- 未修改任务禁止清单中的任何文件；未改 `server.ts`、`http.ts`、`manager.ts`，没有在宿主入口接线，也没有删除任何旧代码。
- 剩余事项（属后续第 2 步装配）：
  - 在宿主创建 registry/adapter 后调用 `createGlobalNotifier`，进程关闭时 `dispose()`；把旧账号/家族 watcher 和旧 `changed/notifySidebar/notifyAccount/notifyX` 的引擎侧调用替换为本模块，宿主保留的非引擎来源继续保留（见「非引擎层广播来源清单」）。
  - 真实入口切换、旧 manager/账号 watcher 删除、真实 CLI/多机联调与回归不在本包范围。
- 验证结果（在本工作树执行）：
  - `cd server && npx vitest run src/engine/host/notifier.test.ts` → **1 个文件、23 例全部通过**。
  - `cd server && npx vitest run src/engine/host/notifier.test.ts` 变异自证（详见下文）4 处全部先失败、恢复后 23 例全过；最终 `notifier.ts` sha256 与原始一致（`0EB4D53A4A867EE72E253CBE4B88037C070F694ADAA59569208A281AAA385F71`）。
  - 根目录 `npm run typecheck`：shared 通过；server 报 4 条错误，全部位于其他包未跟踪的 `server/src/engine/host/automation.test.ts:344` 与 `server/src/engine/host/toolHandlers.test.ts:92,374`，**本包 `notifier.ts` / `notifier.test.ts` 0 条错误**（该命令因 `&&` 在 server 阶段停止，未继续 web/desktop）。

## 模块与用法

| 文件 | 导出 / 职责 |
|---|---|
| `server/src/engine/host/notifier.ts` | `createGlobalNotifier(options): GlobalNotifier`：订阅注册中心与适配器账号监听，映射并广播旧全局帧；`GlobalNotifier.dispose()` 幂等退订；`accountFrames(type)`、`changeFrames(change)` 为纯映射（测试/文档对照用）。 |
| `server/src/engine/host/notifier.test.ts` | 对照表逐行、无去抖同步时机、双来源去重、dispose、异常隔离共 23 例。 |

### API

```ts
import { createGlobalNotifier } from './engine/host/notifier.js';

const notifier = createGlobalNotifier({
  registry,                 // 至少 { machine: string; watch(cb): () => void }
  adapters,                 // Iterable<{ type: string; watchAccounts?(cb): () => void }>
  broadcast: (msg) => broadcastGlobal(msg),
  onError: (context, error) => log?.('warn', context, error), // 可选；默认吞掉
});
// 进程关闭 / 热重载：
notifier.dispose();
```

- `registry` 结构上兼容 `RuntimeRegistry`（`machine` + `watch`）；`adapters` 传本机适配器集合（数组或任何 `Iterable`）。
- `broadcast` 直接接宿主现有 `server.ts:2104-2113` 的 `broadcastGlobal`；`notifier` 不创建 WebSocket，也不改发送格式。
- `dispose()` 可重复调用；取消注册中心和各适配器订阅，即使某个取消函数抛错也继续取消其余订阅并报告。
- 异常通过可选 `onError(context, error)` 报告，上下文包含 `broadcast`、`registry`、`registry.watch`、`watchAccounts:<type>`、`account:<type>`、`dispose:<context>`；`onError` 自身抛错也不会外泄。

## 映射对照表（新引擎层 → 旧全局帧）

帧对象逐字段与旧版 `Manager.broadcast` 一致，顺序与旧版调用顺序一致，不附加 `machine` 等新字段。

### RegistryChange

| 新来源（`RegistryChange`） | 新层发出点 | 旧版对应位置 | 广播帧（按顺序） |
|---|---|---|---|
| `{ kind: 'session', machine, info }` | `server/src/engine/runtime/session.ts:99-101`（`describe()` 变化；仅 persistent 会话） | `server/src/claude/manager.ts:1634-1636` `changed(cwd)`；旧触发点含 `manager.ts` 标题/状态/计划/attention 等大量 `changed(cwd)` 调用（如 1037-1050、1079-1085、1819、1878 等） | `{ t: 'sessions.changed', cwd: info.cwd }`（原样使用 `info.cwd`） |
| `{ kind: 'session.removed', machine, sessionId }` | `server/src/engine/runtime/index.ts:192-197`（`forget`；ephemeral 不发） | `server/src/claude/manager.ts:5910-5970` `forgetSession` 末尾 `5969 notifySidebar()`（旧无 cwd 的 sessions.changed） | `{ t: 'sidebar.changed' }` |
| `{ kind: 'engines', machine }` | `server/src/engine/runtime/index.ts:120,123,140,161`（remote connect/disconnect、register、detach） | `server/src/server.ts:1901`（claude/agy 组件 updated 只 `notifySubagents()`）；`shared/src/protocol.ts:3531`（后端装上/卸载/登录状态变化也发 `subagents.changed`） | `{ t: 'subagents.changed' }` |
| `{ kind: 'accounts', machine, type }` | `server/src/engine/runtime/engine.ts:22-24`（LocalEngine 把 `adapter.watchAccounts` 转发到 registry）；远端机器注册中心事件 | 旧账号 watcher 组合，见下表；本地已直订类型去重后跳过 | 按 `type` 映射，见下表 |

### 账号 / 家族变化

表内同时适用于 `registry.watch` 的 `{ kind: 'accounts', type }` 与适配器 `watchAccounts` 回调；`<type>` 未知时返回空数组（旧版没有未知家族的 watcher 分支或 switch default）。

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

### 去重：适配器直订与 LocalEngine 转发

- `LocalEngine` 构造时已经订阅 `adapter.watchAccounts`，并把它转发成 `registry.notify({ kind: 'accounts', type, machine })`（`server/src/engine/runtime/engine.ts:19-25`）。本模块为满足「同时订阅 registry 与各适配器 watchAccounts」并避免本地账号变化双发：
  - 成功直接订阅某类型适配器的 `watchAccounts` 后记录 `directTypes.add(type)`（按 `type` 去重，同一类型只订第一个适配器）。
  - 收到 `registry` 的 `accounts` 事件时，仅当 `change.machine === registry.machine && directTypes.has(change.type)` 才跳过；该事件由已直订的适配器回调负责出帧。
  - 以下情况不跳过，按 `accountFrames(type)` 正常映射：远端机器（`machine` 不同）、未传对应适配器、适配器没有 `watchAccounts`、`watchAccounts` 注册抛错（注册失败会从 `directTypes` 删除并退回 registry 路径）。
- 该规则只消除同一次变化的双来源重复，不合并/去抖不同事件；同一事件中的多帧（如 kirocli 三帧）仍按旧顺序逐帧同步广播。

### 读回调、dispose 与异常隔离

- 订阅 callback 内部全程 `try/catch`；映射异常（含畸形 change）或 `broadcast` 异常都不会抛回 registry/adapter 的事件循环，不会中断 `watchAccounts` 的其他订阅者（`RuntimeRegistry.notify` 自身也有 try/catch，`runtime/index.ts:263-267`）。
- `broadcast` 逐帧隔离：某一帧抛错只报告并继续发同组其余帧与后续事件。
- `dispose()`：先置 `disposed`（重入安全，广播中调用 dispose 会阻止同组剩余帧），再逐个安全调用 registry/adapter 的取消函数；之后即使外部仍调用缓存的旧回调也不再发帧。
- 订阅阶段：`registry.watch` 抛错不影响适配器订阅；某个适配器 `watchAccounts` 抛错不影响其余适配器，并允许其 registry `accounts` 事件走兜底映射。
- 无去抖：`notifier` 不创建定时器；连续变化立即逐次广播（旧版无去抖，前端 `MainApp.tsx:1372-1414` 对 `sessions.changed` 自己做 150ms 合并）。

## 非引擎层广播来源清单（宿主保留）

以下来源不由 `notifier` 产生：它们不是引擎层 `RegistryChange` 或账号 watcher 事件。第 2 步切换旧引擎时，宿主仍应保留 `broadcastGlobal` 调用（或在旧 `Manager` 保留期间继续通过这些入口广播）。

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
  - `server.ts:1901`（claude/agy 组件 updated → `notifySubagents()`）。
  - `server.ts:1991-2018`（`onDelegateDefaultChanged`：先 `notifySubagents()`，再按 group 发 `account.changed(false)` / `kirocli.changed` / `agy/codex/codebuddy/dsh/pi.changed`）。
  - `http.ts:4001,4115,4179`（子代理设置路由 → `notifySubagents()`）。
  - `server/src/accountMaxRunsRoute.ts:43`、`server/src/quotaPanelRoute.ts:39`（账号最大并发/额度面板路由 → `notifySubagents()`）。
  - `manager.ts:5397`（会话子代理配置变更 → `notifySubagents()`）。
  - 旧账号服务/CLI 组件 watcher 中的家族+子代理组合调用：`server.ts:1306-1327`（`notifyCodexChanged`/`notifyCodeBuddyChanged`/`notifyDshChanged`/`notifyPiChanged`/`notifyKirocliChanged`）、`1470` 之后各账号服务 `onChanged`（如 `1527-1530` agy、`1533-1541` codex、`1543-1551` codebuddy、以及 dsh/pi/kirocli 对应 watcher）和第 2 步接线中被适配器 `watchAccounts` 取代后由本模块发对应帧；`notifyCodeBuddyChanged` 的 `checkin?.onAccountsChanged()` 副作用不属于广播，若旧 watcher 删除需由宿主接线保留。
- **会话配置 `session.config`**：`manager.ts:6942`（换号回滚恢复配置）、`7039`（`alignConfigToAccount`）、`7061`（`applyModelToSession`）。该帧带 `config/account`，不能由 `RegistryChange.session` 的 `sessions.changed` 还原，宿主保留其触发路径。
- **旧 `Manager` 广播方法定义（供宿主来源调用）**：`manager.ts:7459-7506`（`notifyAccount`、`notifyAgy`、`notifyCodex`、`notifyCodeBuddy`、`notifyDsh`、`notifyPi`、`notifyKirocli`、`notifySubagents`、`notifyTwoFa`、`notifyPromptCountdown`）；`manager.ts:1587-1590`（`notifyDrain`）、`1634-1636`（`changed`）、`1639-1640`（`notifyVideoJob`）、`1643-1646`（`notifySidebar`）。

> 说明：上表「账号服务 watcher」中的账号变化帧在切换后由本模块（`adapters` 的 `watchAccounts` / registry `accounts`）接管；宿主只需保留不属于引擎账号 watcher 的来源（子代理配置/默认委派/额度/组件更新的非账号部分、codebuddy checkin 副作用等），避免同一变化双发。

## 验收标准 ↔ 测试对应

| 验收点 | 测试（`server/src/engine/host/notifier.test.ts`） |
|---|---|
| 对照表每一行都触发真实映射路径并断言旧帧形状 | `全局帧对照表`：`session`、`session.removed`、`engines`、registry `accounts`（未直订/远端）、`watchAccounts` 七种已知类型、未知类型、独立帧对象，共 13 例（含逐字段 `toEqual`）。 |
| 同步时机/无去抖 | `同步时机 > 旧版无去抖：每次变化立即广播，不创建定时器`（伪定时器计数 0、连续两次立即两次调用）。 |
| 两个账号来源不重复且兜底可用 | `本机已直接订阅的适配器：registry 转发的 accounts 事件不重复出帧`；`适配器没有 watchAccounts 或 watchAccounts 注册失败时，registry accounts 仍能映射`。 |
| `dispose()` 取消全部订阅、幂等、后不再发帧 | `dispose > 取消全部订阅且幂等，dispose 后不再发帧`、`广播第一帧时重入 dispose：同一组后续帧不再发`。 |
| 异常不影响其他订阅 | `异常隔离` 4 例：广播抛错不中断同源其他订阅者、同组后续帧与后续事件继续、适配器注册抛错不影响其他适配器并可退回 registry 映射、`registry.watch` 抛错仍订阅适配器且畸形变化不外抛；另外 `dispose > 某个取消函数抛错时继续取消其余订阅并报告`。 |
| 不启动真实 CLI/服务、不写用户目录 | 全部测试使用内存假 registry/适配器/广播，无临时文件、无子进程、无网络。 |

### 变异自证

原始 `notifier.ts` sha256：`0EB4D53A4A867EE72E253CBE4B88037C070F694ADAA59569208A281AAA385F71`。每处临时改坏 → 跑 `npx vitest run src/engine/host/notifier.test.ts` 确认失败 → 恢复 → 核对 sha256 一致：

1. **映射**：`changeFrames` 的 `cwd: change.info.cwd` 改为 `change.info.sessionId` → **4 failed / 19 passed**（session 相关断言失败）。
2. **dispose**：`dispose()` 内 `disposed = true` 注释掉 → **2 failed / 21 passed**（dispose 后仍发帧/重入 dispose 未止后续帧）。
3. **异常隔离**（代替不存在的去抖变异；旧版无去抖，本模块未加）：移除 `emit` 中 `broadcast(frame)` 的 try/catch → **2 failed / 21 passed**（广播抛错外泄、同组后续帧未发）。
4. **额度外补做去重变异**：把 registry accounts 跳过条件改成 `if (false && ...)` → **1 failed / 22 passed**（本机已直订类型重复出帧）。

恢复后 `notifier.ts` sha256 与原始完全一致，23 例全过。本包未运行全量测试；未修改共享树中其他包正在进行的未跟踪文件。

## 未测项 / 风险 / 需复核选择

- **需复核映射选择**：
  1. `RegistryChange.engines` 映射为 `subagents.changed`：依据旧版组件装上/更新时 claude/agy 只发 `notifySubagents()`（`server.ts:1901`）以及协议注释（`protocol.ts:3531`，后端可用性变化走该帧）。旧版没有“引擎目录变化”专用帧；如果主代理认为 `engines` 仅影响新 UI 引擎列表而旧前端无需重取子代理，可改为不发帧，但这样会丢失旧版组件变化触发的 `subagents.changed`。
  2. `RegistryChange.session.removed` 只发 `sidebar.changed`，不发 `sessions.changed`：旧 `forgetSession` 仅 `notifySidebar`（`manager.ts:5969`），且旧协议 `sessions.changed` 需要 `cwd` 字段而 `RegistryChange.session.removed` 不带 cwd；前端 `sidebar.changed` 会重取会话列表（`MainApp.tsx:1415-1416`）。
  3. `claude` 账号变化只发 `reload:false`：旧代码 `reload:true` 分支（`server.ts:1458-1460`）存在但当前没有生产者，协议注释（`protocol.ts:3519`）明确已不再发出。如未来恢复 `reload:true` 语义，需要新的引擎层信号，当前 `RegistryChange.accounts` 无法区分。
  4. 账号变化包含 `subagents.changed`（与旧 `notifyXChanged`/`notifySubagents` 组合一致）；宿主若在切换时同时保留旧账号 watcher，会双发，必须按「非引擎层来源」删掉被接管部分。
  5. 未知 `EngineType` 不发帧：旧版无对应家族 watcher，`onDelegateDefaultChanged` switch 也无 default；新引擎若新增类型，需要在此表补行（或主代理确认用通用刷新帧）。
- **账号双来源去重**：`directTypes` 按 `type` 粒度跳过本机 registry `accounts` 事件。副作用是：若宿主传入的适配器对象 `watchAccounts` 实际不回调（实现缺陷）而同类型 LocalEngine 又能正常转发，则本地 registry 兜底会被跳过；当前定义是“成功调用 `watchAccounts` 即视为该类型已直订”，注册抛错会回退 registry。同一类型多个适配器只订第一个。需要在真实装配验证适配器 `watchAccounts` 行为。
- **不直接产出（宿主必须保留）**：`drain.state`、`2fa.changed`、`video.job`、`promptCountdown`、`session.config`、`session.focus`、pins/trash/workspace 等 `sidebar.changed`、子代理配置/默认委派/额度/组件更新非账号广播、codebuddy `checkin.onAccountsChanged` 副作用，以及非引擎服务的 `broadcastGlobal`（见上清单）。
- **未测项**：
  - 未做主代理/宿主的真实接线测试（`createGlobalNotifier` 在 `server.ts` 中的创建时机、进程关闭 `dispose`）；未与旧 manager 双跑验证旧/新全局帧是否完全一致。
  - 未用真实 `RuntimeRegistry`/`LocalEngine`/真实适配器做集成测试（本模块单测全部是假对象）；`runtime/engine.ts` 的 LocalEngine 转发去重逻辑按代码核对，未在真实 runtime 中触发。
  - 未测试远端机器 `accounts` 事件与 `machine` 过滤在部署拓扑下的实际帧（本模块对远端事件按 type 映射，但旧 `ServerMsg` 无 `machine` 字段，所有连接的旧前端都会刷新）。
  - 未测试多个 notifier 实例或多个订阅者同时存在时的去重（`directTypes` 为实例内状态）；未测试 `adapters` 传入一次性迭代器或迭代时抛错。
  - 未做 WebSocket 真实发送/连接断开集成；`broadcast` 异常只在单测用抛错假函数验证。
  - 未启动真实 CLI、账号服务、浏览器或用户目录（按任务约束未运行真实 CLI）；未运行全量 `npm test`。
- **其他**：`server/src/engine/host/notifier.ts` 中 `onError` 默认吞掉异常（不依赖日志），生产接线若需可观测性应传入 `onError` 记录。`dispose()` 同步返回，不等待正在进行的异步操作；由于回调同步发帧且 `disposed` 标志在广播前后检查，dispose 后不会再有由本模块发起的帧。
