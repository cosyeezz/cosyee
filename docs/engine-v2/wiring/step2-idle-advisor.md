# P1-d2 闲置顾问与本机投递

本包提供 `server/src/engine/host/idleAdvisor.ts`。MainRuntime 装配、通用压缩分派顺序和生产入口留给后续接线包。复用 `5a9f01f3` 的本机串行发送和 `885acdbd`、`3b4af180` 的看门狗接口，不增加协议或驱动定时器。

## 接入顺序

1. 每个宿主只建一个 `new IdleAdvisor({ registry, mains, ... })`。它持有唯一的 `watch: IdleCompact`，提供 `sessions/live/advisor/send`。其余参数沿用 `IdleCompactOptions`。设置读写与广播走 `watch`，时间和计时器与宿主共用。
2. 在发送、排队、暂存入口同步调用 `idle.onMessage(id, messageId)`。先记本机序号和当前或末轮 ID，再等匹配消息开新轮。只有顾问正在交付的检查 ID 豁免，来信自报的 origin 不作凭据。拒收后取消 ID 豁免，保留同一空闲期已尝试标记。
3. 只用本机主会话已有的单条事件流。在 `consumers/main.ts:124` 更新镜像后同步传入**同一个事件对象**，包括首份快照。用量覆盖沿用镜像的请求位置，不能在中间另造副本。不要再订阅事件或转入桥补发。轮末只取一次焦点，调用 `idle.onEvent(event, focus)` 后再决定通用分派。现有 `:135` 已取焦点，末尾的 `:149` 回调单独使用会晚于通用分派。
4. 普通轮末由宿主调用 `idle.watch.schedule(id)`。命中闲置轮时按 `step2-d2-idle.md` 处理返回值、请求原件、`bindCompact/finishCompact` 和静默收尾，禁止自动续跑。重连快照不能认领压缩轮。用户接手保留普通收尾。
5. `quiescent(id)` 要同步覆盖宿主关闭、排空、暂存、恢复、切换、待发与 held、卡片、后台、委派、额度和宿主压缩。可以组合 `MainSession.retryIdle()` 与 `isSessionIdleForRetry`，还须检查外部占用。顾问另查本机 pending、队列、请求、运行中压缩、后台和驱动状态。不要在判静止时恢复会话。
6. 驱动退出调用 `idle.forget(id, 原live)`，流内的 `closed` 和异常释放的 `status: exited` 也会清理。删除会话调用 `idle.forget(id)`。网页取消订阅不释放宿主。宿主关闭时先 `idle.dispose()` 再关闭注册中心。

## 归属和时段

- `runtime/index.ts:232` 的 `peekLocal` 只取已存在的本机 chat。控制器、Session、live 和回合均须匹配。驱动重启可能沿用 epoch 和末轮，单靠时间戳或快照无法证明归属。未亲见运行中回合时，仅接受仍在流尾的轮末。观察断档只复用同一 live、同一末轮和压缩边界上已经核实且快照吻合的回复。
- 用量的信封和 `data.turnId` 都须匹配。只取非估算主请求，按 input、output、cacheRead、cacheWrite 的有效正数相加。`cacheWrite1h` 已计入 cacheWrite，只有它为有限正数才给 3 600 000 ms。与旧 `claude/compactAdvisor.ts:167–175` 不同，不推断五分钟或沿用前一请求的 TTL。同请求修正可更正占用，不延后首次回复时间。压缩完成将占用清零，同轮迟到点不能恢复，等新轮重新取证。
- `runtime/session.ts:566–576` 的 `send(message, ready)` 在串行队列内启动前与 prompt 前复核绑定、驱动、控制器、回复、序号、设置、静止和 [50, 60) 分钟窗口。取消按冲突抛给看门狗回滚 quiet。保留旧的单次尝试，新消息或新普通回复才可开启下一周期。Claude 默认回收从轮末算 30 分钟，已回收时不为检查冷启。

## 本包验证

定向运行 `npm run test -w server -- src/engine/host/idleAdvisor`，使用独立临时 HOME、COSYEE_HOME、端口 0 和文件 SQLite。受控驱动、真实 Claude 适配器与内存 FakeClaude、CodeBuddy 用量解析和桥重连共 92 项通过。78 项独立内存替换均由对应业务断言检出。未连接真实模型、服务或浏览器。

同一宿主 16 个计时经 8 条新消息、4 个驱动退出和宿主关闭释放至零，观测配对 16 次。1,000 个普通消息帧未查询本机会话。顾问读取与设置重排未读取历史、执行 SQL 或复制状态，每次只访问一个用量槽。这是定向行为检查。独占窗口再按相同运行时、调度器、计时器与会话规模对照原看门狗，测登记、释放、堆占用和普通帧增量耗时。本阶段没有吞吐、延迟或内存实测结论。
