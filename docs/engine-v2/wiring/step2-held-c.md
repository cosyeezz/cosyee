# Held-C：启动取消与账号归还（候选）

**hc03：12 件候选，开发自测全量 2473 过、0 败、7 既有跳过，server 类型检查通过。待独验，生产未切换。** 父提交：ca8af690cf1fdf4ae07554a78fde03509f4adf0d。hc02 的 11 件全量有 10 败，之后仅修订会话实现并纳入第 12 件既有续跑夹具。以下是候选验证记录，不代表已提交或独验通过。

## 接线目标与时序（第 1–7 件）

关闭要能打断挂起的启动，但不能把取消当成进程退出。启动何时报错、账号何时归还，分别判断。

1. [会话](../../../server/src/engine/runtime/session.ts)：close、shutdown、remove 在进入串行链前先标记关闭，取消未提交的启动（hc03 对已进入驱动启动阶段的恢复交付另有边界，见下文）。同轮已排队的启动和取消回调重入的启动都能感知关闭。最后一次关闭完成后才放行新启动。
2. [登记门](../../../server/src/engine/runtime/gate.ts) 按 [AccountGate 契约](../../../server/src/engine/contract.ts) 接收取消信号。同账号可有多个占用者，只有独占操作才排空并挡住新登记。等待排空时可中断，不必等门闩放行；只移除本次等待者和监听。
3. [转发](../../../server/src/engine/runtime/forward.ts)：合并调用方与排空方的信号，经 bindGate 向外部登记门透传同一信号。取消后才拿到登记时只归还一次，不发起请求。
4. [启动尝试](../../../server/src/engine/runtime/startAttempt.ts)：按代次和信号复核，保存后再检查并提交 live。启动定时器到期会撤销本次启动，不是排空操作的外层硬超时。取消不等 driver.start 返回，迟到句柄只关一次，旧帧不影响新代或其他会话。提交后由 live.close 接管，等真实关闭，不再取消启动信号。
5. [宿主启动器](../../../server/src/engine/runtime/placement.ts)：用 trackStartSpawn 跟踪独占子进程。即使 spawn 内同步重入关闭、随后才返回进程，也只停止一次。
6. [启动作用域](../../../server/src/engine/shared/startScope.ts)：用 withoutStartAttempt 将不属于本次启动的工作移出清理范围。
7. [Codex 池](../../../server/src/engine/adapters/codex/pool.ts)：共享 worker 的创建和空闲回收用 withoutStartAttempt 脱离首租户。取消首租户不能打断其他租户；chat 独占，不走共享池。

**归还边界**：启动保留原错误。即使其他进程仍在等待，`stop` 拒绝也要立即向原关闭方、原排空方和退出未确认前的再次排空报告首错。不得提前释放站点或执行独占操作。保留原有的真实账号占用，等清理全部完成、所有停止失败的进程逐个确认退出，再用原登记归还一次。`exited` 拒绝不算退出。

## 验收范围：38 个用例 + 23 个单点（第 8–11 件）

8. [gate.test.ts](../../../server/src/engine/runtime/gate.test.ts)（17）：门闩可中断，连续取消 256 次不积累回调或监听，其他等待者正常登记，转发信号一致。
9. [session.startCancel.test.ts](../../../server/src/engine/runtime/session.startCancel.test.ts#L187-L214)（12）：覆盖排队、排空、重入和迟到回调。取消或启动失败时，未受理的 old 不再投递；两条未取消的消息同时排队，按入队顺序投递、不丢失，最终队列清空。
10. [placement.startCancel.test.ts](../../../server/src/engine/runtime/placement.startCancel.test.ts)（2）：独占进程只停一次，共享租户仍可完成一轮。
11. [session.startCleanup.test.ts](../../../server/src/engine/runtime/session.startCleanup.test.ts)（7，记为 D）：D98–122 验首错与退出后重试；D184–228 验多子进程同步重入和晚退出；D230–261 验退出通知拒绝不能视作退出；D263 起验共享启动。

## 首轮与复现（2026-12-19 UTC）

- `hc01-targeted` 18:55:59.153–18:56:02.023：37 过、1 败、0 跳。唯一失败在 [D117](../../../server/src/engine/runtime/session.startCleanup.test.ts#L98-L122)：替身已模拟进程退出，新一轮排空的 `until` 条件仍未满足，并非 Vitest 超时。
- `hc01-alone` 19:00:09.067–19:00:10.680：仅重跑原例，1 败、6 过滤。当时第二线无已知负载；其他六例不参与也能复现。

换行修正仅涉及 1 字节，原件保留。未改原用例，也未延长任何等待时限。

## hc02：复现后的修正与定向复测（本节行号为 hc02）

旧代已报告 `stop` 首错。`child.exited` 的回调已执行，但 `cleanupExited` 的后续步骤还没调用 `leave`，此时新排空误用了旧首错。复现后只改两处实现：

- [startAttempt.ts](../../../server/src/engine/runtime/startAttempt.ts#L55-L102)（55–61、86、91–102）：执行清理前登记，`finally` 中配平计数。对停止失败的每个子进程分别记录退出确认。
- [session.ts](../../../server/src/engine/runtime/session.ts#L827-L872)（827、838–842、865–872）：保留原首错与 `settled` 通知，另存本代归还 Promise。只有发起时全部清理和退出均已确认的新排空，才可等内部归还完成；`leave` 成功后才推进，不新增对外部回调的等待。

以下时间均为 2026-12-19 UTC。19:11:15–19:11:24，`revise-overlay.mjs apply held-c hc02` 一次只更新上述两件。保留原 runId 和 8 个父备份，初版另存于门禁工作区的 `overlay-state/revision-hc02`。

| 运行 | UTC | 结果 |
|---|---|---|
| `hc02-alone` | 19:11:26–19:11:27 | 原例 1 过、6 过滤 |
| `hc02-cleanup` | 19:11:28–19:11:30 | D 7/7 |
| `hc02-targeted` | 19:11:31–19:11:33 | 38/38：gate 17、session.startCancel 12、placement 2、session.startCleanup 7 |

## 23 个单点：固定身份与改法（文件行为 hc03，括号内为 hc02 旧行）

hc02 脚本 `mut-held-c-hc02.mjs` 的 SHA-256：`34A5E533339BFFEB6A5957DD639327AFF507C08DC4CEECFB1B87EF682770347B`。文件相对 [server/src/engine](../../../server/src/engine/)：A [runtime/startAttempt.ts](../../../server/src/engine/runtime/startAttempt.ts)，B [shared/startScope.ts](../../../server/src/engine/shared/startScope.ts)，C [runtime/session.ts](../../../server/src/engine/runtime/session.ts)，G [runtime/gate.ts](../../../server/src/engine/runtime/gate.ts)，L [runtime/placement.ts](../../../server/src/engine/runtime/placement.ts)，F [runtime/forward.ts](../../../server/src/engine/runtime/forward.ts)。每次只改一处。 未标旧行的锚点两版相同；下方原判、复核及第 13 项补证均用 hc02 行号。

| # | 名称 | 文件行 | 改法 |
|---:|---|---|---|
| 1 | spawn-signal | A20 | `, signal }` 改为 ` }` |
| 2 | stop-owned | A121 | 删除 `for (const child of scope.children ?? []) clean(() => child.stop(), child);` |
| 3 | placement-track | L139 | `trackStartSpawn(` 改为 `(` |
| 4 | sync-stop | A28 | 删除 `clean(() => child.stop(), child);` |
| 5 | sync-return | A29 | 删除 `throw fault('CANCELLED', '已取消启动');` |
| 6 | wait-cleanup | A70 | 删除 `if (this.cleaning) await this.cleaning;` |
| 7 | stop-error | C161（原 C160） | `throw startup.cleanupError` 改为 `throw fault('CANCELLED', '引擎启动已取消')` |
| 8 | hold-failed | C907（原 C900） | `true` 改为 `false` |
| 9 | keep-unconfirmed | A24 | `scope.holdFailedStops ? () => {} : remove` 改为 `remove` |
| 10 | lost-exit | A95 | `() => false` 改为 `() => true` |
| 11 | all-exits | A97 | `previous && current` 改为 `previous \|\| current` |
| 12 | shared-scope | B15 | `starts.run(undefined, fn)` 改为 `fn()` |
| 13 | abort-signal | A120 | 删除 `this.controller.abort(error);` |
| 14 | late-close | A139 | 删除 `clean(() => session.close());` |
| 15 | late-frame | A152 | `this.signal.aborted \|\| isCurrent?.() === false` 改为 `false` |
| 16 | close-counter | C173（原 C171） | 删除 `this.pendingStops--;` |
| 17 | gate-signal | C857（原 C851） | 删除 `, attempt.signal` |
| 18 | gate-cancel | G22 | `'CANCELLED'` 改为 `'CONFLICT'` |
| 19 | gate-waiters | G41 | 删除 `waiters.delete(wake);` |
| 20 | bind-signal | G96 | `gate.enter(ref, holder, signal)` 改为 `gate.enter(ref, holder)` |
| 21 | forward-input | F10 | 删除 `input ? AbortSignal.any([input, controller.signal]) : ` |
| 22 | forward-late | F18 | `signal.aborted` 改为 `false` |
| 23 | forward-live | F18 | `signal.aborted` 改为 `signal.aborted \|\| input` |

### hc02 原判与只读复核

首次预核时知识库同步导致摘要变化，未启动 Node、未写入，核准新摘要后才开跑；预核不计作试验。19:17:15.6612868–19:18:05.4046451，`hc02` 脚本 **exit 1：15 caught、7 review、1 survived**。15 项自动判定中，14 项为 `AssertionError`，另 1 项 `forward-live` 是 F20 → gateT223 的业务 `EngineFault`。gateT 指 [gate.test.ts](../../../server/src/engine/runtime/gate.test.ts)。

19:19:42.844–19:24:09.659 只读复核：23/23 各有且仅有指定变更，改法、实际字节和载入凭证相符，逐项恢复原件。6 份原件与门禁基线 `base` 一致，11 件及状态清单无漂移，变异前后定向均为 38/38。

7 项 `review` 均由业务断言确认，不是收集、环境、钩子或超时失败：

| 单点 | 断言与人工判据 |
|---|---|
| sync-return | D210：`spawnReturned` 应为 false，实际 true；另附的 EngineFault 未被解析。 |
| stop-error | D103、208：应为 INTERNAL，实际变为取消。 |
| lost-exit、all-exits | 两项各在 D260 应为 false，实际 true；Vitest 栈缺测试行。 |
| gate-cancel | gateT121、151、193：应为 CANCELLED，实际 CONFLICT；第一条缺测试栈。 |
| forward-input | gateT228：`signal.aborted` 应为 true，实际 false；gateT238 迟到响应未拒绝。 |
| forward-late | gateT238：应拒绝并报 CANCELLED，实际返回 Response；`rejects` 断言的 Error 类型未自动归类。 |

依据：门禁工作区 `logs/held-c-hc02.jsonl`（100 条，第 21–48、73–92、100 条）及各项 `.log`、`-vitest.json`。原始 JSONL SHA-256：`6AD7B46ACEDAA3864A0DF94FD833BCE13D18BBE2E1137134D37198E9AF856C96`。

### hc02 第 13 项 abort-signal：保留原判，另用已有用例补证

删除 A120 的首次同步 `abort` 后，变体确已载入。原选 [T（session.startCancel.test.ts）](../../../server/src/engine/runtime/session.startCancel.test.ts#L104-L137) 单文件仍为 12/12，故原判 `survived`。T104–121、123–137 的检查在取消后异步执行，不能证明第一次取消同步发出了信号。

具体时序：C166–167 首次 `cancel` 进入 A115、117–124，`detach` 先清掉 `fail`，少了 A120 就没有同步通知。随后 `reject` 使 C875、914–916 进入 `exit`，C597 → 645–662 的 `releaseDriver` 再次 `cancel`，这时 A74–77 才执行 `abort`。因此 T113、133 仍能看见已取消；这不是等价变异。

19:34:01.8281743–19:34:08.7496824，另用脚本副本，仅取原第 13 项，改由已有 [D184–228](../../../server/src/engine/runtime/session.startCleanup.test.ts#L184-L228) 和 [D263–288](../../../server/src/engine/runtime/session.startCleanup.test.ts#L263-L288) 观察。原脚本、用例、生产代码和等待时限均未改，未增加变异点。

```text
tools/mut-held-c-hc02-only13.mjs hc02re13 37FD90E41A9F477AB9CD4351994F4D3CE35B4EA7EEE8C72EDB95D782A0F1D0F8
```

- 变体下 D 6/7。D184 用例在 D20 → 206 的 256 个微任务内，未同时观察到开启和关闭均报错（预期 true，实际 false）。不能据此区分哪一方未报错。失败早于指定的 D209，并非 Vitest 超时；D263 用例仍通过。脚本判 `review`、exit 1，计人工而非自动。
- 19:34:10.0329631 复核：仅指定变体载入，6/6 原件、11 件及状态清单一致，前后定向均为 38/38。脚本 SHA-256：`1339FB64AEC3E3DEE592045D2414BFC3D6B1878E366FF6BC48D4793A6C937C6D`；journal SHA-256：`F6B04438D828E31730647A8E0F1BFA1BE83432F8FF24C0C7CF225B64BC26ECB6`。

**补证后合计：15 项自动、8 项人工，等价 0 项。** 第 13 项只计一次，不改写原脚本结果。

## hc02 全量开发自测与未决项

19:25:24.337–19:27:02.711，`cosyee-hc-engine01`：113 文件、2480 项，2463 过、**10 败**、7 既有跳过。清单无差异，`check-engine-run` exit 1（`unsuccessful run`）。`cosyee-hc-engine01-vitest.json` SHA-256：`846F734B39D3A05DA838BCF75F54D9F0D1165704F3F741FF2A6A91E9D31E09BF`。

10 项均为业务失败：`recovery.test.ts` 5 例的续跑请求变空；`mainRuntime.retryRace` 1 例、`recoveredQueue` 3 例、`session.resumeQueue` 1 例涉及启动立即退出和关停边界。当时尚未判明是否同因，定向通过不能代替全量复测。

19:27:04.034–19:27:30.654，server `tsc` exit 0。19:35:24Z 提前交还主验，待后续修订复测，尚未送独验。

## hc03：十项失败的归因与两件修订

### 五项续跑失败：假时钟夹具

主验批准的一次性诊断，不计门禁。2026-12-19T19:47:04.8216834–19:47:15.7270336Z，Node v24.22.3 仅执行门禁工作区 `tools/hc03-diagnose.mjs`，无参数。沿用原 Vitest 和 server 隔离 setup，仅在内存中给 [consumers/recovery.test.ts](../../../server/src/engine/consumers/recovery.test.ts) 的 setup 补传可选 `onError`。异常发生后多一次 await，只观察异常分支；未改磁盘上的产品、测试或门禁状态。1 文件，23 过、5 败、0 跳，exit 1。

- `logs/hc03-diag.log` 第 4–8 行与 `hc03-diag-vitest.json` 按用例名逐一对应。原五个失败均为 `TIMEOUT / 引擎启动超时`，假时钟各跳过 900000 ms；第 9–11 行是另三个正常通过的异常用例，差值均为 0。原第 109、323 行是磁盘断言位置，不是诊断映射后的堆栈行号。
- SHA-256：日志 `41C5246C6F3888CCF848B8BE1328035456706F3985CF0CAAF5878C6A8C4D9CED`；Vitest JSON `D764F895DBBA72EA10D392E3494C2519F3A9B5D7C48ED69FE7276F2B22DB0297`。

单个可恢复项的[调度延时为 0](../../../server/src/engine/consumers/recovery.ts#L84-L96)，空队列准入在父版与候选均为 true。原 `advance()` 通过 `runAllTimersAsync` 把 15 分钟启动时限也提前跑完，并非生产实耗。

12. 唯一测试改动是上述既有夹具：只在两处原 `advance()` 前各加 `advance(0)`，先等当前一批任务，再完整冲洗。保留原 `advance()` 和全部断言。SHA-256 从 `428FF2F339D1C41EF30B87FE26BF94BE4B4719ED7C2A06BF897F24513F1D4CFD` 变为 `1406E4E2141E03E39711230554BA1E50946CEB7E9464B9DB1EA10387E621CADD`。

### 另五项：首版启动取消的产品回归

两例把驱动提交后通知中的退出误报为启动拒绝；三例提前取消已进入 `driver.start` 的宿主恢复交付。均不在 hc02 内部归还修正的首错分支。全量后本轮产品只改 [runtime/session.ts](../../../server/src/engine/runtime/session.ts)，新 SHA-256：`2CC1D616D5AAB7BCE6DE5606094F9D29AA1BBFFBE80F24759C112C53C50D9BEC`。

- `Startup.startingRecovery`（新 C48、169、853、899、920、927）在资源准备和 mount 完成后、进入 `driver.start` 前标记本代。此阶段宿主 close、shutdown、remove 不放弃恢复交付；账号排空显式 drain 仍可取消。原 15 分钟时限不变，提交前失效、超时或驱动拒绝仍抛错。
- 提交后若在 idle 或 changed 通知中同步退出，只有需重核准入的 `send(ready)`、`resumeQueue`、`resumeInterrupted` 返回未投递。各路径先检查返回值，再走原 ready/live 检查。普通 start 仍严格，旧代归还和清理不变。
- 恢复交付期间关停可能等到原启动时限；清理等待外部退出没有硬超时。`resumeInterrupted` 与关停的竞态未单独实测。

## hc03 开发自测（2026-12-19 UTC）

### 候选修订与冻结范围

下列 CLI 中，`G` 或 `<G>` 表示门禁工作区 `C:/Users/dane/AppData/Local/Temp/cosyee-gate-912725e685a84f548a65df5050d7d9c6`，`B` 或 `<B>` 为其 `base`，产物名相对 `G/logs/`。Node 为 `C:/Program Files/nodejs/node.exe` v24.22.3。父版夹具调研与上文一次性诊断均不计门禁。

20:24:56.4281149–20:24:58.4117913 预演；20:24:59.5165479–20:25:11.7107395 唯一一次 apply。runId 保持 `1797706486846-11692-ea32e12c`，保留原父备份 8 份，新增 `0012`。`G/overlay-state/revision-hc03` 四件归档校验通过，B 与工作树的 12 件一致。两处新文件摘要见上文修订说明。

| 冻结对象 | SHA-256 |
|---|---|
| packages.json（manifest） | `E5DA2E86642F88895E69C6B83D01AB926669154F9DF1D36D95C8B0FBAE7719CA` |
| state.json | `4C5DEDAC35D9ABE0F1CC317E23F1EEFC2397266BFAEB0DC40441AD6E96EC2BEC` |
| engine-v2.md（当时） | `4DCED61A0C2967F486FE68B3CC1F1DB3DDCD81D8CB10FB7C3800D682F13050D7` |

### 三组定向

原私有 runner 在 `G/base/server` 运行，未传 `-t`，未改隔离、setup 或测试工具。三组均 exit 0，无跳过。

| 运行 | UTC | 按 CLI 文件顺序计数 |
|---|---|---|
| hc03-regression | 20:25:12.8371349–20:25:17.1230376 | 28 + 66 + 140 + 24 = 258/258；原十败逐全名唯一命中，全部通过 |
| hc03-targeted | 20:25:18.1666714–20:25:20.0963253 | 17 + 12 + 2 + 7 = 38/38 |
| hc03-heldb | 20:25:21.1360281–20:25:24.9973020 | 13 + 4 + 25 + 140 = 182/182 |

共 478 例次，首尾两组共有 `recoveredQueue.test.ts` 的 140 例，去重为 338 个用例。20:25:25.6440047 核准完成，无重试、人工删除或在途任务。

### 仅重证五项，未重跑其余 18 项

20:28:55.6656754–20:29:09.7857834，原版前后均 38/38。脚本原判 `caught=4 / review=1 / survived=0`，保留 `NOT PROVEN [{"id":"stop-error","kind":"review"}]` 和 exit 1。下表 D、T 分别指 session.startCleanup、session.startCancel 测试。

| 原编号及单点 | hc03 行 | 变体通过数 | 原判及证据 |
|---|---|---:|---|
| #7 stop-error | C161 | 5/7 | review；两例首错类型不符，人工确认 |
| #8 hold-failed | C907 | 5/7 | caught；D20 → 107、223 |
| #13 abort-signal | A120 | 6/7 | caught；D184 同步重入用例，D20 → 206，与 hc02 补证一致 |
| #16 close-counter | C173 | 6/7 | caught；D20 → 133 |
| #17 gate-signal | C857 | 11/12 | caught；T30 → 96 |

**#7 为何仍计人工**：停止拒绝后排空重试、spawn 同步重入关闭这两例都要求保留首错 INTERNAL，却收到变体主动构造的 CANCELLED。`held-c-hc03-stop-error.log` 第 18–29、33–45 行及 Vitest JSON 指向 `Session.checkCleanup:161:37`。两例的 AssertionError 和附带 EngineFault 没有脚本要求的 D103/208 测试首帧，未补帧或放宽规则。是业务断言失败，不是环境、超时或收集异常。

五项的计划 diskSha、运行前 actualSha、唯一加载回执和 `loaded=true` 一致，逐项恢复原摘要。12 件原件、状态清单与 6 份备份复核通过。`held-c-hc03.jsonl` 共 28 条，`completed=true`，仅 #7 列入 `incomplete`。

| 编号 | 加载的变异文件 SHA-256 | 回执 / 恢复 |
|---|---|---|
| #7 | `526721B8653962BB59DF1771FE2AC056E2A102D4D0274E7C207705CF37551AAB` | 1 / C |
| #8 | `5818FAAEDC47F97DA6C698579D626C59B993D158D4A66678BF34AFE90DE76300` | 1 / C |
| #13 | `0C5E8257C523D7D02F5A0326FF8951915C103DE9B06B75429E0121F4BF8232EA` | 1 / A |
| #16 | `C2ECA5D2F2BCF8CBE21EF9EBC45F3967AF2A2599C2B9BD0E9BDE6450DB524523` | 1 / C |
| #17 | `1F2C2ADFC9EC30E02864025FF99955F94768621938213086852C1479F94ABA6E` | 1 / C |

**按原 23 个身份取最新证据：16 自动、7 人工、0 等价、0 未捕获。** hc02 补证后为 15 自动、8 人工；hc03 仅替换其中五项证据（4 自动、1 人工），#13 由人工转自动，#7 仍为人工。其余 18 项沿用 hc02，不是 hc03 全跑 23 项。

### 全量、清单核对与类型检查

| 运行 | UTC | 结果（均 exit 0） |
|---|---|---|
| cosyee-hc-engine02 | 20:34:43.216–20:35:43.757 | 113/113 文件（父 110 + 新增 3），200/200 套件；2480 项 = 2473 过、0 败、7 既有跳过、0 todo。原十败所在四文件全过 |
| check-engine-run | 20:35:44.4920581–20:35:45.1791885 | 逐文件及七个跳过用例名称一致 |
| cosyee-hc-tsc02 | 20:35:45.966–20:36:07.907 | server 类型检查通过 |

20:36:07.9232029 门禁结束，20:36:08.4658924 冻结复核一致。执行前、engine 后、tsc 前及最终复核时 B 的 12 件均与清单摘要相符，状态仍为 applied。engine stderr、tsc 两流为空，两组标准流、回执及 Vitest JSON 共七件摘要未变。直接进程 engine（82280）、tsc（17348）均退出，无超时、signal 或 spawnError，无已知在途；登记环境和日志保留，未人工删除。

只读核对门禁副本配置：`server/tsconfig.json:1` 继承 `../tsconfig.base.json:13` 的 `noEmit: true`，项目未覆盖，均未设 incremental、composite 或 tsBuildInfoFile。实跑未另加 `--noEmit`，按该配置不生成编译输出；未因此重跑或进行全盘写入审计。

### 实际 CLI（路径按上文缩写）

父版夹具调研、预演与激活：

```text
"C:/Program Files/Git/cmd/git.exe" --no-optional-locks -C F:/Cosyee-engine cat-file blob ca8af690cf1fdf4ae07554a78fde03509f4adf0d:server/src/engine/consumers/recovery.test.ts
"C:/Program Files/nodejs/node.exe" "G/tools/revise-hc03.mjs" check held-c hc03 37FD90E41A9F477AB9CD4351994F4D3CE35B4EA7EEE8C72EDB95D782A0F1D0F8 47341EFF1FC6FCCB68313CCA38722F63853CC0BAE756D0330C540BB372DCD368 server/src/engine/runtime/session.ts 2CC1D616D5AAB7BCE6DE5606094F9D29AA1BBFFBE80F24759C112C53C50D9BEC server/src/engine/consumers/recovery.test.ts 1406E4E2141E03E39711230554BA1E50946CEB7E9464B9DB1EA10387E621CADD
"C:/Program Files/nodejs/node.exe" "G/tools/revise-hc03.mjs" apply held-c hc03 37FD90E41A9F477AB9CD4351994F4D3CE35B4EA7EEE8C72EDB95D782A0F1D0F8 47341EFF1FC6FCCB68313CCA38722F63853CC0BAE756D0330C540BB372DCD368 server/src/engine/runtime/session.ts 2CC1D616D5AAB7BCE6DE5606094F9D29AA1BBFFBE80F24759C112C53C50D9BEC server/src/engine/consumers/recovery.test.ts 1406E4E2141E03E39711230554BA1E50946CEB7E9464B9DB1EA10387E621CADD
```

三组定向与五项重证：

```text
"C:/Program Files/nodejs/node.exe" "G/tools/run-targeted-private.mjs" hc03-regression src/engine/consumers/recovery.test.ts src/engine/host/mainRuntime.retryRace.test.ts src/engine/host/recoveredQueue.test.ts src/engine/runtime/session.resumeQueue.test.ts
"C:/Program Files/nodejs/node.exe" "G/tools/run-targeted-private.mjs" hc03-targeted src/engine/runtime/gate.test.ts src/engine/runtime/session.startCancel.test.ts src/engine/runtime/placement.startCancel.test.ts src/engine/runtime/session.startCleanup.test.ts
"C:/Program Files/nodejs/node.exe" "G/tools/run-targeted-private.mjs" hc03-heldb src/engine/runtime/heldQueue.test.ts src/engine/runtime/store.held.test.ts src/engine/runtime/session.held.test.ts src/engine/host/recoveredQueue.test.ts
"C:/Program Files/nodejs/node.exe" "G/tools/mut-held-c-hc03.mjs" hc03 E5DA2E86642F88895E69C6B83D01AB926669154F9DF1D36D95C8B0FBAE7719CA
```

全量、检查器、类型检查的入口与参数，随后两行为实际子命令：

```text
gate.mjs <B> engine cosyee-hc-engine02
check-engine-run.mjs cosyee-hc-engine02 ca8af690cf1fdf4ae07554a78fde03509f4adf0d server/src/engine/runtime/session.startCancel.test.ts server/src/engine/runtime/placement.startCancel.test.ts server/src/engine/runtime/session.startCleanup.test.ts
gate.mjs <B> tsc cosyee-hc-tsc02

<B>/node_modules/vitest/vitest.mjs run --root <B>/server --no-cache <B>/server/src/engine/ --maxWorkers=4 --minWorkers=1 --reporter=default --reporter=json --outputFile.json=<G>/logs/cosyee-hc-engine02-vitest.json
<B>/node_modules/typescript/bin/tsc -p <B>/server/tsconfig.json --pretty false
```

### hc03 原始产物

| G/logs/ 下的文件 | SHA-256 |
|---|---|
| hc03-regression.log | `078A29A2A0B2CB4663CEE4D3B264785650F9F428AB7C5D7EA78405FC4BDB0010` |
| hc03-regression-vitest.json | `0002100B0864BF34A8CD37C78766F6A0EB6C1C060DF894F3209459729DF7C5DE` |
| hc03-targeted.log | `94DD1203C594A2830D388969796C57262F15A73C2F3BACFB74E48E99CE0EF9A1` |
| hc03-targeted-vitest.json | `B41229FEA63A708DE244B74114CCF525B27809F6149954B6A6F3F16A6A845CFA` |
| hc03-heldb.log | `1A1E905D7B1EDB0C3BB5FF2524338CE6B5A09950DC73A16DEF8DED7100727E3D` |
| hc03-heldb-vitest.json | `01B809DA3D0E54EBD5B1D1E6D28EE88B274F6672B3C50C1587D71DE874DB8ED7` |
| held-c-hc03.jsonl | `A760E98AE3C361E0A64DE9F87BCF01E3D14126685954E6188FB86D74BBF0E969` |
| held-c-hc03-stop-error.log | `D07B204E84F5377C82DA514D87A909ED9441626B2E6177E88CFD11C54B0EDA1B` |
| held-c-hc03-stop-error-vitest.json | `25EBDDE081A3F60D9BCF5F59B752AD057D5FD9B37EF3AFB9308ADF4FD8F35395` |
| cosyee-hc-engine02-vitest.json | `ECEE4908F8EC415D47CDB5E333C2C5BC3FFC1DBE9FD91E24048188EEFC5FF5D0` |
| cosyee-hc-engine02-receipt.json | `1573BBC4DE50EBDD615209CB093E3EF6B7882078A42609BF24019B4A15D85D80` |
| cosyee-hc-tsc02-receipt.json | `3FDE6E59A09739E7B57D155DBC5CA47F03C00F5E3F0B661F9E68181BA28B2F85` |

## 尚缺的队列与接线证据

[startAttempt.test.ts:159–185](../../../server/src/engine/runtime/startAttempt.test.ts#L159-L185) 只用 321 ms 假时钟验证 TIMEOUT、停进程和迟到关闭。[recovery.test.ts:456–479](../../../server/src/engine/consumers/recovery.test.ts#L456-L479) 与 [recovery.availability.test.ts:49–70](../../../server/src/engine/consumers/recovery.availability.test.ts#L49-L70) 验证拒绝或抛错后结束 inflight、记录中断停止并保留 pending。均不能直接证明 Session 启动超时后，已排队消息原样保留。

静态推断（C566–599、914–919、934、1052–1084，`recovery.ts:143–164`、`stops.ts:89–106`）：恢复时超时发生在 prompt 前，尚未 ack 已排队的 inputs；错误回退在同一事务写入 interrupted 并执行 finishInflight。不能与未受理的独立直发混称。

父版和本包对未受理直发一致（C941–969、1087–1094）：启动抛错且未入队时撤销登记并重抛，明确告知调用方。旧在用 `manager.ts:2774–2780` 同步失败也抛错，但 2722、2759、2829 的延迟启动或重建走 error 事件。接线时须实测交互层通知，不能据此声称界面已收到。旧版 3283–3297 暂存投递先移出再发送，新版不照搬这一丢失窗口。

**后续关闭条件**：第 3 包 Receipt 须用持久队列放入多条消息（含同文不同 ID），触发真正的 StartAttempt 启动超时，关库重开，逐条核对原内容、顺序、身份和不重复投递；另列未受理直发明确失败。第 4 包节点一再用 Claude 协议假 CLI 重测同一场景。两处均实际覆盖后才能关闭，本包不新增联测。

**送验与未观测项**：性能由主验实测，定向计数和门禁时间不作性能结论。送验时关注启动及取消耗时、关停等待、连续取消后的等待者与监听残留。`problems`、`unhandled`、`closed`、`guard` 无独立统计，未另查子孙进程残留；`resumeInterrupted` 关停竞态未做专项验证。

**未测与风险**：未接真实账号或生产环境，未测真实进程与性能。受控替身只能核对调用和占用状态，不能证明实际进程已退出。若退出证据永久缺失，账号占用可能一直保留，阻塞后续排空操作。
