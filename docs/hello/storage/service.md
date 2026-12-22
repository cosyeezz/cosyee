---
paths:
  - server/src/storage/v1/
---

- `isolation.ts` 的 `profile steps` 是单/十并发大档正反序诊断（非正式对照）。`steps.py` 离线按合成序号、写批和单调时钟还原前批等待、同库后台、检查点、复制、FULL 与回复；直方图边界 1/3/5/7/9 ms。10:25–10:30 历史性能数据与观测矩阵重叠，单并发第三对基线 334.30 ms 峰值未归因。COMMIT 不是物理刷盘证据。
- 隔离开发候选 wave3（非冻结 v1）：仅 P0 显式 batchable、无 signal/自定超时的紧凑写，封批前可收齐同库已登记的固定前台读集合（不在事务内，1 ms 定时器兜底，不保证实际唤醒上限）。独立 P4 NORMAL 单条 stream 显式 joinFullTail，原退让后若有唯一未封口的兼容 FULL 则以独立 savepoint 加入尾端，保留原操作摘要和收据，未命中仍单独提交。node run.cjs wave 用读回包与后台准入屏障验证：10 人拆批 9+1→10，跨批入队 1→0；2+1 前后台提交 2→1，提前确认 0。只证固定交错，连续负载下命中率、吞吐和延迟未验。
- 第七轮正式基线 quiet7c-2 按每组前滚动 60 秒和运行中连续采样重验，最终有效轮 3/12 对超标，均为十并发（+45.79/+44.63/+45.81%），FULL 写 p95 最差 8.7911 ms。早期未满 60 秒预采样的 4/12 超标结果只留档。P4 写等待前台批最多 6 ms 择隙试调无改善，已撤回。额外逐请求补跑有重叠疑点，不作独占验收。
- 宿主拥有唯一数据集恢复登记簿，须独立防回滚；先封准入、排空、独占并持久推进恢复中，再替换。Storage 需从读水位前至源 FULL 结束提供跨进程保护，未证明则拒绝。当前没有恢复登记簿，恢复不放行。授权下限不可授予权限。
- `BatchStore.writeBatch([{id,steps}], options?)`：1–16 组按序共享一个 FULL 事务，每号单独收据，单笔 lookup 可取 rows；同号同内容 FULL 可去重，冲突整批回滚，notApplied 不排除已有收据。超过 16 组、4096 步或 2 MiB 返回 limit，禁止嵌套组。
- `lookupBatch(ids, options?)` 默认只读快照，按序返回 committed/unknown，不含 rows；`settle:true` 等此前接受的写入完成再走写连接，成功一定 settled:true，读失败 unavailable。两接口空批、重号、非法原号抛错，批查超 16 也抛错。打开写连接先显式刷已有 WAL，失败不开放查询，不依赖自建库 auto_vacuum 的额外提交。单查及 settle 命中时均补刷（Metrics `barrierMs`），刷盘失败或写线程退出未重开时单查 unknown、批查 unavailable；默认批查不补刷。批接口经 `node run.cjs batch` 和 `node run.cjs inject batch` 验证。
- pin1 独立分区候选：`partitions.ts` 的 `withReceipt` 在可信外部 `RecoveryGuard` 内对照预先固定的实例、目录 token、冷 owner、独立世代、设备/文件号和快照外水位，复读原目标收据和唯一正文，借用内等待调用者完成；`recover` 同键互斥并复核身份。`pin.test.ts` 仅进程内替身；普通借用与旧恢复不自动受保护。未获真实恢复协调与业务授权，不可清热。
- 未封包 tier8 的 `partitions.ts`、`archive.ts` 在借用中核验文件身份和独立世代，源端绑定目标并复核授权；`catchup.test.ts` 仅合成单泵自动排空。未保证整体恢复水位或全程防替换。业务仍仅由 Usage 调度和清热，缺任一凭据保热，不并跑。
## 概要

独立候选。Storage 负责本机实例生命周期，业务通过 DataStore 发参数化指令。每库一个写 Worker、有限只读 Worker 和按需备份连接，实例之间没有共享请求队列。core.ts 声明公共接口，worker.ts 封装同步连接、事务和操作凭据。存储模块不接管旧库。调用方负责 SQL、业务版本约束、迁移与回退策略。参阅目录 README.md 和 contract.test.ts。

## 踩坑

- unknown 可能已提交。先按库和稳定操作 ID 查询凭据，不能推断未受理。事务中 expect 校验变更数，join 继续时保留子段变更，savepoint 回滚子段。独立预留用 transaction 并指定 full。
- TaskQueue 计算可以重复，外部副作用不属于计算回调。返回 Step[] 与租约、消息去重、暂存清理同库提交。跨库通过业务事件和目标凭据对账。
- 文件写入返回初始保护令牌，业务引用提交后才释放。回查不可用时停止回收。备份前保护引用，恢复到新目录并核对各库水位。跨库一致点需业务协调暂停。
- 守卫入口 run.cjs 依赖固定复制器副本与 integration/guard.cjs，禁用裸跑。类型和离线合约通过不代表生产可用。真实账号、旧数据库、宿主路径与 HTTP/RPC 未接入。

## 可选分区和归档

tier7 在目录持久化过期标记，未登记且无残留时过期不建库，已放行的在途复制仍要冷端围栏。只通过归档泵或实库 receipts.commit 复制，原始写句柄不可替代。profile ten/tenReverse 中 copyOverlap 按每个批成员所属 COMMIT 与备份复制区间是否相交分组，不代表因果。tier6 支持受信 EXISTS 条件待办、最多 8 步同事务清理、checkBody 复算及 expired 分支。防复活要求业务持久标记不可逆，目标首次复制起所有写均用 fencedCopy；无围栏旧计划不可混用。tierContracts 包含 conditions.test.ts 覆盖回滚、内容篡改与迟到写。tier5 独立增量仅新增 partitions.ts、archive.ts、tier-contract.ts、tier.ts。冻结 v1 无 sample 时保守每片一条。acquire 的 read 缺失不建库，finally 释放；enqueueStep 的 id 是业务身份、key 是逻辑分区，lookupProof 核验身份/分区/版本/摘要但不能单独授权清热。消费者通过 tier-contract.ts 引用四类结构契约；tier.ts 导出 tierPorts 和 mockTier。守卫 tierContracts 对比模拟与实库，注入提交后确认丢失，要求按稳定 ID 核对实际版本与摘要，只有凭据不能清热。care.recover 是单分区重开而非快照恢复。partitions.ts 按受控逻辑键登记和租用有限单写库，已登记文件缺失拒绝重建。archive.ts 提供同库 FULL 待办、限批消费、冷提交核验、持久证明和带租约栅栏的条件清理。业务方负责规范身份、版本、摘要、条件 SQL、计量汇总、月界和保留策略；不可把归档当成计费。旧三库快照不覆盖分区，不得直接整体恢复。守卫 archive、archiveFaults、tierProfile 分别验证协议、进程中断和开关混载。

## 存储性能复验

前台短读用队列深度在多个只读连接间分配，后台文件实例按需使用 FileOptions.background，聚合、清理、检查点和重复备份在前台活跃时短暂让行。对照原闭环和 profile 的两次无负载噪声、单项正反序与计划到达率，观察后台进展和积压恢复。不得用单独索引读代替并发交互，也不得忽略背景任务未完成的轮次。连续测量时上一臂排空的备份可能把冷却带入下一臂；统一静置后记录备份分段与截止时完成数，排空期间的完成不计重叠。备份只可覆盖当前 Worker 最近发布且身份未变的文件，轮转和重开用新路径。profile open 独立发起，ten/tenReverse 做十并发分项。batchSize 按提交批次统计，memberQueueMs 按每个成员的到达时刻计算；memberCommitMs 与 memberDispatchToReplyMs 按批内人数重复计入，不能当作独立事务数或直接相加分位数。sources 用独立缓冲验证真实发射，单缓冲只有一个 pull 消费者，未收到为未知。
