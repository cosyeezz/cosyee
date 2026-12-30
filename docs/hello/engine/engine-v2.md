---
paths:
  - server/src/engine/runtime/contextFork.ts
  - server/src/engine/runtime/forkProgress.ts
  - server/src/engine/shared/mainCompactPolicy.ts
  - server/src/claude/compactAdvisor.ts
  - server/src/session/coordinator/notesSchedule.ts
  - server/src/session/coordinator/notesSettlement.ts
  - server/src/session/coordinator/notesFork.ts
  - server/src/session/coordinator/notesForkRegistry.ts
  - server/src/usageService/forkMeter.ts
  - shared/src/engine/contract.ts
  - shared/src/engine/topology.ts
  - server/src/engine/contract.ts
  - server/src/engine/adapters/
  - server/src/capabilities/
  - server/src/decisionEngine/
  - server/src/engine/host/piPlacement.ts
  - server/src/engine/host/piLaunch.ts
  - server/src/engine/host/bindLocalDelegates.ts
  - server/src/engine/host/appTools.ts
  - server/src/engine/host/appToolsDelegate.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/tools/
  - shared/src/engine/tooling.ts
  - shared/src/engine/capabilities.ts
  - server/src/engine/resources/
  - server/src/engine/defaultInventory.ts
  - server/src/engine/runtime/
  - server/src/engine/conformance/
  - server/src/engine/consumers/bridge.ts
  - server/src/egress/topology.ts
  - server/src/engine/host/kiro.ts
  - server/src/egress/network.ts
  - server/src/egress/gateway.ts
  - server/src/egress/subscription.ts
  - server/src/browser/vm/network.ts
  - server/src/browser/vm/entry.ts
  - server/src/accounts/isolated.ts
  - server/scripts/picker-try.ts
  - server/scripts/searchTiming.ts
  - server/scripts/searchTiming.test.ts
  - server/src/vm/install.ts
  - engine-host/
  - server/src/engine/host/processPlacement.ts
  - server/src/engine/host/virtualPlacement.ts
  - server/src/vm/runtimeBridge.ts
  - server/src/vm/engineHost.ts
  - server/src/vm/assets.ts
  - server/src/vm/image.ts
  - server/src/vm/vm.ts
  - server/src/vm/macRuntime.ts
  - server/src/vm/sandbox.ts
  - docs/engine-v2/contract-notes.md
---

## 概要

主会话压缩：mainCompactPolicy 统一提醒阶梯、交接阈值与压后重新触发策略，CompactAdvisor 消费提醒策略。纪要调度见 notesSchedule，结算见 notesSettlement；屏障等待者取消不等于后台任务取消。

后台独立分叉（内部端口，未启用）：createNotesFork 按 S1 独占登记；contextFork 仅接受同点隔离发送，动作帧立即拒绝。默认正文前/后空闲分别为 300/120 秒，正文增长或可信非空思考增量可续期，不能延长 600 秒硬截止。只传 timeoutMs 沿用旧单窗口，思考不续期。超时或取消返回受限部分输出，不作候选；迟到用量经 forkMeter 核验原登记与实际请求键，修正不重计。缺发送前隔离或持久证明时禁用。

- 服务外手工脚本在 `server/scripts/`：`picker-try.ts` 调原生选择框，`searchTiming.ts` 由调用方注入 runner 对比宿主与虚拟机的 Git、rg 耗时。`searchTiming.test.ts` 只用假 runner；三者不在服务端 tsconfig 覆盖范围。

- WSL2 首次安装只在 `createVmHost().ensure()` 时触发。`assets.ts` 通过宿主全局代理调度器下载固定版本，校验后发布到 `<disk>/<sha256>/asset`；`image.ts` 用 Node 流式替换固定 Ubuntu 镜像里的 WSL 配置，不需要宿主 Python。重试先核对注册表位置和 engine-owner，不自动删除残留磁盘。旧发行版单独检查并补装 mihomo，不重装系统。独立与桌面包都带两个 worker、engine-host 客体文件和可用的 `secure-pipe.node`，打包缺少 `secure-pipe.node` 直接失败（`server/scripts/bundle.mjs`、`desktop/scripts/build.mjs`）。
- `shared/src/engine/contract.ts` 与 `server/src/engine/contract.ts` 是 engine-v2 第一/二/三层契约；第 1 步只增可选字段和方法，不改既有调用形状。`REQUIRED_CAPS` 必须声明，暂不支持可用 `disabledReason` 标注并由接口测试跳过。
- 运行时 Session 对 `meta.auto` 的消息（定时任务）仅在 Claude 引擎的计划模式下临时关驱动计划模式（`autoTurn`），本轮公开状态 `settings.permissionMode` 显示 `auto`，回合结束、失败或驱动退出时恢复 `plan`；运行时记录临时 `settings` 事件序号，宿主据此只触发不落盘的 `onTemporaryMode` 而不调 `hooks.onMode`、不改写保存配置。`plan.set` 开计划被忽略、关计划需等驱动确认后再清标志并转为正式 `auto`（失败则保留标志待恢复）。不用切换时不多让出一次异步，保持“最后检查到 prompt 不让出”。
- `ToolPolicy.unattended` 由解析器写入最终策略；工具顺序为 only → unattended 移除 ask/plan（不受 locked 豁免）→ locked → disable/disableCategories；`EffectiveToolPolicy = ToolPolicy`。
- `ResolvedResources.disabledSkills` 列出最终 off 的 Skill（不含在 skills 中），进入资源 revision；Claude `launch` 把 skills 与 disabledSkills 合并为 `settings.skillOverrides`，普通、压缩、恢复进程共用，测试见 `claude/driver.test.ts`。
- WebSocket `subscribe` 支持 `after?: {epoch, seq}`；会话事件/快照帧可选带 `epoch?`/`seq?`，`BridgeMsg = ServerMsg`；桥仍兼容旧顶层 `epoch/seq`。`ServerMsg` 增加整份 `engine.topology` 帧。
- `ResourceResolver.mcp` 提供时 `engine.mcp()` 优先调用并传 `(request, seen)`，否则回退 `seen?.mcp ?? []`；`skillContent` 的安全判断在宿主，model 只能读 on，user 可点名普通/手动项。
- `EngineSessionInfo.resources` 缺省表示旧/未知，`{}` 表示显式空覆盖；冷列表、会话信息和持久化都保留两者区别。
- 浏览器网络/沙箱在契约中为可选 `attachBrowser`、`openBrowser`，`browser/vm/network.ts` 的本地接口用 `NonNullable` 要求实现必填；I 组已生产实现 `NamespaceNetworks.attachBrowser`（`server/src/egress/network.ts`、`gateway.ts`）：只在浏览器身份 netns 建 TUN 并挂到所属 Namespace 网关，核验 IPv6 关闭、只有 lo+TUN、唯一默认路由经 TUN，任何失败报可重试 `EGRESS_BLOCKED`、绝不回退直连，随 Namespace 停止/切换/重置/关闭联动；`openBrowser` 已完成（提交 55b91f8e，补测试待复验）。Kiro 地址类型统一为契约的 `KiroEndpoint`/`KiroEndpoints`；kirocli 局部命名 `KiroAccess`/`KiroAccessProvider`。
- 账号门面按 `AccountAdapter.vmLogin` 声明启动临时登录沙箱（见 `accounts/facade-login.md`），不要求存在正式账号。`EngineAdapter.login(accountId,{signal,mode})` 是引擎侧已有账号的登录能力。Claude 走 `AccountSites.login` 并拒绝任何 `mode`。Codex 和 Agy 通过共用适配器声明并实现 `login`，调用 `spawnLogin` 时分别默认使用 `chatgpt` 和 `agy` 模式。两者均需注入 `HostOptions.placement`，缺省时调用 `login` 报 `UNSUPPORTED`。Codex 的三种登录均支持本机和 VM。虚拟机账号只挂载隔离目录；`deviceAuth` 在虚拟机打开登录页，`apiKey` 不开浏览器，`chatgpt` 在本机打开授权页、经 `Placement.forwardLogin` 申请 1455 回环转发，进程退出、取消或启动失败都会释放。Pi、CodeBuddy、DSH 和 Kiro CLI 共用的 ACP 适配器仅在注入 `login` 函数时才声明并暴露该能力。
- `server/src/engine/runtime/loginForward.ts` 的 `forwardLogin(link,port,onStop?)` 是唯一宿主回传实现。正式账号由 `RuntimePlacement.forwardLogin` 校验位置并持有租约；临时登录直接使用本次沙箱 Link。`withLoginForward` 绑定进程退出、启动失败和取消，临时登记在协议结束、超时或服务关停时撤销，Link 关闭也独立释放。宿主只在 `127.0.0.1:<port>` 监听，经 Link `vm.login` 流转发到沙箱同号端口；直连放置为空操作；端口占用报 `CONFLICT`、端口非法报 `INVALID_ARGUMENT`、出口或沙箱不可用报 `EGRESS_BLOCKED`；释放幂等，随 `releaseAccount`/`release` 联动关闭。沙箱侧 `engine-host/ports.ts` 的 `serveLogin` 用端口白名单（默认只放行 1455），最多 64 个并发连接、300 秒空闲超时。不放宽白名单：DeepSeek 虚拟机网页登录与 Codex 共用固定回调端口 1455，本机网页登录仍用动态端口，临时沙箱拒绝未授权动态回传。`vm.loopback` 是客体访问宿主，方向相反。
- 虚拟机发行版名默认 `cosyee-engine-v2`，整机唯一；同机再开一份服务要用 `COSYEE_ENGINE_VM_NAME` 换名（`server/src/engine/host/virtualPlacement.ts`），否则两份服务争用同一台。`server/src/vm/vm.ts` 开机后用 `hold()` 挂一个 `cat` 占位进程，否则 WSL 空闲约 15 秒就自动关机；停止虚拟机或服务退出时关掉它的 stdin。
- `engine-host` 已纳入 server 的 typecheck（`server/tsconfig.json` 的 include 增加 `../engine-host`），新增 `engine-host/drivers.ts` 与 `build.ts`；`npm run build:engine-host` 输出到 `server/dist/engine-host`，server 的 `predev` 会自动构建；独立服务端包（`server/scripts/bundle.mjs`）和桌面包（`desktop/scripts/build.mjs`）都会产出 `engine-host/`。`engine-host/bundle.ts` 的 `dependencies()` 改为白名单校验（独立白名单见 `engine-host/allowlist.ts`），除 `engine-host/`、`server/src/engine/{adapters,shared,transport,resources}/`、`shared/src/` 外，仅允许白名单列出的引擎单文件（`HOST_BUNDLE_ALLOWED_ENGINE_FILES`）、`server/src/` 文件（`HOST_BUNDLE_ALLOWED_SERVER_FILES`）、Node 内置模块与外部包（`ws` 打包入内，`bufferutil`/`utf-8-validate` 为可选外部依赖），禁止 `engine/host/`、`engine/consumers/` 与存储模块进入宿主包，越界时标明引入方，未再使用的白名单条目由 `server/src/vm/engine-host.test.ts` 报错。`server/src/vm/engineHost.ts` 的 `locateEngineHost` 先找打包态（`server.mjs` 同目录的 `engine-host/`），再找开发态（`server/dist/engine-host/`），都找不到报 `ENGINE_UNAVAILABLE`；`openSandbox` 未传 `bundle` 时自动定位。
- Agy（C）适配器已落地自定义 Agent 显式工具白名单（主 9/委派 5/无人值守去 `ask_question`，策略哈希 Agent 文件只增不删）、恢复策略不一致时摘要迁移、手动压缩宿主摘要+换新原生会话、同会话 `usage_update.used` 回落 ≥50% 发 `compaction`（`trigger:'auto'`）观测、`--log-file` 回退/unknown component 终止、外部 MCP 整服裁剪规则和 `Bridge.elicit` 按 5.10 节映射；方案与限制见 `docs/engine-v2/wiring/C.md`，证据见 `docs/engine-v2/wiring/agy-acp-evidence.md`。
- 七驱动与陌生引擎（7+1）共用测试注册中心，`cross-engine-smoke.test.ts` 核对账号、站点目录、会话查询与注销隔离。2026-12-19 自测五项变异均命中。假 CLI 和协议替身仅验证契约，四种运行位置仍待端到端验证，见 `docs/engine-v2/wiring/step2-engine-matrix.md`。
- 持久会话开轮（`runtime/session.ts`，候选待验）：事务提交后才撤旧待答、发布 `turn.start`、更新队列并发布用户消息。驱动上报时首步 `store.start` 失败可重报同一回执。消息已受理后，后续写入或提交失败则暂停自动投递，不重发已受理消息。
- 暂扣队列（held-B，已独验）：队首暂扣会阻塞后续消息，可撤回。压缩期间未受理的消息只存内存，受理后才入队。只有用户发送（含来源缺省）才放行 `restart`，`compact` 由压缩流程放行。冷恢复只认原加载的暂扣对象，宿主须重新核准整队。有中断时合批，待在途记录清除后再恢复。仅同句柄中断续接可携带旧计划待答快照，须重验快照对象和中断回合身份，匹配的新开轮事务提交后才清除旧卡。有待答时，普通订阅和冷启动均不自动恢复。开轮确认后，恢复资格按队列版本传给原队尾。重入改队即失效，同号替换和新增暂扣项均不继承。持久会话直发已受理但尚未开轮时，可见队列不含 `active`，持久登记仍在，断电后可能重投，待凭证核验。
- [启动取消](../../engine-v2/wiring/step2-held-c.md)（本地开发自测通过，`3207c7c7` 独验合格，含观察项）。停止可在串行排队前取消启动及 `gate` 等待。恢复交付进入 `driver.start` 后，宿主关停或移除会等本代启动（限 15 分钟），账号排空仍可取消。提交前失效、超时或驱动拒绝仍报错。提交后若 `idle/changed` 同步触发退出，仅重验准入的 `send(ready)`、`resumeQueue`、`resumeInterrupted` 返回未投递，普通 `start` 仍报错。`stop` 拒绝即报首错，退出通知被拒仍保留占用。排空重试须清理完成、退出全部确认并等本代归还才放行，清理等退出无硬超时。单租户取消不影响 Codex 共享池。独验未捕获 `release-no-exit`，JI 已补 Session 用例，待主验复查同一变异。六场景按现行判据通过，启动和热发送仍触用户原双线。真实 CLI、进程退出、账号、VM 和跨机未验。Receipt 须直测启动超时后关库重开，核对多条同文异 ID 消息的内容、顺序、身份及无重复投递，下一 Claude 协议假 CLI 节点复验。另须直测 `resumeInterrupted` 与关停并发不丢不重、未受理直发明确失败。已受理未开轮时断电仍可能重投。
- [操作身份](../../engine-v2/wiring/step2-journal-identity.md)（JI，开发自测通过，待独验，未切生产）。仅为 `stops` 和 `quota_journals` 用旁表记录身份，保留旧 SQL。即使同一毫秒重写相同值，旧快照也不能改写、撤销、回滚或代新操作发通知。旧记录的空身份只匹配空身份，条件写成功后取新快照。隔离自测通过新版写、父版读写、新版再读，不代表整应用可回退。性能仅由主验测，含父版程序写新旧库。
- [恢复提示测试时钟](../../engine-v2/wiring/step2-recovery-clock.md)（开发自测通过，待独验）。仅修正工具执行中停机后补核实提示的用例。假时钟可能越过真实启动 I/O，改为依次等待 `advance(0)` 和 `advance(1_000)` 各批任务完成，保留原顺序断言。未改生产计时，未判定生产漏恢复。
- [投递预留与确认](../../engine-v2/wiring/step2-delivery-receipts.md)（待验收）。仅在持久消息即将发出时临时启用 `FULL`，开轮与投递确认在同一事务中提交。失联时保留原消息，不自动重投，只能在原绑定下手动重发。启动时若换号冲突，账号和队列都保留，当前需重新打开服务，后续另验能否安全重取。生产仍用旧 Manager。新旧程序同库但 Store 隔离，回退前须处理完待发和未确认消息，旧版仍可能重投。
- [批量到期重试分片让出事件循环](../../engine-v2/wiring/step2-retry-poll-batch.md)（待验）。大批到期按身份快照分片处理；21 文件 492 项和类型检查通过，万条并发停顿待独验。
- [退出确认后安全重取会话，防止旧连接覆盖新绑定](../../engine-v2/wiring/step2-safe-reacquire.md)（待验）。两条连接并发重取共用一个新句柄，旧句柄拒写，外部换号不回退。sra-adj03 共 31 文件 796 例，795 过、1 败、0 跳过，server tsc 退出 0。安全重取原 30 文件 767 例全过，新增核对 lastActive 的 29 例有 1 例继承投递预留多解析会话 JSON 的回归（第 427 行），下一提交单独修复，未计通过。
- [显示未确认投递并保留迟到回执，关闭会话跳过本轮重试，预留仅取绑定字段](../../engine-v2/wiring/step2-receipt-retry-closure.md)（待验）。原 lastActive 性能断言保留。开发定向 la-adj01 共31文件800/800，含四个新增用例与未改的 lastActive 全文件，0 败 0 跳；server tsc 退出码 0，错误 0。联合全量与主验待核。
- [用 Claude 协议替身验证投递恢复、启动取消与真实退出](../../engine-v2/wiring/step2-claude-delivery-chain.md)（待独验）。覆盖忙时撤回、冷队列超时恢复、订阅关停接管与取消启动后迟退。cchain-adj04 定向 4/4，0 败 0 跳；server tsc 退出 0。未接真实 CLI 或账号。
- [同轮消息 ID 不匹配后明确拒收，投递仍保持未决](../../engine-v2/wiring/step2-mismatched-rejection.md)（待独验）。错误 ID 不确认投递，也不开轮。后续明确拒收不撤销预留，重开后不自动重投或越过队首。仅新增回归测试。mm01-adj01 定向 6 文件 130/130，0 败 0 跳；server tsc 退出 0。
- [回退时防止旧会话覆盖新绑定](../../engine-v2/wiring/step2-rewind-bound-write.md)（待独验）。双连接两例：等待驱动期间换号则拒写且不裁历史，仅更新非绑定字段则保留更新并完成回退。rw01-adj01 定向 12 文件 203/203，0 败 0 跳；server tsc 退出 0。
- 已消费插话（候选待验）：保存失败仍出队并显示一次，提示「插话已发送，但保存失败，稍后将补存。」`unsavedSteers` 仅存于内存，回合结束、下次启动和关闭时尝试补存。若持续失败，会话重建后未确认的输入仍可能重复投递。
- 退出补存（`runtime/session.ts`）：普通退出先隔离旧驱动、归还占用，再分阶段保存和发布。已 `stale` 的待答保留原引用，不重复发布。拒写时 `pendingExit` 在本实例保留原错误、`hostClosing` 和保存进度，不提前发 `closed`，仅显式启动或关闭时重试，不跨重建。`live.close()` 拒绝本身不代表已退出。
- 一致性测试夹具在 afterEach 释放；动态 `ctx.skip()` 跳过 afterEach 时由 afterAll 兜底，`skip-cleanup.test.ts` 验证临时目录清理。

## Mac 沙箱授权与换代（底层接口，未启用生产入口）

- 每个工作盘只建一个 `createMacRuntime`。先 `await runtime.acquire(plan, signal)`，再打开沙箱；`createSandboxHost` 的 `macMounts` 返回当前启动计划，`macGeneration`、`holdMacGeneration`、`onMacCleanupUncertain` 直接传同一 runtime 的同名函数。代际是每次启动新建的字符串，不是磁盘 ID 或授权 revision。缺失同步持有接口时 Mac 沙箱拒绝打开。
- 首次打开在 `vmUse.acquire` 之前同步持有本代，缓存命中不重复持有。外层租约 release 不能代替清理；先 `await sandbox.drainMacMounts(next)`，其余未撤销句柄也需关闭，再释放租约、显式 stop 和重建。未结算时 stop 报 CONFLICT，不要另建协调器绕过。
- 清理等待进程停止、动态挂载队列和所有宿主授权关闭。撤销或关闭起 30 秒超时、宿主 isolate 抛错或授权回收失败时，先同步封锁本代再报告 cleanupUncertain。通知不承担持有职责。迟到成功、重复排空或 VM 退出都不能解锁；须独立确认宿主授权已回收和旧 VM 已退出，再重建协调器和沙箱。回归见 `macSandbox.test.ts`、`macRuntime.test.ts`。

## 虚拟机里的 Claude

- 安装：版本固定在 `engine/host/virtualPlacement.ts` 的常量（现为 2.1.357），取 npm 平台包 `@anthropic-ai/claude-code-linux-x64` 里的原生程序，按 sha512 校验。入口包 `@anthropic-ai/claude-code` 在虚拟机里是占位脚本，不能用。下载在账号自己的网络命名空间里进行，节点不通就报错，不改走虚拟机默认网络。升级时版本和校验值要一起改。
- 账号：选择虚拟机的新 Claude 账号放在 `engine-isolated/accounts/claude/<id>`，由 `accounts/isolated.ts` 判断。凭据在沙箱里挂到 `/storage`；`/home/self/.claude` 是临时目录，沙箱关闭就没了。本机已有的 Claude 账号、CodeBuddy 和 Kiro 桥接账号一律拒绝。
- 登录顺序：加号只登记，不起进程；在「虚拟机与网络」选好节点；再点重新登录。登录命令在虚拟机里跑，界面拿到的是本实例的 `/api/accounts/login/<loginId>/open`。必须用「Claude 登录 · 账号名」这个浏览器身份打开，用其他身份返回 409 并提示该选哪个。真正的登录地址不下发给界面，也不写日志。
- 首次打开虚拟机浏览器要下载运行环境，实测约 4 分钟。登录页可能出现人机验证，只能由用户本人完成。
- 资源：不带入本机用户级设置、插件和 MCP，项目 `.mcp.json` 也不带入。
- 出口核验：网关进程退出立即断网；单次核验超时不断网，连续三次失败才断。下载占满带宽时核验会超时，按一次失败就断网会让安装必定失败。
- 报错：安装失败显示「沙箱或网络出口不可用：虚拟机 CLI 安装或校验失败」，只显示前半句才是出口问题。原因只取自引擎错误，普通异常可能带路径或地址，不外露。
- 换节点会重建出口，进行中的请求会中断重试；同一会话可以接着用，重启服务后也可以续发。
- 本机旁路：独立账号的任何本机启动和本机请求都拒绝，总闸在 `claude/bin.ts` 的 `claudeEnv`、`apiFlagEnv`，报 `ACCOUNT_UNAVAILABLE`。新增会用到 Claude 账号目录的本机入口时，先用 `isIsolatedDir` 判断。
- 额度、模型列表和连通性测试只走虚拟机，未绑节点或虚拟机没运行就留空或报原因，不回落本机。定时采集只在出口已是 `ok` 时进行，不为它启动虚拟机；取不到不记为采集失败。
- 虚拟机账号不支持重置探测，API 账号手动填写模型。CodeBuddy 桥接只走本机。
- 两处账号同时展示。委派、默认和换号排除未选位置的账号；虚拟机账号不看本机是否安装 CLI。显式委派目录按目标账号校验，存本机路径，运行时映射为客体路径；只读会话不可再叠加可写挂载。
- 本机账号不受虚拟机故障影响；虚拟机账号不得回落本机。`accounts/index.ts` 的 `noHost` 仍检查隔离目录。

## 踩坑

- Pi 档位校验按模型声明过滤不支持值。重试写入须比对等待记录身份，清除须使用写入后返回的身份。权威目录热重试的两次绑定复核须分开保留。

- 主会话由 Manager 装配引擎宿主，恢复、重试、排空由 session/coordinator 负责。引擎会话订阅直接使用 events；HTTP 路由只依赖注册表的 machine、list、get、session。

- 闲置顾问通过 Session.send 投递，重试启动后要复核时间窗口、会话绑定和宿主状态。回归覆盖 startFor 的 retry 分支，主入口装配另验。

- CompactFlow 是独立压缩消费者，尚未接入生产。应用模式下 Pi 与 Codex 不继承 Claude 用户或项目 MCP，Claude 项目文件按账号批准项读取；旧配置兼容路径另测。

- windowsProcess 和 windowsJob 提供 Windows 进程托管工厂，原生绑定需专项开启验证。

- windowsCli 和 windowsCommand 校验 Windows 直连命令。usageLedger 仅供隔离接线，开轮回滚不发布 turn.start，缺轮的用量不入账。启用前需确定唯一计量方。

- ManagerOptions.capabilities 是显式注入的本地 Pi 能力服务，需要可信账号代次和登录状态。只允许当前绑定项目、账号与进程访问，切换时只接收已绑定的新目标。旧进程退出只关闭旧能力会话。此处没有启用生产入口或 V2 主会话。

- Trash.purge 支持宿主在整组路径核验后统一检查会话归属。等待期间有任务启动时拒绝清理，结束时释放组保护。正式装配仍需提供 preparePurge，未注入时保留旧入口行为。

- V2MainEngine.waitingDetail(true) 可在交接检查时读取活动轮的队列与后台计数，不触发等待事件。默认查询仍只在等待期间返回详情。该接口本身不执行交接或排空。

- piPlacement 在发现和启动时各读取当时的 Pi 账号列表。被禁用、不可见、登录中或凭据无效时不得启动。piEnvironment 校验会话归属、目录和启动命令，模型探测使用进程内标记。server.ts 已按 V2 开关装配。assemble.ts 在账号门控内认领旧 Pi 主会话：绝对路径限旧历史目录，裸编号按应用会话文件定位，核对会话头后独占发布副本。旧绑定和原文件留给回退。顾问与压缩后决策提醒由 Manager.buildDual 走 addPendingNote。

- Pi 桥接用启动时账号目录绑定工具作用域。tools/list 即使没有托管工具也声明 policyVersion 1，登记与活动工具确认分开。断连时撤销旧目录和在途调用，不能用登记结果推断模型可见。

- bindLocalDelegates 按账号代次更新各委派后端，注销后旧句柄失效。账号表只在收到 registry 的 `accounts` 事件时刷新，适配器必须传 `watchAccounts`，否则新加的账号要重启才能用于委派。Claude 由 `AccountService.onClaudeAccountsChanged` 触发，只在账号增删、登录状态和启停变化时通知；额度采样不触发，因为刷新会先把旧句柄标为失效。停止请求按原消息和轮次定位，只有撤回成功或观察到终态才能确认结果。DelegateJobs.list 仅在本代任务已停止时返回 stopEvidence，completed 表示停止信号未能阻止完成。未收到证据不能推定中断。原委派列表按 toolUseId 显示停止证据，任务只有宿主停止状态时显示宿主已停止等待。server.ts 在账号就绪后调用 bindLocalDelegates。通用后端按旧 Codex 首包 120 秒、无输出 10 分钟和 Pi 无活动 15 分钟计时；工具停滞放宽到 30 分钟，待答、审批和压缩期间暂停。

- 无会话默认清单 `defaultInventory.ts` 只消费宿主已授权的工作空间、静态定义、有效限制和明确配置的默认账号，不使用活跃会话。工具按静态策略过滤，模型可见性未知；技能在扫描前限定为已授权项目与显式可信插件，不用会读取用户全局目录去重的 `scanSkills`，缺插件仍列项目项；Claude 项目 MCP 仍需对应账号批准。不得用此入口兜底失效会话。
- 默认清单的宿主组装在 `host/defaultInventory.ts`，`consumers/routes.ts` 在取惰性 registry 之前分流，查看清单不会启动引擎。只接受无 `sessionId` 的 GET，带 `accountId`、缺少或重复 `cwd` 返回 400，不在工作空间列表返回 403，工作空间目录缺失返回 400，`machine` 省略或为 `local` 才支持；指定非本机或引擎未在 `MAIN_ENGINE_IDS` 登记返回 422。当前登记的是 `claude、agy、codex、pi、codebuddy、dsh、kirocli`。工作空间路径经过目录链接时，工具清单照常返回（不读该目录），技能和 MCP 返回 400 并说明原因，不跟随链接。
- 默认清单的 Claude 账号只读原始的 `accounts.active`，空值表示内置默认账号。不能用会回退的 `activeId()`；账号不存在、停用、隐藏或目录缺失时 MCP 为空，不换账号，因此可能与新会话实际回退到的账号短暂不一致。
- 默认清单只反映全局停用项。不读按账号和项目保存的能力服务技能设置，不列隐私库工具，也不判断 CodeBuddy 网关账号的网页搜索限制。核心锁定工具和委派不受停用设置影响。MCP 只合并名称和来源，配置文件经 `guardedBytes` 读取，不查 PATH。
- 应用资源解析器在 resources/application.ts，Codex 和 Pi 不读取 Claude 账号或项目 MCP。宿主不注入五项 Agent 工具，委派由 `delegate` 系列工具交给 `DelegateJobs`。当前模块不接管持久队列。

- 能力目录先授权再发现，点名只认可信本机用户当轮输入。关键词生成与决策分别授权，关键词运行器缺账号类型、代次或当前性证明时禁止发送元数据。本批仅提供底层服务，旧入口尚未切换。外部技能由能力服务从用户和项目的 .agents/skills 读取，原生目录仅供主动扫描与同步。

- Pi 扩展保留旧宿主只返回 canonicalOrder 的握手。新版宿主的 tools/list 应声明 policyVersion 为 1，空目录也要声明。发现 managed 条目同样要求有效版本回执，拒绝未知协议。撤权须由宿主执行前复核，不能从活动工具列表推断调用许可或真实模型可见性。

- 工具权限、驱动登记和模型可见性分别记录，未知可见性保留 null。AgentList、AgentStart、AgentAppend、AgentCancel、AgentResult 与 CapabilitySearch 仅属于主会话的宿主命名空间。外部 MCP 同名项不继承权限。名称和目录定义本身不会注册执行处理者。

- 进程放置由受信启动方打开，持有拓扑锁直到关闭；退出经 `closePlacement()` 以单份 20 秒总时限统一覆盖拓扑收尾与 `VmLifecycle.shutdown()`，收尾入口即调用 `beginShutdown()` 取消在途按需启动，超时或抛错只记日志且照常释放锁。启动阶段不因虚拟机打不开、网络配置损坏或锁被占用而阻止进界面，也不自动拉起虚拟机；发消息时按账号级 `place` 经 `RouteResolver`（`accounts/route.ts`）唯一入口解析：本机账号（`place = 'host'`）直接走本机且忽略残留节点绑定，不受网络配置损坏或占锁影响；虚拟机账号（`place = 'vm'`）走对应网络出口；未选位置（`place = null`）报“请先选择运行位置”；账号库未打开或读库异常报“账号位置暂时读不出”（不落本机也不报不存在）。历史无 `place` 账号在开库后经 `backfillAccountPlaces` 按 4 来源×7 类幂等首次填充（日志把 `unset` 与 `unreadable` 分开计数，单账号读绑定抛错单记仅含类型和编号的日志）；新插入账号在 `AccountDatabase` 写入处自动填默认 `place`（隔离目录填 `vm`，经三态节点检查明确 `'none'` 填 `host`，`'node'` 或 `'unreadable'` 留空待恢复后补填）。翻译预热（`TranslateEngine`）对 `place = 'vm'` 账号不建待命，本机切虚拟机时丢弃已有待命；`LocalEngine` 缓存额度和模型列表记住 `(mode, namespaceId)` 与账号代次，停机不误清缓存、在途旧身份/旧位置晚到响应不回写、`sharedModels` 不跨代次合并，停机改模型/强度遇到目录暂不可用（`modelsIfAvailable() === null`）时保存选择留待启动校验；`connectSandbox` 在 `session.close()` 失败时保留占用并记日志，待重试/`exit`/链路关闭/`dispose` 收敛，取消启动立即释放占用。占锁、网络配置损坏或虚拟机名写错处理后仍需重启。虚拟机可用性由 `MAIN_ENGINES.vm` 决定。VM 桥接复用同一网络、闸门、生命周期和路由解析器，宿主直连仍受系统代理影响。

- 停止委派时，直接投递的消息按原轮次等开轮或投递结束。已受理但未开轮的队首和恢复批次仍受保护，不能撤回，也不必等待开轮。驱动等待接收期间允许中断已发布的原轮次，真实队列撤回仍串行。停止请求不代表中断成功，终态以驱动事件为准。迟到的停止不得作用于下一轮。见 server/src/engine/runtime/promptControl.test.ts。

- 常规客体通过 engine-host/drivers.ts 装配 Pi。驱动同时交付工具扩展和模型重载扩展，动态档位与委派共用 `engine/adapters/pi/levels.ts`。仅本机空资源的临时模型探测可携带进程内标记，标记不授予账号权限。验证时须核常规构建输入，单独双驱动包不能证明提交树已对齐。

- 客体停止请求与进程退出须分开记录。子进程退出后，继承管道仍可能阻塞输出排空。engine-host/process.ts 在退出事件中处理进程组，禁止延迟回调用旧 PID 发信号。强停超时保留退出观察，不推断已退出。回归见 server/src/vm/processLifecycle.test.ts（5243783e），未覆盖引擎接收前撤回。
- 关闭的 Skill 不能只从 `skills` 移除：部分驱动有默认开启项，必须通过 `disabledSkills` 显式写入 `off`，否则压缩/恢复后又会生效。
- `disabledSkills` 的 `name` 必须沿用解析器给出的 `EngineSkillInfo.name`（管理包条目可能等于 id），不能自行拆前缀。
- 给 `ServerMsg` 的联合类型追加分支时，原末尾 `| { t: 'error'; ... }` 的分号会截断联合；新增帧要插在 error 之前。
- bridge 的 `after` 已提升到 shared 契约，但旧前端顶层 `epoch/seq` 兼容解析要保留，否则重连会丢游标。
- 一致性用例中动态 skip 不执行 afterEach，夹具临时目录会泄漏；afterAll 必须幂等释放（先删除集合项再 dispose）。
- Agy 旧会话恢复时 `session/load` 的 `--agent` 被忽略、改删 agent 文件也不生效，必须比对 `extra.agent` 后迁移摘要新开；外部 MCP 不支持按名裁剪，部分 `only` 要返回 `UNSUPPORTED`；elicitation 自由文本不能写入 `q<n>`。
- `accounts/adapters/kiro.ts` 的 `vmLogin` 须声明 `/cli/bin/kiro-cli`（对齐 `installCli` 的 `command` 和 Claude 登录约定），不能传引擎类型名 `'kirocli'`。
- Kiro CLI 3.14.0 首次启动会把 ~528M KAS 运行时解包到 `$HOME/.local/share/kiro-cli/runtime`，会撑爆 `sandbox.py` 的 256m tmpfs `/mnt`。`KIRO_GUEST_INSTALL` 声明 `preunpack: 'kiro-runtime'` 后，`vm/install.ts` 在安装阶段用 `unshare -n` + uid 65534 离线预解包到 `$stage/cli/runtime` 并 `chmod -R a+rX,go-w`，`flock 9` 只串行安装，不能排除刚要挂载旧版本的沙箱，因此保留旧 `/opt/engine/cli-*`；沙箱经既有 `--ro-bind /cli` 只读复用 `/cli/runtime`，`kirocli/index.ts` 在 sandbox 站点注入 `KIRO_RUNTIME_DIR=/cli/runtime`。

## 关键变更
- 2026-12-17 契约增补（版本 1 只增）及保持内部清单见 `docs/engine-v2/contract-notes.md`；H 组可重拨桥工厂订正见 `docs/engine-v2/wiring/A2.md`。
- 2026-12-17（未提交）：Agy engine-v2 适配器白名单/迁移/压缩观测/回退检测/elicitation 映射与文档同步，见 `docs/engine-v2/wiring/C.md`。
- 2026-12-17（提交 01782f19）：订阅解析器原样迁到 `server/src/egress/subscription.ts`，旧内核改从新位置导入；`NamespaceNetworks.attachBrowser` 生产实现；Codex `EngineAdapter.login` 包装 `spawnLogin`；`VmBrowserManager` 隔离 `onFailure` 回调异常；bridge 补顶层游标测试。
- 2026-12-17（提交 43b88ab2）：`Placement.forwardLogin` 生产实现，沙箱侧 `serveLogin` 端口白名单与并发/空闲限制。
- 2026-12-17（提交 ac709623）：`engine-host` 纳入 typecheck 与构建，`locateEngineHost` 定位打包态/开发态产物。
