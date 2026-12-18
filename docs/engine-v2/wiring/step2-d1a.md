# P1-d1A 停止状态落盘与主会话重启恢复

本包提供可注入模块。生产入口仍由旧管理器负责，最终在 `host/assemble.ts` 统一切换。

## 装配与停机

1. 建立本机 RuntimeRegistry，注册适配器和账号服务。等工作区、绑定、配置和数据库可用。切换包如需迁移，先写入有效会话，再用 `importLegacyStops(state.stops)` 清洗，逐条 `registry.store.writeStop(id, info, now())`。导入函数只返回按 id 索引的新对象，不读文件，不改输入，不提前转换 retrying。
2. 每库只建一个 `new StopStore(registry.store, { now, onChange })`。构造时对没有有效 quotaCompact 的 retrying 执行一次事务，改回 waiting。retryAt 毫秒值与 resetsAt 秒值乘 1000 加 60 秒取较晚者。过期排期保留，两项皆缺才用 now + 60 秒。启动改写不广播，初始列表用 `list()`。
3. `new MainSessions(registry, optionsFor, stops)` 只为本机 chat 注入共享库。直接构造 MainSession 可传 `options.stops`。共享库优先，未注入时沿用 loadStop/saveStop。单会话按 id 订阅，detach 解绑。全局 `onChange((id, info) => …)` 可更新侧栏。收到 session.removed 时释放对应观察者，删除事务本身不经 StopStore 通知。
4. 对照旧 `claude/manager.ts` 第 1054–1067 行，旧队列清洗由 inputs 交付凭据承担。先让 d2 恢复额度压缩，再启动 d1B/d1C 重试轮询，随后 `recovery.start()` 登记续接，最后按 sessions 主键清除孤立 stop。每个实例 start 幂等。初始扫描应在开放外部投递前完成。
5. 对照旧停机第 6498–6529 行，先停止接收投递和重试轮询，`await recovery.dispose()` 注销所有未触发任务并等在途校验和投递退出，再 `await mains.dispose()`、解除外部订阅，最后 `await registry.dispose()` 关闭驱动和数据库。若进程在此期间终止，未开下一轮的标记仍在库中。

装配示意如下，宿主提供下列回调。

```ts
const stops = new StopStore(registry.store, { now, onChange })
const mains = new MainSessions(registry, optionsFor, stops)
const recovery = new Recovery({
  store: registry.store, stops, now, markUnread, canResume, schedule,
  async resume(id) {
    await mains.resume(id)
    return registry.session(id)
  },
})
```

- `canResume(record)` 检查 cwd 在宿主可用、所需外部配置齐全。模块先检查 cwd、model 和账号编号。mains.resume 校验绑定、账号并接上观察者，返回同一注册中心的本机句柄供投递。
- `schedule(id, delay, run)` 用宿主调度器登记独立的一次性任务，返回注销函数。运行时等待 run 的 Promise、报告异常并在 finally 注销。首个延迟 0，`staggerMs` 默认 1000。只调度本机 chat，跳过待答请求，waiting、retrying、compacting 或 quotaCompact 留给轮询和 d2。交给轮询或压缩后消费旧中断标记，避免用户取消后再次重启误投。投递前复查旧回合、请求、stop 和停机状态。
- d1C 将 StopStore.list 的 `{ sessionId, info }` 映射成轮询器的 `{ sessionId, stop }`。get 和 list 返回副本，异步操作后按内容核对。写 retrying 失败直接拒绝本次重试，保留原排期。
- 无法续接时用同一事务保存 interrupted/stopped 并消费原标记，再调用 markUnread。写入失败会回滚，调度任务拒绝，保留原标记。StopStore 的直接写调用同步抛错，未提交不发变更。MainSession 的事件写失败经 onError（缺省 console.error）和 error 帧报告，保留原镜像并继续观察。

## SQLite 与交付边界

- 新表 `stops(session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)` 保存不透明 JSON 和毫秒时间。建表采用 IF NOT EXISTS。remove 在删除 sessions 的同一事务内清理 stop、inflight 和原有附属记录。
- 新表 `inflight(s TEXT PRIMARY KEY, t TEXT NOT NULL, tool INTEGER NOT NULL DEFAULT 0)` 每会话最多一行。首次建表事务通过 ordered_turns 索引取各会话最后一轮，仅回填没有 endedAt 的回合。旧库已结束的 interrupted 无法安全追溯来源，保守跳过。后续启动遍历标记与停止记录，无需回放历史。
- 开轮在原交付事务内替换标记，结束时删除。宿主 shutdown 或显式 close 打断并得到 interrupted 时保留该行。手动 interrupt、内部换号停机、正常完成不据此恢复。请求仍按契约关闭当前实例，磁盘待答快照在重开时标为 stale。fork 不复制标记，rewind 删除已截断回合的标记。
- 冷启动没有新投递时，Recovery 仍跳过待答会话。新消息的 `turn.start` 必须由 message 触发且 turnId 匹配 pending。Session 先计算保留的真实请求和被取代的 stale。在同一事务内执行 `store.start`、保存候选快照、登记续接提示、确认交付并写用户帧。提交成功后才更新原 record，依次发布 `request.closed`、`turn.start`、队列变化及用户消息，最后派发整批宿主通知。显式 close 后复用原句柄时，内存已空也要清旧盘。仅有真实待答时不增加写入。
- 普通发送用 cancelled，客户端即使构造 `reply-<id>` 和 `meta.requestId` 也不会获得 answered。只有直接调用 `reply` 才把答复目标随 pending 传给开轮事务，对该请求只发一次 answered。编号已占用时返回 invalid 并保留旧请求。驱动已接收但未开轮就退出时，exit 补开轮也走此路径。拒收、回执不匹配、自主回合和开轮写入失败都不能撤掉旧卡片。
- 冷库实测中，列表项为 exited，首次取句柄为 idle，同实例 close 后句柄为 exited。两者直接 send 都能拉起驱动，无需预热。恢复走本机 Session.resumeInterrupted，在串行控制命令内拉起驱动，避免 warm 提前抽走排队输入。
- inputs.item 为 NULL 代表已交付或撤回，只留 messageId 去重。原非空输入按 rowid 排序，与一条系统提示组成同一轮。turn.start 事务同时登记提示、确认全部交付、写入用户帧，拒收不会留下额外提示。保证以 runtime 的交付回执为界，外部驱动已产生副作用但宿主尚未提交回执时，无法由本地 SQLite 保证外部副作用恰好一次。
- 恢复批次在 prompt 已接收、尚未收到开轮事件时仍属 pending。批次内的输入不能撤回或强行提前投递，`unqueue` 返回 false，`sendNow` 报 INVALID_ARGUMENT。

## 行为差异与后续分工

| 项目 | 旧管理器 | 新模块 |
| --- | --- | --- |
| 停止分类 | classifyStop 按提示事件和文本正则分类 | 沿用 main.stopInfo 的错误码和 retryable。EGRESS_BLOCKED、TRANSPORT_LOST 等归 fatal，即使文本匹配网络异常 |
| 续接文案 | inflight phase 区分工具执行中 | phase 有 toolUseId 或明确为 tool-running 时提示先核实，缺少可判定阶段用通用文案。仅工具状态切换写库 |
| 队列 | 拼接 pending/held 文本 | 逐条保留 id、来源、附件和元数据，同一 prompt 交付。尚未开轮的纯排队会话不属于本包候选 |
| 幽灵清理 | 在文件系统核对历史、草稿、回收站等 | 只清 stops 中不存在 sessions 行的项，需先完成迁移 |
| 失败 | 部分路径保留已有停止原因 | 符合恢复条件但无法投递时写 interrupted 并标未读，待重试或压缩记录不覆盖 |
| 旧提问 | `claude/runner.ts:2625,3237` 在中断、收尾时清提问 | 保留停机待答，匹配新投递才撤下被取代的 stale，继续保留真实待答 |

d1B 负责轮询、统一空闲判定和 Claude 空闲回收。d1C 接入 MainSession.retry 空闲判定、StopStore 与 poller、账号进程归零钩子。d2 负责 idleCompact、额度压缩状态机、held、retry.compact 和 retry-action，本包只校验并保留相关字段。e1 补帧，e2 做会话配置持久化。d1A 保留直接答复语义，排队答复沿用原流程，旧问答和计划续答的完整迁移留给 e3。旧 state.json / inflight.json 的读取、迁移与生产装配留给切换包。

## 529ee5fb 原验收记录

- runtime/store.test.ts 验证旧库补表、重开不重复回填、更新时间和删除事务回滚。runtime/session.test.ts 验证两种冷句柄直接发送。
- consumers/stops.test.ts 覆盖白名单、旧记录、重试排期和写失败。consumers/main.test.ts 覆盖共享订阅、三条清理路径、错误可见性和后续回合。
- consumers/recovery.test.ts 用 VACUUM INTO 截取活跃数据库模拟崩溃，并实际关库重开，覆盖队列、阶段、待答、错峰、取消、跳过、失败回滚和幽灵清理。

原验收在 server 下运行 `vitest run --no-cache src/engine/ --maxWorkers=4 --minWorkers=1`，75 个文件通过，1419 项通过、7 项跳过、0 项失败。跳过项分布在 conformance/capabilities（3）、conformance/skip-cleanup（2）、Claude（1）和 ACP（1）一致性测试。本包五个文件定向运行 69 项全部通过。`tsc -p tsconfig.json --pretty false` 退出码为 0。

通过 Vitest 的 Vite load 钩子逐项替换单个模块源码，各跑表中目标文件的全部测试。每项关闭独立测试上下文，恢复内存源码，复算内存与工作树 SHA256，均与改前相同。表中编号对应下方完整哈希，失败数仅统计断言失败。

| 编号 | 变异 | 目标测试 | 失败/总数 | 改前与恢复后 SHA256 |
| --- | --- | --- | --- | --- |
| M1 | 跳过 recoverRetrying | stops | 1/5 | S ✓ |
| M2 | 移除 onReset、onResetCompact、quotaCompact | stops | 4/5 | S ✓ |
| M3 | remove 不删 stop | store | 1/7 | D ✓ |
| M4 | 去掉 Recovery 两处请求检查 | recovery | 1/16 | R ✓ |
| M5 | 去掉 waiting 跳过条件 | recovery | 2/16 | R ✓ |
| M6 | 去掉 interrupted 写入 | recovery | 6/16 | R ✓ |
| M7 | dispose 不注销计时任务 | recovery | 2/16 | R ✓ |
| M8 | acknowledge 保留 item 导致已消费输入重投 | recovery | 1/16 | D ✓ |
| M9 | 宿主关闭时也删除标记 | recovery | 4/16 | T ✓ |
| M10 | rewind 不清 stop | main | 1/15 | M ✓ |

```text
S  consumers/stops.ts     e14e68c6ddece2b258ab6409a8597529a35b5a20142b822522fbcbe99b53166c
D  runtime/store.ts       706c8cd82819d4321668b849760dc5adb34aec675c5340cf9f93209f200f691f
R  consumers/recovery.ts  57d9a1d1d032d9a68b8be337ff3f5d343bf83fa8dcc79fe8c8ec2f28b79b2c0a
T  runtime/session.ts     0e7f52acb90321d753eaae16bef75bfcf1cc4f177879bf004236c364c398ecb4
M  consumers/main.ts      71efc0307967766cd2f43c3d368ff746aea62c66fd792114a6b8d519a114bc33
```

## Q7、V1、V9 首次复验（2026-12-18）

早期开发和定向复现以 `44655262` 为基线。以下是 `0c1cb116` 的原验收证据。该版本后来独立复验未通过，事务提交失败与两处漏测见文末。

改前先重现 Q7。普通消息缺少撤卡事件，另三例虽有新轮 inflight，Recovery 都因旧请求仍在而跳过。修复后按以下范围复验。

- Q7 用模拟驱动、真实 SQLite、MainSessions 和 Recovery。普通消息正常结束后重开不续跑。新轮运行中分别用 registry.dispose、session.close 关停，或在收尾前用 `VACUUM INTO` 取活跃库的独立副本。三者重开只调用一次 `resumeInterrupted(新 turnId, …)`，只有一条系统提示，完成后复扫不重投。副本模拟崩溃时点，未杀真实进程。保留 R112–128 无新消息不续跑的原测试。
- V1 旧库同时放入未结束、已结束、早轮未结束但末轮已结束的会话。只回填未结束的末轮，消费后重开不再补回。V9 由真实 Recovery 把 q1、q2 纳入批次，延迟模拟驱动的开轮回执，分别验证撤回和抢发被拒，最终队列为空，两条消息按序只交付一次。
- 在 server 下以 `vitest run --no-cache --maxWorkers=1 --minWorkers=1` 指定本包五文件，session 29、store 7、recovery 28、stops 5、main 17，共 86 项通过。另跑 d1C 的 host/mainRuntime，38 项通过。
- 2026-12-18 首次补测提交 `0c1cb116` 前，以 `19702781` 为基线，执行 `vitest run --root <根>/server --no-cache <根>/server/src/engine/ --maxWorkers=4 --minWorkers=1` 和 `tsc -p <根>/server/tsconfig.json --pretty false`。共享树首轮在服务重启前已见 11 项失败，未取到总数。重跑 1,642 过、7 跳、11 失败，全部失败来自 d1C 在制的未跟踪文件 `host/mainRuntime.retryRace.test.ts:113,157,184,224`，tsc 退出码 0。
- 用同一提交导出独立副本，仅叠加本包改动。依赖为独立物理副本，工作区包由导出目录复制，核对六个目标文件 SHA256 一致、无重解析点。相同命令在独立副本中 77 个文件全部通过，1,487 过、7 跳、0 失败，用时 67.43 秒，tsc 退出码 0。两次完整运行均为原验收记录中的 7 项跳过。

### 旧答复编号冲突

普通消息的 messageId 由客户端指定。`store.seen` 对仍在队列里的输入也返回 true，`submit` 此时返回 duplicate，驱动没有收到新答复。若继续执行原来的 answered 收尾，计划卡片会触发 `onApproved`。因此旧请求仍有效，但本次答复返回 `{ ok: false, reason: 'invalid' }`，保留原卡片、请求快照、排队输入和 inflight。

R251–262 验证旧提问编号冲突。R362–398 在计划待答时用普通 `send` 排入同编号消息，关库重开后通过卡片调用 approve。去掉 duplicate 分支时，驱动收到 0 条答复，却触发一次批准、一次 answered 并清空原请求。恢复后两例通过。正常批准仍只发一次 answered，再答返回 stale（S155–183）。R174–249 另验拒收和迟到回执。

在 server 下沿用上面的 Vitest 参数，指定 `src/engine/runtime/session.test.ts` 和 `src/engine/consumers/recovery.test.ts`，追加以下筛选条件可复跑 8 项。

```text
--testNamePattern '旧答复编号已被占用|旧计划答复遇到 duplicate|重开时答复一次|回执不匹配、尚未接收|只有不匹配的回执|直接答复旧提问|失联早于交付确认'
```

### 开轮成本

同机 Node 24.22.3、Vitest 2.1.9、文件 SQLite WAL。每个样本为独立冷会话，原有一轮中断和零或一个旧问题。驱动先接收，计时从匹配回执进入 Session 到同步事务完成，排除启动、建库和收尾。按 Store 实际执行的 SQL 语句计数，读写不含事务控制，不代表物理 I/O。目标为普通路径零新增读写，旧请求路径仅多一次快照写入，两者都不增加事务。

改前独跑 2 组预热、11 组计量，每组 160 次。普通和旧请求的组内 P50 中位数分别为 310.7 和 313.6 微秒，均为 1 读 7 写。为控制共享机负载波动，再用内存加载的同一基线源码与修复版交错正反序对照。独立运行 3 次，每次同样预热和计量，每种条件共 5280 个有效样本。下表单位为微秒，耗时为 33 组 P50 的中位数，配对差先在每组内相减再统计。

| 请求 | 每轮读、写（改前 → 改后） | 耗时（改前 → 改后） | 配对差中位数 | 配对差范围 |
| --- | --- | --- | --- | --- |
| 无 | 1、7 → 1、7 | 220.0 → 218.3 | +0.2 | −18.9 到 +15.8 |
| 一个 stale | 1、7 → 1、8 | 219.3 → 230.6 | +12.4 | −1.3 到 +33.9 |

各路径事务控制语句均为 6 条。普通路径差异落在波动内，旧提问路径增加关闭事件和一次同步写。未测真实模型、生产库、跨机和界面端到端时延。

### 隔离变异

每项用独立 Vitest 上下文，仅对源码绝对路径精确匹配一次 Vite load，在内存替换。表中 S、D、R 为下方测试文件及断言行号。15 项共触发 24 个预期 AssertionError，逐项关闭插件并重跑相同用例，26 次用例执行全部通过。每次关闭变异和正常重跑后逐文件复算 SHA256，均与变异前相同。

| 编号 | 内存变异 | 失败断言 | 失败/运行 | 变异 SHA256 前 12 位 | 源码前后 |
| --- | --- | --- | --- | --- | --- |
| Q7a | 移除冷启动清理 | R156 缺 cancelled 事件，R321 三种重开均未调用续接 | 4/4 | `aa3362c0f093` | S0 |
| Q7b | 不检查 stale | S240 真实提问 live 也被关闭 | 1/1 | `5303857d74e0` | S0 |
| Q7c | 调用 prompt 前就清理 | R201 普通发送和直接答复在拒收前均丢失旧请求 | 2/2 | `4f860c5b3191` | S0 |
| Q7d | 开轮不保存快照 | S241 旧计划和 live 同时落盘，S245 退出补开轮后旧计划仍在 | 2/2 | `7ac81d03222b` | S0 |
| Q7e | 允许自主回合清理 | S226 两条路径均提前丢掉旧计划 | 2/2 | `22572b1e978d` | S0 |
| Q7f | 移到 store.start 前清理 | S237 开轮写入失败后只剩 live | 1/1 | `577e3df7a7ad` | S0 |
| Q7g | 仅按 messageId 判答复 | R156 普通发送错发 answered | 1/1 | `ebea53741b60` | S0 |
| Q7h | 旧答复也发 cancelled | S179 唯一的 answered 变为 cancelled | 1/1 | `46ea8af9b9cc` | S0 |
| Q7i | 直接答复在 submit 后再次关闭 | R242 错误回执后提前关闭，R288 同编号新请求也被关闭 | 2/2 | `0d9cb17b6b80` | S0 |
| Q7j | 忽略同句柄内存已空的快照 | S196 磁盘仍有旧计划 | 1/1 | `29247757e4a9` | S0 |
| Q7k | 忽略答复编号冲突 | R258 重复输入返回成功，R396 未投递却批准并丢失旧计划 | 2/2 | `0a816a5935b7` | S0 |
| V1 | 去掉 endedAt 过滤 | D64 额外回填 done/finished 和 mixed/last | 1/1 | `42a874d45baa` | D0 |
| V9a | 只删 unqueue 的 submitting 检查 | R351 返回 true | 1/2 | `bb704de6b456` | S0 |
| V9b | 只删 sendNow 的 submitting 检查 | R352 返回 started，未报 INVALID_ARGUMENT | 1/2 | `7066cfaa8cff` | S0 |
| V9c | 同时删除两处检查 | R351 返回 true，R352 返回 started | 2/2 | `c7022bd034d1` | S0 |

以下 SHA256 同时对应变异前、恢复后、正常重跑后三次读数，路径相对 `server/src/engine/`。

```text
S0  runtime/session.ts          ec931fb2d8df5497d99af5809d07b094f1c18acbbe05fee989752316a55fce04
D0  runtime/store.ts            706c8cd82819d4321668b849760dc5adb34aec675c5340cf9f93209f200f691f
S   runtime/session.test.ts     fd78c1d7c76c7330c64d9df69a9c8632bd62f7d33a173208e66827cdb3fffb6e
D   runtime/store.test.ts       fabbbc3c4112595b210a910ef5035e29d2484300d11543b3f484e980a02ae527
R   consumers/recovery.test.ts  428ff2f339d1c41ef30b87fe26bf94be4b4719ed7c2a06bf897f24513f1d4cfd
```

## 2026-12-18 二修，旧请求与新开轮同步提交

### 失败边界

在含 d1C 换号修复的 `5a9f01f3` 隔离副本复现。以真实文件 SQLite 留下一张未答计划卡，重开后用 `MainSessions` 发 new-1。触发器只拒绝 sessions.data 中 requests 从非空变为空的 UPDATE。`fake-adapter.ts:116` 的 prompt 仍用 `void play`。旧实现返回 started，子进程捕获一次未处理拒绝，MainSession.onError 和宿主撤卡通知均为零。状态、重放、镜像和卡片已撤下旧计划，库中仍是旧请求、旧轮、旧 inflight 和待发 new-1。去掉触发器后 new-2 只排队，new-1 返回 duplicate。无故障对照通过，触发器场景有 14 个断言失败。

- `runtime/session.ts:217–271` 仅在匹配的消息要取代 stale 或清除显式关闭留下的旧快照时分两步提交和发布。错误发生在 `store.start` 本身时仍交由原调用者处理，可重报同一回执。后续保存、登记、确认、写帧或 COMMIT 失败时，原 record、请求和旧轮均不先变更，事件流不发布撤卡和开轮。普通路径仍走原事务。未调整全局事件流、Store 或公共契约。
- `session.ts:274–314,519–542,619–624` 匹配回执是实际受理的证据，失败后释放 pending，单独确认已接收的输入。系统提示补登记与确认共用事务。批次逐项确认，单项失败不拖累其他项。内存只撤下已接收的 ID，保留未交付队尾。发送返回 started 表示驱动已接收，不能据此推断开轮已经保存。直接批准在返回前已知提交失败时返回 invalid，保留原卡片，不触发批准回调。
- `session.ts:333–385,447–460,555–610,781–791` 故障代的无轮号帧不能落入旧轮或下一轮。只在该轮仍活动时请求中断，已有真实待答可继续答，原有后台任务可收尾。实际退出时释放账号占用并发 exited 状态，避免 closed 触发 MainSession 撤卡。下一次显式发送或 warm 先补确认、等旧驱动退出，然后再启动。保留 d1C 的串行控制、ready 复核和 resumeQueue 守卫。
- 写入持续失败时，未确认 ID 在内存中去重，自动投递暂停。检查并恢复库的可写性后，显式发送新消息或 warm 会补确认，关闭也会尝试补确认。故障轮不伪造用户帧、结束或用量。若驱动已产生外部副作用，而宿主在补确认前崩溃或存储一直不可写直到进程退出，冷启动无法从旧库证明这次交付，仍可能重投。不要重复发送已受理的原输入。
- 宿主 `onEvent` 收到固定文案的 warn notice 和 `status.error`，不带原始 SQL、路径、账号或输入正文。MainSession.onError 处理订阅自身异常。`consumers/bridge.ts:389–397,428–439` 已转发 status 的错误文案，notice 单独桥转 error 留给 e1。

### 定向证据

- `runtime/session.staleAtomic.test.ts`（T）用真实 Node 子进程分别验证正常、拒清快照、快照保存后拒写 frames、延迟外键在 COMMIT 才拒绝。四案未处理拒绝均为零。独立 SQLite 连接检查撤卡时可见的数据，宿主重入的 egress 排在原批次之后。另测已接受退出补开轮、迟报失败、旧代无轮号消息与用量、真实待答和后台、持续拒绝确认、批次部分可写、空批次及 pump 重入。子进程不继承 Vite 插件，变异选用同文件进程内的定向断言。
- `consumers/recovery.atomic.test.ts`（C）在同一 pending 批次分别保护第二条 q2 的撤回和抢发。真实 A 问题与 B 计划经冷启动后，批准 B 只令 B answered。普通消息仿冒编号与 meta 时两项均 cancelled。new-1 和 reply-B 故障后分别关库重开，旧请求及去重记录保留。新轮 new-2 运行中正常停机再开库，真实 Recovery 仅投递一次系统提示，完成后再开库没有新任务。
- 以 server 为根运行 `vitest run --no-cache --minWorkers=1 --maxWorkers=1`，逐个指定下列 13 个文件。共享树首轮 392/392。随后将真实待答与后台收尾的独立阻塞条件分开，并行 d1C 的 recoveredQueue 从 123 项增至 128 项。末轮 398/398，0 跳过，20.49 秒。末轮核对 HEAD 为 `3b4af180`，包含其他包在制改动。旧五文件 86 项，T 15 项、C 6 项，另六个定向集成文件 291 项。本阶段未跑 engine 全量或 server tsc。

```text
runtime/session.test.ts                   29
runtime/store.test.ts                      7
consumers/recovery.test.ts                28
consumers/stops.test.ts                    5
consumers/main.test.ts                    17
runtime/session.staleAtomic.test.ts       15
consumers/recovery.atomic.test.ts          6
runtime/session.resumeQueue.test.ts       24
host/mainRuntime.retryRace.test.ts        66
host/mainRuntime.retrySendFailure.test.ts  2
host/mainRuntime.test.ts                  38
host/recoveredQueue.test.ts              128
consumers/retryPoller.test.ts             33
```

### 二修配对测量

同机 Node 24.22.3、文件 SQLite WAL，隔离副本内使用 `5a9f01f3` 的 Store。原 Session 的 SHA256 为 `fd4c35551620f57944acce8fe5326e20de0bb8a3982bd7a2ed0707ef1eb1cae2`，二修版见下表后的清单。每个样本建立独立冷会话，含一轮停机中断和零或一个旧问题。模拟驱动接收后延迟回执，计时从发射匹配的 turn.start 至同步返回，排除建库、启动和收尾。每次独立进程先对四种条件各抽 4 次计数，恢复 SQLite 方法后再计时。语句数是执行次数，不代表物理 I/O。

同进程轮换两版和两种请求条件的先后顺序，3 个独立进程各预热 2 组、测 11 组，每组每种条件 160 次。共 33 组，每种条件 5,280 次。下表为组内分位数的中位数，单位为微秒。配对差按同组二修减原版后取中位数，括号内为最小和最大差值。

| 冷会话 | 每轮读 / 写 / 事务控制，前后相同 | P50 改前 → 二修 | P50 配对差 | P95 改前 → 二修 | P95 配对差 |
| --- | --- | --- | --- | --- | --- |
| 无旧请求 | 1 / 7 / 6 | 193.9 → 196.1 | −0.9（−12.7 至 +12.1） | 307.3 → 313.8 | +1.0（−39.8 至 +96.8） |
| 一个 stale | 1 / 8 / 6 | 203.3 → 205.5 | +1.3（−11.3 至 +15.6） | 327.4 → 329.8 | −4.0（−51.3 至 +92.9） |

普通路径零新增 SQL，stale 路径沿用一次快照写。各轮配对差有正有负，尾延迟波动较大，未见稳定的额外开销。没有测真实模型、真实引擎进程崩溃、物理磁盘故障、生产负载、跨机或 WSL。

### 二修隔离变异

仅在 `5a9f01f3` 的隔离副本叠加本包三个源码及测试文件。Vitest 2.1.9 / Vite load 精确匹配 `runtime/session.ts` 的绝对路径，单次只替换一处，检查命中数为 1。每项关闭插件后以相同用例重新启动无插件上下文。46 项变异触发 49 次预期 AssertionError，恢复后 50/50 通过，Vitest 未处理异常为 0。A16 首选场景先触发 EngineFault，不计捕获，换用延迟批次回执才以 busy 断言确认。同一语义在 `0c1cb116` 的 B1、B2 旧变体分别为 `c7da642aaa48`、`0df572ccef9e`。下表使用二修源码的变体哈希。T 和 C 同上，S 指未修改的 `runtime/session.test.ts`。

| 编号 | session.ts 行号与变异 | 失败断言 | 失败 / 运行 | 变体 SHA256 前 12 位 |
| --- | --- | --- | --- | --- |
| B1 | 667 恢复批次只查首项 | C53、54 q2 撤回返回 true，强发得到 started | 2/2 | `b2cf2ff15f43` |
| B2 | 242 有 replyTo 就记 answered | C113 批准 B 错将 A 也记为 answered | 1/2 | `9d3c5a34da86` |
| A01 | 249 保存前清 record | T226 写用户帧时 record 已空 | 1/1 | `96bef0d0624c` |
| A02 | 249 保存前撤卡 | T278 回滚仍发出 request.closed | 1/1 | `e01b2c275fcd` |
| A03 | 250 漏保存候选快照 | T227 另一连接仍读到旧请求 | 1/1 | `5392c7978ecc` |
| A04 | 261 不发关闭事件 | C112 第二次答复得到 invalid，预期 stale | 2/2 | `fb45f8b351ef` |
| A05 | 241 连真实请求一起关闭 | S240 live 被移除 | 1/1 | `61d51f8f4235` |
| A06 | 261 关闭列表执行两遍 | C113 两条关闭事件变成四条 | 2/2 | `38c833fdfe42` |
| A07 | 250 提前发布 turn.start | T226 写用户帧时新轮已可见 | 1/1 | `b4d0ff7f7d7b` |
| A08 | 244 绕过整批通知缓冲 | T229 重入时看不到开轮和完整队列 | 1/1 | `4c93a35dad44` |
| A09 | 256 吞掉 store.start 首步异常 | S236 原测试等不到首步异常 | 1/1 | `e9305013c478` |
| A10 | 253 仅写批次首条 | T374 历史缺少 q2 | 1/1 | `8a9fb21d7336` |
| A11 | 251 漏登记系统提示 | T390 正常续接查不到系统 ID | 1/1 | `77d96fe8e45f` |
| A12 | 287 漏确认已接收的普通输入 | T280 new-1 仍可从磁盘重投 | 1/1 | `bda6719692dd` |
| A13 | 282 失败后不补系统提示凭据 | T384 回滚后系统 ID 消失 | 1/1 | `58e2d6a69864` |
| A14 | 290 确认失败即停止遍历 | T383 q1 写入失败连带 q2 仍待发 | 1/1 | `d099877e3f23` |
| A15 | 300 故障时清空整条队列 | T371 未接收的 tail 消失 | 1/1 | `7ef78578b0be` |
| A16 | 296 失败后仍保留 pending | T378 延迟回执后 busy 仍为 true | 1/1 | `fab828e2deeb` |
| A17 | 309 不发 status.error | T275 状态缺少 INTERNAL | 1/1 | `a0d0b3c54feb` |
| A18 | 308 不发 warn notice | T276 宿主警告数 0 | 1/1 | `8373879827a4` |
| A19 | 377 放行孤儿用量 | T295 迟到 usage 推进旧轮事件序号 | 1/1 | `7e6304742d54` |
| A20 | 496 放行旧代回调 | T301 旧驱动的迟到帧改变新轮事件序号 | 1/1 | `cbf63617a03d` |
| A21 | 347 退出补开轮失败继续普通退出 | T275 错误变为 ENGINE_UNAVAILABLE | 1/1 | `db48f74c3233` |
| A22 | 312 不打断仍在等待的故障轮 | T279 中断次数 0 | 1/1 | `213f9684a244` |
| A23 | 312 对已结束的轮次也中断 | T416 额外中断一次 | 1/1 | `0764eec3c362` |
| A24 | 450 未确认就放行启动 | T328 新消息排队，预期拒绝 | 1/1 | `d76b518792f2` |
| A25 | 572 故障中放行 send(ready) | T326 到期投递遇到存储错误，应跳过 | 1/1 | `4b9a78db85cc` |
| A26 | 556 放行自动 pump | T484 提前调用了队尾 prompt | 1/1 | `f1d863f01c2b` |
| A27 | 606 放行 resumeInterrupted | T387 失败后再次出现忙态 | 1/1 | `b1d4996ba6cf` |
| A28 | 788 关闭时不重试确认 | T454 修复后仍无系统 ID | 1/1 | `182f403e7e8b` |
| A29 | 621 跳过内存去重 | T450 重复系统输入报存储失败 | 1/1 | `f79678ac092d` |
| A30 | 526 忽略匹配回执的接收证明 | T448 误报 TRANSPORT_LOST | 1/1 | `44131cb6ed57` |
| A31 | 716 提交失败仍认可计划批准 | C152 答复错误返回成功 | 1/1 | `2667dfff5cb6` |
| A32 | 452 忽略真实待答阻塞 | T430 新消息抢先启动 | 1/1 | `b21ef2420b42` |
| A33 | 452 忽略后台任务阻塞 | T430 新消息抢先启动 | 1/1 | `71689930ca01` |
| A34 | 257 回传异常原文 | C156 私密触发器标记出现在错误中 | 1/1 | `a2b6d2b4eefb` |
| A35 | 381 接收孤儿后台任务 | T421 后台列表多出 orphan | 1/1 | `fb1f41dae0bb` |
| A36 | 377 放行孤儿消息 | T278 消息流中出现孤儿输出 | 1/1 | `39726f2872f8` |
| A37 | 377 放行孤儿请求 | T278 多出孤儿待答 | 1/1 | `32ccfb6f03b6` |
| A38 | 349 故障代退出不清后台状态 | T273 已退出仍显示运行任务 | 1/1 | `17801f807892` |
| A39 | 253 全部写完但 COMMIT 前撤卡 | T422 延迟外键失败后旧计划消失 | 1/1 | `e27353a4592f` |
| A40 | 205 事务内不确认普通输入 | T227 另一连接仍读到待发 q1 | 1/1 | `e6036a6b066e` |
| A41 | 304 未从队列隐藏已受理项 | T321 q1 仍在可操作队列 | 1/1 | `97de8ca27f9a` |
| A42 | 725 丢弃真实答复的本地关闭事件 | T433 剩余 live 未移除 | 1/1 | `f0793b76acc3` |
| A43 | 262 发布时再次持久化 | T226 同一用户帧写了两次 | 1/1 | `c9929512adc1` |
| A44 | 377 放行故障代的 request.closed | T422 真实 live 被提前关闭 | 1/1 | `382ddf896121` |

每项在变异前、变异进程退出后、无插件复跑后对以下 12 个隔离路径及共享树对应的前三个路径逐文件计算 SHA256。每次三组读数相同，共 15 个路径，均相对 `server/src/engine/`。共享树并行修改的 Store 不在变异范围。

```text
runtime/session.ts                     da0957aad98e1f1a963051cd37fa38ed78cca0f81ac724b0f8289fc1ac3644b5
consumers/recovery.atomic.test.ts      2f0041abb94a268cc504dbc6a00ac7f0d613a9f471dc00342dff067ffc32ac61
runtime/session.staleAtomic.test.ts    8496adf20cb189869543c2a8c342fb738fa34f446b7f121cd37ba0cc34096063
runtime/events.ts                      b3a2621552e94c8c1a8f4ea79c9c88fc24a65d26e5a958d71957848bf7bfd40c
runtime/fake-adapter.ts                2cc63738e64da1b8965781309806294a4f1e714aa7949a275908302b9ee04388
runtime/store.ts                       e74cf73bc9a1c2ae5ee7488b2bd73774ec2c182b508a61f5180476bff5ccdb1c
consumers/recovery.ts                  57d9a1d1d032d9a68b8be337ff3f5d343bf83fa8dcc79fe8c8ec2f28b79b2c0a
consumers/main.ts                      92fea5d4ab5a85c5a5f0af8276a502d908792096b05785413a18c0a32b8d0639
consumers/cards.ts                     6ec2cfc55790b16f368e31ce127619da182b396ad1a6cdf4b9d3b6075d69ff8a
runtime/session.test.ts                fd78c1d7c76c7330c64d9df69a9c8632bd62f7d33a173208e66827cdb3fffb6e
runtime/session.resumeQueue.test.ts    6dbc98399d0c2d4c711d0fbf37048df678ab1d41922855d6e7f641c669e5f28f
consumers/recovery.test.ts             428ff2f339d1c41ef30b87fe26bf94be4b4719ed7c2a06bf897f24513f1d4cfd
```

### 2026-12-18 提交前自测（共享树 c49054b2）

在工作树根目录执行以下命令。并行包仍在开发，表中数字仅代表各次实跑的共享树。

```text
node F:/Cosyee-engine/node_modules/vitest/vitest.mjs run --root F:/Cosyee-engine/server --no-cache F:/Cosyee-engine/server/src/engine/ --maxWorkers=4 --minWorkers=1
node F:/Cosyee-engine/node_modules/typescript/bin/tsc -p F:/Cosyee-engine/server/tsconfig.json --pretty false
```

| 进程 | UTC 开始 | UTC 结束 | 结果 |
| --- | --- | --- | --- |
| engine 首轮 | 19:11:37.500 | 19:12:49.538 | 114 文件，2,615 过、7 跳、0 败 |
| server tsc 首轮 | 19:12:50.157 | 19:13:21.215 | 退出 2，仅 T250 的 TS2774 |
| server tsc 复跑 | 19:13:56.155 | 19:14:27.510 | 退出 0 |
| engine 复跑 | 19:14:28.559 | 19:16:01.015 | 114 文件，2,624 过、7 跳、0 败 |

两轮均为原有的 7 项跳过。T245 将旧驱动回调声明为初始化前允许 undefined，T267–292 仅在已启动驱动后调用。上面的变异表保留变异当时的哈希。仅修正 TypeScript 标注后，T 的 SHA256 为 `de453ff352f8f80b7db5e8250e575f30e1cf08a594a59a66d83993543595cb87`。同一 Vite 配置关闭 source map 后，修正前后生成的 JavaScript 逐字节一致，SHA256 均为 `4d850a0e6d56421faaa4a3d65bcf07c810c3066079df06b991f5389786579ae7`。
