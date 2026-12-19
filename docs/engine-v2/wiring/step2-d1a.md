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

## 三修候选 · 开轮回滚后待答的归属（2026-12-18）

`7e37db81` 二修的独立复验又发现同句柄跨实例串卡。本次以 `a084b0d75532173d4c3dc62a1a92f61c1f51a3ac` 为只读基线，在独立物理副本验证。以下行号指该副本。二修的自测、验收记录和原 A44 保护均保留。尚未合入共享树，未跑本轮 engine 全量或 server tsc。

### 复现与处理

- 新文件 `runtime/session.failedStartExit.test.ts`（下称 X）用文件 SQLite、RuntimeRegistry、MainSessions 和实际 fake 的 `prompt → void play`。每代用自己的请求集合校验 reply，未知编号返回 stale。X15–147 用延迟外键在最外层 COMMIT 拒绝 new-1，故障前有一张冷启动计划、一个可答的 live 和一个运行中的后台任务。
- 原版先 turn.end 再 crashed 后，new-2 已开轮，仍能在 state、主镜像、回放、卡片和库中看到非 stale 的 live。新驱动收到了旧卡答复并拒绝。首个复现有 6 个失败断言。扩展至最初 19 例后，17 例共 37 个业务断言失败，2 例对照通过。原 A44 变体 `382ddf896121` 在 T422 两例均误撤 live，卸载后 2/2。
- 初次只修退出标旧，补测又发现新实例可在开轮回执前报告同编号的新请求或撤卡。此时覆盖旧快照会让排队的旧答复落到新实例。再拒绝提交还曾触发 1 个未处理的 SQLite 拒绝。此现象单独记录，不作为变异命中。
- `session.ts:350–375,391–403` 先隔离退出代次。仍在场的原驱动可回答自己的真实提问。退出时仅将尚无终态的非 stale 请求标旧，已有旧计划和原 inflight 保持不变。已确认的关闭保留原原因、时间。单次快照保存成功后才更新 record、状态和重放，再通知宿主。保留 exited，避免 closed 先撤掉整组卡片。
- `session.ts:423–449,521–537,784–828,877–887` 故障期只认该代已有、未复用编号的真实待答。活动期有效关闭及时收口。turn.end 后仅有 cancelled 时，原卡可能仍可答（T417–433）。此时保留待答，结合实际答复、驱动明确返回 stale 或实例退出处理。已收到的确定结果优先，迟到拒绝不能撤掉已转旧的卡。旧后台允许收尾，不接纳新任务，终态不倒退。拒写时保留未改的快照和内存结果，发脱敏 status.error，普通发送、warm、答复或已退出后的关闭可补存。无额外等待循环。
- `session.ts:238–275,414–420,498–514,784–798` 孤儿轮复用编号后，后续同号关闭无法证明归属，旧卡不再转给该代。下一代在匹配回执前发同号请求时先暂存，新卡与开轮一起写入。成功后按旧卡关闭、开轮、交付、新请求的顺序发布。旧卡排队时绑定当时的请求对象和故障代。暂存期间若新卡撤销或该代退出，丢弃暂存。未修改正常 end、普通关闭顺序、pump、d1C 的 ready 和 resumeQueue、Store、公共契约或假驱动。
- X149–308 验证先结束、先退出、正常关闭、有效终态、可操作旧答复和迟到帧。X309–430 验证拒写、再回滚、实际关库重开、Recovery 跳过待答且仅续 new-2 一次。X431–555 覆盖启动和排队时同号、失效代复用、补存与防重答。X556 起覆盖多个真实待答、退出重入、拒写恢复和迟到结果。每次核对独立连接 SQL、record、状态、主镜像、卡片及重放。
- 仍有跨进程边界。数据库持续不可写直至退出，或已确认的输入、答复在补存前遇进程崩溃，内存中的去重或终态证据可能丢失。冷启动把盘上残留请求统一标旧，Recovery 遇待答不自动续跑，无法据此证明旧答复是否已生效。未测真实供应商、实际强杀、硬件故障、生产负载或 WSL。

### 定向与隔离变异

物理副本使用 Node 24.22.3、Vitest 2.1.9、Vite 5.4.21 和独立依赖。用 `startVitest('test', files, ...)` 指定下列 9 个文件，禁缓存、单 worker、单文件串行，沿用 isolate-home。165/165 通过，未处理错误 0。未改既有断言。

| 子目录 | 文件及通过数 |
| --- | --- |
| runtime | session.failedStartExit 34、session.staleAtomic 15、session 29、session.resumeQueue 24、store 7 |
| consumers | recovery.atomic 6、recovery 28、main 17、stops 5 |

只在 Vite load 钩子精确命中本副本的 `runtime/session.ts`，每次单点变异，卸载后启动干净上下文复跑相同筛选。下表 X 指新测试，T 指 session.staleAtomic，R 指 recovery，B 指 recovery.atomic，S 指 session。每行的断言位置均来自实际 AssertionError，故障及环境错误不计。
合计 48 项捕获、50 个红例、51 个断言，卸载后 50/50 通过，未处理错误为 0。表内行号为本轮变异替换起点和实际失败处。Q7、B1、B2、A44、C1 使用原测试。

| 项 | session.ts 行与单点改动 | 失败断言 | 红例/恢复通过 | 内存变体 SHA256 |
| --- | --- | --- | --- | --- |
| E01 | 396 退出遗漏真实待答转旧 | X161、X162 live 仍可路由，未发标旧事件 | 1/1 | `78783d4ab6f6e44d5845bb25ee816ba90153a24919ea7e7be3b82c6700025fb3` |
| E02 | 355 旧计划重复标旧 | X162 旧计划多一次 request | 1/1 | `4afd775ff5fed88e5cbf3353598e2d2090778a846e599675de9a5a0fc6f02d1c` |
| E03 | 355 仍在的其他待答也标旧 | X567 其他待答被标旧 | 1/1 | `e66a8997044f6f2870314f5e68b10b04e3a389a7df7cff2662a5ab783b17e844` |
| E04 | 362 跳过快照保存 | X107 SQL 与状态不同 | 1/1 | `914c1abf6d94fe7f3359b60254d1f3115d5fb91850bb37cdea011b51229f1d13` |
| E05 | 362 落盘前改 record | X674 写前 record 已变 | 1/1 | `73ee7f0935d4a458f786f05310563be5562afa4f6bbab335fc2f1f132957e4ad` |
| E06 | 362 先发布旧卡变更再保存 | X106 拒写后流与 record 不同 | 1/1 | `ae74efa94c0992ddec83cd9bd5a7438cc68b70db9ae2f666353564e3444ea1ad` |
| E07 | 368 保存后不更新 record | X106 record 未同步 | 1/1 | `0251dbb27b28f045d6ac5af1e2988848e3228875ab3b22d6fa00aeaa54082b5f` |
| E08 | 372 漏发标旧事件 | X106 流与 record 不同 | 1/1 | `d08ddcc87e3a5d639676ef1e0ecbf3805eb3687053b2d3bd4b4879f20db6352f` |
| E09 | 364 静默吞掉快照错误 | X324 缺少待答错误 | 1/1 | `57c727aa33b2d1e8a7116e4f3f6358f9134a1a84eaa06733d0aabce0cc64f707` |
| E10 | 363 泄露底层错误 | X325 事件出现 SQL 明文 | 1/1 | `e5332611d679bc91e08221ba4bc2b782a803e03f392c9e30ac2995c813c9f378` |
| E11 | 365 写失败后忘掉原答复 | X345 已答结果变为取消 | 1/1 | `3d68d0f1ffde5b0a9dde257a8a36fc406f931bd90d44e64c66cf3960e273e2b5` |
| E12 | 354 已收口项仍留在 SQL | X106 关卡后 record 残留 | 1/1 | `6d83c6ff0428729d61ff8728d764988e592a00b06c4af1bb5020e4607fcb8b13` |
| E13 | 371 不清已通知的关闭结果 | X620 重复写快照 | 1/1 | `e38a4cd7aaa5e9f64b5bcdea8b5a741b273c6e9f396fa5f88d8f3037e043ad4e` |
| E14 | 370 忽略原事件时间 | X563 终态时间不是 123 | 1/1 | `3d46548bca63bb7a9d6371270e5276b53d8df43401d4044435d88caf7ae1ceca` |
| E15 | 429 允许失效轮关闭旧计划 | X187 旧计划被撤 | 1/1 | `8294b2ec51b881562f6a06557c5c06783758ef4860f97e61aa63405ad72c2a92` |
| E16 | 429 允许无关编号关卡 | X187 无关编号产生关闭事件 | 1/1 | `92dddd88a97efd1cd060c9c9cfca3f1b510668844aec033224d73b2dce4a9f0e` |
| E17 | 433 同号孤儿关闭原 live | X286 原 live 消失 | 1/1 | `4edde211f6ec8c0e3e3069bfd3fed82329beeef508b03e41c1ddc56d6c8cdaca` |
| E18 | 433 写失败后覆盖首个已确认结果 | X345 已答被迟到取消覆盖 | 1/1 | `8712ec9a66a52977cd639c83e57bd95dcd2c29485a87a218524fcb933067a0eb` |
| E19 | 434 错误拖延有效取消 | X191 缺少真实 cancelled | 1/1 | `0d08516d13c39f53235eec22c01132d55de77406ef3c0e73903d7090ebf5c74b` |
| E20 | 434 结束后丢掉已答结果 | X238 答复返回前未收口 | 1/1 | `27dbb4a8025414028dc844a2ccfedcbaa4ee83b0e9fdddacfb932dc4bff3fc7d` |
| E21 | 444 忽略已存在的后台终态 | X569 后台终态丢失 | 1/1 | `d26986e8448b621c40b4bf38eabc6a2cde60a8b7bb55308ad9b79476e683cdbf` |
| E22 | 444 接受后台终态后再复活 | X569 后台被重新激活 | 1/1 | `0627d95e5b6ea57a50c3797b0dcbc9fe0752eff029ceef5bb2b2377eadcbe8e7` |
| E23 | 526 重启前跳过补存 | X330 新发送未报 INTERNAL | 1/1 | `c4583e1b7668977cf71a2f0969fda0b556bf05c9a33fd061525a08c465e05686` |
| E24 | 534 关闭故障代后跳过补存 | X588 旧代未补存却启动 | 1/1 | `cf0f217c69b935bee9493c967f362af04f9247815adf360462b29822e486ed54` |
| E25 | 882 close 不再补存已退出代 | X550 live 未标旧 | 1/1 | `26c47a547b26f5258513d569467305400be4db193143b3dbe54a89af2a1a7555` |
| E26 | 791 未补存即转交答复 | X331 补存失败未报 invalid | 1/1 | `03950a140b1f47c80b9a62d5587888dad329100d75bc0583af6445e17938df2a` |
| E27 | 794 把复用编号答复交给孤儿轮 | X508 答复被转给失效代 | 1/1 | `4840344e872349869919c74a5f802e5f488fc94c46bbe74ed566848db9cf0a0d` |
| E28 | 810 已确认失效仍当待答 | X255 缺少确认取消 | 1/1 | `9b2e93b52a8689e69dc36475dea24618f70d03df97d319a3a3788ff802e555aa` |
| E29 | 810 退出后的 stale 当撤卡 | X644 旧卡被误撤 | 1/1 | `29b34b3fb8aea95b8ef0f4bc6a5155e3e657315ace83fa745b523fa027aab0f8` |
| E30 | 810 同号复用后的 stale 当撤卡 | X644 同号卡被误撤 | 1/1 | `06a288ed0cca4367e27985b3ab51fe23714e76b2dabe58e7978f7cc702f57c7c` |
| E31 | 810 把 invalid 当作失效 | X521 invalid 后发生关卡 | 1/1 | `8160d6d0252cd41569b57de3be88320b71fdbc0207a90aba5fe1a0ffedf6d652` |
| E32 | 811 忽略没有事件的已答结果 | X639 已答结果丢失 | 1/1 | `daeb38955b9066691eda48d3ae4c1d6bbf3fa9f1ed46be7b99e803cdbbf5e01f` |
| E33 | 811 同步已答回执拒写后重复保存 | X613 重复写入 | 1/1 | `c516cc404fcb313b20e977d9a69de8aa16033ab350b2faa55d02e87bbfbbc538` |
| E34 | 812 同步关卡后又关闭一次 | X217 answered 重复 | 1/1 | `c4b9c2feb99e316f444fd1f239354b6b5c44a8147262249838679e16c8c4370b` |
| E35 | 813 失效确认后丢失取消原因 | X255 已确认取消原因丢失 | 1/1 | `8d754f0a59a33082c42e9e6f58f23545c6e02112b2b000b570ab9f897abadd67` |
| E36 | 790 未匹配同号卡就接受答复 | X450 新卡被旧答复命中 | 1/1 | `c8a1b36b7ef6e86d03493c3edce00873257d83dd97a83787e74252f116f56c66` |
| E37 | 790 排队跨代不校验失效记录 | X450 旧答复进入后续投递 | 1/1 | `4d5ab60661fd0a85e76d13056c12ee629129257ea09a1f45e8e6df784f157daa` |
| E38 | 506 新驱动启动时误关旧计划 | X452 提交前旧快照改变 | 1/1 | `b1a763311b67e7738fd8635171157fe0283534301feba07356ca95fda8950ee6` |
| E39 | 249 新同号卡未入开轮快照 | X106 新卡未入 record | 1/1 | `f283d868345892d896964c9f19d773e6c3adc63f537f90b6b457f422c6503002` |
| E40 | 273 开轮后未发布新同号卡 | X106 新卡未进流 | 1/1 | `48c18b2a7bdd377648182e0ec70ad2bae75e3a657d262d68b0dcf42257203bba` |
| E41 | 507 已取消的暂存卡重新出现 | X471 已取消新卡复活 | 1/1 | `b3e4a93848b615c2a856805b8681b32cafe6bd1d46686f731ebd2ac5039616d1` |
| E42 | 416 失效代暂存卡串入新代 | X462 跨代多关 | 1/1 | `9faf6c0f8ad85ce269d89dc1af57cbf72e5574145a602db54e1ecb0adec0e896` |
| E43 | 501 同号暂存被提前发布 | X450 旧答复命中新卡 | 1/1 | `cb4b016559329c0502332ce5c29d044353d07470c4255ed5cb0aea896fd1a8e2` |
| A44 | 424 放行所有旧代关闭帧 | T422、T422 原 live 被提前撤销 | 2/2 | `617b80ebf3f82641929bd0c5fd0bedfb275e00e322ed9f284188ce13bcb9ca3d` |
| B1 | 745 只保护批次首项 | B53、B54 q2 被撤或插队成功 | 2/2 | `5fa3cbf09988e5a2804f6e6b5fe80d2dd4e01ca27ebf6f46124bd5e6de90e2c5` |
| B2 | 251 只看是否存在 replyTo | B113 A 被误报 answered | 1/1 | `2846768a7e0f26cc4fe003232a4630ccacb7818ab805d82dfae40a80e1103d70` |
| Q7 | 271 匹配开轮漏关旧提问 | R288 旧提问未单次关闭 | 1/1 | `7212b1920784a09b60d9d20bb3483ed9a86a9e81935512248adc2695c4590c3d` |
| C1 | 245 显式关闭仅留磁盘的快照不清 | S196 仅存磁盘的旧请求残留 | 1/1 | `6ea7b98b34fad7729a42b29bb1dee35fbc6a89303162c0bfd2c144fdfc9a0e13` |

每次在变异前、红测后、卸载复跑前后逐文件比较，以下 14 份 SHA256 在全部检查点一致。路径从 `server/src/engine/` 起算，shared 从仓库根起算。

| 文件 | 变异前 = 红测后 = 恢复后 |
| --- | --- |
| `runtime/session.ts` | `95be3b9b07c7edc8c1a368f49a67c776c96ec57634887ce9524caeddccfb9c9b` |
| `runtime/session.test.ts` | `fd78c1d7c76c7330c64d9df69a9c8632bd62f7d33a173208e66827cdb3fffb6e` |
| `runtime/session.staleAtomic.test.ts` | `de453ff352f8f80b7db5e8250e575f30e1cf08a594a59a66d83993543595cb87` |
| `runtime/session.resumeQueue.test.ts` | `6dbc98399d0c2d4c711d0fbf37048df678ab1d41922855d6e7f641c669e5f28f` |
| `consumers/recovery.atomic.test.ts` | `2f0041abb94a268cc504dbc6a00ac7f0d613a9f471dc00342dff067ffc32ac61` |
| `consumers/recovery.test.ts` | `428ff2f339d1c41ef30b87fe26bf94be4b4719ed7c2a06bf897f24513f1d4cfd` |
| `consumers/main.test.ts` | `1bcb1dfe7538a6e8d64c838b8e72b09da73e8d45274505c586fc68ffb6267267` |
| `consumers/stops.test.ts` | `fc0ad9730f477cca93050d4ebb1418dfc134b641fbcfbc393129962ede9c145c` |
| `runtime/store.test.ts` | `fabbbc3c4112595b210a910ef5035e29d2484300d11543b3f484e980a02ae527` |
| `runtime/store.ts` | `e74cf73bc9a1c2ae5ee7488b2bd73774ec2c182b508a61f5180476bff5ccdb1c` |
| `runtime/events.ts` | `b3a2621552e94c8c1a8f4ea79c9c88fc24a65d26e5a958d71957848bf7bfd40c` |
| `runtime/fake-adapter.ts` | `2cc63738e64da1b8965781309806294a4f1e714aa7949a275908302b9ee04388` |
| `shared/src/engine/state.ts` | `9fd0799fec5bb7b0b64c9f71d41099e1cd240817e8b9888d2d3046c4427a30a0` |
| `runtime/session.failedStartExit.test.ts` | `a134d2d8bf4490e87ec7ee88c07784d7e3c4494a32e551f491e5442c6ce51364` |

### 开轮成本

同机 Node 24.22.3，文件 SQLite WAL，独立冷会话。取 `a084b0d7` 原件（SHA256 `da0957aad98e1f1a963051cd37fa38ed78cca0f81ac724b0f8289fc1ac3644b5`）和本轮候选以同一转译方式载入同一进程。模拟匹配回执，计从 turn.start 进入到同步返回，建库、启动和关闭均不计时。SQL 在计时外分别计 get/all/iterate、run、exec。目标为普通轮不增加 SQL，带一条旧请求的正常轮仍只多一次快照写。

正反顺序各 3 次单进程，每进程 3 个独立库，每库预热 2 组、计量 7 组，每组每条件 24 次交错配对。合计每条件 3,024 次，126 组。单位为微秒，分位数按向上取整的秩计算。

| 场景 | 读/写/事务控制，前后相同 | 合并样本 P50 前→后 | 合并样本 P95 前→后 | 各组配对差中位数 P50 / P95 |
| --- | --- | --- | --- | --- |
| 无旧请求 | 1/7/6 | 205.5→204.7 | 344.0→348.4 | +0.3 / −0.2 |
| 一个旧计划 | 1/8/6 | 217.1→217.9 | 368.4→378.7 | +0.6 / +8.1 |

两批次的基线耗时不同，未采集机器上其他进程的负载。普通 P95 配对差中位数正序 +12.5、反序 −7.6，带旧计划正序 +17.7、反序 +0.4。普通组间 P95 配对差范围 −6,720.3 至 +7,527.2，带旧计划 −326.3 至 +1,197.5。确认 SQL 未增加，尾延迟有波动，尚不能排除小幅回退。本轮没有测供应商调用耗时。

### 在线故障轮补测与 A44 冲突（2026-12-18，待核）

仅追加 X682–834，保留 X1–680、T 和产品代码。X 指 `runtime/session.failedStartExit.test.ts`，T 指 `runtime/session.staleAtomic.test.ts`。前表 X 的哈希对应追加前 34 例。候选仍基于 `a084b0d7`，尚未合入。

X687–761 从旧计划文件库冷启。每代驱动记录自己的请求，收到关闭即移除编号，未知编号的 reply 返回 stale。通过原 fake 的 prompt 和 play 开轮，包装 interrupt 控制关闭时点，独立 SQL 连接用延迟外键拒绝 new-1 的 COMMIT。X763–801 核实 main.send 返回 started、旧 inflight 不变、后台清空后仍由首代持有会话。X802–826 连续两次投递 new-2，核对去重、交付次数、开轮时的旧卡撤销、库与重放。测试在 new-2 发出前不主动关闭驱动。重开时运行时才退役旧代。

| 首代真实顺序 | 候选实测 |
| --- | --- |
| turn.start → 自动 interrupt 一次 → interrupted(live) → turn.end | 即时按原原因收口。直接续发，或先通过 cards.reply 得到 stale 再续发，均为 started、duplicate，未转交失效编号 |
| turn.start → 自动 interrupt 一次 → 手动 cancelled(live) → turn.end | 上述两条路径均通过，旧计划仍到新开轮提交后才关闭一次 |
| 中断后未关闭 live | 后台清空后先投新消息仍冲突，真实 live 可答一次，收到 answered 后可续发 |
| turn.end → cancelled(live)，没有 interrupt | 严格驱动拒绝已撤编号，点答复得到 stale 后可以续发。**未经答复直接续发仍连续冲突**，见下方额外探针 |

本轮在原副本以独立 Node 执行 `control/runner.mjs`，使用上节同一 startVitest 配置。Vite 只在内存还原原版 session，校验 SHA256 为 `da0957aad98e1f1a963051cd37fa38ed78cca0f81ac724b0f8289fc1ac3644b5`。新增六例在原版五红、一例未关对照通过。共 25 个业务断言失败，五个 X811 均得到两次 CONFLICT。卸载后六例全过。相同九文件单 worker 复跑 171/171，X 40 例，未处理错误 0。未跑全量或 tsc。

| 项 | 单点变异与实际断言 | 红例/恢复通过 | 变体 SHA256 |
| --- | --- | --- | --- |
| O1 | 433 丢弃 interrupted，X783–784 旧卡未撤，X795–796 误转答复且原因错误，X819 终态错误。直接续发在 X811 连续冲突 | 2/2 | `09839c2f836fe687f48551d973563457ad41da285400db11838a22142c518152` |
| O2 | 434 将活动期 cancelled 也推迟到答复，X783–784 旧卡未撤，X795、821 误转答复。直接续发在 X811 连续冲突 | 2/2 | `0d08516d13c39f53235eec22c01132d55de77406ef3c0e73903d7090ebf5c74b` |
| O3 | 327 跳过故障中断，X775 两例均缺 interrupt 和后续帧 | 2/2 | `effbed110a2171a48124d2c219360935eefb13458d3f784ac090c048780cb1a3` |
| O4 | 810 忽略明确的 stale 结果，X796–797 仍保留 live，X811 连续冲突 | 1/1 | `9b2e93b52a8689e69dc36475dea24618f70d03df97d319a3a3788ff802e555aa` |
| O5 | 806 将仍能应答的 live 视作失效，X792 真实答复变成 stale | 1/1 | `28c3dfe52fbc8aee7314f418c988eee2e6246e371548d7f6ff8b35ce9bbfce3a` |

仅对副本 session 做上述五项变异，8 个红例共 25 个 AssertionError，恢复 8/8。每项变异及恢复的前后 14 份文件 SHA256 均逐一相同。产品 `95be3b9b07c7edc8c1a368f49a67c776c96ec57634887ce9524caeddccfb9c9b`，X `db437a6434532a879f8c916ae88e3349d52fec55609f7c982031d7b220aa375d`，T `de453ff352f8f80b7db5e8250e575f30e1cf08a594a59a66d83993543595cb87`。其他 11 份沿用上表。以下两项诊断单列，均未计入捕获数。

- 不答复探针只在内存给 X790 前插入两次公开发送，未改 T 或产品。结束后有效 cancelled、后台已空、实例在线，插入断言第 798 行实得两次 CONFLICT。随后真实 reply 返回 stale，X811 对应的连续投递恢复正常。证据保存在 `runs/online-late-direct-evidence`，探针 X 的 SHA256 为 `1e90ccc3eb4c4ccd25bad0190486cfaf09bef6b5d5f36dda9af8dae01390f278`。
- T406–417 在 driver.start 注入 live，未设等待门。fake-adapter.ts:70–75,103–106 在中断微任务之前结束，T416 明确要求未中断。T417 此时注入同号 cancelled，T422、427–433 仍要求 live 在场且可答。fake-adapter.ts:126–129 无条件发送 answered 并返回 ok，不能证明编号仍归它所有。X205–217 直接 emit 也未更新严格驱动的归属集合。与上述活动期两类关闭顺序不同。对结束后同号取消，runtime 可见的帧完全相同。驱动契约 `server/src/engine/contract.ts:389–394` 与 `shared/src/engine/contract.ts:562–565` 只提供编号、原因与可选时间，无法区分驱动内部是否真已撤销。
- L1 仅在内存移除 `session.ts:434–438` 对结束后 cancelled 的延后，仍过滤失效代次、旧计划、未知编号、同号复用和重复终态。变体 `9e3d29f1155b9439ac3286da6a8e14d5bd4163dfcf214d1bbcc5dba0f2bc309e`，55 例中 50 过、5 红。T422 两例，X212、252 各一例，X795、821 为同一例，后者实得零次驱动答复。卸载后 55/55。未改原保护。

待核的最小修订建议为 T417 注入无归属的孤儿编号，保留两种收尾顺序、可答和阻止提前重启的原断言。将 X205 的无效帧同样限定到非匹配编号，X245 和 X682 起的真实同号关闭改验立即持久化、零次转交和不点卡直接续发。只有当前代、已有非 stale 请求、编号未复用且未有确定终态时，才将实际 request.closed 视作关闭依据。单独 turn.end、旧代、仅属孤儿轮的新帧和持久化未确认仍不能撤卡。若同代相同编号也允许无效关闭帧，则还需要能核实归属的额外协议证据。上述修订未落盘。

## 三修集成 · 故障轮仍在线与驱动退出（2026-12-18）

这里记录集成后的行为。前两节保留独立候选的演进和当时行号。本阶段保留原 A44，没有采用上节末尾调整 T417 的提议。S、X、T 分别指 `runtime/session.ts`、`runtime/session.failedStartExit.test.ts`、`runtime/session.staleAtomic.test.ts`。B、R、C 分别指 `consumers/recovery.atomic.test.ts`、`consumers/recovery.test.ts`、`runtime/session.test.ts`。

### 谁能关闭哪一张卡

X15–147、687–761 用真实的文件 SQLite、Registry、MainSessions 和原 fake 的 `prompt → void play`。每个驱动实例只接受自己仍持有的请求，未知编号返回 stale。初始为旧计划、实例启动时的 live 提问和 old 后台任务。延迟外键在 new-1 开轮的最外层 COMMIT 拒绝写入。输入已被接收，开轮未提交，原 inflight 和旧计划仍在。独立连接读取 sessions，与 record、会话状态、主镜像、卡片及事件重放核对。

| 实际时序 | 处理与可见性 | 证据 |
| --- | --- | --- |
| 实例仍在线，故障轮尚未结束 | 自动 interrupt 一次。原驱动确认 interrupted，或在中断后手动确认 cancelled，然后才有 turn.end。只关闭该代原本持有且没有同号复用的 live。后台终态可到达，不让孤儿轮新增任务或复活终态。后台清空后直接续发，或先点已关卡再续发，结果均为 started、duplicate。未关闭的 live 仍可回答一次。 | S338–340、445–470，X181–219、556–583、682–834 |
| 故障代先结束再退出、直接崩溃、正常退出或显式关闭 | 先隔离回调，保存仍无终态的 live 为 stale，不重复标旧计划，不把旧编号送到下一代。没有笼统的 closed 提前撤卡。新消息真实开轮提交后，旧卡各关闭一次。 | S367–416、431–443、604，X149–179、625–680 |
| 未发生 interrupt，先 turn.end 才收到孤立的同号 cancelled | T416–422 的真实待答仍可操作。仅凭编号、原因与时间无法辨别该取消是否有效。驱动明确返回 stale、确认答复或确切退出后收口。若实例仍在线、用户不答复且再无终态，直接投递仍可得到 CONFLICT。 | S448–462、839–854，T396–438，X205–259、765–811 |
| 再次拒写或请求更新影响零行 | 更新必须实际成功，之后才改变记录和流。开轮失败回滚，终态保存失败保留原卡及内存中的确认结果，发脱敏 status.error。存储恢复后可由普通发送、warm、答复或已退出后的关闭补存。真关库重开有待答时 Recovery 跳过，成功开轮后只续 new-2 一次。 | S268、379–391、548–566、824、917，X309–429、879–924 |

### 同号与受理边界

- S244–286、520–538、563–566 仅跟踪故障代遗留的旧卡对象。普通冷启、普通自主回合的同号实时问题立即显示并能直接回答（X836–878）。只有占用了未续接旧卡的新提问才暂存。投递中的候选绑定该次 turnId，错误回执不发布，拒收尝试的卡不能进入下一次匹配回执。驱动启动阶段尚无投递编号的候选由该实例持有。
- 同号撤回时只丢弃新候选，旧卡仍留在快照。后续同号新卡随匹配事务写入，提交后按旧卡关闭、开轮、交付、新卡发布顺序通知。接替实例在受理前退出则丢弃它的候选，仅保留仍在的原故障旧卡。S431–443、X431–499、926–997、1053–1084。
- S627–655、817–857 用实际归属处理迟到结果。仍有此次已交付的新同号待答时，迟到拒绝不能替代驱动的结束回执。旧卡排队答复绑定请求和故障代。答复中驱动先关闭再立即报下一张同号卡，迟到成功不再给下一张补发 answered，迟到失效也不能关卡。X625–648、958–997、1025–1051。
- 保留 da82a0e7 的 S141–158、343–364 和 Store 的收尾事务。未改正常结束、关机待答、零行检查、原有事务回滚、ready、resumeQueue 或任何既有测试文件。未改全局事件、适配器和公共契约。

### 集成验证口径

原文档以 Git 对象核对，a084b0d7 与集成基线的原 289 行逐段一致。上轮候选追加 141 行单独核验。产品按最新已提交源码分块叠加，候选测试独立新增。物理副本的目录名指向 0f3bd1a7，截至 `6079371fb07daf1c7d7d86cdc703d9744f64e2d3` 三个目标文件未发生上游变化。所核依赖中仅 server/src/engine/contract.ts 增加手动压缩的类型信息，未改待答协议。i13-contract-proof 核实该文件的两份原始 Git blob 为 fd749bb0 和 32915757。esbuild 0.28.2 同选项转 ESM，关闭 source map，两份 JavaScript 的 SHA256 均为 `02d9c75e4641dbd58882e02a3f1b0a99fed0b3f7a91338e173daad199f6c2b1c`。这项检查只核运行时代码。共享树另外两份在制依赖没有带入测试。以下均为独立副本，系统 Node 24.22.3、物理依赖 Vitest 2.1.9、Vite 5.4.21。执行本轮 control/integrate-runner.mjs，调用 `startVitest('test', files, ...)`，关闭缓存与并行文件、单 fork、沿用 isolate-home。

| 记录 | 范围和结果 |
| --- | --- |
| 第一批、第二批 | a084b0d7 同一组 9 文件。165/165 含 X 的前 34 例，增加 6 个严格在线用例后为 171/171。这两批都不含 lastActive。 |
| i00、i01 | 首次缺 tsconfig.base.json 未收集用例，补齐原始配置后，原 X 40 例和 lastActive 29 例合计 69/69。 |
| i02、i03、i04 | 移植候选先出现 7 个失败用例、18 个断言失败，修复后七例通过。十文件首次 206/207，X659 的保存观察桩漏传新版 Store.save 成功值，修正为透传返回值，原断言保留。 |
| i05–i07、i10–i11 | 迟到确认误撤实时同号卡在 X1044 失败，修复后十文件 211/211。补测未受理即退出，两例 X1069 过早覆盖旧卡，一例没有新卡的对照通过，修复后相关 18/18。 |
| i08、i09 | 在内存还原原版 S，核 SHA256 为 `fbba3937f245a3499e45e518f6d5d7d012ecc709aa9148f337822bd55c1648bf`。10 例中退出两例和在线五例失败，共 37 个断言。X174 实得跨代答复，X811 连续两次冲突。另有未关 live 和两条 SQL 对照通过。卸载后 10/10。 |
| i12-final-ten | X 54、T 15、C 29、session.resumeQueue 24、store 7、lastActive 29、B 6、R 28、main 17、stops 5。合计 214/214，未处理异常 0。 |

X999–1023 只记录匹配 turn.start 同步处理期间 Store.sql 的调用。原版和集成版均为普通 1 读 7 写、带一张旧计划 1 读 8 写，保存 sessions 快照分别为 0 次与 1 次。lastActive.test.ts:197–285、410–430 另核普通结束、关机、零行与事务回滚。上节时延数据来自非独占旧候选。本阶段没有压测，不能据此断言最终版无尾延迟回退。待独占窗口沿用每条件 3024 次、126 组、正反顺序配对核对。

本阶段未跑 engine 全量、server tsc、真实供应商、物理磁盘故障、强杀、生产负载或 WSL。持续不可写直至退出，或已受理输入、答复终态尚未补存就崩溃，可能丢失内存中的去重或终态证据，不能保证跨进程恰好一次。

### 最终集成版本的定向变异

每项用 Vite 的 load 钩子只命中物理副本的 S 一次，筛选对应测试。退出后卸载插件，另起一次相同选择的原版复跑。E19 与 O2、E28 与 O4 各为相同替换，合并选择。共 63 个不同变体，72 个红例，101 个业务断言失败，恢复 73/73，未处理错误 0。下表按实测失败行去重，红例和恢复通过数分别统计，恢复包含同次选中的对照。X106–110 核对 record、独立连接、主镜像与卡片。

I06 首次让错误回执进入开轮后，X978 刻意抛出的迟到拒绝最终表现为 EngineFault，不计作命中。I06b 用同一变体在 R223–249 延迟正确回执，R242 明确捕获提前撤卡。恢复重跑均通过。

| 变体 | 改动 | 失败断言行号 | 红例/恢复 | 变体 SHA256 |
| --- | --- | --- | --- | --- |
| I01 | S77 普通冷建时无条件暂存旧卡 | X865 | 1/1 | `96f9ea755744e33ae722f2f80cbc4a442abe1eedeb755f40dec4abfb85090940` |
| I02 | S256 跨拒收回执复用暂存提问 | X951 | 1/1 | `6501f57046982b07d2a7551534e20f3756e45b16b262d314ff764581ea65c9d7` |
| I03 | S533 暂存候选撤销时连旧卡一并释放 | X987 | 1/1 | `803d3b29ea2d243593d4ae37a57c6a9e71fe3a6057226318d685fcb6125790b3` |
| I04 | S268 忽略开轮快照影响零行 | X900、901、902、903、904、905、107 | 1/1 | `5d7b35f25bb1040aa8a779b5b87035b692a267726b0db312fe97fde366fe4c77` |
| I05 | S379 忽略关闭或标旧快照影响零行 | X901、902、903、107 | 2/2 | `c2539647565a1e3063b0c2f6e71a1e3e2a3f86bf5f4d3b57fdf36d139ff5056e` |
| I06b | S247 错误回执也开轮 | R242 | 1/1 | `f7b3d44fb9c79edc526ebeeb540cd8fb51f100cf73992b7bca757b2c085b4296` |
| I07 | S650 晚拒绝误终结受理后仍有归属的同号卡 | X990 | 1/1 | `ab6bee8ea174be8160decdf2a2a084e63f70a2e52a92f67ebedf6f4aa3f11340` |
| I08 | S854 补发 answered 误撤后来同号真卡 | X1044 | 1/1 | `83dff20fdc487f17aa7639a4c53a152c837618d40479a86cc064f5ee4ebf8e55` |
| I09 | S437 未受理退出即丢失故障旧卡占用 | X1069 | 2/2 | `74d39ff585fbcb0d09aa9fcc2abb47396f4a2df5902373f7584cef457fa4205b` |
| I10 | S283 开轮后未标记同号卡的交付归属 | X990 | 1/1 | `405a29fa9fca32962e0193c60a3cbf015e1bd69bf3b95af5613a65bc1bda6ecb` |
| I11 | S289 普通回执多写一次会话 | X1019 | 1/1 | `adb7d4d4fc3ef278d3875b94933fc92db3d673404e78b7ec4c18f4d979dea79b` |
| I12 | S268 旧计划回执重复写快照 | X1019 | 1/1 | `81e9e0284adf597b0a172f9321641cdc485c26e7bb78f2e371467ef46eaf063e` |
| A44 | S446 放行所有旧代关闭帧 | T422 | 2/2 | `e1491069f1177b4df37f1d5d5792422041c7317ba14bd691ac9ce977eb51d244` |
| B1 | S778 只保护批次首项 | B53、54 | 2/2 | `2095bb95150430bb48eb8c74733fc774d3f9814c1b54d83d88d0d994eab0e892` |
| B2 | S260 只看是否存在 replyTo | B113 | 1/1 | `76edb1dbf45c36c0d248024c88de7f62679efdd0d7b864dc5faa769e160d8069` |
| Q7 | S280 匹配开轮漏关旧提问 | R288 | 1/1 | `11dc9d3392e7dc787f337a59402d4f89cd963e338012659a33d7fe9d62bc1f0c` |
| C1 | S251 显式关闭仅留磁盘的快照不清 | C196 | 1/1 | `5ec4cc9da74fd37f6d5b80aa248b8c5f3e95d6f0c5ac93b7236ce8f436ff61bf` |
| O1 | S455 忽略活动期 interrupted | X783、784、795、796、819、797、811 | 2/2 | `db436b9568a57d05d67416918e905cad239b3e07882aa8037a0bf5819ee70466` |
| E19-O2 | S456 错误拖延有效取消 | X191、783、784、795、821、796、797、811 | 3/3 | `75033ad205eeae71af3b01190a8575b57ce7b18bbca23d70a6355794aaa9020b` |
| O3 | S339 不再自动打断 | X775 | 2/2 | `decad3c8db7eb7474a0990853eb08b09f470e9ca4690d7cd7e0a553d62c8bb07` |
| E28-O4 | S843 已确认失效仍当待答 | X255、796、797、811 | 2/2 | `593ad3643cad87c03c33bc90596dfd6ca4185b008525a5a0000dd9f2d4cf2a7e` |
| O5 | S839 把尚可答的 live 当作失效 | X792 | 1/1 | `17248afd768c0448199b0edfeeed352b14b7d23f24cbedafe85b47289ab4c292` |
| E01 | S413 退出遗漏真实待答转旧 | X161、162 | 1/1 | `850ae1980444ac446c6bc33ee605b0537df68338e2e9c6a546a2ab1b214d0607` |
| E02 | S372 旧计划重复标旧 | X162 | 1/1 | `943d145c887a05184611247abe897bd580ccc3f0bf4a8aae5d9f56b0e667bc2c` |
| E03 | S372 仍在的其他待答也标旧 | X567 | 1/1 | `9ea21d100c948fcee93ef32d9496b3018a3ffcc123bc10b170d5e223edf9b28f` |
| E04 | S379 跳过快照保存 | X107 | 1/2 | `cefa18eddc793aa94eb9a239372fb0220c2f63e9beb2aa66932c4c4c5f580e8c` |
| E05 | S379 落盘前改 record | X674 | 1/1 | `05722f5024b1d96eec4f40d287a5dda1dc4c7b4abeb2566fd853d91a7d42d727` |
| E06 | S379 先发布旧卡变更再保存 | X106 | 1/1 | `526707f624dc9865a24b0c414931d8fb1ab1a61439dabe8cd513a0f84369eec4` |
| E07 | S385 保存后不更新 record | X106 | 1/1 | `f9b4b5ca00bc99c10050553859eb16ed039ff43256ad450a60b97f40aef2c176` |
| E08 | S389 漏发标旧事件 | X106 | 1/1 | `80d68f7fa115600de46b4b033953fcccc47e128635869df15d7eeb947f580ca3` |
| E09 | S381 静默吞掉快照错误 | X324 | 1/1 | `ae685f99d775edaa47a62ab7ff1eb718050a795043d3a913a5818a9ad07a2a35` |
| E10 | S380 泄露底层错误 | X325 | 1/1 | `3d3833da93e2880f597d01daccb37c73bf0adda446f2b331e419aff392502dd1` |
| E11 | S382 写失败后忘掉原答复 | X345 | 1/1 | `a8870acec521ad065edd39685a67e1ddba3817c6521be583925c0953798377af` |
| E12 | S371 已收口项仍留在 SQL | X106 | 1/1 | `e4f46764353c8aa291e3b08f3dda9b16825af8c36ff4a6098afbadabd8c8c7b3` |
| E13 | S388 不清已通知的关闭结果 | X620 | 1/1 | `958da45fb430cee54edfa6469e7eabf685f30414e8a0a38c919fc761b163d625` |
| E14 | S387 忽略原事件时间 | X563 | 1/1 | `742dba2385af80354a63a70103efce9045a8729e3427d1925979e11c494b4a62` |
| E15 | S451 允许失效轮关闭旧计划 | X187 | 1/1 | `6869fec240bcb6ae6b9a51b48098af4943a2de66ad02b89b8a91282c160a3913` |
| E16 | S451 允许无关编号关卡 | X187 | 1/1 | `6355ef1998e81a611db19cdf59441c07aa0210f1c231051de71edaef08539a64` |
| E17 | S455 同号孤儿关闭原 live | X286 | 1/1 | `dc0e7694677a6b10ffc439b6329cfb464d0f623242de4220c5201678fa424338` |
| E18 | S455 写失败后覆盖首个已确认结果 | X345 | 1/1 | `43a39bde53b5060034b039476bdd8fee16cdc05c9f09921dfbd0fad829ce392a` |
| E20 | S456 结束后丢掉已答结果 | X238 | 1/1 | `04c8061e823a23eec9c1f0ab4a90c29f78895fb3fadec49de2a2953a6a871652` |
| E21 | S466 忽略已存在的后台终态 | X569 | 1/1 | `f1496a2bb25e94daad69eb41f98da42898d053ef5a7cb1aef160543c5c33158c` |
| E22 | S466 接受后台终态后再复活 | X569 | 1/1 | `373f23beec3b0df0ee6f8f649da7735c21d93eec09554068f9e0ad1bd2d770b5` |
| E23 | S553 重启前跳过补存 | X330 | 1/1 | `bc3ff127e2d1700ad179e5ed4153fbed8e42781d98d5b6a54752f3e680593546` |
| E24 | S561 关闭故障代后跳过补存 | X588 | 1/1 | `a1c904ec5dc9c22cf19ad545e7d53b2cff6cd575096d4c333d731cd277fcae1d` |
| E25 | S917 close 不再补存已退出代 | X550 | 1/1 | `fe5a105b0b7012aa5d4e6d36fc8fdefa3bda714bc2b31a660db5e6cd56f92a4e` |
| E26 | S824 未补存即转交答复 | X331 | 1/1 | `41cae0a73bfe0cf5288f61722f924bb83b2a358222bff7fec53e4c4771af9ee8` |
| E27 | S827 把复用编号答复交给孤儿轮 | X508 | 1/1 | `c6420327b45c71e6ef1ef29e37e9a80d247753846943118af596cc61c3b81aee` |
| E29 | S843 退出后的 stale 当撤卡 | X644 | 1/1 | `18281385910ca784c02d88375d4cbc62fa24d128c88a3f2a0a51eff92f5c026e` |
| E30 | S843 同号复用后的 stale 当撤卡 | X644 | 1/1 | `b2feac29c76fe82ca6744a0949d199030ce74af6bc33fb98eba040726d3da761` |
| E31 | S843 把 invalid 当作失效 | X521 | 1/1 | `d8a6286bca18407a6f246c05889c1ca10a481ae08465ecee6a01ed8209c6a2c7` |
| E32 | S844 忽略没有事件的已答结果 | X639 | 1/1 | `9e056b2872afc8202bf75fd6e7c224d96ffa88ba9a6286d5e7eb4993ecff0779` |
| E33 | S844 同步已答回执拒写后重复保存 | X613 | 1/1 | `31dacb998fcd6ddc3417751c99c4fc9573dc5101fd8600146347878638c527a9` |
| E34 | S845 同步关卡后又关闭一次 | X217 | 1/1 | `3efaa321daf72d013be7710f6bcbb8b8e3fd13d0d192bbd1a8ab79ce536780ec` |
| E35 | S846 失效确认后丢失取消原因 | X255 | 1/1 | `9b9a8737dff2645c34faadf9eec65c131a77cbd09bfd64fccab4c57b05464833` |
| E36 | S823 未匹配同号卡就接受答复 | X450 | 1/1 | `948a511a1f002a50f1d2b04294ebfc62d3791b5d9975e7e293a552b32e101bf6` |
| E37 | S823 排队跨代不校验失效记录 | X450 | 1/1 | `9f57cda4f51958156698775d96713f9b8e13ce840c08bd88404d9e7a2debbeca` |
| E38 | S532 新驱动启动时误关旧计划 | X452 | 1/1 | `1b3e996bbe0c9abd26ab3fe0edffb2a1721f905d7def40d0cb7cc8a856539e9a` |
| E39 | S258 新同号卡未入开轮快照 | X106 | 1/1 | `cdfdf84f9b5435bd48505dc191fdda41408544fb6ea7f35cc45418e6650cab4e` |
| E40 | S284 开轮后未发布新同号卡 | X106 | 1/1 | `df241eeca007680de1bf1823698c644464a771ebacc82a10feb88b3802ff24ee` |
| E41 | S533 已取消的暂存卡重新出现 | X471 | 1/1 | `2061bff2471253865546f7bb1cb73951e007248feeaf71d63784b829ddc65501` |
| E42 | S437 失效代暂存卡串入新代 | X1075 | 1/1 | `6d74a4ab90bca3dacd7293e81534767de9016afa4d4d7eb2c4ad2bcf28463da3` |
| E43 | S524 同号暂存被提前发布 | X450 | 1/1 | `0a5ca1061644ec7d0f4e3d020cd09aed312df66c81e517c071ef8f949d4682e1` |

每个变体执行前、失败后、卸载后重跑的前后，下列 15 份文件 SHA256 逐一相同。S 与 X 的路径相对 `server/src/engine/`。

| 文件 | 四次核对值 |
| --- | --- |
| `runtime/session.ts` | `fa62d7581bc35e02f1caab35d933d4ab712220103758879cabe3b4f5f3472fb4` |
| `runtime/session.test.ts` | `fd78c1d7c76c7330c64d9df69a9c8632bd62f7d33a173208e66827cdb3fffb6e` |
| `runtime/session.staleAtomic.test.ts` | `de453ff352f8f80b7db5e8250e575f30e1cf08a594a59a66d83993543595cb87` |
| `runtime/session.resumeQueue.test.ts` | `6dbc98399d0c2d4c711d0fbf37048df678ab1d41922855d6e7f641c669e5f28f` |
| `consumers/recovery.atomic.test.ts` | `2f0041abb94a268cc504dbc6a00ac7f0d613a9f471dc00342dff067ffc32ac61` |
| `consumers/recovery.test.ts` | `428ff2f339d1c41ef30b87fe26bf94be4b4719ed7c2a06bf897f24513f1d4cfd` |
| `consumers/main.test.ts` | `1bcb1dfe7538a6e8d64c838b8e72b09da73e8d45274505c586fc68ffb6267267` |
| `consumers/stops.test.ts` | `fc0ad9730f477cca93050d4ebb1418dfc134b641fbcfbc393129962ede9c145c` |
| `runtime/store.test.ts` | `fabbbc3c4112595b210a910ef5035e29d2484300d11543b3f484e980a02ae527` |
| `runtime/store.ts` | `d125680a71b3db7455f263720d4aa1d678c7dcdbef2b8940a05821fa02d4b7b7` |
| `runtime/events.ts` | `b3a2621552e94c8c1a8f4ea79c9c88fc24a65d26e5a958d71957848bf7bfd40c` |
| `runtime/fake-adapter.ts` | `2cc63738e64da1b8965781309806294a4f1e714aa7949a275908302b9ee04388` |
| `shared/src/engine/state.ts` | `9fd0799fec5bb7b0b64c9f71d41099e1cd240817e8b9888d2d3046c4427a30a0` |
| `runtime/session.failedStartExit.test.ts` | `35f2f1149bccca006a4fb0ea4ca85051394dc9ff771ba9e5fe15525beea1b437` |
| `runtime/lastActive.test.ts` | `2ee232dd28271cde10f1786df4cb03f01dc5ebae5c2d45fabbbda8994f0d8380` |

## 三修 · 统一门禁与开轮性能（2026-12-19）

本节为三修集成后的终态记录，前文“尚未合入、未跑全量”等描述保留为当时状态，以本节为准。终态以 `c8ab46c5` 叠加本包三个文件的独立物理副本验证，使用隔离环境并加载项目自带 `setupFiles`。

### 统一门禁

- engine 全量：102 文件，2,322 项中 2,315 过、7 跳、0 败，退出码 0；起止 UTC `2026-12-19T08:52:59.698Z` 至 `2026-12-19T08:53:57.594Z`。结果清单与 JSON 的缺失、多余、重复、目录外均为 0；7 项跳过与既有一致。
- server tsc：退出码 0；起止 UTC `2026-12-19T08:54:00.386Z` 至 `2026-12-19T08:54:21.832Z`。
- SQL：父版与候选均为普通开轮 8 条、带一张旧待答卡开轮 9 条。

### 开轮性能对照

测量使用真实 RuntimeRegistry、Session、仓库自带假驱动和文件 SQLite WAL；父版 `G/parent` 对候选 `G/base`，同进程以同一 esbuild 配置载入。计时从驱动发出匹配 `turn.start` 到该同步回调返回，建库、启动和关闭不计时。每条件每版本 3,024 个样本、126 组；正序与反序各 3 个独立进程，每组每条件 24 次交错配对，先预热 2 组再计量 7 组。分位数按向上取整的秩计算，单位为微秒。起止 UTC `2026-12-19T09:14:46.8369949Z` 至 `2026-12-19T09:21:44.8727779Z`。

| 条件 | 版本 | 样本数 | 组数 | P50 | P95 | 最大值 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 普通 | 父版 | 3024 | 126 | 433.9 | 675.0 | 51904.7 |
| 普通 | 候选 | 3024 | 126 | 432.2 | 665.3 | 27473.5 |
| 带一张旧待答卡 | 父版 | 3024 | 126 | 482.2 | 755.4 | 12069.9 |
| 带一张旧待答卡 | 候选 | 3024 | 126 | 475.6 | 762.4 | 24152.1 |

- 配对差中位数（候选−父版，全体 / 各组成对差中位数的中位数）：普通 −1.3 / −3.5 µs；带一张旧待答卡 −1.8 / −5.4 µs。
- P95 配对差：普通 −9.7 µs / −1.44%；带一张旧待答卡 +7.0 µs / +0.93%。
- 判定规则：任一条件下候选 P95 比父版高 5% 以上且绝对值高 10 µs 以上才复跑。普通与带旧卡均未超过阈值，未触发复跑。
- 正序/反序方向混杂（普通与旧卡的 P95 配对差在两种顺序内均有正负），未形成一致方向。

### 局限

- 只测本地开轮同步开销，不代表真实首字延迟。
- 没有逐对差值，MAD 未提供。
- 未测真实 CLI、VM 和生产负载。
- 约 138 个测试文件未逐个阅读；“没有写到隔离目录外”不是实测证明。

测量脚本 SHA256：`55151DCF3AFE8BDA396F913A003CBD1B5BEB895DEFCDF84293B1A5A0308C532C`。原始 JSON SHA256：`BE9C185C7D07A0C6AA6C1EFC2576377E4873AC0E85EAD8170A265F74F082828E`。
