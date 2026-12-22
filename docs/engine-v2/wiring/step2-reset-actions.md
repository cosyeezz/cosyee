# 第 2 步 d2 到点动作

本包负责到期分派、设置与取消。已将交接配置保护和三份补测合入当前分支的消费者。MainRuntime 已有可选装配入口，生产切换、旧 Manager、HTTP 和共享协议未在本包改动。以下路径相对仓库根，历史小节的行号和实测按当时版本保留。

## 接入顺序

1. 每个本机库只用现有的一个 `StopStore` 和一个 `ResetActions`。复用宿主时钟，`binding(id)` 同步投影本机记录、会话代际、末轮、目录、当前模型、力度、版本和账号，不为判定状态唤醒驱动。删建、外部改绑（含换走又换回）要换代际标识。绑定未就绪时跳过本轮，不能由适配器不可用推断引擎未注册。
2. 将 `retryActions` 注入 `host/mainRuntime.ts:34–38,84–93,277–308`。宿主提供 `directory()` 和动作回调，MainRuntime 用本机停止库创建唯一的 `actions`，在 `recoverQuotaCompacts` 完成后把 `actions.onReset` 和 `actions.executeRetry` 交给原 `RetryPoller`。缺少该注入时保留原回调路径。压缩单独在途，交接和换号逐项等待。宿主用 `track` 等待整次分派退出。无需新建轮询器或定时器。
3. `consumers/main.ts:56–72` 的建议回调可传 `actions.suggestAccount`。按 `server/src/server.ts:1248–1260,2431–2455` 从已有目录和额度缓存投影。停用、未登录或不可验证的账号不能给 ready，合并全部 API 来源。只选同机同引擎、额度归属一致、非本人、可用且窗口完整的候选。按最紧窗口的剩余百分比四舍五入，限制到 0–100，只取正值，同分取首个。新接口的空值、非有限窗口保守排除。没有实时探测，也不另按重置时间淘汰缓存。建议查询异常不妨碍限额落库。
4. `server/src/http.ts:3687–3701` 保留 id、动作和目标的请求校验，等待 `actions.setStopOnReset(id, action, compact)`，失败按 code 400 回原文。把账号、登录、配置和模型表校验注入 `validateCompact`，仅已完成账号模型映射校验的路径可返回 `models: 'mapped'`。`consumers/bridge.ts:718–726` 保留手动 retry.now，后续将 retry.cancel、retry.compact 接到 `retryCancel`、`await retryCompact`，压缩失败回传 error。
5. 关停先阻止新投递并 `actions.dispose()` 使守卫失效、退订，等待宿主在途任务及压缩方的 `close()` 后再关库。dispose 不等待外部回调。

## 宿主约定与旧行为

`resetActions.ts:52–99,142–230` 定义宿主接口和占用。paused 覆盖关闭、排空和暂缓，idle 要覆盖驱动、待答、委派、队列、后台工作、改绑等，排除本次操作自身。异步准备前按会话占用，复核完整 stop、实例、末轮、目录、机器、引擎、账号和忙态。写入须走同一 StopStore，以便识别同值重写。取消先撤销旧占用，再通知监听者，不撤销通知中新开的校验。

切换和交接回调须覆盖整个操作，在实际改绑、发送前同步检查 `guard.current()`。只有本次操作同步改到了指定账号才可用 `guard.rebound()` 确认，保留本次代际标识，后续仍需复核。外部换号、改期、取消、删建或关闭均不得继续发送。宿主自行处理已经提交的改绑及失败回滚，守卫无法撤销已发出的副作用。

| 分支 | 新模块行 | 旧 server/src/claude/manager.ts 行 | 结果 |
| --- | --- | --- | --- |
| 设置 | 237–272 | 6990–7010 | 仅 rate_limit、waiting、非活动压缩。清旧错误与目标，retry 去掉动作，handoff/switch 保留动作，compact 保存通过校验的异账号和模型副本。不补 retryAt。 |
| 取消 | 119–127、274–282 | 6407–6424 | 无记录、已停止且无排期、活动压缩均不写。保留 kind、reason、cwd、account、suggest、resetsAt、attempts、at，改 stopped，清排期、动作、目标、错误。 |
| 到点 | 114–117、291–344 | 5998–6007、6363–6389 | 到时且未在到点后失败才分派。先压缩，再查权威注册目录。只有 unknown 写 interrupted、stopped、attempts 0 和“会话引擎不可用：引擎名”，复核后标未读。registered 支持任意注册 id。unavailable 或查询抛错保留原排期。 |
| 压缩 | 284–289、347–364 | 6796–6840 | 到点缺目标写“缺少压缩账号或模型”。首次落盘前失败保留 waiting、动作和排期，写 error 和当前 at。忙态及停止记录变更不写错误。提前失败不吞未来排期，到点失败等用户重选。压缩方已写入的状态不覆盖。 |
| 交接 | 366–453 | 6649–6752 | 按来源取记忆。整理限原引擎，目标可跨引擎，失效组分别退回原账号当前配置和默认配置。缺当前配置兜底 sonnet、medium。取目录并复核两组，先撤排期，再以 record=false 交接。成功清原记录，普通失败写“交接失败：原因”。 |
| 换号 | 455–480 | 6754–6794 | 重新取候选，忽略旧建议。目录为 null 暂缓，确认无候选写“切换账号失败：没有其它可用账号”。用所选账号默认模型与力度、run=true。成功由发送方推进，原 waiting 未动则写“切换账号失败：会话当前无法立即执行”。 |

交接和换号的确定失败仅保留 kind、cwd、account、resetsAt、attempts，另写 stopped、带前缀的 reason 和当前 at。临时不可用由宿主返回注册状态 unavailable 或抛出 `ENGINE_UNAVAILABLE`、`AUTH_REQUIRED`、`ACCOUNT_UNAVAILABLE` 的 EngineFault，不能转成普通业务拒绝。交接已预撤排期时只在仍归本操作所有的情况下恢复原记录。

## 合并到当前轮询与可用性保护（基线 `c8ab46c5`，待独立复验）

`resetActions.ts:52–67,135–145,188–222,291–343,366–453` 保留当前轮询与写库窗口，只在交接准备及宿主调用守卫时检查配置。普通重试仍透传 d1C 的初始绑定。共享类型和生产入口未变。

- 在任何到期回调前，`retryPoller.ts:97–130` 为本轮全部到期项调用 `pin`。d2 同步接手后，在读时钟、取绑定期间持有入口凭证，再由 `watch` 保护整次操作。`stops.ts:73–107,125–130` 的写入先取时间再验证，通知前撤销旧凭证。同值重写、删除后原样重建也会让旧轮失效。
- 交接首次读取时复制影响请求的账号、目录、模型、力度和版本。宿主从同一条记录同步投影 `config` 和 `revision: record.revision`。旧投影缺版本时只识别可见值变化，无法识别改回原值。正常公开 `open` 提供非空目录。只有兼容投影和停止记录都未提供目录时才会等待 `findCwd`。
- 默认值、偏好、同步 `validateChoice`、异步目录准备及预撤后的检查覆盖到真正提交前。准备失败和预撤排期均在 `setIfCurrent` 落库前复核配置。预撤通知中若配置已变化且还没调用宿主，按原归属恢复。提交后的清理只检查原记录和绑定归属，接受交接自己推进配置。对已有回调不增加提交确认步骤。
- `handoffSession` 在实际串行发送或改绑前同步调用 `guard.current()`。配置检查已拒绝且宿主确认从未交付，才可返回带 `kind: 'superseded-before-delivery'` 的失败。消费者同时验证两项证据和记录归属。普通拒绝、部分交付和无法确定交付结果的失败都不带此标记。错误文案相同不代表未交付。明确成功时停止原排期。只有本次真实改绑后才使用 `rebound()` 确认目标及其版本。

### 手动压缩入口修订前的定向（103 项）

通过独立物理副本运行三个文件。保留 DD 依赖，按 Git 对象读取当前提交的相关源码，Vite 内存加载实际导入的 11 个变更模块。首次收集时两个新增虚拟模块未转译，执行 0 项。用 Vite 转译这两个模块后，Node 24.22.3、Vitest 2.1.9、单 worker、文件 SQLite、端口 0，103/103 通过。没有执行生产交接、真实账号探测、全量、性能或类型检查。冷队列恢复模块未被本轮用例加载。

| 测试文件 | 通过 | 关键断言 |
| --- | ---: | --- |
| `resetActions.config.test.ts` | 84 | 第 463–520 行核旧回调同文案故障和让出标记。第 523–686 行经真实 MainRuntime 登记的轮询任务、公开设置和 configure 复核三轮结果及写入时重排。 |
| `resetActions.configBoundary.test.ts` | 12 | 第 68–122 行核两动作临时码、INTERNAL、普通异常和公开目录边界。 |
| `resetActions.pollBoundary.test.ts` | 7 | 第 87–112 行核两动作的 ACCOUNT_NOT_FOUND 和同文案普通拒绝。第 115–163 行核并发、排队与放行收尾。 |

三轮累计交付次数分别为部分交付后失败 1/1/1、普通拒绝 0/0/0、配置守卫拒绝且明确未交付（文案不同）0/1/1、已受理后自身改配 1/1/1。目录未加载或暂不可用时保留排期，恢复后用新配置一次。确认为未知时仅原记录停止并标未读一次。入口、目录回调、收尾及写入时钟中重建的同值记录都不受旧尝试支配。

### 手动压缩入口修订前的单点变异

47 组筛选对应 45 个不同的变体，C41 整类误判及恢复排期绕开归属检查各有两组筛选。变体下 79 次预期业务断言失败、10 次对照通过。每组内存精确替换一次，再反向恢复原文，关闭变异并同筛选复跑，共 89/89 通过。原文和 SHA256 逐项一致，无未捕获拒绝或超时判红。历史批次另计。

| C41 对照版本 | 原文 SHA256 | 将 unavailable 改为所有 EngineFault 均临时的变体 SHA256 |
| --- | --- | --- |
| 原提交 `c49054b2`，同 `dd5eb326` | `3821bfbcb822244d778c9ae10aac338d99b799d9b2a8d1a3ebb3d6370b454907` | `cbd7f5dbdcf93901b52ca6dbde8bb0402a7489d8bcc42e16445fecaeee9dc9c7` |
| 本次合并 | `ffec784590d278096e96103fffcf9ed6f53bb85b600f2c4b975cf68c24e13f9b` | `f5a50a2459ce865155e9c12a79ecdeaa572fd5e1b1be28609fade517ebf9ba77` |

本轮重新从原提交计算对照哈希。在合并版第 131–132 行执行同一变异，handoff、switch 的 INTERNAL 和 ACCOUNT_NOT_FOUND 都误留 waiting，累计调用 1、2 次，第 85 或 106 行失败。三临时码、普通异常及直接返回的业务拒绝保持原分类。另逐一替换三临时码，两动作均识别到误停。

`retryPoller.ts:111` 去掉压缩例外后，两次观察均无普通投递，第二轮未扫描，第 143 行在放行前失败。第 150–155 行无条件释放，收齐分派和轮询并验证一次动作退出、两次轮询结束和记录清除。分别放开交接或换号会提前投递，去掉在途占用会重复分派。变异前后轮询源码 SHA256 为 `b88ee8406633e79d65656a86739afc1730570ad9bacc38f9e9f01eccb8d9d0ac`，全部等待的变体为 `178554de397401df58f41a680e471b3a1890858776e40256e13059fdc1488fab`。

## C41 分类补验和目录边界（DD 原始记录）

本节行号以 `dd5eb326` 为准。分类代码保持原样。文件 SQLite、真实 RuntimeRegistry、StopStore 和 RetryPoller 配合模拟驱动，两个动作的回调均用替身。没有生产交接或真实发送。

### 非临时 EngineFault

`server/src/engine/consumers/resetActions.configBoundary.test.ts:17–89` 通过公开 open 建立账号 a 的 /work 会话，分别让 handoff、switch 抛错，连续轮询两次。第 84 行逐轮严格比较完整 stop 和累计调用次数，另查另一动作和轮询报错均为零。初始 attempts 为 2，以下各轮都保留 2。

| 抛错 | 第一次和第二次轮询后的状态 | 累计调用次数 | 原因及排期 |
| --- | --- | --- | --- |
| INTERNAL | stopped、stopped | 1、1 | 分别为“交接失败：内部故障”和“切换账号失败：内部故障”，无 retryAt、动作和旧建议 |
| 普通 Error | stopped、stopped | 1、1 | 与 INTERNAL 同文案、同字段 |
| ENGINE_UNAVAILABLE、AUTH_REQUIRED、ACCOUNT_UNAVAILABLE | waiting、waiting | 1、2 | 保留原原因、时间、动作、建议和排期，下一轮可再派 |

验收指出原 70 项测试未检出 C41。本次仅定向补验。精确将 `resetActions.ts:126–129` 的 unavailable 函数体替换为 `return error instanceof EngineFault;`，原版 SHA256 为 `3821bfbcb822244d778c9ae10aac338d99b799d9b2a8d1a3ebb3d6370b454907`，变体为 `CBD7F5DBDCF93901B52CA6DBDE8BB0402A7489D8BCC42E16445FECAEEE9DC9C7`。只有两个 INTERNAL 用例按预期触发 AssertionError。两动作均误留 waiting，第二次累计调用 2 次，其余 8 项通过。反向还原内存文本、核对 SHA256 并用同一筛选复跑，10 项全过。

### 目录来源和交接提交边界

- `runtime/engine.ts:143–146` 的公开 open 拒绝空 cwd。基线 `resetActions.ts:86–88,366–389` 的 validateChoice 同步执行。正常投影中 binding.cwd 为 /work，即使 stop 不带 cwd，首次让出执行权前也已校验两组并进入 handoffSession，findCwd 调用 0 次。绑定不提供目录时先用 stop.cwd。两者都缺才等待 findCwd。见新增测试第 91–121 行。
- 先前查目录探针刻意省略 binding.cwd 和 stop.cwd，记录本身有 /work。此兼容投影等待期间公开 configure 将 one/null 改为 two/high，记录原地更新，revision 从 0 到 1。基线仍按 one/medium 整理并清掉 stop。该观察仅适用于缺目录的注入契约。
- 正常目录下另以两项内存探针复核既有异步接口。宿主 handoffSession 在提交前等待时，外部公开改配后基线 guard.current() 仍为真，三轮累计提交旧值 1、1、1。配置候选拦截旧值，三轮为 0、1、1，提交的是新值。两次实验均未调用 findCwd。
- 反向对照使用旧回调，在 current() 通过后立即提交，再自行改配并返回成功。基线清除原 stop，两轮合计提交 1 次。配置候选未收到新增的 commit() 确认，错误恢复 waiting，第二轮再提交 1 次。候选存在兼容风险。外部改配和提交后自身改配需要宿主在真正的提交点区分，本次仅记录差异，不更改已有宿主契约。

独立物理副本内以 Node 24.22.3、Vitest 2.1.9 单 worker、独立 HOME 和 COSYEE_PORT=0 定向运行。上述常驻测试在基线和配置候选各 12/12 通过。对配置候选作相同 C41 替换同样检出两项，另 8 项通过，撤除变异后 10/10 通过。两项内存边界探针单列，不计入常驻通过数。未执行全量、tsc 或性能复测。

## 与并行包的边界

`consumers/quotaCompact.ts:67–77,138–155,165–205` 的请求与回调结构兼容，无需消费者互相导入。宿主向 MainRuntime 注入下列回调，其他注入项省略。

```ts
const retryActions: MainRetryActions = {
  ...host,
  compact: (id, request, current) => current()
    ? quota.execute(id, request)
    : { ok: false, error: '停止记录已变更' },
}
```

只在调用 execute 前检查 current。进入活动压缩后由压缩方持有会话并执行自己的复核、迁移、切回、错误落盘和原账号受保护续跑。到点传 `{ due }`，立即传 `{ target }`，都必须等待完整结果。不能再调用一次普通重试。活动压缩忽略 retry.cancel，停止压缩走压缩方的 interrupt。

### 普通到期重试与 d1C 的交接

- `resetActions.ts:96–98,167–169,188–204,291–339` 只为普通到期重试提供可选的包裹入口。保留 d1C 的 `capturePoll` 和原始发送函数，不在消费者引用并行宿主实现。记录里的 account 表示限流时的始发账号。普通重试按本轮捕获的绑定重新核验，既不改写旧 account，也不要求其永远等于当前账号。手动借号和 compact、handoff、switch 保留原账号检查。手动 retry.now 仍走原路径。
- 轮询查目录前取得 `initial`，经 `actions.executeRetry(id, expected, cwd, initial)` 原样传递。入口先对照完整 stop 和 initial，后续复核同时检查该捕获、实例、末轮、绑定、忙态及 stop。登录或探测暂时不可用时保留排期。权威 unknown 在写中断前和标未读前均须复核。
- `retryOriginal` 第四参 beforeRetrying 只保护 waiting 阶段，第五参 initial 是原始绑定检查。前者在写入 retrying 后必然失效，不能把它当成 d1C 的 bound。宿主须在交给原有重试函数前调用 beforeRetrying，若宿主另有异步准备则在准备后再核验。d1C 生产适配必须传入 initial，独立测试允许不提供。示意中的 runExistingRetry 保留宿主接收者和原绑定校验。

```ts
const retryOriginal: ResetActionsOptions['retryOriginal'] = async (id, expected, cwd, beforeRetrying, initial) => {
  if (!initial || !beforeRetrying()) return
  return runExistingRetry(id, expected, cwd, initial)
}
```

- `host/mainRuntime.ts:155–186,205–242,282–307` 在查目录前捕获初始绑定和排期，冷会话取得句柄后再复核。已注入 `retryActions` 时，权威目录未就绪或暂不可用会延后，未知引擎交给 d2 复核。`retryPoller.ts:132–158` 在查找后仍缺目录时再询问宿主，确认当前排期仍有效才写 `gave_up`。写入 `retrying` 后，d1C 与宿主串行发送位置决定实际投递，普通拒绝仍沿用 d1B 的 stopped。本包只等待委托结束。
- 不把上述到点回调另接到 `consumers/main.ts:245–273` 的 retry(true) 特殊分支，该分支会清除未变化的 stop，可能误删暂缓的排期。现有 cancelRetry（229–233）仍保留动作和错误，未切换前行为不变。
- `runtime/index.ts:155–157,229–249` 的运行时可用性不能替代注册目录。宿主须区分未知 id 与登录、探测故障。账号投影、HTTP/WS、委派额度记账（旧 Manager 6313–6329）、生产发送和恢复启动顺序均未在本包改动。

## 到点交接配置 V3（DD 原始记录）

本节基于 `dd5eb326`，另增 `server/src/engine/consumers/resetActions.config.test.ts`。V3 独立包含配置守卫和内部交接结果修订，替代 V2 候选。以下接线约定供 iD2Join 使用，生产宿主尚未接入。

### 宿主投影与串行提交

1. `resetActions.ts:52–67,135–140,303–308` 在第一次读绑定时复制账号、目录、模型、力度和版本。宿主从同一条实时记录投影 `config.model`、`config.effort`、`revision: record.revision`，以及稳定的实例标识、末轮、账号和目录。公开 configure 可原地改写配置。跨过等待后，即使模型改回原值，版本不同也使旧请求失效。旧投影可以省略 revision，此时只能识别可见值变化，无法识别两次检查间改回原值。缺模型回退 sonnet，空力度和 medium 等效。
2. `resetActions.ts:188–218,355–377,385–427` 复核原 stop 全对象、同值重写、绑定、关闭和忙态。默认配置、偏好和每次同步校验之后都须确认来源仍有效。公开 open 必须有非空目录。本机会话的 /work 直接进入交接回调。只有兼容宿主省略 binding.cwd 且 stop.cwd 也缺失时才等待 findCwd。此时目录晚到、缺失或抛错都不得写旧结果。预撤排期通知中改配且没有调用宿主时，仅在记录仍归本轮所有时恢复完整 waiting。
3. 宿主在每次异步准备之后，进入实际改绑或发送的串行位置，紧贴副作用同步检查 `guard.current()`。检查与提交之间不能再等待。仅本次已切到指定目标时同步调用 `guard.rebound()`，确认后继续核目标配置和版本。同账号重复确认不能洗掉已观察到的失效。外部换号或删建必须令实例标识换代。宿主负责已发生的改绑及必要回滚，特殊动作继续要求始发账号。
4. `resetActions.ts:426–441` 将交付结果与配置复核分开。返回已受理时，仅按原归属清卡，回调自身推进模型或力度不会重排。取消、改期、同值重写、换代、关闭或忙态均不得被晚退覆盖。抛出三种临时码时按原归属恢复，其他异常和业务失败按原原因停止。

### iD2Join 如何返回交接结果

`resetActions.ts:15–16,89–92,421–441` 仅为内部 handoffSession 的失败结果增加可选 kind。validateChoice 仍同步，原 current、rebound 用法不变，无需新增提交方法。外部协议、共享类型、压缩、换号和普通重试均保持原样。

| 宿主观察 | 返回方式 | 原记录仍归本轮时的处理 |
| --- | --- | --- |
| 准备过程中配置已换版，实际提交前的守卫拒绝，确认尚未发生交付 | 直接返回 `{ ok: false, kind: 'superseded-before-delivery', error: '配置已经换版' }` | 恢复完整 waiting，下一轮重新捕获 |
| 回调返回成功 | `{ ok: true }` 表示已受理 | 清除原卡片，交接自己改配也不重复派发 |
| 常规失败、部分交付后失败或无法确认未交付 | `{ ok: false, error }`，保留真实原因，不加让出标记 | stopped，原因为“交接失败：原因”，下一轮不再派发 |
| 抛出 EngineFault 的 ENGINE_UNAVAILABLE、AUTH_REQUIRED、ACCOUNT_UNAVAILABLE | 保留原异常 | 按既有临时码规则恢复排期，其他异常走失败分支 |

回调返回失败时，消费者只在三个条件同时成立时恢复排期。宿主调用守卫时已因配置变化被拒，回调返回准确的让出标记，原记录和绑定仍归本轮。错误文本只供展示。不能在回调返回后再读一次守卫来推断交付状态。单有标记、只因忙态返回 false、未标记的“停止记录已变更”、其他 kind 都不能恢复。若预撤通知中配置已变化且尚未调用宿主，消费者自身确定未交付，按原规则复核归属后恢复。取消、改期、同值重写、删建或关闭时旧回调不得写回。

### V3 定向和内存变异

- `resetActions.config.test.ts:453–483` 先在原 V2 上用相同错误文案复现。普通拒绝、已部分交付才读守卫、交付前后均复核、旧回调附带其他 kind 共 4 项都在第 481 行失败。第一轮误留 waiting，三轮累计调用均为 1、2、2。部分交付的两项累计提交 1、2、2，另外两项为 0、1、1。
- V3 上述 4 项均逐轮核对完整 stopped、原文“交接失败：停止记录已变更”和累计调用 1、1、1。部分交付的两项累计提交 1、1、1，另外两项 0、0、0。第 485–512 行用不同文案验证明确让出，三轮累计提交 0、1、1，第二轮使用 two/high。未复核、复核仍有效、仅忙态拒绝三个对照均为 0、0、0。第 267–288 行旧回调自行改配成功仍为 1、1、1。
- 指定 Node 24.22.3、Vitest 2.1.9，隔离 HOME、COSYEE_HOME、COSYEE_PORT=0，单 worker，禁用项目 setup、缓存和监听。用 `node.exe --input-type=module -` 调用 `startVitest`，仅加载上述配置测试。每项独立文件 SQLite，真实 RuntimeRegistry、公开 open/configure、StopStore 和 RetryPoller，模拟驱动和交接。V3 定向 67/67 通过。未运行全量、tsc 或性能测试。
- 13 个产品单点变异均通过 Vite 前置加载，仅改变内存中指定位置。25 项业务断言按预期失败，撤销每项变异、核对逐字原文和 SHA256，再卸载产品插件按原筛选复跑，25/25 通过。各测试的库文件及附属路径预先登记，磁盘产品和测试源码不变。原 C41 补丁和测试沿用前次结果，本轮未改动。
- 产品 SHA256 为 `74ad2eef3d56656e5b65438b39fc355d74051e435aa85e709864123cdc4bea8e`，配置测试为 `0b47113b01d74dcee1d1f5a20f0577f644d4afbc3508c0e4ea23afa764d2d7e3`。

<details>
<summary>V3 的单点变异与预期断言</summary>

| 编号 | 源码行 | 变异后的业务结果 | 断言行 | 例数 | 变体 SHA256 前 12 位 |
| --- | --- | --- | --- | --- | --- |
| V3-01 | 437 | 恢复按文案让出，四种旧失败均重排 | 481 | 4 | `b0c7bd72d3db` |
| V3-02 | 437 | 其他标记被当作让出 | 481 | 1 | `9c4b6bf77a57` |
| V3-03 | 437 | 未核验、复核有效、仅忙态三种情况误重排 | 508 | 3 | `b833d81e0e2a` |
| V3-04 | 437 | 返回后补读守卫误作提交前拒绝 | 508 | 1 | `69c77863e2dd` |
| V3-05 | 437 | 不同文案的真实让出丢排期 | 508 | 1 | `269e8c7bfca7` |
| V3-06 | 437 | 让出后预撤未恢复 | 261 | 1 | `9dcb97419e75` |
| V3-07 | 423 | 用配置守卫收尾导致无法恢复 | 508 | 1 | `3c12e9663527` |
| V3-08 | 423 | 让出覆盖取消、改期、同值重写、重建或关闭 | 424 | 5 | `4c06ca6cdb6d` |
| V3-09 | 438 | 部分交付失败未写入原原因 | 481 | 1 | `08581a269ffc` |
| V3-10 | 440 | 旧回调成功改配后重放 | 281 | 1 | `920465cc82bb` |
| V3-11 | 440 | 复核已失效压过成功信号 | 360 | 1 | `43dca746171d` |
| V3-12 | 432 | 同文案普通异常和 INTERNAL 误重排 | 360 | 2 | `8a3537c04cc1` |
| V3-13 | 432 | 配置拒绝干扰原三种临时码 | 360 | 3 | `f22a940dd958` |

</details>

### 旧版对照记录（截至 V2）

以下行号、哈希和变异结果均对应以前的版本。表中的修订版指 V2。V2 用配置拒绝和返回的中文文案判定未交付，已由 V3 替换。历史结果与 V3 分开计数。

当时使用副本内 Node 24.22.3、Vitest 2.1.9，单 worker，独立 HOME 和 COSYEE_HOME，COSYEE_PORT=0。通过 `node.exe --input-type=module -` 调用 `startVitest`，关闭项目 setup、缓存与监听。每例独立文件 SQLite，真实 RuntimeRegistry、公开 open/configure、StopStore 和 RetryPoller，模拟驱动和交接回调。只省略兼容投影的目录，实际记录始终为 /work。未接生产宿主，未跑全量、tsc 或性能复验。

| 同一组定向断言 | 原版 | 已否决候选 | 修订版 |
| --- | --- | --- | --- |
| 配置 59 项 | 8 过、51 失败 | 50 过、9 失败 | 59 过 |
| C41 和目录边界 12 项 | 12 过 | 12 过 | 12 过 |
| 本机 /work，宿主等待中公开改配，三轮累计提交 | 旧值 1、1、1 | 新值 0、1、1 | 新值 0、1、1 |
| 兼容空投影，查目录期间公开改配 | 仍校验并提交旧值，清卡 | 保留原排期 | 保留原排期 |
| 旧回调成功后自身改配，两种目录投影的三轮累计提交 | 1、1、1 | 1、2、2 | 1、1、1 |

- `resetActions.config.test.ts:31–126,234–313` 同一对象由 one/null 改为 two/high，revision 由 0 到 1，旧整理值为 one/medium。另验单独改模型、力度和改回原值。第 261、281 行同时锁定三轮累计提交、首次停止记录与选择。失败数反映断言覆盖面。
- 第 129–232、315–393 行覆盖目录异常、原地改值、偏好、预撤通知、主动让出、同文案抛错、目标确认与成功推进。第 395–451 行复核晚退失去归属时记录及写入次数。另选原 `resetActions.test.ts` 受影响用例 21 项，修订版 21/21 通过。
- 同一 Vite 前置插件只对产品绝对路径作内存替换。每次只改一个指定位置，单测实际触发指定行的 AssertionError，反向还原文本并核 SHA256，卸下产品插件后按相同筛选复跑。下表 47 项全部命中，复跑 47/47 通过。数据库叶名在测试加载时单独预登记。历史 173 项、25 项与本次分开计数。
- C41 保留原始替换口径和原版变体 `CBD7F5DBDCF93901B52CA6DBDE8BB0402A7489D8BCC42E16445FECAEEE9DC9C7`。修订版相同单点替换的变体为 `7959b75b444a0f344554d55971a8e6367bf24193cecb65ca44cad0f6d0511805`。仅两个 INTERNAL 在第 84 行失败，均误留 waiting、第二轮再次调用，其他 8 项过，恢复后 10/10 过。

| 校验对象 | SHA256 |
| --- | --- |
| 原版 | `3821bfbcb822244d778c9ae10aac338d99b799d9b2a8d1a3ebb3d6370b454907` |
| 已否决候选 | `7e941913f3fe1a6b554e0feb0b8b6e8429a348a19ceee61c681a3c1aa60d7d53` |
| 修订版 | `4aa8220ae2eb8978b90419584867cf3e5834d12702d669b4c487cb90c7ddb3e2` |
| 配置测试 | `2c147ba8314fb7a29dc31f8b641398c6bd851708966b81ee6916e8e1666d6fd1` |
| C41 测试 | `f5918082c87a92a8bd4d1fdff7a56e19a073c0d2a7489f5bd0757aec2f85d81a` |

<details>
<summary>V2 单点变异与配置测试断言行</summary>

| 编号 | 源码行 | 放宽或破坏判断后的可见结果 | 断言行 | 变体 SHA256 前 12 位 |
| --- | --- | --- | --- | --- |
| R01 | 326 | 捕获过晚误取默认配置 | 165 | `0d97a9c32190` |
| R02 | 391 | 改回原值误放行 | 119 | `e0d4e89ce1f5` |
| R03 | 391 | 同步改模型误调交接 | 227 | `174860fcf8b5` |
| R04 | 392 | 未投影版本漏检力度 | 179 | `5a734677daec` |
| R05 | 392 | 空力度和 medium 不等效 | 184 | `77fb4ecddb55` |
| R06 | 388 | 同账号 rebound 洗掉拒绝 | 329 | `663a82a4f216` |
| R07 | 390 | 合法改绑被拒 | 387 | `a79710ee1222` |
| R08 | 200 | 复核接纳改回的版本 | 304 | `55cbdabbe851` |
| R09 | 206 | 宿主 current 错放 | 261 | `dfe09712fdb2` |
| R10 | 208 | rebound 跳过配置 | 329 | `fc4fa569933e` |
| R11 | 209 | 归属未跟随目标 | 387 | `bb11909d1072` |
| R12 | 395 | 准备跳过配置复核 | 99 | `f02250a6b4a0` |
| R13 | 398 | 引擎检查后误入默认配置 | 165 | `2fc29a223b62` |
| R14 | 357 | 默认配置后误读偏好 | 166 | `661754993ef0` |
| R15 | 364 | 偏好后误校验 | 167 | `c5db37e4da59` |
| R16 | 371 | 整理偏好后误验目标 | 206 | `d0af159abc79` |
| R17 | 371 | 目标偏好后误查目录 | 207 | `70d24ccae717` |
| R18 | 407 | 目录晚到仍验旧选择 | 99 | `9a7e1aae8169` |
| R19 | 407 | 目录缺失误落库 | 139 | `68e659b3edfd` |
| R20 | 397 | 查目录抛错误落库 | 139 | `5482b5fb5950` |
| R21 | 414 | 校验异常误落库 | 208 | `56d15701130a` |
| R22 | 415 | 校验拒绝误落库 | 208 | `30ec5e69d15a` |
| R23 | 416 | 整理终验后误验目标 | 206 | `d2d88bc994e4` |
| R24 | 416 | 目标终验后误预撤 | 208 | `07e1ea7d0e21` |
| R25 | 424 | 提交点漏检 ABA | 304 | `ee1fea578fcd` |
| R26 | 425 | 预撤换版仍调回调 | 227 | `642b44abec63` |
| R27 | 425 | 预撤换版未恢复 | 228 | `f1c7c8ddf4ef` |
| R28 | 421 | 让出覆盖新排期 | 424 | `6a5ee77d0138` |
| R29 | 435 | 同文案未拒绝误重排 | 360 | `95d227c93d4d` |
| R30 | 435 | 业务拒绝误判让出 | 360 | `8c41ddbb2311` |
| R31 | 435 | 主动让出未恢复 | 261 | `27aad03b7cff` |
| R32 | 438 | 成功后未清卡 | 281 | `eb9ad8e973f4` |
| R33 | 438 | 旧回调成功后重复提交 | 281 | `cc29eb83528d` |
| R34 | 438 | 成功误清新排期 | 424 | `3c9770779e83` |
| R35 | 430 | 临时码丢失 waiting | 360 | `42c8d4bbe65f` |
| R36 | 431 | 同文案 INTERNAL 误让出 | 360 | `4fe2e01abe8d` |
| R37 | 431 | 普通异常未落失败 | 360 | `e707f15cf808` |
| R38 | 436 | 业务拒绝未落失败 | 360 | `149dc566ff16` |
| R39 | 195 | 用户取消后重排 | 424 | `9f72f8282f0d` |
| R40 | 195 | 同值重写后重排 | 424 | `03be3410bbd2` |
| R41 | 197 | 删建换代后重排 | 424 | `052578241dd1` |
| R42 | 197 | 换回合误清卡 | 450 | `0472cfffc577` |
| R43 | 197 | 换目录误清卡 | 450 | `bde9fbdbfb1b` |
| R44 | 199 | 未确认换号误清卡 | 450 | `f6c4a9c9038a` |
| R45 | 199 | 临时码覆盖新排期 | 424 | `3f27b8e05504` |
| R46 | 195 | 忙态误清卡 | 450 | `13dd3e6525d4` |
| R47 | 379 | 失败覆盖同值重写 | 424 | `50f4253c297c` |

</details>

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

## 轮询并发和账号错误补验（P1、C41 的 DD 原始记录）

基于 `dd5eb326`，只增加 `server/src/engine/consumers/resetActions.pollBoundary.test.ts`。每例使用独立文件 SQLite、真实 `StopStore`、`ResetActions` 和 `RetryPoller`。禁用定时注册，手动调用 `tick()`。操作回调和普通发送由测试替身记录，未接生产宿主。

### 压缩挂起时的轮询

`retryPoller.ts:77–95` 对借号压缩保留会话占用，继续扫描其它会话。交接和换号仍按顺序等待。测试第 104–151 行将阻塞会话排在 `same` 前面，第一次观察后才加入 `next`。只有动作回调等闸门，其余回调同步完成或返回已兑现的 Promise。每次发起轮询后用 `setImmediate` 等本轮微任务完成，闸门保持关闭，直接比较两份快照。

| 挂起的动作 | 首次观察已发送 | 再发起一轮后累计发送 | 两次观察累计扫描次数 | 两次观察已结束的轮询次数 |
| --- | --- | --- | --- | --- |
| compact | same | same、next | 1、2 | 1、2 |
| handoff 或 switch | 无 | 无 | 1、1 | 0、1 |

交接或换号占用轮询时，第二次调用直接返回。放行后首轮发送 `same`，再调一轮才发送 `next`。压缩在途期间只分派一次。第 54–77 行在创建任务时立即用 `Promise.allSettled` 观察可能的拒绝，在收尾时检查拒绝和 `onError`。第 132 行在放行前断言。第 139–145 行的 `finally` 无条件放行、收齐任务并核对动作进入和退出各一次、两次轮询均结束、阻塞记录已清除。没有全局拒绝处理器或超时竞速。

### 交接和换号的账号错误

`resetActions.ts:126–129` 的临时码为 `ENGINE_UNAVAILABLE`、`AUTH_REQUIRED`、`ACCOUNT_UNAVAILABLE`。第 81–99 行仅让 `handoffSession` 或 `switchSessionAccount` 抛出 `ACCOUNT_NOT_FOUND`。两轮读取的完整记录均为 `stopped`，原因分别为「交接失败：账号不存在」和「切换账号失败：账号不存在」。两轮累计回调次数均为 1，没有其它动作或普通发送。此处不推定账号目录查询或登录探测的处理方式。

### 新增定向及单点变异

Node 24.22.3 和 Vitest 2.1.9，仅用 `startVitest` 运行上述新文件，单 worker，关闭项目配置、缓存和监听。Vite 在内存还原 DD 源码并分配预登记库名。5 项通过。每个变体仅替换一处产品原文，在同一筛选下撤销变体复跑，逐次比对原文和 SHA256。

| 变体 | 变更位置及内容 | 释放前观察或两轮记录 | 唯一失败位置 | 复原通过 |
| --- | --- | --- | --- | --- |
| P1 | `retryPoller.ts:90` 所有动作均等待 | 两次均无发送，累计只扫描一次 | 132 | 1 |
| P1-H | 同行额外放开 handoff | 提前发送 same、next | 132 | 1 |
| P1-S | 同行额外放开 switch | 提前发送 same、next | 132 | 1 |
| P1-D | 第 85 行去掉在途会话检查 | 第二次观察有两次 compact 分派，动作仅进入一次 | 132 | 1 |
| C41-N | `resetActions.ts:128` 用 ACCOUNT_NOT_FOUND 替换 ACCOUNT_UNAVAILABLE | 两动作均保留 waiting，累计调用 1、2 次 | 96 | 2 |
| C41 | 第 127–128 行将全部 EngineFault 判为临时 | 同上 | 96 | 2 |

6 个变体共 8 次业务断言失败，放行收尾无失败，未捕获错误为 0。撤销后 8 项均通过。P1 的变体 SHA256 为 `0bd09df6200d015874d4b4edf36aef503590515b3657939fe42c72e7d3d56110`，C41 与原验收变体 `cbd7f5dbdcf93901b52ca6dbde8bb0402a7489d8bcc42e16445fecaeee9dc9c7` 一致。本批未重跑既有测试、全量或类型检查。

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

## 手动压缩入口与交接改绑（待独立复验）

`resetActions.ts:284–298,314–335` 的 `retryCompact` 在首次检查暂停前调用 `StopStore.pin`，将 `entry.current` 传给 `run`。`watch` 接管后、进入压缩回调前同步释放，早退和异常由 `finally` 释放。`paused`、`isQuotaCompactActive`、`idle` 或 `binding` 同步删建同值记录时，只有新调用可压缩。等待期间的同值重写仍由 `watch` 拦截。宿主未约定在读取绑定时同步改变忙态。

`rebound()` 只确认本次目标绑定。交付和必要回滚仍由宿主负责。公开切到 b 后，配置守卫拒绝且宿主明确未交付，或抛出三种临时码时，仍有归属才能恢复 a 的原排期。b 不发送，切回 a 后轮询只交接一次。若回调先自行切回 a，旧守卫失效，保留预撤状态。未增加反向通知。

### 验证范围与读次数

- DD 的 V3 配置测试为 67 项。此前合入轮询和可用性保护后三文件通过 84 + 12 + 7 = 103 项，67 项已包含在配置测试的 84 项中。
- `resetActions.config.test.ts:688–862` 新增 15 项，含改绑 5 项、同步同值重建 4 项、早退或异常 5 项、等待中重写与点读 1 项。原版 5 过 10 败。修订后从该文件收集的 99 项中选择新增 15 项和原有的关联 10 项，分别通过 15/15、10/10。三文件当前预期 99 + 12 + 7 = 118 项，完整集合留待正式窗口覆盖。
- 在内存中逐一撤掉入口凭证、跳过代次检查、提前释放、漏掉早退释放、延迟接管释放、漏掉接管释放、增加一次点读。7 处变异分别触发 5、4、4、5、1、1、1 个业务断言失败，合计 21 项。每处恢复原文后复跑同一筛选，21 项通过，源码和测试 SHA256 不变。
- 文件 SQLite 实测首次让出前的 `StopStore.get` 调用次数，撤入口与修订版为 3 → 3，额外读取变异为 4，恢复后为 3。未追踪底层 SQL，未测耗时。
