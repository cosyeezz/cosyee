# 绑定旧会话的定时任务：接线说明

复用会话的任务由 `createScheduledAgent` 按 `owns(sessionId)` 分派。新引擎自己的自动化会话走新执行器，其余走 `legacy`。旧引擎删除后，`legacy` 改用 `server/src/scheduler/legacySession.ts`，在原会话里继续执行。

本文取代 [stage7-oneshot-automation.md](stage7-oneshot-automation.md) 里“把这类任务改成新建会话”的建议。

## 接线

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

未测：真实会话层实现、`server.ts` 装配、真实 CLI、真实旧任务数据。
