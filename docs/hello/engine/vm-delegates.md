---
paths:
  - client/src-tauri/src/local.rs
  - client/src-tauri/src/source.rs
  - client/src-tauri/src/manage.rs
  - client/ui/index.html
  - server/scripts/bundle.mjs
  - .github/workflows/server-dist.yml
  - server/src/engine/runtime/placement.ts
  - server/src/engine/host/virtualPlacement.ts
  - server/src/accounts/loginSandbox.ts
  - server/src/vm/cliManager.ts
  - server/src/vm/cliRoute.ts
  - server/src/vm/sandbox.ts
  - server/src/vm/directories.ts
  - server/src/vm/paths.ts
  - server/src/vm/install.ts
  - web/src/ui/manage/VmCliInstall.tsx
---
# V2 委派和 VM 放置

- 逐机额外目录：`validateDirectories` 保存和挂载前分别校验，拒绝整盘、凭据根及上下级、路径别名、重叠和保留目标。`createSandboxHost` 从当前机的 `directories()` 取授权，工作区仍在 `mount` 时补挂。旧 Link 在启动前复核快照，变化时关闭旧沙箱，`RuntimePlacement` 按已关闭站点重建；不向别的实例或浏览器沙箱传播。

- 主会话、委派、定时和一次性共用 `RuntimePlacement`。多机按账号路由固定 `vmId`，`sandboxFor` 在目标机取网络、占用、路径和 CLI 安装描述，实例或绑定失效即拒绝。缓存和异步复核同时比较机号与 namespace，两个实例即使都直连也不共用驱动。临时登录先由 `routing.forAccount` 查登录目标，不要求正式账号已落库。

- 客户端「源码 → 启动」：服务未运行且缺仓库、目标分支不符或当前提交无匹配构建时，先下载或切分支并快进，再装依赖、暂存打包、切换提交并启动。更新与检查用各自的临时 Git 引用锁定完整提交，不读共享 FETCH_HEAD；本地有未提交改动、领先或分叉时拒绝更新，不强制覆盖。构建前后及交接时核对目标分支和提交，复用时检查记录、入口修改时间及 SHA-256；已匹配时不自动拉最新。面板按目录、仓库、分支及请求代次隔离检查结果。无 Git 和版本标记的手工目录仅编译到 `cosyee-server.next`，不覆盖当前产物，不停服、不重启。`/install` 与 `/build-staged` 编译成功不代表可启动；`/restart-staged` 在停服和切换前必须核实构建分支、完整提交、入口摘要及 Git 或归档版本证据，未换分支也不能用空记录启动。单独点编译不改变原先停止状态。

- 独立服务打包默认生成通用包。客户端源码编译传非空 `COSYEE_BUNDLE_OUT`，也可显式设 `COSYEE_BUNDLE_LOCAL=1`：仅非 Windows 本机包跳过 secure-pipe.node 和 Windows koffi，仍构建 engine-host、入口与静态资源。Windows x64 非 CI 本机包缺管道组件时使用 Koffi 兼容路径（VM 宿主不引入此实现）；需恢复原生组件时运行 `node server/scripts/build-acp-pipe.mjs`。server-dist 直接执行 `npm run pack:server`，依赖默认通用模式，不显式设置 `COSYEE_BUNDLE_UNIVERSAL`。需要覆盖本机选项时可设 `COSYEE_BUNDLE_UNIVERSAL=1`；通用包在任何平台都必须带齐 Windows 组件。

- 仅声明 `skillLoopback` 的 Claude 适配器获技能端口。CodeBuddy 通过客体账号引用挂载 HOME，仅将宿主 `.codebuddy/projects` 挂入；`assemble.directory` 用 `guestSessionRoot` 定位原生记录。
- `virtualPlacement.accountVmIO` 提供虚拟机状态，CodeBuddy 探测和[签到](../accounts/quota.md)在 `server.ts` 装配 `placement.vmProbe`，与 Codex 共用运行状态。`backgroundGate` 取得账号和后台占用，`backgroundClient` 复核客体位置和出口；缺少客体网络或位置变化即拒绝，不回落本机。建沙箱传 `startVm: false`，占用保持到响应体读完、取消或进程退出；`withSandboxIO` 的后台 spawn 也不得申请启动。
- 虚拟机技能接口：`runtime/sandbox.ts` 仅为带技能的持久会话接受 `host.api`，经宿主归属校验后按会话授权。`vm/sandbox.ts` 启动时预留宿主指定端口的 uid 规则，授权后才让 `engine-host/ports.ts` 监听，客体访问 127.0.0.1 经 DNAT 和 `vm.loopback` 到宿主；最后一个授权释放时断流并撤监听。指定非回环网卡时提示原因，不发地址或令牌。目前仅 Claude 驱动请求这对环境变量。
- `engine/resources/external.ts` 对客体外部 MCP 逐项检查，回环地址、Windows 可执行文件和挂载外的完整 Windows 路径在清单显示失败原因，不影响其他服务。项目和常驻技能目录内的路径转换为客体路径，裸命令由客体查找，不替换正文。

服务始终运行新引擎（`server/src/engine/`），主会话与七种委派均走新引擎链路。

- 账号能否使用虚拟机只看 `shared/src/protocol.ts` 中的 `MAIN_ENGINES.vm`（`supportsVm`），不看是否已有客体驱动或安装包。Claude、Antigravity、Kiro 已开放。CodeBuddy 主会话与委派各自按账号位置运行，模型读取停机保留缓存，停机时测试与签到均提示虚拟机未运行。Pi 主会话与委派可跨位置，虚拟机挂载账号隔离目录为 `/home/engine/.pi/agent`，原生会话头使用客体工作目录，续聊仍用原账号的 sessions。DeepSeek 已开放双位置，主会话、委派和余额按账号选择出口。Codex 主会话与委派各自按账号选择位置，虚拟机使用客体 CLI、隔离的 CODEX_HOME 和换算后的工作目录，出口故障不改走本机。`RouteResolver` 先拒绝未登记引擎；未开放引擎被写成虚拟机时明确报错，不改走本机。不得从请求体或会话参数构造适配器。
- server/src/vm/runtimeBridge.ts 返回 machine、gate、bindings、sandbox、cliManager。server/src/engine/host/assemble.ts 只接受本机及同一账号闸门，经 RuntimeRegistry 的 placement 校验每个账号。direct 模式下无命名空间为宿主执行，不代表宿主绕开系统代理；虚拟机账号未选择出口则拒绝执行，不回落宿主。绑定代理时缺失沙箱或网关故障必须拒绝。
- server/src/engine/host/bindLocalDelegates.ts 在监听与恢复前一起替换两项后端。登记时读取账号，不启动驱动探测。可用性缓存仅供路由参考，实际运行仍由 Runtime 复查。delegateBackend.ts 通过 consumers/session.ts 和 turn.ts 使用公开会话，恢复须核对用途、账号及目录。
- engine/host/appTools.ts 处理无人值守委派的独立资源。首次 open 在分配会话编号前先解析策略。此时无主会话工具、技能目录或默认 MCP。未经授权的附加服务和技能拒绝。engine/resources/application.ts 将客体常驻技能目录映射到客体路径，项目内使用现有挂载，项目外申请只读挂载。按需正文完整目录交付仍须联验。
- 回归见 engine/host/routing.test.ts、appTools.test.ts。只使用隔离守卫。Pi 原 RPC 测试需专用 Pi 守卫。adapters/pi/piDirect.test.ts 使用专属守卫，验证 Pi 驱动与合成 CLI 的主会话发送、同编号去重及独立子会话归属。未覆盖模型自主委派、官方账号或公网出口。

Pi 主会话的底层 open 必须显式给出账号和可信目录。复用或认领前核对该账号 sessions 下的 JSONL 文件，缺失、空文件、链接或设备名均拒绝。文件检查不证明内容可由官方驱动继续。显式配置 enginePlacement 时，Manager 将 Pi 送入 DualApplication。未配置时保留原 Pi RPC 路径。缺少绑定或目录时拒绝，旧路径格式不能直接当作新文件编号。

委派后端注销或账号快照更新会使旧模型查询失效。注销后仍可停止在途任务，禁止用旧句柄发起下一轮。权限测试用可撤销的 record_decision，delegate 属于锁定工具，委派仍须遵守角色权限。

直连 Pi 需要进程内 piLaunch 按账号即时返回授权的启动命令、前置参数、目录和可选提供方。localProcess 从本机注册表复核会话和工作目录，piLaunch.ts 复用 accounts/pi-env.ts 的账号环境：保留代理与用户目录，去掉各家密钥和内部变量。仅空工具、空提示的临时模型探测使用驱动的进程内标记，标记不进入子进程。不得从 HTTP、WS 或字符串环境参数构造该标记。VM 由沙箱放置处理。分支续接时，`runtime/sandbox.ts` 只在发给客体的启动副本上替换来源，不改持久父会话。客体不走直连 `piLaunch`，`engine-host/drivers.ts` 在 Pi 启动前消费驱动的 `COSYEE_PI_PARENT_SESSION`，将来源交给子进程；空来源省略会话号。

受信执行配置可提供 piGuest 安装描述回调，宿主使用 piPlacement.ts 查询现有 Pi 账号服务，校验启用、登录与账号归属。与直接传入 piAdapter 的方式互斥。Pi 主会话在快照和回合结束时复用现有历史投影，将已提交帧同步到原会话记录，供既有 HTTP 历史读取。主会话没有原生工具编号时，委派列表使用独立的宿主停止编号。

V2 委派停止时，stopped 表示宿主停止等待。当前任务列表的 stopEvidence 单列请求中、队列撤回、实际中断、已完成、失败或未确认。消费者在 send 之前订阅取消，先按消息编号撤回，只有活动轮次包含该编号才带 turnId 请求中断。中断请求被接受不等于中断成功。若 Runtime 串行等待接收期间任务已经完成，保留实际完成结果，不复投。当前反馈仅在本次任务代次有效，不替代持久回执。

## Apple Silicon 虚拟机入口

`server/src/vm/vm.ts` 的 Darwin 分派进入 `macVm.ts`，每机使用独立 `.arm64` 目录、归属标志和运行锁。`server/scripts/bundle.mjs` 将 `macGuest.py` 放到服务入口旁，供启动时读取。`runtimeBridge.ts` 将实际主机的挂载计划、代次、代次占用和清理失败通知传到 `sandbox.ts`，旧代次、授权不符或清理未确认必须阻断，不回退 Windows 路径或本机执行。`RuntimePlacement.prepare` 在允许启动时按实例、命名空间和账号生成与 `open` 相同的 key，通过 `stageBootMounts` 暂存账号和本机已授权目录，网络准备结束即释放申请，后台 `startVm:false` 不申请。`macMounts.ts` 校验授权和目录身份；运行中的设备表不热插，未纳入开机计划的其他账号、登录暂存或动态目录不能据此访问，变更设备计划需要排空并重建。Windows 上的模拟回归不能代替 Apple Silicon 实机启动、挂载、网络与账号验收。

## 运行位置与启动

独立服务和桌面均经过 `server/src/server.ts` 的 `startServer`。运行位置按账号登记，未选时经 `POST /api/account-place` 首次选择；`GET/PUT /api/vm-policy` 只管理空闲关闭与后台常驻。

- **启动不校验**：虚拟机打不开、网络配置损坏、被另一个 Cosyee 占用都能正常启动进界面；发消息时只检查本次要用的账号，按「引擎 → 账号 → 登录 → 网络 → 虚拟机 → 安装」报第一项并给跳转按钮（`shared/src/engine/setup.ts`、`server/src/engine/runtime/ready.ts`、`engine/host/processPlacement.ts`）。配好后重发即可；占锁、网络配置损坏或虚拟机名写错处理后仍需重启。
- 本机账号忽略残留节点绑定。委派目录先换算到本机路径，目标账号在虚拟机时校验可映射性，实际启动再按最终账号转为客体路径。浏览器按请求身份分派：登录身份和绑定分组的身份走虚拟机，本机入口再经门禁复核，不能靠伪造提示绕过绑定。
- `virtualPlacement.ts` 的 `codebuddyGuest` 声明客体 npm 包 `@tencent-ai/codebuddy-code`、命令 `codebuddy` 与固定版本，复用 `checkInstall` 和 `CliManager`；安装描述不解锁账号，也不触发首次下载。
- 虚拟机（`processPlacement.ts` 的 `VM_SETTING` 固定 CLI 版本）使用当前服务根下的 `cosyee-engine-v2` 专用发行版，需要已构建的 `engine-host`。未安装也能启动服务。首次安装命令行只由虚拟机页发起。沙箱入口检查 `/opt/engine/cli-*/bin/<命令>`；未装报 `VM_CLI_REQUIRED` 并引导到虚拟机页，已有旧版则走沙箱网络更新，失败沿用旧版，同一目标版本暂停自动重试 10 分钟。后台读取（模型、额度）遇到待更新的旧版不下载，会话正在更新时也不跟着等，保留旧值，等打开会话时再更新；虚拟机登录与打开会话一样会更新。依赖现有 VM 模块的客体安装、节点和出口校验，缺账号绑定不得退回直连。
- DeepSeek 的 `dshGuest` 在 `virtualPlacement.ts` 复用本机包名和驱动 Node 范围，固定为驱动已核对的 0.3.0-rc.3。`engine/spec.ts` 的 DeepSeek 主会话与委派都允许沙箱资源，客体在 `/home/engine/.dsh` 读写会话与用量，主会话不新增技能接口身份。本机和客体 ACP 启动均由 `dsh/profile.ts` 的 `patchArgs` 生成停用插件列表。
- `/api/vm-cli` 仅界面会话可用。GET 不启动虚拟机，POST 只按需启动已启用的虚拟机，使用虚拟机自身网络和空白环境，DELETE 取消。每个虚拟机的 `CliManager` 统一管理手动安装和自动更新，停机先取消任务再释放虚拟机。
- `server/src/engine/host/processPlacement.ts` 使用 `TopologyStore` 的读校验与写锁，`virtualPlacement.ts` 复用现有网关和运行桥。停止先释放会话、网络及自有 VM 再释放锁。配置损坏时拓扑接口返回 503，浏览器打开请求由门禁说明恢复原因。
