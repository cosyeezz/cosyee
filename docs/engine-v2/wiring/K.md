# K 组 · 虚拟机隔离浏览器接线说明

## 当前进度 / 剩余事项

- 2026-12-17 第五轮复验整改完成，基线 `fc373322`（未提交）；只改 `server/src/browser/vm/` 与本文件。
- 本组文件：`network.ts`（身份专属 netns、严格准备/核验/回收、局部 `BrowserNetwork`/`BrowserSandboxHost` 接口）、`guest.ts`（虚拟机沙箱内 Xvfb + 有界面 Chrome、CDP 命名管道、页签/视口与完整窗口画面、输入语义翻译与故障清理）、`window.ts`（可单测的完整窗口输入翻译 + 只执行低层动作的 X11/XTEST Python 助手）、`pipe.ts`（NUL 分隔 JSON 通道，受控拒绝原因透传、超时专用错误）、`protocol.ts`（输入字段白名单校验）、`session.ts`（页签归属、逐次授权、暂停/接管、完整窗口恢复、按需推帧、输入异常映射与页签冲突）、`manager.ts`（身份复用、启动取消与 stop 独立完成、晚到资源回收与重开屏障、故障上报去重、空闲回收）、`browser.wsl.test.ts`（手动启用的真实 WSL2 集成测试，复用/创建测试发行版）。
- 本轮修正与加固：完整窗口输入在 `WindowInputTranslator` 翻译阶段校验 keysym 可映射性（仅可打印 ASCII 单字符或命名表内 keysym），不可映射键在生成任何临时修饰键动作前即报 `WindowInputError`，`protocol.ts` 同时拒绝 `key` 中的 C0 控制字符与 DEL；Python 助手 `execute` 批次任一步失败时逆序释放本批已按下的键再重新抛出；新增 `{type:'release'}` 动作，`releaseExplicit()` 逆序释放只发过 keyDown 的显式修饰键并清空状态，完整窗口进入（`activate` 前）与关闭/重建时由 `BrowserSession` 主动发送该动作。`pipe.ts` 8 秒超时改为 `PipeTimeoutError`；`guest.ts` 导航 `Page.navigate` 超时映射为带 `detail.navigation:true` 的可重试 `EGRESS_BLOCKED`。`session.ts` 的 `checkLink()` 将 `check` 抛出的任意异常统一包装为可重试 `EGRESS_BLOCKED`（`allow` 与导航错误核对共用），`manager.ts` 的链路检查回调也统一抛可重试 `EGRESS_BLOCKED`。`session.ts` 增加 `sanitizeInput()`：`operate()` 与完整窗口 `watch().receive()` 的非法输入统一转为不可重试 `INVALID_ARGUMENT` `EngineFault`；同页签在途操作冲突由普通 `Error` 改为可重试 `CONFLICT` `EngineFault`。`manager.ts` 以实例级 `failureReported` 统一 `fail()` 与 `failLateCleanup()` 的上报去重，保证同一实例被动故障后晚到清理失败等所有路径中 `onFailure` 至多调用一次（不同实例各自独立）。`manager.ts` 增加 retiring 账目：stop 后尚未 settle 的实例保留到流程结束；同身份重开先等待旧实例晚到清理完成再 `vm.ensure`/建网/取租约，等待可被 stop/abort 打断，超过 10 秒按可重试 `EGRESS_BLOCKED` 拒绝；晚到清理失败时拒绝旧 `done`、保留实例供再次 `stop` 重试；启动取消信号贯穿 `vm.ensure`/`prepareNetwork`/`verifyNetwork`/`session.start`。`network.ts` 核验仍要求 lo 与 tun 都带 `UP`、恰一个 tun、恰一条默认 IPv4 路由走该 tun、IPv6 关闭并返回 `net:[inode]`；`prepareNetwork`/`verifyNetwork`/`removeNetwork` 支持 `AbortSignal`。完整窗口关闭时恢复仅因进入窗口而暂停的页签；进入前已暂停、显式用户暂停和窗口期间新弹窗保持暂停。`guest.ts` 截图三次重试且拒绝空画面/非法尺寸。
- 7 个单测文件共 120 例通过，真实 WSL2 集成测试 1 例通过（均见「验证与未测项」）；本组类型检查 0 条诊断，当前 server 全量 `tsc --noEmit` 也是 0 条输出。
- 剩余：第 2 步宿主接线（本组不接生产入口），包括按受信身份注入 `Authorize`/`scheduleIdle`/`onFailure`/`profiles`，把现有 `/api/browser/stream`、`/api/browser/*`、拓扑 `BrowserProfileLookup` 接到 `VmBrowserManager`/`BrowserSession`，以及 H/I 组实现下文列出的 `openBrowser`/`attachBrowser`、VM 镜像预装项。旧本机 `BrowserManager` 保留到整条链路替换完成；**已绑定虚拟机出口的身份不得回退到本机 `BrowserManager`**。本组目录内无未完成代码项。
- 本组测试发行版（均已停止，未注销，是否注销由主代理决定）：测试只探测/复用前缀为 `cosyee-engine-test-browser-` 且环境完整的已有发行版，探测每个候选时执行完整环境校验；候选校验失败（包括已有 `browser-*` 但环境不完整）会立即对该候选执行 `wsl --terminate`，然后才尝试下一个候选或按 Ubuntu/Node/Chrome 资产哈希创建固定名 `cosyee-engine-test-browser-k-05ffe72d1322`。本轮实跑复用 `cosyee-engine-test-browser-98827d01-89e6-4ae5-8d90-188478152026`，日志打印 `browser.wsl reused ...`；每次测试 `finally` 对本次使用/创建的发行版执行 `wsl --terminate`，不注销、不删除任何发行版，也不碰其他前缀和 `Ubuntu-22.04`。

## 文件与入口一览

| 文件 | 导出 / 位置 | 职责 |
| --- | --- | --- |
| `server/src/browser/vm/network.ts` | `BrowserNetwork`（7-12）、`BrowserSandboxHost`（14-17）、`BrowserSite`（19-23）、`browserSite`（25-28）、`blocked`（30-32）、`prepareNetwork`/`verifyNetwork`/`removeNetwork`（83-100） | 身份 key = SHA-256(profileId)，netns = `/run/netns/browser-<key>`；准备只建 lo、禁 IPv6；核验要求总 link 恰 2 条（恰一个 `lo` 且 flags 含 `UP`，恰一个非 lo 接口且 flags 含 `UP`、`ip -d link` 含 `tun type tun`）、`ip -o -4 route show default` 恰一条且 `dev` 为该 tun、IPv6 `disable_ipv6=1`，返回 `net:[inode]`；三个函数接受可选 `AbortSignal` 传给 `vm.exec`；只删除身份 netns。 |
| `server/src/browser/vm/pipe.ts` | `PipeTimeoutError`、`JsonPipe`（约 4-84） | Chrome `--remote-debugging-pipe` 与窗口助手共用的 NUL 分隔 JSON 通道；按 id 匹配、跨 chunk 拼帧（含多字节 UTF-8）、事件分发、8 秒超时（拒绝为 `PipeTimeoutError`）、64 并发上限、16 MiB 缓冲上限；输出 `end/close/error` 或输入错误关闭并只回调一次 lost，拒绝在途调用；仅透传窗口助手 `INVALID_ARGUMENT` 的受控 `reason`/`code`，其他对端错误保持通用文案。 |
| `server/src/browser/vm/protocol.ts` | `sanitize`（约 32-60）、`Input`/`Action`/`Page`/`Picture` | 只允许 `input_text`（≤32000 字符且 ≤16000 码点）、键盘/鼠标事件白名单字段，剥离任意 CDP/多余字段；`Action` 含 `{type:'release'}`；`input_keyboard` 拒绝 `key` 中 C0 控制字符和 DEL。 |
| `server/src/browser/vm/guest.ts` | `GuestDeps`、`BrowserGuest`（约 26-331） | 虚拟机沙箱内单例：校验 key 与 `/proc/self/ns/net`，校验 `/home/browser/profile` 属当前非 root uid 且无组/其他权限；启动 Xvfb 与 `/opt/google/chrome/chrome`；处理 `browser.start`/`browser.action`/`browser.stop`，页签事件 `browser.page`/`browser.gone`，显示故障 `browser.failed`；`GuestDeps` 仅用于单测注入 uid/fs/readlink/休眠/页签超时；完整窗口帧抓 Xvfb 根窗口，页面帧取视口截图（三次重试，拒绝空 `data` 及非有限/非正尺寸）；`browser.action` 的 `{type:'release'}` 取 `windowInput.releaseExplicit()`，非空且已有窗口助手时下发 `input`；导航 `Page.navigate` 超时（`PipeTimeoutError`）或 `net::ERR_*` 统一标记可重试 `EGRESS_BLOCKED`（`detail.navigation`），非网络 `errorText` 报 `ENGINE_UNAVAILABLE`，非法网址/按钮 `none` 的按下松开/受控助手拒绝报 `INVALID_ARGUMENT`。 |
| `server/src/browser/vm/window.ts` | `WindowOp`、`WindowInputError`、`WindowInputTranslator`（含 `releaseExplicit` 约 213-222）、`windowHelper` | `translate` 把输入翻译成可单测的低层动作：显式修饰键保持、`modifiers` 位（Alt1/Ctrl2/Meta4/Shift8）临时按下松开、大小写/符号 Shift、命名键与 code 回退、文本回退、文本输入、`clickCount` 合成缺失点击并避免重复移动、滚轮方向、非法组合带原因拒绝；翻译阶段校验 keysym 可映射性（仅可打印 ASCII 0x20–0x7e 单字符或 `NAMED_KEYS`/`CODE_KEYS`/`MOD_SYMS` 表内 keysym），不可映射键在生成任何临时修饰键动作前拒绝；`releaseExplicit()` 按 `MOD_ORDER` 逆序释放只发过 keyDown 的显式修饰键并清空 `explicit`/`typedKeys`；`windowHelper` 只执行 `key/move/button/type/pause` 并抓 X11 根窗口 JPEG，`execute` 任一步异常时逆序释放本批已按下键再抛出，Xlib/PIL/xdotool 依赖不变。 |
| `server/src/browser/vm/session.ts` | `BrowserSession`、`Access`/`Authorize`（5-6） | 页签表、归属/暂停、逐次 `authorize` 与宿主 `check`；`checkLink()` 把宿主 `check` 抛出的任意异常统一包装为可重试 `EGRESS_BLOCKED`，`allow` 与导航错误核对都走它；`sanitizeInput()` 把 `operate()` 与完整窗口 `watch().receive()` 的 `sanitize` 异常统一转为不可重试 `INVALID_ARGUMENT` `EngineFault`；同页签在途操作冲突抛可重试 `CONFLICT` `EngineFault`；`start(key, netns, signal?)` 后旧页签默认暂停；`create`/`control`/`give`/`release`/`operate`/`watch`/`dispose`；完整窗口进入时暂停全部页签、等在途、先发 `{type:'release'}` 再 `activate`，关闭时恢复仅因进入窗口暂停的页签并向 guest 异步发 `release`；导航网络错误标记先 `checkLink()`：出口异常抛 `EGRESS_BLOCKED`，出口正常抛 `ENGINE_UNAVAILABLE`（均可重试）；完整窗口规则见补充行为约定；推流只在可见时取帧，单页签同时至多一帧在途，`ack` 后 100 ms 取下一帧，`gen` 作废隐藏前的在途帧。 |
| `server/src/browser/vm/manager.ts` | `VmBrowserOptions`（14-24）、`VmBrowserManager` | 实现 `BrowserProfileLookup`；维护 `running` 与 `retiring` 账目；启动顺序 vm.ensure（带 signal）→ network.ensure → prepareNetwork（带 signal）→ openBrowser → attachBrowser → verifyNetwork（带 signal）→ session.start（带 signal）；启动前等待同身份所有 retiring 实例的 `done`（响应 abort，10 秒超时可重试 `EGRESS_BLOCKED`）再 `vm.ensure`，避免旧 netns/租约/沙箱未清理完就建新资源；启动中/运行中出口改绑、受阻、网络非 ok、虚拟机故障、链路关闭均停止并清理；身份复用并发 open 只启动一次；`stop()` 立即置 stopped、取消空闲并 abort，不等待挂起启动，按 session → browser.stop → sandbox.close → lease.close → removeNetwork 清理已有资源，清理任务去重且最多 8 轮处理晚到新增资源；**启动中停止后实例先留在 `running` 且 `stopped=true`（不会立即移入 retiring）**，晚到资源由启动流程的 `finally`/`settleStopped` 继续回收；下次同身份 `open()` 命中 `existing.stopped && !existing.doneSettled` 时才 `retire()` 移入 `retiring`，再创建新实例并等待旧 `done`；晚到清理失败时拒绝 `done`、共用 `failureReported` 保证每实例 `onFailure` 至多一次，并保留实例供再次 `stop` 重试；`byProfiles`/`dispose` 包含 retiring，`dispose()` 停止所有 running 与 retiring 实例；空闲回收取消/调度。 |
| `server/src/browser/vm/fakes.ts` | 测试替身（不进入生产打包） | `FakeLink`（支持 `signal`/`timeoutMs` 取消）、`createGuestLink`、`FakeVmHost`（记录 ensure/exec 选项）、`FakeEgress`、`FakeNetwork`、`FakeSandboxHost` 等；`SimGuest` 记录传给 `browser.start` 的 `AbortSignal`。 |

## 接线入口（第 2 步）

### 1. 组装 `VmBrowserManager`

宿主构造一次 `new VmBrowserManager(options)`，至少注入：

| 选项 | 来源与要求 |
| --- | --- |
| `profiles()` | 返回所有 Browser 身份 `{ profileId, label }`；只应把绑定到 Namespace 的身份交给本管理器。`open` 会校验身份存在，`list`/`byProfiles` 供拓扑预览使用。 |
| `vm` | H 组 `VmHost`。启动前必须可用；`state` 变为 `fault`/`stopped`/`unsupported`/`missing` 时停掉全部身份。 |
| `network` | I 组 `NamespaceNetwork` 加下文局部 `BrowserNetwork.attachBrowser`；`ensure(namespaceId)` 返回 Namespace 父 netns；`state(namespaceId)` 在网关核验完成后为 `ok`；身份 netns 与网关核验由 `attachBrowser` 完成。 |
| `sandbox` | H 组 `SandboxHost` 加下文局部 `BrowserSandboxHost.openBrowser`；返回的 `SandboxHandle.link` 连接沙箱内 `BrowserGuest`，`close()` 必须清掉整个沙箱进程树。 |
| `egress` | I 组 `BrowserEgress`；只读。`namespaceOf(profileId)`、`info(profileId)` 必须与绑定变更同步，状态 `idle/ok` 才允许启动，运行中变 `blocked/fault`、改绑或改直连立即停止并阻断。 |
| `authorize` | 宿主可信鉴权：`(actor, profileId, op, targetId?) => boolean`，`actor` 来自服务端会话/连接鉴权，不能由客户端自报。`op` 为 `start/new/view/input/navigate/close/give/control/window`。每次操作（含 `list` 逐页签）都会调用；`open` 先校验 `start`；拒绝一律 `AUTH_REQUIRED`。 |
| `scheduleIdle` | 宿主调度器执行一次回收，返回注销函数。管理器在 session 空闲（无观察者、无待建页签、无代理归属页签、无在途页签操作）时调度；变忙、重排或停止时调用注销；回调执行时再次检查同一实例且 `!session.busy` 才停止。 |
| `onFailure` | 只在运行中/启动中被动故障路径回调一次（出口/网络/虚拟机/链路/显示故障），不替代正常 `stop`，不自动重启或回退直连；调用方负责通知界面/拓扑。 |

- 拓扑集成：把 `VmBrowserManager` 作为 `BrowserProfileLookup` 交给拓扑/运行时。`list()` 返回全部身份及运行中页签数，`byProfiles()` 对运行中或仍有 retiring 实例（含晚到清理失败待重试）且命中的身份返回 `effect: 'stop'`；`stop()` 立即取消启动/空闲调度、abort 并清理已有资源，不等待挂起启动准备完成；已有清理失败时抛「隔离浏览器尚未彻底停止」并保留实例待重试，启动流程晚到清理失败则拒绝旧屏障并保留实例供再次 `stop` 重试。同一实例的被动故障与晚到清理失败共用 `failureReported` 标记，`onFailure` 每实例最多调用一次；不同实例（如重开后的新实例）分别计数。启动中停止后实例先留在 `running` 且 `stopped=true`；下次同身份 `open()` 命中 `existing.stopped && !existing.doneSettled` 时才移入 `retiring` 并等待旧实例清理完成。stop 后立即重开同身份会等待旧 retiring 实例清理完成；等待可被 stop/abort 打断，超过 10 秒按可重试 `EGRESS_BLOCKED` 拒绝。`onChange` 在运行集合或页签变化时通知（不在 setup/清理阶段调用）。
- 宿主还要在调用方会话/连接结束时，对持有的 `BrowserSession` 调用 `release(actor)`，归还该 actor 经 `give` 委派的页签；会话观察者由 WebSocket 关闭时 `watcher.close()`。`VmBrowserManager` 本身不保存按会话索引的 session，宿主需自建会话表（见契约问题 4）。
- 故障与阻断：`open` 前未绑定/直连/`blocked`/`fault`/`applying`/身份不存在/未授权均拒绝且不调用 `vm.ensure`；启动中改绑、受阻、父网络无效、租约未核验、准备/核验/沙箱/guest 失败都会回收已创建资源并清空运行表；启动中 `stop()` 后 `open` 拒绝为可重试 `EGRESS_BLOCKED`，stop 后晚到的租约/沙箱/网络仍会在发起流程内回收；同身份旧实例 `doneSettled`（清理已完成或已失败上报）后再次 `open` 也拒绝为 `EGRESS_BLOCKED`。导航 `Page.navigate` 超时（`PipeTimeoutError`）与 `net::ERR_*` 均不会以 `INTERNAL` 返回：出口异常为可重试 `EGRESS_BLOCKED`（`detail.navigation:true`），出口正常为可重试 `ENGINE_UNAVAILABLE`；宿主 `check` 抛任意异常都统一包装为可重试 `EGRESS_BLOCKED`；`BrowserSession.operate()` 与完整窗口 `watch().receive()` 的非法输入统一为不可重试 `INVALID_ARGUMENT` `EngineFault`，同页签前一个操作未完成时再次操作抛可重试 `CONFLICT` `EngineFault`；完整窗口非法键鼠/按钮组合/控制字符或非法 keysym 为 `INVALID_ARGUMENT`，且翻译阶段不产生临时修饰键动作。`EngineFault` 的 `EGRESS_BLOCKED`/`AUTH_REQUIRED`/`ENGINE_UNAVAILABLE`/`INVALID_ARGUMENT`/`CONFLICT` 等由宿主映射到 HTTP/WS 错误响应，不暴露内部细节与对端错误文本。

### 2. H 组 `openBrowser` 要求

局部接口：`openBrowser({ key, namespaceId, netns, dataDir })`，返回带 `Link` 的 `SandboxHandle`。要求：

- **网络身份**：进程在 `netns`（`/run/netns/browser-<key>`）内启动（`nsenter --net` 或等价 setns），不是父 Namespace，也不能回退宿主直连；`namespaceId` 只作身份关联，不要在父网络建网卡。
- **最小权限**：普通用户（uid ≠ 0，且不是引擎账号沙箱）；`dataDir` 为 `/var/lib/cosyee/browser/<key>`，由 H 创建/归属该用户（0700），仅把该目录挂到 `/home/browser`，让 guest 在 `/home/browser/profile` 持久化登录态；不挂项目目录、宿主套接字、`/mnt`、其他身份目录。私有 `/tmp`、IPC、PID、UTS；只读挂系统目录（含 `/usr`、`/etc`、`/opt`、`/proc`、`/dev` 等，按沙箱实现）；不启动任何宿主可见窗口。
- **VM 镜像预装**：`/usr/bin/Xvfb`、`/opt/google/chrome/chrome` 及 Chrome 运行库、`/usr/bin/python3` + `python3-xlib` + `python3-pil`、`/usr/bin/xdotool`、`iproute2`、`bubblewrap`（若 H 用 bwrap）、guest 所需的 Node 运行时（当前 WSL 测试用 Node 24，位于 `/opt/runtime/bin/node`，按 H 的打包路径调整）与 `guest.ts` 的 esbuild 产物；Chrome deb 根目录权限为 0750，测试用 `dpkg-deb -x` 后把 `/opt/package/opt/google` 移到 `/opt/google`，生产安装须保证普通用户可执行 `/opt/google/chrome/chrome` 且 Chrome 沙箱可用（保留 `chrome-sandbox` 权限或使用等效隔离参数，不得因此放开到宿主）。
- **guest 进程与链路**：沙箱内运行打包后的 guest 入口，调用 `new BrowserGuest(key, spawn)` 并用 A2 `Link` 注册 `browser.start`/`browser.action`/`browser.stop`（返回的注销函数在进程退出时调用）。`browser.start` 参数带 `{ key, netns }`（`netns` 为 `/proc/self/ns/net` 的 `net:[inode]`）；宿主侧只通过 `SandboxHandle.link` 发这三个方法并收 `browser.page`/`browser.gone`/`browser.failed` 事件。`SandboxHandle.close()` 必须终止整个进程树（Chrome、Xvfb、窗口助手）并在退出后关闭链路；链路关闭或 `browser.failed` 由管理器触发清理。
- **状态顺序**：`openBrowser` 返回时 `link.state` 必须是 `open`；`browser.start` 在 20 秒内完成，最多等 2 秒的新页签 targetCreated（guest 已内置，单测可注入更短超时）；启动失败时 guest 关闭 Xvfb/Chrome/窗口助手并拒绝等待中的页签/在途调用，宿主 `close` 兜底。页面帧是视口 JPEG（三次重试，空画面/非正尺寸拒绝），完整窗口帧是 Xvfb 根窗口 JPEG。

### 3. I 组 `attachBrowser` 与网络状态要求

局部接口：`attachBrowser({ key, namespaceId, netns, parentNetns, allowDirect: false }) => { verified: boolean; close(): Promise<void> }`。要求：

- 父网络由 `ensure(namespaceId)` 建好并返回 `/run/netns/ns-...`；`parentNetns` 必须不同于身份 `netns`，否则管理器拒绝启动。
- `prepareNetwork` 已在身份 netns 建 lo、禁用 IPv6；`attachBrowser` 在身份 netns 内创建非持久 TUN 并把它接入所属 Namespace 网关，不得在根网络/父 netns 建网卡或路由，不得放行直连。网关应只转发该 Namespace 配置的节点；验证失败/无节点返回 `verified: false` 或抛 `EGRESS_BLOCKED`，不能假成功。
- 核验标准与 `verifyNetwork` 一致：netns 内 `ip -o link show` 恰为 2 行；恰好一个 `lo` 且 flags 含 `UP`；恰好一个非 lo 接口且 flags 含 `UP`，且 `ip -d link show dev <tun>` 含 `tun type tun`；`ip -o -4 route show default` 恰一条且其 `dev` 等于该 tun；IPv6 `disable_ipv6=1`；最后 `/proc/self/ns/net` 返回 `net:[inode]`。缺少 UP、TUN down、多/缺默认路由都拒绝为可重试 `EGRESS_BLOCKED`；通过后才返回 `verified: true`。`close()` 释放租约/TUN，不删除 netns；管理器随后调用 `removeNetwork` 删除身份 netns。重复 `removeNetwork` 或 netns 已不存在应按成功处理。
- `NamespaceNetwork.state(namespaceId)` 与 `BrowserEgress.info(profileId)` 必须反映网关状态：启动时 I 组把 egress 从 `idle` 推进到 `ok`（允许 `ensure` 过程中短暂 `applying`），运行中任何 `fault`/`blocked`/改绑/直连都会使管理器停止浏览器并调用 `onFailure`；`onState`/`onChange` 回调是管理器感知变化的唯一途径，不能静默改状态。
- 身份 netns 路径当前硬编码为 `/run/netns/browser-<sha256(profileId)>`（`network.ts` 的 `browserSite`）；I 组需按此约定协作，或后续把路径纳入契约（见契约问题 1）。

### 4. 现有 WebSocket / HTTP 入口对接

现有入口保留到第 2 步统一替换，接线映射：

| 现有入口 | 新实现接法 |
| --- | --- |
| `server/src/server.ts:2168` `/api/browser/stream?profile=&view=state|full&session=` | Upgrade 按现有服务端来源/令牌鉴权（`server.ts:2130-2174`）。从鉴权结果解析受信 `actor`，选身份与页签后 `manager.open(profileId, actor)`，再 `session.watch(actor, targetId, send, window)`；`watcher.receive` 接客户端消息，`close()` 在 WebSocket 关闭时调用。`view=state` 可复用同一 watcher 但过滤掉 `frame`（或不发 `cast_visible`）；`view=full` 需要确认默认是页面画面还是完整窗口。 |
| 旧 `BrowserManager.attach`（`server/src/browser/manager.ts:1669,2696`） | 不再直接对新身份调用旧 `attach`。新 `watch` 初始即发一份 `cosyee_tabs` 和 `cosyee_state`（`display: 'hidden'`、`viewing`、`paused`、`tabOwner`、`ai: { active: false }`），之后状态变化重发；`frame` 仍为 `{ type: 'frame', seq, gen, data, metadata }`，`ack` 回传 `seq`。宿主适配层需保留旧前端认识的字段（缺省 `title/url/favicon/loading/pinned` 等可给默认值）。 |
| 旧 `BrowserClientMsg`/旧 agent-browser 消息 | 浏览器输入仅转发 `input_text` / `input_keyboard` / `input_mouse`（由 `sanitize` 再裁剪）、`ack`、`cast_visible`；`panel_size`、`session_context`、`answer_dialog/select/auth/file`、`cosyee_picked` 等尚未实现，接线时需先接口请求拒绝/保持旧路径，不能静默伪造成功。 |
| 旧 HTTP `/api/browser/*`（`server/src/http.ts:1550-1905`）与 CLI/agent 路由 | 新管理器目前只实现 `BrowserProfileLookup`（`list/byProfiles/stop/onChange`）和 `open/stop`；`POST /api/browser/open`、`/api/browser/tab`、`/api/browser/control`、`/api/browser/handoff`、`/api/browser/nav`、`/api/browser/hover`、`/api/browser/pick`、marks/pins/history、上传、keep-login、`/api/browser/agent/*`（含 CDP 中转）仍需 host 适配或用 session 的新能力实现。已绑定 VM 出口的身份不得落到旧本机 `BrowserManager`。 |
| `BrowserProfileLookup` 消费者（拓扑预览/应用、运行时） | 注入 `VmBrowserManager`。停止后失败保留实例供拓扑重试；`dispose()` 会注销所有订阅并停止全部身份。 |
| 旧 `BrowserSession`（`server/src/browser/manager.ts` 内） | 新 `BrowserSession` 是独立实现，不复用旧 CDP/推流/dialog/auth/file/pick/卡片/3 秒 AI 活跃态等能力；这些差异需产品/接线确认后再迁移，旧本机入口在替换完成后连同旧文件一起删除。 |

补充行为约定：

- **页签归属/切换**：`Session.watch` 绑定一个固定 `targetId`，没有 `session_context` 切换；宿主收到切换请求应 `watcher.close()` 后对新页签 `session.watch`。非 user 的 actor 只能看到/操作自己的页签；user 可看全部；`list`/`watch` 的 `viewing` 仅在页签仍存在时为该 id。
- **完整窗口**：`watch(..., window: true)` 仅 `actor.kind === 'user'` 可开，同一 session 同时只能一个；打开时暂停全部页签、等待在途页签操作完成、先向 guest 发 `{type:'release'}` 释放此前遗留的显式修饰键、再调用 `activate`，画面是 Xvfb 完整根窗口（含浏览器框架）；关闭时同步恢复 **只恢复因进入窗口而被暂停的页签**（进入前 `paused === false` 的）并异步发送 `{type:'release'}`，再次进入同样先释放，避免旧显式修饰键卡住新窗口输入；进入失败时 `windows` 归零并恢复上述页签暂停状态。进入前已暂停、进入窗口期间经 `control(user, id, 'user')` 或 `release` 转为用户暂停、以及窗口期间新建弹窗都保持暂停。完整窗口输入支持按钮非 `none` 的按下/松开、显式修饰键与 `modifiers` 位、Shift 大小写/符号、文本输入、`clickCount` 双击选词和滚轮；未知键/不可映射 keysym/控制字符/非法位/非法连击次数/按钮 `none` 按下松开会报 `INVALID_ARGUMENT`，不得抛未处理异常；Python 批次失败会释放本批已按键。只有身份级用户可看完整窗口，非 user 用户必须被拒绝。
- **推流控制**：客户端必须对每帧回 `ack`（带 `seq`）才会在 100 ms 后取下一帧；`cast_visible` 为 false 时隐藏、清待取帧并作废在途帧，隐藏期间输入被拒；同一页签并发 `frame` 共用请求去重；权限撤销或链路 `check` 失败时观察者自动关闭，宿主应结束/清理连接。每帧与每次输入都会重新经过 `authorize`/`check`。
- **错误映射**：新实现抛 `EngineFault`（`AUTH_REQUIRED`/`EGRESS_BLOCKED`/`ENGINE_UNAVAILABLE`/`INVALID_ARGUMENT`/`CONFLICT`/`INTERNAL` 等），宿主需统一转成现有 WebSocket `cosyee_error` 或 HTTP 结构化错误；`operate()` 与完整窗口 `watch().receive()` 的非法输入为不可重试 `INVALID_ARGUMENT`，同一页签上一个操作未完成时再次操作报可重试 `CONFLICT`；导航超时/`net::ERR_*` 按出口状态分为可重试 `EGRESS_BLOCKED`（`detail.navigation:true`）或可重试 `ENGINE_UNAVAILABLE`，`check` 自身失败统一为可重试 `EGRESS_BLOCKED`，不会回落直连或落成 `INTERNAL`；不要向客户端回显对端错误文本或内部命令。
- **give/暂停语义注意**：`give(..., to)` 只改变归属和委派 `origin`，不会自动改 `paused`；尤其把页签移交/归还给 `user` 后，用户输入仍要求 `paused === true`，接线时需配合 `control(actor, id, 'user')`（或后续确认是否在 `give` 内统一暂停）。`release(actor)` 归还未归属页签并清理 `origin`，归还给用户时自动暂停；完整窗口关闭只恢复因进入窗口暂停的页签，显式暂停/已暂停/窗口期间新弹窗保持暂停。

## 目录外 import 清单

运行时仅使用 Node 内置模块、共享类型和引擎契约；不引用旧 `server/src/browser/*` 或别组实现。测试额外使用 `vitest`、`esbuild` 和系统工具。按 groups 要求逐项注明第 2 步是否删除：运行时实际依赖的引擎契约/共享类型/Node 内置模块均保留；`fakes.ts` 和各 `*.test.ts` 只进测试打包、不进生产 bundle，回归测试保留。

| 文件 | 目录外 import | 第 2 步是否删除 |
| --- | --- | --- |
| `network.ts` | `node:crypto`、`../../engine/contract.js` | 否（运行时 hash + 契约类型） |
| `pipe.ts` | `node:stream`（仅类型） | 否（Node 内置类型） |
| `protocol.ts` | 无 | 不适用 |
| `window.ts` | 无（同目录 `./protocol.js` 仅类型；运行时依赖 Python3 `Xlib`/`PIL` 与 `/usr/bin/xdotool`） | 否（无目录外 import；系统依赖保留） |
| `guest.ts` | `node:fs/promises`、`node:child_process`（仅 `spawn` 类型，由构造参数注入）、`node:stream`（仅类型）、`../../engine/contract.js` | 否（运行时文件/进程/契约与错误类型） |
| `session.ts` | `@cosyee/shared`（仅类型）、`../../engine/contract.js` | 否（共享消息类型 + 引擎错误） |
| `manager.ts` | `@cosyee/shared`（仅类型）、`../../engine/contract.js` | 否（共享类型 + 引擎契约） |
| `fakes.ts` | `@cosyee/shared`（仅类型）、`../../engine/contract.js`（仅测试替身使用） | 否（仅测试使用，不进生产包；保留为回归替身） |
| `guest.test.ts` | `vitest`、`node:events`、`node:stream`、`node:child_process`（仅类型）、`./guest.js`/`./fakes.js`/`./protocol.js`（同目录） | 否（仅测试使用，不进生产包） |
| `window.test.ts` | `vitest`、`node:child_process`、`node:fs`、`node:os`、`node:path`、同目录 `./window.js`（含 `windowHelper`） | 否（仅测试使用，不进生产包） |
| `browser.wsl.test.ts` | `vitest`、`node:child_process`、`node:crypto`、`node:fs`、`node:os`、`node:path`、`esbuild`、`../../engine/contract.js`（类型）；探针字符串内 `node:child_process`、`node:string_decoder`、`./guest.ts`，并调用 VM 内 `/usr/bin/python3` Xlib 查询指针修饰键掩码 | 否（仅手动启用的 WSL 集成测试，不进生产包） |
| `protocol.test.ts`、`pipe.test.ts`、`network.test.ts`、`session.test.ts`、`manager.test.ts` | `vitest`、`node:stream`/`node:events`/`node:crypto`/`node:child_process`/`node:fs` 等测试内置模块、`../../engine/contract.js`、`@cosyee/shared`（类型）、同目录 `./fakes.js` 等 | 否（仅测试使用，不进生产包） |

## 契约问题清单（未改契约）

1. **`NamespaceNetwork` 没有浏览器身份 netns 入口**
   - 现状：`ensure(namespaceId)` 只给 Namespace 父网络；浏览器需要独立 netns（`/run/netns/browser-<sha256(profileId)>`）、非持久 TUN 挂到该 Namespace 网关并核验后才能启动。契约缺口期间在 `network.ts:7-12` 定义局部 `BrowserNetwork extends NamespaceNetwork`，新增 `attachBrowser({ key, namespaceId, netns, parentNetns, allowDirect: false })`，返回 `{ verified, close() }`。要求 I 组按 `network.ts` 的准备/核验标准实现；契约补齐后替换局部接口。
   - 同时需确认父 `ensure` 返回的 netns 路径、身份 netns 命名与删除职责；当前 `removeNetwork` 只执行 `ip netns del browser-<key>`，不触碰父 Namespace 网络。

2. **`SandboxHost.open` 只支持引擎账号，缺浏览器专用入口**
   - 现状：`SandboxHost.open({ key, namespaceId, type, site })` 绑定 `EngineType` + `AccountSite`，没有按浏览器身份开沙箱、只挂数据目录且进身份 netns 的入口。局部 `BrowserSandboxHost.openBrowser({ key, namespaceId, netns, dataDir })` 定义在 `network.ts:14-17`，返回标准 `SandboxHandle`。H 组需实现普通用户、身份 netns、`dataDir=/var/lib/cosyee/browser/<key>` 挂到 `/home/browser`、私有 `/tmp`/IPC/PID、不挂项目/宿主套接字、`close` 清空进程树，并在 VM 镜像预装 Xvfb/Chrome/Python 库/xdotool/Node/guest 打包产物。`dataDir` 路径目前由 `manager.ts:193` 固定拼接，契约补齐时应把该字段的路径约定一并定稿。
   - 契约也没有定义“沙箱内 guest 入口如何创建 A2 Link 并交给 `SandboxHandle.link`”的打包/引导接口；H 组需按 A2 桥接约定实现并在 `wiring/H.md` 补全。当前 WSL 测试用 esbuild 打包 `guest.ts` 探针、在 VM 内以 `/opt/runtime/bin/node` 运行作为参考实现。

3. **WebSocket/共享协议与旧桥存在能力差异**
   - `shared/src/protocol.ts:1295-1313` 的 `BrowserClientMsg` 注释提到旧 agent-browser 的 `input_mouse`/`input_keyboard`/`ack`，但类型联合只列出部分消息；没有新 `BrowserSession.watch` 的订阅/关闭控制类型。服务端 `ServerMsg` 也没有新的 `frame/ack` 强类型约束。接线层需在本组外定义适配类型，并把新 `EngineFault` 映射到 `cosyee_error`/HTTP 错误。
   - 旧 `/api/browser/stream` 支持 `panel_size`、`session_context`、dialog/select/file/auth/pick、`cosyee_tabs` 的 title/url/favicon/loading/pinned、`cosyee_picked`、3 秒 `ai` 活跃态、window front/hide 等；本组 `BrowserSession` 目前没有这些条目，只发 `cosyee_tabs`（title/url 为空、ai=false、无 pinned）和 `cosyee_state`（display 固定 `hidden`、ai.active=false）。完整窗口仅 user 且同时一个、关闭只恢复因进入窗口暂停的页签；面板尺寸跟随、弹层拦截、元素抓取、文件上传、会话切换在接线前需补实现或保留旧路径，不能假装支持。
   - 旧 `BrowserManager`/`BrowserSession` 还会产出接管卡片、relay/CDP 事件、keep-login 观察等；新会话只暴露 `browser.page`/`browser.gone`/`browser.failed` 与 `frame/ack/cast_visible`。这些属于旧功能迁移范围，需主代理定优先级。

4. **宿主动作/生命周期接口未在契约中定义**
   - `VmBrowserOptions` 的 `profiles`、`authorize`、`scheduleIdle`、`onFailure` 需由接线组从现有身份存储、权限/会话鉴权、调度器（现有 `browser.idle` 一类任务）和告警注入；当前契约没有通用 `BrowserSession`/`VmBrowserManager` 业务接口。`Authorize` 的 `actor` 必须来自服务端可信会话，不能信任客户端 `profile/caller` 参数。
   - 没有通用的“按调用方释放页签”钩子：`BrowserSession.release(actor)` 需宿主在会话结束/断开时对持有的 session 逐一调用；`BrowserProfileLookup` 只有 `stop`，没有按 caller 回收接口。接线时需要宿主维护 session 表，或由主代理补契约/提供统一生命周期管理器。

## 验证与未测项

- 单元测试（工作目录 `F:/Cosyee-engine/server`）：`npx vitest run src/browser/vm` → **7 个文件 120 例通过，1 例默认跳过（WSL）；连续 3 轮通过**（本轮 3 轮均为 `120 passed | 1 skipped`，耗时约 2.3–2.6 秒；测试统一由 setup 指向临时 `COSYEE_HOME`，`COSYEE_PORT=0`）。
  - `protocol.test.ts`（3）：`input_text` 字符/码点上限与空值；键盘事件白名单、键名/文本/modifiers 上限、C0 控制字符与 DEL 拒绝；鼠标事件/按键/坐标范围、非法类型与多余字段剥离。
  - `pipe.test.ts`（8）：NUL 分帧、id 回应与事件转发、`sessionId` 透传；错误回应不泄露细节、未知 id 忽略；8 秒超时与 64 并发上限；非法 JSON/超长缓冲/输入流错误关闭并拒绝全部在途调用；关闭幂等；跨 chunk 半截 JSON/多字节 UTF-8 拼帧；输出流 `end`/`close` 只触发一次 lost 并拒绝在途；`INVALID_ARGUMENT` 受控 `reason`/`code` 透传、普通/超长错误保持通用文案。
  - `network.test.ts`（6）：`browserSite` hash 与 netns 路径；准备命令仅在身份 netns 操作及非零失败阻断；核验仅接受 `nsenter --net` 下 `net:[inode]` 且检查 IPv6/lo+TUN 严格规则（含 `UP`、单条默认路由、`tun type tun`）与 `AbortSignal` 透传；回收只 `ip netns del` 身份 netns；`blocked()` 为带 `retryable` 的 `EGRESS_BLOCKED` `EngineFault`；新增抓取 `verifyNetwork` 实际执行的 shell 脚本，用 Git `sh`、本地桩 `sysctl/readlink/ip` 与真实 `ip -o link` 样本执行：完整样本通过，lo 缺 `UP` 或 tun 缺 `UP` 时脚本非零退出（直接覆盖两处 `UP` 判定）。
  - `guest.test.ts`（9）：身份/netns/目录安全校验、Xvfb→Chrome 与 DISPLAY；新页签等待 `Target.targetCreated`/超时拒绝/关闭事件；截图三次重试、空画面必须拒绝、非法视口尺寸（0/NaN/负数）必须拒绝且重试三次、最终失败拒绝；导航四类 `net::ERR_*` 均标记可重试 `EGRESS_BLOCKED`（`detail.navigation`）、非网络错误 `ENGINE_UNAVAILABLE`、非法网址 `INVALID_ARGUMENT`、`Page.navigate` 8 秒 CDP 超时映射为带 `detail.navigation:true` 的可重试 `EGRESS_BLOCKED`；完整窗口帧/修饰键/clickCount/文本动作、助手受控拒绝原因穿透、非法控制字符键报 `INVALID_ARGUMENT` 且不向助手发 `input`、`release` 动作释放显式 `Shift_L` 且重复调用不新增助手输入；页面输入 CDP 字段转发及 `button:none` 拒绝；子进程退出触发一次 `browser.failed` 并清理；关闭拒绝等待中页签与在途 CDP、结束全部子进程且幂等。
  - `window.test.ts`（10）：显式修饰键与 `modifiers` 位临时按下松开、大写/符号 Shift、未知键/非法位拒绝；不可映射键（`\u0001`/`\u0000`）在翻译阶段拒绝且不生成临时修饰动作、后续普通键无修饰；`releaseExplicit()` 逆序释放显式 `Shift_L`/`Control_L`（仅发过 keyDown 的）并清空状态、之后仍可正常按临时修饰；文本输入/回退与不支持组合拒绝；`clickCount` 缺省合成与正常连续点击不重复合成、修饰键临时按下；按钮 `none` 按下/松开拒绝、滚轮方向、非法连击/坐标拒绝；移动清除连击状态且同位置不重复 Motion；用临时 `Xlib/PIL` 桩运行 `windowHelper` 真实的 Python `execute`：单键批次失败后回复 `INVALID_ARGUMENT` 并日志先 `Control_L` down（code 37）再 `up`（code 37）；新增多键批次先按 `Control_L`（37）再按 `Shift_L`（50）后失败，断言日志按 `down 37`、`down 50`、`up 50`、`up 37` 全部逆序释放。
  - `session.test.ts`（20）：启动页签默认暂停/归属、页签事件继承、空 title/url/ai 字段；逐次 `authorize`/`check`、非本人页签与链路故障；`create` 归属/暂停/授权撤销/弹窗归属/窗口期间拒绝/并发上限 8；`control` 等待在途操作、暂停切换、窗口期间拒绝交还 AI；`give` 委派 origin 链与 `release` 归还；观看隐藏拒输入/可见推帧、`ack` 100ms 取帧与错误 seq 忽略、输入字段过滤、页签取帧去重、隐藏作废在途帧与 `gen` 更新；完整窗口仅用户同时一个/暂停全部/等在途后先 `release` 再 `activate`/窗口输入；进入、关闭与重建完整窗口各触发 `release`（进入时释放先于激活）；完整窗口关闭只恢复因进入窗口暂停的页签、原本/显式/弹窗保持暂停、再次打开可用；进入窗口激活失败恢复暂停；导航网络错误按出口正常报可重试 `ENGINE_UNAVAILABLE`、出口阻断报可重试 `EGRESS_BLOCKED`、`check` 抛普通 Error 也统一包装为可重试 `EGRESS_BLOCKED`；权限撤销与定时取帧失败自动关闭观察者；`dispose` 清理；新增 `operate()` 与完整窗口 `watch().receive()` 非法输入均为不可重试 `INVALID_ARGUMENT` `EngineFault` 且不发送输入动作；同一页签上一操作未完成时再次 `operate()` 为可重试 `CONFLICT` `EngineFault`。
  - `manager.test.ts`（64）：未绑定/直连/阻断/故障/未知身份/未授权均不调用 `vm.ensure`；`idle` 经网络核验后才启动；成功启动顺序、身份参数（`parentNetns`/`allowDirect:false`/`dataDir`/`browser.start` 的 `key` 与 netns）、`list`/`byProfiles`/`onChange`、身份复用；准备/核验/租约/沙箱/链路/`browser.start` 失败清理；启动中在 `vm.ensure`、`network.ensure`、`attachBrowser`、`verifyNetwork`、`browser.start`、`openBrowser` 挂起时改绑/出口阻断/网络或虚拟机故障的阻断、`onFailure` 与租约/沙箱/网络回收；运行中权限撤销，链路重连时拒绝操作为可重试 `EGRESS_BLOCKED`；`browser.failed`/链路关闭清理与重新打开；运行中出口 3 类变化、网络 3 类非 ok、虚拟机 4 类故障共 10 例立即停止；空闲调度/忙时取消/忙时或旧实例回调不停止；沙箱关闭与网络回收失败后重试停止；`dispose` 停止全部并注销订阅；并发 open 同身份只启动一次、open 与 stop 并发均阻断且 stop 不等挂起、启动停在六阶段时 stop < 500ms 完成且晚到租约/沙箱/网络回收、六阶段清理计数；stop 停在 `openBrowser`/`network.ensure` 阶段时晚到 `sandbox.close`/`removeNetwork` 失败会保留实例、仅上报一次 `onFailure` 并可重试 stop；stop 后立即重开同身份会等待旧清理完成且旧 `remove` 先于新 `network.ensure`/`prepare`/`attach`、旧 `remove` 前不新取资源；等待旧清理期间 stop/abort 立即报可重试 `EGRESS_BLOCKED`；等待 10 秒超时报可重试 `EGRESS_BLOCKED`；`AbortSignal` 透传到 `vm.ensure`/`prepareNetwork`/`verifyNetwork`/`session.start` 且 stop 后全部 aborted；新增同一实例“启动停在 `openBrowser` 时被动故障触发 `fail()`、随后晚到 `sandbox.close` 失败触发 `failLateCleanup()`”只调用一次 `onFailure` 且重试 stop 可清理；仅剩 retiring 实例时 `byProfiles` 返回 `effect:'stop'`；`dispose()` 停止仍持有沙箱/租约/netns 的 retiring 实例并完成清理、`byProfiles` 为空；同一实例连续多次被动故障事件只调用一次 `onFailure`。
- 类型检查：`npx tsc -p server/tsconfig.json --noEmit` 无任何输出（本组与 server 全量均为 0 条诊断；exit 0）。
- 自证变异（对每个修复备份原文件→临时变异→定向运行单测→按备份恢复并核对 SHA-256，全部恢复一致）：上轮已捕获的变异仍保留：删除 `WindowInputTranslator` 的 `mappableKeysym` 校验、删除 Python `except` 逆序释放、`releaseExplicit()` 直接返回 `[]`、删除完整窗口进入 `{type:'release'}`、删除协议 `control` 字符检查、删除 `waitPrevious` 调用、`failLateCleanup` 吞错、删除 `instance.abort.abort()`、删除 manager 链路检查 `link.state !== 'open'`、移除 `session.checkLink` 包装、删除 `guest.ts` 导航 `PipeTimeoutError` 映射、删除截图尺寸校验、`network.ts` 两处 `UP` 改无条件。本轮实际捕获：本轮六项修复逐一变异并恢复——`fail()` 不写共享 `failureReported` → `manager.test.ts` 1 例失败（中 1）；`sanitizeInput` 不包装为 `EngineFault` → `session.test.ts` 2 例失败（中 2）；`tab.pending` 恢复普通 `Error` → `session.test.ts` 1 例失败（中 2 附带）；`byProfiles` 不计 retiring → `manager.test.ts` 2 例失败（S2）；`dispose` 仅停 running → `manager.test.ts` 1 例失败（S3）；删除 `fail()` 去重守卫 → `manager.test.ts` 1 例失败（S4）；Python 只释放第一个已按键 → `window.test.ts` 1 例失败（S9）。全部按备份恢复并核对 SHA-256 一致。
- 真实 WSL2 测试（手动启用）：在 `F:/Cosyee-engine/server` 设置 `COSYEE_BROWSER_WSL_TEST=1`、`COSYEE_BROWSER_TEST_DEB=C:\Users\dane\AppData\Local\Temp\9b2f504f-b0c2-4ee7-9045-a23d0a22d79e\chrome.deb` 后运行 `npx vitest run src/browser/vm/browser.wsl.test.ts`。
  - 结果：**1 passed（测试体约 7.69s，vitest 总耗时约 14.90s，复用已有完整测试发行版）**。本次输出 `browser.wsl reused cosyee-engine-test-browser-98827d01-89e6-4ae5-8d90-188478152026`，未重建发行版；探针验证 `browser.start`、新建/激活页签、视口与完整窗口 JPEG、XTEST 鼠标/Shift+A/Ctrl+A/点击 `clickCount=2` 双击选词/文本输入、非法 `button:none` 报 `INVALID_ARGUMENT`、控制字符键（`String.fromCharCode(1)` + `modifiers:2`）报 `INVALID_ARGUMENT` 且 Xvfb 指针修饰键掩码仍为 0、随后普通 `g` 输入得到 `g` 且掩码仍为 0、TUN down 时 `verifyNetwork` 报可重试 `EGRESS_BLOCKED` 且拉起并恢复默认路由后通过、丢失 TUN 后导航报 `EGRESS_BLOCKED`，输出 `chrome page-jpeg window-jpeg XTEST blocked input keyboard`；测试探测前缀 `cosyee-engine-test-browser-*` 的每个候选并校验完整环境，校验失败（含已有但环境不完整的候选）立即执行 `wsl --terminate`，无完整环境才从资产哈希创建固定名并校验 Ubuntu/Node/Chrome deb SHA-256，`finally` 对使用/创建的发行版执行 `wsl --terminate`，不注销、不删除任何发行版。
  - 测试结束后 `wsl -l -v` 确认本组测试发行版均为 `Stopped`；未启动/修改 Ubuntu-22.04 或其他组发行版，未停止用户服务、Chrome 或代理内核，未占用用户端口。
- 未测项/接线边界：未接真实 H `openBrowser`/I `attachBrowser`（只用假接口与 WSL 探针中的手动 netns/TUN/bwrap）；未在真实生产 VM 镜像验证 Chrome 安装后权限、Xvfb/Chrome/Python/xdotool/Node/guest bundle 的 H 打包流程；未接真实 `/api/browser/stream` WebSocket、HTTP/CLI/agent 路由和前端；未覆盖旧面板尺寸/会话上下文/弹层/上传/抓取/keep-login/marks/卡片/旧 CDP relay；未接真实 `Authorize`/调用方 `release` 生命周期；未做多身份并发浏览器、长时间驻留、真实调度器、真实 Chrome 进程崩溃/Xvfb 启动失败注入（仅假子进程单测）；未在 macOS/非 WSL 主机测试。

## 残余风险

1. `stop()`/`dispose()` 不会等待挂起的启动完成；它们只立即置 `stopped`、abort 并清理已有资源，启动流程晚到的租约/沙箱/网络仍由该流程的 `finally`/`settleStopped` 继续回收，必要时需再次调用 `stop()` 重试。
2. 若底层 `vm.ensure`/`network.ensure`/`openBrowser`/`session.start` 等接口不响应 `AbortSignal` 而永久 pending，同身份 `open()` 等待旧实例 `done` 会在 10 秒后报可重试 `EGRESS_BLOCKED`，`stop()` 重试也可能无法移除该实例（实例会保留在 `running`/`retiring` 供后续清理）。
3. `releaseExplicit()` 按 `MOD_ORDER` 固定逆序释放只发过 keyDown 的显式修饰键，不严格遵循实际按下顺序的 LIFO；完整窗口 Python `execute` 批次异常路径则按本批实际按下顺序逆序释放。
