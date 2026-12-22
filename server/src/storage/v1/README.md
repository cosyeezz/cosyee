# Storage v1 并行接口

### 恢复登记簿责任更正（优先于开发夹具）

宿主是按稳定数据集登记的独立恢复代次、操作编号、状态、实际实例世代绑定和授权版本下限的唯一权威。下限不是授权。当前没有恢复登记簿，恢复不放行。Storage 必须在读水位前获取跨进程共享保护，持有至源 FULL 确定结束；恢复先封新准入、排空、独占、持久推进并登记恢复中，最后才允许替换。核验与对账并重新核实授权后方可发布。无域外锚点、未知结果或无法排除旁路时拒绝。当前未证明跨进程保护。

### pin1 分区凭据（仅新隔离库）

独立取 `partitions.ts`，不叠加 tier7。`instance` 分列目录 token、冷 owner、generation、device、inode；可信恢复协调者在快照外固定 `InstancePin`，含逻辑分区与单调 watermark。`withReceipt` 在 `RecoveryGuard.withPinned` 排他范围内复核原绑定、原操作收据、唯一 k/rev/digest/body 与前后实例。`finish` 必须等待 Usage 的源 FULL 条件提交；证据不能离开借用当许可。协调者必须阻止恢复、换库、退役和目标变更；普通 use 或旧 restore 不自动接入。`pin.test.ts` 仅用进程内替身验证，未证明真实恢复水位、外部文件替换保护或业务清热授权。

### 隔离开发诊断（不是冻结版入口）

`node run.cjs wave` 仅做因果顺序检查，不输出延迟。开发候选允许同库 P0 读显式 `batchable:true` 参与写批封口前的固定快照；只等待已登记且剩余容量足够的读，事务开始前停止收集，1 ms 定时器、满批、关停及不兼容写可提前截断。不能等待新一波请求。原读写起点、FULL 和落盘后确认不变。

只有调用方已确认独立、适合 savepoint 的短 P4 NORMAL 单条写才可指定 `joinFullTail:true`。原让行结束时可加入唯一尚未派发的显式 P0 FULL 紧凑批，最多一条，立即封口；否则仍独立执行。共享外层提交可能共享提交失败，须逐操作按原 ID 对账；不可用于事务计划、授权、清热或依赖独立提交的操作。仅隔离负载中 stream 选择此项，清理仍在另一库，checkpoint 不合并。Worker 仅在诊断时返回成功 COMMIT 次序与持久级别，逐请求跟踪另标 joinedTail，不把后台计入前台成员。

正式对照 quiet7c-2 仅十并发三对超标。wave 的固定顺序反例不是性能验收，实际拆批、尾部搭乘率及 p95 待独占复测。

在本目录经原守卫 `node run.cjs profile steps` 将 stdout 重定向到新日志，再用 `python steps.py 日志 新成员文件` 离线输出 JSONL 汇总。仅限合成数据。每档正反序各一对、每臂 5000 条，非正式验收。全量 trace 的 requests 下标为 seq，events 中 session 且 writer 为真的事件按回包顺序从 0 编 batch，members 为 [seq, 入队时间]；start 为开批，run 为获调度及封批，locked 为 BEGIN 返回，commitStart+commit 为 COMMIT 返回，reply 为主线程收到回包后的续体，after 为调用者完成。ticks/timers 是 1ms 采样与后台让行的目标和实醒时间，background 是调用区间（含等待），不可当作实际占写者区间。直方图按 [0,1)、[1,3)、[3,5)、[5,7)、[7,9)、[9,∞) ms，tenths 为向下取整的十分之一毫秒桶，quantiles 为 p50/p95/p99/max。单/十并发另看 >3/>5 ms，阶段标记允许交叠，非因果分摊。10:25–10:30 旧数据与观测矩阵重叠；保留单并发第三对基线 334.30 ms 尖峰。

未封包 tier8 仅新隔离数据：复制计划要求 authorize 条件 UPDATE、checkBody 复算；分区目录和冷端核对 token 与 generation，活跃借用校验文件身份。`node run.cjs catchup` 是合成自动调度夹具，停流后清零不代表持续追平。缺整体恢复水位及全程换库互斥，不可用于业务清热。现行 Usage 是唯一调度者，禁止并跑。

来源为 b6b0dd81 固定版，目录 server/src/storage/v1，全目录归 Storage 维护。仅限自有物理副本。接口版本 1 仅追加可选字段，破坏性修改需架构和调用方提前确认。禁止对真实库运行。入口 index.ts，测试入口 run.cjs 依赖原 integration 层级下的 guard.cjs 和副本凭证。

## 调用

```ts
import { Storage, Metrics, type DataStore, mockStore } from './index.ts'
const storage = new Storage(isolatedRoot, 1, new Metrics(256))
storage.register('example')
await storage.start()
try {
 const store = storage.store('sessions')
 await update(store, 'session1', 3, 'session:op1')
} finally { await storage.close() }

// 业务方先通过 migrate 创建自己的表，示例假定表已存在。
async function update(store: DataStore, id:string, expected:number, op:string) {
 const result = await store.write([{
   sql:'UPDATE example SET version=version+1 WHERE id=? AND version=? RETURNING version',
   params:[id,expected],expect:1
 }],{id:op,sessionId:id,priority:1,durability:'full'})
 if(result.status==='unknown') return store.lookup(op)
 return result
}
const fake = mockStore({version:3},(draft,step)=>{
 if(step.params?.[1]!==draft.version) throw Error('conflict')
 return [{version:++draft.version}]
})
await update(fake,'session1',3,'session:op1')
```

每个 Storage 实例对应一个本机私有根。宿主独占生命周期，串行 start 和 close，失败后显式关闭并重开。业务只持有 DataStore。read(steps,options?)、write(steps,options)、transaction({steps},options)、lookup(id) 返回 Promise<Result>。Step 是可信仓储的单条静态参数化 SQL，禁止传入用户 SQL、连接管理语句、内部表或拼接路径。SQL 及表归业务方。参数限 null、有限数字、bigint、字符串及 Uint8Array。列值按 Node SQLite 默认读法，大整数转文本读取。返回 rows 按步骤排列，单步最多一万行，整次结果最多 4 MiB。历史按有唯一尾键的复合游标分页。DataStore 接受模拟实现，mockStore 回调仅为测试解释步骤，不跨线程，不提供物理持久性或 SQLite 约束。

调用方保留参数，排队前复制步骤，Worker 执行 SQLite。事务只在所属库内，最外层独占一次提交。嵌套使用 {sql:'',group:{mode:'savepoint',steps,onError:'continue'}}，仅预期变更行数冲突可继续。join 继续时保留前序变更，savepoint 回滚子段，rootOnly 拒绝嵌套。默认 full 在提交后确认，normal 仅用于可重建数据。关键预留独立调用，不能混批。业务在同笔事务校验 session、绑定、上下文版本、顺序和业务消息 ID。操作 ID 在库内唯一，重试保持步骤、参数与持久级别完全一致。committed 已提交，duplicate 返回原结果，conflict 需要核对或重新读版本。overloaded、closed、limit、restricted、cancelled、timeout、rolledBack 均无成功确认。unknown 包括提交结果未知或查无凭证，先对账，禁止据此补投。查询取消和超时在排队和步骤、行间协作检查，不能抢占单次原生调用。关闭拒新并等待在途请求，无强制原生中断保证。

## BatchStore（分区借用、Store 与 mock）

`writeBatch([{id,steps}], options?)` 在一个 FULL 事务按顺序执行 1–16 组，每号独立收据，可用 `lookup` 取原结果。与已有 FULL 原号内容相同为 duplicate，不同或 expect 不符则整批回滚；notApplied 仅表示本批没写该号。超过 16 组、共 4096 步或 2 MiB 上限返回 limit，嵌套组 restricted。空批、重号、非法原号抛错。unknown 必须按原号对账。批写及 `write` 开启 `timing:true` 后可见 queueMs、execMs、commitMs、fullCommits（确认写入的 FULL 提交数，不是刷盘次数；合并提交不能累加）。

`lookupBatch(ids,{settle:true})` 等已接受写入结束，再由写连接查；成功必为 settled:true，不涵盖后来写入。默认只读快照 settled:false。按输入顺序只返回 committed/unknown，不含 rows；读失败 unavailable、空 items。空批、重号、非法原号或超过 16 个都抛错。写线程退出至成功重开期间，单查一律 unknown，批查 unavailable。收据不是清热授权。

写连接取得独占权后先对已有 WAL 调用 fsync，再开库并放行读连接，失败则打开失败，不依赖自建库 auto_vacuum 的隐式提交。收据未单列持久级别，且单查被归档证明等调用方用来确认提交，故 `lookup` 和 settle 都走写连接，命中时一律补刷一次 WAL（包括 NORMAL 和旧收据）；失败分别为 unknown 和 unavailable。默认批查只报告可见性，不补刷。成功调用耗时单列 Metrics `barrierMs`，不是写入的 queueMs、execMs 或 commitMs，也不证明掉电安全。

## 模块分工

- Session、Context、Delegate、Prompt、Mailbox 提供 Repository<T,Q> 或自有类型化仓储。BP2kDt FixtureStore 只作行为对照。Session 同步事务需拆为参数化步骤，Jobs 临时结果改走文件引用，Prompt 独立快照按业务定义，发件行与业务行同事务。均待原责任方接线。没有改动现有运行路径。
- Usage 可用 tasks.ts 的 new TaskQueue(store,business,{handle})，enqueue(messageId,stringPayload)、start、stop、receipt、backlog。计算在事务外，返回同库 Step[]，允许重算，禁止外部副作用。数字用例只用于合成验证。暂存与凭据归任务模块，真实计量规则归 Usage。
- files.ts 的 FileStore.open(root,{references}) 按库回查引用。put、protect、release、read、list、collect、close。登记业务引用前先保护，提交后释放保护，结果未知时保留。引用释放后延迟回收。VersionedCache 由仓储提交后调用 committed 失效。
- maintenance.ts 的 migrate(storage,role,plan,parent,gate)、backup(storage,dir,hooks,gate?)、restore(source,target,hooks) 依赖业务提供 Coordination 和 SnapshotHooks。只恢复至空的新目录。迁移失败由 gate.block 封库。默认三库水位独立，需要严格一致点时由宿主暂停写入。
- Observability 使用 metrics.ts 的 Metrics(capacity)、tryEmit、pull、dropped。默认关闭，有限缓冲，独立拉取，不接受正文或凭据。无监控服务依赖。

## 验证

在本副本 server/src/storage/v1 执行以下受守卫命令。

```powershell
node run.cjs types
node run.cjs batch
node run.cjs inject batch
node run.cjs core
node run.cjs all
node run.cjs bench smoke
```

契约用例见 contract.test.ts，真实临时库与模拟共用。夹具对照为行为级，未装载第三阶段补丁。接口交付不代表生产性能、跨平台、断电、长稳或真实业务链路通过。

## v1 可选增量

- write 可显式传 batchable:true。仅适合能共用一次 FULL 或 NORMAL 根提交的小型单步指令。普通单步最多 16 条，无返回行的短 DML 最多 64 条，各自用保存点和独立操作凭据。transaction 始终独占根提交。不同调用之间没有先后保证，依赖顺序必须 await 前一笔或业务校验序号。
- StreamBuffer.begin 写入未完成标志，accept 只确认内存缓冲，调用方按时间或满 32 Ki UTF-16 单位前 flush，终刷 flush(true) 由业务计划原子写入正文和终态。blocked 和 overloaded 由上游暂停并保留原片段。中断后按业务水位重建，禁止猜测完成。
- Store.queues 和 sample 分别提供队列快照、异步数据库及 WAL 大小采样。Metrics 拉取消费方另行调度。备份采用单独只读连接及有期限的读快照。
- 文件所有权标记含本机 PID 与随机标识。异常退出后仅在确认原 PID 不存在时恢复。PID 复用或恢复围栏残留时停止，需外部核对。Windows 目录项刷盘与 ACL 需宿主实测。
- 任务凭据和操作结果不自动过期。使用方必须限制结果大小和敏感字段，制定去重保留及归档计划。跨库备份默认覆盖三库，额外注册库单独协调。原生 SQLite 单次调用不可保证硬中断。

```powershell
node run.cjs faults
node run.cjs inject
node run.cjs bench small
node run.cjs isolation tiny
node run.cjs isolation small
node run.cjs isolation large
```

## tier7 条件归档（隔离增量）

- tier7 在目录库按分区和稳定操作 ID 写入到期标记并核对摘要。复制首次登记在同一目录写事务排除已终止身份，打开后再查，已放行的在途写由下面的目标围栏拦截。只有确定无登记且无残留文件时才能不建库确认过期；登记未就绪、文件缺失、未知结果或核验失败保留待办，等待恢复。目录的持久过期优先于旧复制回执，复制重试返回 conflict。未启用目标围栏的旧数据不可混跑。目录与冷库必须一并保留。
- 只用 ArchivePump 或真实 tierPorts 的 receipts.commit 复制，不把原始 use/acquire 写句柄、模拟解释器或其他未查目录的写入当成受保护复制。业务只允许复制建库，禁止提前用写句柄建月库。首次复制自行在 write 内包含幂等业务建表；若已登记但建表前中断，须先恢复该分区及缺失表再续过期。

- `stageArchive(ref,due,when?)` / `enqueueStep(job,when?)` 可传受信 `SELECT 1 FROM ... WHERE ...`，通过 EXISTS 判断，不能用返回单行 0 的 SELECT。条件假跳过，条件真且同身份版本的摘要或分区不符则约束失败，调用方根事务必须中止，禁止可吞错的分组。使用位置是业务已有的同库 FULL 步骤列表，不另开提交。无条件路径不变。ArchiveRef.key 是稳定身份，ArchiveJob.id 对应它，ArchiveJob.key 才是分区。
- `ArchivePlan.remove` 支持单步或 1–8 条 UPDATE/DELETE，每条强制 expect:1，无分组、无 RETURNING；同一源事务内再检查证明和租约。由业务在 SQL 中约束身份、版本、摘要、pending 排空及未过期条件。任一步不匹配则整体回滚，已持久证明保留，后续仍需重验。
- `verify` 可带回 body；`checkBody(row,ref)` 在读取实际行后由业务复算规范摘要，必须返回 true 才通过。也可传给 `receipts.reconcile` 第三参数或 `lookupProof` 第四参数。不传时仅核验列，不能证明正文未变。冷版本须不可变，不记录 body。
- 同版本到期不是 superseded。选择此协议时从首次复制起，**所有**目标写（含旁路重试）都必须用 `write:fencedCopy(ref,steps)`，在同一 FULL 事务检查持久过期标记。源库以不可逆同版本过期标记停止可见性，同时确保有可扫描待办；已完成的版本用同事务重新 stage。已有同一待办不会提前 due。`plan` 返回 `{expired,coldDelete}`：expired 必须是对已过期精确版本的幂等 UPDATE 核验（前后各执行一次），coldDelete 必须是只匹配该版本及摘要的 DELETE，允许零行，Storage 不限制其实际行数。先核源标记与租约，再于目标库同事务写永久围栏和删除，复查围栏后在源库复核标记并结束待办，不清理热明细。从未登记时只写目录围栏，既有分区的业务表须已就绪。不能清除围栏、绕过写保护、改分区或以旧快照覆盖；旧无围栏写计划不能直接改用新计划重放。跨库中间窗口仍由业务过滤已过期项，未知保留待办。

## 可选分区和归档（隔离草案）

独立类型入口 `tier-contract.ts`，实现入口 `tier.ts`，不要求更改冻结 v1。`tierPorts(source,pool,adapter)` 和 `mockTier(factory,state?,limit?)` 返回同一 `TierPorts`。示例见 `tier.test.ts`。模拟由业务提供内存 DataStore（可用 mockStore）和 state.pending 切片，复用 state 可测试重试，不模拟 SQL、租约时间、磁盘或真实进程崩溃。

- `partitions.use(key,fn,create?)` 只在回调内使用 DataStore；回调抛错也释放引用。
- `tasks.status()` 返回 pending、oldest（最早 due 的毫秒时间戳，空为 null）、ready（到期且无有效租约）。`tasks.tick(signal?)` 内部领取、重核、完成或延后，不提供无条件 ack。completed 包含已证实被新版本替代的待办。
- `receipts.commit(ref,steps)` 每个分区按 key + revision 产生稳定操作 ID。同一 ID 同一规范步骤为 duplicate，不同为 conflict；摘要应包含在不可变步骤中。unknown 必须先 `receipts.reconcile(ref,verify)`，只有目标提交凭据与唯一实际版本、摘要均吻合才返回 verified；不可访问为 unknown，已提交但内容不匹配为 conflict。不可仅凭 verified 或 lookup 清热。使用独立接口时不要再用不同计划重复驱动同一待办。
- `care.recover(key)` 重开空闲分区并核验登记身份，不是从外部快照恢复。`care.maintain(key,async limit=>({id,steps}),signal?)` 用 P4 FULL 提交 1–8 步（返回 null 表示无工作），按队列等待、WAL 和耗时缩批。调用方须保证每步 SQL 限行、稳定 ID 和与归档的互斥；步数不等于行数。

调用方为每个 Partitions 指定独立受控目录和独占的目录表所在库。start 后 use(key, async store => ..., create=false) 在租用期间访问分区，不要保留连接、调用 close 或返回未等待的工作。首次写入显式允许创建。键如 m202601；list(after) 每次最多 128 项。默认同时打开 3 个库，各单写单读，忙时拒绝而非无限排队。已登记但缺失的库不能当空库。停止泵并等所有调用退出后，先关闭池再关目录库。旧三库快照不包含这些分区，不能用于分层整体恢复；联动备份和安全退役仍待验。

热库先 initializeArchive。commitWithArchive 将业务步骤和 stageArchive 放入同一 FULL 事务；自行拼接 Step 时也必须使用 FULL。ArchiveRef 包含业务规范身份 key、正整数 revision、摘要 digest、分区 partition，due 是绝对毫秒。Usage 提供月界、滚动 24 小时热存、合计 90 天保留、独立汇总防重和修正差额；归档不计费。禁止在步骤中存储访问凭据。

ArchivePump.tick(signal) 每次按压力处理 1–8 条，40 ms 是停止追加下一条的预算，不抢占正在执行的 SQL。调用方负责提交唤醒和定时补扫。租约 30 秒；失败退避上限 60 秒。plan 必须可重复、按相同版本返回相同冷写步骤。verify 必须核验实际内容并仅返回一行 k、rev、digest。remove 必须以身份、版本、摘要以及业务依赖为条件，只改一行；superseded 分支只允许 UPDATE 核对更高持久版本。框架检查行数，不替业务证明 SQL 条件。清理需与恢复、到期删除互斥。跨库不是原子事务。证明与防重凭据不随明细自动到期。

```powershell
node run.cjs types
node run.cjs tierContracts
node run.cjs archive
node run.cjs archiveFaults
node run.cjs tierProfile
```

tierContracts 预期出现 `mock: committed` 和 `real: lost ack reconciled` 两行，均以 `rotation, expiry OK` 结尾。archiveFaults 预期依次 recovered staged/copied/verified/proved/cleaned。archive 使用受守卫的合成满盘码，不是物理满盘。archiveFaults 覆盖五处进程中断。tierProfile 用独立重建的十并发大档，关闭/开启/开启/关闭，六项维护外加计量分页 JSON 导出及双月归档夹具；它不替代 Usage 接线、真实首字、流式间隔或原闭环。

## 性能复验补充

Foreground priorities 0 和 1 更新实例内最近交互时间。前台读请求在轮转基础上选择待办较少的连接，后台任务在提交进连接队列前有界等待。单次延后不会持有写事务。没有调整 FULL 或自动放宽超时。重复备份只在上次完成时仍有前台活动且 250 ms 内再次遇到前台活动时让行，首个备份立即发起。仅允许同一个备份 Worker 覆盖其最近发布且文件身份未变的目标，A→B→已有 A、重开后覆盖旧目标均拒绝；应使用新路径。需要让路的后台文件发布实例可在 FileStore.open 的选项中传 background: storage。交互文件默认不启用该选项。

以下验证包含双基线、单项顺序与反序、固定到达率、积压恢复和闭环。均从独立物理副本目录运行，每次分配新的临时根。
```powershell
node run.cjs profile attribute
node run.cjs profile reverse
node run.cjs profile rates
node run.cjs profile open
node run.cjs profile ten
node run.cjs profile tenReverse
node run.cjs sources
node run.cjs backlog
node run.cjs isolation large
```

profile 的诊断用传输时间包含跨线程调度和消息复制，commit 为 SQLite COMMIT 耗时，不能直接用作物理设备刷盘时长。固定到达率以计划到达时刻计交互总时间，另测发起滞后。每项分位数分别计算。rates 串行，open 以 150 次/秒独立发起，到 256 在途则报错停止；ten 和 tenReverse 为十并发分项对照。syncSubmitMs 只计读写同步调用及其间的读结果断言，不含异步回调和反序列化，不能替代完整主线程开销。各臂统一静置 300 ms 后预读和检查点，不重建数据；记录初末库与 WAL 大小。completed 截至前台结束，afterDrain 包含之后完成的任务，不参与重叠判定。

sources 用独立正容量缓冲核验写请求数增量、主动采样的 WAL 和主库文件长度（字节）、最老排队等待（ms）、单库重开成功增量。默认容量为零；每缓冲只允许一个破坏性 pull 消费方。上述样本不带库标识，未收到不能推断为零。
