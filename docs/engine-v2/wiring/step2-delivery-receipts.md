# 第二步接线 · 持久会话的投递凭证

父版 `2a3f6c29bf5eb089ffe1deb99b876228e8131d7c`。本地引擎已完成开发定向检查和独立类型检查，尚未送独验。生产仍用旧 Manager，未改前端、公开契约或外部账号。

## 从准备到开轮

1. 准备时核对同一真实会话、机器、引擎、账号和工作目录。按消息 ID 识别输入，同文不同 ID 仍是两条消息。把整批消息身份和本次尝试写进同一文件库，整组预留提交成功才调用驱动。
2. 明确拒绝可以重试。已经受理或结果不明都不自动重投。另一连接不能凭相同文本、时间或旧停卡清掉新尝试。
3. 确认开轮时先逐项核对整批预留，再在同一事务中确认凭证、出队和开轮。提交后才撤旧待答、发布 `turn.start`、更新可见队列并发布用户消息。首步 `store.start` 失败可重报同一回执，不能再调用驱动发送原文。

## 重启与显式处置

结果不明时保留正文、附件和停卡，提示用户处理。未决队首挡住后续普通消息，重开不补造用户帧。原连接仍在处理时，第二个连接不能接管。预热后本代已空闲的句柄可逐项复核，仍须检查在途尝试、冷启动准入和真实退出。

- 重发只能在原账号和原目录进行。结清旧尝试，用新 ID 发出。双击只有首次生效。外部可能已处理原请求，重发可能重复执行。
- 放弃可跨账号操作，不再投原消息，后项仍按原顺序等待。以上是引擎能力，界面接线另验。
- 恢复启动期间若另一连接已换号或改目录，尚未调用驱动的旧句柄停止回写。旧输入明确未发出，保留原绑定和可读内容。恢复和普通新发都不能将它带到新账号，只能回原绑定手动发送。
- 旧队列没有此类记录时沿用原规则。冷恢复授权只认本批加载的原队首对象，队列版本和绑定仍须有效，同值替换不继承授权。

常规 `defaultAccount` 按实际 ID 精确匹配，目录不得为空。非标准引擎即使注册了空 ID，持久预留也拒绝空绑定。没有正式驱动使用空 ID 的证据，不把 `default` 改成空串，也不回退到别的账号。

## 换号与手动重试

只有自动流程已通过检查并进入换号，手动请求才可在写卡前加入。手动先写卡会使原等待条件失效，不能重新放行旧操作。手动已写卡又在等待中换绑时，按原卡身份有条件回滚，只发通知，不改原因。无人接手就提示重新重试。等待期间换绑会使原手动调用失效，这是对照 `manager.ts` 得出的旧版差异，未用真实账号复现。

自动流程完成换绑、配置和恢复后，仅在会话空闲且没有自带提示时用新系统提示续跑一次。交接分支保留交接提示，未确认原消息不随换号重发。自动完成回执仍须真实宿主提供。

## 故障归因与回归依据

| 现象 | 原因与检查 |
| --- | --- |
| 预留失败 | 既有 `EngineError.detail` 给出 `phase=delivery-reservation`、`sent=false` 和 `messageId`。SQLite 原错只留本地 `cause`，断言零投且可重试。 |
| 确认失败 | 原确认和补确认使用同一批声明与真实确认回调。所有成员条件匹配后，两次触发器都只对本会话同 ID 抛错。 |
| 首次重发或放弃被拒 | 预热空闲句柄残留的启动和退出引用被误作在途。修正后两种双击均为 `[true,false]`，重发换 ID，放弃不送。 |
| 换绑后旧账号被写回 | 旧句柄整会话回写覆盖新绑定。第 24 例核对即时值、退出、零投和真正重开后原输入可复制，覆盖换号、改目录与同值换代。第 25、26 例覆盖手动等待与自动重叠。 |
| 冷恢复 7 败 | 已获授权的暂扣项和带原因的待发项被普通队列再次拒绝。只放行原对象，不改持久项。 |
| 重试竞争 2 败 | 启动与收尾误用同一条件。取消排期不撤回已调用的 `prompt`，不得覆盖已确认操作。只有自身预留或确认能阻止未投回滚。 |
| 迟拒 1 败 | 原排期替身在调用前抛明确拒绝，与场景冲突。该分支改用 `ACCOUNT_UNAVAILABLE`，已改期分支仍测 `ENGINE_UNAVAILABLE`。 |
| 失联重开 1 败 | `TRANSPORT_LOST` 不能证明未受理。旧 ID 仍拦截，显式双击只产生一条新历史和一次新请求。 |
| 重试失联 1 败 | 自身仍预留时保留不可投的 `started` 系统头，恢复尝试数、时间和 `retryAt`，停卡为 `stopped`。提交后复核代次和绑定，只通知一次，再轮询不投。 |
| 开轮 SQL 3 败、到期重试 SQL 2 败 | 凭证确认和绑定复核增加调用，分项如下。 |

## 同步、开销与回退

沿用 [WAL](https://www.sqlite.org/wal.html#the_wal_file)。仅在每批持久预留事务前临时切到 [FULL](https://www.sqlite.org/pragma.html#pragma_synchronous)，成功或失败后都尝试还原 NORMAL，还原失败记日志。开轮确认、流式帧、补发和空闲轮询不为预留另加同步提交。一次预留只要求一次同步提交，未计磁盘写入或系统调用。保证依赖文件系统和设备兑现同步请求，macOS 的 [额外同步](https://www.sqlite.org/pragma.html#pragma_fullfsync) 有平台差异。

单消息无系统头、不合批时，开轮同步段 `Store.sql` 从 8/9 次变为 9/10 次。原事务内多一次带 `reserved` 条件的凭证更新，原输入确认仍一次，查询仍一次，插入会话仍为 0/1 次。不含预留落盘。

到期重试只测在场会话单条系统头、一次轮询。`rp-adj02` 日志第 13、16 行分别为未装配目录 `[49,49,49]` 和权威目录 `[56,56,56]`。父版断言为 28、31，分别增加 21、25 次。以下分类及开轮次数来自原位断言，不是逐条日志。

| 每轮调用 | 未装配 / 权威 |
| --- | --- |
| 扫停卡、批查身份和未决 | 各 1 |
| 会话读取含事务绑定检查 | 4 |
| 带令牌回读停卡，按写卡前、写卡后至预留、删卡后分段 | 4+4+2 / 7+6+4 |
| 写卡前、等待前后、载荷转换后核未决 | 4 |
| 旧卡条件更新 | 1 |
| 切换和还原同步级别并读回 | 4 |
| 核操作令牌、抢占尝试、绑定摘要、原系统消息、头凭证 | 各 1 |
| 后续开轮等，含确认凭证、清空头载荷和原输入确认各一次 | 18 |

单系统头无队尾时已省去提前准备。路径转换可同步重入，保留四次未决检查和最终事务互斥。通知从第二个监听器起逐个回读停卡，防止重入或跨连接换卡后误报。次数取决于监听集合，不能外推到大批量、连续发送或逐帧性能。

隔离 Store 按新版、父版、新版顺序重开同一主库，三阶段 WAL 和 SHM 换代并完整关闭。绑定摘要、同文异 ID 预留、明确未发项、正文和顺序保留，父版新写可见，已确认项不复活。不能据此归因旧轮失败。旧版忽略辅助标记，退回前必须处理完待发与未确认消息，否则仍可能重投。

## 开发检查记录

下表为 2026-12-20 UTC，各轮不相加。最终两轮定向均无失败或跳过，表中命令退出码均为 0。

| 记录 | UTC 起止 | 结果 |
| --- | --- | --- |
| `rp-second02` | 04:01:55.9232890–04:01:58.7166246 | 前轮 3 文件 32/32 |
| `rp-old04` | 04:03:19.299–04:03:32.501 | 隔离同库 17/17 |
| `rp-second03` | 05:19:34.8665560–05:19:37.6573327 | 3 文件 32/32，16 件摘要不变 |
| `rp-adj02` | 05:23:49.5727904–05:24:07.1156626 | 36 文件 875/875，含上述 32 项，原 17 败均通过，清单、题名、分项数与 16 件摘要相符 |
| `rp06` | 05:35:29.302–05:35:51.982 | 独立 server 类型检查 22.680 秒，继承 `noEmit=true`，零错误，两路输出为空，27 件摘要一致 |

早期 `rp-first01` 为 10 过 4 败，`rp-first02` 在 01:09:41.430–01:09:43.292 UTC 通过 14/14，含启动超时重开和开轮后迟拒。`rp-second01` 为 31 过 1 败。`rp-adj01` 在 04:07:45.675–04:08:02.218 UTC 为 858 过 17 败，旧字节类型检查 04:13:44–04:14:06.670 UTC 通过。均不代替最终候选。插入额外查询的诊断不作验收依据。

## 文件与复跑模板

源码 7 件、测试 9 件，另有 3 份文档。下列路径相对 [引擎目录](../../../server/src/engine/)。

- 源码包括 [存储](../../../server/src/engine/runtime/store.ts)、[凭证](../../../server/src/engine/runtime/deliveryReceipts.ts)、[会话](../../../server/src/engine/runtime/session.ts)、[消费入口](../../../server/src/engine/consumers/main.ts)、[停卡](../../../server/src/engine/consumers/stops.ts)、[恢复](../../../server/src/engine/consumers/recovery.ts) 和 [宿主](../../../server/src/engine/host/mainRuntime.ts)。
- 改动测试为下表第 1、3、13、22、23、24、31、35、36 项。

按原顺序列出 `rp-adj02` 的文件和用例数。`rp-second03` 取第 36、35、13 项。

```text
 1 runtime/session.startPersist.test.ts 18
 2 runtime/session.staleAtomic.test.ts 15
 3 runtime/session.failedStartExit.test.ts 54
 4 runtime/session.resumeQueue.test.ts 24
 5 runtime/session.startCleanup.test.ts 8
 6 runtime/heldQueue.test.ts 13
 7 runtime/store.held.test.ts 4
 8 runtime/session.held.test.ts 25
 9 runtime/store.operationIdentity.test.ts 11
10 runtime/quotaJournal.test.ts 13
11 runtime/store.test.ts 7
12 consumers/main.test.ts 17
13 consumers/recovery.atomic.test.ts 13
14 consumers/recovery.availability.test.ts 20
15 consumers/recovery.test.ts 28
16 consumers/retryPoller.test.ts 33
17 consumers/stops.test.ts 5
18 consumers/stopIdentity.test.ts 8
19 consumers/resetActions.test.ts 70
20 consumers/resetActions.performance.test.ts 2
21 host/recoveredQueue.test.ts 140
22 host/mainRuntime.retryRace.test.ts 66
23 host/mainRuntime.retrySchedule.test.ts 93
24 host/mainRuntime.availability.test.ts 60
25 host/mainRuntime.test.ts 38
26 runtime/deliveryPerformance.test.ts 5
27 runtime/performance.test.ts 2
28 runtime/session.exitBoundary.test.ts 5
29 runtime/session.exitPersist.test.ts 7
30 runtime/session.startCancel.test.ts 12
31 runtime/session.test.ts 29
32 consumers/bridgePerformance.test.ts 8
33 host/mainRuntime.retrySendFailure.test.ts 2
34 host/oneshotRunner.perf.test.ts 1
35 runtime/session.deliveryReceipts.test.ts 11
36 runtime/store.deliveryReceipts.test.ts 8
```

定向命令用门禁脚本名代指已核准的脚本路径。文件参数相对 `server`，第二条的占位符替换为上表全部路径，每项加 `src/engine/` 前缀，不带序号和项数。类型检查从候选根目录运行。

```sh
node run-targeted-private.mjs rp-second03 src/engine/runtime/store.deliveryReceipts.test.ts src/engine/runtime/session.deliveryReceipts.test.ts src/engine/consumers/recovery.atomic.test.ts
node run-targeted-private.mjs rp-adj02 <36个文件参数>
node node_modules/typescript/bin/tsc -p server/tsconfig.json --pretty false
```

## 待验边界

受控子进程强制退出仅由断言证明进程中断后的库恢复，无独立 PID 或通信记录。未测物理掉电、macOS、整应用回退、跨版本并发、7×4、真实 CLI、账号、VM 或跨机。旧稿越界后已停用，接管审查仅核授权的六件，不能据此保证全机无写入。

启动取消观察项已关闭，恢复测试 `2a3f6c29` 独验合格。操作身份 `f4609e35` 仅万项到期时另一会话流式停顿一项退回，其余独验项通过。计划先提交本项，再修复停顿并安全重取。在最后一个提交合并验证三次提交的 12+4+3 个单点变异，另跑一次独立全量清单。两项均待合窗。
