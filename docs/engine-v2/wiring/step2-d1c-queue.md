# 第 2 步 P1-d1C 订阅接手冷队列

## 切换包接法

`server/src/engine/consumers/bridge.ts:32–33,267,543–545` 提供可选的 `BridgeOptions.onSubscribe(main, signal)`。页面发来指向本机的合法 `subscribe`，`observe` 返回时该订阅仍有效，`attachMain` 挂好观察者并启动事件转发后即调用钩子，无需等待浏览器确认。支持初始快照、重连游标正好在当前水位和增量重放。草稿空快照、发送者自动挂接、镜像订阅、单独 `resume` / `observe` 和未注入钩子的桥都保持原行为。传入 `queue.onSubscribe` 即可，桥不会等待检查完成。

沿用 `step2-d1c.md` 的装配顺序，先完成迁移和调度器启动。每个本机库只建一份 `RecoveredQueue`，所有页面共用。以下代码放在 `server/src/engine/host/` 的切换装配处，`host` 是已有 `MainRuntimeOptions`，`socket` 是原桥配置。

```ts
import { EngineSocketBridge } from '../consumers/bridge.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';
import { RecoveredQueue } from './recoveredQueue.js';

let bridge: EngineSocketBridge | undefined;
let queue: RecoveredQueue | undefined;
const options: MainRuntimeOptions = {
  ...host,
  async stopDelivery() {
    bridge?.dispose();
    const pending = queue?.dispose();
    try { await host.stopDelivery(); }
    finally { await pending; }
  },
};
const runtime = new MainRuntime(options);
try {
  await runtime.start();
  queue = new RecoveredQueue(runtime.mains, options);
  bridge = new EngineSocketBridge(runtime.mains, { ...socket, onSubscribe: queue.onSubscribe });
} catch (error) {
  await runtime.dispose();
  throw error;
}
```

- 等 `runtime.start()` 完成才构造队列钩子。此时可选的借号压缩恢复已结束、到期轮询已登记，Recovery 已为普通中断轮排期并消费 waiting 等保留状态的旧 inflight。接好桥后才开放外部投递。宿主对同一连接使用 `bridge.addClient`、`bridge.handle`、`bridge.removeClient`。保持旧 Manager 与新层对同一会话的投递权互斥。
- `canResume(record)` 核验目录确实存在、当前引擎及配置可用。`record.model === ''` 表示没有显式指定模型，宿主按驱动的默认能力判定能否交付，不能仅按模型字符串是否非空来判定。复用同一宿主的全局和单会话 `holding`、`draining`、`shuttingDown`，以及注入 MainRuntime 的 `driverOf`、`hasBackground`、`hasRunningDelegateJobs`、`isHostCompacting` 和 `isQuotaCompactActive`。可投递性不能仅凭会话存在判定。
- 关闭或装配失败时 `await runtime.dispose()`。原 `host.stopDelivery` 仍须同步撤下实际入口。桥撤销订阅信号，队列钩子同步停止接收，等待已进入的检查和 `resumeQueue`，再由 MainRuntime 依约释放观察者、注册中心和库。页面无需等待驱动启动。这里没有修改生产入口。

## 归属与时点

| 重启后状态 | 处理 |
|---|---|
| waiting、旧 inflight、原输入 | Recovery 标未读并消费旧 inflight。队列非空时原轮询仍判忙。首个有效订阅复核后调用同一 Session 的 `resumeQueue(allowed)`，不生成系统消息。第一条开轮时 MainSession 清 stop，Session 在各自开轮事务中确认原输入，回合结束后继续下一条 |
| waiting、无输入 | 订阅不创建接管任务，仍由原轮询按原 retryAt 触发 |
| 非保留的旧 inflight、原输入 | 归 Recovery，错峰和异步检查期间都不抢。其续接说明和原队列仍合并为一次 prompt。旧标记已消失时，同 id 新会话不继承旧占用 |
| 无 inflight 的普通冷队列 | 无需 waiting。仍须通过同样的宿主和运行时检查 |

`MainSession` 已在观察事件，页面重订阅不会创建新的主观察者。按当前 MainSession 对象合并并发检查，前一个页面断开时还有另一个有效订阅就继续。成功、拒绝和异常都会移除临时取消监听并释放在途项。没有新增轮询、定时器或逐帧数据库读取。

## 接管检查和失败出口

- `host/recoveredQueue.ts:19–53` 在 Recovery 扫描结束后额外读取一次剩余 inflight，记录会话和回合编号。订阅只对命中的旧回合做 `hasInflight` 点查。空队列、外库和已中止的订阅直接返回。重复订阅共用同一个 Promise，每个有效页面贡献一次取消监听。最后一个页面离开会使检查失败。连接断开须调用 `removeClient`，单会话退出用 `unsubscribe`。
- `host/recoveredQueue.ts:56–101` 在订阅回调中固定主观察者、会话记录、队列对象、上一轮、模型和停止记录。只允许本机持久 chat，须有账号、目录和有效的模型字段（允许缺省空串），整队每条都为 pending 或未设 state，任何位置带 heldReason 都保留整队。停机、暂停、排空、待答、忙碌、后台、委派、压缩、已有普通热驱动、已开完新轮、停止记录带 error、retrying、compacting、quotaCompact 或账号与目录不符时均不接管。
- 仅在本次检查的副本里把 queue 置空，复用 `consumers/idle.ts:14–20` 其余条件。保持 `MainSession.retryIdle()`、轮询和手动重试的原判空规则。通过宿主 `canResume` 和引擎账号检查后各复核一次。在途的停止记录既核对观察者对象也核对磁盘内容，能拦截同值重写和未广播的改期。当前会话须仍在注册中心，绑定、创建时间、目录、用途和模型须与库中一致。
- `host/recoveredQueue.ts:102–108` 使用 d1C 提供的本机 `Session.resumeQueue(allowed)`。回调同步复用同一套检查。串行排到时先核验，启动完成后在调用驱动 `prompt` 前再次核验，并检查出口。已撤销的订阅、换号、旧队列、旧代句柄都不能授权投递。驱动接受 prompt 后无法撤回。后续输入归运行时推进，未逐条重新要求页面在线。
- `runtime/session.ts:478–499` 只取原队首，启动期间先阻止自主回合结束触发的自动发送。重检失败仍保留队列。Q 用 `WeakMap` 按原条目记账号，只让本次启动的驱动和同一批尚未确认的原输入在原账号继续。新订阅可以复用已启动的驱动。普通主动输入仍由 `Session.submit` 更新队列并调度，匹配 `turn.start` 后再出队，见 `runtime/session.ts:196–209,233–242,514–554`。不要给同一订阅另接 `warm()` 或第二个接管器。
- `canResume` 返回 false 时保留队列，等待下次有效订阅。检查、启动和首条拒收异常由 `onError(id, error)` 接收，缺省或上报本身异常时回退到 warn。仅忽略已被注册中心撤销的旧句柄报出的 SESSION_CLOSED。首条已确认后下一条被拒，运行时发布 `notice`，宿主在 `optionsFor(info).onEvent` 接收，见 `runtime/session.ts:444–451` 和 `consumers/main.ts:149`。该事件没有新增网页错误帧。重订阅只尝试未确认的剩余输入。没有新增自动重试循环。

## 旧实现核对

下列位置相对 `server/src/claude/manager.ts`。本包保留旧实现和生产入口。

| 位置 | 观察到的行为和边界 |
|---|---|
| 2018–2029、6127–6147 | 旧桥发送已有状态后检查空闲、停机、暂停、已登记续接和压缩，在异步查目录后复核。旧版允许已有空闲 runner 和默认配置。Q 只接管上述可确认绑定的冷队列及本批未确认条目 |
| 6195–6215、6140 | waiting 跳过启动续接。订阅交付残留输入并不另查 retryAt，未来的排期也可被原输入开轮清掉。stopped、gave_up 本身也不是独立的暂停信号。Q 不修改普通重试时间或条件 |
| 6150–6174 | 旧队列取出所有非 started 项，含 held，先移除再逐项发，异常时写回余项并发错误帧。Q 遵照本包要求保留含 held 或 heldReason 的整队，只让引擎在开轮时确认交付，原消息编号、来源、内容和文件均保留 |
| 5998–6007、6129 | 旧版未知引擎写 interrupted 并标未读。Q 沿用新层观察、校验和异常出口，不新增停止记录或未读写入 |

旧 `manager.ts:6143` 在残留队列交付时允许配置缺省，旧默认是 sonnet 和 medium。普通启动续接在 `6205–6208` 另有配置要求。新层常规 open 在 `runtime/engine.ts:153–159` 选择模型，认领原生会话时 `contract.ts:226–235` 的 model 可选，`runtime/index.ts:258–264` 将未指定值存为 `''`。`runtime/store.ts:12–19` 的持久字段须为字符串。Q 允许空串，仍拒绝缺字段或纯空白，仍核验宿主许可及模型是否改变。由 `runtime/session.ts:393` 传 undefined 给当前驱动，未写入固定模型。普通中断续接的 `consumers/recovery.ts:84` 未改动。

另见 `server/src/engine/contract.ts:161–162` 的 `warm` 注释。具体实现 `runtime/session.ts:410,453–460` 在已有队列时会推进输入，无法传入取消判断。该差异留给第 2 步统一处理。

## 定向验证

路径相对 `server/src/engine/`，新增用例均在 `host/recoveredQueue.test.ts`。测试只使用脚本驱动、内存客户端和可触发的调度任务，没有连接真实服务、浏览器或模型。

| 行号 | 方法与断言 |
|---|---|
| 50–175 | 用真实 Session.send 在第一轮的 gate 内排入两条用户输入，写 waiting 后关库。重新打开同一 SQLite 文件，先验旧 inflight、排期及两条原输入，再用真实 MainRuntime.start、桥 handle 和 engine.retryPoll.run。覆盖先订阅、先轮询三次、第一轮挂起再轮询以及同端和多端重订阅。仅 old-1 → old-2 各一次，系统消息 0。队列帧含两条、剩一条、空三个状态，内存和库中 queue、stop、inflight 最终清空 |
| 177–219 | 仍用文件库重启。waiting 无队列由轮询仅发一次自动重试。去掉 waiting 时错峰期间、检查期间订阅都让给 Recovery，续接说明与两条旧输入合并为一次请求 |
| 221–643 | 只观察、游标、草稿、异机、发送者、监听清理、暂停、待答、held、忙态、压缩、不可用、换号及换回、删后同号、拒收重入、未收到开轮回执和停机 |
| 645–707 | 驱动启动由闸门控制。另把 configure 的账号查询停在串行命令内，使接管排在其后。实测 a → b 不投，撤回队尾、改期、最后一端退出、暂停均不启动 |
| 708–761 | 启动中保留一端时只拉起一次。所有端退出则不投。普通启动和驱动自主开完一轮两种情况下，都分别验证复用同一 live 重订阅以及主动输入，后者顺序为 old-1 → old-2 → new |
| 762–885 | 启动中改期、原值重写、换绑定、出口封锁、引擎注销、关机和删除。另验主动输入已排在恢复命令之后，及删除命令排在恢复之前。同号重建须由新订阅唤醒 |
| 886–933 | 句柄撤销后不再检查账号，有效句柄的关闭异常正常上报。不同库、已撤销信号、关闭后均不登记接管任务 |
| 362–379、935–980 | 真实认领未指定模型的原生会话，再关库重启。多端订阅只启动一次，驱动收到 undefined，磁盘保留空串。验证宿主否决、启动中暂停再订阅、从缺省改到显式模型使旧检查失效、缺字段保留队列 |

在同一台 Windows NT 10.0.26300 的 AMD64 主机上执行，16 个逻辑处理器，Node 24.22.3，npm 11.19.1，Vitest 2.1.9。使用单 worker、关闭缓存、独立 cosyee- 临时目录。分别隔离 HOME、用户配置、缓存、TEMP、COSYEE_HOME，COSYEE_PORT=0，npm 离线，关闭定价和上游抓取。下列命令均在上述隔离环境中执行。

```text
npm --prefix F:/Cosyee-engine run test -w server -- --no-cache --minWorkers=1 --maxWorkers=1 F:/Cosyee-engine/server/src/engine/consumers/bridge.test.ts F:/Cosyee-engine/server/src/engine/host/mainRuntime.test.ts
npm --prefix F:/Cosyee-engine run test -w server -- --no-cache --minWorkers=1 --maxWorkers=1 F:/Cosyee-engine/server/src/engine/host/recoveredQueue.test.ts
npm --prefix F:/Cosyee-engine run test -w server -- --no-cache --minWorkers=1 --maxWorkers=1 F:/Cosyee-engine/server/src/engine/consumers/bridge.test.ts F:/Cosyee-engine/server/src/engine/host/mainRuntime.test.ts F:/Cosyee-engine/server/src/engine/host/recoveredQueue.test.ts F:/Cosyee-engine/server/src/engine/consumers/main.test.ts F:/Cosyee-engine/server/src/engine/consumers/idle.test.ts F:/Cosyee-engine/server/src/engine/consumers/retryPoller.test.ts F:/Cosyee-engine/server/src/engine/consumers/recovery.test.ts
```

- 桥与 MainRuntime 原有 59 项，改前 59/59，Vitest 2.54 s，外层 4233 ms。桥修改后 59/59，3.04 s，外层 4462 ms。该组不注入 Q。共享树其他包也在开发，测试总耗时只记录运行条件。
- 缺省模型修正前 recoveredQueue.test.ts 单独运行 101/101，2.44 s，外层 3804 ms。七文件合跑 252/252，6.58 s，外层 7706 ms。首轮新增重启断言曾误用固定样例时间，已改为比较实际入库快照。删除先排队的用例曾暴露旧句柄误报，已修正并加上有效句柄的反向保护。
- 缺省模型专项在上面单文件命令加筛选 `-t "认领|缺少 model|纯空白模型"`。新增切换模型用例前，专项改前 2/4，1.09 s，外层 2136 ms，两个认领用例在原输入投递和宿主检查次数处失败。改后 4/4，1.18 s，外层 2286 ms。最终单文件 105/105，2.40 s，外层 3645 ms。七文件 256/256，6.72 s，外层 7895 ms。
- 并行阶段未运行 engine 全量或 server tsc，未接生产服务、真实模型、浏览器或真实 CLI 引擎。普通到期重试的并发保护由 d1C 的另一包负责。

## 同机对照（缺省模型修正前）

目标为没有新消息也能交付原输入，空队列和转发路径不增加库或账号查询。通过隔离脚本 `node performance.mjs F:/Cosyee-engine` 调用同一套 Vitest、同一测试夹具，单 fork 顺序执行 ABBA BAAB。A 仅在内存中反向还原本包桥改动，核对改前桥 SHA256 `71764c3d57f9a4c54265e208e9163285144c8eb22a2c9064529fa16191ebd07d`，B 使用当前桥和 Q。每个上下文预热 1 次再测 7 次，每组每项 28 个样本。单位为毫秒，依次为中位数、P95 和范围。

| 负载 | 改前 A | 改后 B |
|---|---:|---:|
| 本机空队列同端重订阅 1000 次，收到 1000 次队列快照 | 28.697 / 38.378 / 22.808–38.689 | 30.827 / 39.743 / 25.758–46.250 |
| 转发 1024 条助手消息，每条 256 个 ASCII 字符 | 11.201 / 16.881 / 10.447–21.780 | 12.897 / 17.914 / 10.652–21.140 |
| 已重启的两条残留输入，订阅并等候检查及三轮 poll | 0.637 / 1.140 / 0.524–1.201 | 3.546 / 5.596 / 3.037–5.788 |

空队列和消息转发两段的 inflight、pending、get、readStop、accounts 计数均为 0。文件库对照从订阅前计时，包含排空回调和三轮轮询。A 每次 0 条，仍留两条及 waiting。B 每次只投 old-1 和 old-2，队列、stop、inflight 清空。两组完成的工作量不同，未据此推断吞吐提升。未计入建库、runtime.start 或构造 Q 时的一次 inflight 扫描。非空接管时按 id 复核并检查整队，成本随队列长度增加。未测大库、超长队列、真实驱动或网络延迟。

## 缺省模型专项对照和变异

用新隔离目录内的 `node model-perf.mjs F:/Cosyee-engine` 在同一机器、同一脚本驱动上执行 ABBA BAAB。A 在内存中仅撤销模型条件修正，核对下方 M 组的 Q 散列。B 使用修正后文件。每轮预热 1 次再计 7 次，各 28 个样本。先以未指定模型的认领会话写入 waiting、旧 inflight 和两条输入，关库重开。从订阅前计至接管和三次轮询完成，排除建库和 runtime.start。

| 版本 | 中位数 ms | P95 ms | 范围 ms | 实际交付 |
|---|---:|---:|---:|---|
| A | 0.998 | 1.341 | 0.667–1.343 | 每次 0 条，仍有两条排队和 waiting |
| B | 3.800 | 4.608 | 3.212–4.886 | 每次 old-1 → old-2，系统 0，queue、stop、inflight 清空 |

该对照验证缺省模型能否交付，实际做的工作不同。未测真实引擎最终选择的默认模型。空队列与逐帧转发未改，沿用上组实测。

D 组用 `node serial.mjs F:/Cosyee-engine model.json 起号 止号`，按 1–4、5–8、9–12 分批。下表行号和散列对应修正后源码，每项单独精确替换一处内存源码，验证业务断言，关闭插件后在独立上下文复跑，校验方法同下方 M 组。12 项均命中，每次恢复 105/105，变异累计 25915 ms，恢复累计 23437 ms。D8 换回 warm 时有 23 项失败，含换号、启动中全员离开、关机和缺省模型暂停。全部恢复后内存与磁盘 SHA256 和执行前相同。

- B `fb17f5fbf157f555ac4fa001cc7e34bf66390a258c06df9de3315b7a4fb300cd`
- Q `4541957156f73e24b1b346f109ee2da5653da16105416e3201b7712312572ff6`
- T `de43e929bea031f9241b3bc70c682b6d871232b6421b39969d21b9f85affefc7`

| 编号 | 改动行 | 独立变异 | 目标断言行 | 失败数 | 变异 SHA256 前缀 | 变异 / 恢复 ms |
|---|---|---|---|---:|---|---:|
| D1 | Q67 | 恢复旧判定，拦住合法空串 | T132、959 | 3 | 7a4e41ace638 | 2123 / 1948 |
| D2 | Q67 | 放行纯空白模型 | T357 | 1 | 2998f9b92ef5 | 2295 / 1977 |
| D3 | Q67 | 放行缺字段记录 | T977 | 1 | 11d6816d3f56 | 1970 / 2151 |
| D4 | Q99 | 缺省模型忽略宿主否决 | T960 | 1 | cfb7a75119e1 | 2195 / 2011 |
| D5 | Q105 | 缺省模型跳过串行复核 | T962 | 1 | e6d5bf3a9930 | 2145 / 1986 |
| D6 | Q96 | 跳过库中模型一致性检查 | T372、464 | 2 | 701ac6f0985d | 3614 / 2283 |
| D7 | Q101 | 缺省模型暂停后拦住本次已启动驱动 | T132 | 1 | 7a637346fb45 | 2047 / 1911 |
| D8 | Q104 | 退回 warm，换号、全退、关机及缺省模型暂停都误投 | T700、735、801、962 | 23 | 5eb44b5afc5e | 1849 / 1837 |
| D9 | Q30 | 忽略后继订阅 join | T132 | 2 | 9d2873d32451 | 2172 / 1831 |
| D10 | Q50 | 不释放在途项，首条拒收后不能再试 | T132 | 20 | 0b5567b65da8 | 1882 / 1883 |
| D11 | Q105 | 串行排到时忽略暂停 | T701 | 4 | edc3787864eb | 1793 / 1796 |
| D12 | Q105 | 启动返回时忽略失效 | T735、781、801、815、962 | 13 | 9fa615bc8267 | 1830 / 1823 |

## 隔离变异记录（缺省模型修正前）

M 组保留原始 85 项结果、原文件行号和散列。对照当前文件时，Q 原 66 行及以后加 2，原模型条件改在 Q67。T 原 53–360 行加 1，原 361 行及以后加 20。B 未改。

B 为 `server/src/engine/consumers/bridge.ts`，Q 为 `server/src/engine/host/recoveredQueue.ts`，T 为 `server/src/engine/host/recoveredQueue.test.ts`。下表以字母加行号定位。验证只运行 T，每次完整执行 101 项。

使用独立临时目录里的 `node serial.mjs F:/Cosyee-engine serial-cases.json 起号 止号`，实际向 Node 传绝对路径，M75 的误报核对用 `serial-confirm.json 75 75`。脚本与用例清单只保存在本次隔离目录。通过工作区现有的 Vitest Node API 和 Vite 前置 load 钩子只替换目标文件的一处内存文本。每个源串和目标模块均要求只命中一次。每个进程至多四组，每项单独建上下文、关闭缓存、一个 fork。核验退出码、指定用例和预期断言信息，所有失败均为 AssertionError，排除语法、环境、超时及未捕获异常。

共 85 项独立变异命中。每项关闭插件上下文后在原偏移反向替换，校验内存散列、重读三份磁盘文件，再开无插件上下文，各次均 101/101。变异和恢复两列累计耗时分别为 177739 和 175890 ms，含启动和关闭测试上下文。行内列出目标变异散列的前 12 位。前后完整 SHA256 相同。

- B `fb17f5fbf157f555ac4fa001cc7e34bf66390a258c06df9de3315b7a4fb300cd`
- Q `a9aea0fc5f113978e20d6d5b3f8733ce422c87cc215a752028392b21c1890af3`
- T `a6f4a21422b6375ef66372f6d0170ce1b13c9b5f031b4e00767ef5f989bf52d7`

M71 直接还原为 warm，触发 22 项断言失败，其中换号、最后一端离开和关机均实际多发了原输入。M72 抓到仅保留启动后复核时仍拉起驱动。M73 抓到仅保留启动前复核时多发。M75 在引擎注销时仍有运行时检查兜底，实际触发的是读失效状态导致的额外 onError。首次按多发匹配未计入，按误报断言单独验证后计入。M85 跳过两处回调，分别检查改期、后台、压缩、卡片和改绑定。

| 编号 | 改动行 | 独立变异 | 目标断言行 | 失败数 | 变异 SHA256 前缀 | 变异 / 恢复 ms |
|---|---|---|---|---:|---|---:|
| M1 | B545 | 删除订阅触发 | T131 | 72 | e2813fcdf6e7 | 2065 / 2046 |
| M2 | B545 | 允许异机订阅进钩子 | T254 | 1 | 5b939d15431b | 2207 / 2231 |
| M3 | B545 | 忽略挂接时已中止 | T254 | 1 | c36d84517a9c | 2147 / 2172 |
| M4 | B543 | 跳过 observe 返回后的订阅校验 | T254 | 1 | b0160c6cb58f | 2228 / 2593 |
| M5 | B576 | send 自动挂接也触发 | T262 | 3 | 33341714d435 | 2481 / 2516 |
| M6 | Q27 | 空队列也分配任务 | T272 | 1 | ec1458160b9d | 2277 / 2189 |
| M7 | Q29 | 禁用在途合并 | T287 | 5 | 177a6c2afa6c | 2036 / 2126 |
| M8 | Q30 | 忽略后继订阅 | T131 | 2 | e14dba8fee8f | 2117 / 2076 |
| M9 | Q39 | 断开不扣除订阅数 | T444 | 4 | 9102f596e60d | 2077 / 1864 |
| M10 | Q49 | 完成不卸载临时监听 | T295 | 1 | 1c0ab06491bb | 1817 / 2021 |
| M11 | Q50 | 完成不释放在途项 | T131 | 18 | 304017e56755 | 1870 / 2071 |
| M12 | Q70 | 抢投 Recovery 占用 | T198 | 1 | 07fc78865a27 | 1949 / 1913 |
| M13 | Q70 | 永久拦截同编号新会话 | T131 | 1 | 5c27fa4630de | 1999 / 1834 |
| M14 | Q64 | 忽略 chat 用途 | T356 | 1 | 0951ce819b6d | 1999 / 1845 |
| M15 | Q64 | 忽略本机绑定 | T356 | 1 | 83801daee04a | 1862 / 1915 |
| M16 | Q65 | 忽略空账号 | T356 | 1 | 94f7c55dbc21 | 1930 / 2067 |
| M17 | Q65 | 忽略空目录 | T356 | 1 | baeb55b23373 | 2207 / 1851 |
| M18 | Q65 | 忽略空模型 | T356 | 1 | c43f3fae2a43 | 1841 / 2009 |
| M19 | Q66 | 忽略 stop.error | T340 | 1 | fff86ca224f4 | 1987 / 2007 |
| M20 | Q66 | 忽略 quotaCompact | T340 | 1 | 00718cea3bb0 | 1888 / 1767 |
| M21 | Q66 | 忽略 compacting | T340 | 1 | 10d1a98cc81c | 2471 / 1948 |
| M22 | Q66 | 忽略 retrying | T340 | 1 | a09b71bd4025 | 2235 / 1953 |
| M23 | Q67 | 忽略停止记录账号 | T549 | 1 | 13b65a5b1e55 | 1853 / 2332 |
| M24 | Q67 | 忽略停止记录目录 | T549 | 1 | fd761644acad | 1879 / 1861 |
| M25 | Q76 | 在途校验忽略关闭 | T620 | 1 | 1459f6e303c6 | 2284 / 2040 |
| M26 | Q76 | 在途校验忽略断开 | T444 | 4 | bafb83ea6134 | 2128 / 2215 |
| M27 | Q76 | 不核对当前观察者 | T444 | 2 | cb373c289583 | 1993 / 2115 |
| M28 | Q76 | 忽略同内容 stop 重写 | T761 | 1 | 24c797ac3339 | 2005 / 1855 |
| M29 | Q77 | 忽略宿主关停 | T306 | 1 | dfaaecc32599 | 1998 / 1796 |
| M30 | Q77 | 忽略全局排空 | T306 | 1 | 217b86c42a05 | 1850 / 2346 |
| M31 | Q77 | 忽略全局暂停 | T306 | 1 | e1d36166fbb3 | 2612 / 2723 |
| M32 | Q77 | 忽略会话排空 | T306 | 1 | 0bf6049ffac8 | 2319 / 2484 |
| M33 | Q77 | 忽略会话暂停 | T306 | 4 | e4eb3188f868 | 2551 / 1672 |
| M34 | Q78 | 不核对换号前后记录对象 | T444 | 1 | e26a92e67531 | 1651 / 1739 |
| M35 | Q79 | 不核对观察者账号 | T444 | 2 | 421c8c1bae42 | 1684 / 1783 |
| M36 | Q80 | 忙时也进入空闲检查 | T583 | 1 | 7e51f5317bcf | 1707 / 1671 |
| M37 | Q80 | 忽略刚完成的新轮 | T444 | 1 | 40ea8350c612 | 1924 / 1698 |
| M38 | Q80 | 只认队首，忽略串行等待时队尾撤回 | T680 | 2 | 15da05954f40 | 1692 / 1703 |
| M39 | Q81 | 外部空闲覆盖启动中 | T386 | 1 | 7cba6e250a37 | 1556 / 1768 |
| M40 | Q84 | 忽略 heldReason | T323 | 2 | 3acc8388df2f | 1681 / 1671 |
| M41 | Q84 | 放行 held | T323 | 1 | 4af61c35f4d6 | 1993 / 1712 |
| M42 | Q84 | 放行 started | T323 | 1 | b4c3abd48073 | 1763 / 1703 |
| M43 | Q86 | 拒收后允许换号重投 | T600 | 1 | e960f7333338 | 1580 / 1661 |
| M44 | Q86 | 允许接管热驱动 | T386 | 1 | b70145a934e1 | 1843 / 1711 |
| M45 | Q86 | 允许接管已有完成轮的队列 | T386 | 1 | 5d4d71f8e4da | 1942 / 1809 |
| M46 | Q90 | 跳过共享空闲判定 | T386 | 15 | 0af461eef8a8 | 1992 / 1892 |
| M47 | Q90 | 把原队列也算作冲突活动 | T131 | 71 | 9e8af23af570 | 1787 / 1823 |
| M48 | Q93 | 忽略新增磁盘待答 | T444 | 1 | ea550ba2654a | 1911 / 2550 |
| M49 | Q93 | 忽略磁盘创建时间变化 | T444 | 1 | 5db67e639c93 | 2488 / 2241 |
| M50 | Q94 | 忽略磁盘目录变化 | T444 | 1 | 7937f981345b | 2182 / 2372 |
| M51 | Q94 | 忽略改模型 | T444 | 1 | e532fb019367 | 2283 / 2323 |
| M52 | Q94 | 忽略磁盘换号 | T444 | 1 | f8bb2d8b593a | 2367 / 2785 |
| M53 | Q93 | 忽略用途变化 | T444 | 1 | cc4944cad446 | 3024 / 2850 |
| M54 | Q97 | 无视 canResume 返回假 | T491 | 1 | 4becc9d7c9a2 | 2795 / 3469 |
| M55 | Q97 | 宿主检查返回后跳过复核 | T516 | 2 | 58a8ac0dfbe9 | 2624 / 2755 |
| M56 | Q98 | 吞掉账号校验错误并启动 | T467 | 3 | 102a417823bc | 2548 / 2495 |
| M57 | Q99 | 去掉账号检查后的最终复核 | T444 | 19 | b177cb5b9b57 | 2804 / 2046 |
| M58 | Q101 | 不记原条目所属账号，误挡本次启动 | T131 | 30 | 4f7b2dc16673 | 1869 / 1865 |
| M59 | Q102 | 跳过 resumeQueue | T131 | 48 | 597b2b635ad3 | 1795 / 1964 |
| M60 | Q46 | 吞掉投递失败 | T494 | 8 | 28f88a4cda2a | 2004 / 1885 |
| M61 | Q118 | 关闭时不等在途任务 | T513 | 1 | 2fe4c2634763 | 2179 / 2187 |
| M62 | Q117 | 不关闭接管入口 | T620 | 2 | 12189e64de80 | 2171 / 2105 |
| M63 | Q90 | 抹去退出中的驱动状态 | T306 | 1 | a3ce046b1525 | 2073 / 2187 |
| M64 | Q90 | 抹去宿主后台活动 | T306 | 2 | afa35e4e49b6 | 1936 / 1974 |
| M65 | Q90 | 抹去运行中委派 | T306 | 2 | fdf1ef406a41 | 2472 / 2062 |
| M66 | Q90 | 抹去宿主压缩 | T306 | 4 | ab1b30631361 | 1948 / 1877 |
| M67 | Q90 | 抹去待答卡片 | T386 | 3 | 45c46aa3c5f8 | 1885 / 1843 |
| M68 | Q90 | 抹去运行时后台任务 | T386 | 1 | fc964b38a78f | 1943 / 1775 |
| M69 | Q90 | 抹去运行时待答 | T386 | 1 | cbed684240ae | 2280 / 1878 |
| M70 | Q90 | 抹去运行时压缩 | T386 | 1 | afb51fa27f8f | 2058 / 1821 |
| M71 | Q102 | 退回 warm，换号和全员离开都误投 | T680、715、781 | 22 | faf492bc6807 | 2071 / 1850 |
| M72 | Q103 | 仅启动后检查，暂停时也启动驱动 | T681 | 4 | e7494b515f3d | 1845 / 1969 |
| M73 | Q103 | 仅启动前检查，最后一端离开仍投递 | T715、761、781、795 | 12 | b77d2a692dd1 | 1925 / 1897 |
| M74 | Q91 | 忽略未广播的磁盘改期 | T761 | 1 | 17c7094ddb6b | 2001 / 1851 |
| M75 | Q78 | 忽略注销中的引擎，向已关闭会话取状态导致误报 | T766 | 1 | e40686e14405 | 1942 / 1932 |
| M76 | Q78 | 不查注册中心句柄有效性 | T878 | 1 | fa205aa6d842 | 1969 / 2119 |
| M77 | Q104 | 忽略启动中出口失效 | T761 | 1 | 927e26656b5f | 2101 / 2353 |
| M78 | Q45 | 将删掉的句柄上报为失败 | T860 | 1 | 3278a7a51f1c | 1941 / 2128 |
| M79 | Q45 | 把有效句柄关闭错误也吞掉 | T892 | 1 | 3d46d092fa87 | 2328 / 2152 |
| M80 | Q26 | 其他本机库也挂检查 | T905 | 1 | bb0f2175640d | 2217 / 2077 |
| M81 | Q26 | 已中止信号也挂检查 | T907 | 1 | 747cfed2e73f | 2197 / 2183 |
| M82 | Q26 | 入口关闭仍挂检查 | T909 | 1 | 3028c28d2014 | 2699 / 2177 |
| M83 | Q103 | 把本次刚拉起的 live 也拒绝 | T131 | 30 | a382c1f5ef44 | 2566 / 2080 |
| M84 | Q103 | 误拦拒收后原批次的剩余输入 | T131 | 2 | 6194a4345495 | 2055 / 2767 |
| M85 | Q102 | 串行及启动后不再听从宿主检查 | T680、761 | 17 | 596023f38f29 | 2286 / 2249 |

## 开放订阅与实测事件顺序

换号修复 `5a9f01f3` 提供了带投递前检查的本机入口。切换宿主须在 `await runtime.start()` 完成、共享的队列钩子和桥都装好之后，再向连接分发订阅。启动过程中收到的请求应由宿主挡在入口外。关停时先同步撤下入口，避免旧连接在 `dispose` 之后再进入 `handle`。本包没有修改 `server.ts`、`http.ts`、旧 Manager 或启动链。未注入钩子的生产路径没有因此开始交付冷队列。

1. 本机连接 A 调用 `bridge.addClient(client)`，再调用 `bridge.handle(client, { t: 'subscribe', sessionId })`。同连接上相同机器、相同会话的旧订阅先撤销。`observe` 返回后核对订阅仍是当前实例，先挂 `main.watch`，再启动事件转发，最后将本次信号交给 `onSubscribe`。桥不会等页面收到快照才检查队列。实测首次 `canResume` 早于 A 收到 `stop(waiting)` 和两条输入的 `queue` 帧。见 `consumers/bridge.ts:217–225,256–268,517–545,608–629`。
2. 驱动启动被闸门阻塞时，B 也订阅，收到两条输入的快照。对 A 调用 `removeClient` 后，A 的信号中止。B 仍订阅时，放行启动后只有一次宿主检查、一次启动。先后只交付 `old-1` 和 `old-2` 各一次，系统消息 0。
3. 另一次在放行前对 B 再发 `{ t: 'unsubscribe', sessionId }`。两个信号均已中止，启动返回时复核拒绝投递。再轮询一次仍为 0，waiting 和两条输入均保留。B 再次显式订阅后重新检查，复用同一驱动，再次收到两条输入的快照，然后按原顺序交付。若改为主动发送，更新队列会解除 `queueHeld`，按 `old-1 → old-2 → new` 交付。见 `host/recoveredQueue.test.ts:708–761,828–850`。
4. 两种交付中，通过 `optionsFor(info).onEvent` 记录开轮、队列、消息和结束四类事件，每轮依次为 `turn.start → queue → message → turn.end`。第一轮的 `turn.start` 处理清除 waiting 并广播空 stop，B 的队列从两条变为仅 `old-2`，再变为空。两轮后内存和库中队列、stop、inflight 均空。驱动调用与异步观察者回调没有统一时序，不能据观察者尚未收到上一轮的 `turn.end` 判定驱动提前投递。见 `consumers/main.ts:120–149,202–213` 和 `runtime/session.ts:196–210,218–244`。

补充观察使用 `5a9f01f3` 的独立物理副本。由 `e26f3a00` 补齐该提交 10 个文件，逐一核对 3,042 个 Git 文件后只叠加本包四文件，依赖无链接。单独的临时用例取本包测试 1–139 和 645–668 行夹具，记录订阅信号、驱动请求、主观察者和 B 的帧，断言两条路径的回合事件、队列顺序、宿主检查次数及全退后的零投递和驱动复用。使用文件 SQLite 关库重开、真实 MainRuntime、桥和 Session，客户端为内存对象，驱动受控。未开放网络端口或启动生产服务。以副本 Vitest 执行 `run --root <观察目录> --config <副本>/server/vitest.config.ts --no-cache <观察目录>/order.test.ts --maxWorkers=1 --minWorkers=1`，2/2 通过，1.24 s，外层 2,657 ms。这两项独立于共享全量。

## 独占窗口自测

在 `engine-v2` 共享工作树、HEAD `5a9f01f3` 上执行。两个命令各用独立临时 HOME、用户配置、缓存、TEMP 和 COSYEE_HOME，COSYEE_PORT=0，禁用定价及上游抓取。执行前核对本包四文件 SHA256 与并行阶段记录一致，沿用当时的定向和变异数据。

```text
node F:/Cosyee-engine/node_modules/vitest/vitest.mjs run --root F:/Cosyee-engine/server --no-cache F:/Cosyee-engine/server/src/engine/ --maxWorkers=4 --minWorkers=1
node F:/Cosyee-engine/node_modules/typescript/bin/tsc -p F:/Cosyee-engine/server/tsconfig.json --pretty false
```

共享首轮 engine 106 个文件通过，2,304 项通过，既有 7 项跳过，失败 0。耗时 55.74 s，外层 56,379 ms，含本包 105 项。跳过项为 conformance/capabilities 3、conformance/skip-cleanup 2、Claude 1、ACP 1。server tsc 无诊断，退出码 0，外层 23,482 ms。共享结果包含其他在制包。独立副本只用于上述补充观察，未重复执行全量或 tsc。本包自测通过，待独立复验。
