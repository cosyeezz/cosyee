# P1-d2-idle 闲置预压缩与静默收尾

本包提供 `server/src/engine/consumers/idleCompact.ts` 的 `IdleCompact` 和 `publishTurnEnd`。生产入口、MainRuntime、MainSession 和桥尚未装配。d1B 的驱动回收保持原样。

## 装配顺序

1. 每个宿主建一个实例。注入 `now`、`setTimer(fn, ms, value)`（透传第三个参数给 `setTimeout`）、`clearTimer` 和调度器的 `observe/unobserve`。每个有效计时对应一个 `session.engine.idle-compact:<id>` 观测，撤销时只撤本项。关闭宿主调用 `dispose()`。
2. `live(id)` 必须同步返回当前真实存活的驱动对象（本机 `Session.live`），缺失或无法证明存活时返回 `undefined`。禁止以观察者存在、可恢复或重试谓词通过来代替。不要在查询中启动、预热或恢复会话。驱动退出立即 `forget(id, 原驱动)`，删除时 `forget(id)`。事件流的 `closed` 在驱动已清空时也会释放。旧 Manager 在退出时移除 runner，旧计时器可留到第 50 分钟再被 alive 检查拦截。新层主动撤计时，即使 MainSession 还在也不会为检查唤醒冷会话。
3. `advisor(id)` 提供同一主会话当前用量、最后助手时间与明确的缓存 TTL。按当前回合归属过滤迟到修正，排除子代理、压缩用量和估算。只有明确的 1 小时证据才传 3 600 000 ms。现有协议可用可靠的正数 `cacheWrite1h`，它已包含在 `cacheWrite` 中。缺失时不要从缓存总量、窗口、上下文刷新时间或引擎名推断 TTL。压缩边界后用量归零。顾问、计时和静默标记均不跨重启恢复。
4. 常规回合结束更新顾问后 `schedule(id)`。检查窗口为最后回复后 [50, 60) 分钟，早到重排，过期丢弃。用量达到阈值才发送。`quiescent(id)` 必须同时检查宿主和会话的关停、排空、暂存、切换、恢复、真实驱动空闲、已接收未开轮的 busy，以及全部队列（含 held 和持久化待发）、提问/计划等卡片、后台任务、委派、额度和宿主压缩。可组合 `MainSession.retryIdle()` 与 `isSessionIdleForRetry`，后者允许冷会话，单独使用不够。
5. 新消息进入发送或排队路径时调用 `onMessage(id, messageId)`。只豁免本次生成的检查 ID，用户接手立即取消计时或撤销 quiet。只有新回复才能开始下一周期。`send(id, message, live)` 使用原消息（`source: 'system'`、`meta.origin: 'idle-check'`），在实际交付点核对同一存活实例和空闲状态，避免异步等待后冷启。不得直接用可拉起冷进程的通用发送入口跨异步间隙交付。拒绝时回滚 quiet、调用 `onError`，沿用旧检查的单次尝试语义。
6. 主会话的单一事件流将 `turn.start`、`compaction`、`turn.end`、`closed` 交给 `onEvent`。轮末只取一次 `decisions.takeCompactRequest(id)`，把结果作为第二参数传入。必须先于 `consumers/main.ts` 当前的通用压缩分派执行，现有末尾的 `onEvent` 回调已经太晚。返回 `undefined` 才走普通分派。命中闲置轮时 `resume` 固定为 false，不发续跑、不叠加阈值压缩，自动压缩已开始或完成时不再压缩。
7. 仅当返回 `compact` 时由宿主保留请求原件、串行独占该次压缩并调用 `invoke('compact', 'start', { focus })`。空字符串也是有效请求。该接口只返回受理结果，宿主确认属于此次调用的 `compaction.running` 带回合 ID 时调用 `bindCompact(原件, 事件)`，对应轮末再取收尾结果。不能把下一轮或其他手动压缩猜作本次压缩。启动失败或没有独立回合的终态用 `finishCompact(原件)`，按原压缩流程清理清单和暂存消息。用户接手后不再静默。
8. 在实际收尾处调用 `publishTurnEnd(结果, effects)`。quiet 跳过未读、置顶、跨机和轮末通知（含起标题），保留 `sessions.changed` 及占用刷新。宿主继续负责停止记录、真实错误、重建和暂存消息投递。

## 设置

沿用同步 `store.get/set`，读取用共享默认值规整。`setIdleCompact(patch)` 对开启值和阈值先校验，失败或写入抛错不更新内存、广播或计时。写成功后撤旧计时，按 `sessions()` 枚举的运行会话重排，保留已检查标记，再调用 `broadcast` 更新全部上下文缓存并仅对订阅者推送。占用帧读取 `idleCompactSettings()` 的副本。

## 定向验证

`server/src/engine/consumers/idleCompact.test.ts` 用可控时钟和真实 Scheduler、DecisionHost 验证时间边界、重入、拒收、旧实例、设置写失败与静默副作用。组合用例接通 RuntimeRegistry、MainSessions、Claude 驱动和内存 FakeClaude。默认回收从回合结束计 30 分钟，缓存从助手用量计 50 分钟。保活条件在回收点后解除，分别验证保活、回收、用户接手、压缩清零和检查后请求压缩。没有启动服务或真实 CLI。

同机 Node 24.22.3，`node --expose-gc --import tsx` 对照旧 `claude/idleCompact.ts`。目标为登记与释放合计不回退、非适用场景零计时/观测、释放归零。相同 ID、用量 50 000、原生计时器、真实调度器观测，预热 4 轮，交替顺序测 31 轮。每列独立取中位数，耗时单位 ms，堆增量为强制 GC 后的 KiB。错开组的助手时间依次减去 `(i × 317) % 3000000` ms。

| 条件 | 会话数 | 登记 旧 → 新 | 释放 旧 → 新 | 合计 旧 → 新 | 堆增量 旧 → 新 |
|---|---:|---:|---:|---:|---:|
| 同时到点 | 1 000 | 1.433 → 1.316 | 0.846 → 0.418 | 2.317 → 1.757 | 421 → 421 |
| 同时到点 | 10 000 | 10.965 → 9.747 | 8.859 → 3.782 | 20.531 → 13.807 | 4515 → 4514 |
| 错开到点 | 1 000 | 2.531 → 2.238 | 1.277 → 0.717 | 3.725 → 2.913 | 423 → 419 |
| 错开到点 | 10 000 | 10.940 → 11.154 | 7.892 → 3.744 | 18.831 → 14.999 | 4519 → 4520 |

错开 1 万登记单项增加 0.214 ms，旧范围 7.970–18.979，新范围 9.256–21.730，存在并发负载和 GC 噪声。有效会话计时与观测均为 N，关闭、5 分钟及未知 TTL 各测 11 轮均为 0。每轮释放后计时、观测和新对象条目均为 0。未测真实模型、全引擎链路、网络、生产广播与持久化开销。
