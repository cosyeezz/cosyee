# 第 2 步 P1-d1B 到期轮询与 Claude 空闲回收

本包提供可注入的消费者和驱动选项。生产入口仍由旧 Manager 管理，切换时由 `host/assemble.ts` 统一接线。旧 Manager 和 Runner 位于 `server/src/claude/`，新层代码位置相对 `server/src/engine/`。

## 宿主装配

1. d1A 恢复停止记录后，d1C 把同一份 StopStore 适配给 `new RetryPoller(options)` 和 MainSession。轮询器只需要同步的 `list() → Iterable<{sessionId, stop}>`、`get(id)`、`set(id, stop)`。若来源使用 `info`，在此处映射成 `stop`。每轮列出所有记录，含无观察者的冷会话。保持记录快照稳定，更新时替换对象。写回要让已打开的观察者同步看到结果。
2. 进程内只创建一个轮询器，传入已启动的 scheduler、毫秒时钟 `now` 和 `retryPollMs`。注入 `shuttingDown()`、`draining(id?)`、`holding(id?)`，后两者不传 id 时返回全局状态。停服时先 `dispose()`，再释放会话。释放阻止新派发，已交给宿主的操作由对应执行者负责取消或排空。
3. `idle(id)` 返回 `RetryIdleInput`，有快照时用 `session.state()` 和 `main.cards.list().length`，有活动驱动时传 `driver: { alive, idle }`。退出中的驱动传 `alive: false`，完全释放后省略 driver。冷会话可以没有 state，能查到的暂存队列或未答请求仍须计入。避免为了检查空闲就创建观察者或启动进程。
4. `hasRunningDelegateJobs(id)` 查现有委派任务中是否还有 running，`hasBackground(id)` 接状态点聚合源（旧 `dots.hasBackground`）。引擎自身的 `state.background` 只计 running。接入 `isCompacting(id)` 时合并借号压缩和宿主压缩流程，此外快照里 `compaction.phase === 'running'` 也阻止重试。
5. 普通重试先取 `cwdOf(id)`（在用目录或驱动目录），再取停止记录的 cwd，必要时异步 `findCwd(id)`。查找异常沿用旧实现按缺失处理。重新检查宿主、空闲和记录内容，通过后仍无目录才写 `gave_up`，保留 kind、reason、attempts，更新时间并去掉排期。
6. `host/mainRuntime.ts:125-147,176` 的 `executeRetry(id, expected, cwd)` 定位或恢复会话，检查引擎可用性，异步恢复后复核 expected、停服状态和空闲条件，再调用 `main.retry(true)`。d1C 接线后手动和自动重试共享 `isSessionIdleForRetry(id, input)`，保留 resetting、retryId 保护。bridge 的 retry.now / retry.cancel 仍只转发。普通到期重试有两种失败路径（`consumers/main.ts:237-278`）。
   - 写 `retrying` 本身失败，尚未发送，保留 `waiting`、次数和排期，下一轮可重试（`host/mainRuntime.test.ts:159-175`）。
   - 从 `waiting/1` 先写入 `retrying/2` 再调用 `session.send`。若发送被拒，按原记录写回 `stopped/1`，保留原 `retryAt` 和 `at`。reason 取 EngineFault 的消息，其他异常用「恢复执行失败」。原异常交给 `onError(id, error)`，释放轮询占用。与旧 Manager 不同，下一轮跳过 stopped，显式改回到期 waiting 后同一会话可再发。
7. 仅 rate_limit 的 compact、handoff、switch 交给 `onReset[action](id, expected)`，缺省或 retry 及其他 kind 走普通重试。每个回调返回覆盖操作全程的 Promise。d2 负责具体动作、失败落盘和回滚。普通发送、交接和换号按序等待，压缩跨轮占用该会话，其他记录可以继续。单条异常交给 `onError(id, error)`。

## 调度与驱动

| 用途 | id | owner | group / lane / cost | 排程和释放 |
|---|---|---|---|---|
| 到期轮询 | `engine.retryPoll` | `engine` | session / memory / low | register，interval 默认 60,000 ms，非正间隔不登记，dispose 按 id 注销 |
| Claude 回收 | `session.claude.idle-reclaim:<sessionId>:<uuid>` | `session:<sessionId>` | session / memory / low | upsertKeyed，delay 至少 1 ms，触发、重排、关闭和退出都注销旧 id |

- 通过 `createClaudeAdapter({ ...options, idle })` 或 `createClaudeDriver(ctx, idle)` 传 `ClaudeIdleOptions`。宿主传 scheduler，沿用旧 Runner 的 base id，每个实例固定 UUID。同一会话换进程时只移除本实例的任务。独立 engine-host 没有宿主调度器时用单个可取消的 unref 定时器，避免引入未启动的单例。宿主函数不会经传输协议自动进入 VM，远端若要判断宿主后台任务需另接状态来源。
- 旧 `claude/runner.ts:3281-3310` 确认进程存在且空闲后，只查委派后台。新驱动到点还检查 CLI 后台任务、卡片、调用和压缩。宿主的 `idle.hasBackground(id)` 应合并状态点、委派后台标记和运行中的委派。仍忙或宿主判断抛错时按同一周期重排，每个实例至多一个计时任务。
- 初始化完成至首次开轮用 probeIdleMs（60 秒），此后用 idleMs（30 分钟）。准备发送前撤销，准备失败恢复。空闲时主会话 init 刷新期限，begin 撤销计时，finish 重排。回收走原有 close，exit.reason 为 closed，异常退出为 crashed。未改启动、stdin、进程树清理和中断超时。
- 以回合结束为第 0 分钟，假设仅余一个 CLI 后台任务，第 29 分钟完成，此间无新回合或 init。父版 `3e8b6241^` 的 ClaudeSession 有任务时不计时，最后一个任务结束后重挂 30 分钟，约第 59 分钟回收（`adapters/claude/session.ts:487-505,551-572,629-634`）。新版从回合结束计时，任务完成不重置期限，第 30 分钟复查，空闲即回收（同文件 `:511-532,574-595,658-694`）。

## 与旧实现的差异及边界

| 旧实现 | 新模块和后续责任 |
|---|---|
| `claude/manager.ts:6332-6344` 直接查 runner、队列、提问、压缩、委派、状态点 | `consumers/idle.ts` 无存储依赖，增加显式待答请求、卡片和引擎后台快照检查。done、failed 不会永久阻塞 |
| `manager.ts:6346-6390,6506-6509` 管理 claude.retryPoll，按会话去重 | `consumers/retryPoller.ts` 增加整轮互斥、单轮重复 id 过滤及错误隔离。按记录数线性扫描，每轮仅为到期候选保留去重集合，跨轮只保留未完成操作 |
| `manager.ts:6370-6372` 判断到期及动作失败 | 仅 waiting 且有限数值 retryAt ≤ 本轮开始时间才候选。若 error 非空且 retryAt ≤ at，记下失败时动作已经到期，等用户重新选择，避免反复借号。若 retryAt > at，失败时原计划尚未到点，后来到期仍可执行 |
| `claude/manager.ts:6426-6481` 查目录后比较 state。普通路径在 `sendInternal` 返回后写 retrying，同步抛错时仍为 waiting，下一轮可重试。压缩后重试先写 retrying | 轮询器复核完整停止记录，防止覆盖改期。沿用 `3e8b6241` 的 `consumers/main.ts:217-223`，先写 retrying 并加一次，发送被拒后写 stopped。两层失败语义有差异。本次仅用测试固定新层现状，自动重发策略待定，避免在本次修复中引入重复发送。轮询释放与 d1C 的账号进程归零通知相互独立 |
| `claude/runner.ts:1387-1392,1470,2827-2834,3242,3281-3315` 探测进程短计时，init 可直接开轮，回收操作进程 | ClaudeSession 在 open 初始化完成后给首轮前的实例短计时。init 仅刷新已有计时，assistant / stream_event 延续现有开轮语义。进程托管包负责进程生命周期 |
| 停止恢复、压缩、状态帧在旧管理器内协作 | d1A 管停止持久化和重启恢复，d1C 连接 Store、重试与账号钩子，d2 管 idleCompact 看门狗及到点动作，e1 管 bridge 补帧。此包不切生产入口 |

## 历史验收（`3e8b6241`）

- `consumers/idle.test.ts` 14 项，逐项阻塞与恢复、冷会话、已结束的压缩和后台任务。
- `consumers/retryPoller.test.ts` 33 项，登记、注销、过滤、去重、动作分派、异步查目录竞态、错误隔离、冷会话。
- `adapters/claude/driver.test.ts` 35 项，含宿主及独立驱动时钟、发送和续轮、后台重排，FakeClaude 通过真实 adapter、测试 registry 与 MainSession 验证回收不写 stop。
- 当时从仓库根运行 `node node_modules/vitest/vitest.mjs run --root server --no-cache server/src/engine/ --maxWorkers 4 --minWorkers 1`。干净检出为 73 个文件、1,394 项通过、7 项跳过。共享工作树为 75 个文件、1,419 项通过、7 项跳过。两者均为 0 失败。核查确认多出的 2 个文件和 25 项来自并行的 d1A，分别为 recovery +16、stops +5、main +2、session +1、store +1。
- 当时定向运行以上三个文件，82 项通过。`node node_modules/typescript/bin/tsc -p server/tsconfig.json` 退出码 0。

### 历史变异自证

为避免污染并行任务，在 Vitest 的 Vite 前置 load 钩子中仅替换目标文件的一处源码，每次独立启动测试上下文。每次验证目标加载一次、变异哈希不同、定向测试失败、无未捕获错误，最后恢复内存原文并重读磁盘。下表最后一栏表示改前、恢复后和磁盘的 SHA256 一致。变异列给出变异源码 SHA256 前 12 位。

| 代号 | 文件 | 改前与恢复后 SHA256 |
|---|---|---|
| P | `consumers/retryPoller.ts` | `003f227ea7b83077b6f9c19cabfbf0854d29324189ae90014a648a2dc750896c` |
| C | `adapters/claude/session.ts` | `7208b2baf5463f4e5582e50afb49a1c07aaa7ae83205c94b6b517bc6925de807` |
| I | `consumers/idle.ts` | `e5b4fbc6d594114711ff546efe7706368406709c8521c17a018fe86f0d739f20` |

| 编号 | 仅移除以下逻辑 | 失败数 / 用例数 | 变异 | 恢复核对 |
|---|---|---:|---|---|
| M1 | retryAt 大于 now 时跳过 | 1 / 33 | de2c6953fd98 | P 一致 |
| M2 | shuttingDown、draining、holding 全局短路 | 4 / 33 | dc0859f12f86 | P 一致 |
| M3 | retrying 跨轮去重 | 1 / 33 | b0d99f1241f5 | P 一致 |
| M4 | isSessionIdleForRetry 空闲检查 | 2 / 33 | 86163e17e246 | P 一致 |
| M5 | 缺目录写 gave_up | 1 / 33 | c6b6bc5c12ef | P 一致 |
| M6 | dispose 注销 | 1 / 33 | a0833d540dec | P 一致 |
| M7 | 后台任务存续时重新排期 | 1 / 35 | b61f1d302cb5 | C 一致 |
| M8 | 准备发送前撤销回收 | 1 / 35 | a1c4ba213b20 | C 一致 |
| M9 | error 且 retryAt ≤ at 时跳过 | 2 / 33 | 2092e1a32de0 | P 一致 |
| M10 | 查目录后复核停止记录 | 4 / 33 | e7f2d44d6157 | P 一致 |
| M11 | 待答请求阻塞 | 1 / 14 | ee563c4f2d88 | I 一致 |
| M12 | begin 撤销计时 | 1 / 35 | 7d4e8e9f32ae | C 一致 |
| M13 | 主会话 init 刷新截止时间 | 1 / 35 | b424b6dad426 | C 一致 |

## 并发阶段定向复验（基于 `44655262`）

新增 `host/mainRuntime.retrySendFailure.test.ts` 2 项。通过已登记的 `engine.retryPoll` 运行真实 MainRuntime、RetryPoller、MainSession 和 SQLite 内存库。仅让底层 `session.send` 首次拒绝，入口留存镜像、StopStore 和原始库行快照，轮询返回后断言。下一轮检查未进入 `cwdOf`，防止 MainSession 的第二道 waiting 检查掩盖误派发。显式重排后验证 fake driver 收到一次请求。

Vitest 2.1.9 使用 `--root server --no-cache --maxWorkers 1 --minWorkers 1`，按文件路径定向运行。新增 2 项、`host/mainRuntime.test.ts` 38 项、`consumers/main.test.ts` 17 项、`consumers/retryPoller.test.ts` 33 项、`adapters/claude/driver.test.ts` 35 项，变异前和恢复后均为 5 个文件、125 项通过，0 失败、0 跳过。本阶段未跑引擎全量或 tsc。

### 发送拒绝变异

每次独立运行新增文件，Vite 前置 `load` 仅命中指定文件一次，仅替换一处。逐项核对 AssertionError 的位置和差值，无未捕获错误。M 指 `consumers/main.ts`，P 指 `consumers/retryPoller.ts`。表中行号指新增测试，哈希为变异源码 SHA256 前 12 位。

| 编号 | 变异及实测差值 | 断言行 | 失败数 / 用例数 | 哈希 |
|---|---|---:|---:|---|
| R1 | M 跳过发送前写入，入口仍为 waiting/1 | 53 | 2 / 2 | 682a834f9b7f |
| R2 | M 发送前多加一次，attempts 为 3 | 53 | 2 / 2 | 8e89812b9f02 |
| R3 | M 拒绝后写 waiting，预期 stopped | 59 | 2 / 2 | 3c95a6778d98 |
| R4 | M 拒绝后保留递增次数，得到 2，预期 1 | 59 | 2 / 2 | 9670c0662fa0 |
| R5 | M 拒绝后丢失 retryAt，预期 now − 100 | 59 | 2 / 2 | b9973746c88e |
| R6 | M 拒绝后 at 变成 now，预期 now − 200 | 59 | 2 / 2 | 6d2f1f392dd5 |
| R7 | M 将普通 Error 消息写入 reason，预期「恢复执行失败」 | 59 | 1 / 2 | 88d4667c1a8e |
| R8 | M 忽略 EngineFault 消息，预期「引擎不可用」 | 59 | 1 / 2 | 1a6027af5f78 |
| R9 | M 只更新镜像，库内仍为 retrying/2 | 59 | 2 / 2 | 7ad006da3b92 |
| R10 | P 漏报 onError，调用 0 次，预期 1 次 | 61 | 2 / 2 | e0253832dea9 |
| R11 | P 未释放会话，占用集合大小为 1 | 65 | 2 / 2 | e66b9c3a23ed |
| R12 | P 未释放整轮，polling 仍为 true | 66 | 2 / 2 | 20d3d7fd8ffa |
| R13 | P 放行 stopped，下一轮多调用一次 cwdOf | 73 | 2 / 2 | 4584dd520b11 |
| R14 | M 拒绝后未清 retryId，重新排期后累计只发 1 次，预期 2 次 | 79 | 2 / 2 | 78ac7a3d9b72 |

每次恢复后内存原文和磁盘 SHA256 均与变异前一致。M 为 `e13d8873cc5279a897e21aab731b77c59125d9339ab47c596cbdc9cbc7f81310`，P 与历史表相同。恢复后和正常复跑后各核对一次 M、P、`host/mainRuntime.ts`、`consumers/stops.ts`、`adapters/claude/session.ts` 及以上 5 个测试文件，10 个文件的 SHA256 两次均与变异前逐一相同。

## 提交前复验（基于 `06dee542`）

- 定向 125 项在变异前和恢复后均通过，R1–R14 逐项命中上表断言，10 个文件的 SHA256 两次核对均一致。
- 独立检出该版本的源码和测试配置，叠加本包文件，依赖使用独立副本。引擎全量 77 个文件、1,463 项通过、7 项跳过、0 失败，server tsc 退出码 0。本包新增 2 项。
- 共享树含其他在制包。一次全量为 80 个文件、1,500 项通过、7 项跳过。随后扩大到 82 个文件时，1,503 项通过、7 项跳过，另有启动取消断言失败及 Windows 测试缺少 `koffi` 导致收集失败。启动取消文件单独复跑 11 项通过。共享树还出现过在制文件的 TS2352。两边的 7 项跳过已按文件和用例全名核对一致。本包开发自测以独立检出为准。
