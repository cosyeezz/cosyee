---
paths:
  - shared/src/manage.ts
  - server/src/accountManagement.ts
  - server/src/accountMutation.ts
  - server/src/accountUsage.ts
  - server/src/egress/accountNetwork.ts
  - server/src/accounts/manageRoutes.ts
  - server/src/accounts/forceDelete.ts
  - web/src/ui/manage/RouteMenu.tsx
  - server/src/accounts/types.ts
  - server/src/accounts/codex.ts
  - server/src/accounts/codebuddy.ts
  - server/src/accounts/pi.ts
  - server/src/delegate/piLoginHelper.ts
  - server/src/accounts/facade.ts
  - server/src/accounts/dsh.ts
  - server/src/accounts/dsh-vm-login.ts
  - server/src/accounts/loginFlow.ts
  - server/src/accounts/loginTargets.ts
  - server/src/accounts/loginSandbox.ts
  - server/src/accounts/loginStaging.ts
  - server/src/accounts/adapters/
  - server/src/accounts/database.ts
---

# 账号门面、登录流程与暂存清理

- `server.ts` 通过 `assembleAccountManagement` 建一份门面和一套管理路由。没有拓扑时仍能管理本机账号；`accountNetwork` 拒绝虚拟机登录目标和绑定写入，绑定读取返回不可读，不自动改成本机或直连。正常启动时门面必传同一 `TopologyService` 的 `loginTargets`、`checkRoute`、`readNetworkBinding`、`setNetworkBinding` 和 `clearNetworkBinding`。本机只登记，不核验虚拟机。虚拟机在已有登录占用下核验出口；分配目录后登记，协议完成或终止立即释放，重复确认不保留沙箱。仅登录启动器和登录浏览器读临时映射，普通位置解析与账号列表不读。原账号的会话、网络分组不随尝试变化。
- 七类账号适配器必填 `vmLogin(method)`，声明命令和参数、目录挂载与环境、回传端口、登录页位置；只写配置的 API 子账号返回 `null`。是否开放以 `supportsVm` 登记为准。门面只在虚拟机尝试登记 `execution`，仅 `browser: 'vm'` 设置 `openIn`。`loginSandbox.start(type,id,signal,args?)` 按本次登记复用专用 Link，`profile` 和 `fetch` 也在同一沙箱读取，登录请求同时受调用者和登记生命周期约束，缺少客体网络不回落本机；撤销登记即停止回传，不代表进程已经退出，原占用和 `stopping` 仍等进程收尾。
- Claude、Agy、Kiro 的虚拟机登录使用登录专用沙箱，挂载登记目录。登录页必须在登记后调用 `beginLogin`，身份绑定本次临时出口，不能跨重试复用。未登记拒绝启动。Claude 和 Kiro 不再先建待登录账号。Kiro 虚拟机登录只保留执行中的进程和取消句柄，`KiroAttempt` 用门面流程编号回报等待状态，重登前核对运行位置与目录，失败等进程退出后恢复凭据。
- 重登遇到原目录核验在途，先等该账号的结果，再检查取消、代次、目录和位置，未通过不申请虚拟机占用或启动登录句柄。
- 原始绑定读结果原样传给写方法的 `expected`，不要复制。绑定在账号写库前经预览、占用门禁和版本核对落盘，取得独占的那一刻再查一次占用，有会话刚进入就报冲突、不停掉它（只有用户确认过影响的拓扑应用才会停会话），写库失败按旧分组补偿；并发变化则拒绝覆盖并报警。暂存目录异步核验期间若取消或关闭，不提交账号；核验返回后还要重查同名账号和原账号，失败回滚绑定并清理暂存。崩溃后仅有绑定而无账号行不能取得位置。在账号库迁移完成且账号清单可用后，复核缺失成员再解除，不能在登录提交中或清单降级时批量清理。

## 概要

- `manageRoutes.modelMap` 对管理请求严格校验：若规范化会丢失兜底、别名或自定义项（非法 ID、重复或超过 30 项），整次返回 400，账号和共享映射均不部分写入；历史数据读取仍由 `normalizeModelMap` 容错。

- 旧账号未选位置或缺实例 ID 时保持不可运行；明确选择本机并核验本机目录后才可沿用，否则走独立重登。取消、登录失败或写入失败不提前启用旧号，也不复制旧凭据。
- 新增账号先明确选本机直连，或展开具体虚拟机选直连、该机线路。`RouteMenu` 只加载选中机器的线路；`manageRoutes` 拒绝缺失 `vmId`、未指定出口的虚拟机请求。旧账号未选位置时不能执行，也不根据隔离目录猜测位置。
- `accountNetwork.forVm` 选取该机生命周期、临时登录目标和出口读写；`commitStagedAccount` 将 `vmId` 与新账号一起写入。不能把旧机登录态当作新机登录结果。
- 显式 `force:true` 走 `forceDeleteAccount`，排空后可清除最后一个账号及委派引用；本机共享配置只隐藏，不删除外部凭据。整机清理先用 `preflightForceDeleteAccount` 检查整批账号的引用、占用和归属，实际删除时逐项复核 `vmId`，防止误删已移到别处的账号。预检不能保证后续磁盘操作一定成功。

- Pi 只由门面经适配器调用 `beginAccountLogin`。助手问题由句柄回答，取消时终止助手并等进程退出；自定义接口通过 `extra.models` 传模型，重登失败恢复凭据、模型和能力目录。虚拟机路径三种方式都由登录沙箱启动客体 Node，OAuth 从 `/cli` 加载提供方并用虚拟机登录页，不回传端口；密钥仅经标准输入交给助手。自定义接口验证和拉取模型复用该沙箱的 `fetch`。`stageRelogin` 只挂隔离暂存目录，提交前检查普通文件，等 `DriverProcess.exited` 和登录页收尾后交回门面。
- CodeBuddy 本机导入与网页登录都经门面调用 `beginAccountLogin`。虚拟机账号已开放，侧边栏不要求本机安装 CLI；只允许网页登录，管理器独立拒绝本机导入。`stageRelogin` 让新增和重登都在隔离暂存目录运行 `codebuddy --acp`，分别挂载整个 auth 和 `.codebuddy`，避免 `authenticate` 先登出原身份。授权地址只交虚拟机登录页，无回传端口。网页进程退出后才交付；重登换入期间保护目标并复核主账号引用，失败恢复凭据与登出标记。重复身份由门面判定，桥接主账号仍归 `api`，需到来源账号重新登录。`addCodeBuddyMain` 和 `commitNewKiro` 都拒绝把虚拟机来源绑定到本机桥接主账号。
- DeepSeek 网页回调仅本机可选；虚拟机使用接口密钥。`dsh-vm-login.ts` 经登录沙箱在客体执行官方密钥验证，敏感参数只走私有管道。自定义接口只校验沙箱可用性，不向官方发送密钥。管理器等待 `exited` 后使用登记的隔离暂存目录，重登由 `stageRelogin` 分配独立目录，门面负责提交和清理。
- DeepSeek 只由门面经适配器调用 `beginAccountLogin`。管理器负责回调端口、授权作废和凭据换入；浏览器授权完成不代表已写库。总超时、查重与最终状态归登录流程，余额刷新仍独立核验身份。

- Codex 的 ChatGPT 本机浏览器回调仅本机可选；虚拟机支持设备码或 API Key，不要求本机安装 CLI。`loginFlow.ts` 对 VM 声明为宿主浏览器或非空回调端口的执行计划一律拒绝，不启动宿主监听。`stageRelogin` 让门面先分配隔离暂存目录，再用同一目录登记目标并传给管理器；重登保留正式账号编号和 `ctx.dir`，不把正式目录挂给登录进程。客体退出以 `DriverProcess.exited` 为准，不能拿客体进程号在本机结束进程。门面在换入或失败后清理暂存。
- Codex 只由门面经适配器调用 `beginAccountLogin`，登录占位保留到进程关闭，重登还要等换入或回滚。默认目录取自管理器的 `accountFor('default')`，不回退到宿主用户目录。门面新增在标记目录验凭据，同位置重复直接拒绝，另一位置重复等用户决定。换位置仍核对已有身份；Codex 重登只在 `swapCredentials` 内换入临时凭据，同步提交失败恢复旧文件，提交后再刷新缓存和通知。

- 新增、换位置和重登由门面筛选可见同类账号，调用登录结果 `sameIdentity(id)` 核对单个候选，不调管理器列表。Claude 按当前凭据比较，双方都有编号时比编号，否则比邮箱哈希；Kiro 比当前配置邮箱。确认替换前复核匹配时登记值及当前身份，查重命中的本机默认账号用本次身份隐藏，换位置的原账号优先用登记值。
- 七类重登由管理器返回 `canCompareIdentity`，门面优先使用原账号行的身份，缺失时用管理器从旧凭据等取得的 `previousIdentityHash`。Claude、Agy、Codex 网页登录无法确认新身份视为未完成；其余可比的登录在原身份已知时读不到新身份也拒绝；Kiro 读不到邮箱、新旧任一侧为密钥或 Pi 自定义接口时允许更换凭据并保留编号。只要新身份可读，就在写绑定和写库前排除自己、跨位置查重，冲突时拒绝并保留原凭据。换位置仍核对两端可读的身份，不套用重登豁免。
- `setRoute(id, route, 'kiro', { login })` 可显式传 `method`、`extra.startUrl`、`extra.region` 或重新填写 `apiKey`。省略方式时沿用原账号方式；企业地址、地区只保存在账号私有配置中，缺失时提示补齐。目标不支持原方式时须显式改选，不回退到 Builder ID。Kiro 登记目录随 Claude 账号族使用 `accountsRoot()`（本机）或 `isolatedAccountsRoot('kirocli')`（虚拟机），不是 CLI 会话目录。
- 无本机默认账号的管理器通过 `clearActive()` 串行清空显式默认并通知变化，不改变自动选择规则。
- 普通 API 的 `Accounts.beginApiLogin` 与旧 `saveApi` 共用 `prepareApi`。新增只写指定目录，重登在同步提交前复核执行中任务及重新启动的空闲进程，只有仍空闲且进程已停才换入凭据，写库失败时恢复原文件。旧入口在串行区内立即提交，门面提交成功后才调 `afterCommit`，刷新失败只附警告。
- `loginStaging.commitStagedAccount` 将新行、附加变更与按顺序的迁移合为一次写入。第一项迁入原账号属性，其余只接管默认指向。

- 登录方式逐项声明 `authCode`，Claude 可选、Agy 必填，其他方式无独立授权码框。设备码给用户查看，不是让用户填回。等待输入以 `waiting.input` 为准（Kiro 社交登录为 callback），`openIn` 指定虚拟机浏览器身份。`LoginFlowSummary.mine` 由 HTTP 层按发起者补充，门面不识别客户端。字段可限制位置、下发默认值、提示及折叠选项；是否允许重登看账号行 `reloginProblem`，由适配器按账号提供长期原因，门面脱敏后下发，不按类型推断，也不把临时占用当成长久限制。安装进度只读 `install.percent`，没有实测值时为 `null`。

- **共用与服务端类型**：对外类型与无环境依赖常量统一位于 `shared/src/manage.ts`（经 `shared/src/index.ts` 导出），包含 8 种 `AccountKind`、`ACCOUNT_KIND_FAMILY`、`ACCOUNT_KIND_ENGINE`、`ACCOUNT_KIND_CONTINUITY`、`AccountPlace`、`Route`、`AccountCapabilities`、`AccountActionPayloadMap`、`LoginFlowStatus/View/Summary/Event`、`LoginInProgressInfo`、`RouteChangeResult`（含 `duplicate` 分支）、`RouteChangeOptions` 等；`server/src/accounts/types.ts` 定义服务端适配器契约（含 `defaultAccountDir()`）、`AccountBusyFault` 与 `resolveSupportedPlaces`（经 `ACCOUNT_KIND_ENGINE` 查 `MAIN_ENGINES` 的 `vm` 声明，未开放时返回本机限制原因；适配器不接收额外名单），无转出、无两份定义。
- **备注清洗**：`accounts/label.ts` 的 `cleanLabel` 是唯一规则（压成一行、去首尾空白、最多 40 字），各管理器和门面提交都用它，与账号库校验上限一致。
- **管理器装配**：`adapters/managers.ts` 的 `createManagerAdapterDeps` 连接现有管理器、`cliModels` 和 `engineModels`。`supportsQuota` 只声明展示能力，单项刷新仍走 `/api/accounts/refresh`，管理门面不提供原始额度查询。清空显式默认走管理器串行写入及通知，Codex 切回本机默认。Kiro 必传 `accounts.accountDb`、`accounts.loginCommitted(id, relogin)`。新增后重置提供方；重登由账号代次变化作废令牌和提供方，提交回调重置两个引擎并刷新投影、登录缓存和账号通知。混合位置下的旧服务级 `isolated` 判断仍待 7b 按账号位置替换。
- **适配器**：`server/src/accounts/adapters/` 为七类账号（含 `api` 子适配器）提供薄封装，统一要求必填依赖（`inspectDir`、`beginLogin`、`remove`、`setActive`、`setLabel`、`test`、`models`、动作回调），并实现 `defaultAccountDir()`（`claude` / `codex` 返回真实默认目录，其余类型明确报错），不保留「尚未装配」默认值。
- **管理 HTTP**：`server/src/accounts/manageRoutes.ts` 的 `createManageRoutes({ facade, beginAccountMutation })` 每个门面只创建一次，传入请求、响应、URL 和认证类型。仅允许无代理令牌的界面会话；登录发起者以请求头的 SHA-256 摘要识别，其他窗口只能看摘要、取消。`loginPush` 生成的 `accounts.login` 不发给代理。`GET /api/manage/logins/:flowId/open` 与通用浏览器打开登录页都要复核发起者。写入共用 `accountMutation.ts` 增量回执，登录和换位置不因请求断开而取消。关停先等待门面释放活动流程，再关管理器和库；六族启动清理跳过门面活跃暂存目录。流程丢弃和启动清理都通过 `isDirProtected` 核对外部占用（Claude、API、Kiro 还查历史绑定），读取抛错记日志并保留目录；登录流程本身不计作外部占用。
- `accountUsage.ts` 取快照、运行池和操作租约最大值；可见行缺计数或读取失败时拒绝变更。更新并发上限先提交，再改委派名额并通知。
- **共用校验与来源**：`server/src/accounts/manageMutations.ts` 负责展示组、显示、并发上限校验。门面必传 `updateLimit`（更新委派名额）和 `management`（由 `adapters/managers.ts` 的 `createManagementSources` 连接去重、导入状态、模型映射和预览）。
- **账号归属**：`accounts/record-kind.ts` 的 `kindOfRecord` 供适配器、门面和墓碑共用。CodeBuddy 来源账号仍属 `codebuddy`，生成的 Claude 主账号按 `api` 管理，可改映射、标签和备注，但不能编辑接口或重登，需到来源账号登录。委派默认按组和编号共同匹配。
- **查询安全**：普通 API、Pi 列表和能力目录丢弃含地址或当前密钥的模型 ID；不足 8 位的占位密钥只比对整串，免得误删正常模型。诊断按账号共享在途任务，单个请求断开只结束自己的等待，最后一个等待者离开才取消底层查询；取消会终止整棵进程树并等它退出才归还账号占用，此时新来的请求等旧诊断收尾后重新发起。Claude 模型表是共用缓存，断开只结束等待。账号类型不支持的操作抛 `accounts/refusal.ts` 的 `AccountRefusal`，管理路由原样返回原因，其他错误只给通用说明。其他界面取消登录只收到状态。
- **统一门面**：`server/src/accounts/facade.ts` 提供 `createAccountFacade`（`db`、`routeResolver`、`vmLifecycle`、`checkUsage`、`onDelegateDefaultChanged`、`purgeAccount`、`checkRoute`、`readNetworkBinding`、`setNetworkBinding`、`clearNetworkBinding` 及全量适配器全部必填）：
  - 普通 `remove` / `setActive` / `setLabel` 委托适配器调用原管理器方法，不绕过直接写库；
  - `setDisabled` 实现最终停用规则（默认账号不可停用，写库后触发 `onDelegateDefaultChanged`）；
  - `checkOccupancy` 核对执行中的任务、登录/换位置流程及共享账号锁。移除、停用和账号流转复用它，`boundSessions` 只供界面确认；
  - 普通移除预检和提交用 `checkRemoval`，在占用检查之外用 `byCodeBuddyReference` 拦截仍被未移除主账号引用的 CodeBuddy 来源。`CodeBuddyAccounts.removeOne` 停进程前和写库前都复查；手动移除保留凭据和历史关联，自动去重仍用 `hasCodeBuddyReference` 保护全部关联。不要把移除专属限制套到停用或换位置。
  - **统一被替换账号核对**：`verifyAccountForTransition` 收口所有原账号、恢复候选与目标处重复账号的核对（活跃/可恢复状态、位置、身份匹配、运行占用、进行中流程互斥），返回 `ok` / `busy` / `changed`；`setRoute` 恢复旧登录、改用已有账号及 `finalizeCommit` 写绑定后/写库前全部走这一处核对；`expectedIdentity` 传 `undefined` 不核对、传 `null` 表示当初没有身份（中途有了算 `changed`）；
  - **统一网络绑定读写与撤回**：`withNetworkBindingRollback`（定义于 `loginFlow.ts`，由 `facade.ts` 复用）在每次写网络绑定前先经 `readNetworkBinding` 读取原始绑定（读坏/不可读直接拒绝且绝不写或清空）；读完原绑定、写新绑定前必须经必填的 `beforeWrite` 再核对一次关闭状态与账号，不通过就一个字都不写；写入或后续写库失败时，原已绑定则还原原绑定、原无绑定才清空；还原失败记日志并抛含「网络出口未能恢复，请检查」的错误；
  - **统一账号占用互斥**：`AccountLockPool`（定义于 `loginFlow.ts`，门面与 `LoginFlowManager` 共享同一实例）对所有改绑定/迁移操作（`setRoute`、使用目标处已有账号、恢复旧登录、`resolveDuplicate`、`finalizeCommit`）按**全部涉及账号**（发起账号、目标账号、被替换账号、恢复候选账号）原子获取占用，取不全则一个不占并立即可重试 `CONFLICT` 拒绝（不排队、不死锁）；`checkOccupancy` 及重登同样核对该占用；账号被占用（运行、登录、换位置、切换出口）一律抛 `AccountBusyFault`（`CONFLICT` 且可重试），不要另写占用错误；取得占用后的每一步都要在 `try` 里，保证抛错也归还；
  - `setRoute` 先查目标处同类型同身份的可见活跃账号：未传 `onDuplicate: 'use-existing'` 时直接返回 `{ status: 'duplicate', existingAccountId, existingPlace }`（不启 VM、不建目录）；传入后拒绝把默认账号切到已停用目标，否则原子占齐原账号与目标账号再走单事务 `replaceMoved`；恢复旧登录路上通过统一闭包 `recheckOriginAndCandidates` 在每次 `await` 后同时核对原账号与候选账号，任一变化立即拒绝，不再检查目录也不转新登录；`resolveAccountDir` 对默认账号取 `defaultAccountDir()`、非默认账号缺 `dir` 直接报错，绝不回落到 `rootDir`；
  - **关闭保护**：`dispose()` 幂等（重复调用返回同一 Promise），一旦开始即拒绝新的 `setRoute`、登录启动与交互操作，并通过 `disposeAbort` 中止进行中的 VM 申请；等待进行中的 `setRoute` 与 `commitPromise` 均受 `cleanupTimeoutMs` 上限保护；等提交超时那一刻立即把流程置为唯一 `failed` 终态、发一次终态事件、退出进行中列表、释放 VM 占用并保留带标记暂存目录；超限后醒来的提交/恢复绝不写账号库、不再发事件，已经写出去的绑定只允许撤回成原值（这是唯一允许发生在关闭之后的写入）；
  - `listLogins()` 仅返回脱敏摘要 `LoginFlowSummary[]`（不含 `url`、`userCode`、`prompt`、`emailHint`），完整视图仅由 `getLogin(flowId)` 返回。
- **登录流程与暂存**：
  - `server/src/accounts/loginStaging.ts` 统一分配带 `.cosyee-login-staging` 标记的最终目录、成功清除标记、失败丢弃与启动清理；`verifyStagingMarker` 校验普通文件非符号链接、≤4096 字节、合法 JSON、`version === 1`、`family` 与可选 `flowId` 归属；`verifyStagingForRemoval` 统一收口 `discardStagingDir` / `discardStagingDirSync` 与 `cleanupStagingDirs` 的归属判断（紧挨删除前二次核对 `dev`/`ino`、标记、活跃列表与账号表含墓碑，异步重试每轮均重新核对），且删除时经 `removeDirContentsThenMarkerSync` 先删其余内容、最后删 `.cosyee-login-staging` 与空目录；`activeDirs` 与 `activeStagingDirs()` 均经 `pathKey(path.resolve(...))` 规范化，兼容 Windows 盘符大小写差异。
  - `server/src/accounts/loginFlow.ts` 维护全局内存进行中登录表：
    - 同一账号已有进行中 `relogin` / `relocate` 流程或 `setRoute` 时拒绝再开，抛 `LoginInProgressFault`（继承 `AccountBusyFault`，可重试；经 `getLoginInProgressInfo` 取 `{ code: 'login-in-progress', flowId, message }`）；换位置自提交时排除自身 `flowId`；
    - 换位置登录成功后核对身份一致性（双方均有 `identityHash` 且不同时直接失败并清理暂存目录）；若目标处在此期间已出现同身份可见活跃账号则转 `duplicate`，选「改用本次新登录」时经 `commitAccount({ ..., replaces })` 在同一事务同时替换原账号（排第一）与目标处重复账号；若待替换账号仅暂时被占用（`busy`），撤回网络绑定、复位提交锁并释放 VM 占用，保持 `duplicate`、保留暂存目录/标记/登录结果并抛可重试 `CONFLICT`，仅 `changed` 才进入 `failed`；提交期间用户取消时先等提交，提交成功以成功为准，没提交成（含 `busy` 退回）就执行取消；并发的第二次确认拿到可重试的 `CONFLICT`；
    - 换位置流程 `updateRoute` 以数据库 `placeOf` 为准拒绝改回原账号所在位置（提示取消换位置），仍允许同目标位置切换出口；
    - 进程结束状态收口为唯一 `processConfirmedEnded` 标志与 `activeCleanupPromise`（防重复调 `cleanup()`）：`beginLogin` 起置 `false`，仅 `cancel`/`cleanup` 确认结束置 `true`（超时或抛错均保持 `false` 且不吞错，迟到成功可改回 `true`）；暂存目录能否删除收口为唯一判断函数 `canDiscardStagedDir`（要求 `processConfirmedEnded === true` 且未发生 `commitTimedOutOnDispose`），取消、失败、放弃、关闭超时、换线路、重试全部只问这一处，不满足即脱离活跃列表并保留带标记目录留待启动清理；
    - 进入 `need-vm`、`install-failed`、`restart`、`node-down`、`duplicate` 时立即释放 `VmLease`，重试时重新申请；`updateRoute` 先同步切状态并递增 `runToken` 再异步清目录，晚到 `vmLifecycle.acquire` 只释放局部 `lease` 不覆盖新尝试；
    - VM 提交先走 `withNetworkBindingRollback` 再写库；写库后删暂存标记失败仅记 `warning` 并保持 `done`，绝不回退 `failed`；
    - `sanitizeLoginMessage` 从最早的敏感起点截到**整条消息末尾**换成 `[已隐藏]`，只判断从哪里开始、不判断到哪里结束，所以值里有空格、引号、换行都不会漏；起点包括任意 `协议://`、盘符路径、任何反斜杠（UNC/WSL、转义过的 JSON）、不紧跟文字数字的绝对路径、紧跟中文的常见绝对路径、`~/`、`$HOME/`、Bearer/Basic、名字像凭据的键（半角或全角冒号）、邮箱、常见凭据前缀；前面没有可读文字时用该操作的默认中文提示；“登录/注册”、状态码、区域、节点名、日期、`1/2` 不受影响。要加新格式时只加起点，不要恢复逐行或逐值判断。
- **数据库迁移与换位置**：
  - `server/src/accounts/database.ts` 新增可空列 `moved_to`、`byIdentityAll`、`resolveMovedTo`（覆盖软移除与隐藏默认账号，防成环/悬空），以及原子操作 `restore`、`replaceMoved`（支持 `claude`/`codex` 本机 `default` 隐藏记 `moved_to` 与迁回恢复）。
  - `setRoute` 在旧账号 `place` 为空且选 `host` 时落库写回 `'host'`。

## 踩坑

- 架构规则 R4 扫描 `===`/`!==`/`case` 与引擎名字面量的比较，适配器 `ownsRecord` 与 `database.ts` 必须通过 `familyOfKind(kind)` 或 `localFamilies.includes(...)` 比较而非硬编码字面量。
- 门面、管理路由、登录流程及适配器已接入生产，已从架构规则 R6 的未装配例外中移除。
- `AccountDatabase.transaction(false, ...)` 捕获异常后会统一包装成通用提示，`resolveMovedTo` 需在事务内返回判别结果并在事务外抛出具体的成环/缺失错误。

## 关键变更

- 登录详情、摘要和推送的 `stopping` 为真时撤下等待与重复确认提示，不能再续接；账号仍被占用，收尾后才发布失败并清除此标记。所有账号在登录协议结束时立即撤下已用过的提示，不等清理和提交完成。此时状态仍可能是 `waiting`，重复账号确认另看 `duplicate`。
- 账号管理只走 `/api/manage/`。旧账号 HTTP 入口返回 404，不作转发。快照与单项刷新、Kiro 桌面管理和 CodeBuddy 桌面网关仍走原地址。虚拟机登录页必须携带门面 `flowId`，未装配授权回调时禁止打开；Claude 本机和虚拟机统一走 `beginClaudeLogin`，管理器只保留执行句柄、进程独占和凭据恢复，登录状态和总超时归门面。查重首次读取当前凭据，提交复核只复用本次流程内文件标记未变的身份。Agy 本机和虚拟机统一走 `beginAccountLogin`。提交前取消或超时会等进程退出、恢复原凭据并清理暂存；重登换入文件和回滚时独占账号，进入提交后取消等待提交结果，不再另设总超时。Kiro 本机与虚拟机也只走 `beginAccountLogin`，重登等换入或回滚结束才释放账号、发布终态。新增可在等待重复确认时让出执行入口；放弃时回收本次服务资源，保留有外部占用的目录。重登换凭据读不到邮箱时不继承原邮箱，单纯的额度查询缺邮箱不会清空已有值。`importAvailability()` 只检查导入路径，不查服务或安装状态。
