# engine-v2 step2：浏览器门面（BrowserFacade）

状态：已完成实现、单元测试、类型检查（新文件 0 错误）、变异自证；未接生产 HTTP/WebSocket 调用点，未改其他包文件。

## 交付文件

| 文件 | 说明 |
| --- | --- |
| `server/src/browser/facade.ts` | 新增 `BrowserFacade`：按出口绑定分流本机 / VM、绑定变化清理、合并 `BrowserProfileLookup`、宿主 VM 会话表与 `release(actor)`、错误映射、能力描述 |
| `server/src/browser/facade.test.ts` | 新增 35 个用例，使用真实 `VmBrowserManager` + `vm/fakes.ts`，不启动真实浏览器 / WSL |
| `docs/engine-v2/wiring/step2-browser-facade.md` | 本文档 |

导出接口摘要：

- `BrowserFacade implements BrowserProfileLookup`，构造参数 `{ local, vm, egress }`；`local`/`vm` 用结构化最小接口，直接适配真实 `BrowserManager` / `VmBrowserManager`。
- `open(profileId, actor)` → 判别联合 `{ backend:'local', profileId, namespaceId:null, session } | { backend:'vm', profileId, namespaceId, session }`。
- `watch(profileId, actor, targetId, send, window?)` → 仅 VM 身份可用，返回受门面管理的 watcher；本机身份抛 `UNSUPPORTED`。
- `release(actor)`：同步、幂等，清理宿主表中该 actor 的所有 VM watcher 与页签；本机 caller 不经过此表。
- `list()` / `byProfiles()` / `stop()` / `onChange()` / `notifyChanged()` / `dispose()`。
- `backendOf(profileId)`、`capabilitiesOf(profileId)`。
- 常量：`BROWSER_CAPABILITY_IDS`、`VM_UNSUPPORTED_CAPABILITIES`、`LOCAL_UNSUPPORTED_CAPABILITIES`、`LOCAL_BROWSER_CAPABILITIES`、`VM_BROWSER_CAPABILITIES`。
- `mapBrowserError(error)`：`EngineFault` → HTTP 状态 + 固定安全文案；未知码 / 非 `EngineFault` → 500 通用文案。

## 分流与绑定变化语义

1. **归属唯一**：`egress.namespaceOf(profileId) === null` 只走 `local.session(profileId)`，绝不调用 VM；非 null 只走 `vm.open(profileId, actor)`，VM 报错原样向外抛，catch 中绝不回退本机或直连。
2. **观察门禁**：`watch()` 先等待当前绑定稳定；未绑定身份直接 `UNSUPPORTED`，不会创建本机会话。VM `watch()` 期间若绑定变化、表项失效，会在拿到底层 watcher 后立即关闭并抛 `EGRESS_BLOCKED`（retryable）。
3. **首次观察不误停**：`readBinding` 首次只记录 `namespaceOf` 结果，不主动 stop；仅在已知旧值 `prev !== next` 时启动过渡，避免构造后 `egress.onChange` 初始化事件误停本机。
4. **过渡清理**：绑定变化时同步 `dropProfileSessions(profileId)`（关闭该身份所有 watcher、清空表中所有 actor 的该身份条目），再按 profile 串行执行旧后端关闭：
   - `null → ns`：`local.stopProfile`
   - `ns → null` 或 `ns → 另一 ns`：`vm.stop`
   - 清理失败记入 `closeErrors`：`open/stop` 先等待清理链，失败会 `fault('EGRESS_BLOCKED', ...)`（retryable），不会静默切到新后端；后续再次调用会重试旧后端关闭，成功后才放行。
5. **并发重查**：`open` 在 `vm.open` await 完成后再次核对绑定；若期间改绑，尝试 `vm.stop` 并抛 `EGRESS_BLOCKED`，不登记旧会话。
6. **释放**：`release(actor)` 先删宿主表（key 为 `${kind}\0${caller}`），再关闭该 actor 的全部 watcher 并调用各 VM 会话 `release(actor)`（异常吞掉仅用于清理）；重复调用幂等，未登记 actor 无操作，不触碰本机侧。
7. **生命周期**：`dispose()` 退订 `egress` / VM 监听，清 listeners、watchers、会话表和绑定记录；不 dispose 外部持有的 local / VM 后端（由宿主的 `browser.dispose()` / VM manager 生命周期负责）。

## 合并 lookup 与拓扑接线

- `list()`：先本机 `allTabs()` 顺序，再追加仅 VM 有的身份，按 id 去重；每个身份按当前绑定选后端，取归属后端的 label/tabs（未绑定本机身份不会丢失，VM 标签页数取 VM `list()`）。
- `byProfiles(ids)`：只把绑定身份传给 `vm.byProfiles(vmIds)`；本机身份从 `allTabs()` 过滤 `running` 生成 `{ effect:'stop' }` 条目，两边互不混传。
- `stop(profileId)`：等待当前过渡，清宿主表后只调用归属后端的 stop。
- `onChange(cb)`：汇总 VM `onChange`、出口绑定变化，以及宿主在本机 profile CRUD 后调用的 `notifyChanged()`；返回退订函数。
- **TopologyService 接线注意**：`TopologyService.open({ browsers, ... })` 可直接接收 `BrowserFacade`（实现 `BrowserProfileLookup`）。但 `TopologyService` 自身的 `browserEgress` 在构造内部创建，而 `browsers` 又是构造参数：生产接线不要直接互传实例，建议给门面传一个延迟代理（`namespaceOf(id) => service?.browserEgress.namespaceOf(id) ?? null`，`info` / `onChange` 同理，待 service 构造后再转发/补订阅），或先把 egress 建好再同时注入两边，避免循环依赖和构造期提前读 undefined。出口变化由 `egress.onChange` → 门面清理 + 发 change → Topology 刷新；`TopologyService` 自己也会订阅 `browsers.onChange` 刷新。

## 错误映射

`mapBrowserError(error)` 只读取 `EngineFault` 的 `code`、`error.retryable`、有限数值 `retryAt`，**不读取也不拼接 `error.message`、`detail` 或 cause**，输出固定文案：

| code | HTTP | 固定安全文案 |
| --- | --- | --- |
| `INVALID_ARGUMENT` | 400 | 浏览器请求参数无效 |
| `AUTH_REQUIRED` | 403 | 没有权限执行该浏览器操作 |
| `EGRESS_BLOCKED` | 403 | 该浏览器身份的出口被阻断或未就绪 |
| `SESSION_NOT_FOUND` / `ACCOUNT_NOT_FOUND` | 404 | 没有找到对应会话 / 没有找到对应账号 |
| `CONFLICT` | 409 | 浏览器操作冲突，请稍后重试 |
| `SESSION_CLOSED` | 409 | 会话已关闭 |
| `ACCOUNT_UNAVAILABLE` | 409 | 账号当前不可用 |
| `UNSUPPORTED` / `MODEL_UNAVAILABLE` | 422 | 当前浏览器身份不支持该操作 |
| `QUOTA_EXCEEDED` | 429 | 浏览器操作额度已用尽 |
| `RATE_LIMITED` | 429 | 浏览器操作过于频繁，请稍后重试 |
| `TRANSPORT_LOST` | 503 | 与隔离浏览器的连接已断开 |
| `ENGINE_UNAVAILABLE` | 503 | 隔离浏览器服务暂不可用 |
| `TIMEOUT` | 504 | 浏览器操作超时 |
| `INTERNAL` / 未知码 / 非 `EngineFault` | 500 | 浏览器操作失败 |

旧本机 `HttpError`（`{status,message}`）路径保持原样，不由该函数改写；接入 VM 路由时仅对 VM/`EngineFault` 使用 `mapBrowserError`，避免把内部文本带到响应。

## 能力描述

每个身份返回 `{ backend, namespaceId?, capabilities }`，`capabilities` 为全部 30 个能力 ID 的布尔映射（local 不带 `namespaceId` 字段；每次返回拷贝，避免外部修改常量）。

- **本机 local**：除 `view.window` 为 `false`（旧本机推流是页面视口，无完整 OS 窗口）外全部为 `true`。
- **VM 当前支持（true）**：`tabs.list`、`tabs.create`、`tabs.close`、`view.page`、`view.window`（仅 user actor 且同时一个）、`input.text`、`input.keyboard`、`input.mouse`、`input.navigate`、`takeover.pause`、`takeover.give`。
- **VM 暂不支持旧能力（false，共 19 项）**：
  `tabs.activate`、`tabs.metadata`、`navigation.history`、`hover`、`focus-text`、`takeover.handoff`、`panel.size`、`session.context`、`dialog`、`file-upload`、`pick`、`marks`、`history`、`keep-login`、`window.display`、`cards`、`agent-cdp`、`agent-tabs`、`ai-activity`。

说明：当前 VM 会话没有 pick / 上传 / marks / history / keep-login / dialog / 面板尺寸 / 会话上下文 / 卡片 / CDP relay 等实现；后续 CDP 桥补齐后再更新这些布尔值与清单。`tabs.metadata` 的 title/url 目前为空、`ai` 恒 false，故也不声明支持。

## 验收标准 ↔ 测试映射（`server/src/browser/facade.test.ts`，共 35 用例）

| 验收标准 | 测试用例 |
| --- | --- |
| 未绑定只走本机，VM 不启动 | `未绑定身份只走本机 BrowserManager，不调用 VM` |
| 已绑定只走 VM，不碰本机 | `绑定身份只走 VM 会话，不调用本机会话` |
| VM 阻断报错且不调本机 | `出口阻断时报 EGRESS_BLOCKED，不调用本机也不 stop 本机` |
| VM 错误原样传播、不回退 | `VM 启动错误原样传播，不吞掉也不回退本机` |
| 本机改绑先停本机再走 VM | `本机身份改绑 Namespace 后先停本机再走 VM，不静默串后端`；`改绑时旧后端关闭失败会拒绝打开，修复后重试才切到 VM` |
| 合并 list 不丢本机、不重复 | `list 合并不重复，按归属取本机或 VM 的标签与页签数` |
| byProfiles 按归属转发 | `byProfiles 只把绑定身份交给 VM，本机只报告运行中的身份` |
| stop 按归属转发 | `stop 只调用当前归属后端` |
| onChange 通知/退订 | `onChange 汇总 VM 与出口绑定变化，可通知与退订` |
| 可注入 TopologyService | `可直接作为 BrowserProfileLookup 注入 TopologyService 并出现在视图中` |
| release 清 watcher/表、幂等 | `release(actor) 关闭观察者、释放页签并清空表，重复调用幂等` |
| 绑定变化同步关闭观察者、等旧后端停止 | `VM 改回未绑定：同步关闭观察者，等待旧 VM 停止后打开本机，不回退旧 VM`；`Namespace 变化关闭旧 VM 会话与观察者，再在新 Namespace 打开新会话` |
| 错误映射状态码、固定文案、不泄露 | `错误映射` 下 16 个参数化码用例 + `保留安全 retryable/retryAt 元数据` + `未知错误码、普通 Error 与字符串统一 500 兜底，不泄露文本` |
| 能力描述与真实一致 | `本机能力表：除 view.window 外均可用，不带 namespaceId`；`VM 能力表：暂不支持清单正好是全部 false 项，且旧能力清单齐全`；`VM 实际能力与能力表一致：支持项可执行，旧能力方法不存在` |

测试使用 `FakeEgress` 预置绑定、`FakeVmHost` / `FakeNetwork` / `FakeSandboxHost` / `createGuestLink` 模拟 guest，真实 `VmBrowserManager` 执行授权/启动/清理；未使用真实浏览器、WSL 或网络。

## 命令与结果摘要

- 测试（`F:/Cosyee-engine/server`）：`npx vitest run src/browser/facade.test.ts` → `1 passed`，`35 passed`。
- 类型检查（`F:/Cosyee-engine`）：`npx tsc -p server/tsconfig.json --noEmit` → 本包新文件 0 错误；其他位置已有 9 个错误（未处理）：`engine-host/egress-guest.ts` 3 个、`server/src/egress/entry/entry.ts` 1 个、`server/src/engine/adapters/acp/accounts.test.ts` 2 个、`server/src/engine/adapters/capabilities.test.ts` 1 个、`server/src/engine/host/auxiliary.ts` 1 个、`server/src/engine/host/oneshotRunner.ts` 1 个。

## 变异自证记录

初始与每次恢复后 `server/src/browser/facade.ts` 的 SHA-256 均为：
`2C4082632AC50630BDC5B9AF471DCC8AF980261CFCF143F384517F2157601918`（备份位于临时目录，恢复后逐次比对一致）。

| # | 改坏方式 | 结果（失败用例） | 恢复后 |
| --- | --- | --- | --- |
| 1 | `open` 的 VM catch 改为返回本机会话（回退） | 2 failed：`出口阻断时报 EGRESS_BLOCKED，不调用本机也不 stop 本机`、`VM 启动错误原样传播，不吞掉也不回退本机` | SHA-256 一致，测试恢复通过 |
| 2 | `list()` 开头直接 `return this.vm.list()`（丢掉本机身份） | 2 failed：`list 合并不重复，按归属取本机或 VM 的标签与页签数`、`可直接作为 BrowserProfileLookup 注入 TopologyService 并出现在视图中` | SHA-256 一致，测试恢复通过 |
| 3 | `beginTransition` 开头直接 `return`（改绑不关闭旧会话） | 3 failed：`本机身份改绑 Namespace 后先停本机再走 VM，不静默串后端`、`改绑时旧后端关闭失败会拒绝打开，修复后重试才切到 VM`、`VM 改回未绑定：同步关闭观察者，等待旧 VM 停止后打开本机，不回退旧 VM` | SHA-256 一致，测试恢复通过 |
| 4 | `mapBrowserError` 使用 `error.message`（透传内部文本） | 17 failed：16 个参数化错误码不泄露用例 + `保留安全 retryable/retryAt 元数据`（断言文案/不泄露） | SHA-256 一致，测试恢复通过 |

## 切换调用点改法清单（只列，不在本包修改）

以下行号为当前工作树核对结果：

1. **`server/src/server.ts:1737-1755`（BrowserManager 创建、releaser）**
   - 保留 `new BrowserManager(...)` 作为本机后端与 1755 的 `setBrowserCallerReleaser(caller => browser.releaseCaller(caller))`。
   - 在旁创建 `VmBrowserManager`（注入 profiles/vm/network/sandbox/egress/authorize/scheduleIdle/onFailure）与 `BrowserFacade({ local: browser, vm: vmManager, egress: lazyTopologyEgress })`。
   - `1738` 的 `onLoginTabs` 仅本机；`1749-1751` 的 `onProfileDeleted` 需同时删除 VM/拓扑身份并调用 `facade.notifyChanged()`。
   - `1753-1754` 的 proxy monitor 不能对绑定 VM 身份调本机 `browser.session(p.id).chrome.processPid()`：按 `facade.backendOf(p.id) === 'local'` 过滤，VM 身份 pid 需另走 VM 查询或跳过。
   - `1755` 现有 releaser 只处理本机 caller；VM actor 的释放必须在可信调用方/连接结束时调 `facade.release(actor)`，不要把一个 VM caller 塞进本机 `manager.session(profile)`。
2. **`server/src/server.ts:1756-1765`（session lookup、loginStates）**
   - `setBrowserSessionLookup` 标题/归属查询保持本机；对 VM 身份需改为 VM 会话/无数据兜底。
   - `1763` 的 `session: id => browser.session(id)` 被 loginStates 使用；VM 身份不应创建本机登录状态会话，按 backend/capabilities 隐藏或拒绝。
3. **`server/src/server.ts:1767-1773`（KeepLoginService）**
   - `listProfiles: () => browser.status().profiles.map(p => p.id)` 应过滤掉 VM 绑定身份（VM 无 `keep-login` 能力），`1773 getSession: profile => browser.session(profile)` 同理只服务本机；或后续实现 VM keep-login 适配。
4. **`server/src/server.ts:1858`（openUrl）**
   - 本机 `browser.session().newTab(url)` 仅用于本机身份；VM 身份需改走 `facade.open(profile, actor)` + VM 会话能力（当前 VM 无 activate/新窗口完整语义，先按能力禁用/返回 `UNSUPPORTED`）。
5. **`server/src/server.ts:1943-1953`（VideoService 注入）**
   - 这里直接取本机 `browser.session(p)` 的 `status/isUserControl/cdpUrl/cookies/userAgent`；VM 身份没有这些旧 CDP/本机会话接口，必须按 `facade.backendOf(p)` / `capabilities` 禁用视频抓取或后续 CDP 桥接入，不能回退本机。
6. **`server/src/server.ts:2131`（`/api/browser` relay upgrade）**
   - `browser.handleRelayUpgrade` 仍是本机 agent-browser CDP relay；绑定 VM 身份暂不支持 `agent-cdp`，应识别 profile 后拒绝或走后续 VM CDP relay，不可回退本机。
7. **`server/src/server.ts:2170-2177`（`/api/browser/stream` WebSocket）**
   - 按 `facade.backendOf(profile)` 分流：本机保持 `browser.attach(ws, profile, view, sessionId)`；VM 使用 `facade.watch(profile, trustedActor, targetId, send, window?)`（需从鉴权/会话解析受信 `BrowserTabOwner`，不能信任查询参数；`view` 的 `full/state` 映射到 VM page/window 观察及消息字段，完整窗口仅 user）。
   - `ws` close/error 时调用 `facade.release(actor)`；注意 `release(actor)` 当前按 actor 清全部 VM 身份，接线若一个 actor 多连接需改为引用计数或扩展释放粒度。
   - 旧前端消息缺省字段（`title/url/ai/active` 等）需由适配层按 VM 当前能力补齐/降级。
8. **`server/src/server.ts:2296-2298`（启动 keepLogin / allTabs）**
   - `keepLogin.start()` 与 `browser.allTabs()` 观察仅本机；VM 身份无 `keep-login`，过滤或禁用，避免对 VM 身份调本机会话。
9. **`server/src/server.ts:2372-2374`（关闭清理）**
   - 在 `browser.close()/dispose()` 前后增加 `facade.dispose()` 与 `await vmManager.dispose()`（门面自身不 dispose 外部后端）；`keepLogin.stop()` 保持本机路径。
10. **`server/src/http.ts:1552-1921`（`browserRoutes` 全部路由）及 `3768` 分派**
    - `GET /api/browser`（1559）返回本机 status 时应补充/改用门面信息（backend/capabilities 或合并列表），否则前端无法按能力隐藏。
    - profile CRUD（1569 起）与 `/api/browser/open`/`display`/`takeover`/`handoff`/`control`/`pick-mode`/`file`/`tab`/`targets`/`marks`/`bookmarks`/`pins`/`keep-login`/`nav`/`hover`/`pick`/`agent/cdp`/`agent/tabs`/`profiles/resolve`/`login-rules`/`sites`：按 `facade.backendOf` 与 `capabilitiesOf` 路由；VM 不支持项返回 422/`UNSUPPORTED`（`mapBrowserError`）或前端隐藏，不能用本机 `browser.session(profile)` 兜底。
    - `/api/browser/stop` 等停止动作改走 `facade.stop(profileId)`；本机 `HttpError` 原分支保留，VM `EngineFault` 用 `mapBrowserError` 输出固定文案。
    - 错误 JSON 注意只输出 `{ code, message, retryable, retryAt? }` 的安全字段。
11. **`server/src/browser/caller.ts:262-289`（caller releaser）与注册处**
    - 本机 caller 登记/注销/释放完全不变（`setBrowserCallerReleaser` 仍接 `browser.releaseCaller`）。
    - 宿主侧收到 VM 连接关闭或调用方结束时，在独立分支保存受信 actor 并调用 `facade.release(actor)`；不要把 VM 身份混入本机 `BrowserManager.session(profile)` 或本机 caller 表。
12. **`server/src/browser/keepLogin.ts:114-120`、`793`**
    - `KeepLoginSessionLike` 依赖 `isUserControl/displayState/cdpUrl/loadedLoginPage`；VM 当前无 `keep-login`/CDP 能力，应仅对本机身份启用或直接拒绝 VM 身份，后续适配 VM session/ CDP 桥再开放。
13. **`server/src/video/service.ts:41-47, 447, 487-489` 与 `server.ts:1947-1953`**
    - VM 身份没有 `cdpUrl/cookies/userAgent/isUserControl` 旧接口：视频模块按 backend/capabilities 禁用 VM 身份抓取，或后续 CDP 桥补齐；本机不变。
14. **可选前端 `web/src/core/api.ts:881-949`**
    - 等 `/api/browser` 返回 capabilities/backend 后，前端按能力隐藏 `pick/file/marks/history/keep-login/agent-cdp` 等控件；本包不改 web。

## 未测项与风险

- 未接生产 `server.ts` / `http.ts` / WebSocket / Video / KeepLogin / 本机 manager 调用点；切换清单中的行号仅作接线指引，实际改造需另包测试。
- 未启动真实 WSL/Chrome/VM、未跑真实网络与浏览器；所有 VM 行为基于 fake guest/VmHost/Network。
- 未测试并发绑定变化与 `vm.open` await 交错、多次改绑链、清理链并发重试的极端时序（代码已做重查与串行链，但无专项用例）。
- 未测试多 actor 同时操作同一 VM 身份的隔离/释放（当前 `release(actor)` 粒度是整个 actor 的所有 profile；单连接场景已测）。
- 绑定关闭失败后不会后台自动重试，只在后续 `open/stop` 时重试并拒绝静默切换；若需要自动恢复需接线方加调度器。
- `TopologyService` 与 `browserEgress` 存在构造期循环依赖，生产必须使用 lazy 代理解法；测试里注入的是现有 Topology 配置视图，不等同于生产循环接线验证。
- 本机 `view.window` 标 `false` 是保守描述（旧推流为视口）；若产品把旧页面推流也算作 window，需要按产品口径调整能力常量与文档。
- 本机旧 `HttpError` 与 VM `EngineFault` 的响应格式尚未在 HTTP 层统一，`mapBrowserError` 只提供安全映射，接线时需保留两套错误分支并确保不泄露内部文本。
- 本包未实现 CDP 桥；`agent-cdp`/`agent-tabs` 及旧面板能力在 VM 上保持不可用。
