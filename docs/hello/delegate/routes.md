---
paths:
  - server/src/toolProfiles.ts
  - web/src/app/useToolDraft.ts
  - web/src/app/useSubagents.ts
  - server/src/delegate/routes.ts
  - server/src/delegate/routing.ts
  - server/src/delegate/turn.ts
  - server/src/delegate/resumeRouting.ts
  - server/src/delegate/routing.test.ts
  - server/src/delegate/tools.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/execute.ts
  - server/src/delegate/execute.test.ts
  - server/src/delegate/mcp.ts
  - server/src/delegate/agents.ts
  - server/src/delegate/record.ts
  - server/src/delegate/limiter.ts
  - server/src/delegate/failure.ts
  - server/src/delegate/recovery.ts
  - server/src/delegate/recovery.test.ts
  - server/src/delegate/quota.ts
  - shared/src/protocol.ts
  - web/src/ui/context/cost.ts
  - web/src/ui/context/Subagents.tsx
  - web/src/ui/context/Subagents.css
  - web/src/ui/context/styles/warm-stone.css
  - web/src/ui/context/useRowTip.tsx
  - web/src/ui/context/routeControls.tsx
  - web/src/ui/context/ModelRoutePicker.tsx
  - web/src/ui/tasks/AgentRoutePicker.tsx
---

## 概要

- 续聊传 cwd 会报错；完成通知或 delegate_stop 都能给出 result_id。
- 执行端在普通信箱迁移后、开闸前撤回来源会话缺失或编号不合法（isSafeId）的排队消息，启动扫描也复核。已确认或缺失的消息无需撤回；未决回执不挡其他会话，在线结束和取消都不能提前终结未决轮，取消标记不跨重启，重发清除标记。重发后按新号开轮，普通收尾与来源失效收尾都联查当前轮与任务，复核编号、所属会话、对端和非终态。普通收尾要求来源有效，按预期编号补发还要核对凭证；`failSource` 在本地写错事务内确认来源仍非法，撤回等待期间已修复或换号的不覆盖、不回传。手动和运行层重发都在核销时按会话与消息编号查协同轮来源；无效或协同库不可读的远端任务禁止重发，取消其他轮不改变资格。撤回等待后管理器重取执行回合，仅在输入编号属于原消息或其续接链时按回合号中断；确认别轮不覆盖当前跟踪。空闲通知可能先于驱动清除回合号；重试取消再次返回中断时，只有会话已空闲且有效尾号已有提交结果才继续补发，否则保留取消请求和用量等待下次通知。确认或放弃非法轮即本地记错；合法轮放弃回传已取消、确认按重启运行轮处理、重发沿凭证换号。启动时按最终凭证补做跨库收尾。协同库关闭或执行器停止时不查库。无有效来源轮只在本地记错，不跟踪、不回传。执行端无法确认来源会话在对端是否已删除。
- 跨机任务固定首次信封的来源机器和来源会话，追加不改来源，提前取消也按机器和会话隔离。发起端发送、重接和处理回包均核对本地归属，旧轮回包不更新新轮；没有远端待处理记录时中断，不能按原提示重发。换号、换后端只改绑定，不得换归属。

委派路线 = 账号类型（group，唯一决定 backend）+ 模型 + 强度，配在 `SubagentConfig.delegate`：`default` 是默认路线，`agents[类型名]` 是代理类型自己的路线。生效优先级是代理类型自己的路线 > 默认路线；智能体定义只提供模型与强度兜底，不改变账号类型路线；后端不接受强度时（Kiro CLI）不传兜底强度。

- 委派计费：总览和浮层共用 `resolveSubagentBilling`，按实际 backend + accountId 查账号。总览把活动摘要和已加载轮次的路线放进同一索引，不用等历史轮次加载。Agy、CodeBuddy、Codex 的 chatgpt、Pi 的 oauth 是订阅，API Key、Pi 自定义接口和 DSH 按量。账号或登录方式不明时不判订阅或混合，仍展示用量和估算金额。
- `routeStatus` 按生效项查 `backendMcpTransports`，仅空列表（Agy、Pi）标 `mcp:false`；Claude 原生读取也算支持。传输声明不保证运行时协商成功。
- 路线解析（`routes.ts`）：`resolveRoute` 先走类型自己的路线链，取第一个可用类型；整条链不可用才退到默认路线链（原因写进 `fallbackReason`）；默认路线都不可用返回 null。可用 = 该 group 下有可用账号（`accountCandidates` 非空）且额度没被回避。默认路线先按看额度挑，链上全部额度用完时退回不看额度、取第一个有账号的（默认路线额度用完也没别的可退，照样跑）。
- 类型内账号挑选：`accountCandidates` 按「pinAccount → 默认账号 → 其余账号」排，额度用完的挪到末尾。`recovery.ts` 的 `judgeResult` 先区分打断、正常回答和报错；`failure.ts` 分类后，`effectiveFailure` 将等待超过两分钟的限流按额度用完处理。`turn.ts` 记额度后由每轮新建的 `TurnRecovery.next` 决定同账号退避重试（最多 3 次）、同类型换号、回退或结束，按需查询候选和路线链。退避后有会话按最新记录复核，无会话按本代选定账号复核。无会话账号停用或不可用时复用失败候选筛选和换号流程，指定账号或没有备选则报错；若后端登记的账号与所持名额不同，用 `transferSlot` 转移名额和占用，不迁移已登记的会话，等到名额再复核账号。换号重置次数，回退还清空失败账号。续聊前由 `resumeRouting.ts` 的 `prepareResume` 复核原绑定，与失败后换号共用 `switchCandidates` 排序。仅额度不足时预检还要跳过额度用完的候选；失败重试则排除本轮已经失败的账号。不换号同步返回，换号后复核代次；`routing.ts` 的 `DelegateRouting.switchAccount` 执行迁移。迁移前取得目标占用，迁移、缓存清理和兜底摘要读取后复核任务代次、会话绑定、两端账号状态及占用代次，再保存绑定、转移名额。探测占用只比较代次，当场归还。
- 链式回退：`SubagentRoute.fallbacks?: SubagentRouteStep[]`（`{group, model, effort}`，各项自己选模型与强度）。同一条路线里 group 只能出现一次（主类型也算，按 group 去重，不是按 backend：claude / api / kiro 三个 group 同属 backend claude）。`sanitizeRoute` / `sanitizeRouteSteps`（workspaces.ts）丢非法项与重复 group，数量上限 = group 总数 - 1；`delegateEfforts` 按共享 `delegatePolicy` 读取路线档位（与任务输入、主会话档位分开），同一声明还提供 MCP 传输和父模型继承策略：Claude 用 `EFFORT_IDS`，Codex 用 `DELEGATE_EFFORTS`（含 persistent），其它委派路线不含 persistent，Kiro CLI 无强度。`routeChain` 把路线展开成单步路线数组（主类型去掉 fallbacks，备选由 `backendForGroup` 推 backend）；`ResolvedRoute.route` 永远是选中的那一步，不带 fallbacks，`chainIndex` / `chainSkipped` 记录第几项与被跳过的原因。`routeAvailability` / `ownRouteAvailability` / `routeStatus` 按链判断（任一类型可用即 ok，`routeStatus[*].chainIndex` 告诉界面生效的是第几项）；`routeStatus` 另有 `group:<类型>` key，仅当该类型有已登录且未停用的候选账号、但全部因运行环境被筛掉时给出受控的版本原因（目前只有 dsh，`filteredGroupReason` 只透出以 `DeepSeek Harness 需要 Node.js ` 开头的原因，每条合格候选各查一次后端可用性）。主备链解析与调度以第一个可用类型及其首选账号为准，备选项的 `model`（如 CodeBuddy 的 `deepseek-v4.1-flash`）只在该备选被选中时随 `routeDefaults` 下发。
- 启动失败（任务还没开始：`initialIsNewSession && responses.length===0 && notStarted`）：同类型全部账号失败后，`TurnRecovery` 记下 `chainFailed`（`{group, own}`）调 `ctx.fallbackRoute`。`fallbackRoute` 顺序：自己链里下一个类型（kind=chain）→ 默认链第一个没失败的类型（kind=default；已经在默认路线上时 kind=chain）→ 同账号默认模型（kind=accountDefault，只做一次）。回退等名额时提示目标后端和账号，暂停、停止或完成都清除等待提示。对外事件统一由 `emitEvents` 隔离消费者同步异常，只记警告。已启动后内部发布抛错则先取消、等后端退出再收尾。目标调用返回 Promise 后，回退说明、带 `fallback` 的路线事件、`job.runRoute` 和活动索引才一起认定重跑；返回前同步上报的模型和会话在启动后合并发路线。同步抛错或没有返回 Promise 不算重跑，后续换号成功也不补记。同轮重试仍等调用返回后再发带回退信息的路线。配置不可用直接跳过的 `skipped` 仍立即显示。从自己的路线改走默认路线后传 `afterDefault`，之后只剩默认链里的下一个类型。没配备选的路线行为与旧版完全一致（没有 `chainInfo` 时不传 `failed`）。
- 持久化：job 的 `persistedRoute` 记实际选中的那一步（单步路线）。需要原链时用 agent 名在当前配置里查（`nextChainGroup`：自己的链里有该 group 就用自己的链，否则用默认链），不把链写进 jobs.json。
- 路线固定：新会话在 `execute.ts` 的 `DelegateExecution.start()` 接到委派时即解析并固定路线（存入 `gen.initialRouted`），立即发 `cosyee_delegate_route` 事件、写 `job.runRoute` 并落盘；排队等名额期间修改子代理设置不影响已派出的委派，`runTurns()` 直接使用固定路线（运行中换账号 / 回退 / 后端上报实际模型时仍正常更新）。前端委派卡片（`resolveDelegateRoute` / `runParams` / `inferRunSource` / `SubagentList`）一律不读当前子代理设置兜底，未收到路线且无模型/用量时显示中性图标占位。
- 续接时还没有会话号的，按本次路线由 `newBinding` 统一确定后端和账号，供名额、租约、路线事件和执行使用。只在后端和账号类型均一致、本次未选定账号时沿用旧账号。远端会话映射和旧活动摘要路线的 `accountId` 共用 `remoteMachine` 解析机器名，重读只去首尾空白、排除空值，不按本地账号格式过滤。远端接回不重新选路线：无论有无会话号，`newBinding` 在启动本代时固定 remote 和信箱机器，缺机器名才查旧远端记录，仍缺则中断。名额、首次事件、执行、失败路线和会话写回都用这台机器，不用本地 `default` 兜底。
- 名额与账号占用分开归还：`execute.ts` 的 `runGen` 通过 `requestSlot` 走同一套本地和远端排队流程，拿到名额后同步登记，在 `try` 中激活本地账号占用。自然结束、出错和普通暂停立即归还名额；停止或强制暂停后 `releaseAfterGrace` 在宽限期结束时只代还并发名额；这一代后端退出时 `finally` 才归还原占用和未移交的目标占用。远端不占本地账号。
- 并发上限（`limiter.ts` / `routing.ts`）：本地委派按**单个账号**全局计数（`account:<family>:<accountId>`，不再按工作区或代理类型区分）；上限存在 `PersistedState.accountMaxRuns`（key `${family}:${id}`，整数 1..64，缺省 `DEFAULT_DELEGATE_MAX_RUNS = 12`，设回 12 删键），由 `POST /api/account-max-runs` 写入并经 `DelegateCtx.maxRuns(family, accountId)` 读取。新会话拿名额时按 `accountCandidates` 顺序（`pinAccount` 存在时只认该账号）逐个 `tryAcquire`，第一个有空位的账号即采用并同步更新 `gen.initialRouted` / `job.runRoute` 及路线事件；同类型全部满额时经 `WorkspaceLimiter.acquireAny` 排队等该 group 内任一候选账号腾出名额（FIFO 公平、可取消、调大上限经 `updateLimit` 立即放行）。续接（已有 `sessionId`）只等原账号 `rec.accountId`；换号和跨类型回退在旧请求结束后由 `transferSlot` 先还旧名额，再按 FIFO 等目标，互换不死锁也不超额。等待沿用运行时限，像退避重试一样支持停止和排空暂停；初次排队、无会话换号、迁移续接或重开、跨类型回退共用 `bindingGuard`。拿到名额后复核绑定记录及后端、类型、账号、会话号，自动换号（含迁移、重开和无会话）及换路线还复核目标状态和租约，目标明确不可用（含未登录）不启动；原会话续接仍只拦停用、移除、清理；若等待中收到迟到会话或发生改绑，归还名额，保留最新登记并提示重新续接，不启动旧目标。提交换绑时同步替换 `gen.binding`，旧回调不能再改任务或登记会话，迟到用量仍记在旧账号；未换绑就停止仍接收迟到会话。已有本地会话显式改用远端代理在修改任务前拒绝，需新建委派。名额键只认会话记录或本代绑定，不读代理的远端标记。远端机器（`remote:<machine>`）仍按目标机器单独计数、沿用默认上限 12。

## 新建委派指定账号

- `delegate_agents` 按名称或描述过滤后，列出每个本地代理当前生效路线下可选的 `account_id`、运行数/上限、排队数，有退场时另列退场数。运行指已获名额的委派（含启动、重试和轮间处理），不是进程数。退场占容量但不算运行，调低上限不打断存量。已有排队提示按变动账号合并到微任务刷新，未变化不推送；回调异常每批只记一条警告，含失败个数和首个错误，回调引发的变动另排一批。多人队列按本批快照通知，避免同步离队使后位漏收。名额仍同步按 FIFO 发放。单队列显示排队总数及位次，多账号显示候选队列中最靠前的位次，不叠加排队人数。名额按委派编号持有，立即取得和从队列放行时都跨键查重，迟到的旧归还句柄不能释放同编号的新名额。`WorkspaceLimiter.details(key)` 按委派编号列出运行、退场和排队者；等待任一候选的任务在每个候选队列各出现一次，不能跨账号相加。只读本地状态，已知额度耗尽的账号标为不可选，没有余额数据时显示未知。
- `delegate` 仅新建本地任务可传 `account_id`。列表和执行共用账号范围、登录、缓存模型和额度校验，指定后只等该账号的并发名额，拿到名额时复查。本代只允许同账号重试，禁止自动换号和路线回退。带会话号续接即使指定原账号也拒绝。后端登记其他账号时，退避重试和同代追加续接都由 `checkRequestedAccount` 在转移名额或执行前报账号不可用，不依赖占用接口。自动恢复从 `PersistedJob.requestedAccountId` 取回限制。未传参数时仍自动选账号。
- 限制跟随本次运行，不写入委派设置。运行中的追加消息仍在本次运行内执行。结束后用 `delegate_send` 续接会开启新一轮，沿用原有的续接和换号规则。

## 中途失效

任务已有输出或工具调用后断掉：同类型换号续接沿用旧行为；同类型全部账号失败后**不切换到其他类型**，路线链配了备选（`ctx.chainInfo(agent, group).hasChain`）时按「账号中途失效」结束。没配备选时仍是普通报错。
- 通知 `error` 字段（`formatDelegateNotification` 截 200 字）只放摘要：`账号中途失效：Kiro 全部账号不可用（额度已用完）；链里下一个可用类型：CodeBuddy。详情见 result_id`（`staleSummary`）。
- 结果正文（`storeResult`、`delegate_result`、前台 `format()` 同一份 `staleBody`）写全：失效的账号类型、各账号报错、已有部分输出（`collectPartialOutput`）、已改文件、链里下一个可用类型（没有写无），以及给主代理的指引（核实工作区和部分输出，再决定交给下一个类型、自己完成或先修正）。
- `delegate_send` 续接前的账号检查：同类型换号保持现状；同类型全部不可用且配了备选时不跨类型迁移，同样按「账号中途失效」结束。

## 界面

工具、智能体开关和委派配置只写 `POST /api/tool-profile`。`patch.tools`、`patch.agents` 按名传布尔值，旧 `patch.agents` 的 `native` / `delegate` 分组对象返回 400，不提交、不广播。重复提交角色或委派工具的 `live` 设置仍会广播。`patch.subagents` 整体替换（含 `delegate.agents` 覆写和 `hiddenAgents`）。写请求在正文传 `cwd`，只影响回执里的项目智能体解析，不写项目设置；读仍用 `GET /api/subagents?cwd=...`。`Manager.applyToolProfile` 校验后由 `denyChain` 串行提交快照、更新权限和通知。`new` 只更新默认，`live` 清除旧绑定并更新全部存活会话，`session` 更新指定会话，配置变化时也改默认。

`RouteCards` 定义在 `routeControls.tsx:562`（`Subagents.tsx` 与 `ModelRoutePicker.tsx` 共用，样式在 `routeControls.css`），基于 kit `SortableList` 把路线画成 [主类型, ...fallbacks] 的折叠卡片，卡片 id = 账号类型：收起一行「把手 · 主类型 / 备选 N · 品牌图标 · 类型 · 模型 · 强度 · 删除」，展开后是账号类型 / 模型 / 思考强度下拉；所有卡片默认收起（`defaultOpenIds={openHint}`），只有新加或换了类型的卡片自动展开。拖把手（键盘 ↑↓）改优先级：重排后第 1 张成为主类型，`backend` 由 `backendForGroup` 推出，类型没变才保留主路线专属字段（`accountId` / `pinAccount`）；删掉主卡片时第一个备选升为主；只剩一张不可删。代理类型详情里第 1 张的账号类型菜单多「跟随默认」（选它删掉单独路线）；跟随默认时只显示账号类型下拉，不显示卡片。本路线已用的类型在各下拉里置灰（`buildGroupMenuItems` 的 `usedGroups`）。当 dsh 账号存在但全部因 Node 版本不可用时，服务端在 `routeStatus['group:dsh'].reason` 给出原因，`Subagents.tsx` 的 `dshGroupReasons` 经 `routeControls.tsx` 的 `formatDshUnavailableReason` 做前缀、长度与字符白名单校验（只接受 `DeepSeek Harness 需要 Node.js ...`、禁止 `/ \ :` 与控制字符），再把「运行环境不可用：…」经 `unavailableGroupReasons` 传给默认路线、代理类型独立路线与「跟随默认」下拉，菜单沿用置灰样式并替换误导的「暂无可用账号，请先在账号管理中添加」；其它无账号、已停用、未登录或组内仍可用时仍按原提示，`group:dsh` 只在无可用账号时生效。`formatRouteSummary` 的 `fallbackTexts` 给摘要加「→ 备选」。

- Codex 路线强度：模型带 `defaultEffort`，下拉只列实际档位交集 + 默认项（备注真实默认），`persistent`（持续）最后提示「适合长时间任务」，无固定推荐；刷新 / 换默认账号后不支持回默认 `null`，未知或加载中保持原值（routeControls.tsx:74–90、320–430，ModelRoutePicker.tsx、AgentRoutePicker.tsx）。

面板布局（`Subagents`）：「全局设置」浅托盘里的「子代理」折叠入口（`Fold`），只保留图标、标题与展开右箭头，没有摘要胶囊（不传 `Fold.extra`），也没有 `action` 槽或原生 / 委派模式切换（不存在 `SegmentedControl` / `role=radiogroup`，也没有双主题色）。折叠行样式由 `styles/warm-stone.css` 提供（全局设置托盘 41px 行高、浅托盘与分隔线、悬停 / 按下底色和投影、悬停图标 / 摘要变 `--accent`、右箭头收起态淡显且悬停 / 聚焦变清、触屏 44px、减少动效）；面板内 `--sub-accent` 统一取 `var(--accent)`（`Subagents.css`），用于提示图标、chip 状态点与悬停描边、详情浮窗状态点与头部底线。默认路线不可用（`routeStatus.default` 非 ok 或默认路线没有可用账号）时，展开面板顶部显示 `cz-sub__banner is-route-down` 提示卡（标题「默认路线不可用」、原因、跟随默认路线可能派发失败的说明）；默认路线卡片头部同时标 `NoMcpTag` /「不可用」状态点。「CLI 已更新」是一行紧凑提示（`cz-sub__notice`，探测 / 忽略两个 ghost 按钮，说明放 title）。代理类型由 `resolveAgentTypes` 合并：`state.agents` 优先，老服务端没给时用会话报告的 `sessionAgents` 兜底，始终排除 `fork`，内置 research / verify / implement / ui-review 始终显示；已启用排在已关闭之前，面板展开期间冻结排序所用的关闭名单，头部显示总数与「N 已关闭」。代理类型入口是紧凑 chip（`AgentChip`：状态点 + 名字 + 单独路线品牌图标，自定义但无品牌时显示设置图标；空心点 = 已关闭，琥珀点 = 单独路线不可用），没有摘要、没有右箭头；悬停用 `useRowTip`（从 ContextPanel 抽出的 `useRowTip.tsx`）显示描述 / 状态 / 路线 / MCP 提示，点击打开 `AgentDetail`：portal 到 body 的非模态浮窗（复用 `cz-fp` 外壳，顶边固定向下长），`useMorph` 从 chip 原位展开、关闭缩回；头部有隐藏（眼睛）、开关、关闭，主体是描述、单独路线 / 模型配置、定义正文（`GET /api/subagents/agent-prompt?name=&cwd=` → `SubagentAgentPromptResponse`，无正文 404「没有可查看的定义正文」，Markdown 渲染），底部给出定义里写的模型 / 强度。Esc 在有 `.cz-menu` 时让给菜单；点菜单 / 提示框不算点外面。隐藏：`SubagentConfig.hiddenAgents?: string[]`（单份名单，空则删键），隐藏的 chip 移到最下方默认折起的「其他」分组，开关状态不变。

「同时运行上限」改在「管理账号」各账号行的「⋯」菜单子菜单里按账号配置（选项 1/2/3/4/6/8/12/16/24，12 标「默认」；非默认值在账号副标题显示「并发 N」），不再放在子代理设置面板。

- 额度记忆有订阅者时按最早到期时间排程，到期清除并触发订阅通知。远端委派进度连接按逐次退避时间排程重连，任务结束时注销。

## 踩坑

- 回退类型 `DelegateRunFallback.to` 新增 `chain`：`shared/src/protocol.ts`、`record.ts`、`mcp.ts`、`SubagentStatsDock.tsx` 四处校验 / 文案要一起改，漏一处历史记录里的链式回退会被丢掉。
- `useMorph` 在开发模式 StrictMode 下 layout effect 跑两遍：第二遍量到的是第一遍已缩到来源上的矩形，形变变成原地放大。`morph.ts` 入场前先撤掉面板及子元素已有动画，transform-origin 写进关键帧（不再靠结束回调还原内联样式）。
- 中途失效判断用 `classifyFailure` 的 kind（quota / auth / transient / rate_limit）；fatal（如模型错误）不算账号失效，仍是普通报错。
