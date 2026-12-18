# F 上层服务接线说明

## 当前进度 / 剩余事项

- 已完成 `server/src/engine/consumers/` 下全部第 1 步实现与测试：
  - 原有：`session.ts`、`turn.ts`、`automation.ts`、`oneshot.ts`、`delegate.ts`、`main.ts`、`cards.ts`、`routes.ts`、`routes.test.ts`。
  - 新增：`bridge.ts`、`bridge.test.ts`、`core.test.ts`、`automation-oneshot.test.ts`、`delegate.test.ts`、`main.test.ts`、`unseen.test.ts`。
- 覆盖范围：主会话、委派（候选排序、并发槽位、额度用尽换号）、自动化、一问一答全部只依赖第一层 `Engine`/`EngineSession` 接口；没有按引擎名分支。
- 已在 `delegate.ts` 定点修复两处测试暴露的问题：
  - 候选账号全部失败时，错误优先级固定为 `MODEL_UNAVAILABLE` > `ACCOUNT_UNAVAILABLE` > `ACCOUNT_NOT_FOUND`，不再被后面的 disabled 账号覆盖。
  - 额度用尽记录同时覆盖「指定模型」和「未指定模型的默认模型」两种查询，避免默认路线换号后下一次仍把耗尽账号视为可用。
- 本轮验收修复（均在本组范围内）：
  - `bridge.ts`：有效游标/当前水位重连时立即放行 watch 缓冲；需要快照或补发时，watch 帧排在快照帧/全部重放帧之后（补发追到订阅时水位后才放行）；订阅按 `request`/`request.closed` 自己维护请求列表，不依赖 `MainSession.track` 迭代时序；除 `mode:'later'` 外，发送前按 `describe().capabilities` 预判 `steer`/`queue`，不靠 `UNSUPPORTED` 重发（能力可用但 `send` 抛 `UNSUPPORTED` 时只调用一次并回 error 帧）。
  - `oneshot.ts`：最终文本优先级为非空 `end.text` > 首个完整 assistant 帧 > 已累计增量；完整帧只采纳第一个，完整帧之后忽略 delta；完整帧与已输出增量是前缀关系时只补发剩余后缀，非前缀关系时不追加完整帧（已发增量无法撤回），最终仍以首个完整帧为准；只渲染 `onDelta` 的调用方在非前缀关系下可能看到与最终 `text` 不同的临时文本，应以返回的 `text` 为准。
  - `delegate.ts`：额度耗尽记录同时按指定模型与账号级通配查询生效，成功只清除该指定模型的记录，不删除账号级兜底记录；`retryAt` 前 limited 账号不参与自动选号，就绪账号槽位满时只排队等待就绪账号槽位，显式账号或 `pinAccount` 指向 limited 账号时直接报 `QUOTA_EXCEEDED`，不换号也不执行；换号时每次按当前额度状态重新选择目标，等待目标槽位后再复查一次，无就绪账号时报 `QUOTA_EXCEEDED`；`pinAccount` 指向 limited 时报错不回退 `defaults`/后续路线；启动失败后仅当本路线还有未尝试且当前就绪的账号才同路线换号，否则抛 `StartFailure` 走 `defaults`/后续路线回退（limited 不算未尝试候选）；返回形态规则：尚未执行任何回合即失败（还没建立会话、pin 指向 limited）→ reject，已执行过回合后才失败且无可用账号 → 一律 resolve `outcome:'error'`、`info` 为最后执行的账号，`error` 保留该账号的原始错误（额度失败为 `QUOTA_EXCEEDED`，登录失效为 `AUTH_REQUIRED` 等，不改写为 QUOTA_EXCEEDED）。
  - `main.ts`：`cancelRetry` 对已 `stopped` 且无 `retryAt` 的记录幂等早退；`MainSessions.attach` 已有 `current` 时复用当前句柄并只刷新会话元数据，不关闭 registry 返回的新包装句柄。
  - `session.ts`/`routes.ts` 生产代码未改；仅补 `resumeSession` 的 `ACCOUNT_NOT_FOUND`、`runTurn` 同 `messageId` 重复投递、`routes` invoke 白名单与非法字段测试。
- 剩余事项（均属第 2/3 步，不在本组改动范围）：
  - 生产 HTTP/WS/Manager/DelegateJobs/Scheduler 尚未切到本组模块；未改 `server.ts`、`manager.ts`、`http.ts`、`delegate/*`、`scheduler/*`。
  - 未接真实引擎/CLI/账号/网络/虚拟机/远端机器，未做旧数据迁移与真实 UI reducer 联调。
  - 浏览器桥尚无生产连接；第 2 步由 `server.ts` 的 WebSocket 入口调用 `EngineSocketBridge.addClient/removeClient/handle`。
  - `usage.turnId` 增补只约束生成 `usage` 的驱动；F 组不生成 `usage`，`unseen.test.ts` 的假驱动已带 `turnId` 覆盖该字段能被运行时接收。
- 验证结果（在本工作树执行）：
  - `cd server && npx vitest run src/engine/consumers` → **7 个测试文件、77 例全部通过**（2026-12-17 复核）。
  - `npx tsc -p server/tsconfig.json --noEmit` → **0 条错误（含 consumers 目录）**。
  - 回退/自证变异：本轮把启动失败判断改回 `accounts.every(attempted)` 后 `delegate.test.ts` 失败 2 例（含新增“启动失败遇同路线 limited 账号仍跨路线回退默认路线”），按 sha256 恢复修改版后 77 例全过；此前两轮 6 个变异记录仍成立。`session.ts`/`routes.ts` 生产代码未改。
  - 未提交、未推送；只改 `server/src/engine/consumers/` 与本文。

## 模块与用法

| 文件 | 职责 / 主要接口 |
|---|---|
| `session.ts` | `accountRef`、`checkBinding`、`openSession`（chat/delegate/automation/oneshot；无人值守与临时会话标志）、`resumeSession`（绑定/用途/可续接/账号可用性校验）、`configure`（逐字段失败抛 `EngineFault`）、`restrictedResources`、`displayText`。 |
| `turn.ts` | `runTurn`（发送前水位、短回合同步结束、按消息所属 turnId 过滤事件、duplicate/快照/历史恢复、abort 时取消消息）、`cancelMessage`（先 unqueue 再按 turnId interrupt）、`assistantText`。 |
| `automation.ts` | `executeAgent(payload, run, {registry, toolkitCommand})`：拼接提示和回报命令，复用或新建 `automation` 会话，无人值守、只读资源、`ExecutionResult`，异常转 fail、abort 重抛。 |
| `oneshot.ts` | `oneShot(registry, request)`：按路线尝试临时会话；首个增量前允许回退；最终文本优先非空 `end.text`、其次首个完整帧、再累计增量；完整帧只采纳一次、前缀增量去重只补发剩余后缀，非前缀不追加；超时/取消；finally 关闭；返回 `{info, text, turnId}`。 |
| `delegate.ts` | `DelegateService`：`candidates`/`run`/`updateLimit`；路线冻结、显式账号与续接不换号、并发槽位、额度/临时错误重试、额度耗尽换号并转移名额（每次按当前额度状态重选目标、等槽位后再复查；启动失败无同路线就绪账号时抛 `StartFailure` 跨路线回退）、limited 账号不参与自动选号且仅排队就绪槽位（显式/ pin limited 报 `QUOTA_EXCEEDED`，pin 不回退默认路线）、账号级通配额度记录（成功只清指定模型）、返回形态（未执行回合失败 reject；已执行回合失败无可用账号 resolve 最后执行账号结果并保留原始错误）、`meta.retryOf`、`onSession/onQueued/onRetry/noteQuota`。 |
| `cards.ts` | `SessionCards`：question/plan 请求同步、计划/意图/压缩卡倒计时、hold/retime、reply 校验与 onApproved、cancel。一个会话只有一组计时器；浏览器断线不重建。 |
| `main.ts` | `stopInfo`、`MainSession`（事件镜像、cards 同步、stop 落盘/自动重试/到点 onReset、watch/publish、hostSnapshot/refreshHostCards/refreshDecisions、send/configure/cancelQueued/rewind/interrupt/detach、`cancelRetry` 对已 stopped 且无 retryAt 的记录幂等早退）、`MainSessions`（active 共享观察者、open/resume/observe/deliver/updated/release/dispose；`attach` 已有 current 时复用当前句柄并刷新元数据）；配置 `MainOptions.decisions` 时在 `turn.end`/`compaction` 驱动压缩周期与纪要提醒。 |
| `routes.ts` | `engineRoute(sessions, method, url, readBody?)`：全部 `ENGINE_ROUTES`（engines/accounts/models/quota/tools/skills/mcp/policy/session/context/invoke），严格参数校验、HTTP 状态映射、`invoke` 能力白名单。 |
| `bridge.ts` | `EngineSocketBridge`：浏览器 WebSocket 消息桥；复用 `ServerMsg`（契约已含会话帧可选 `epoch/seq`），仅保留 subscribe 顶层 `epoch/seq` 兼容旧前端；订阅维护请求列表与 watch 缓冲（有效游标即时放行；快照/补发追到订阅水位后才放行 watch）；除 `later` 外发送前按能力预判 steer/queue；提供 `addClient/removeClient/handle/dispose` 与给 G 组 mirror 用的原始事件 `subscribe(sessionId, after, receive, machine?)`。 |

### 纪要与压缩接入语义（P1-a）

- 正常结束判定：契约 `EngineTurnEnd.outcome` 只有 `'ok' | 'interrupted' | 'error'`（`shared/src/engine/contract.ts:469-477`），只有 `outcome === 'ok'` 视为正常结束；对应旧 runner `info.ok = !stopped && !turnInterrupted && turnOk`（`claude/runner.ts:3198-3200`、退出路径 `3359`、`3365`）与旧 manager 仅在 `!interrupted && ok !== false` 才启动压缩（`claude/manager.ts:3408-3449`，`3411`、`3414`、`3429`）。
- `MainSession.track` 在 `turn.end` 总是 `takeCompactRequest`：仅 `ok` 且有请求才 `invoke('compact','start',{focus})`；`interrupted`/`error` 取出的请求直接丢弃，不跨回合保留，同时调用 `resetCycle` 复位压缩前清单周期（旧实现中断清 `turnCompactRequested/checklistIssued`，`runner.ts:2611-2616`；回合收尾清请求并在中断时清清单，`runner.ts:3210-3216`、`3373-3376`）。`invoke` 同步抛错或返回的 Promise 被拒绝时发 error 帧并 `resetCycle`；`compaction` 进入 `failed` 时 `resetCycle`，只有 `done` 才 `markCompacted`（清清单标记并排队一次压缩后纪要提醒，行为与旧实现一致）。
- Pi 适配器在普通 chat 回合取压缩后提醒；提醒取出后若 `requireIdle` 抛错或 prompt RPC 同步抛错/异步失败，经 `returnReminders` 宿主操作还给 `DecisionHost`，下一正常回合仍可收到；prompt RPC 成功后不归还，避免重复下发。

### 浏览器桥协议与兼容映射

- 契约类型与桥兼容层：
  - 出站 `BridgeMsg = ServerMsg`（`shared/src/protocol.ts` 已给会话事件/快照帧加可选 `epoch/seq`）；订阅 snapshot 派生的快照帧（`status/mode/stop/replay/queue/prompts/delegates/browser_cards/vault_cards/decisions/settings/context`）全部附该 snapshot 的 `epoch/seq`，事件派生的帧附事件游标；只有 live watch 帧（`stop/prompts/delegates/browser_cards/vault_cards/decisions` 等由 `MainSession.watch` 发布的帧）不携带游标。`decisions` 帧仅在配置了 `MainOptions.decisions` 宿主时发送，未配置时不发。
  - 契约入站 `subscribe` 已带 `after?: { epoch, seq }`；`BridgeClientMsg` 只局部保留 `subscribe` 顶层 `epoch`+`seq` 兼容旧前端；`unsubscribe` 不使用 `machine`（只按 `sessionId` 清当前客户端订阅），其余会话操作消息可带可选 `machine`；`send` 的 `id` 缺失时用 `randomUUID()` 补齐（兼容旧客户端）。
- 订阅语义：
  - 无游标/游标失效/epoch 替换：`EngineSession.events(after)` 先产出 snapshot，桥映射为旧快照帧并全部附该 snapshot 的 `epoch/seq`：`status`、`mode`（有 permissionMode）、`stop`、`replay`（当前回合消息）、`queue`、`prompts`、`delegates`、`browser_cards`、`vault_cards`、`decisions`（仅配置了 `MainOptions.decisions` 宿主时发送，经 `bridge.ts` 转发）、`settings`（有 model/effort/permissionMode 任一存在时）、`context`（有 `detail` 时）。
  - 同 epoch 有效游标：只转发游标之后的事件帧，不重发完整快照；游标恰在当前水位时立即放行订阅期间缓冲的 watch 帧；若游标落后，缓冲的 watch 帧在补发事件追到订阅时水位后才放行，保证全部重放帧都排在 watch 帧之前；若需要等待快照，watch 帧排在快照帧之后。已知兜底（接受为已知项）：`info()` 探测订阅时水位失败且游标落后多条时，拿不到水位只能退回首个事件/snapshot 放行 watch（避免订阅永久挂起），此时 watch 帧可能夹在剩余重放帧中间。`request`/`request.closed` 同时产出当前 `prompts` 帧，请求列表由订阅自身按事件维护（不依赖 `MainSession.track` 迭代时序），断线期间新增的卡片也能在补发时恢复。
  - `unsubscribe`/`removeClient` 会 abort 迭代器并置 stopped/active 标记；异步等待中的旧订阅不会再转发（满足 G mirror「注销后不得再转发上一次订阅事件」）。重复订阅替换旧订阅；草稿/不存在会话先回旧空快照（status idle、空 queue/prompts/卡片），`send` 后自动挂到新 `MainSession`。
  - 原始 `bridge.subscribe` 直接透传 `EngineEvent`（含 snapshot/usage/compaction 等旧 `ServerMsg` 无法表达的事件），供 G 组 mirror 使用。
- 事件到 `ServerMsg` 映射：
  - `message` → `event { e: data }`（客户端 reducer 不变）。
  - `status` → `status`；`turn.start` → `status running`；`turn.end` → `status idle/error`；`closed` → `status exited/error`；相同 status/error 去重。
  - `queue` → `queue`，`EngineQueueItem` 映射为旧 `QueueItem`：`messageId→id`、`content→displayText`、`mode: queue→later`、`steer/now→next`（旧 `source/meta` 无字段，见契约问题）。
  - `settings` → `settings { applied: {model?, effort?} }`，有 `permissionMode` 时另发 `mode`。
  - `context` → 仅当 `EngineContextUsage.detail` 存在时发 `context { usage: detail }`。
  - `request`/`request.closed` + `MainSession.watch` → `prompts`（倒计时/hold 字段直接取 `SessionCards.list()`；桥不新建计时器）；`stop/prompts/delegates/browser_cards/vault_cards/decisions` 由 `MainSession` watch/hostSnapshot 提供，`refreshHostCards()` 触发全量刷新；`decisions` 仅在配置了 `MainOptions.decisions` 宿主时提供。`refreshDecisions()` 推送一次带游标的 decisions 帧。
  - 旧 `ServerMsg` 无对应变体的 `usage/phase/background/egress/notice` 不转成旧帧；`compaction` 仅 `failed` 时映射为 error 帧（超时文案为压缩超时，运行/完成不出帧）；G 组新 UI 走原始 `subscribe`。
- 客户端消息处理：
  - `subscribe`/`unsubscribe`；`send`（`isNew` 用 `config.engine` 或 `options.defaultType` 打开会话，`account` 作为新会话账号；`mode:'later'` 直接 `queue` 且不探测能力；其余模式在发送前按引擎 `describe().capabilities` 判断 `steer` 且无 `disabledReason`，有则发 `steer`，无能力或探测失败直接发 `queue`；不再依赖 `UNSUPPORTED` 失败重发，能力可用但 `send` 抛 `UNSUPPORTED` 时返回 error 帧；`replyTo/peer` 写入 `meta`，`peer` 同时作为 `source:'peer'`；发送者自动订阅）。
  - `interrupt`；`queue.cancel`（先取原文再回 `queue.cancelled {ok,text?}`）；`queue.sendNow`；`rewind`（回 `rewind.result {reqId,targetId,ok,prefillText?/error?}`）。
  - `config`（model/effort 通过 `MainSession.configure` 更新；`permissionMode` 通过 `plan.set` 切换，不支持时返回 error 帧）。
  - `prompt.reply`（走 `SessionCards.reply`，返回 `prompt.reply.result`；失败统一回 stale）；`prompt.hold`/`prompt.retime`（更新后由 prompts 广播）。
  - `retry.now`/`retry.cancel`（走 `MainSession.retry/cancelRetry`）。
  - `delegate.stop`/`delegate.send` 属于宿主委派业务，桥只校验参数并调用可选 `onDelegate` 回调；未注入时忽略，留给第 2 步 DelegateJobs 接线。
  - 桥不处理全局帧（`sessions.changed`、`account.changed`、`sidebar.changed`、`drain.state` 等），这些仍由宿主入口负责。

## 新旧入口对照与可删旧代码（第 2 步）

| 旧入口 / 代码 | 新入口（本组） | 说明 |
|---|---|---|
| `claude/manager.ts` 会话打开、发送、配置、中断、撤回、抢发、回退、重试、stop 记录、prompt 倒计时与 reply | `MainSessions` / `MainSession` / `SessionCards`；桥处理对应 ClientMsg | Manager 中这些会话编排与引擎分支在完成切换后可删；凭证/账号面板/账本/全局广播等宿主能力保留。 |
| `claude/manager.ts` WebSocket `subscribe` 快照与事件转发、`handle` 全部 ClientMsg 分支 | `EngineSocketBridge`（`server.ts` 每连接 add/remove，消息交 `handle`） | 旧 `emit`/`subs`/重放缓冲/重复计时器逻辑可删。 |
| `claude/runner.ts` 主引擎回合、队列、控制请求、event 缓冲、turn end 编排 | `Engine`/`EngineSession` 第一层接口 + `runTurn`；主会话由 `MainSession.track` 消费事件 | 旧 runner 可随适配器切换逐引擎删除；不要再在消费者外按引擎名分支。 |
| `delegate/jobs.ts` 等委派编排（候选选择、并发名额、换号、重试） | `DelegateService` | 保留 DelegateJobs 的持久化/工具协议/宿主 UI 快照，内部执行改调 `DelegateService.run` 并显式传路由/账号；旧的按引擎后端选择逻辑由上层 config 决定。 |
| `delegate/backend.ts` 及 `claude`/`agy`/`codex`/`pi` 等旧后端适配 | 第一层 `EngineAdapter` / `EngineDriver`（其他组）+ `DelegateService` | DelegateService 只认 `DelegateRoute` 与 `EngineRegistry`；旧后端目录在第 2 步切换到适配器后删除。 |
| `scheduler/executors/agent.ts` 的 Claude 特判与旧 `backend.run` 调用 | `automation.executeAgent` | Scheduler 继续负责任务/触发/判定/报告；只把执行体换成本函数，保留 `onSession`、abort 与 `ExecutionResult` 契约；`readOnly` 通过 `restrictedResources` 落实。 |
| `translate/*`（`auxiliaryText.ts`、`acpRunner.ts`、`claudeRunner.ts`、`codexRunner.ts`、`piRunner.ts` 等）与各辅助调用 | `oneshot.oneShot` | 翻译/一行摘要等辅助调用按 route 列表逐个尝试临时会话，不再各自维护引擎子进程。 |
| `http.ts` 中引擎列表/账号/模型/额度/工具/Skill/MCP/策略/会话配置/context/invoke 路由（若存在） | `routes.engineRoute` | HTTP 入口只做鉴权、限长、body 解析与 JSON 响应；路径、参数校验、错误映射全部在 `engineRoute`。 |
| `server.ts` WebSocket 连接管理 | `EngineSocketBridge.addClient/removeClient/handle` | 保留 Host/Origin/令牌校验、ping/pong、广播帧（全局 changed 等）。 |

可删旧代码的前提是第 2 步完成真实入口切换并通过回归；本组第 1 步没有删除任何旧文件。

## 目录外依赖

生产代码（均在本组目录外，但为当前刻意保留的依赖）：

| import | 所在文件 | 用途 / 第 2 步处理 |
|---|---|---|
| `../../stops.js` | `main.ts` | `MAX_AUTO_RETRIES`、`RATE_LIMIT_BUFFER_MS`、`RATE_LIMIT_FALLBACK_MS`、`transientRetryDelay`。与旧 stop 策略保持一致；`StopInfo` 落盘和自动重试调度仍归宿主时保留，后续若迁移宿主常量再改 import。 |
| `../../delegate/limiter.js` | `delegate.ts` | 复用现有 `WorkspaceLimiter` 与 `accountLimiterKey`/`remoteLimiterKey`（并发名额、换号转移避免死锁）。属于跨组共享运行限制器，第 2 步保留。 |
| `../../scheduler/judge.js` | `automation.ts`（仅 type） | `ExecutionResult` 返回值类型；Scheduler 仍拥有该类型时保留，或第 2 步迁移到 shared 后再改。 |

其余生产 import 仅 `@cosyee/shared`（契约/状态/协议类型与常量）和 `../contract.js`（第一层接口、`EngineFault`/`fault`），以及 Node 内置模块（`node:crypto`、`node:timers/promises`）。没有 import 其他适配器、Manager 或热点文件。

测试依赖（不进入生产构建）：`vitest`、`@cosyee/shared`、`../contract.js`、`../testing/mock-engine.js`、`../runtime/testing.js`、`../../delegate/limiter.js`、`../../stops.js`、`node:crypto`、`node:os`。测试只用假引擎与内存注册中心，不启动真实 CLI、网络或用户目录。

## 契约问题 / 缺口清单

1. **WebSocket 游标已入契约**：`shared/src/protocol.ts` 的 `ClientMsg subscribe` 已带可选 `after?: { epoch: string; seq: number }`，会话事件/快照帧已带可选 `epoch?/seq?`；`bridge.ts` 的 `BridgeMsg = ServerMsg`，仅保留 subscribe 顶层 `epoch`/`seq` 兼容旧前端。`ServerMsg` 也已包含 `engine.topology` 等新增帧。G 组 `mirror.ts` 的 `SubscribeEngine` 目前由 `EngineSocketBridge.subscribe` 适配。
2. **`EngineQueueItem` 与旧 `QueueItem` 差异**：字段名/内容形态/mode 枚举不同；桥映射 `queue→later`、`steer/now→next`，`now` 无法在旧队列 UI 区分，`source/meta` 丢失；旧 `QueueItem.held`（compact/restart 暂存）在引擎新模型中无对应。若第 2 步新 UI 直接读 `EngineEvent` 可保留完整语义。
3. **`EngineSettings` 与旧 `AppliedSettings` 差异**：新 `effort: string | null`，旧为 `Effort` 联合；`ultracode/ultracodeAvailable` 新模型无字段。桥只映射字符串 effort 与 model，其余字段丢弃。
4. **`EngineContextUsage` 与旧 `ContextUsage` 差异**：旧 `context` 帧需要完整 `ContextUsage`，新结构只在 `detail?: ContextUsage` 存在时可无损映射；无 detail 时桥不发 `context`（旧 UI 会退回 HTTP context 读取）。live context 事件同理。
5. **`EngineRequest` 与 `PendingPrompt` 差异**：`requestId→id`；计划卡倒计时 `seconds/deadline/held/paused/remainingMs` 只在 `SessionCards` 维护，桥读取 `cards.list()` 补齐，绝不另起计时器；stale 请求的续答与旧持久化卡片映射仍需第 2 步按 RuntimeStore 数据验证。
6. **`EngineError` 与旧 `ServerMsg.status.error?: string` 差异**：桥只把 `error.message` 放入 status，错误码/重试时间不体现在旧 status 帧；停止详情通过 `StopInfo` 由宿主 `MainSession` 发布。
7. **旧 `ServerMsg` 缺新事件类型 / 新引擎缺 `waiting` 帧**：`EngineEventMap` 的 `usage/phase/background/compaction/egress/notice` 在旧 `ServerMsg` 无对应帧，桥跳过（不影响旧 reducer，但旧 UI 看不到新状态）；反向缺口是旧 `ServerMsg` 有 `{ t: 'waiting'; waiting: WaitingDetail | null }` 帧，但新引擎事件没有 waiting 类型、桥也不产出该帧，旧 UI 需要等待明细时暂无来源。G 组新 UI 应使用原始 `EngineEvent` 订阅；如要逐步迁移旧 UI，需在协议增补对应帧或约定通过 `state` 快照字段渲染。
8. **旧客户端可能缺 `send.id`**：旧类型要求 `id`，但历史客户端可能省略；桥允许省略并生成 UUID 作为 `messageId`（幂等标识）。同时 `delegate.*` 仍是宿主业务，桥通过 `onDelegate` 注入，不在 F 重写 DelegateJobs。
9. **`OpenSession` 无 `permissionMode`**：桥对 `config.permissionMode` 走可选能力 `plan.set`；引擎不支持 plan 时切换 plan 模式会返回 `UNSUPPORTED`，旧 `SessionConfig.permissionMode` 的语义需上层明确是否允许降级。
10. **停止/重试展示依赖宿主数据**：`StopInfo` 分类、`suggestAccount`、`onReset`（switch/handoff）、`loadStop/saveStop` 由 `MainSessions` 选项注入；`stopInfo` 已按新 `EngineError` 重写分类与上限，但旧 stop 磁盘格式与自动重试调度器的接线未在本组验证。
11. **`automation` 复用缺 `sessionId`**：`payload.session === 'reuse'` 但 `sessionId` 缺失时当前按旧 `executeAgent` 行为新建会话；若新契约希望报 `INVALID_ARGUMENT`，需上层在调度入口先校验（本组未改变旧兼容行为）。
12. **旧 send 的 `mode: next` 能力差异**：新 `SendMode` 中 `steer` 是可选的，`EngineSession` 契约没有直接能力字段；桥仅在 `raw.mode !== 'later'`（可能映射为 `steer` 的 send）前调用 `registry.get(account.type, account.machine).describe().capabilities`，`mode:'later'` 直接按 `queue` 发送不探测。能力探测仅在存在 `id === 'steer'` 且无 `disabledReason` 时把 `next` 映射为 `steer`，否则（包括拿不到能力信息/探测异常）直接按 `queue` 发送，不再依赖 `UNSUPPORTED` 失败后用同 `messageId` 重发；若能力声明可用但 `session.send` 仍抛 `UNSUPPORTED`，桥只调用一次发送并向客户端返回 error 帧，不自动改 queue 重试。代价是符合条件的 send 多一次 `describe` 调用，第 2 步若给会话/宿主补能力缓存可去掉该探测；旧「插话」语义在无 steer 引擎上会静默降级为排队，需在客户端能力提示或上层明确。

## 未测项 / 后续第 2、3 步

- 未接真实引擎 CLI、真实登录账号、网络/代理出口、虚拟机与远端机器；假引擎只验证第一层契约行为与消费者编排。
- 未接生产 HTTP 入口（鉴权/限长/JSON 响应）与 WebSocket 连接（Origin/令牌/ping）；桥单测直接调用 `EngineSocketBridge.handle`，`unseen.test.ts` 用自定义 `unseen` 引擎跑通主会话、委派换号、自动化、一问一答。
- 未做旧会话/旧数据迁移与真实 Web UI reducer 联调；游标在真实断线重连、卡片倒计时跨刷新、stop 落盘重启、委派持久化/恢复上的表现需第 3 步实机验证。
- 未测并发大流量/事件缓冲截断（`snapshot.truncated`）下的浏览器映射；桥只透传当前 `turnMessages` 与 trace 状态。
- 未处理 `delegate.stop/delegate.send` 的宿主业务实现与全局广播帧（请第 2 步在宿主入口保留/接线）。

## 变异记录

- `7f11ba30` 的 7 处变异无法从提交说明和测试结构逐一还原。原清单未留档，验收方独立变异 13 处、12 处被抓到，存活 M10 已由本次补测。
- 本次复验 M10 时，Vitest 在内存中删除 `server/src/engine/adapters/pi/driver.ts:235` 同步抛错分支的 `returnReminders` 调用。`driver.test.ts` 共 12 例，只有新增的同步抛错用例失败。下一回合的 prompt 只有 `hello`，缺少纪要提醒。
- 关闭变异后，`driver.test.ts` 的 12 例全部通过。恢复后 `driver.ts` 的 SHA-256 与变异前一致，均为 `f08bec1b0b594848d568e100764671eff48685063fb808da12decd119ee3b86f`。
