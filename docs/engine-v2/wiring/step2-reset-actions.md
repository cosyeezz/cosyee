# 第 2 步 d2 到点动作

本包只新增 `server/src/engine/consumers/resetActions.ts` 和两份定向测试。生产入口、旧 Manager、d1、共享类型均未接线。下面的入口由后续切换包组装。路径以仓库根为准，行号为并行开发时的定位。

## 接入顺序

1. 每个本机库只用现有的一个 `StopStore` 和一个 `ResetActions`。复用宿主时钟，`binding(id)` 同步投影本机记录、会话代际、末轮、目录、当前模型和账号，不为判定状态唤醒驱动。删建、外部改绑（含换走又换回）要换代际标识。绑定未就绪时跳过本轮，不能由适配器不可用推断引擎未注册。
2. 在 `server/src/engine/host/mainRuntime.ts:32–34` 使用延迟取实例的回调。用 runtime.stops 构造两个消费者，在 `recoverQuotaCompacts` 等待压缩恢复，再开放轮询。将 `onReset` 的三个键分别转给 `actions.onReset`。继续用 `consumers/retryPoller.ts:34–38,77–131` 做扫描、跨轮占用和异常上报。压缩单独在途，其他分支逐个等待。此包不注册调度、不设定时器。
3. `consumers/main.ts:56–72` 的建议回调可传 `actions.suggestAccount`。按 `server/src/server.ts:1248–1260,2431–2455` 从已有目录和额度缓存投影。停用、未登录或不可验证的账号不能给 ready，合并全部 API 来源。只选同机同引擎、额度归属一致、非本人、可用且窗口完整的候选。按最紧窗口的剩余百分比四舍五入，限制到 0–100，只取正值，同分取首个。新接口的空值、非有限窗口保守排除。没有实时探测，也不另按重置时间淘汰缓存。建议查询异常不妨碍限额落库。
4. `server/src/http.ts:3687–3701` 保留 id、动作和目标的请求校验，等待 `actions.setStopOnReset(id, action, compact)`，失败按 code 400 回原文。把账号、登录、配置和模型表校验注入 `validateCompact`，仅已完成账号模型映射校验的路径可返回 `models: 'mapped'`。`consumers/bridge.ts:718–726` 保留手动 retry.now，后续将 retry.cancel、retry.compact 接到 `retryCancel`、`await retryCompact`，压缩失败回传 error。
5. 关停先阻止新投递并 `actions.dispose()` 使守卫失效、退订，等待宿主在途任务及压缩方的 `close()` 后再关库。dispose 不等待外部回调。

## 宿主约定与旧行为

`resetActions.ts:51–95,139–218` 定义宿主接口和占用。paused 覆盖关闭、排空和暂缓，idle 要覆盖驱动、待答、委派、队列、后台工作、改绑等，排除本次操作自身。异步准备前按会话占用，复核完整 stop、实例、末轮、目录、机器、引擎、账号和忙态。写入须走同一 StopStore，以便识别同值重写。取消先撤销旧占用，再通知监听者，不撤销通知中新开的校验。

切换和交接回调须覆盖整个操作，在实际改绑、发送前同步检查 `guard.current()`。只有本次操作同步改到了指定账号才可用 `guard.rebound()` 确认，保留本次代际标识，后续仍需复核。外部换号、改期、取消、删建或关闭均不得继续发送。宿主自行处理已经提交的改绑及失败回滚，守卫无法撤销已发出的副作用。

| 分支 | 新模块行 | 旧 server/src/claude/manager.ts 行 | 结果 |
| --- | --- | --- | --- |
| 设置 | 220–255 | 6990–7010 | 仅 rate_limit、waiting、非活动压缩。清旧错误与目标，retry 去掉动作，handoff/switch 保留动作，compact 保存通过校验的异账号和模型副本。不补 retryAt。 |
| 取消 | 115–123、257–265 | 6407–6424 | 无记录、已停止且无排期、活动压缩均不写。保留 kind、reason、cwd、account、suggest、resetsAt、attempts、at，改 stopped，清排期、动作、目标、错误。 |
| 到点 | 110–113、274–321 | 5998–6007、6363–6389 | 到时且未在到点后失败才分派。先压缩，再查权威注册目录。只有 unknown 写 interrupted、stopped、attempts 0 和“会话引擎不可用：引擎名”，复核后标未读。registered 支持任意注册 id。unavailable 或查询抛错保留原排期。 |
| 压缩 | 267–272、323–340 | 6796–6840 | 到点缺目标写“缺少压缩账号或模型”。首次落盘前失败保留 waiting、动作和排期，写 error 和当前 at。忙态及停止记录变更不写错误。提前失败不吞未来排期，到点失败等用户重选。压缩方已写入的状态不覆盖。 |
| 交接 | 342–400 | 6649–6752 | 按来源取记忆。整理限原引擎，目标可跨引擎，失效组分别退回原账号当前配置和默认配置。缺当前配置兜底 sonnet、medium。取目录并复核两组，先撤排期，再以 record=false 交接。成功清原记录，失败写“交接失败：原因”。 |
| 换号 | 402–430 | 6754–6794 | 重新取候选，忽略旧建议。目录为 null 暂缓，确认无候选写“切换账号失败：没有其它可用账号”。用所选账号默认模型与力度、run=true。成功由发送方推进，原 waiting 未动则写“切换账号失败：会话当前无法立即执行”。 |

交接和换号的确定失败仅保留 kind、cwd、account、resetsAt、attempts，另写 stopped、带前缀的 reason 和当前 at。临时不可用由宿主返回注册状态 unavailable 或抛出 `ENGINE_UNAVAILABLE`、`AUTH_REQUIRED`、`ACCOUNT_UNAVAILABLE` 的 EngineFault，不能转成普通业务拒绝。交接已预撤排期时只在仍归本操作所有的情况下恢复原记录。

## 与并行包的边界

`consumers/quotaCompact.ts:67–77,138–155,165–205` 的请求与回调结构兼容，无需消费者互相导入。宿主可按下列方式组装（省略其他注入项）。

```ts
const actions = new ResetActions({
  ...host,
  stops,
  isQuotaCompactActive: id => quota.isActive(id),
  compact: (id, request, current) => current()
    ? quota.execute(id, request)
    : { ok: false, error: '停止记录已变更' },
})
```

只在调用 execute 前检查 current。进入活动压缩后由压缩方持有会话并执行自己的复核、迁移、切回、错误落盘和原账号受保护续跑。到点传 `{ due }`，立即传 `{ target }`，都必须等待完整结果。不能再调用一次普通重试。活动压缩忽略 retry.cancel，停止压缩走压缩方的 interrupt。

### 普通到期重试与 d1C 的交接

- `resetActions.ts:92–94,155–157,177–192,288–314` 只为普通到期重试提供可选的包裹入口。保留 d1C 的 `capturePoll` 和原始发送函数，不在消费者引用并行宿主实现。记录里的 account 表示限流时的始发账号。普通重试按本轮捕获的绑定重新核验，既不改写旧 account，也不要求其永远等于当前账号。手动借号和 compact、handoff、switch 保留原账号检查。手动 retry.now 仍走原路径。
- 轮询查目录前取得 `initial`，经 `actions.executeRetry(id, expected, cwd, initial)` 原样传递。入口先对照完整 stop 和 initial，后续复核同时检查该捕获、实例、末轮、绑定、忙态及 stop。登录或探测暂时不可用时保留排期。权威 unknown 在写中断前和标未读前均须复核。
- `retryOriginal` 第四参 beforeRetrying 只保护 waiting 阶段，第五参 initial 是原始绑定检查。前者在写入 retrying 后必然失效，不能把它当成 d1C 的 bound。宿主须在交给原有重试函数前调用 beforeRetrying，若宿主另有异步准备则在准备后再核验。d1C 生产适配必须传入 initial，独立测试允许不提供。示意中的 runExistingRetry 保留宿主接收者和原绑定校验。

```ts
const retryOriginal: ResetActionsOptions['retryOriginal'] = async (id, expected, cwd, beforeRetrying, initial) => {
  if (!initial || !beforeRetrying()) return
  return runExistingRetry(id, expected, cwd, initial)
}
```

- `host/mainRuntime.ts:128–204,236–240` 由 d1C 保存查目录前的捕获，复核账号后更新冷会话句柄的绑定，调用 `main.retry(true, bound)`。写入 retrying 后由 `consumers/main.ts:284–304` 和宿主串行发送处的 bound、ready 决定投递与回滚。本包只等待委托结束，不推断发送成功，不再次发送。普通拒绝仍沿用 d1B 的 stopped。普通重试没有目录时现有轮询先写 gave_up，早于本包的未知引擎检查，旧 Manager 则先检查未知引擎。
- 不把上述到点回调另接到 `consumers/main.ts:245–273` 的 retry(true) 特殊分支，该分支会清除未变化的 stop，可能误删暂缓的排期。现有 cancelRetry（229–233）仍保留动作和错误，未切换前行为不变。
- `runtime/index.ts:155–157,229–249` 的运行时可用性不能替代注册目录。宿主须区分未知 id 与登录、探测故障。账号投影、HTTP/WS、委派额度记账（旧 Manager 6313–6329）、生产发送和恢复启动顺序均未在本包改动。

## d1C 普通重试补验

按阶段一相同 npm 离线入口隔离运行。只选 `resetActions.test.ts` 新增 954–1109 行的 7 项和受影响的 28 项，合计 35 项通过。未重跑无关变异或性能数据。阶段一表中的源码行号对应当时哈希。当前版本中，普通重试入口、等待期守卫和分派分别在第 155–157、177–192、274–321 行。

- 修改前先运行最初 6 项回归测试，4 项按预期业务原因失败。旧账号永久阻止下一轮、目录查询前捕获丢失、异步账号校验时捕获失效仍发送、换号后未进入引擎注册判断。其余两项确认完整 stop 和特殊动作仍受保护。随后补了注册查询中失效、空目录和标未读前失效的断言。
- 另用内存加载的测试模块对照真实 MainRuntime、RetryPoller、文件 SQLite、模拟驱动和公开 session.configure。只在测试实例上包装已有普通重试回调，保留原发送方法及接收者。消费者和常驻测试均不依赖并行 d1C 的宿主实现。修正前为单独观察始发账号阻挡，用外层捕获补回丢失的 initial，修正后只用本包透传值，并断言与原捕获函数同一引用。
- 限额 waiting 的 account=a。账号校验中切 b 时，原 d1C 三轮累计发送为 0、1、1，第一阶段接入后为 0、0、0 且仍 waiting。修正后在查目录中、账号校验中、写 retrying 的同步通知中切 b，直连和接入两路每种均为 0、1、1。首次不改动原 stop，第二轮以 b 发送，attempts 从 2 到 3。另测冷记录已绑定 b，接管实际句柄后旧冷记录检查失效，两路均只发一次。共 8 项通过，未启动真实模型或生产服务。
- 下表对应新增与受影响的 25 项独立内存变异，均命中业务断言，逐项还原、无插件复跑 25 次全部通过。方法和列说明同阶段一，三文件变异前后 SHA256 一致。

```text
3821bfbcb822244d778c9ae10aac338d99b799d9b2a8d1a3ebb3d6370b454907  resetActions.ts
b2363df6e51050a9202e359800274eb1873350990fac28c6c2a518e642781b0f  resetActions.test.ts
6f1b00c4d6778fa997d7bd96aa80943b5419447fca409806159b6c69fe36e19f  resetActions.performance.test.ts
```

<details>
<summary>普通重试补验的逐项替换与失败位置</summary>

```text
I1 157 998 1 cb860923a7e4 "{ cwd, initial }" → "{ cwd }"
I2 186 1037 1 2e046238f27d "bound?.() === false" → "false"
I3 190 977 1 b7266b619d0c "live.account.accountId === accountId" → "true"
I4 190 1037 1 d9a455e156be "isDeepStrictEqual(o.stops.get(id), expected)" → "true"
I5 277 1083 1 f3fba640b3b6 "planned !== action" → "false"
I6 289 1050 1 0a7cc881db48 "!isDeepStrictEqual(info, expected)" → "false"
I7 290 998 1 95c68e711d5f "retry?.initial?.() === false" → "false"
I8 294 981 1 258b149bf4d6 "action !== 'retry' && " → ""
I9 294 1087 1 f544fa2414ca "action !== 'retry'" → "action !== 'retry' && !(action === 'compact' && !manual)"
I10 294 1079 1 09b3d4cbadc3 "action !== 'retry'" → "action !== 'retry' && action !== 'handoff'"
I11 294 1079 1 062442ce248a "action !== 'retry'" → "action !== 'retry' && action !== 'switch'"
I12 294 1081 1 8087419e9511 "action !== 'retry'" → "action !== 'retry' && !manual"
I13 295 1037 1 ad0267f38abb "retry?.initial" → "undefined"
I14 301 1062 1 a7c3f76e32ef "status === 'unknown'" → "false"
I15 303 1057 1 922cf62fe727 "watch.current()" → "true"
I16 305 1108 1 ca6df5d99b81 "watch.current()" → "true"
I17 309 1066 1 0af3d7c9a012 "status !== 'registered'" → "false"
I18 311 1102 1 5ae65e1cfbf7 "!retry?.cwd" → "false"
I19 311 327 1 73c04568a51c "(binding.cwd && retry.cwd !== binding.cwd)" → "false"
I20 311 1098 1 f4bcdad3a0aa "!watch.current()" → "false"
I21 312 756 1 31c73aef450e "structuredClone(info)" → "info"
I22 312 1013 1 396be6f37613 "watch.current" → "() => true"
I23 312 1012 1 54102618162d "retry.initial" → "undefined"
I24 312 1012 1 f164a9b993f1 "retry.initial" → "watch.current"
I25 312 981 1 38cc84bc1d81 "await o.retryOriginal" → "void o.retryOriginal"
```

</details>

## 阶段一定向验证

在 `F:/Cosyee-engine` 用 `npm --prefix F:/Cosyee-engine --offline exec --call "node --input-type=module -"` 输入 Vitest Node API 脚本。单独的 cosyee- 临时根隔离 HOME、USERPROFILE、APPDATA、LOCALAPPDATA、TEMP、TMP、TMPDIR、COSYEE_HOME 和 npm/Vite 缓存，COSYEE_PORT=0。禁用上游与定价抓取。正常复跑只加载下面两份文件，跳过项目 setup，不监听、不写项目缓存。测试结束关闭 Vitest 上下文和数据库。

```js
import { startVitest } from 'vitest/node'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = 'F:/Cosyee-engine/server'
const base = root + '/src/engine/consumers/resetActions'
const ctx = await startVitest('test', [base + '.test.ts', base + '.performance.test.ts'], {
  root, config: false, watch: false, run: true, cache: false, maxWorkers: 1, minWorkers: 1,
  testTimeout: 20000, hookTimeout: 30000, passWithNoTests: false,
}, { cacheDir: join(tmpdir(), 'cosyee-vite'), configFile: false, envFile: false, server: { watch: null } })
try {
  if (ctx.state.getFiles().length !== 2 || ctx.state.getUnhandledErrors().length) throw Error('检查测试收集与未捕获异常')
} finally {
  await ctx.close()
}
```

- `resetActions.test.ts:46–84,205–261` 用真实 StopStore、文件 SQLite 和 RetryPoller 分派四条路线，并从第二连接复读。86–204、263–527 验证设置、取消、缓存筛选、未知引擎、文案、拒绝和失败。528–952 验证异步占用、并发、重入、误写、关闭与释放。63 项通过。
- 额外用 Vite 内存加载测试接入并行 QuotaCompact 类，使用会话替身。同账号立即压缩被拒，活动期间取消无效，提前失败仍保留未来排期，到点再失败只落一次错误，下一轮不重发。该项单独通过，未给持久测试引入跨包依赖。
- `resetActions.performance.test.ts:10–62,64–145` 两项通过。Windows x64、Ryzen 7 5800X、Node 24.22.3、Vitest 2.1.9、单 worker。每组同机同数据，预热 3 轮，交替先后采样各 15 轮，按升序第 8、14 个值报告 p50、p90。计时不设硬阈值。

| 负载与目标 | 基线 p50 / p90（毫秒） | 新实现 p50 / p90（毫秒） |
| --- | --- | --- |
| 256 账号 × 4 窗口 × 500 次，选取结果一致且不分配每账号的窗口数组 | 4.546 / 5.234 | 2.049 / 3.257 |
| 文件 SQLite（WAL、NORMAL）1024 个等待、128 个到期，一次真实 tick，无额外写入 | 9.406 / 11.656 | 13.419 / 23.208 |

第一行基线复现旧 max + map，双方使用同一组有效缓存窗口。第二行基线是同一 RetryPoller、旧选取算法和同一发送替身，双方都写入 retrying，替身写入后仍报告空闲。计时含列举等待记录，排除装填。双方均写入 128 次，readStop 点读从 128 增至 640（不含列举）。多出的 4 次对应入口快照、调用切换、真正发送和回调返回后的复核。轮询有额外开销，不能从缓存选取的改进推断端到端提速。未测真实模型、真实账号、迁移、生产链路及持续并发。并行阶段未跑 engine 全量和 server tsc。

## 独占窗口复核

2026-12-18 在 engine-v2 的独立物理副本复核。先逐文件比对 d1C 换号修复 `5a9f01f3`，依次补入 `53792076`、RI5 `8fd75e48`、闲置看门狗整改 `3b4af180`，核清 3,046 个提交文件后精确叠加本包四文件。使用副本内 Node 24.22.3、Vitest 2.1.9、物理依赖和独立 HOME，COSYEE_PORT=0。没有使用共享树在制源码。阶段一 173 项和换号修正版本 25 项变异证据分别保留，二者对应不同版本。

| 检查 | PID | UTC 开始 | UTC 结束 | 结果 |
| --- | ---: | --- | --- | --- |
| engine 全量，禁用缓存，1–4 workers | 85636 | 19:06:35.015 | 19:07:51.915 | 87 文件，1,873 过，既有 7 跳，0 失败。本包业务 70 过、性能 2 过 |
| server tsc，--pretty false | 78864 | 19:07:52.604 | 19:08:29.294 | 退出码 0，无诊断 |

同机单 worker 串行复测沿用上节负载。仅在内存调整性能测试的采样轮数和分位数，3 轮预热后交替各 45 轮，按升序第 23、43 个值取 p50、p95。测量脚本 PID 84968，UTC 19:08:38.562 至 19:08:42.483。两项通过，磁盘测试文件哈希不变。

| 负载 | 基线 p50 / p95（毫秒） | 当前 p50 / p95（毫秒） |
| --- | --- | --- |
| 256 账号 × 4 窗口 × 500 次 | 4.071 / 6.657 | 2.245 / 3.380 |
| 文件 SQLite 1024 等待、128 到期换号 | 15.150 / 23.874 | 20.820 / 31.444 |

仍为 128 → 640 次点读、两边均 128 次写入。阶段一同一负载 p50 为 9.406 → 13.419 ms。两次测量各自对照，绝对耗时受当时机器负载影响。没有把不同时间的差值归因于换号修复。

本次保留五次复核。轮询读取后，进入动作会查询时钟、暂停和闲忙状态。入口读取后，注册目录、候选和配置回调可能改期。调用切换前和实际发送前之间，宿主可同步改写或异步等待。最后一次在 await 返回后，须区分已送出、新排期与原 waiting 未推进。仅凭同一同步调用栈无法跳读，监听也无法覆盖直接写库。同值重写、重入、换代和晚退保护见 `resetActions.test.ts:626–724,832–848,886–923,954–1109`。生产账号目录、真实迁移、真实模型、注册源及宿主接线仍待后包验证。

## 阶段一内存变异证据

同一 npm 离线入口，Vite 前置 load 插件只拦截 resetActions.ts 的绝对路径。每次从原文按行和唯一上下文替换一处，确认插件仅命中一次。每项单独新开 Vitest 上下文，按用例名筛选，仅把预期业务断言引起的 AssertionError 计为成功检出。收集错误、超时、未捕获异常和空运行均不计。反向恢复内存文本，关闭插件，用同一筛选在新上下文正常复跑。每个进程至多跑 4 项变异及对应复跑。所有变异前、还原后、正常复跑后的源码与测试文件 SHA256 一致。没有临时修改工作树源码。

| 组 | 关注点 | 独立变异 | 预期失败用例 | 还原后通过用例 |
| --- | --- | ---: | ---: | ---: |
| A | 缓存候选归属、可用性、窗口排序 | 16 | 16 | 16 |
| B | 改动作、模型表、取消保留字段与重入 | 34 | 36 | 42 |
| C | 到点门槛、分派、注册目录与重试 | 29 | 37 | 37 |
| D | 实例和绑定、全对象、占用与退订 | 21 | 21 | 21 |
| E | 压缩请求、错误、时间与防覆盖 | 18 | 18 | 18 |
| F | 交接取值、校验顺序、撤排期与恢复 | 27 | 27 | 27 |
| G | 换号选择、配置、发送与失败保护 | 12 | 12 | 12 |
| H | 写入前字段、缺失实例、重试守卫、未读和文案 | 16 | 24 | 24 |
| 合计 | 所有变异都触发预期断言 | 173 | 191 | 197 |

H2 初测只读落库结果时未能检出。存储层会过滤多余的 onResetCompact，补充直接检查交给 StopStore 的字段后，变异准确命中第 934 行。H7 单独检查入口找不到本机实例后不能重取并使用同名新实例。表内仅统计第一阶段的版本。

```text
0dff2b9b505304b2e9c09e298955bc4be389a550b54d8fbe197134bf12c7c0ae  resetActions.ts
06b3b341975ea8a25a4c709fd9354d189e675402e7e3dc90f982fca257465f02  resetActions.test.ts
6f1b00c4d6778fa997d7bd96aa80943b5419447fca409806159b6c69fe36e19f  resetActions.performance.test.ts
```

<details>
<summary>逐项替换与失败位置</summary>

每行依次为编号、源码行、resetActions.test.ts 业务断言行（参数化用例可重复）、还原后通过数、变异源码 SHA256 前 12 位、原片段和替换片段。行号按上方哈希版本。

```text
A1 31 192 1 5bdd6f80afbe "ref.machine !== from.machine" → "false"
A2 31 192 1 dcacb9471259 "ref.type !== from.type" → "false"
A3 31 192 1 cc4ae110ca9b "ref.accountId === from.accountId" → "false"
A4 32 192 1 3982cf21a5a9 "state !== 'ready'" → "false"
A5 32 192 1 1920722bf5a6 "missing" → "false"
A6 32 192 1 b8027c34359a "isApi" → "false"
A7 32 192 1 063ab18c33ad "!quota?.windows.length" → "!quota"
A8 34 192 1 8d858d011270 "owner.accountId !== ref.accountId" → "false"
A9 34 192 1 d86fd40815c6 "owner.type !== ref.type" → "false"
A10 34 192 1 74cabbe412ab "owner.machine !== ref.machine" → "false"
A11 38 192 1 ca434f21160d "window.usedPercent === null || !Number.isFinite(window.usedPercent)" → "false"
A12 45 192 1 8ddc60cf9760 "remainPct > 0" → "remainPct >= 0"
A13 42 198 1 d0880ac82f74 "Math.max(maxUsed, window.usedPercent)" → "window.usedPercent"
A14 44 198 1 5fa9007868fd "Math.round" → "Math.floor"
A15 44 199 1 f3a981e607f3 "Math.min(100," → "Math.min(200,"
A16 45 198 1 03d1c72acac9 "remainPct > best.remainPct" → "remainPct >= best.remainPct"
B1 221 93 1 7b28c42391fa "info?.kind !== 'rate_limit'" → "!info"
B2 221 93 1 6e829cb878b6 "info.state !== 'waiting'" → "false"
B3 221 100 1 6ad545aa5f78 "o.isQuotaCompactActive(id)" → "false"
B4 250 101 1 945c46fa31e2 "return rejected('action 不合法')" → "return { ok: true }"
B5 222 110 3 ac8fbd514b99 "onReset: _old, " → ""
B6 222 110,110,110 3 cf1c05585b7d "error: _error, " → ""
B7 249 110 3 972556968b0d "action === 'retry'" → "false"
B8 249 110 3 b44508a137b3 "onReset: action" → "onReset: 'handoff'"
B9 224 120 1 27c8911e98cb "!isCompactTarget(compact)" → "!compact"
B10 226 120 1 a538d9852a27 "'原账号不可用'" → "'账号不存在'"
B11 227 521 1 1dbcf50d1d61 "info.account && info.account !== binding.account.accountId" → "false"
B12 228 120 1 0086b2b65bbe "binding.account.accountId === compact.account" → "false"
B13 235 120 1 9f7c0010c797 "if (!check.ok)" → "if (false)"
B14 236 151 1 0f5ce6a32f7b "if (check.models !== 'mapped')" → "if (check.models === 'mapped') return rejected('压缩账号模型列表不可用'); if (check.models !== 'mapped')"
B15 237 120 1 e66270df9edd "!check.models?.length" → "!check.models"
B16 238 120 1 3bc048c8714f "!check.models.some(model => model.id === target.model)" → "false"
B17 242 120 1 1f2f296dd962 "rejected(failure(error).error)" → "rejected('校验失败')"
B18 229 147 1 2a23c6c680a4 "{ account: compact.account, model: compact.model }" → "compact"
B19 246 149 1 2430f5895128 "onResetCompact: target" → "onResetCompact: undefined"
B20 240 560 1 322b378ca465 "!watch.current()" → "false"
B21 256 165 1 b389bbbbf52e "o.isQuotaCompactActive(id)" → "false"
B22 261 168 1 b89ba62af1b0 "info.state !== 'stopped' || info.retryAt !== undefined" → "true"
B23 261 172 1 9102ffbcdc71 "info.state !== 'stopped' || info.retryAt !== undefined" → "info.state !== 'stopped'"
B24 120 169 1 93a335767f73 "...(info.suggest && { suggest: info.suggest })" → "...{}"
B25 120 169 1 07039b8b4c36 "...stopped(info, info.reason, info.at)" → "...stopped(info, info.reason, 0)"
B26 261 168 1 3fe99d5d22b7 "cancelled(info)" → "{ ...cancelled(info), retryAt: info.retryAt }"
B27 259 604 1 bb891e89e8dc "this.running.get(id)?.release();" → "void id;"
B28 244 540 1 04b03792e962 "this.validating.get(id) === watch" → "true"
B29 261 169 1 d47f39da835b "cancelled(info)" → "{ ...cancelled(info), onReset: info.onReset }"
B30 261 169 1 5966ed4f0b0c "cancelled(info)" → "{ ...cancelled(info), error: info.error }"
B31 116 169 1 a269c4f63830 "...(resetsAt !== undefined && { resetsAt })" → "...{}"
B32 115 169 1 9c1b628e4af1 "...(cwd && { cwd })" → "...{}"
B33 115 169 1 de2bb1be8b6c "...(account && { account })" → "...{}"
B34 261 846 1 b50717b3003d "o.stops.set(id, cancelled(info));" → "{ o.stops.set(id, cancelled(info)); this.cancelValidation(id); }"
C1 109 522 1 ddc6098830e7 "stop.state === 'waiting'" → "true"
C2 109 522 1 3c5e22e0bd0e "return stop.state" → "return stop.retryAt === undefined || stop.state"
C3 110 522 1 94b468490863 "stop.retryAt <= now" → "true"
C4 110 522 1 3d1de09faffc "!(stop.error && stop.retryAt <= stop.at)" → "true"
C5 110 272,272,272 3 33d5f8d447c6 "stop.retryAt <= now" → "stop.retryAt < now"
C6 273 522 1 957d7dbf2fbf "expected.kind === 'rate_limit'" → "true"
C7 274 522 1 9e117e360d92 "planned !== action" → "false"
C8 280 574 1 dd7a3ef23268 "this.running.has(id)" → "false"
C9 280 540 1 c013365cdf03 "this.validating.has(id)" → "false"
C10 280 522 1 517873a6e756 "this.paused(id)" → "false"
C11 281 522 1 74cb39d91ec8 "o.isQuotaCompactActive(id)" → "false"
C12 281 522 1 125f0d2c8331 "!o.idle(id)" → "false"
C13 282 345 1 96d88a7ac502 "expected.kind !== 'rate_limit'" → "false"
C14 282 345 1 a97001b760b4 "expected.state !== 'waiting'" → "false"
C15 286 906 1 7e95407fa7ac "!isDeepStrictEqual(info, expected)" → "false"
C16 289 909 1 ddfe8dfa6ed2 "info.account && info.account !== binding.account.accountId" → "false"
C17 294 287 1 0af4c929b631 "action === 'compact'" → "action === 'compact' && o.engineStatus(binding.account.type) !== 'unknown'"
C18 296 272,272,272 3 40dc84aa2e0c "status === 'unknown'" → "false"
C19 298 773 1 dae85f0f0b51 "watch.current()" → "true"
C20 299 275,275,275 3 49f1eea0f5fb "kind: 'interrupted'" → "kind: 'rate_limit'"
C21 300 272,272,272 3 98e85c2b8418 "if (watch.current())" → "if (false)"
C22 300 779 1 5ae54ee5ae17 "if (watch.current())" → "if (true)"
C23 304 306 1 98a037fb8d10 "status !== 'registered'" → "false"
C24 306 327 1 7a883e1aa4e4 "(binding.cwd && cwd !== binding.cwd)" → "false"
C25 307 756 1 e1e0d2734843 "structuredClone(info)" → "info"
C26 313 583 1 7168fd436f94 "this.running.delete(id);" → "void id;"
C27 125 314 1 35a3abed86e5 "error.code === 'ENGINE_UNAVAILABLE'" → "false"
C28 126 314 1 078c9fafe19f "error.code === 'AUTH_REQUIRED'" → "false"
C29 126 314 1 ce0a3ba54478 "error.code === 'ACCOUNT_UNAVAILABLE'" → "false"
D1 164 818 1 65cbd0185b28 "watch.release()" → "void watch"
D2 183 604 1 8fa79de88c96 "released || " → ""
D3 183 682 1 68203cf5a0dd "changes || " → ""
D4 183 682 1 fff468ee5765 "this.paused(id)" → "false"
D5 183 682 1 c11317f8f8e1 "o.isQuotaCompactActive(id)" → "false"
D6 183 682 1 f01e75777fe1 "!o.idle(id)" → "false"
D7 185 682 1 6b3a7b9bf8a8 "live?.instance === instance" → "live !== undefined"
D8 185 682 1 fd8f9c739be1 "live.turnId === turnId" → "true"
D9 185 682 1 fadbc4a99c71 "live.cwd === cwd" → "true"
D10 186 682 1 ba4289d74372 "live.account.type === account.type" → "true"
D11 186 682 1 52af84a92b6f "live.account.machine === account.machine" → "true"
D12 187 682 1 6da446f03042 "live.account.accountId === accountId" → "true"
D13 187 682 1 1798d158ec98 "isDeepStrictEqual(o.stops.get(id), expected)" → "true"
D14 195 641 1 656c28986cc5 "!matches(target)" → "false"
D15 196 641 1 34f03852821a "account.accountId = target" → "void target"
D16 203 397 1 0a5a89dc6bc8 "changes--;" → "void changes;"
D17 206 829 1 480004b5e5d4 "if (!released) off();" → "off();"
D18 350 683 1 b48a017cf40c "watch.current()" → "true"
D19 177 682 1 518ec90a135b "{ ...binding.account }" → "binding.account"
D20 170 828 1 27ffcd6a79e6 "this.closed || " → ""
D21 181 846 1 21170c3d659f "isDeepStrictEqual(next, expected)" → "true"
E1 267 342 1 adc5a46f4ffc "该会话没有停止记录" → "压缩失败"
E2 318 368 1 998e9f8497b8 "manual ? manual.target : info.onResetCompact" → "info.onResetCompact"
E3 320 351 1 d8b2eab710f9 "!isCompactTarget(target)" → "false"
E4 321 287 1 0eadb524b3e8 "'缺少压缩账号或模型'" → "selectTarget"
E5 324 368 1 3b1361c0ace1 "{ target: { account: target.account, model: target.model } }" → "{ due: info }"
E6 324 374 1 df131862aecc "{ due: structuredClone(info) }" → "{ target }"
E7 326 737 1 8be4422c6e19 "failure(error, '压缩失败')" → "failure(error, '压缩超时')"
E8 330 363 1 a1f21d16ddeb "result.error !== busy" → "true"
E9 330 363 1 807ab4a76d77 "result.error !== changed" → "true"
E10 330 721 1 e5879c09b2d9 "watch.current()" → "true"
E11 331 287 1 9d26216f9ed7 "at: this.now()" → "at: info.at"
E12 331 369 1 c39b821c57dd "...info, error:" → "...info, state: 'stopped', error:"
E13 331 287 1 d7302dedb654 "error: result.error" → "error: undefined"
E14 330 287 1 26fb0db07f68 "!result.ok" → "false"
E15 265 828 1 c3ab9b5cb174 "this.paused(id)" → "false"
E16 325 718 1 a4347ef67e1f "request, watch.current" → "request, () => true"
E17 323 918 1 540b6bc20673 "!watch.current()" → "false"
E18 329 921 1 45feef1b4781 "!result.error" → "false"
F1 341 413 1 b41e96e839f8 "(saved.organize.engine ?? account.type) === account.type" → "true"
F2 342 433 1 99f111709ec6 "o.validateChoice(id, account.type, saved.organize).ok" → "true"
F3 343 415 1 ee49b281e984 "config?.model ??" → "undefined ??"
F4 343 866 1 1a71e60c2200 "'sonnet'" → "'other'"
F5 344 866 1 2ed9f17c6a58 "saved.target.engine ?? account.type" → "account.type"
F6 344 421 1 60a7c8d45b72 "o.validateChoice(id, saved.target.engine ?? account.type, saved.target).ok" → "true"
F7 345 421 1 8166d3152584 "defaults.model" → "''"
F8 345 421 1 d7053a7e13f0 "defaults.effort" → "'high'"
F9 356 470 1 4191acbb2834 "交接失败：" → "切换账号失败："
F10 361 420 1 a82b11e3d0f6 "info.cwd ?? " → ""
F11 363 858 1 b18f44a660fa "unavailable(error)" → "false"
F12 366 448 1 f96e4c68f755 "!cwd" → "false"
F13 367 699 1 00366b7ba8c1 "!watch.current()" → "false"
F14 368 866 1 374f99d7b6ce "[request.organize, request.target]" → "[request.target]"
F15 368 434 1 7fbd6a6c51b0 "[request.organize, request.target]" → "[request.organize]"
F16 370 866 1 066f7f7a2c42 "choice.engine ?? binding.account.type" → "binding.account.type"
F17 372 861 1 c3c5894cb408 "unavailable(error)" → "false"
F18 375 435 1 f96d075d1292 "!valid.ok" → "false"
F19 378 704 1 718f66b84795 "!watch.current()" → "false"
F20 379 399 1 2e6ab49a2928 "watch.replace(cancelled(info))" → "void info"
F21 380 616 1 00df7c8c6523 "!watch.current()" → "false"
F22 383 397 1 ce5169b8ff70 "record: false" → "record: true"
F23 385 454 1 9c942d92fdfe "unavailable(error)" → "false"
F24 386 883 1 19cc9b2a2c65 "watch.current()" → "true"
F25 391 470 1 fe63c3b26d1b "!result.ok" → "false"
F26 392 623 1 7b6d57962d32 "watch.current()" → "true"
F27 392 399 1 b8ee7d0d93ee "watch.current()" → "false"
G1 398 470 1 5ff11ba93f3b "切换账号失败：" → "交接失败："
G2 400 314 1 4c2342062933 "return failure('账号目录不可用')" → "return fail('没有其它可用账号')"
G3 401 483 1 1e21a8f37716 "suggestAccountFromQuota(binding.account, directory)" → "info.suggest"
G4 402 484 1 67ddd8a68277 "fail('没有其它可用账号')" → "failure('没有其它可用账号')"
G5 408 493 1 323f7a26b14a "pick.account" → "binding.account.accountId"
G6 410 893 1 caf8ed5a510a "!watch.current()" → "false"
G7 413 494 1 7e6a794f03f1 "run: true" → "run: false"
G8 415 470 1 93a96fff2215 "!result.ok" → "false"
G9 417 898 1 8c4fcd979d18 "watch.current()" → "true"
G10 417 497 1 160814f5d3e2 "watch.current()" → "false"
G11 418 497 1 3a5067580ac7 "会话当前无法立即执行" → "会话不存在"
G12 413 494 1 6bea9995a849 "model, effort, run: true" → "model, run: true"
H1 219 827 1 e628bf21d0f2 "this.paused(id)" → "false"
H2 222 934 1 0f7611ef0786 "onResetCompact: _target, " → ""
H3 256 828 1 b31c45e2dcc9 "this.closed || " → ""
H4 120 169 1 b7c82d83449c "stopped(info, info.reason, info.at)" → "stopped(info, '已取消', info.at)"
H5 116 169 1 b58e93af3262 "attempts, state:" → "attempts: 0, state:"
H6 116 168 1 2f8199ec0fd8 "state: 'stopped'" → "state: 'waiting'"
H7 287 945 1 98b955749aac "o.binding(id)" → "o.binding(id) ?? o.binding(id)"
H8 307 761 1 d2b1a218388f "cwd, watch.current" → "cwd, () => true"
H9 299 275,275,275 3 69dec86a36af "attempts: 0" → "attempts: info.attempts"
H10 299 275,275,275 3 0501ec392502 "at: this.now()" → "at: info.at"
H11 297 275,275,275 3 121a6836f642 "会话引擎不可用：" → "未知引擎："
H12 299 275,275,275 3 65ed7ac3fda4 "state: 'stopped'" → "state: 'waiting'"
H13 345 421 1 38f2811f0dda "account: account.accountId" → "account: 'other'"
H14 343 415 1 6ae895aae041 "config?.effort ??" → "undefined ??"
H15 350 470 1 b869234a86ac "reason, this.now()" → "reason, info.at"
H16 413 494 1 a5f77580b004 "model, effort, run: true" → "effort, run: true"
```

</details>
