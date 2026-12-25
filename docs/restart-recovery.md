# 服务重启后的任务恢复：现状调研与问题清单

> 现状：历史调研记录；旧引擎、旧委派后端类与旧进程池（`AcpPool`/旧 `CodexPool`）已全部删除，现行实现统一位于 `server/src/engine/**`。

> 本文是调研结论，交给后续实现的 agent 用。调研截至 commit `1687e7b`，只读了代码，没有改任何东西。
> 行号会随代码变动漂移，动手前请按函数名重新定位。
> 标「已实测」的是在真实重启中观察到的；标「推断」的是从代码推出来的，还没复现过；其余都有代码证据。

## 范围

服务（`server/`）重启或崩溃时，有三类状态会受影响：

1. 子代理（委派任务）：后台 / 前台委派的子进程、完成通知、续跑。
2. 额度用尽后的自动重试：主会话和委派任务都有。
3. 计划模式：计划已提交、用户还没点确认，以及同类的「等待用户回应」交互（AskUserQuestion）。

---

## 一、子代理

### 现状

**持久化（设计是完整的）**

- 任务表与未送达通知：存在 `<state>/delegates/<sessionId>/jobs.json`，写入时先写临时文件再 rename，保证原子性。
  - 读写实现：`server/src/delegate/record.ts:369-390`
  - 字段定义：`server/src/delegate/record.ts:35-55`
  - 合法状态只有 `running / done / error / stopped`：`shared/src/protocol.ts:1907`
- 写盘时机：`schedulePersist`，200ms 防抖（`server/src/delegate/jobs.ts:744, 1043-1059`）。
- `conversation_id` 到后端 sessionId / 账号 / agent / cwd 的映射：存在 `ids/<id>.json`。
  - 读写实现：`server/src/delegate/record.ts:331-367`
  - 30 天清理：`server/src/delegate/record.ts:502-528`
- 结果正文：存在 `results/<id>.txt`，跨重启可凭 result_id 读取（`server/src/delegate/record.ts:308-329`）。
- 过程流：落盘为 jsonl（`server/src/delegate/record.ts:192-226`）。
- 不落盘的部分：
  - 进程 pid（`Gen.activePid`，`server/src/delegate/jobs.ts:600`）
  - tail
  - unread 集合（`server/src/delegate/jobs.ts:697-731`）

**优雅关闭（设计意图）**

- `manager.shutdown()` 调用 `abortAll()`，再对每个 job 调 `stopJob(j, 'abort', silent=true)`（`server/src/claude/manager.ts:2492-2506`，`server/src/delegate/jobs.ts:875, 2646-2687`）。
- `silent=true` 时不改磁盘状态，`jobs.json` 里仍是 `running`。测试见 `server/src/delegate.test.ts:1061-1063`。

**启动恢复**

- 入口在 `server/src/server.ts:862`，经 `server/src/claude/manager.ts:1126-1136` 调到 `restore()`（`server/src/delegate/jobs.ts:941-1014`）。
- 状态为 `running` 且能重建执行上下文（`buildResumeCtx`，`server/src/claude/manager.ts:1138-1210`）时，异步执行 `resumeInterruptedJob`（`server/src/delegate/jobs.ts:907-939`）：
  - 有 sessionId：发 `RESTART_RESUME_PROMPT`，让子代理从中断处继续（`jobs.ts:299`）。
  - 没有 sessionId：用原始 prompt 重跑。
- 重建不了上下文时：标 `error`，错误文案为 `Interrupted because the service restarted`，并发一条带 `fromRestart` 标记的错误通知（`jobs.ts:887-905, 952-1008`）。

**续聊**

- `delegate_send` 先从磁盘读出 `conversation_id` 的映射（`server/src/delegate/jobs.ts:1266-1306, 1399-1411`），再按后端恢复会话：
  - Claude：`--resume`（`server/src/delegate/claudeBackend.ts:350`）
  - ACP 类后端：`session/load`（`server/src/delegate/acpPool.ts:1392-1415`）

**前端**

- 订阅时，服务端会推一次完整的 delegates 快照（`server/src/claude/manager.ts:591-616`）。
- 前端在重连时重放这份快照（`web/src/app/useSessionStream.ts:79-84, 154-163`），状态映射在 `web/src/core/reducer/delegate.ts:83-112`。

### 问题

**D1【已实测，最高优先级】关闭顺序让「自动续跑」失效。**

- `stop()` 先依次 `dispose()` 各后端进程池（`server/src/server.ts:1274-1283`：acpPool / codexPool / codebuddyPool / dshPool / kirocliPool），最后才 `await manager.shutdown(5000)`（`server/src/server.ts:1297`）。
- 进程池的 `dispose()` 用 `new Error('已关闭')` 拒绝所有等待者和进程（`server/src/delegate/acpPool.ts:1833-1844`，`server/src/delegate/codexAppServer.ts:1424-1437`）。
- 委派任务的执行循环因此收到真正的错误，走 `endGen(..., 'error')`，落盘为 `error` 并发出错误通知，抢在 silent abort 之前完成。
- 结果：`restore()` 看不到 `running`，自动续跑不会发生。
- 实测现象：三个后台委派在重启后都收到 `status: error`、`error: 已关闭` 的通知，没有自动续跑，靠主会话手动 `delegate_send` 才接上。

修复方向：
- 先执行 `manager.shutdown()`（silent abort 所有 job），再 dispose 进程池。
- 或者在 dispose 之前设一个「正在关闭」标志，让 job 执行循环把此时收到的错误当成 silent abort。
- 补一个测试：关闭过程中进程池先报错，`jobs.json` 仍应保持 `running`。

**D2【已实测】被中断的委派，结果完全是空的。**

- 实测：中断时子代理已经用了 70～120 万 token，`delegate_result` 只返回「已关闭」三个字。
- usage 里的 `tool_uses: 0` 与实际不符。
- 恢复出来的 job 里 `tail` 是空串（`server/src/delegate/jobs.ts:965`）。

修复方向：
- 以出错收尾时，把已有的尾部输出和最后一条回答摘要写进结果。
- 工具调用计数要跨 gen 累计，或者落盘。

**D3 续跑完成后，通知送不到主会话。**

- 重启后补发的通知带 `fromRestart`，投递时 `allowSpawn: !fromRestart`，不会拉起主会话的 CLI（`server/src/claude/manager.ts:1217-1220, 1234-1255`）。
- `onExit` 的 flush 也只投递给活着的进程（`manager.ts:1277-1297, 1438-1440`）。
- 这是测试写死的行为：`server/src/delegateManager.test.ts:210-254`。
- 只有用户发下一条消息时，才会随 `flushPending` 一起送达（`manager.ts:721-742`）。
- 如果主会话的 CLI 也被重启杀掉了，模型就一直等不到结果。

修复方向见文末「待决策」第 1 条。

**D4 前台委派（`run_in_background: false`）的 tool_result 永远补不回来。**

- 调用方在等 `gen.done`（`server/src/delegate/jobs.ts:1254-1263`）。
- 重启后这个任务被强制改成后台续跑（`jobs.ts:938`）。
- 主会话 transcript 里，原来那次 tool_use 一直没有 tool_result。仓库里没有补这条 tool_result 的逻辑。

修复方向：
- 重启时给前台任务写一个明确的中断结果。
- 或者续跑完成后，把结果作为通知注入，并说明它对应的是哪次前台调用。

**D5【推断】崩溃（SIGKILL）时子代理的 CLI 会变成孤儿进程，续跑时又会多起一份。**

- spawn 都没有设 `detached`（`server/src/delegate/acpPool.ts:463-469`，`server/src/delegate/claudeBackend.ts:838-844`，`server/src/delegate/cliCommon.ts:152-158`）。
- 退出时的清理钩子（`server/src/server.ts:250-251` 等处的 `process.once('exit')`，`server/src/index.ts:67`）在 SIGKILL 时不会执行。
- `killAllSync` 只杀主会话的 runner（`server/src/claude/manager.ts:2625-2628`）。
- 现有的孤儿检测只上报、不清理（`server/src/delegate/jobs.ts:2556-2605`）。
- Windows 上父进程死亡不会带走子进程。

修复方向：
- 子进程放进 Job Object 或进程组。
- 或者落盘 pid 和启动时间，启动扫描时先确认旧进程是否还活着，再决定是清理还是续跑。
- 修之前需要先实测确认。

**D6 UI 先显示「运行中」，实际进程还没起来。**

- `restore()` 先在内存里标 `running`，之后才异步拉起进程（`jobs.ts:961` 早于 `:938`）。
- 续跑一直在排队时，可能长时间显示「运行中」（排队上限 2 小时：`jobs.ts:1592-1596, 1616`）。

修复方向：增加 `resuming` / `interrupted` 状态并落盘，前端单独渲染。

**D7 重启后「未读结果」的提醒丢失。**

- unread 集合只在内存里（`jobs.ts:705-707, 826-855`）。

修复方向：并入 `jobs.json` 快照。

---

## 二、额度用尽后的自动重试

### 现状（主会话）

**识别**

- 正则 `RATE_LIMIT_RE`（`server/src/stops.ts:17`）。
- CLI 发出的 `rate_limit_event`，且 `status !== 'allowed'`（`server/src/stops.ts:61-66`）。
- 调用点：`server/src/claude/runner.ts:2002-2013, 2205-2209`。

**计算重试时间**

- 有重置时间：`retryAt = resetsAt * 1000 + 60s`（`server/src/claude/manager.ts:2360-2363`）。
- 没有重置时间：`now + 5min`（`manager.ts:2368`）。
- 临时性错误：按 1 / 5 / 15 分钟退避（`server/src/stops.ts:10-11, 42-45`）。

**调度**

- 进程内用 `setInterval` 每 60 秒轮询一次（`manager.ts:231, 2404-2410`）。
- `pollRetries` 扫描状态为 `waiting` 且 `retryAt <= now` 的记录（`manager.ts:2413-2422`）。
- `executeRetry` 发一条通用的续接消息，并把状态改成 `retrying`（`manager.ts:2454-2487`）。

**持久化**

- `~/.cosyee/state.json` 的 `stops` 字段（`server/src/workspaces.ts:86-87, 733-749, 878-909`），记录 kind / reason / attempts / state / retryAt。
- 要重发的消息由 `retryPromptText()` 现场生成，不需要落盘。
- 上下文靠 transcript 加 `--resume` 恢复。

**启动恢复**

- `StopStore` 的构造函数里会调 `recoverRetrying()`（`server/src/stops.ts:106-124`）。
- `waiting` 记录原样保留 `retryAt`：
  - 时间已过：下一次轮询（60 秒内）就会重试。
  - 时间未到：继续等待。

  这两种情况都覆盖到了。

**前端**

- 订阅时，服务端推一次 stop 快照（`manager.ts:591-606`）。
- 前端写入 `cur.stop`（`web/src/app/useSessionStream.ts:85-87`）。

### 问题

**Q1 重试已经发出时重启，下一次重试被提前到 1 分钟后。**

- `executeRetry` 把状态改成 `retrying` 时，没有保留原来的 `retryAt`（`manager.ts:2474-2480`）。
- `recoverRetrying()` 不管原来是什么，一律改成 `now + 60s`（`stops.ts:116-120`）。测试只覆盖了这一条路径（`server/src/stops.test.ts:136-148`）。
- 带 resetsAt 的 rate_limit 不累加 attempts（`manager.ts:2360-2363`），所以反复重启会反复提前重试。

修复方向：`retrying` 时保留原始的 `retryAt` / `resetsAt`，恢复时按它重新排期。

**Q2 找不到工作目录时，每 60 秒静默失败一次，永远不停。**

- `executeRetry` 依赖 `cwdOf` 或 `sessions.findCwd`（`manager.ts:2460-2468`）。
- 重启后，`cwdOf` 只能从 `inflight` 里补回来（`manager.ts:2330-2345`），而处于 `waiting` 的会话通常已经不在 `inflight` 里了（`server/src/state.ts:70-75`）。
- 失败时返回「找不到会话的工作目录」，但 `pollRetries` 忽略了这个返回值（`manager.ts:2420`）。

修复方向：
- 把 cwd 写进 `StopInfo` 一起落盘。
- 失败时转成 `gave_up` 并通知前端。

**Q3 委派任务的额度等待完全不落盘。**

- 同一账号的等待用的是进程内的 `sleepAbortable`（`server/src/delegate/jobs.ts:2392`）。
- `QuotaMemory` 是纯内存的 Map（`server/src/delegate/quota.ts:120-129, 615`）。
- `jobs.json` 里没有 waiting 状态，也没有 retryAt 字段。

**Q4 委派任务不会等额度重置，而是直接换账号或报错。**

- 离重置超过 2 分钟的限流，直接按额度用尽处理（`jobs.ts:2357-2360`）。
- 换账号失败就 `endGen(..., 'error')`（`jobs.ts:2402-2424, 2484`）。

是否要改，见文末「待决策」第 4 条。

**Q5 重启后提示条可能不显示。**

- `showStop` 要求这一轮的 `status === 'error'`，或者 kind 为 `interrupted`（`web/src/ui/flow/ConversationView.tsx:108-113`）。
- 但重连后，error 状态只从 transcript 的 `isApiErrorMessage` 重建（`web/src/core/reducer/history.ts:276-283`）。
- 订阅时推的 status 恒为 idle（`manager.ts:603-604`）。
- 结果：`rate_limit_event`、进程退出这类失败，重启后不显示提示条。

修复方向：只要有 stop 记录就显示，不再依赖这一轮的状态。

**Q6 提示条只显示具体时间，没有倒计时；重试发出后整条隐藏。**

- 见 `web/src/ui/flow/StopNotice.tsx:22, 30-37`，`web/src/ui/flow/format.ts:26-33`。

修复方向：
- 按 `retryAt` 每秒刷新倒计时。
- `retrying` 期间显示「正在自动重试」。

---

## 三、计划模式与等待用户回应的交互

### 现状

**挂起与回应**

- 等待用户回应的只有 `AskUserQuestion` 和 `ExitPlanMode` 两种（`shared/src/protocol.ts:1531-1561`）。其他工具一律自动 allow（`server/src/claude/runner.ts:1564-1589`）。
- CLI 带 `--permission-prompt-tool stdio` 启动（`runner.ts:373-378`）。挂起点是 CLI 子进程在等 `control_response`。
- runner 只在内存里保存 `prompts` 和 `promptInputs`（`runner.ts:415-417`），没有任何持久化。
- `reply()` 要求 prompt id 还在内存列表里（`runner.ts:1595-1635`）：
  - `approve`：写 allow，把模式切成 auto，并排入 `PLAN_APPROVED_NOTE`。
  - `revise`：写带反馈的 deny。

**权限模式持久化**

- 存在 `sessionConfigs` 里（`server/src/server.ts:584-599`，`server/src/workspaces.ts:458-469`）。
- `auto` 是默认值，不单独存。
- 最多保留 2000 条，按最近使用淘汰。

### 问题

**P1 待确认的计划在重启后不可恢复。**

- 进程关闭时会清空 prompts（`runner.ts:2155-2168`）。
- 重启后的处理只补记一句「服务重启，这一轮没有执行完」（`manager.ts:2329-2345`）。
- 订阅时推的是 `prompts: []`（`manager.ts:602-614`），前端计划卡片随之消失（`web/src/ui/prompt/PromptPanel.tsx:21-33`）。
- 历史里还看得到 ExitPlanMode 这一步和计划正文，但不能再操作（`web/src/ui/flow/Steps.tsx:155-166`）。
- AskUserQuestion 也一样。

**P2 断线时点「批准」：计划没执行，计划模式还被关掉了。**

- 前端的 `Socket.send` 会先把消息放进队列，重连后再发（`web/src/core/api.ts:525-531, 506`）。
- 服务端执行 `this.runners.get(id)?.reply(...)` 时找不到 runner，静默忽略，也不回错误（`manager.ts:583-589`）。
- 前端已经提前把配置切成 auto 并保存（`web/src/app/MainApp.tsx:872-890`）。
- 「继续完善」的修改意见同样会丢，而且没有提示（`MainApp.tsx:756-764`）。

修复方向：
- `prompt.reply` 改成有明确返回结果（ok / stale）的幂等接口。
- 前端收到 ok 之后才改本地配置；如果是 stale，就把用户的输入退回输入框。

**P3「新会话执行」在重启后必定返回 409（「计划请求已失效」）。**

- 它只认内存里的 prompt（`manager.ts:2280-2283`）。

修复方向：改成依赖落盘的计划正文。

**P4 关闭时，挂起的工具调用不会被收尾。**

- `shutdown()` 不像 `interrupt()` 那样先给挂起的 prompt 写 deny（`runner.ts:1646-1648, 1738-1751`）。
- transcript 里会留下没有 tool_result 的 ExitPlanMode tool_use。
- 【推断】`--resume` 之后 CLI 怎么处理这条孤儿 tool_use，取决于 CLI 自身，仓库里没有兜底。

**P5 `PLAN_APPROVED_NOTE` 只在内存里。**

- 它是纯内存的 `pendingNotes`（`runner.ts:518, 1453-1456, 1629`）。
- 批准之后马上重启，恢复后的模型就收不到「计划已批准，可以写文件」的说明。

**P6 权限模式只靠最近 2000 条的缓存保存。**

- 超出后被淘汰的会话，模式会回落成 auto（`server/src/server.ts:109, 594-597`）。

---

## 待决策

以下几条需要用户拍板。下面写的是推荐做法，实现前请先和用户确认。

1. **子代理被重启打断后**：推荐保持自动续跑（先修 D1）。续跑完成时，如果主会话的 CLI 也被重启杀掉了，就自动拉起主会话并注入通知，不再等用户发消息。这需要放开 `fromRestart` 的 `allowSpawn` 限制，同步修改 `delegateManager.test.ts:210-254`。
2. **主会话本身被重启打断（跑到一半）**：现在只补记一句中断提示（`manager.ts:2329-2345`）。推荐也自动用 `--resume` 续跑，续接文案可以参考委派的 `RESTART_RESUME_PROMPT`。
3. **计划模式的恢复方式**：推荐的做法如下。
   - 把待回应请求（kind、toolUseId、计划正文或问题）随会话落盘。
   - 重启后照常显示卡片，并标明「重启前未确认」。
   - 点「批准」：用 `--resume` 恢复会话，发一条「计划已批准，按计划执行」的消息，同时切到 auto。
   - 点「继续完善」或回答问题：直接作为一条普通消息发出。

   不推荐重放底层的 `control_response`，因为原来的 request 已经随进程消失了。
4. **委派任务的额度处理**：要不要新增一个「等到重置再跑」的持久化等待状态（Q3、Q4），而不是现在的立刻换账号或报错？

## 建议的修复顺序

1. D1（关闭顺序）、Q1（提前重试）、Q2（无限静默失败）、P2（断线批准）：改动小，影响直接。
2. P1、P3、P5（计划持久化与恢复）、D3（通知投递），按待决策第 1、3 条实现。
3. D2、D4、D6、D7（委派的中断结果与状态展示）、Q5、Q6（前端提示）。
4. D5（孤儿进程，先实测）、Q3、Q4（按待决策第 4 条）、P6。

## 约束

- 仓库是 npm workspaces，不要用 pnpm。
- 模型能看到的文本（提示词、工具描述、注入内容）里不要出现产品品牌名。
- 改 UI 的部分要截图对比验收。

## 实测（2026-12）

实验脚本在 `F:\tmp\restart-probe\` 下，未改动仓库。

### claude（主会话与 claude 委派）

钩子：

- PostToolUse 回 `continue: false`：工具跑完后本轮立即结束（result 为 success，`terminal_reason: hook_stopped`）。tool_use / tool_result 成对；resume 正常，模型看得到工具结果和 stopReason（transcript 里记为 `hook_stopped_continuation` 附件）。
- PreToolUse 只回 `continue: false`：拦不住，工具照样执行。
- PreToolUse 回 `permissionDecision: deny` + `continue: false`：工具不执行，本轮立即结束；tool_result 为 `is_error`，内容是 deny 理由；resume 后模型知道工具没跑。
- 只回 deny：模型会换个方式重试。

结论：主会话排空时，新工具走 PreToolUse deny + `continue: false`，在跑的工具等它跑完由 PostToolUse 回 `continue: false`。

interrupt 与杀进程：

- 生成中 interrupt：result 为 `error_during_execution` / `aborted_streaming`，截断文本留在 transcript，resume 正常。
- 工具中 interrupt：工具被终止，tool_result 文案要求等用户指示；resume 正常，续接消息要明确让模型继续。
- 直接杀进程：留下孤儿 tool_use；resume 时自动补一条合成 tool_result（结果未知），能正常续接。
- `taskkill /T /F` 会漏掉已脱离父进程链的子进程（实测漏了 sleep.exe），D5 需要 Job Object。

### codex（app-server，codex-cli 0.172.0）

真实账号额度用尽，模型层换成本地 mock Responses API，app-server、线程、命令执行都是真实进程。

- 杀进程树后 `thread/resume`：能恢复，被杀的轮状态为 `interrupted`；items 至少含 userMessage，commandExecution 是否在内取决于被杀前是否落盘。之后 `turn/start` 正常，模型收到的工具输出是 `aborted`，看不到命令的 stdout。
- 工具执行中 `turn/interrupt`：**命令不会被终止**。轮次很快以 `turn/completed` + `status: interrupted` 结束，同进程可立即开新轮（模型看到 `aborted by user`）；命令仍跑完，约 20 秒后给原 turnId 补发 `item/completed`（exit 0）。
- 生成中 `turn/interrupt`：约 36ms 以 `interrupted` 结束，已流出的文本不形成 agentMessage 项。

结论：codex 排空不能靠 `turn/interrupt` 中止工具。在跑的命令要么等它的 `item/completed` 再 interrupt，要么 interrupt 后自己清理命令进程（D5 的 Job Object）。重启续接时要在续接消息里说明上一条命令结果未知。

### codebuddy（ACP）

- `session/load` 能恢复，含被打断的那轮（工具标为 cancelled / session_interrupted）。
- `session/cancel` 约 0.65 秒终止工具，返回 `stopReason: cancelled`，不再起新工具，同一会话可继续用。

### agy（ACP）

- `session/load` 能恢复，含被打断的那轮（工具标为 failed）。
- `session/cancel` 约 20ms 终止工具，返回 `cancelled`，之后正常。

### kirocli（ACP，kiro-cli 3.8.0，`--auth-method client`）

- 杀进程树后 `session/load`：能恢复，回放含被打断的那轮；load 时自动补一条 failed 的工具结果（结果未知）。追问时模型如实说明命令被中断、结果未知，不会自行重跑。
- `session/cancel`：约 16ms 终止工具（命令的副作用没有发生），prompt 返回 `stopReason: cancelled`，之后不再起新工具，同一会话可继续用。

### dsh（ACP）

凭据过期，未测成。按降级方案处理：用原 prompt 加已有输出摘要重跑。脚本 `F:\tmp\restart-probe\acp-dsh\probe.mjs` 已备好，凭据恢复后可补测。
