# 第 2 步 d2 额度换号压缩的原件与隔离

本包只提供本机 `Store` 的同步存储。旧 `StopInfo.quotaCompact` 经过白名单裁剪，缺少账号的 machine/type、原生引用的 kind/extra 和部分配置。不能据此推断完整原件。新表 `quota_journals` 与 `sessions` 同库，每个待处理会话至多一行。旧库首次打开补空表，原有 stop、会话、历史和协议保持原样。

## 宿主接口

`server/src/engine/runtime/store.ts` 中的实例方法如下。

```ts
readQuotaState(s: string): { value: string | undefined, quarantine: string | undefined } | undefined
quotaSessions(): Generator<string>
writeQuotaJournal(s: string, value: string): void
clearQuotaJournal(s: string, expected: string): boolean
quarantineQuotaSession(s: string): void
releaseQuotaQuarantine(s: string, expected: string): boolean
```

- 宿主先确认自己负责该会话，核对真实 Session 实例、当前操作和持久化资格，再同步调用。每次异步返回后重新核对。`sessions.version` 随历史变化，只用于历史缓存。相同 ID、相同原文无法区分两次操作，旧回调必须先通过实例及操作归属检查。
- `journal.write(value)` 调 `writeQuotaJournal(s, value)`，`journal.read()` 取 `readQuotaState(s)?.value`。`quarantine()` 调 `quarantineQuotaSession(s)`。写入和隔离均由单条 SQL 从现有会话取主键，缺失时抛 `SESSION_NOT_FOUND`。原件按上层限定的、已排除凭据的 JSON 字符串原样保存。Store 不解析、不脱敏，宿主不得传入凭据或把原件、标记放进客户端帧或错误消息。
- 无行返回 `undefined`。有行可能只有原件、只有隔离标记或两者并存。空串及损坏 JSON 仍按原文返回，非文本列抛 `INTERNAL`。控制器校验业务内容和快照一致性。损坏、来源不明或读失败时保留现场并阻止输入，不能按旧库缺件自动补全。
- `journal.clear(expected)` 调 `clearQuotaJournal(s, expected)`。仅同一会话的全文精确匹配才返回 `true`。无隔离时删行，有隔离时只把原件置空。隔离可单独建立，重复隔离或隔离期间写入原件均更新随机标记。
- 确认原绑定、配置和缓存均已修好后，使用**开始验证时**读到的隔离标记调用 `releaseQuotaQuarantine(s, expected)`。只有标记仍匹配且已无原件才会删行并返回 `true`。有原件时可在同一 `Store.transaction` 内按原值清理再解除，任一步返回 `false` 就抛错回滚，重新核对状态。事务回调须同步。
- `Store.remove` 在现有事务里同时删原件、隔离、stop 和会话，内层保存点或外层回滚都不会留下半状态。fork 不复制，回退、开轮和普通设置不更新此表。

### 隔离标记和建表约束补测

- QX1 和 QX2 各用独立 SQLite 文件和真实 Store 保存会话、隔离、写入 A，随即读取标记。QX1 只用 B 覆盖 A，QX2 只在保留 A 时再次隔离。两条路径都须立即换标记。按当前原文清理后，用旧标记解除返回 `false` 且保留新标记，只有新标记可显式解除。同 ID 同原文的操作归属仍由宿主核对。
- M20 单独验证建表防御约束。直接用 SQL 插入原件与隔离标记均为 NULL 的行，核对 SQLite 报出对应的 `CHECK` 约束失败且未留行。公开接口没有写入双 NULL 的路径。

以 `ce535b75` 的 Store 为基线，分别让覆盖和重复隔离沿用旧标记，或移除 `CHECK`。原 17 项在三个变异下均通过。补测后每次仅对应新增用例失败，撤销变异后 20 项通过。

## 待宿主接线

启动恢复时由真实负责方合并 `quotaSessions()` 与旧 stop 的候选 ID。迭代器只读待处理主键，包含尚未写 stop 的原件和无原件的隔离。先结束同步遍历，异步处置前重新读取并确认实例。不能仅凭扫描命中就换号、重放或解除隔离。此包未接管输入、启动、异步切换、反迁或恢复决策。原件和 stop 分次发布的中断窗口仍需宿主处理，不能依赖 Store 自动补偿。

## 定向验证和开销

用 npm 运行 `server/src/engine/runtime/quotaJournal.test.ts` 和 `store.test.ts`，本包以外加载的 49 个项目源码文件取自 `0c1cb116`，17 项通过。覆盖旧库、文件库重开与双连接可见性、损坏、同键覆盖、跨会话清理、隔离标记失效、删除重建、删除中断和嵌套回滚。Vite 前置插件在内存中逐项精确替换真实 Store 源码，36 项都使预期业务断言失败。关闭变异后复跑通过，Store 与新增测试的 SHA256 均未变化。

目标是普通开轮、保存、查询和历史读取额外 SQL 为零，删除只增加一次主键删除，扫描只读取待处理 ID。基线为 `0c1cb116`，同机 Windows x64、Ryzen 7 5800X、Node 24.22.3、SQLite 3.54.1。每组同进程交替执行两版，预热 3 轮、采样 15 轮，取每轮单次平均耗时的中位数，再取 3 组中位数。普通负载为 1 万会话，每轮 192 次开轮加一帧再结束、1 千次单查、一次全列表、48 次删除，文件库另开关 4 次连接。计时与 SQL 计数分开，计数含事务控制语句。

| 操作 | SQL 基线→本包 | 内存库 µs 基线→本包 | WAL/NORMAL 文件库 µs 基线→本包 |
| --- | --- | --- | --- |
| 一轮 | 16→16 | 53.81→52.05 | 330.10→325.24 |
| 单查 | 1→1 | 3.27→3.20 | 6.54→6.57 |
| 列表 | 1→1 | 22118→22243 | 23851→24217 |
| 删除 | 10→11 | 11.69→13.28 | 43.61→38.05 |
| 已有库另开连接再关闭 | 建表语句增加 1 条 | 未测 | 2144→2138 |

另测恢复路径，基线无此接口。每轮扫描 128 个待处理 ID 共 12 次，另用 64 个会话各写入 4096 字节模拟原件。文件库单次写、读、清、隔离、有隔离时清原件、解除分别为 44.86、6.40、38.94、63.82、35.81、27.39 µs。扫描一次 136.63 µs，查询计划只遍历日志表覆盖索引。普通清理用 3 条 SQL，有隔离或未匹配用 4 条，其他各 1 条。未测断电、冷盘、并发写争用、端到端切换和界面流畅度。同机采样有波动，不能据此推断实际提速。
