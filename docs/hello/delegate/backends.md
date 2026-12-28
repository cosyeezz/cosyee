---
paths:
  - server/src/delegate/
  - server/src/engine/host/claudeDelegateProtocol.ts
  - shared/src/usage.ts
  - server/src/ledger/
  - web/src/ui/ledger/
---

## 概要

- 续接、压缩和换号核对后端会话的父会话及任务编号，不允许通过启动参数覆盖。有父会话却缺少归属端口时拒绝启动。旧委派仅按创建会话已登记的绑定接回，各适配器在恢复旧记录时保留这份父身份；启动、迁移等待后重新核对。无父会话的旧定时任务可继续自己的记录，不能接管已绑定的委派。

- Claude 委派流翻译、压缩边界、模型映射与启动策略在 `engine/host/claudeDelegateProtocol.ts`，本地后端与远程委派共用 `ClaudeStreamTranslator`。Pi 模型列表直接走 `engine/adapters/pi/levels.ts` 的 `parsePiModelList`；CodeBuddy 走 `engine/adapters/acp/driver.ts` 的 `parseModels`，保留协议返回的多档顺序和描述。账号引用与登录状态类型由 `accounts/{codex,pi,kirocli-env}.ts` 各自维护，探测模型输入在 `accounts/reset-probe.ts`。

- replyCheck.ts 在无工具调用的短回答中识别 model not found、unknown model、unsupported model 等开头的报错。普通模型不存在按 fatal 处理，[agy 模型未就绪](agy.md)可重试。
- KiroCLI 续接后切回委派智能体会重置模型。恢复原模型成功后才记录目标值，失败保留 auto，切回智能体也失败则保留 load 返回值。

接入第三方 Agent CLI 作委派后端一律完整接入：多账号、登录、登录态/可用性、额度是基础不是可选增强，不提「先最小接入、多账号以后再加」。探测阶段先确认 CLI 能否隔离配置目录/凭据，做不到即阻塞汇报；方案按完整范围出（账号、登录、额度、组件、账本、UI）。

用量统一走 `cosyee_usage` 事件（shared/src/usage.ts）。各后端口径（2026-11-27 实测 agy ACP 1.5.18、codex app-server 0.144.6）：

- agy：`session/update` 的 `usage_update {used,size}` 每次模型请求结束一条，used = 该次 input+cachedRead+cachedWrite+output，size = 窗口（1048576）；每轮开头有 used:0。PromptResponse.usage 是本轮合计，output 已含 thought。无逐次拆分（conversations/<sid>.db、日志、ACP _meta 都没有）→ 按前缀缓存先验拆分（首次先验 = 上轮末次 used，第 k 次 = 第 k-1 次 used），标 estimated + allocated。session/new 不给窗口。
- codex：`thread/tokenUsage/updated` 每次请求一条，`last` = 本次、`total` = 累计、`modelContextWindow` = 窗口。inputTokens 已含 cachedInputTokens，无写缓存，output 含 reasoning。rollout 落盘在 `<CODEX_HOME>/sessions/**/rollout-*.jsonl`（token_count 事件）。
- claude 委派：`claude -p` stream-json 与 `~/.claude-subagents/<acct>/projects/...jsonl`、原生 agent jsonl 同构；窗口在 result.modelUsage[model].contextWindow。
- codebuddy：`session/update` 的 `usage_update` 依赖 `_meta.usage` + `_meta["codebuddy.ai/messageId"]` 产出逐次精确点；续接会话（以及崩溃/取消后重新 load 的会话）必须显式调一次 `session/set_model`（目标为 `resume.model`，缺失或不在模型列表时退回账号当前模型，不能因 `session.model` 相同而跳过），`set_model` / `set_config_option` 失败通过 `onWarn` 写入过程记录（`cosyee_delegate_warn`）。
- dsh：`usage_update {used,size}` 只给当前上下文估算值，精确用量在 `$DSH_HOME/sessions/<cwd>/<sid>/session.v4.jsonl.zstd` 的 `assistant/message`；流式期间有 `messageId` 时出 `dsh:<messageId>`，纯工具请求缺 `messageId` 时出 `dsh:<sid>:live:<turnId>:<seq>`（均标 estimated），轮末 `settle()` 按请求顺序把精确值写回同一批 id，多出来的再补 `dsh:<messageId>`，避免执行中沉默且不双计。
- dsh 运行时解析（`server/src/delegate/dsh.ts` 的 `nodeCandidates`/`chooseDshNode`/`resolveDshNodeDetailed`）读取安装包 `engines.node`，用 semver 检查 npm 垫片邻近 Node、Cosyee 专用运行时 `<COSYEE_HOME>/dsh-runtime/node/bin/node`（Windows `node/node.exe`）、PATH 与当前进程，按候选去重并逐个探测，跳过不兼容/不可执行候选；版本缓存按可执行文件 mtime+size 签名失效（同路径替换后重测），engines 也按 package.json 签名缓存；可用性检查（`dshNodeError`）、模型发现与启动（`engine/adapters/dsh/host.ts`）共用 `resolveDshNodeDetailed` 的同一绝对路径，无兼容解释器时拒绝启动并给出不含本地路径的简短版本提示（供 `routeStatus.reason`/前端展示）；engines 缺失或无效时回退旧 `>=24.9` 兼容门槛，探测次数可用 `dshNodeProbeStats()` 查看。
- codebuddy 积分计费（账本）：CodeBuddy 按积分计费，实际花费记在 `CachePoint.credits`。两处口径有意不同：额度窗口（`ledger/windows.ts`）按实际计费，积分请求不折美元；总用量 `summary()`（`ledger/service.ts`）的等效花费对积分请求照模型价折算（`calcRequestCost`），只有模型无定价才记 0 且不算未计价，避免后端改记积分后花费断崖。用量帧顶层 `cost.amount`（工具/team 的 cost-only 帧同形）与 `_meta.usage.credit/credits`（`original_credit` 是原价不计）计入；cost-only 帧并入上一个请求点重发（同 id 覆盖，账本按 id 取 credits 较大值），无请求点时才出 `codebuddy:<sid>:credit:<key>` 零 token 点；同 key 重发覆盖不累加。实测（2.188.1，免费模型 hy4flash-free）：`credit: 0`、`original_credit: 0.22`、顶层无 cost，付费模型 cost 落点未实测。账本窗口/明细/总览对 codebuddy 的 credits 显示「N 积分 ≈ ¥x.xx」（`CODEBUDDY_CNY_PER_CREDIT` = ¥0.05，加购 ¥50/1000 积分），Kiro 仍显示 credits 不加 ¥。`windows.ts` 的 `fallbackResetsAt` 对缺 `reset_at` 的 CodeBuddy 快照按北京日零点兜底（账本 snapshots 实际没有 codebuddy 行，该兜底基本不触发；服务端的按模型限额重置时刻各账号固定、不在 0 点，跨度约 22–30 小时）。CodeBuddy 两类 429：bizCode 6004 / `quota_token_limit`（「使用量已超出频率限制，将在 YYYY-MM-DD HH:MM:SS UTC+8 重置」）是按模型独立的额度，`quota.ts` 的 `parseCnResetClock` 解析出真实重置时刻，额度池 = 该模型 id，只回避该账号的这个模型，服务端 `server.ts` 把它记成账号卡片的一条 100% 观测；14018 / `quota_balance_exhausted`（「额度已用尽」）是整账号积分耗尽，池 `*`、无重置时间，仍按 15 分钟兜底失效，失败标签「积分已用完」。
- codebuddy 账号积分额度：账号条目 `credits`（`CodeBuddyCredits`）来自 WorkBuddy 积分接口 `get-user-resource-summary`（`checkin/client.ts` 解析 `CreditGroups`，`CheckinService.getBalanceSnapshot` / `refreshBalanceThrottled`，账号列表 `list()` 时按账号 5 分钟节流后台刷新、有更新推 onChanged，落盘 checkin.json）。前端 `AccountQuota.tsx` 的 `CodeBuddyQuotaView` 按组出进度条（复用通用 `QuotaLines`，不加专用样式：类别短名 套餐/赠送/奖励/加购/今日 + 百分比，重置列「12/31重置」「27天后过期」，积分数与 ¥ 放悬浮提示）+ 底部通用更新行「剩余 x 积分 ≈ ¥y」，弹层用 `creditBriefWindow`；委派观测百分比 `quota` 仍保留在积分行之后。重置/过期/今日切片：余额刷新时并发拉 `get-user-resource-paid-packages` / `free-packages`（`fetchWorkbuddyPackages`，各自失败互不影响，失败保留旧包，只存精简字段、不存 AccountId/Uin 等），`checkin/credits.ts` 的 `enrichCreditGroups` 读取时推算：plan_* 组 `resetsAt`=有效包最早 CycleEndTime+1s，benefit/addon 组 `expiresAt`+`expiringCredits`=最早 DeductionEndTime 的有效包及其剩余，capacityType 4 且有 `SlicePeriodUsageDetails` 的包多一个 `slice:<code>` 「今日」组（次日 0 点重置，不计入合计）。
- codebuddy 按模型限额观测（账号卡片「模型名 ━ 已用% · x后重置」）：唯一数据源是每次模型响应的 `usage.quota {model, percent, reset_at(epoch 秒字符串), shared_models}`，没有查询接口；ACP 里在 `usage_update._meta.usage.quota`，`CodeBuddyUsageAdapter` 的 quota 回调不依赖 messageId（空/null 忽略），CLI 同时落盘在账号目录 `.codebuddy/projects/<proj>/<sid>.jsonl` 的 `providerData.rawUsage.quota`（顶层 `timestamp` 毫秒）。`accounts/codebuddy.ts` 的观测（`noteQuota`）持久化到 `codebuddy-quota.json`（与 state.json 同目录，仅 accountId→[{model, percent, resetAt, at}]，不含凭据；启动读回、丢弃 resetAt<=now，同模型取 at 较新者），`list()` 输出时过滤已过期项。`list()` 同时后台调用 `backfillQuota`（`accounts/codebuddy-quota.ts` 的 `scanTranscriptQuota`）：每账号 5 分钟节流，只扫 3 天内 mtime 倒序最多 20 个 jsonl，每个只读最后 2MB 并从尾往前取每个模型最新的非空且未过期 quota（at 取行 timestamp，缺省文件 mtime），并入后持久化并推 onChanged。重置时刻不是北京零点，以 reset_at 为准。
- 原生子代理：CLI 转发带 parent_tool_use_id 的 assistant（含 usage），但不转发子代理 stream_event，实时 output_tokens 可能偏小。
- 服务端 WebSearch 各后端能力（2026-12 实测）：claude 直连 Anthropic 真搜索；claude 账号走 CodeBuddy 网关时网关不支持服务端 WebSearch，只回一段伪装的 `web_search` 调用文本、没有任何结果（`codebuddy/anthropic.ts` 的 `toolsFor` 会丢掉 `web_search_20250305`，无法改成 400 拒绝）；codebuddy / codex / agy 等各自后端按自身能力（codex 需 `features.web_search`）；kirocli、pi 无；dsh 未确认。主会话用 CodeBuddy 网关账号时由 `Manager.denyForSession` 把 `WebSearch` 追加进 `permissions.deny`，模型改用 WebFetch；直连 Anthropic 与委派后端不受影响。
- 轮末兜底：`DelegateJobs`（`server/src/delegate/jobs.ts`）在一轮 prompt 结束时若本轮有模型输出或工具调用但零用量点，写入一条 `cosyee_delegate_warn` 进委派过程记录。
- 子代理 MCP 由 mcpSync 从主配置同步，stdio 的裸命令按服务进程 PATH 解析为绝对路径（dsh ACP 要求绝对路径），找不到时保留原值。

- 七种委派运行看门狗统一由 `GenericDelegateBackend`（`engine/host/delegateBackend.ts:846`）以 `delegate.engine.watchdog:<uuid>` 登记到调度面板只读展示（`observe`），停服排空期间继续生效；Codex 进程池由 `engine/adapters/codex/pool.ts` 管理。
- **上下文窗口统一解析（`shared/src/usage.ts`）**：`resolveContextWindow` 与 `preferContextWindow` 按 `measured > catalog > inferred > unknown` 优先级解析并合并窗口（高优先级不被后续缺窗口/低优先级估算覆写；Claude `result.modelUsage` 按 `catalog` 处理）。存活驱动确认模型变化时由驱动清旧 `lastWindow`/`compactAt` 并按新模型发 `context` 事件（Claude 记上次 CLI 报告的实际模型且不改写 `spec.model`，避免别名与全名误清或被拒；Codex、Agy 在下一轮 prompt 生效时切换；dsh `plugin.ts` 按「服务商+模型+压缩线」判断是否重报）；运行层（`runtime/operations.ts`）仅在无存活驱动（冷会话或配置期间驱动退出）或配置需重启驱动（`effective: 'next-start'`）时调用 `clearModelContext` 清掉旧窗口。宿主 `mainEngine.ts` `TRIGGER_WINDOW_SOURCES` 控制触发提醒与自动压缩的来源：Agy 含 `inferred`，Codex 仅 `measured`（目录窗口只展示不触发），其余引擎含 `measured`/`catalog`。

## 踩坑

- CodeBuddy 续接后整段零用量点：同账号 transient 重试续接或池内命中旧 `session.model` 时，若跳过 `session/set_model`，CodeBuddy CLI 日志反复报 `no explicit model on history-bearing session (replay hydrate race) — skip usage_update`，导致整段沉默 → 续接与重载一律显式 `session/set_model`（目标缺失或不可用时设账号当前模型），且失败不再静默吞错。
- dsh 纯工具请求运行中无用量点：旧实现在 `usage_update` 缺 `messageId` 时直接丢弃，只靠轮末 `settle()` 补点 → 缺 `messageId` 时也产出带稳定 `dsh:<sid>:live:<turnId>:<seq>` id 的估算点，轮末 `settle()` 按顺序同 id 覆盖。
- dsh 首个 Node 文件版本过旧会遮蔽后续候选 → 逐个探测并按 Harness 声明筛选，版本错误提示使用实际 engines 范围。

## 关键变更

- 2026-11-28 用户纠正「多账号是基础，不是以后再加」，integrate-agent-cli 流程要能一次交付完备功能。
