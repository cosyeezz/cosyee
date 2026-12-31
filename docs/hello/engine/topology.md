---
paths:
  - server/src/egress/
  - server/src/vm/vm.ts
  - server/src/vm/instances.ts
  - server/src/vm/directories.ts
  - server/src/engine/host/vmFleet.ts
  - web/src/ui/manage/VmPage.tsx
  - web/src/ui/manage/vmApi.ts
  - server/src/vm/lifecycle.ts
  - shared/src/engine/topology.ts
  - web/src/ui/evolve/topology/
  - web/src/ui/network/
  - web/src/dev/topologyMock.ts
---

# 网络出口与拓扑

账号位置由账号表决定，虚拟机账号的网络由 Namespace 决定。普通浏览器身份绑定分组后走虚拟机，解绑走本机。配置占锁、配置损坏或执行环境打不开时，若仍能读取拓扑则以 `view.readOnly` 降级，`blocked` 给出原因，处理后须重启；本机账号不受影响。残留绑定标记 `missing` 与 `unbindOnly`。解绑预览经 `impact.warnings` 确认。账号位置经 `RouteResolver`（`accounts/route.ts`）解析：本机账号（`place = 'host'`）直接走本机网络，忽略残留节点绑定，也不受网络配置损坏或占锁影响；虚拟机账号（`place = 'vm'`）走对应 Namespace 出口；未选位置（`place = null`）报“请先选择运行位置”。`view.readOnly` 时只能安装虚拟机、管理节点和订阅、测速、解除绑定，其余返回 403，白名单在 `allowedInReadOnly()`；有 `blocked` 时一切修改返回 403。

## 多实例管理

- `vm-instances.json` 按稳定 ID 登记，首次登记原机 `legacy`，空表重开不补建。新机配置根 `vm-instances/<id>`。`/api/engine/instances` 只接受界面会话，列表展示占用、关联账号和目录；拓扑、CLI、空闲策略均可按 `?vmId=` 指定实例。账号位置存 SQLite，出口在所属机拓扑，账号管理负责选择两者。登录期间用 `LoginTargets` 的临时登记，不借用原机网络。
- 每机 `engine-vm.json` 中的 `on:false` 禁止自动唤醒，优先于常驻；休眠保留按需唤醒资格，手动启动成功才解除禁止。强停和强删必须提交一次确认时的 `expected: {accounts, uses}`，占用变化返回冲突；旧电源入口仅支持普通启动、停止、休眠。强删时按机器核对数据库账号（含软删项）、排空任务与登录、停机、批量预检、逐项清理隔离凭据并注销发行版；同名重建不复用原 ID。目录授权每次创建沙箱重新校验。

## 页面

- 右侧栏不再提供「虚拟机与网络」开关。到「管理 → 虚拟机」按实例操作；`web/src/ui/network/open.ts` 的网络入口按账号定位到管理页，无账号时打开节点页。
- 虚拟机按需启动，打开服务不会自动拉起（旧 `rememberVm` 与 `autoStart` 已移除）；启停与空闲关闭策略（`resident` / `idleMinutes`）由 `VmLifecycle` 统一管理并持久化在 `engine-vm.json`（前端不存），没装过不会自动安装。未装过虚拟机时（`vm.knownStatus()` 直接给出状态），服务启动和 `TopologyService.changed()` 推送均不跑任何外部命令（推送复用上次主动 `view()` 探测状态，未探测过则用 `knownStatus()` 的状态）；用户打开网络页主动 `view()` 仍可探测并缓存。虚拟机卡片经 `/api/vm-policy` 显示占用数、空闲分钟数（默认 10）和后台常驻；首次安装须手动确认。
- 实例只读图和可编辑图共用 `layout.ts` 的直连框、代理框、分组、类型卡和带国旗的节点。实例图逐个已选账号以圆弧线汇入出口，未选不出线；宽屏宿主在右，竖屏或窄容器移到底部，按实际画布适配。
- 窗口默认是拓扑图（`NetworkTopology.tsx`），点齿轮进配置页（`ConfigPage.tsx`），配置页按 Esc 先回拓扑图。两页共用一个 `TopologyModel` 和同一套弹窗，都能管理分组。
- 选择类（选节点、换分组）用 `NodePicker` / `AnchorPanel`，锚在触发元素旁，窄于 600px 变底部抽屉；填表和确认类用居中的原生 `<dialog>`。不用系统下拉框。`NodePicker` 放在原生 `<dialog>` 里时要传 `container`，否则弹层会被盖住。
- 虚拟机管理只展示账号与出口的关系；不在拓扑上拖动账号或修改账号绑定。修改入口在账号管理。
- 界面上 Namespace 一律叫「分组」，不出现接线、绑定这些说法，服务端返回的文字经 `plainText()` 换掉再显示。
- 虚拟机没运行时，代理里的连线不亮，也不写「正常」。
- 批量测速走 `testNodes()`，同时最多 3 个，不占用 `busy`，期间仍能改配置。
- 服务端不填 `node.region`，地区只来自测速后的 `exit.country`，没测过显示地球图标。
- `server.ts` 的 `topologySources.accounts` 只读账号索引的拓扑投影。未开放虚拟机的引擎标 `directOnly`，只能本机直连；桥接账号或不符合目录要求的账号标 `unsupported`，不能绑定。登录浏览器身份经 `egress/loginProfile.ts` 按 `MAIN_ENGINES.vm` 判断，不能独立绑定，出口跟随账号。Codex 已开放虚拟机位置，运行与额度均跟随账号出口：设备码页跟随本次临时出口，网页授权由本机浏览器经 1455 回传，密钥登录不登记浏览器。DeepSeek 的虚拟机网页登录复用同一条 1455 回传，只连本次登录沙箱；与 Codex 等网页登录争用端口时提示被占用的端口号，请先完成或取消其他网页登录，不回落本机。DeepSeek 本机网页登录仍监听动态端口。

- 输入框主动发送时，`web/src/app/useVmSend.tsx` 用 `?type=…&accountId=…` 查询目标机的停机意图，仅读生命周期缓存，不枚举账号或探测其他虚拟机，提示「启动并继续」；确认后重新检查绑定，改绑则拒绝。后台任务和重连不触发这个入口。
- 旧网络面板停机确认只读拓扑的 `vmSessions`。旧对端缺此字段时提示可能断开，不报数量；只有明确为 0 才跳过警告。服务端统计虚拟机沙箱驱动持有的主会话和委派租约，包括启动中和空闲未释放的会话；不计本机、浏览器、建沙箱等临时占用。成员 `active` 不区分运行位置，不能用来判断停机影响。多机管理的停机和删除还需检查该机全部租约，存在占用时先提示影响并明确确认强制操作。

## 强制操作的账号快照

`engine/host/vmFleet.ts` 入口校验账号和占用；排空后、停机后、每个账号独占门禁内以及注销前重新读取绑定，逐个删除时对比尚未清理的名单。生产使用 `server.ts` 的 `boundAccounts`，包含隐藏和软删账号。发现变化即停止后续操作，不能回滚已完成的外部删除。发行版注销成功后、移除注册项前才清该 VM 全部客体意图；清理失败保留注册项以便续删。`vmFleet.test.ts` 覆盖排空、停机和整批预检期间新增绑定。

## WSL2 双客体隔离实测

[证据矩阵与复测条件](../../architecture/vm-fleet-evidence.md)。实验 SOCKS5 校验每机、每线路的合成凭据，先在 A 的 1081 端口拒绝认证，再关闭该监听；分阶段检查目标端没有被拒账号的请求，另外四路保持原出口。不要用代理进程关闭代替认证失败测试。

`server/src/egress/fleet.wsl.test.ts` 仅在 Windows 显式设置 `COSYEE_TEST_FLEET=1`、准备好 `COSYEE_ENGINE_VM_ASSET_CACHE/<sha256>/asset` 后运行。`VmRegistry.createTestHome()` 只授权当前进程创建的空临时根，发行版必须为 `cosyee-engine-test-<id>`，不自动装系统组件。`vm.ts` 启动器仅传必要 Windows 变量，客体命令用 `env -i`；不要把宿主 WSLENV 和代理传入客体。停机后串行核验登记、BasePath、engine-owner，再注销并复查；无法确认时保留磁盘。

`fleetLab.ts` 以合成 SQLite 账号经 RuntimePlacement 选择机器及线路，网关外侧放入专用实验 netns，以唯一标识比对代理和观测端。TLS 必须启动客体 openssl 观测端，用源端口关联 SOCKS 隧道；代理 DNS 检查 TUN 返回的 fake IP 与 SOCKS 收到的域名，不等同于直连系统 DNS 或公网 DoH。`fleetLatency.ts` 的 100 次 stdio 单字节往返只测传输。`server/scripts/vm-compat.mjs` 用固定 main 读取当前版 21 组合成数据并复核文件摘要。探针和出口是实验装配，不证明公网、真实登录或七引擎模型请求已通过。WSL2 两发行版不是两个独立内核。

## 安装虚拟机

- 虚拟机卡片经 `api.vmPolicy` / `api.saveVmPolicy` 读写 `/api/vm-policy`，共享 `VmPolicy` / `VmPolicyView`（`shared/src/engine/topology.ts`）。读取失败可重试；空闲时间须为 1–1440 整数分钟，未改动不能保存，保存失败保留输入并显示原因。
- 没有 WSL 组件时 `needs` 为 `wsl`，点安装会以管理员身份运行 `wsl --install --no-distribution`，确认窗口弹在运行 Cosyee 的电脑上。各版本 Windows 的退出码不一致，以装完后 `wsl --status` 是否成功为准。
- 要重启时 `needs` 为 `restart`，时间记在虚拟机目录的 `wsl-restart`，和开机时间比较就知道有没有重启过。程序不会自动重启电脑。
- 完整装好才写 `engine-ready`。发行版在而它不在，页面显示“安装未完成”，可以继续安装。
- `VmHost.ensure({ install: false })` 用于按需启动：发现 `missing` 或缺少 `engine-ready` 时直接抛 `InstallRequired`（`detail.installRequired = true`）且不把状态标为 `fault`（不下载、不导入、不弹管理员确认）；按需启动不首次安装，但已装好且版本旧的仍会照常升级，升级期间状态为 `installing` 以便界面提示。并发 `ensure` 时，后到的 `install: true` 遇先到的 `install: false` 会等其结束，仅在因需要安装或同批等待者取消（`cancelReason === 'waiters'`）失败时再自行发起；先到者 `signal` 取消不影响后到者，最后一个等待者取消时会等底层 `boot()` 真正收尾后再拒绝。
- `VmHost` 每次成功 `boot()` 生成独立运行句柄（`VmRun`）承载保活进程、退避定时器与核查任务，是能否执行命令的唯一依据：启动失败或取消收尾停机失败时不留句柄、只发布 `fault`，后续 `stop()` 会重新核实并停机；外部停机或启动经 `status()` 探测（并发 `status()` 合并为单次 `inspect(signal)`）统一经 `publish()` 同步状态并递增 `publishVersion`，任何早于最新发布版本的旧 `status()` 探测或旧保活核查结果一律丢弃。停机时先结束 `currentRun` 并通知上层，外部启动只发布 `running` 不创建 `currentRun`（`exec`/`spawn` 仍拒）。
- `VmHost` 启停严格串行：`stop()` 递增停机代次、合并并发停机、取消并等待在途 `status()` 探测、在途保活核查（含所有 `settlingChecks`）和在途启动（打 `cancelReason = 'stop'`）全部收尾后才返回；停机期间 `exec`/`spawn` 一律拒绝；`VmHost.drain()` 是必有接口方法，只在服务退出最后调用：先关闭入口，再取消并等待在途探测、启动和保活核查，已经开始的停机等它做完，之后 `status()` 只返回最后状态，`ensure`/`exec`/`spawn` 拒绝，不触发停机；子进程忽略 `kill()` 时 `run()` 有 5 秒兜底上限，结算后解绑监听并忽略迟到输出/错误/取消/超时；停机之前就在等的 `ensure()` 一律以 `CANCELLED` 结束不重试，停机期间到来的 `ensure()` 等停机完成后再启动。`boot()` 在 `inspect(signal)` 及每个会改变虚拟机的步骤前后复查取消；取消不是故障——若本次启动把未运行虚拟机拉起则由收尾自行 `--terminate` 并发布 `stopped`（仅收尾停机失败才发布 `fault`），若启动前已在运行且此前本进程已有健康 `VmRun` 才恢复该句柄（若其间保活已退且无定时器和核查则立刻补查），否则结束句柄仅发布状态且不停机。
- `VmHost.stop()` 不区分由谁启动：先经 `inspect()` 核实归属，在运行就关并发布 `stopped`；核实或停机失败则抛错、状态不变，再次调用会重新核实。
- `hold(run)` 保活进程在非主动关闭时退出会触发 `inspect(signal)`：仅当明确返回非 `running` 且 `publishVersion` 未变时才结束该运行并发布 `stopped`（按异常退出处理）；`inspect()` 抛错或仍在运行时保留该运行与 `running` 状态并按指数退避（上限 30 秒）再次 `inspect()` 核实，确认仍在运行后才重建保活，避免在状态不明或已停机时盲目拉起保活进程。`publish` / `publishStatus` 隔离单个监听者异常。
- `VmLifecycle` 区分“在运行”与“本进程已 `ensure()` 准备好”：认领到的虚拟机未 `ensure()` 前 `acquire(start: false)` 抛 `vm_not_running`、`acquire(start: true)` 先走 `ensure({ install: false })`；空闲或手动停机失败后若仍在运行且无占用会重新计时；已中止的启动不接新等待者；手动 `stop()` 会取消此前等待中的 `acquire`，之后新来的请求等关完再重启；策略读盘（`policyLoad`）与虚拟机探测（`vmProbe`）分离，`policyLoaded` 完成前不启动空闲关闭计时器（仅记录 `idleSince`），`shutdown()` 不等待 `policyLoad`；`setPolicy()` 先等初始 `policyLoad` 读完再按序串行合并写盘，写盘失败保持内存原值并抛错且不阻塞后续修改；用单一 `needsStop` 标记未覆盖的启动/运行（`vmProbe` 发现 `running` 立即置真，仅在 `vm.stop()` 成功后置假），`runStop()` 成功后活跃/故障状态收敛为 `stopped`（保留 `missing`/`unsupported`），`vm.stop()` 抛错则不改状态并原样抛出；`shutdown()` 在 `needsStop` 或活跃状态时走一次停机并调用 `vm.drain()`（`start()`/`stop()`/`shutdown()` 交错时 `beforeStop` 只执行一次），任一回调抛错仍执行 `unsubVm` 并将错误抛给调用方；`start()` 仅在按需启动因 `InstallRequired` 失败时用 `install: true` 重试。
- `TopologyStore` 对 `engine-vm.json` 的读改写按规范路径在模块级串行化，保留已有未知字段，只有文件不存在才用默认值，单个字段非法只回落该字段；文件损坏或读不出时抛 `VmPolicyReadError`：不覆盖原文件、拒绝保存、暂停空闲关闭，`GET /api/vm-policy` 返回 503 和原因，每次 GET 重新读盘，读出后恢复计时；单次写入失败不阻塞后续写入。
- 虚拟机的启动、关闭与 7 类占用（`session`/`delegate`/`background`/`login`/`browser`/`node-test`/`account-test`）全部经 `VmLifecycle` 统一接线（旧 `borrow()` 已移除），业务代码不再直接调用 `vm.ensure()` 或 `vm.stop()`：`start: true` 占用按需启动并刷新空闲计时起点；`start: false` 后台读取（如额度、模型列表）全程经 `Placement.withDriver({ startVm: false })` → `NamespaceNetworks.ensure` → `vmGateways.create` → `openSandbox` 透传，不启动虚拟机也不重置空闲起点（读取建沙箱期间若有真实发送加入则补一次活动占用，以发送释放时刻重置空闲）；`NamespaceNetworks` 的定时核验、失败重试和切换节点后的恢复同样按 `startVm: false` 执行；出口处于 `applying` 时 `prepare()` 会加入正在进行的建立并等同一次结果（正在切换节点则照旧阻断），真实使用加入后台建立时先经 `GatewayDriver.hold()` 占住虚拟机再等（没运行就启动，等待期间空闲到点不停机），那次因虚拟机没运行而没建成就再建一次；只有取占用能启动虚拟机，重建按 `startVm: false` 执行，所以等待期间手动停机后真实使用直接报错，不会把虚拟机重新拉起；`publishStatus` 遇到 `fault`（如探测失败）保留活跃占用不清空，仅 `stopped`/`missing`/`unsupported` 清空；服务退出由 `processPlacement.ts` 的 `closePlacement()` 以单份 20 秒总时限统一收尾拓扑与虚拟机，收尾伊始调用 `VmLifecycle.beginShutdown()` 取消在途按需启动，超时或出错只记日志并照常释放锁。

## 出口规则
- `RuntimePlacement.withDriver` 只提供驱动、账号和路径。虚拟机后台请求走 [vmFetch / vmProbe](vm-delegates.md)，不借用可按需启动的会话请求。

- 本机账号走本机网络，虚拟机账号没有绑定时不能联网。绑定后没有节点、网关故障或配置读不出来时一律断网，不回落直连。
- 主动停止虚拟机时（`TopologyService` 主动停机或 `beginIntentionalStop()`），`NamespaceNetworks.reset('idle')` 作废旧 netns、网关和浏览器租约并让出口回到 `idle`，下次 `prepare`/`ensure` 重新建立并核验，核验失败照旧阻断；`missing` 和未经过主动停机的异常 `stopped` 仍标 `fault`。
- 每个 Namespace 是独立的 Linux netns，只有 lo 和 TUN，由专属的 mihomo v1.19.35 接管（gVisor 栈，MTU 1500，不让它自动改路由）。网关退出即断网。
- 节点自己的域名用虚拟机的系统 DNS 解析，业务域名一律经节点解析。REALITY 节点在 `gatewayConfig()` 里补 `support-x25519mlkem768`，新版 Xray 没有它就拒绝握手。
- 共用一份登录态的成员必须绑同一出口，改一个会连带其余的。

## 变更流程

服务根目录的 `network-lines.json` 存全局线路，各机 `network-topology.json` 只存分组和绑定。各文件独立版本、写锁和原子替换。`vmFleet.ts` 启动时用 `lineStore.ts` 先备份旧拓扑到同目录 `.before-lines` 后缀，再提交全局库，最后逐台改写引用；中断可重跑，任何源损坏都不能当成空配置。

1. **预览**：返回受影响的会话和浏览器，标明要停止（`stop`）还是重连（`reconnect`），并给一次性令牌。令牌 120 秒有效，最多同时保留 8 个。订阅只在预览时下载，应用时用预览的结果。
2. **应用**：先准备好新配置文件，再逐个独占要停止的账号（`AccountGate.exclusive`），然后停浏览器、切网络、迁移 Kiro 凭据，最后原子替换配置。
3. **冲突**：返回 409 和最新视图。只有影响范围变了才附新的影响和令牌，可直接重新确认；版本过期或令牌失效要重新预览。

换绑或解绑要等占用该账号的会话真正退出后才生效，等待期间新会话排队。排空、切网或迁移中任何一步失败，配置文件不替换，原绑定不变。

账号首次绑定后，公开操作不能再换线、解绑或经分组间接换线（`ACCOUNT_ROUTE_FIXED`）。原线路已删除或订阅过期时可通过同机重登重选。登录提交、回滚和账号删除走内部快照校验。浏览器不受固定规则限制。

给账号选节点用 `assign`，由服务端决定分组：当前组已经在用这个节点就不动；否则并入最早在用它的组；都没有就新建 `auto-` 开头的组。搬空的 `auto-` 组自动删除，手工建的保留。绝不直接改原组的节点，那会带走同组的其他账号。

## 节点与订阅

- 支持 Clash YAML、socks5 链接和 base64 订阅。下载不跟随跳转，15 秒超时，正文最多 4 MiB，最多 4096 个节点。
- `NamespaceNetworks` 在启用出口时按最近的订阅期限安排一个定时器，超长时限分段等待。到期关闭正式、浏览器及临时登录网关，保留绑定，拒绝新连接；无期限节点不受影响。配置切换导致重排定时器时，先停掉已过期的出口再安排下一次。刷新订阅按可用性差异重建出口，停机或关闭撤销定时器。
- `lines.ts` 的 `/api/engine/lines` 聚合各机占用；在用删除返回 409 和 `usedBy`，强删保留引用、阻断并标明「线路已删除」。刷新消失的在用节点保留密钥并标 `stale`。提交前各机 `network.switch` 先暂停受影响出口，发布后重建，不换线。
- `region.ts` 从名称识别国家；测速仅租用运行中的实例和独立临时 netns，不自动启动。实测国家覆盖名称推断。
- 旧代理配置只读导入，不改也不删原文件。这里不能构造旧的 `SubscriptionSecrets`，它会迁移并删除原文件。
- 发给页面的数据不含节点密钥和订阅地址。名称里出现凭据片段时只把片段换成 `***`；太短的片段不处理，免得误伤普通名称。

## Kiro

- 仅有本机 Kiro 账号时才自动安装或启动 kiro.rs；无账号也可手动安装、启停和重启。`resolveLocalKiroEndpoint` 拒绝隔离账号。虚拟机账号单独登录；网络变更不移动凭据。共享登录态的成员按 `loginId` 联动。

## 改哪里

| 要改的 | 文件（`server/src/egress/`） |
|---|---|
| 预览、应用、接口、降级白名单 | `topology.ts` |
| 虚拟机安装与状态 | `../vm/vm.ts` |
| 虚拟机启停、占用与空闲策略 | `../vm/lifecycle.ts` |
| 各种变更怎么合成新配置 | `changes.ts` |
| 配置读写与锁、虚拟机策略持久化 | `store.ts`、`lock.ts` |
| 节点、订阅解析和脱敏 | `nodes.ts`、`subscription.ts` |
| netns、网关、浏览器出口 | `network.ts`、`gateway.ts` |
| Kiro 本机端点 | `../engine/host/kiro.ts` |

排空语义的测试在 `topology.test.ts`（用真实 `RuntimeGate`）。真实虚拟机网络只有 `*.wsl.*.test.ts` 覆盖，默认不跑。
