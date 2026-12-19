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
- [d1B](step2-d1b.md) 过滤后，普通重试先复制完整 stop，首次查目录前通过 `RuntimeRegistry.peekLocal` 只读已有句柄。已有句柄时固定本机实例、绑定对象、完整账号、cwd 和 lastTurn。查询后、目录缺失写 gave_up 前、账号校验后挂接观察者前、写 retrying 前都要核验。删除后即使复用 id、createdAt、账号和排期也会失效。换走再换回、已开完新一轮同样失效。
- 若尚无句柄，只取本机 chat 库行快照并临时监听同机同 id 的删除事件。查询中出现其他调用创建的句柄、库行变化或删除重建，本轮退出，下一轮从实际状态重新检查。轮询在 finally 解除监听，包含取消、缺目录、账号查验抛错和成功路径。未到期不登记监听。没有按历史 id 累积的代次表。
- 冷会话用 `MainSessions.resumeCold` 先查账号。确认目录、绑定、暂停和完整排期仍有效后才同步获取 `localSession`，立即改用该实例复核并挂接观察者。与普通 `resume` 共用 `checkResumeAccount`，同时匹配 machine、type、accountId。普通 configure 保持原策略。stop.account 是触发限流时的账号，换号期间失效的本轮不得误投，后续轮询重新按实际绑定完整核验。直接经 session.configure 换号时，同步冷观察者的绑定后再广播回滚。status 和 suggest 沿用原规则。
- 手动和自动发送共用 `isSessionIdleForRetry`。快照、卡片、未开轮的在途消息、宿主忙碌源共同决定能否重试。保留 resetting 和 retryId 防重入。MainSession 写一次 retrying 并计数，写失败不发送，保留原排期和镜像。监听本次写入直至投递结束，后续同内容写入也算新记录。仍是原实例、只有本次写入且数据库完整内容相符，才允许失效时恢复原 waiting 或在实际拒收时写 stopped。拒收保留原 attempts、retryAt 和 at，取消、改期、同 id 新记录均不覆盖。
- 本机 chat 通过 `MainRuntime` 注入 `retryDelivery`。手动 `main.retry()` 同步固定点击时的绑定，仍可立即重试已取消或尚未到期的请求。轮询沿用首次查询前的绑定。两者共用发送检查，写前发现绑定失效时返回 false，不写 retrying、不退回普通发送。未装配该宿主的通用消费者维持原发送路径。
- 两种重试都调用本机 `Session.send`。仅本机重载接收检查函数，不改变共享契约、bridge 或 Link。进入串行命令后和异步启动后复核绑定、代次、完整停止记录、暂停与忙态。用已启动驱动直接调用 `prompt`，复用续接的空批次，收到匹配开轮回执才登记系统消息，不插入普通队列。**取消只保证在实际调用驱动 prompt 前阻止此次投递。** 调用后无法撤回，迟到拒绝仍须保护后来的新记录。

### iCold 本机冷队列接点

- iCold 在本机完成准入检查后调用 `await session.resumeQueue(allowed)`。方法签名为 `Session.resumeQueue(allowed: () => boolean): Promise<void>`。调用方同步判断订阅、停机和宿主业务条件，过期返回 false。此包只提供本机方法，不接订阅入口，不经过 Link。
- 只取调用时的队首。串行入口和启动完成后检查调用方、当前句柄、完整绑定、目录、驱动、上一回合、队首、在途、待答、后台和压缩。空队列不启动，校验失败不投递，拒收不提前出队。有效时沿用原排队消息及 later 标记，匹配 turn.start 才确认交付。
- 驱动启动时可能先自主开完一轮。此时自动 pump 也需等待，防止在订阅过期后补发。未交付的原队列可在下一次有效订阅继续，显式 warm 和普通新消息仍能按序推进。确认出队后后续排队按原逻辑处理。

## 与旧管理器的差异及后续

| 旧实现（位置相对 server/src） | 新层 |
|---|---|
| `claude/manager.ts:6332–6390` 从 Runner 和状态点判空，登记 claude.retryPoll | engine.retryPoll 沿用 [d1B](step2-d1b.md) 的整轮互斥和过滤规则，补查引擎快照、待答和在途。仅 rate_limit 的特殊动作交给 d2 |
| `manager.ts:6426–6481` 查目录后比较 state，普通重试先发送再写状态 | 比较完整内容和会话绑定，先落盘再发送。目录与绑定不符时保留排期，不改绑。缺少引擎或账号、绑定账号不可用导致恢复失败时交给 onError，保留排期。旧 `manager.ts:5998–6007` 对未知引擎写 interrupted 并标未读 |
| `manager.ts:3888–3894,4299–4321` 进程退出通知，`accounts/index.ts:821` 再核对数量 | 注册中心按账号闸门最后一个会话释放通知，计数口径为持有会话的生命周期，包括启动中占用，不统计独立探测和操作系统子进程 |
| `manager.ts:1054–1067,6498–6529` 统一恢复和关闭 | d2 仍需接 idleCompact、借号压缩恢复、held、retry.compact 和到点动作的失败落盘与回滚。切换包接迁移、配置、调度、目录、忙碌源、账号服务及真实投递入口。bridge 补帧、配置持久化、待答和计划续接分别留给 e1、e2、e3 |

## 本轮并行复验

### 自动重试和冷队列初验

以 `0c1cb116` 的 d1A 为基线。独立 `host/mainRuntime.retryRace.test.ts` 先在未修复实现上运行，17 项中 11 项按业务断言失败。冷、热换号和查目录期间换号都实际调用了 b 的 prompt，同 id 重建误投新句柄，目录缺失误写 gave_up，驱动启动期间取消仍调用 prompt。修复后该文件扩到 42 项，`runtime/session.resumeQueue.test.ts` 另有 24 项。均使用文件 SQLite 和假驱动。

撤掉内存变异后，单 worker、禁用缓存，独立临时 HOME、COSYEE_HOME、COSYEE_PORT=0。运行 `npm --prefix F:/Cosyee-engine/server test -- --config <隔离配置> --no-cache --maxWorkers=1 --minWorkers=1 <定向测试文件>`，17 个文件共 379 项通过。覆盖两个独立文件、mainRuntime 及发送拒绝、消费者 main / core / delegate / automation-oneshot / idle / recovery / retryPoller / stops、运行时 session / store / gate / remote 和 Claude driver。未跑本轮 engine 全量、server tsc、生产入口、真实 CLI 或模型，iCold 订阅侧待接入。

### 独立变异

每项启动独立 Vitest，在 Vite 前置 load 中只对一个目标模块的唯一匹配位置替换一次。用 `-t` 选中对应业务断言。84 项均按预期失败，未计入语法异常、环境异常或超时。下面给出分组及一项代表性变异的 SHA256 前 12 位。

| 组 | 项数 | 覆盖的独立判断 | 代表性失败 |
|---|---:|---|---|
| 宿主与实例 | 16 | 句柄、绑定对象、目录、账号、上一轮、在途、恢复前后核验、暂停、镜像及释放 | 忽略实例身份使同 id 新记录被改成 gave_up，`11760f10c286` |
| 轮询与账号 | 7 | 捕获时点、深拷贝、查目录后的绑定与 stop、账号三个字段 | 延迟捕获误发 b，`c2ccea2ede14` |
| 主会话 | 17 | 写前取消、归属、解绑、暂停和忙态、回滚、失败落盘、计数及重入 | 忽略同内容重写后错误启动，`b21f1604e4b2` |
| 串行发送 | 7 | 普通发送旁路、进入及启动后复核、驱动代次、未确认交付、最后异步边界 | 回到普通发送误投 b，`3a209a6d757b` |
| 冷队列 | 24 | 调用方、绑定、驱动、队首、待答、忙态、撤回、拒收、自动及显式推进 | 过期订阅被自动 pump 补发，`a97436da132f` |
| 旧保护 | 13 | d1A 待答与续接、d1B 轮询、d1C 归零、回收、停机及宿主开关 | 未等匹配开轮就清待答，`62b15b920b02` |

内存反向恢复、磁盘变异前后及正常复跑后 SHA256 均一致。以下为追加手动重试前的初验值，路径相对 `server/src/engine/`。

```text
host/mainRuntime.ts        fec64e848f23edb83ae13586bd1db20addf88742848dd25301f22859e86bfb0f
runtime/index.ts           6ff27459c1e0213a72efa57819da87f33eb1f481b5c0abbf4b45e4451fc86b76
consumers/retryPoller.ts   8ca22a7509c3b52ffa91641309f1dcf187c11f43434a596ea42858d602cf3541
consumers/session.ts       90ee32d9314437b21f13b3097f0ef647fa483301e0435280ffb208d1b762e031
consumers/main.ts          9c0731e70fc924ef271285207ccb754ad66c08eebd35b0714cf463cdf4d3b3d4
runtime/session.ts         fd4c35551620f57944acce8fe5326e20de0bb8a3982bd7a2ed0707ef1eb1cae2
```

### 同机轻量实测

目标是万条未到期记录一轮只查 stops 一次，不创建句柄、不查账号，恢复和释放不增加 SQL。共享 Windows 机器，Node 24.22.3、npm 11.19.1、Vitest 2.1.9。用上面的单 worker 命令和临时用例 `-t "d1c targeted timings"`，每次独立临时目录、文件 SQLite 和脚本驱动。以 `Store.sql` 调用数计 SQL，不计 `db.exec` 事务控制。

先正常重试一次预热。计时同一会话 100 次 `MainSessions.resume/release`，重新挂接后计时 100 次写入到期 waiting 至轮询成功发送。最后在事务中预置 10000 条未到期记录，仅计一轮扫描。首次改前和改后分批各 5 轮，三项中位数依次为 15.24 → 11.13、204.69 → 156.57、64.26 → 42.27 ms。为减小分批时段差异，另将经 Git 对象校验的 `0c1cb116` 六文件通过内存加载作为 A，当前实现作为 B，按 ABBA 交替 3 组。下表各 6 轮，耗时为中位数及范围。

| 负载 | 改前 ms | 改后 ms | SQL 改前 → 改后 |
|---|---:|---:|---:|
| 100 次恢复释放 | 13.320（8.84–15.00） | 11.555（8.69–14.27） | 100 → 100 |
| 100 次成功自动重试 | 174.110（140.08–212.52） | 155.490（132.95–170.77） | 2800 → 2900 |
| 万条未到期一轮 | 51.175（33.03–59.92） | 44.065（36.39–86.74） | 1 → 1 |

三项计时期间新增句柄均为 0。未到期只执行一次 `SELECT session_id,data FROM stops`，无账号查询。成功自动重试每次净增 1 条 SQL。各项耗时范围均重叠，共享负载有波动，不能据此判定提速。独占重载和真实 CLI 性能未测。

### 手动重试补验

初验后用同一套文件 SQLite 和假驱动运行 `-t 手动重试`。最初 6 项有 5 项业务失败。两种 configure 先排队时都误投 b，旧 send 拒绝覆盖后来取消或改期，异步启动中取消仍投给 a。无并发的拒收对照通过。修复后新增用例共 11 项，另覆盖写前绑定、同 id 外来句柄、自动投递继续使用原快照、首次判忙与暂停时无短暂写入。

沿用上面的 npm 命令，撤掉变异后只复跑本次受影响的 `host/mainRuntime.retryRace`、`host/mainRuntime`、`host/mainRuntime.retrySendFailure`、`consumers/main`，分别 53、38、2、17 项，共 110 项通过。与初验 379 项有重叠，未做全量复验。

两个改动模块重验原有 37 项独立变异。首次判忙和暂停的旧断言被后续检查兜住，补查 `retryIdle().driver` 和停止广播，原变异分别暴露错误空闲和多余 retrying。另 47 项沿用未改源码的初验结果。新增 8 项独立变异均命中业务断言，合计 92 个不同变异。全部核对磁盘、内存恢复和正常复跑 SHA256。

| 删除或绕过的检查 | 失败表现 | 变异 SHA256 前 12 位 |
|---|---|---|
| 本机投递接线、禁止降级 | 误投 b、库中换号仍返回成功 | `749f1bd00117`、`158db0a8046e` |
| 写前绑定、当前实例 | 失效句柄仍调用 send | `d4bef8d36eba`、`b1173e71cf96` |
| 手动拒绝归属、启动后归属 | 覆盖取消、取消后仍调用 prompt | `485db6fc1ee4`、`43f997886f8a` |
| 手动回滚、传递首次查询快照 | 残留 retrying、误投 b | `75892c05a2b9`、`43302a395f0e` |

手动重试补验时替换初验表中两个源码哈希，其余四个未变。此处记录作为下方冷会话对照的改前版本。

```text
host/mainRuntime.ts        68796eb2e4fec82981d9b6b06508c1b90798a670c9fdf2de27a075c69b713fc4
consumers/main.ts          d50b2229098aef1d5dfd00569c9bd35e045d13f00fa5e5ae6663c86411e546ea
```

另用 `-t "d1c manual delivery cost"` 在同机相同条件下测手动重试。内存加载初验源码 A 和当前源码 B，按上述哈希核验，ABBA 一组。每轮预热一次，再测同一会话 100 次设置 waiting、手动重试到观察者处理完毕。每次仅向 a 调用一次 prompt，队列无残留。A 为 108.72、103.88 ms，B 为 112.67、99.58 ms。SQL 1900 → 2200，单次净增 3 条。样本少且共享机器有波动，不推断速度变化。

### 手动取消组合与冷句柄留存复验

`host/mainRuntime.retryRace.test.ts:591–699` 新增 13 项。公开 `session.configure` 首次查账号时挂起，同时对尚未到期且 onReset 为 switch 的记录调用 `main.retry(false)`，写 retrying 后执行 `cancelRetry()`。放行后换号自身按原策略启动 b，手动投递返回 false，prompt 为零，保留取消结果。再次主动点击才向 b 发送一次。去掉宿主注入后该组合错误返回成功。守卫覆盖 MainRuntime 创建的本机 chat，未注入的独立消费者及非本机保留原 send 路径，未验证生产 WS 接线。

此前首次查询时就产生 epoch，缺目录和途中取消仍长留句柄。仅延后至查目录完成也会在目录冲突、账号不可用、账号复核中取消或暂停时留下句柄。现有句柄走原恢复入口，无句柄时复用账号校验和挂接逻辑，先校验再创建。新增用例还覆盖查询时取出句柄、同 id 重建后再次释放、库行变化、其他机器或会话的删除及监听释放。

撤掉变异后按上面的 npm 命令复跑 host 的 mainRuntime、mainRuntime.retryRace、mainRuntime.retrySendFailure，consumers 的 main、retryPoller、recovery、core、delegate、automation-oneshot 及 runtime 的 session、session.resumeQueue、remote、gate。13 文件 342 项通过，其中并发文件 66 项。与前两次结果重叠。

补记（13 文件计数）。上面的 342 项保留为当时的开发测试记录。对干净提交 `5a9f01f3` 的两份独立验收 JSON 均为 **338/338**。其中 consumers 的 automation-oneshot、core、delegate、main、recovery、retryPoller 依次为 17、13、21、17、28、33，host 的 mainRuntime.retryRace、mainRuntime.retrySendFailure、mainRuntime 为 66、2、38，runtime 的 gate、remote、session.resumeQueue、session 为 8、42、24、29，合计 129 + 106 + 103。342 无法归入这份干净提交，是否叠加了共享树改动尚未核实。后续 RI5 增加 4 项不能证明这次差额的来源。

5 个有改动的模块重验原有 56 项变异，新增 12 项。沿用 runtime/session.ts 未变的 36 项，合计 104 项不同的内存变异，均核对预期业务失败、反向恢复及复跑后磁盘 SHA256。新增覆盖提前创建、同 id 删除失效、句柄与库行变化、机器和会话匹配、监听释放、账号复核与回到实例检查、目录冲突、已有实例复用。代表性变异为提前创建 `596a6a977202`、忽略删除 `4c1e80b14da0`、漏释放监听 `a88e182636b1` 和取消后仍取得句柄 `a711a8b06000`。

本轮复跑后源码 SHA256 如下。

```text
host/mainRuntime.ts        d2b2c7dc37a92122c0611c9513476e2cc211872b99fb45467d972e07cc8e4b22
runtime/index.ts           6682d7fc962ead64f90360e63341587c240c9bae780160a2e2b8eca2dba0174a
consumers/retryPoller.ts   cc7d737e08d5c02be283e45734708ec6e40032ff043c26425bc1a1daffbd2824
consumers/session.ts       920d26744317abb3333850e9f8f734ccc8f7d8f8378606f8fd04383740cc997d
consumers/main.ts          92fea5d4ab5a85c5a5f0af8276a502d908792096b05785413a18c0a32b8d0639
runtime/session.ts         fd4c35551620f57944acce8fe5326e20de0bb8a3982bd7a2ed0707ef1eb1cae2
```

同机、单 worker、独立文件 SQLite，临时用例 `-t "d1c cold handle cost"`。A 为上节补验后的代码，B 为本轮实现。五个差异模块经哈希校验，在内存中按 ABBA 各两轮。每组事务预置独立冷记录，计时一次真实调度轮询，统计结束时注册中心句柄数相对预置前的增量。目标是无效请求不创建常驻句柄，不保留临时监听。

| 条件 | A 两次 ms | B 两次 ms | SQL A → B | 新增句柄 A → B |
|---|---|---|---:|---:|
| 500 条目录缺失 | 108.51、140.00 | 102.75、108.56 | 6001 → 5501 | 500 → 0 |
| 500 条查目录期间取消 | 103.32、133.25 | 91.81、93.62 | 6001 → 5001 | 500 → 0 |
| 500 条账号复核期间取消 | 143.67、166.03 | 124.38、130.92 | 6501 → 7001 | 500 → 0 |
| 100 条成功冷重试 | 144.95、178.43 | 160.39、168.35 | 3501 → 3901 | 100 → 100 |
| 10000 条未到期 | 33.13、43.29 | 29.96、42.53 | 1 → 1 | 0 → 0 |

三类未投递场景的查询回调中，新增句柄峰值也由 500 降至 0。所有组注册中心监听器净增为 0。只有成功组新增 100 个活跃观察者，均向 a 投递一次。账号复核期间取消每条净增 1 次 SQL，成功冷重试每条净增 4 次 SQL。未到期没有账号查询。样本少且机器共享，不推断提速，未测进程常驻内存、独占重载及真实 CLI。

## 原提交验证记录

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
