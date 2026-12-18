# engine-v2 step2：浏览器门面（BrowserFacade）

门面已实现按绑定版本判定过期、保护新会话、在更新的 open 全部失败后补停旧会话、open 在途时 release(actor) / dispose 的取消语义，以及按连接释放 watcher。生产 HTTP/WebSocket 调用点尚未接入。

## 交付文件

| 文件 | 说明 |
| --- | --- |
| `server/src/browser/facade.ts` | 新增 `BrowserFacade`：按出口绑定分流本机 / VM、绑定变化清理、合并 `BrowserProfileLookup`、宿主 VM 会话表与 `release(actor)` / `releaseWatcher(watcher)`、错误映射、能力描述 |
| `server/src/browser/facade.test.ts` | 59 个用例，使用真实 `VmBrowserManager` + `vm/fakes.ts` 及可控的 `ControlledVm`，不启动真实浏览器 / WSL |
| `docs/engine-v2/wiring/step2-browser-facade.md` | 本文档 |

导出接口摘要：

- `BrowserFacade implements BrowserProfileLookup`，构造参数 `{ local, vm, egress }`；`local`/`vm` 用结构化最小接口，直接适配真实 `BrowserManager` / `VmBrowserManager`。
- `open(profileId, actor)` → 判别联合 `{ backend:'local', profileId, namespaceId:null, session } | { backend:'vm', profileId, namespaceId, session }`。
- `watch(profileId, actor, targetId, send, window?)` → 仅 VM 身份可用，返回受门面管理的 watcher；本机身份抛 `UNSUPPORTED`。
- `releaseWatcher(watcher)`：连接级释放，幂等，只关闭该连接自己的 watcher（`watcher.close()` 也可单独关闭）；不释放 actor 的其它连接、页签或会话表。
- 会话删除或委派结束时调用 `release(actor)`，同步移除该 actor 的 VM 表项、关闭 watcher 并交还页签归属。重复调用幂等，本机 caller 不经过此表。
- `list()` / `byProfiles()` / `stop()` / `onChange()` / `notifyChanged()` / `dispose()`。
- `backendOf(profileId)`、`capabilitiesOf(profileId)`。
- 常量：`BROWSER_CAPABILITY_IDS`、`VM_UNSUPPORTED_CAPABILITIES`、`LOCAL_UNSUPPORTED_CAPABILITIES`、`LOCAL_BROWSER_CAPABILITIES`、`VM_BROWSER_CAPABILITIES`。
- `mapBrowserError(error)`：`EngineFault` → HTTP 状态 + 固定安全文案；未知码 / 非 `EngineFault` → 500 通用文案。

## 分流与绑定变化语义

1. **归属唯一**：`egress.namespaceOf(profileId) === null` 只走 `local.session(profileId)`，绝不调用 VM；非 null 只走 `vm.open(profileId, actor)`，VM 报错原样向外抛，catch 中绝不回退本机或直连。
2. **观察门禁**。`watch()` 等待绑定稳定后，未绑定身份直接抛 `UNSUPPORTED`，不会创建本机会话。VM 会话打开后、创建底层 watcher 前，若表项已被释放，或其中的会话、Namespace 与打开结果不符，抛 `SESSION_CLOSED`。等待底层 watcher 返回期间若表项失效，门面关闭返回的 watcher，抛可重试的 `EGRESS_BLOCKED`（`facade.ts:531-544`）。
3. **首次观察不误停**：`readBinding` 首次只记录 `namespaceOf` 结果，不主动 stop；仅在已知旧值 `prev !== next` 时启动过渡，避免构造后 `egress.onChange` 初始化事件误停本机。
4. **过渡清理**：绑定变化时同步 `dropProfileSessions(profileId)`（关闭该身份所有 watcher、清空表中所有 actor 的该身份条目），再按 profile 串行执行旧后端关闭：
   - `null → ns`：`local.stopProfile`
   - `ns → null` 或 `ns → 另一 ns`：`vm.stop`
   - 清理失败记入 `closeErrors`：`open/stop` 先等待清理链，失败会 `fault('EGRESS_BLOCKED', ...)`（retryable），不会静默切到新后端；后续再次调用会重试旧后端关闭，成功后才放行。
5. **每个 profile 独立记录绑定版本**。`handleEgressChange` 或 `readBinding` 每观察到一次绑定变化，版本号就递增。`open` 在等待 `vm.open` 前记录版本号，返回后用 `readBinding` 补同步再比较版本号。版本不同就拒绝登记，抛可重试的 `EGRESS_BLOCKED`。识别 ns1→ns2→ns1 依赖 `onChange` 逐次通知，让门面看到中间值（`server/src/egress/topology.ts:112-116,137`）。如果改绑全程没有通知，且两次读取都只看到 ns1，门面无法识别这次静默 ABA。
6. **过期 open 返回时需重新判断能否停止该身份的浏览器**。`VmBrowserBackend.stop(profileId)` 会影响整个身份。改绑时的过渡 stop 可能早于旧 open A 返回，不能据此认定 A 已清理。
   - A 返回时已有登记会话，跳过 stop 且不留待补标记。没有登记会话、也没有比 A 序号更大的在途 open 时，立即为 A 调用一次 stop。
   - 只有当仍有**序号更大**的在途 open 时，才把本次过期结果记为待补停序号（取本次序号与该 profile 已有待补序号的较大值），暂不 stop。每次 open 结束（成功、失败或 dispose 清理）都会移除自己的在途序号。
   - 这个判断按序号逐个进行，并不保证多个过期结果合并成一次 stop：**序号大的过期 open 先返回时，没有更大的在途 open，会先立即 stop；随后序号小的过期 open 返回时会再 stop 一次**。`VmBrowserManager.stop` 在没有运行实例时直接返回，重复 stop 无功能危害；如果中途有新 open 成功登记，待补标记会被清除，不会误停有效会话。
   - A 先返回、更新的 B/C 仍在途时，要等所有比待补序号大的 open 结束（全部失败且没有登记会话）才补停：先清标记再调用一次 stop；补停失败仍向调用方抛出原始 open 错误。
   - 新会话一旦登记就取消补停。门面只保留在途序号和每个相关 profile 的一个待补序号，不保存过期句柄。
7. **连接关闭时只释放该连接的 watcher**。WebSocket `close/error` 调用 `watcher.close()` 或 `facade.releaseWatcher(watcher)`，其他连接、页签和会话表不受影响。会话删除或委派结束才调用 `facade.release(actor)`。门面先递增该 actor 的在途打开代次（使旧代次的 VM 打开请求过期），再删除该 actor 的表项（键为 `${kind}\0${caller}`），关闭其全部 watcher 并逐个调用 VM 会话的 `release(actor)`。未登记且没有在途 open 的 actor 无操作，重复调用幂等。
8. **门面和后端分别销毁**。`dispose()` 退订出口和 VM 监听，清空 listeners、watchers、会话表、绑定记录、版本号、在途序号、待补停标记与在途 actor 代次，并标记门面已销毁：之后的 `open`/`watch` 在读绑定前即抛 `SESSION_CLOSED`，已在途的 open 成功返回时只丢弃句柄并抛 `SESSION_CLOSED`（不登记、不读绑定、不 stop），失败时原样抛错且不再补 stop。外部持有的本机和 VM 后端由宿主负责销毁。

### actor 释放与旧版本机行为的差异

| 项目 | 本机 `releaseCaller` | 门面 `release(actor)` 与 VM 会话 |
| --- | --- | --- |
| 页签归属 | CDP 可用时关闭 caller 自开的页签。借来的归还原主人，原主人已失效时交给用户（`manager.ts:2247-2268`） | 保留页签，归还给 `origin`，没有 `origin` 则交给用户。归还时不再修改 `paused`，保留当前暂停状态（含完整窗口关闭后也不替新主人恢复操作；`vm/session.ts:161-171`） |
| 用户 | `releaseCaller(user)` 直接返回（`manager.ts:2239,2663`） | 门面照常删除 user 表项、关闭其 watcher。VM 会话的 `release(user)` 直接返回，页签归属不变 |
| 持久化清理 | 更新磁盘上的 owners，删除 marker，处理关联 cards（`manager.ts:2273-2286,2671-2690`） | VM 侧没有对应的 owners、marker、cards 清理设施 |
| caller 字符集 | 仅接受 `^[A-Za-z0-9_.-]+$`（`manager.ts:2239,2663`） | 门面按 actor 查表，不校验 caller 字符集，接线方须提供可信 actor |
| origin 有效性 | 归还借来的页签前用 `browserCallerInfo(rec.origin)` 校验，origin 已失效则交给用户（`manager.ts:2248-2249`） | 新层（`vm/session.ts`、`vm/manager.ts`、`facade.ts`）没有 caller 注册表或等价的有效性查询手段，`release` 直接取 `t.origin ?? user`，不校验 origin。**接线待办**：接线方须只传入仍有效的会话/委派 actor，或在接入时给新层注入 caller 有效性谓词并在 `BrowserSession.release` 使用 |
| 归还时关闭浏览器会话 | 有关联 agent-browser 会话（marker 或活动连接）时执行 `agent-browser --namespace ... --session ... close`（`manager.ts:2270-2272`）；自开页签随 CDP 关闭（`manager.ts:2265-2268`） | VM 没有按 caller 维护的 agent-browser 子会话或 marker，`release(actor)` 只归还页签并 `notify()`，不会立即关闭整个身份的 VM 浏览器。VM 浏览器按身份共享，空闲回收由 `VmBrowserManager` 的 `scheduleIdle` 负责（`vm/manager.ts:156-165`），显式关闭走 `facade.stop`/出口改绑/宿主 `dispose`。若要求释放后立即停整个身份浏览器，列为接线待办 |
| 释放后的唤醒与广播 | `finally` 中调用 `wakePauseWaiters()`、`broadcastState()`、`broadcastTabs()`（`manager.ts:2284-2286`） | VM 会话没有等待控制权的 pause 队列，无需 `wakePauseWaiters` 等价物。`session.release()` 调用 `notify()`（`vm/session.ts:171`）：通知本会话 watcher、经 `changed()` 触发 `VmBrowserManager` 的 `onChange`（门面据此 `emitChange`）与空闲调度；门面 `release` 还会同步关闭该 actor 的全部 watcher。旧版面向所有前端连接的全局状态/页签广播在新层没有直接等价物，由接线方基于门面 `onChange` 与 watcher 消息推送（接线待办） |

补充说明：

- **paused 语义**：旧版归还借来的页签走 `transferTab(..., { returning: true })`，跳过权限检查且不改写暂停状态（`manager.ts:2067-2068,2117-2121`）。新版已对齐：`BrowserSession.release` 归还给 `origin` 或用户时保留当前 `paused`，仅在归还时清掉完整窗口的 `windowPaused` 标记，不在转给用户时强制设 `paused=true`。
- **release 代次与 dispose 检查**。`open` 和 `watch` 通过 `openSession` 记录代次。`release(actor)` 仅在该 actor 有在途 `openSession` 时递增代次。绑定查询成功后，只有 VM 分支检查代次。本机 `open` 仍返回本机会话，`watch` 仍抛 `UNSUPPORTED`。旧代次的 VM 请求抛 `SESSION_CLOSED`（`retryable: false`），若 `vm.open` 迟到成功，先调用 `discardStaleVmSession(profileId, 0)`，不登记。门面在进入 `openSession`、绑定查询成功和 `vm.open` 成功后检查是否已销毁。若已销毁，直接抛 `SESSION_CLOSED`，不登记也不 stop。`vm.open` 失败时原样抛错，只有门面未销毁且有待补停标记时才检查是否补停（`facade.ts:412-428,443-458,565-570`）。
- **为什么用 `SESSION_CLOSED`**：actor 已被释放或门面已销毁是确定性的生命周期终止，不是可重试的出口绑定变化（后者用 `EGRESS_BLOCKED` 以便换绑后重开），也不是能力/参数不支持（`UNSUPPORTED`）。`mapBrowserError` 已把它映射为 HTTP 409「会话已关闭」且 `retryable: false`，调用方在没有新会话授权时不会自动重试。

## 合并 lookup 与拓扑接线

- `list()`：先本机 `allTabs()` 顺序，再追加仅 VM 有的身份，按 id 去重；每个身份按当前绑定选后端，取归属后端的 label/tabs（未绑定本机身份不会丢失，VM 标签页数取 VM `list()`）。
- `byProfiles(ids)`：只把绑定身份传给 `vm.byProfiles(vmIds)`；本机身份从 `allTabs()` 过滤 `running` 生成 `{ effect:'stop' }` 条目，两边互不混传。
- `stop(profileId)`：等待当前过渡，清宿主表后只调用归属后端的 stop。
- `onChange(cb)`：汇总 VM `onChange`、出口绑定变化，以及宿主在本机 profile CRUD 后调用的 `notifyChanged()`；返回退订函数。
- **TopologyService 接线注意**：`TopologyService.open({ browsers, ... })` 可直接接收 `BrowserFacade`（实现 `BrowserProfileLookup`）。但 `TopologyService` 自身的 `browserEgress` 在构造内部创建，而 `browsers` 又是构造参数：生产接线不要直接互传实例，建议给门面传一个延迟代理（`namespaceOf(id) => service?.browserEgress.namespaceOf(id) ?? null`，`info` / `onChange` 同理，待 service 构造后再转发/补订阅），或先把 egress 建好再同时注入两边，避免循环依赖和构造期提前读 undefined。出口变化由 `egress.onChange` → 门面清理 + 发 change → Topology 刷新；`TopologyService` 自己也会订阅 `browsers.onChange` 刷新。

## 错误映射

`mapBrowserError(error)` 只读取 `EngineFault` 的 `code`、`error.retryable`、有限数值 `retryAt`（`Infinity` / `-Infinity` / `NaN` 不输出，结果对象不带 `retryAt` 字段），**不读取也不拼接 `error.message`、`detail` 或 cause**，输出固定文案：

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

`capabilitiesOf(profileId)` 只返回**后端能力上限**。VM 的 `view.window`（同时限一个窗口）、`takeover.pause`、`takeover.give` 仅 user 可用，其他 actor 调用会收到 `AUTH_REQUIRED`。

- `takeover.give` 是 `BROWSER_CAPABILITY_IDS` 中的操作权交还能力，对应 `control(user, id, 'ai')`，用户允许 AI 继续操作，页签归属不变（`vm/session.ts:141-148`）。
- `BrowserSession.give(actor, id, to)` 移交页签归属（`vm/session.ts:150-159`）。该操作没有独立的能力 ID，调用方需结合 actor、页签归属和会话授权判断，不能用 `takeover.give` 推断权限。

## 验收标准 ↔ 测试映射（`server/src/browser/facade.test.ts`，共 59 用例）

| 验收标准 | 测试用例 |
| --- | --- |
| 未绑定只走本机，VM 不启动 | `未绑定身份只走本机 BrowserManager，不调用 VM` |
| 已绑定只走 VM，不碰本机 | `绑定身份只走 VM 会话，不调用本机会话` |
| VM 阻断报错且不调本机 | `出口阻断时报 EGRESS_BLOCKED，不调用本机也不 stop 本机` |
| VM 错误原样传播、不回退 | `VM 启动错误原样传播，不吞掉也不回退本机` |
| 本机改绑先停本机再走 VM | `本机身份改绑 Namespace 后先停本机再走 VM，不静默串后端`；`改绑时旧后端关闭失败会拒绝打开，修复后重试才切到 VM` |
| open 挂起期间改绑（含 ABA） | `vm.open 挂起期间改绑，返回过期会话时关闭并抛 EGRESS_BLOCKED`；`vm.open 挂起期间 ABA 改绑（ns1→ns2→ns1）仍拒绝旧会话` |
| 未通知的单次改绑 | `静默改绑由 open 返回时的 readBinding 补同步，拒绝旧会话` |
| 过期 open 独立收尾 | `无更新 open 或登记会话时，过期 open 返回后必须单独 stop`、`较新的 B 先失败，A 晚到时不受失败令牌阻挡` |
| 较新 open 全部失败后补停 | `A 先返回，较新的 open 按 %s 失败后只补一次 stop`（B、B→C、C→B），以及 `C 先失败，A 返回时仍保护在途的 B，补停报错也保留 B 的原始错误` |
| 过期 open 不误停新会话 | `旧 open 晚到时不误停新会话，只丢弃自己的句柄`、`A 先返回，C 失败时保护仍在途的 B，B 登记成功后清除待补 stop`、`过期 open 按序号从大到小返回，C、B 各 stop 一次，A 不误停已登记的新会话`（`facade.test.ts:750-774`） |
| open 在途时 release(actor) 取消登记并隔离代次 | `release 在 vm.open 期间取消同一 actor 的登记，旧会话单独 stop`、`release 后同一 actor 可以重开，旧代次迟到不会覆盖或停止新会话`、`release 只取消对应 actor，保护同一身份较早发起的其他 actor 的 open`、`等待绑定时 release 也能取消 open 和 watch，不启动 VM`、`watch 等待 open 返回期间表项被释放，不重新登记也不创建底层 watcher` |
| open 在途时 dispose 与迟到结果 | `dispose 后 open 在读绑定前就拒绝，两个后端都不启动`、`等待绑定时 dispose 也能取消 open，不返回本机会话也不启动 VM`、`vm.open 期间 dispose，迟到成功不登记也不 stop（版本已递增 %s）`、`dispose 清空待补停标记，迟到的失败和成功都不能再 stop` |
| 归还页签保留暂停状态 | `release(actor) 关闭观察者、释放页签并清空表，重复调用幂等`、`连接级释放只关本连接的 watcher，其他连接的 watcher 和页签不受影响；release(actor) 行为不变`（`vm/session.test.ts` 另有 `give 授权与 origin 委派链；release 归还 origin 与用户时保留暂停状态`、`release 对未归属页签只清理 origin，被委派页签归还用户时仍未暂停`、`完整窗口内归还已暂停的页签，窗口关闭后仍由用户接管`） |
| 合并 list 不丢本机、不重复 | `list 合并不重复，按归属取本机或 VM 的标签与页签数` |
| byProfiles 按归属转发 | `byProfiles 只把绑定身份交给 VM，本机只报告运行中的身份` |
| stop 按归属转发 | `stop 只调用当前归属后端` |
| onChange 通知/退订 | `onChange 汇总 VM 与出口绑定变化，可通知与退订` |
| 可注入 TopologyService | `可直接作为 BrowserProfileLookup 注入 TopologyService 并出现在视图中` |
| 连接级释放与 actor 释放分工 | `连接级释放只关本连接的 watcher，其他连接的 watcher 和页签不受影响；release(actor) 行为不变` |
| release 清 watcher/表、幂等 | `release(actor) 关闭观察者、释放页签并清空表，重复调用幂等` |
| 绑定变化同步关闭观察者、等旧后端停止 | `VM 改回未绑定：同步关闭观察者，等待旧 VM 停止后打开本机，不回退旧 VM`；`Namespace 变化关闭旧 VM 会话与观察者，再在新 Namespace 打开新会话` |
| 错误映射状态码、固定文案、不泄露 | `错误映射` 下 16 个参数化码用例 + `保留安全 retryable/retryAt 元数据` + `retryAt 为 Infinity 或 NaN 时不透出` + `未知错误码、普通 Error 与字符串统一 500 兜底，不泄露文本` |
| 能力描述与真实一致 | `本机能力表：除 view.window 外均可用，不带 namespaceId`；`VM 能力表：暂不支持清单正好是全部 false 项，且旧能力清单齐全`；`VM 实际能力与能力表一致：支持项可执行，旧能力方法不存在` |

测试用 `FakeEgress` 预置绑定，用 `FakeVmHost` / `FakeNetwork` / `FakeSandboxHost` / `createGuestLink` 模拟 guest，由真实 `VmBrowserManager` 执行授权、启动和清理。并发用例使用 `ControlledVm` 手动控制返回顺序，单独计数改绑时的过渡 stop 和旧 open 返回后的 stop。

## 命令与结果摘要

以下命令均从仓库根目录执行：

- `npx vitest run server/src/browser/facade.test.ts server/src/browser/vm/session.test.ts`：2 个文件、80 例全部通过（门面 59 例，VM 会话 21 例）。
- `npx vitest run server/src/browser` 共 36 个文件通过、1 个跳过，464 例通过、1 例跳过。该路径过滤还匹配了相邻的 `server/src/browserSkillModes.test.ts`（15 例）。单独枚举 `server/src/browser/` 下的测试文件复跑，449 例通过，1 例真实 WSL 测试按开关跳过。
- `npm run typecheck` 与 `npx tsc -p server/tsconfig.json --noEmit`，退出码均为 0，无错误。

## 变异自证记录

### 过期 open 的 stop 顺序与已登记会话保护

`facade.test.ts:750-774` 依次发起 A、B、C，改绑先 stop 一次。C、B 依次返回后分别断言累计 2 次和 3 次。新会话登记后才让 A 返回，此时没有其他在途 open，靠 `hasTrackedVmSession` 保护新会话，累计仍为 3 次。

用 Vitest 的 Vite `load` 钩子逐次替换 `facade.ts` 的内存副本，每次运行 `facade.test.ts` 全部 59 例。两次退出码均为 1，变异前及每次卸载后重读原文件的 SHA256 均为 `57B6DE58FC83FC459769E19AAB4B4408574773F8E91A255234420354CC131B10`。

| 变异 | 失败数 | 变异时 SHA256 | 结果 |
| --- | ---: | --- | --- |
| `facade.ts:479` 将 `Math.max` 改为 `Math.min` | 1/59 | `5250EE91A4CA729A6D9F02AB9B6373CE09C0177211BC224B06A483CD5CF54A56` | C 返回后只停了 1 次，`facade.test.ts:758` 期望 2 次 |
| 删除 `facade.ts:478` 的 `if (this.hasTrackedVmSession(profileId)) return;` | 3/59 | `B2DF4D18A43701D8D9ADAF728C868BD4C3F9028452AE0A4981F6C31F761B73E4` | A 返回后累计 4 次，`facade.test.ts:770` 期望 3 次。另两处失败在 `facade.test.ts:538,721` |

### 之前的 release/dispose 竞态与 paused 语义验证（断言收紧前）

每次只改坏目标文件中的一处逻辑，运行 `npx vitest run server/src/browser/facade.test.ts server/src/browser/vm/session.test.ts`（80 例），随后按原始字节恢复并核对 SHA-256。

`facade.ts` 起始与每次恢复后 SHA-256 均为 `57B6DE58FC83FC459769E19AAB4B4408574773F8E91A255234420354CC131B10`；`vm/session.ts` 起始与恢复后均为 `87D0DB79B8CCE24387B6D45445353ECFC138D286E0C91AF528AA8D5A64A3E72F`。前 4 项均有用例失败：

| # | 改坏对象与方式 | 失败例数 | 触发场景 |
| --- | --- | ---: | --- |
| 1 | `facade.ts` 删去 `vm.open` 返回后的 `disposed` 检查 | 3 | 两个「vm.open 期间 dispose（版本已递增）」（2 例）与 `dispose 清空待补停标记，迟到的失败和成功都不能再 stop`：迟到成功会走代次清理再 `stop` |
| 2 | `facade.ts` 删去 `vm.open` 返回后的 release 代次比较块 | 3 | release 在 vm.open 期间取消登记、同 actor 重开后旧代次晚到、仅取消对应 actor |
| 3 | `facade.ts` 删去 `dispose` 中的 `pendingVmStops.clear()` | 1 | `dispose 清空待补停标记，迟到的失败和成功都不能再 stop` |
| 4 | `vm/session.ts` 归还给用户时加回强制 `paused=true` | 4 | 门面 2 例（`release(actor)` 幂等与连接级释放）及 VM 会话 2 例（origin 委派链、未归属页签） |
| 5 | `facade.ts` `discardStaleVmSession` 的 `Math.max` → `Math.min` | 0 | 当时仅断言最终清理且 stop 次数大于 1，未发现两次 stop 被合并。上方收紧后的用例已能检出。 |

恢复后两文件 SHA-256 均与起始一致，重跑 80 例通过。

### 更早的验证（48 例门面测试时）

每次只改坏 `server/src/browser/facade.ts` 中的一处逻辑，运行全部 48 例门面测试后从内存恢复原始字节。11 次恢复后逐次核对 SHA-256，均与当时修复完成、开始变异前的 `D22D6C959451AF6802DDB6EF150D8F8DE767AD4FD682338F1897899E2804F2DB` 一致。

| # | 改坏方式 | 失败例数 | 触发场景 |
| --- | --- | ---: | --- |
| 1 | `open` 改回只比较当前绑定值（M4） | 1 | ns1→ns2→ns1 的 ABA |
| 2 | 去掉 `retryAt` 的 `Number.isFinite` 检查（M11） | 1 | 非有限值透出 |
| 3 | 过期 open 无条件调用 `vm.stop` | 6 | 误停已登记或在途的新会话 |
| 4 | `releaseWatcher` 清空全部会话的 watcher | 1 | 同一 actor 的另一连接被关闭 |
| 5 | `handleEgressChange` 不再递增绑定版本 | 10 | 通知改绑、ABA 与并发过期判断 |
| 6 | `readBinding` 去掉 `bumpBindingVersion` | 1 | 静默改绑后返回旧会话 |
| 7 | `discardStaleVmSession` 跳过条件恒为真 | 6 | 没有新会话时漏停，含立即停与补停 |
| 8 | `vm.open` 失败时不调用 `finishVmOpen` 移除令牌 | 5 | B 失败后 A 晚到及其他失败顺序 |
| 9 | `vm.open` 失败后跳过待补停检查 | 4 | A 先返回后 B、B→C、C→B 失败，以及 C 先失败、A 返回、B 失败 |
| 10 | 登记新会话时不清待补标记 | 1 | B 成功登记并释放后，无关的 open 失败导致误停 |
| 11 | 补停前不清待补标记 | 4 | 后续无关的 open 失败导致重复补停 |

## 切换调用点改法清单（只列，不在本包修改）

以下行号为当前工作树核对结果：

1. **`server/src/server.ts:1737-1755`（BrowserManager 创建、releaser）**
   - 保留 `new BrowserManager(...)` 作为本机后端与 1755 的 `setBrowserCallerReleaser(caller => browser.releaseCaller(caller))`。
   - 在旁创建 `VmBrowserManager`（注入 profiles/vm/network/sandbox/egress/authorize/scheduleIdle/onFailure）与 `BrowserFacade({ local: browser, vm: vmManager, egress: lazyTopologyEgress })`。
   - `1738` 的 `onLoginTabs` 仅本机；`1749-1751` 的 `onProfileDeleted` 需同时删除 VM/拓扑身份并调用 `facade.notifyChanged()`。
   - `1753-1754` 的 proxy monitor 不能对绑定 VM 身份调本机 `browser.session(p.id).chrome.processPid()`：按 `facade.backendOf(p.id) === 'local'` 过滤，VM 身份 pid 需另走 VM 查询或跳过。
   - `1755` 现有 releaser 只处理本机 caller；VM 侧区分连接级释放与会话级释放：WebSocket close/error 关闭该连接自己的 watcher（`watcher.close()` / `facade.releaseWatcher(watcher)`），只有会话删除或委派结束才调用 `facade.release(actor)`；不要把一个 VM caller 塞进本机 `manager.session(profile)`。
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
   - `ws` close/error 时只关该连接自己的 watcher（`watcher.close()` 或 `facade.releaseWatcher(watcher)`）。同一 actor 的多面板、弹窗和重连各持自己的 watcher，互不影响。仅在会话删除或委派结束时调用 `facade.release(actor)`，具体行为见上方“actor 释放与旧版本机行为的差异”。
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
   - 宿主侧收到 VM WebSocket 连接关闭时只关闭该连接自己的 watcher（`watcher.close()` / `facade.releaseWatcher(watcher)`）；会话删除或委派结束时在独立分支保存受信 actor 并调用 `facade.release(actor)`；不要把 VM 身份混入本机 `BrowserManager.session(profile)` 或本机 caller 表。
12. **`server/src/browser/keepLogin.ts:114-120,848-849,936-937,1035,1230`**
    - `KeepLoginSessionLike` 依赖 `isUserControl/displayState/cdpUrl/loadedLoginPage`；VM 当前无 `keep-login`/CDP 能力，应仅对本机身份启用或直接拒绝 VM 身份，后续适配 VM session/ CDP 桥再开放。
13. **`server/src/video/service.ts:41-47, 447, 487-489` 与 `server.ts:1947-1953`**
    - VM 身份没有 `cdpUrl/cookies/userAgent/isUserControl` 旧接口：视频模块按 backend/capabilities 禁用 VM 身份抓取，或后续 CDP 桥补齐；本机不变。
14. **可选前端 `web/src/core/api.ts:881-949`**
    - 等 `/api/browser` 返回 capabilities/backend 后，前端按能力隐藏 `pick/file/marks/history/keep-login/agent-cdp` 等控件；本包不改 web。

## 未测项与风险

- 未接生产 `server.ts` / `http.ts` / WebSocket / Video / KeepLogin / 本机 manager 调用点；切换清单中的行号仅作接线指引，实际改造需另包测试。
- 未启动真实 WSL/Chrome/VM、未跑真实网络与浏览器；所有 VM 行为基于 fake guest/VmHost/Network。
- 已覆盖改绑、可观察的 ABA、两到三个 open 乱序完成及补停报错。连续多次改绑与清理链并发重试的组合时序尚未覆盖。
- 已测连接级 watcher 释放、同一 actor 多 watcher 互不影响与 `release(actor)` 交还页签。多个 actor 同时操作同一 VM 身份的生产 WS 隔离尚未验证。
- 绑定关闭失败后不会后台自动重试，只在后续 `open/stop` 时重试并拒绝静默切换；若需要自动恢复需接线方加调度器。
- `TopologyService` 与 `browserEgress` 存在构造期循环依赖，生产必须使用 lazy 代理解法；测试里注入的是现有 Topology 配置视图，不等同于生产循环接线验证。
- 本机 `view.window` 标 `false` 是保守描述（旧推流为视口）；若产品把旧页面推流也算作 window，需要按产品口径调整能力常量与文档。
- 本机旧 `HttpError` 与 VM `EngineFault` 的响应格式尚未在 HTTP 层统一，`mapBrowserError` 只提供安全映射，接线时需保留两套错误分支并确保不泄露内部文本。
- 本包未实现 CDP 桥；`agent-cdp`/`agent-tabs` 及旧面板能力在 VM 上保持不可用。
