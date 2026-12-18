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
- 冷库实测中，列表项为 exited，首次取句柄为 idle，同实例 close 后句柄为 exited。两者直接 send 都能拉起驱动，无需预热。恢复走本机 Session.resumeInterrupted，在串行控制命令内拉起驱动，避免 warm 提前抽走排队输入。
- inputs.item 为 NULL 代表已交付或撤回，只留 messageId 去重。原非空输入按 rowid 排序，与一条系统提示组成同一轮。turn.start 事务同时登记提示、确认全部交付、写入用户帧，拒收不会留下额外提示。保证以 runtime 的交付回执为界，外部驱动已产生副作用但宿主尚未提交回执时，无法由本地 SQLite 保证外部副作用恰好一次。

## 行为差异与后续分工

| 项目 | 旧管理器 | 新模块 |
| --- | --- | --- |
| 停止分类 | classifyStop 按提示事件和文本正则分类 | 沿用 main.stopInfo 的错误码和 retryable。EGRESS_BLOCKED、TRANSPORT_LOST 等归 fatal，即使文本匹配网络异常 |
| 续接文案 | inflight phase 区分工具执行中 | phase 有 toolUseId 或明确为 tool-running 时提示先核实，缺少可判定阶段用通用文案。仅工具状态切换写库 |
| 队列 | 拼接 pending/held 文本 | 逐条保留 id、来源、附件和元数据，同一 prompt 交付。尚未开轮的纯排队会话不属于本包候选 |
| 幽灵清理 | 在文件系统核对历史、草稿、回收站等 | 只清 stops 中不存在 sessions 行的项，需先完成迁移 |
| 失败 | 部分路径保留已有停止原因 | 符合恢复条件但无法投递时写 interrupted 并标未读，待重试或压缩记录不覆盖 |

d1B 负责轮询、统一空闲判定和 Claude 空闲回收。d1C 接入 MainSession.retry 空闲判定、StopStore 与 poller、账号进程归零钩子。d2 负责 idleCompact、额度压缩状态机、held、retry.compact 和 retry-action，本包只校验并保留相关字段。e1 补帧，e2 做会话配置持久化，e3 接管 stale 问答和计划续答。旧 state.json / inflight.json 的读取、迁移与生产装配留给切换包。

## 测试和变异自证

- runtime/store.test.ts 验证旧库补表、重开不重复回填、更新时间和删除事务回滚。runtime/session.test.ts 验证两种冷句柄直接发送。
- consumers/stops.test.ts 覆盖白名单、旧记录、重试排期和写失败。consumers/main.test.ts 覆盖共享订阅、三条清理路径、错误可见性和后续回合。
- consumers/recovery.test.ts 用 VACUUM INTO 截取活跃数据库模拟崩溃，并实际关库重开，覆盖队列、阶段、待答、错峰、取消、跳过、失败回滚和幽灵清理。

本次在 server 下运行 `vitest run --no-cache src/engine/ --maxWorkers=4 --minWorkers=1`，75 个文件通过，1419 项通过、7 项跳过、0 项失败。跳过项分布在 conformance/capabilities（3）、conformance/skip-cleanup（2）、Claude（1）和 ACP（1）一致性测试。本包五个文件定向运行 69 项全部通过。`tsc -p tsconfig.json --pretty false` 退出码为 0。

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
