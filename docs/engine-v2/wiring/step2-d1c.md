# 第 2 步 P1-d1C 主会话恢复和自动重试装配

`server/src/engine/host/mainRuntime.ts` 提供 `MainRuntime`、`MainRuntimeOptions` 和 `mainClaudeIdle`。本包只装配新层，生产入口仍使用旧 Manager。切换时由 `host/assemble.ts` 一次移交同一会话的管理权，避免两个管理器都续接或重试。

## 宿主接入

1. 等工作区、账号、配置和数据库就绪。创建本机 `RuntimeRegistry` 时可传 `onProcessesIdle(ref)`。按机器、引擎和账号区分，只有带 sessionId 的闸门占用才算会话进程。释放后同一账号没有其余会话才通知，覆盖主动关闭、异常退出、空闲回收及独占排空。模型查询、登记会话、重复关闭、注册中心停机不额外通知。监听器拿到账号副本，同步异常隔离。切换包按 `ref.type` 分流，Claude 传 `ref.accountId` 给账号服务补做 MCP 同步。
2. 用同一组宿主回调注册适配器。Claude 现有入口接受 `createClaudeAdapter({ ...claude, idle: mainClaudeIdle(host, { idleMs, probeIdleMs }) })`。两个时限可省略，分别沿用 30 分钟、60 秒。宿主调度器和后台判断经 `idle` 传给驱动。宿主状态点或运行中委派任一个为真就推迟回收，CLI 自己的任务、卡片、调用和压缩仍由驱动判断。VM 里的独立 engine-host 不能收到宿主函数，需要单独的后台状态来源。
3. 先迁移有效会话，再按 [d1A](step2-d1a.md) 导入旧停止记录。一个本机库只构造一次 `const runtime = new MainRuntime({ ...host, registry })`。构造即恢复遗留 retrying，`runtime.stops` 和 `runtime.mains` 供宿主共用。只给本机 chat 注入共享库。收到 `session.removed` 按机器和 id 释放观察者。
4. 宿主调度器启动后 `await runtime.start()`。先等 d2 的 `recoverQuotaCompacts(stops, mains)`，再登记 `engine.retryPoll`，再由 `Recovery.start()` 错峰登记续接，最后在该方法内清孤立 stop。启动失败时撤销已登记的轮询和续接。启动完成后才开放外部投递。
5. 停机 `await runtime.dispose()`。先关闭接收入口、注销轮询和未触发的续接，等已接收的宿主投递、Recovery 校验和发送、在途目录查找、普通重试和 d2 动作完成。再释放 MainSessions、解除注册中心监听、关闭注册中心和数据库。宿主停止回调抛错仍会走完清理。重复启动或释放不重复登记、关闭，释放后不能重启同一实例。

### MainRuntimeOptions

| 回调 | 约定 |
|---|---|
| `scheduler`、`schedule(id, delay, run)` | 前者提供 register、unregister、upsertKeyed，轮询默认每 60 秒一次，retryPollMs 非正禁用。后者按 [d1A](step2-d1a.md) 登记一次性任务，返回注销函数，执行时等待 run、报告异常并在 finally 注销。staggerMs 默认 1000 |
| `now`、`onChange`、`optionsFor(info)`、`onError(id, error)` | 毫秒时钟由停止库、续接、轮询和 MainSession.retry 共用。onChange 接停止记录变更，optionsFor 提供卡片和事件等原有宿主选项。轮询单项异常交给 onError |
| `canResume(record)`、`markUnread(id)` | 对启动中断续接核实工作目录和外部配置，标未读沿用 Recovery 的时序 |
| `shuttingDown()`、`draining(id?)`、`holding(id?)`、`stopDelivery()` | 无 id 查全局，有 id 查会话。stopDelivery 必须立即阻止外部新投递，可返回 Promise 等待已接收的工作 |
| `cwdOf(id)`、`findCwd(id)` | 顺序为宿主当前目录、已挂接会话目录、stop.cwd、异步查找。未提供 findCwd 时查本机 sessions。查找异常按缺失处理。确认仍空闲且记录未变才写 gave_up |
| `driverOf(id)`、`hasBackground(id)`、`hasRunningDelegateJobs(id)` | 可选 driverOf 返回 alive 和 idle，退出中 alive 为 false，释放后省略。后台源应包含状态点及委派后台标记，另查 running 委派，不创建新任务管理器 |
| `isQuotaCompactActive(id)`、`isHostCompacting(id)` | 借号压缩和宿主压缩任一为真就阻止重试。引擎快照的运行中压缩、后台任务也会阻止 |
| `recoverQuotaCompacts`、`onReset` | d2 接入恢复和 compact、handoff、switch，回调返回覆盖整个动作的 Promise。未接时保留限流动作原排期，避免误发普通重试 |

## 发送边界

- StopStore.list 的 `{ sessionId, info }` 逐项映射成 `{ sessionId, stop }`，get、set 仍用同一库。轮询按停止记录数线性扫描，无需查询全部历史。到期后才看已有观察者或按 id 查冷会话的请求和未消费输入。初次判忙时不预热驱动、不创建观察者。现有 `Store.pending` 会读取该会话全部未交付输入，成本随队列长度增长。
- [d1B](step2-d1b.md) 在查目录后核对完整 stop。普通路径只用本机已绑定的 chat 句柄，记录上一轮 turnId，经 MainSessions.resume 核实引擎和账号。挂接前和发送前再次按内容核对停止记录、账号、回合、排空、暂停和停机状态，旧句柄已失效也不能重新挂上。核验期间已开完一轮同样跳过。不会因同 id 被删除而新建会话。
- 手动和自动发送共用 `isSessionIdleForRetry`。实时快照、卡片、尚未开轮的在途消息、宿主忙碌源共同决定能否重试。另保留 resetting 和 retryId 防重入。只有 MainSession 写一次 retrying 并计数，写失败直接拒绝，原排期和观察者镜像保持不变。发送本身失败沿用 MainSession 的 stopped 收尾。

## 与旧管理器的差异及后续

| 旧实现（位置相对 server/src） | 新层 |
|---|---|
| `claude/manager.ts:6332–6390` 从 Runner 和状态点判空，登记 claude.retryPoll | engine.retryPoll 沿用 [d1B](step2-d1b.md) 的整轮互斥和过滤规则，补查引擎快照、待答和在途。仅 rate_limit 的特殊动作交给 d2 |
| `manager.ts:6426–6481` 查目录后比较 state，普通重试先发送再写状态 | 比较完整内容和会话绑定，先落盘再发送。目录与绑定不符时保留排期，不改绑。缺少引擎或账号、绑定账号不可用导致恢复失败时交给 onError，保留排期。旧 `manager.ts:5998–6007` 对未知引擎写 interrupted 并标未读 |
| `manager.ts:3888–3894,4299–4321` 进程退出通知，`accounts/index.ts:821` 再核对数量 | 注册中心按账号闸门最后一个会话释放通知，计数口径为持有会话的生命周期，包括启动中占用，不统计独立探测和操作系统子进程 |
| `manager.ts:1054–1067,6498–6529` 统一恢复和关闭 | d2 仍需接 idleCompact、借号压缩恢复、held、retry.compact 和到点动作的失败落盘与回滚。切换包接迁移、配置、调度、目录、忙碌源、账号服务及真实投递入口。bridge 补帧、配置持久化、待答和计划续接分别留给 e1、e2、e3 |

## 验证

- 定向运行 host/mainRuntime、consumers/main、runtime/gate、consumers/idle、consumers/retryPoller、consumers/stops、consumers/recovery、adapters/claude/driver 共 8 个测试文件，166 项通过。集成用例使用真实 SQLite 关库重开、可手动触发的调度器、脚本驱动和 FakeClaude，未调用真实模型或生产入口。
- 按指定参数 `vitest run --root server --no-cache server/src/engine/ --maxWorkers=4 --minWorkers=1` 运行 engine 全量，76 个文件通过，1461 项通过、7 项跳过、0 项失败。跳过项分布在 conformance/capabilities（3）、conformance/skip-cleanup（2）、Claude（1）和 ACP（1）一致性测试。server 的 `tsc -p server/tsconfig.json --pretty false` 退出码为 0。
- 分 4 批运行 16 项变异，每项使用独立 Vitest 上下文和 Vite 前置 load 钩子。仅替换一处内存源码，目标模块各加载一次，逐项执行该目标测试文件的所有用例。每项均命中指定断言，未捕获异常为 0。关闭上下文后按原位置反向替换并重读磁盘，改前、恢复后内存及磁盘 SHA256 一致。变异列为变异源码的 SHA256 前 12 位。

| 编号 | 变异 | 测试文件 | 失败 / 总数 | 变异哈希 | 恢复核对 |
|---|---|---|---|---|---|
| M1 | 不检查统一空闲谓词 | main | 1 / 17 | `16654cd88386` | M 一致 |
| M2 | 恢复时不复核 stop 内容 | mainRuntime | 3 / 38 | `ef337bed3875` | H 一致 |
| M3 | 忽略已结束的新一轮 | mainRuntime | 1 / 38 | `0fee1b0d8204` | H 一致 |
| M4 | 停机不注销轮询 | mainRuntime | 3 / 38 | `b27113214c68` | H 一致 |
| M5 | 停机不释放 Recovery | mainRuntime | 2 / 38 | `313cc8fcb1db` | H 一致 |
| M6 | 写 retrying 失败仍继续发送 | mainRuntime | 1 / 38 | `aef1767f727c` | M 一致 |
| M7 | 单个会话释放即报账号归零 | gate | 1 / 8 | `211ed36cfb74` | R 一致 |
| M8 | Claude 回收忽略运行中委派 | mainRuntime | 1 / 38 | `1c4b627cf868` | H 一致 |
| M9 | 忽略账号绑定变更 | mainRuntime | 1 / 38 | `081c21323014` | H 一致 |
| M10 | 手动重试跳过宿主开关 | mainRuntime | 5 / 38 | `ad3d7974b7e8` | M 一致 |
| M11 | 关闭时不等在途操作 | mainRuntime | 2 / 38 | `bf5861c76763` | H 一致 |
| M12 | 去掉 retryId 防重入 | main | 1 / 17 | `b865b9868e1a` | M 一致 |
| M13 | 去掉 resetting 防重入 | main | 1 / 17 | `ac353ce898f6` | M 一致 |
| M14 | 不检查删除后失效的句柄 | mainRuntime | 1 / 38 | `3b3ec6cbf784` | H 一致 |
| M15 | 忽略已接收但未开轮的消息 | mainRuntime | 1 / 38 | `7aa08a478b9c` | H 一致 |
| M16 | 不限制本机 chat | mainRuntime | 1 / 38 | `c9e8b1ef0710` | H 一致 |

以下位置相对 `server/src/engine/`。

```text
M  consumers/main.ts  e13d8873cc5279a897e21aab731b77c59125d9339ab47c596cbdc9cbc7f81310
H  host/mainRuntime.ts  29fa5195e1a20be90d4ce26a093678ad24cd1158e9fe010f6986192452d3ef34
R  runtime/index.ts  7622282bf6e1dc2eaaf0da825b3ca55598362af34d5c489102fe9dec31bdb573
```
