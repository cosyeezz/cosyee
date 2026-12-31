---
paths:
  - server/src/session/mailbox.ts
  - server/src/session/userDedup.ts
  - server/src/engine/adapters/pi/inputBoundary.ts
  - docs/architecture/mailbox-delivery.md
  - server/src/session/coordinator/
  - web/src/ui/composer/Composer.tsx
  - server/src/engine/adapters/declarations.ts
  - server/src/engine/adapters/pi/storage.ts
  - server/src/engine/adapters/claude/control.ts
  - server/src/engine/spec.ts
  - server/src/engine/host/
  - server/src/engine/runtime/
  - server/src/engine/adapters/claude/
  - server/src/engine/adapters/codex/
  - server/src/engine/adapters/acp/resources.ts
  - server/src/engine/shared/pathIds.ts
  - server/src/engine/consumers/cards.ts
  - server/src/engine/consumers/routes.ts
  - server/src/features.ts
  - server/src/http.ts
  - server/src/engine/resources/
  - server/src/claude/manager.ts
  - server/src/server.ts
  - server/src/session/transcripts.ts
  - server/src/cliModels.ts
  - server/src/trash.ts
  - server/src/evolve/userAssets.ts
  - shared/src/engine/
---

## 概要

- 统一信箱见 `docs/architecture/mailbox-delivery.md`。`deliveryReceipts` 记录传输尝试，`deliveryLifecycle` 记录 pending / delivered / completed / cancelled。开轮、RPC、插话受理不代表模型收到。`outputCursor` 以助手开始时的输入水位批量确认有效正文、思考或模型工具调用；普通消息同时完成，委派结果另等 EOF。换绑定、回退、压缩隔离旧水位。
- `nativeEvidence` 对未决会话限读原生历史尾部 2 MiB；截断不能证明未投递。用户不明保留人工选择；`coordinator/recovery` 依据持久来源自动核实内部通知、释放传输占用，不把旧 res_ 交给 UUID 用户处置接口。

- 模型请求压缩或有续接意图的阈值压缩：`mainEngine.deliver` 在有排队消息时不额外开轮，`SessionMailbox.finishCompact` 同解扣事务将 `resumeAfterCompact` 标到本批第一条可用普通消息；撤回只转移给同批未投递原件。`renderInput` 经 `Session.message` 的 `driverPrefix` 只向驱动带【任务续接】，不改宿主用户正文；原生历史按消息号查到 `compactDisplayOriginal` 和 `displayText` 时，`Session.mergeNativeMeta` 还原用户文字或插话、保留图片，不改原生文件，无标记不按文案猜测；系统通知、命令、导入暂扣不消费。无排队仍按原号自动续接，手动压缩且原轮自然完成不误唤醒。

- 自动交接：`COSYEE_CONTEXT_HANDOFF_SESSIONS` 只接受逗号分隔的会话编号，不支持通配符；默认关闭。启用时仍记录用量但不发起宿主阈值压缩，当前运行器成功轮末经协调器交接，每段只尝试一次，取消或拒绝后恢复普通策略。交接只等主轮安全点，不等纪要分叉、旧模型整理或委派完成。直接交接的装配边界见 [交接](../accounts/handoff.md)。

- 管家负责人仅在 owners.create 消费预留并持久化草稿时写入引擎 managed_sessions。未标记会话仍走普通恢复，不从管家库反推身份。
- 信箱 ownerHeld 表示等待接管，不等于数据异常 isIsolated。冷启动只查原 messageId，查证后复核原生历史、绑定和原回执。已入库则确认传输，明确未入库则退回原号，证据不足的用户原件保留未决。装配完成后复验负责人、代次、工作树和信箱原信，才允许专用通道投递；接管不会解除普通发送限制。

`SessionCoordinator.run` 分发 `compact`、`handoff`、`switch-account`。HTTP 换号仍先同步校验，同账号或明确等待时返回结果，其余返回 202；额度借号、切回和整理内部换号传入各自的执行上下文，同目标等待复用同一个 Promise。
- 普通压缩：`startup.ts` 分页发现独立 inject，Manager 复核绑定、配置和占用后登记唯一恢复者。`mainEngine.ts` 自动续接先存消息号，重启按原件和回执核对；旧回合在命令链外等待实际受理，保持恢复许可。启动恢复扫描若登记了空手动压缩轮，确认引擎已成功压完、无在途轮且不需自动续接后，只撤销本尝试的旧轮许可，按正常解扣路径唤醒队尾。SQLite 解扣回滚或退避准入事务抛错仅原实例共用 250/1000/4000ms 三档重试，停止撤销定时器，关闭保留待办。首次解扣和退避重试出链时仍核对完整记录、原绑定代次和专属许可；停止、开轮消费、迟到受理写终态和延期清库都在同步写事务中复核原实例、固定绑定代次和完整记录。若 `inject` 首写失败，只额外认可本尝试同实例同代次已落盘的完整前置记录；写成功即推进基线。终态写失败只有限重试标记，不重放解扣。失配只脱离旧对象，按尝试身份结清原 `afterCompact` 为 false，不动后来者或代为放行，下次恢复重新读库。未结带回不接受原生压缩事件覆盖。双扣先解 compact，再核实 restart 许可兑现，失败只补剩余步骤。提交后的通知或唤醒错误不重放解扣。

`SessionCoordinator.run` 分发 `send`、`stop`、`retry`、`resume`、`compact`、`handoff`、`switch-account`、`configure`。指定消息停止先撤信箱，再检查存活会话当前轮成员，固定轮号中断；只有收到消费确认的插话才加入当前轮。WS `send` 不接受 `peer` 作为来源；只有可信界面新建 Claude 会话的首条消息非重复受理后才记默认账号和模型。`session/coordinator/configure.ts` 按会话串行提交改动项，按字段实际值和生效时机返回回执。冷会话只保存配置，不为设置启动引擎；活会话通过 `mainEngine.configureLive` 加入原命令队列。HTTP 换号仍先同步校验，同账号或明确等待时返回结果，其余返回 202；额度借号、切回和整理内部换号传入各自的执行上下文，同目标等待复用同一个 Promise。
- `session/coordinator/drain.ts` 的 `occupants` 给状态和准入提供占用事实，`occupancy.ts` 按拒绝、并入、等待、允许取最严。换号由 `session/coordinator/switchAccount.ts` 从 validating 起暂扣发送，跨账号受理立即发 `waiting`，不等查目录；同目标共享一次结果，校验失败也只发布一次失败终态。验证期间强制只记请求，确认需要换号后才排空，收尾只解除本次持有的排空。排空后复验明确失败，立即清除 `drain` 意图，重启不再接管。同账号成功只写绑定和配置，通知目录并解扣，不发换号事件。原生会话成功时有请求模型按请求应用，否则沿用换号前模型与用户新选强度；`notePicked` 只为失败回滚保留选择，原账号不支持时退回原值并提示。界面配置由 `PATCH /api/sessions/:id/config` 进入协调器，借号压缩和永久删除期间拒绝，存活会话等待引擎逐项确认；换号加载阶段保留用户选择，不等待临时句柄；回退、分支和恢复回退仍按独占规则准入。独占与更换进程复用信箱暂扣，永久删除拒绝受理。原生自主压缩不算宿主压缩流程；手动压缩拒绝，交接等待。跨账号换号须等原生压缩和整轮都结束，没有运行器也要等压缩终态。

- `engine/host/claudeAccounts.ts` 提供 Claude 账号目录、隔离判断与 API 环境写入。主运行时使用账号服务合并后的配置，返回空时不回读文件。`engine/host/codexFamily.ts` 为 Agy 和 Codex 注入隔离判断与迁移根目录。

- `adapters/declarations.ts` 的 `host.spawn` 区分本机启动协议：Agy 与 CodeBuddy、DeepSeek、Kiro CLI 都走 ACP，但 Agy 的原生编号仍是 session，不是 acp。`cli` 声明监听文件、Windows 安装布局和虚拟机命令名，`directory` 选择账号来源。`storage` 连接各家 `storage.ts`，分别处理 Claude 历史发布与投递证据、Codex 线程定位、Pi 文件校验和旧记录认领。
- `engine/host/assemble.ts` 从 `engine/host/cliFiles.ts` 为 Agy、CodeBuddy、DeepSeek 注入 `locate`，各适配器仍按需取 CLI，不在装配时缓存结果。

服务只保留新引擎（`server/src/engine/`），旧主会话引擎与旧委派后端类已移除。`host/delegateBackend.ts` 的委派续接、压缩和换号只走引擎会话，未命中时不再按任务号查表或从定时任务绑定导入原生历史。`host/assemble.ts` 的主会话历史认领和已有引擎会话的定时复用仍保留。下文路径相对 `server/src`。

- `GET/PUT /api/features` 只管理观测开关 `observability`，旧 `COSYEE_USAGE_V2` 只提醒。运行位置按账号登记（`host` / `vm` / `null` 未选），`POST /api/account-place` 只允许首次选择且须与账号目录相符。`GET/PUT /api/vm-policy` 管理虚拟机空闲关闭与常驻策略。`engine-vm.json` 不存在才用整套默认值，单个字段非法只回落该字段。文件读不出时返回 503，暂停空闲关闭并拒绝写入；每次 GET 都重读，修复后恢复计时。
- 主会话信箱订阅虚拟机状态，但纯本机发送不探测虚拟机。按账号定位实例，只读目标机生命周期缓存，某台启动不阻塞其他实例。
- 启动不校验引擎环境：虚拟机打不开、网络配置损坏、被另一个 Cosyee 占用都能正常进界面；发消息时只检查本次要用的账号，按「引擎 → 账号 → 登录 → 网络 → 虚拟机 → 安装」报第一项并给跳转按钮（`shared/src/engine/setup.ts`、`engine/runtime/ready.ts`、`engine/host/processPlacement.ts`）。配好后重发即可；占锁、网络配置损坏或虚拟机名写错处理后仍需重启。本机账号忽略残留节点绑定；本机代发请求先过网络门禁。
- 行为边界：RTK 命令改写只在本机 Claude 主会话生效，虚拟机不改写；「连续查找提醒委派」只对 Claude 主会话生效；停用账号只拦新启动、切换和委派，不停正在运行的会话；一轮出错或限流后接着发排队的下一条。
- 新目录用 GET `/api/engines?v=2`，不带版本仍走旧目录。新接口关闭返回 404；只接受界面会话，拒绝携带代理令牌的请求。会话写入前检查本机注册中心的持久聊天记录，不通过认领旧历史取得写权限。
- 新目录随页面加载请求，`describe()` 只读宿主传入的 `installed`（server.ts 的 `environment`，来自路径查找和组件探测），不建驱动、不启动 CLI 或隔离环境；账号绑定隔离环境时只核对账号和出口。真正打开会话时 `open()` 仍执行 `driver.probe()`。未传 `installed` 的注册中心沿用驱动探测。
- server.ts 的 startServer 向 Manager 注入 DualApplication，账号服务就绪后按需创建本服务的本机注册中心。engine-v2.sqlite 位于服务状态目录。应用编号和原生编号分开，Claude 沿用 UUID，Codex 将 thread.id 写入 SessionEngines。
- 主会话支持 Claude、Codex、Pi、Agy。`assemble.ts` 直接注册四个新增适配器；`bindLocalDelegates.ts` 按本机后端表替换七家委派，账号刷新失败不退回旧池。CodeBuddy、DSH、Kiro CLI 不新增主会话。Kiro 本机端点每次按账号取，不能把隔离位置的账号回落到本机。
- 全局通知 `createGlobalNotifier` 只订阅注册中心，不接收适配器列表，不重复订阅账号变化。假引擎的模式映射仅由 `engine/testing/specFixture.ts` 在测试侧安装，生产没有假引擎登记入口。
- 会话属性统一由 `engine/spec.ts` 的 `buildSessionSpec` 按七引擎四模式映射为 `SessionSpec`，由 `Session` 持有快照随配置/换号/父身份更新；运行层、资源层、`usageLedger.ts` 与七引擎适配器均只读 `SessionSpec`（`DriverStart.spec` 必填，已去掉 `kind`/`unattended`/`ephemeral`），不再按 `kind` 判断主会话或子代理。认领与 SQLite 恢复均透传 `ephemeral`/`unattended`/`resources`，确保恢复前后属性一致。
- `adapters/declarations.ts` 的 `host` 声明委派取消、看门狗初始路径和压缩时限。共享池只查活租约，不回放缓存。首包默认 120 秒，Claude 从进度档 10 分钟开始，Pi 无输出 15 分钟；有工具运行改为 30 分钟，待答与压缩暂停。委派压缩另计 Claude 10 分钟、其余 5 分钟，不据此推断主会话压缩重启。
- Pi 模型探测只有完整取得列表且 RPC 均正常时才先关闭标准输入，150 毫秒内无信号、退出码为零才算自然退出。启动失败、通信中断、取消或可选思考档位查询失败（即使元数据可补全）都直接停树。Windows 从启动时用 Job 托管，父进程先退也回收独立子进程；POSIX 在根退出时清理原进程组，不覆盖另建会话的后代。取消续接计时包含 `ctx.spawn()`，只扣除其返回至假 CLI 首行的时间。
- 委派取消先释放忙碌状态，不代表消息已撤回；续接等旧绑定关闭与只读还原，停服限时等待迟到绑定。`openSignal` 的异步上下文在 `LocalEngine.open` 第一行同步读出后立即 `withoutOpenSignal` 退出，内部等账号闸门和探测模型改由显式传参，避免懒建的虚拟机连接或探测池进程继承已取消信号；定时任务 `fitEffort` 另显式传信号；同驱动同账号最后一个等待者取消才中止探测（Codex 探测进程启动后取消不中止本次查询，查完回池最多留 10 分钟），不把信号绑到会话进程。Pi 在宿主显式传 `fastCancel: true` 关闭时等 500ms 的 `abort` 应答；超时先结束输入、断开工具管道并等退出，再由原关闭流程兜底（已移除 `piCancelClose` 异步上下文）。Codex 按 `spec.launch.fastCancel` 经 `abortCodexDelegate` 急停：无回合号时等 500ms 宽限期，期内拿到照常 `turn/interrupt`；到期独占进程先 `stdin.end()` 等退出 250ms 再 `rpc.stop()`（`release` 等退出后才结算 `closing`），共享进程立刻退役 worker、摘除监听并中止本次 `turn/start`（其他租户归还后旧进程才退出），主会话仍等 5 秒应答、10 秒中断看门狗且不走该分支。
- 分支 B 续接 A 的委派时，持久 `parent.sessionId` 仍是 A，任务号、浏览器调用者不变。`delegateBackend.ts` 对续接、换号、压缩通过 `session.overrideLaunchParent(parentSessionId)` 显式传递本次来源（已移除 `delegateSource.ts` 异步上下文），由 `runtime/session.ts` 单处计算启动来源并生成 `spec.origin.identity`（`runtime/sandbox.ts` 不再重复计算）。Codex 每次按线程下发 shell 配置；Pi 先用委派自身编号校验启动归属，再换成来源编号。Claude 继续走 `delegateLaunch`。不要从持久父会话推断本次 `schedule create` 或 `rebuild` 的通知对象。
- `runtime/placement.ts` 按账号类型选择本机启动器，`localProcess.ts` 清除继承的身份变量，再叠加本次驱动环境。Agy 保留动态定位，Windows 的 cmd/bat 只解析转发同目录 agy.exe 的固定样板，不执行脚本。
- `adapters/declarations.ts` 的 `history` 同时决定历史来源和宿主投影：Claude 读原生历史，其余六家投影运行时已提交的帧。Agy 换号加载先查模型、套配置，启动后回填实际模型和强度。压缩前保存原生编号，恢复时由 `adapters/agy/rotation.ts` 核对：编号变化且有待消费摘要才认定完成，编号未变可重试，证据不明停止自动重试。
- 压缩副作用读 `host`，与压缩由谁发起无关。Agy、DSH 有后台命令就阻止重启式压缩；Claude 只看常驻命令，等结果的命令会拖住回合，主会话到安全点直接调用引擎压缩，不传重点、不另开整理轮。压缩中连续 10 分钟无有效进度才超时，只有 `progressBytes` 严格增长才续期。
- 主会话实时事件和恢复快照保留最近十万条，轮末按时间顺序交给 `onTurnEnd`。显示、投影和跨机回复不按交接提取所用的原生消息身份重新分段。
- 本机能力服务与注册中心同属当前服务。Manager 将实际账号、环境、工作区与会话绑定后，才交给 [能力目录](capabilities.md)。打开静态管理页不能启动对话进程。装配、适配器及其会话兼容层保持冻结，普通工具与技能检查不改变双引擎验收结论。
- claude/manager.ts 保留原订阅、账号租约、目录、配置、工具策略和回执处理。engine/host/application.ts 持有会话实例，mainEngine.ts 消费公开 EngineSession 的快照和事件，assemble.ts 注册适配器，localProcess.ts 启动 CLI。单独的适配器或 CodexPool 单元测试不能替代宿主完整链路验证。
- Claude 超强模式（ultracode）由宿主保存，生效警告和热切换补丁共用 `MAIN_ENGINES[engine].ui.ultracode`。`localProcess.ts` 按当前配置启动；热切换经 `mainEngine.ts` → `runtime/operations.ts` → Claude 适配器，与强度合发 `apply_flag_settings`。进程就绪和切模型、改强度或开关后从 `get_settings.applied` 取实际值和 `ultracodeAvailable`。请求值用于去重，不能当实际值；开着超强模式时失败提示一次，没开时不提示（只读回失败也不提示），两种情况都不拦消息、不重启。其他引擎忽略该字段。
- Claude 会话控制扩展：`mainEngine.ts` 核对控制清单后走可选 `control`，`adapters/claude/mainControl.ts` 负责调用 `ClaudeSession`。没有活动进程时，`mcp_status` 返回空对象，`mcp_toggle` 校验后先启动，`apply_flag_settings` 报会话未运行，改名只写宿主记录。有进程时先保存标题再转发，失败交给上层处理。`get_context_usage` 活进程返回原始明细（不落盘进引擎库），进程退出后退回 `totalTokens/maxTokens` 避免面板 0/0；面板主动 `get_settings` 读 CLI 当前 `effective`，自动采集只复用最近回读的技能映射。`applyFlagSettings` 成败都按 `settingsRead` 序号回读，失败提示但不拦消息。轮换时 `localProcess.ts` 重新取宿主 `init.flagSettings()`，不叠加上次下发成功的旧值；`compactAdvisor.currentLimits()` 在存在自动压缩线时优先以自动压缩线计算提醒点，其余引擎行为不变。
- 宿主工具统一走 appTools.ts，不再保留单独的工具路由与技能处理器。Claude 用原生技能和提问；Codex、Pi、Agy 按各自目录注入，Agy 提问仍由原生处理。无人值守时不下发提问或意图确认工具。Claude 子代理调用主会话专用工具时，SDK 门禁先拒绝，外部仅收到脱敏错误。
- Claude 适配器（`engine/adapters/claude/session.ts`）在弹卡前清洗 `AskUserQuestion` 的问题，空结果直接 allow 不弹空卡，跳过默认英文文案。
- 提问卡片回复：Codex/Agy 桥（`adapters/codex/common/resources.ts`）、ACP 桥（`adapters/acp/resources.ts`，覆盖 Pi、CodeBuddy、DSH、Kiro CLI）与过时卡续跑（`runtime/session.ts`）共用跳过文案；提问卡片弹出前清洗，清洗后为空不弹空卡（工具调用返回错误，`ask` 返回 `skip`，`elicit` 返回 `decline`）。
- 回退开始时记下待发原件编号，随回退意图持久化。原生回退确认成功只作废名单里的原件，迟到确认或重启也一样；没有名单的旧意图报错保留消息。`restart` 只暂扣发送，不判断新旧。
- `session/coordinator/entries.ts` 按来源处理定时、跨机、会话间和委派完成消息，统一通过协调器发送；外部正文不解析为手动压缩命令。会话间投递使用已登记目录，新建时检查目录可用性，不对每次投递重复同步访问文件系统。已有目录和配置时只查一次同号受理；异步查目录或历史模型后重新核对。持久消息无论经运行时还是主会话宿主准备，都在 `SessionMailbox.dispatch` 预留后同步交给投递端口。后续删除校验只接在此方法调用 `deliver` 前。
- 主会话不再写发送暂存意图，队列快照由信箱宿主发布。`session/mailbox.ts` 在受理带配置的原件时记录进程标识和递增序号，`mainEngine.ts` 的显式设置共用此序号，同毫秒也按调用顺序比较；上次进程的原件不覆盖本次显式设置。正文在 `renderInput` 加工，开轮确认才消费提示。定时任务探测按运行编号查原件、回执和回合。委派完成通知按结果编号持久受理，受理后才移出待通知表；进度提醒仍是临时注入。等环境时断电，若运行库只有与首条新消息完全匹配、没有原生编号或回合的空壳，会在同步环境和开闸前补齐缺失的账号绑定，不覆盖已选账号。
- mainEngine.ts 按请求编号合并旧问题与引擎请求。旧卡恢复为 stale，仅旧问题的答复转为固定消息编号的续跑消息。旧计划只是普通历史，不算待答，不阻塞自动续接、压缩或解扣；意图与压缩选择不写入旧卡文件。重启和双击回归见 mainCompaction.test.ts。
- appTools.ts 调用时复核会话、账号、目录、曝光范围和实时禁用。appResources.ts 读取提示词、技能和工具定义。ApplicationPlugins 在服务启动时准备内置文件，仅在同一同步渲染中复用已成功的资源扫描。使用时检查浏览器文档。资源、程序路径变更或部分失败后重新渲染。账号和权限每次单独判定。

普通实时交接在协调器与直接入口均先检查来源和已保存目标；准入只读目标编号，不调用可能改变记录的 reusable。受管或隔离会话在委派收尾、占位和修改配置之前返回 409。

## 踩坑
- 信箱的受管归属复核也要读库。关库可能早于最后一次唤醒，`pumpReady` 读失败记警告且不放行，`sendNow` 在异常保护内复核，不能把读取失败当作普通会话。

- 重启未答卡片交接须等信箱核验，再复核准入；冷启动核对中断轮、旧请求、恢复决策及原生历史，证据不稳定或遗留审批未决时不自动续跑；旧审批不生成交互卡，也不能给新轮授权。已隔离且已受理的非受管来源只补登记，不重投。未知绑定不能按 Claude 取凭据。旧 replies 表按自有键读写，不能把原型成员当会话。

- 普通压缩恢复时，不能用会把当前压缩也算作占用的普通准入代替恢复门禁。委派补发查配置后复核原运行器、账号和创建许可。删除、置顶等会话表以无原型字典保存，兼容旧表时只读自有属性并安全定义键，`__proto__`、`constructor` 等编号必须能往返 JSON。仅删除表自有且为真的标记跳过恢复扫描，回收站、置顶同判。受管目标禁止普通交接；通知先刷来源快照，交接 `done` 提交后才签收并授权，跨库断点按未签收标记和原结果编号补签，受管目标不得读取跨会话授权；隔离目标无同号受理证据时拒绝，有证据时只补登记和确认，绝不重投。结单时仍隔离的目标即使原件完好也按 `damaged` 归档，保留原描述。Windows 合并环境时先按原键过滤试用变量，不能用大写折叠后的键判断。
- 重试查完目录及每次投递前按占用表复核；进程替换在引擎串行链外等待，拒绝时保留停止记录并返回具体原因。自身启动与切回原账号后的自身续跑不算冲突。手动压缩和重试只等已登记的替换；缺少等待对象或结束后仍是同一登记，按状态已变更退出，避免空转。
- 本机压缩、交接、重试和中断恢复通过信箱的 `deliverSystemHead` 投递。准备前后核对授权与绑定，系统头只记在回执旁表，不写 `inputs`；普通中断恢复和当时可投递的整队共用一次预留；主会话换号或有旧暂扣队列时只预留续接头，尾队列按原序逐条投递。会话自动准备、中断批次和写锁复核都排除绑定冲突保留的原件；它们仍然可见，只能回原绑定主动重发。普通消息即使来源是 `system`，也不能越过暂扣。没有尾批次的重试系统头不改变队列，开轮时不发布空队列事件。
- 运行层开轮事务已经确认回执时，信箱用 `settledBy` 同时核对投递编号和原始队列已出队，不再重复确认。仅有 confirmed 状态不够。驱动已接收但开轮尚未确认时，同进程其他连接也将该项视作投递中，不能提前处置；失去驱动且仍未确认才转为结果不明。
- 输入框只显示本机用户原件。Manager 订阅、广播和立即发送失败后的快照用 `SessionMailbox.queue(id, 'user')`；未决回执和待投原件均在丢弃来源字段前筛选。撤回编辑和立即发送按同一规则校验消息编号，不按正文识别。内部按编号停止用 `cancel(id, messageId, 'stop')`；自动投递、重启恢复、交接与排空仍检查完整信箱，不能用用户队列是否为空判断。
- 订阅只读，不触发冷队列投递。协调器启动时只给本机主引擎的纯重启暂扣安排恢复；`SessionMailbox.recoveryPermit` 限原实例和原批次，一次有效。签发和兑现都核对绑定、模型、待答和停止记录身份，同值重写停止记录也会使旧许可失效。默认模型空串合法。排空期间受理的首条消息还没有会话行时，启动许可改核对完整的本机 `opening`（引擎、账号、机器、目录、新建标志和时间）及当前业务绑定；有会话行时不回退。兑现后先解除原批次的重启扣，再通过 `wakeHead` 普通投递；没有单独的引擎冷队列接管命令。
- 结果不明必须先由当前实例结清。`resolveUnknown` 只按原批次处置并发布队列变化，不启动驱动，不自动重发或抢发队尾。主宿主在 `resolveDelivery` 后决定是否继续；确认已收交给中断续跑，另按中断号复核。
- `DeliveryLane.wakeHead` 是必填的唤醒入口。旧文件没有中断回合时，忽略 `env` 后只剩 `restart` 暂扣才自动恢复，混有 pending 时等显式恢复或新消息。需要自动续接时，接受续接说明与解除旧 compact、restart 在同一事务；无引擎库中断号时由信箱把说明放在队首。导入暂扣（imported）只拦原消息，不拦单独续接头，也不被自动解除；用户明确继续或新发后才按原顺序投递。活跃流程扣不解除。首条消息受理时若运行器尚未创建，保留会话已绑定的工具快照。
- 启动规划时，待投输入、会话记录或操作意图的 JSON 损坏只暂停对应会话。原件留库，队列显示可读的消息并提示修复后重启；损坏的输入不授予外部消息恢复资格。旧发送逐条事务提交；插入后在删除意图前按信箱原件规则回读（含嵌套配置），校验失败整体回滚。坏意图保留，隔离该会话并标未读，不重新挂回交接占用。环境故障拒绝开闸，同宿主排障后只补未完成的迁移。
- `DualApplication` 的主会话信箱初始关闸。`connectMailbox` 只登记创建、业务绑定复核和队列变化、清空、延迟、结果不明四个事件；协调器 `startup.ts` 先开信箱闸门，代理就绪后再恢复旧会话；失败按 1 至 60 秒指数退避，成功后才恢复委派、扫描协作和补发通知。冷准备先等代理和旧实例，再按已有绑定或首条 `opening` 走原宿主注册流程，应用消息配置。准备不占消息，投递只交给同一会话实例和绑定代次，使用原预留。裸引擎不通过主会话创建入口。换号唤醒不能代替裸引擎的显式恢复。取消主会话的重启暂扣时，若仍在重启排空，须等排空结束才解扣。
- `EngineTurn.messageIds` 只记开轮批次，回退和分叉只能选该批次的消息。Claude 本地转录和原生历史共用 `branchTarget` 拒绝 `queued_command.source_uuid`；界面排除已知插话。逆序查分支目标时，组内先遇插话再遇普通用户编号或根本没有普通编号，都清空目标；前置无编号空轮不能遮蔽插话。已有回复经空续轮与插话合并时也不能借用下一轮截断。旧混合记录由 `Store.readTurn` 按同轮用户帧区分 `start/later` 和 `next`，无法证明是开轮的编号不作锚点；新记录即使没有插话也写空数组，避免逐帧查旧格式。插话消费确认时，回执、用户帧和轮记录 `consumedSteerIds` 在同一事务中写入，失败补存仍走 `Store.user`，轮末已记归属时只补帧。`Store.end` 在同一事务内按库中顺序并入内存编号，不能抹掉先提交的归属。轮末回读遇到 `SyntaxError` 或 `DamagedRecord` 时回滚、隔离该会话并以错误结束内存当前轮，不再读取坏投影；普通数据库故障仍按退出路径补存。投影读取失败时从内存队列移除本条并照常发布消费帧，损坏数据隔离本会话，不撤销投递确认。按消息停止、撤回和等结果统一用 `turnHasMessage` 判断。未拿到轮号时，`waitForTurn` 与实时状态共用 `consumedSteerId` 识别同编号的 `cosyee_user`、`mode: next` 消费帧，跟随该轮的输出和结束结果；已有轮号不因消费帧改绑；无轮号依赖有序流，人工跨轮乱序时同编号旧消费可能先认领。重连快照与结束记录保留两组编号。冷开逆序查找最近已结束轮。仅在 JSON 有效且开轮编号数组为空、插话编号数组为空或缺省且没有结束时间时由库内直接跳过；其余逐条用 `turnData` 判定，坏 JSON 和坏编号结构交给会话隔离。只为已结束轮还原旧插话归属，同一读快照恢复 `lastTurn` 和该轮已持久化的 `usage`，无保留轮则为 `null` 和空数组。回退与未决补完在截断事务内重查上一轮和该轮用量，没有保留轮时清空。提交后 `rewound` 推进序号、清除回放并唤醒等待者；在线与旧游标重连都先读纠正快照，等待被截消息且历史无证据时返回无法确认。
- 持久 `Session` 的队列只显示信箱投影。冷开在同一读快照内检查待投原件与预留索引，两者都为空才省去投影；有预留而无原件也必须校验。确认、冻结、插话收尾和处置后都重读原件与回执，不在运行层另排队。临时会话只用内存。结果不明时阻挡后队，授权重发换新编号并保留顺序。
- 打开真实主会话的测试工厂统一用 `server/src/engine/testing/mainMailbox.ts` 登记宿主。普通工厂在引擎库首次可用时启动信箱；验证关闸行为的用例显式调用 `start()`。仅验证目录或禁止打开引擎的用例不提前建库。
- `session/coordinator/drain.ts` 统一登记流程扣，主引擎只读 `DrainGate`、执行停止并回报。主会话把压缩、交接、换号、重启分别登记为 `compact`、`handoff`、`switch`、`restart`。排空切换时先加新原因，再解除旧原因。开闸前按未完成意图、额度压缩和普通压缩记录核对流程扣，只撤销没有流程负责的换号、交接、压缩扣，保留重启、导入、绑定等其他扣，再按正常恢复计划放行。重启许可核对实例、绑定和原队列前缀，忽略签发到兑现间环境扣的增减；只解除 `restart`，环境未就绪仍显示等待，等就绪通知唤醒，不启动虚拟机。恢复中的交接和换号负责在收尾时解除旧重启扣，普通压缩结束后由续接或重启许可处理。压缩中的普通消息不等压缩命令返回就能撤回。中断续跑不能把交接或换号当作旧版重启放行。
- 同账号只写绑定，不排空、不发 `waiting` 或 `done`，目录也不显示等待；提交绑定时解除换号扣并唤醒信箱，收尾不重复投递。轮内原生压缩不加宿主扣，插话仍可在本轮送达；跨账号换号等压缩与整轮结束。正常结束、进程退出、停止账号或 `resetAll` 清除进度都由 `CompressionHost` 发布变化，唤醒换号复核；取消或关闭也会唤醒等待。
- `session/coordinator/switchAccount.ts` 的 `recover` 以引擎会话行决定恢复哪一侧绑定，仅目标已提交时回填请求模型和强度；等待绑定持久化后再销意图。Manager 只调用恢复入口。
- 开闸前按交接、换号意图登记 `Drains.pendingFlows` 并加扣，从登记起参与准入和状态投影，与已接管流程合并计一次，即使队列为空也保护开闸后第一条新消息。交接占用与补确认只认目标原件或任意状态回执，`delivered` 也不能替代证据；受理判断不解析正文，空交接原件隔离并保留说明；目标已隔离也不重发，缺失配置按记录补齐。旧发送意图迁移、预登记、会话规划、意图接管和中断收尾共用 `Recovery.isolate`。读取时检查 JSON 语法、所用字段结构和未决回执完整性。信箱原件和迁移后的旧发送如有配置，model、effort 必须是字符串，engine 和 ultracode 可省略，否则须分别为已知主引擎和布尔值。启动在错峰前按未决组扫描，不依赖零号成员；每批位置必须恰好覆盖 0 到 total−1，不得为空、重复或越界；损坏时撤销待接管登记、隔离信箱、标未读，保留原件，不阻塞其他会话。启动中的 SQLite 和系统文件错误按错误码上抛，排除故障后同宿主可重试。参数绑定和其他业务错误沿用各自失败处理，没有处理时只隔离本会话。同宿主重试时按操作和会话跳过尚未收尾的换号、分支和回退；交接由活动记录防重。换号、分支和回退的后台收尾失败不再拒绝启动，保留未完成意图并标未读；未决检查收尾出错也释放占用。现账号既非换号来源也非目标时撤标解扣。每次 `syncFlowHolds` 都查它，期间新消息、跨会话消息或新的排空结束都不能提前解扣。接管、收尾或判定丢失时由 `takeFlow` 撤标并同步；恢复失败保留意图等下次启动，不留标记。普通压缩在记录落盘后、开轮前断电时，没有中断回合也没有重启许可负责它，由 `Startup.interruptedCompactions` 登记并错峰打开会话接着压。查历史模型前后都核对停止、待答、删除、隔离、绑定、记录编号和启动条件。排空、交接或换号挡住时保留首次登记的会话、绑定代次和压缩记录身份，最后一个流程解扣后核对再排期；查模型期间已解扣则由本次恢复继续，不重复排期。查模型失败照常报错，只有仍被流程挡住时才等解扣重排。压缩结束一律调用 `releaseRecovery`；续接返回后 `wakeHead` 唤醒队首，旧回合已结束、续接不开轮时也能投递。
- 宿主从 `settleUnknown` 进入信箱 `resolve`，由当前会话在一次事务内补记已收到的中断轮和输入帧并结清回执。事务失败不推送新队列；成功后由恢复负责人决定下一步，不抢发队尾。
- 重启后未决投递由 `session/coordinator/recovery.ts` 的 `checks` 负责核对，与自动续跑分开：新消息只取消续跑，不取消核对。读取回合和结清前均核对整组回执类型一致且与来源相符。插话必须同时有 `kind=steer`、`origin=steer` 和有效原回合编号。普通投递可整组未标类型或全为 `prompt`，只允许无来源、`retry`、`system` 或 `interrupted`，其中仅 `interrupted` 可带回合编号。矛盾时隔离，不另开轮、不结清。核对只从 `finishCheck` 退出，流程占用时等待，查不清、被停止或已换绑则登记“未送达”让用户选，全部结清就放行队尾。换绑后不查新账号历史，也不自动重发。
- 冷启动许可兑现和回合结束都由 `wakeHead` 唤醒信箱选择队首。`SessionMailbox.resumeQueue` 只在已有引擎端口上执行投递，不是启动恢复入口。引擎端口校验驱动代际，信箱在预留写锁内按索引复核授权前缀和绑定代次；账号换回也不能复用旧授权。`detach` 撤销旧端口的准备和排队唤醒，不删除消息。预留失败不能当驱动拒收处理。
- `mainEngine.ts` 在驱动投递时才展开原文、附加提示和工具变化。只有 Codex 的 `host.appendImages` 从非系统消息原文提取带引号的图片路径。撤回不会消耗提示，开轮或插话确认后才更新提示与已告知状态。压缩后的内部阶段 `inject` 只用于解扣和续接对账，成功收尾清除压缩记录，不回注纪要。
- `assemble.ts` 的 `mailboxVmEnv` 按 `vmId` 独立订阅生命周期，只唤醒该机的等待者；`needsWait` 只读，按会话绑定区分虚拟机与本机。它不负责启动虚拟机，停止或故障仍走启动检查。若准备会话触发按需启动，收到 starting 时即把对应队列标为等环境并推送，准备期间仍可撤回。生产由 `server.ts` 传入 `lifecycle(vmId)` 和按绑定（首条未落盘时按受理记录）判断位置的 `vmIdOf`；受理记录一律经信箱传入的 `openingOf` 取，目录批读时换成整批一次读出的结果。
- `assemble.ts` 的 `createLocalMailbox` 装配运行层准备与预留后投递。明确拒收只释放预留，不删除已经受理的原件。七引擎矩阵通过这个端口核对等环境时撤回、就绪后假命令行实收顺序和回合结束后的续发。
- 信箱快照中的 `env`、`switch` 分别显示“虚拟机环境准备中”“正在切换账号”，可撤回，不可立即发送。未知暂扣按普通排队展示。不要用落盘的兼容字段 `heldReason` 拼快照。
- `server/src/architecture/scanner.ts` 的 R5 会检查直接写 `inputs` 的 SQL 以及写文件调用目标路径里的 `queues/` 字面量；读取旧文件不算写入。动态拼出的目录和 SQL 仍需人工复核。
- 信箱准备插话时核对进程与回合，按该回合的所有权预留一次。普通排队插话明确未发时保留原件，同轮不反复尝试；仅限本轮的插话在预留事务内才写原件，明确未发则整条拒收。`steer.consumed` 才是消费证明，若驱动先退出、后返回接收，仍展示为未决。
- 信箱的立即发送在中断前、预留前都检查暂扣：会话级暂扣拦全部，条目级只看目标和前面的消息。后面的暂扣不能阻止前面的消息立即发送。环境只看实时就绪状态。

- `assemble.ts` 的 `directory()` 按账号经 `registry.placement.resolve(ref).mode === 'vm'` 决定取 `'sandbox'` 还是 `'host'` 站点，CodeBuddy 也遵循此规则，不按沙箱服务是否存在推断位置。虚拟机站点提供 `isolatedRoot` 时先核验它属于该引擎的隔离目录，再返回该根；未提供时由 `site.home` 对应的挂载取宿主目录。对 Agy/Pi 误传 `'host'` 会让虚拟机账号直接报「只能在虚拟机里使用」，也会在未选网络时遮蔽「请先为账号选择网络」。
- 模型别名和用户所选强度以带 revision 的配置事件为准，Claude 无序号的 `get_settings.applied` 只作展示。宿主配置推送与 PATCH 回执共用递增版本；网页忽略旧版本，在本窗口提交结束后才合并确认值，失败项按实际配置恢复。引擎内部的序号由 Manager 按会话创建时间区分，遗忘会话或清账号缓存时清除。

- 压缩成功后只标记待同步，不主动插话。下一次正常投递（非系统且原文不以 `/` 开头）才取 `delegateStatus()`，非空时按原编号附上活跃委派与未读结果清单，不带结果正文。投递提交后清除本次同步标记。
- 主会话 evolve 监控只取 Read 数值范围、Bash 后台标志，失败只报类别；不得复用会采集输入字符串的旧摘要（840545f2）。
- 换号暂停后即使驱动退出，也不能因直发、重试或连续中断重新启动旧账号。解除暂停后才能重新发送；拒绝的直发未占用消息号（bf1add33）。
- 换号加载（`mainEngine.ts` `loadSession` + `session/coordinator/switchAccount.ts` `start`）：换号调用方显式传 `{ allowDuringDrain: true }` 允许在排空期间真正启动目标账号进程并加载会话（暂存消息仍因排空继续扣住，不调换解除排空顺序）；普通 `loadSession()`、服务重启排空和关闭仍不启动新进程。加载超时沿用 `init.timings?.requestTimeoutMs`（缺省三家统一合计上限 180 秒，作为整个启动流程的兜底；适配器里每个请求另有自己的时限，而 main 按每个请求分别计时），超时或服务关闭时直接 `session.close({ drain: false })` 取消 `StartAttempt` 并回收子进程，避免卡在命令链上；Agy 换号同时改模型时，`queryModels` 先在会话命令之外向目标账号查模型，一并计入合计时限，关闭服务时立即放弃等待（查询进程由适配器 10 秒时限或宿主关闭回收），随后的配置直接用驱动 60 秒缓存；换号失败退回时除账号绑定外还把会话记录里的模型和强度还原成换号前的值（`switchAccount` 的 `restore` 参数）；Agy 换号加载前同步目标配置并回读 `s.state().settings.model` 到 `config`，确保 `set_model` 被拒时配额换号能检出模型未切换并回滚；宿主配置同时还原并重新广播，Claude 也一样；换号途中用户自己改过的模型和强度不还原（`notePicked` 只记与当时显示值不同的项），退回后照常下发给原账号，原账号不支持所选模型或强度时才还原这两项并提示一次。`Manager.shutdown` 在原时限内等进行中的换号退回，之后才能关库。
- `mainEngine.ts` 空闲态 CLI 异常退出（`prior.status === 'idle'` 且无活跃回合/压缩）不登记 `onStopped`，避免误触发 60s 自动重试；关闭期间 `syncCards()` 跳过写盘，保留未答复问题供重启或换号后续答；`Manager` 收到磁盘上仍存在的 stale 旧卡答复时跳过 `runner.reply` 统一走 `completeStalePromptReply`；Claude 会话内重启命令行（压缩等）时，`localProcess.ts` 按会话当前配置决定超强模式；`markInputsChanged()` 与 `liveApply()` 同步置 `dirty` 与 `liveChangedAt`，空闲 `arm()` 满足 `compactedAt > liveChangedAt` 时通过 `onTasksEmpty` 触发压缩后重建，`runtime/operations.ts` 对已 `enforced` 的 `next-start` 不再立刻重启（302f91e4、9c941447、d6009430、0dd9b5ed）。

- 草稿查询不占用默认引擎，Claude 优先显示最近的工具清单。订阅只观察队列。不要调用 warm 代替查看，它可能继续投递。换号用信箱 hasBlockedDelivery 判断交付中或未决，待发另看 hasPending；草稿清理用 hasOutstanding 连同未结束回合和首次打开记录一起查。撤销分叉和清理空草稿用 forget，换端口只 detach。
- 重启后还没收到实时用量时，上下文面板用已保存的 lastContext（Manager.knownContext → DualApplication.savedContext）。实时值优先，实时的 0 也算有效；引擎对不上、没有记录或用量未知时留空。引擎库还没打开时由 store.ts 的 readRecord 只读查询，不建库，不启动引擎服务、进程或探测。
- lastContext 的保存时机（runtime/session.ts）：回合结束；空闲时收到有数值的用量；手动、自动、借号压缩完成（回合内也立即写）；回退成功或事后补完（作废）；从原生历史查到已压缩但完成事件丢失（作废）。压缩期间引擎没报新用量时，用完成事件自带的估算，没有估算或数值与压缩前相同就记为未知，不再显示旧值。压缩失败、回退被拒绝不改。分支新会话不带用量。作废后驱动缓存里更早的用量不采用。
- 运行中的会话查询用量失败时，回退到内存或已保存的用量，两者都没有才算失败（Manager.fetchContext）。引擎报未知时 Manager 删掉内存旧值。
- 未确认输入原序保留，不自动重投、换号或降级。CLI 单独退出和宿主异常退出须分开验证。合成宿主异常退出后两家保留预留行，Codex 单独退出仍有误确认为已交付的风险。
- 分支使用新应用编号并另存原生编号。`recoverFork` 在宿主关闭后不再处理迟到的成功或失败，400/404 也不撤销登记或标未读。失败时只退出本次临时创建且仍未被其他操作接手的空闲源实例。Sessions.fork 先写完整标题，再独占发布。同卷不支持硬链接时回退复制，复制中可能看到不完整文件。原生分支成功后宿主失败仍可能留下原生记录。缺少本地历史不能证明原生会话已消失。
- Claude 的本地历史分支没有独立的驱动分支编号。Manager.forkSession 仍须复制来源配置和绑定工具快照，避免分支第一次查询上下文时选错模型。查询已归档的会话时可能启动探测进程，不能把草稿的静态查询结论套用到旧会话。
- 软删除不清回执。永久删除由 Trash 校验整组路径，Manager.preparePurge 拒绝在途任务、暂扣、待答复、换号和未确认输入，等待空闲实例关闭后才删文件和本机会话表。不要据此假设远端线程或原生账号目录也被删除。
- 关闭服务时先停止会话，等已获准的永久删除结束，再释放注册中心和账号服务。替换前的关闭错误仍须可见。模型查询等待进程关闭，通用版本探测和终止辅助进程的退出窗口另核。回退需排空并备份当前数据库、投递回执和历史，保持 SQLite 账号体系，详见[账号回退说明](../../account-sqlite-rollback.md)。

## 账号占用和进程退出

`RuntimeRegistry` 在 `bindGate` 绑定原始排空回调后再监听进程。`acquireSessionUse` 只在带会话编号的进程入闸后申请，拒绝或异常立即退闸；单纯查模型不占用。实际退出、独占排空和停机共用同一条释放路径，不能用运行器的 `exited` 通知替代。Manager 的主会话租约独立于进程租约，两边各自释放。

## 一次性调用与定时任务

`engine/host/oneshotRunner.ts` 先按候选、排除名单和执行代次选账号，再用注册中心的实际放置判断是否检查本机命令行。无候选报账号不可用；选中后缺命令行由该账号的 `ready` 报错，自动路线可继续换号。虚拟机账号只由沙箱检查安装，未安装返回 `VM_CLI_REQUIRED`，不会因此下载或回退本机。翻译待命仍排除虚拟机账号。`vm/testkit.ts` 的 `syntheticVm` 提供合成客体、内存链路和宿主 I/O 记录，限串行测试，结束须 `dispose()`。

`server.ts` 的 `createEngineTextFactory`（`translate/engineText.ts`）复用原候选顺序、指定账号和执行代次，并启用 `actualModelOnly`：以引擎的 settings 或 usage 报告为准，Pi 预热时也接收模型；没有报告便省略，不用请求或绑定的模型冒充实际结果。单次会话仍在执行后关闭。强度与图片查询按注册中心、机器、引擎、账号和代次共用 60 秒模型目录，账号或引擎变化时失效。仅 Claude 无人值守临时一次性调用允许显式菜单外别名，打开时不再重复查询目录；启动后仍校验已知模型的强度。普通会话和自动化不放宽。

定时任务复用编号时先查持久记录的用途，不能以进程是否已打开判断归属。`scheduleNotice` 将旧会话和主会话交协调器，按业务编号去重，自动化通知经 `HostSessions.tell` 核对用途后排入原会话，投递结果不明不换路重发。系统来源本身不豁免暂扣。`createGlobalNotifier` 仅转发自动化会话帧，不负责消息送达。

## 验证边界

合成测试仍有 Claude 立即发送原轮缺终态、工具策略变化后再次启动、已答卡片残留、Codex 图片重复和通知时序问题。忙碌交接、单张意图卡取消、控制请求、尾部损坏和崩溃恢复须单列。正式性能取界面收到的首个非空顶层 text_delta，完整答复与合成进程均不能代替官方样本。
