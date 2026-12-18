# 第 2 步 P1-d1B 到期轮询与 Claude 空闲回收

本包提供可注入的消费者和驱动选项。生产入口仍由旧 Manager 管理，切换时由 `host/assemble.ts` 统一接线。代码位置相对 `server/src/`。

## 宿主装配

1. d1A 恢复停止记录后，d1C 把同一份 StopStore 适配给 `new RetryPoller(options)` 和 MainSession。轮询器只需要同步的 `list() → Iterable<{sessionId, stop}>`、`get(id)`、`set(id, stop)`。若来源使用 `info`，在此处映射成 `stop`。每轮列出所有记录，含无观察者的冷会话。保持记录快照稳定，更新时替换对象。写回要让已打开的观察者同步看到结果。
2. 进程内只创建一个轮询器，传入已启动的 scheduler、毫秒时钟 `now` 和 `retryPollMs`。注入 `shuttingDown()`、`draining(id?)`、`holding(id?)`，后两者不传 id 时返回全局状态。停服时先 `dispose()`，再释放会话。释放阻止新派发，已交给宿主的操作由对应执行者负责取消或排空。
3. `idle(id)` 返回 `RetryIdleInput`，有快照时用 `session.state()` 和 `main.cards.list().length`，有活动驱动时传 `driver: { alive, idle }`。退出中的驱动传 `alive: false`，完全释放后省略 driver。冷会话可以没有 state，能查到的暂存队列或未答请求仍须计入。避免为了检查空闲就创建观察者或启动进程。
4. `hasRunningDelegateJobs(id)` 查现有委派任务中是否还有 running，`hasBackground(id)` 接状态点聚合源（旧 `dots.hasBackground`）。引擎自身的 `state.background` 只计 running。接入 `isCompacting(id)` 时合并借号压缩和宿主压缩流程，此外快照里 `compaction.phase === 'running'` 也阻止重试。
5. 普通重试先取 `cwdOf(id)`（在用目录或驱动目录），再取停止记录的 cwd，必要时异步 `findCwd(id)`。查找异常沿用旧实现按缺失处理。重新检查宿主、空闲和记录内容，通过后仍无目录才写 `gave_up`，保留 kind、reason、attempts，更新时间并去掉排期。
6. `executeRetry(id, expected, cwd)` 负责定位或恢复会话，检查引擎可用性，异步恢复后再核对 expected、停服状态和空闲条件，调用 `main.retry(true)`。由 MainSession 单独计数和写 retrying，发送失败也由它收尾。d1C 须让手动和自动重试共享 `isSessionIdleForRetry(id, input)`，保留 MainSession 的 resetting、retryId 保护。接线前 `MainSession.retry` 只检查回合、队列和卡片等本地条件，bridge 的 retry.now / retry.cancel 仍只转发。
7. 仅 rate_limit 的 compact、handoff、switch 交给 `onReset[action](id, expected)`，缺省或 retry 及其他 kind 走普通重试。每个回调返回覆盖操作全程的 Promise。d2 负责具体动作、失败落盘和回滚。普通发送、交接和换号按序等待，压缩跨轮占用该会话，其他记录可以继续。单条异常交给 `onError(id, error)`。

## 调度与驱动

| 用途 | id | owner | group / lane / cost | 排程和释放 |
|---|---|---|---|---|
| 到期轮询 | `engine.retryPoll` | `engine` | session / memory / low | register，interval 默认 60,000 ms，非正间隔不登记，dispose 按 id 注销 |
| Claude 回收 | `session.claude.idle-reclaim:<sessionId>:<uuid>` | `session:<sessionId>` | session / memory / low | upsertKeyed，delay 至少 1 ms，触发、重排、关闭和退出都注销旧 id |

- 通过 `createClaudeAdapter({ ...options, idle })` 或 `createClaudeDriver(ctx, idle)` 传 `ClaudeIdleOptions`。宿主传 scheduler，沿用旧 Runner 的 base id，每个实例固定 UUID。同一会话换进程时只移除本实例的任务。独立 engine-host 没有宿主调度器时用单个可取消的 unref 定时器，避免引入未启动的单例。宿主函数不会经传输协议自动进入 VM，远端若要判断宿主后台任务需另接状态来源。
- Claude 的 `idle.hasBackground(id)` 应合并状态点、委派后台标记和运行中的委派。到点还检查 CLI tasks、卡片、调用和压缩。仍忙或宿主判断抛错时沿用同一周期重排。每个会话至多一个计时任务，无需每次收到后台帧就重新注册。
- 初始化完成至首次开轮用 probeIdleMs（60 秒），此后用 idleMs（30 分钟）。准备发送前撤销，准备失败恢复。空闲时主会话 init 刷新期限，begin 撤销计时，finish 重排。回收走原有 close，exit.reason 为 closed，异常退出为 crashed。未改启动、stdin、进程树清理和中断超时。

## 与旧实现的差异及边界

| 旧实现 | 新模块和后续责任 |
|---|---|
| `claude/manager.ts:6332-6344` 直接查 runner、队列、提问、压缩、委派、状态点 | `consumers/idle.ts` 无存储依赖，增加显式待答请求、卡片和引擎后台快照检查。done、failed 不会永久阻塞 |
| `manager.ts:6346-6390,6506-6509` 管理 claude.retryPoll，按会话去重 | `consumers/retryPoller.ts` 增加整轮互斥、单轮重复 id 过滤及错误隔离。按记录数线性扫描，每轮仅为到期候选保留去重集合，跨轮只保留未完成操作 |
| `manager.ts:6370-6372` 判断到期及动作失败 | 仅 waiting 且有限数值 retryAt ≤ 本轮开始时间才候选。若 error 非空且 retryAt ≤ at，记下失败时动作已经到期，等用户重新选择，避免反复借号。若 retryAt > at，失败时原计划尚未到点，后来到期仍可执行 |
| `manager.ts:6426-6481` 查目录后比较 state，普通路径 sendInternal 后写 retrying，压缩后重试先写 | 轮询器复核完整停止记录，防止同为 waiting 的改期被覆盖。发送方沿用 MainSession 先写 retrying、attempts 加一，再发送的顺序。d1C 接账号进程归零钩子 |
| `claude/runner.ts:1387-1392,1470,2827-2834,3242,3281-3315` 探测进程短计时，init 可直接开轮，回收操作进程 | ClaudeSession 在 open 初始化完成后给首轮前的实例短计时。init 仅刷新已有计时，assistant / stream_event 延续现有开轮语义。进程托管包负责进程生命周期 |
| 停止恢复、压缩、状态帧在旧管理器内协作 | d1A 管停止持久化和重启恢复，d1C 连接 Store、重试与账号钩子，d2 管 idleCompact 看门狗及到点动作，e1 管 bridge 补帧。此包不切生产入口 |

## 自测

- `consumers/idle.test.ts` 14 项，逐项阻塞与恢复、冷会话、已结束的压缩和后台任务。
- `consumers/retryPoller.test.ts` 33 项，登记、注销、过滤、去重、动作分派、异步查目录竞态、错误隔离、冷会话。
- `adapters/claude/driver.test.ts` 35 项，含宿主及独立驱动时钟、发送和续轮、后台重排，FakeClaude 通过真实 adapter、测试 registry 与 MainSession 验证回收不写 stop。
- 从仓库根运行 `node node_modules/vitest/vitest.mjs run --root server --no-cache server/src/engine/ --maxWorkers 4 --minWorkers 1`，共享工作树当次 75 个文件通过，1,419 项通过，7 项跳过，0 失败。定向改用以上三个文件的完整路径，82 项通过。`node node_modules/typescript/bin/tsc -p server/tsconfig.json` 退出码 0。

### 变异自证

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
