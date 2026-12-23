# 绑定旧会话的定时任务：接线说明

复用会话的任务由 `createScheduledAgent` 按 `owns(sessionId)` 分派。新引擎自己的自动化会话走新执行器，其余走 `legacy`。旧引擎删除后，`legacy` 改用 `server/src/scheduler/legacySession.ts`，在原会话里继续执行。

本文取代 [stage7-oneshot-automation.md](stage7-oneshot-automation.md) 里“把这类任务改成新建会话”的建议。

## 接线

已接线。会话层实现在 `server/src/engine/host/legacySession.ts`（`createLegacySessionPort`），装配时传 `dual.local.store`、Manager、`registry.peekLocal` 和委派后端。

1. 会话层实现 `LegacySessionPort`，只有一个方法 `run(request)`。
2. `server/src/server.ts` 约 2300 行，把

   ```ts
   legacy: (task, context) => executeAgent(task, context, legacyAgent),
   ```

   换成

   ```ts
   legacy: createLegacyAgent(port, { toolkitCommand: legacyAgent.toolkitCommand }),
   ```

`server/src/engine/host/automation.ts` 不用改。新引擎关闭时 `runAgent` 不注入，仍走旧执行器。

## 接口约定

| 要求 | 说明 |
|---|---|
| 不新建、不改绑 | 不改会话的用途、账号、目录、绑定和已保存的设置。结果里没有会话编号，无法借此换会话 |
| 权限 | 本轮按无人值守的自动权限执行，不保存到会话设置 |
| 幂等 | `runId` 是消息幂等键。重复调用（含重启后）返回原结果，查不到原结果返回 `unknown`，都不再跑一轮 |
| 会话正忙 | 排队，等前面的回合结束后另开一轮 |
| 取消 | `signal` 中止时撤回排队消息；已在执行就只中断这条消息所在的回合 |
| 账号 | `accountId` 是预期账号，与原会话不一致时返回 `unavailable/account`，不换号。没有值表示不校验 |
| 目录 | `cwd` 只用于定位原会话 |
| `onAccepted` | 消息已入队或已投递时调用一次，运行记录随即显示会话编号 |
| `unavailable` | 只用于确定没有投递。拿不准就返回 `unknown` |

`sessionId` 的含义随引擎不同：Claude 是会话编号，其他引擎是旧委派保存的原生会话编号。后者接不上时返回 `not-found`。

模型和强度：Claude 不传，沿用会话自己的设置。其他引擎原样传任务里的值，没填就不传。旧执行器在没填强度时，Codex 跟随模型，其他引擎按 `none`；要保持一致，由实现方补这个默认值。

## 会话层实现

结果都从新引擎库里按消息查，不依赖回合结束通知。

- 投递前先查库：消息所在回合已结束就直接返回原结果；还在排队、暂扣或执行就不重投，只等结果。同进程内同一 `sessionId+runId` 并发调用会合并为一次执行并共享结果。库里查不到但有投递标记（`operations` 表 `kind='schedule'`，`id=runId`），返回 `unknown`。标记先写后投，确定没投出去时删掉，30 天后清理。
- 消息换了编号重发（`resent`）时跟着新编号查。回合 `ok` 记 done，正文用回合 `text`，没有就取回合帧里的顶层回答。被中断的回合：我方取消记 cancelled，否则 failed“回合被中断”。
- 投递记录 `reserved` 持续 60 秒、已收下但 10 秒内找不到回合、交给会话后 15 秒内库里找不到，都返回 `unknown`。
- Claude：`Manager.deliverScheduledTurn` 在原会话以 `later`、`source:'system'` 投递，带 `auto` 标记。找不到会话、交接、换号、额度压缩、全局或单会话暂存/排空（含等待重启）、有未结投递、缺账号绑定或账号占用冲突时直接返回 unavailable，不排进暂存，避免重启后与新 `runId` 重复执行。模型和强度沿用会话已保存的设置。
- 计划模式会话里，仅 Claude 引擎的 `auto` 消息在开轮前临时关驱动计划模式，本轮结束、失败或驱动退出时恢复计划模式。本轮期间公开状态 `settings.permissionMode` 显示 `auto`（刷新取快照一致），但运行时记下临时事件序号，宿主据此只走不落盘的 `onTemporaryMode` 同步界面、不调 `hooks.onMode`、不改写会话保存的配置；宿主工具的计划模式判断按本轮自动权限（不拦写操作）。用户期间关计划模式须等驱动确认成功后再清 `autoTurn` 并转为正式保存配置，失败则保留标志待恢复。暂扣到旧队列文件的 `auto` 标记随条目保存。
- 其他引擎：经新引擎委派后端续接，消息编号用 `runId`。新引擎里没有该会话时按任务记录的后端、会话、目录和账号接管旧委派会话，任何一项不一致都接不上。会话正有一轮在跑时等它空闲；被别处抢先占用（“正在执行中”）且未投递时重试。报错时库里没有这条消息就返回 unavailable（报错文案含“账号”记 `account`，否则 `not-found`），有就记 failed。委派回合不跨重启续跑，重启后只认已结束的回合，其余返回 `unknown`。
- 取消：先用引擎会话只撤回或只中断这条消息所在的回合，再撤回宿主暂扣的同一条消息；消息已收下但尚未进入等待阶段时中止同样会执行撤回。

已知取舍：

- 计划模式会话里，用户在定时任务回合中插话会并入该回合，按本轮的自动权限执行。
- 委派的“未投递”按引擎库里有没有这条消息判断，只对本机新引擎会话成立。

## 结果对照

| 接口返回 | 运行状态 | 摘要 | 开启失败重试时 |
|---|---|---|---|
| `done` | ok | 正文前 500 字 | 等下个周期 |
| `failed` | fail | 原因 | 30 秒起重试 |
| `cancelled`（用户在会话里停止或撤回） | fail | 任务被中断 | 30 秒起重试 |
| `unavailable` | fail | 对应原因，末尾注明“任务已保留” | 30 秒起重试 |
| `unknown` 或抛错 | attention | 无法确认是否已送达，未自动补发 | 等下个周期，不提前补发 |
| 任务超时 | timeout | 定时任务执行超时 | 30 秒起重试 |

- `unavailable.cause`：`not-found`、`account`、`handoff`（正在交接）、`switching`（正在换号）、`unsettled`（会话里还有未核对的投递）。`unsettled` 要立即返回，不要排在后面等到超时。
- 连续失败默认 5 次自动暂停，与 main 相同。任务和绑定都保留，恢复后仍用原会话。
- `unknown` 不算失败，也不计入连续失败。单次任务和设了“成功后停止”的任务会就此停下，停止原因仍显示现有文案。
- 任务超时后要能确定已撤回或已中断。撤回失败时，下一次运行可能与上一次同时留在会话里，建议返回 `unsettled`。

## 数据

不转换旧任务，也不写迁移状态，每次执行都按原任务解析。因此可以重复执行、随时中断，main 仍能读同一份 `scheduler.sqlite`。接不上的任务要到执行时才会发现，不提前列出。

执行途中重启时，遗留运行记为“服务重启，执行中断”。周期任务等下次触发；单次任务会按现有调度规则用新的 `runId` 立即再跑一次，main 也是这样。上一次的消息如果已经送达，原会话会收到两次，按 `runId` 去重挡不住。实现方可以在会话里还有上一次运行的未结消息时返回 `unsettled`。

## main 的依据

以 main `e68eecb6` 为准，路径相对 `server/src/`。

| 行为 | 位置 |
|---|---|
| 以 `later` 方式投递，消息编号就是 `runId` | `scheduler/executors/agent.ts:59-63` |
| 会话在跑时：先存为待发，再按 `later` 写给 CLI，本轮结束后另开一轮 | `claude/runner.ts:1471-1489`；`later` 的含义见 1418 |
| 交接、额度压缩、等待重启时存入队列 | `claude/manager.ts:2867-2893` |
| 压缩提示和压缩流程中存入队列 | `claude/manager.ts:2894-2943` |
| 取消时撤回排队消息，或只中断这条消息的回合 | `claude/manager.ts:2421-2437` |
| 账号冲突、换号中、额度压缩中直接拒绝 | `claude/manager.ts:4395-4433` |
| 复用已有会话时用会话保存的设置，忽略任务里的模型和强度 | `claude/manager.ts:2529`、`2547` |
| 同一任务上次没结束时跳过本次 | `scheduler/engine.ts:785-795` |

与 main 的差异：

- 会话找不到时失败，不再用同一编号新开会话。main 会这样做是读代码得出的，没有实测。
- 会话正在交接时返回 `unavailable`，main 是排队。
- 没绑定账号的会话不会因为执行任务而顺带绑定。

## 测试

`server/src/scheduler/legacySession.test.ts` 用假会话层、真实 `ScheduleService` 和临时 SQLite：

- 每种返回的状态、摘要、重试时间，以及会话编号、账号、目录不变。
- 同一 `runId` 重复调用和换服务实例只跑一轮；执行途中重启不自动重跑周期任务。
- 排队到任务超时后收到中止。
- main 写下的任务执行前后 `spec` 列逐字不变。
- 接在 `createScheduledAgent` 后面时，失败不改走新执行器。

会话层实现：`server/src/engine/host/legacySession.test.ts`（临时 SQLite 加假 Manager 和假委派后端：幂等、重启后有标记不补发、拒收删标记、暂扣不重投、中断与报错、中止只撤这条并归还账号、宽限后不明、委派续接参数与接管信息、等空闲、占用重试、未投递与已投递报错）；`server/src/engine/runtime/autoPlan.test.ts`（计划模式临时自动并恢复、期间用户关计划、非计划模式不切换）；`server/src/queueStore.test.ts`（`auto` 标记落盘）。

未测：`server.ts` 装配后的端到端、`Manager.deliverScheduledTurn` 各拒收分支、真实 CLI、真实旧任务数据。
