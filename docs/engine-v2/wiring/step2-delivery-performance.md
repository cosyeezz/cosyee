# 第 2 步 · 首增量、补发与持久化交付

对应 [验收标准](../plan.md#六验收标准) 与 [A1](./A1.md) 的会话运行时和补发窗口。只接本机模拟驱动，复用真实 Session、文件 SQLite、MainSessions 与 EngineSocketBridge。客户端终点是同步 send 回调。独占自测的首增量和补发均达标，待独立验收。未启动宿主服务、真实 CLI、模型、网络或 VM，也未计浏览器渲染。

## 运行方式

在 engine-v2 工作树的独立进程中把 TEMP/TMP 指向本次新建的 cosyee- 临时目录，COSYEE_HOME 指向其中独立的 cosyee- 子目录。PORT 和 COSYEE_PORT 都设为 0，COSYEE_NO_PRICING_FETCH 和 COSYEE_NO_UPSTREAM_FETCH 都设为 1。server 测试配置还会逐文件隔离 COSYEE_HOME。每个对照组单独建库、注册适配器，断开客户端后依次释放观察者和注册表。

```text
npm --prefix F:/Cosyee-engine/server run test -- --no-cache --no-file-parallelism --pool=forks F:/Cosyee-engine/server/src/engine/runtime/deliveryPerformance.test.ts F:/Cosyee-engine/server/src/engine/consumers/bridgePerformance.test.ts
```

- 默认 13 项只验语义。进程内设置 `COSYEE_DELIVERY_PERF=smoke` 可打印同一批小样本。
- 空载窗口设 `COSYEE_DELIVERY_PERF=1` 另注册 6 项独占实测，保留普通项，无 skip。先打印 `[delivery]` JSON，再按未舍入的数据判定。超标先核对负载、两段延迟和同轮直调，保留失败记录再复验。
- 要比较回收后的堆，用本地 Vitest 2.1.9 的 `startVitest` 传同一对文件过滤器，root 为上述 server 目录，禁用 watch、cache 和 fileParallelism，pool 取 forks，`poolOptions.forks.execArgv` 传 `['--expose-gc']`。gc 为 false 时只记录进程瞬时内存。CPU 忙碌比例取每项测试前后各逻辑核累计空闲时间与总时间之差，短时采样受系统计时粒度影响。

## 计时与完整性

- `runtime/deliveryPerformance.test.ts:27-145` 分开建立热会话和重启的直调、运行时实例。每对输入、增量剧本一致，交替先跑的一侧。热路径从 prompt 或 bridge.handle(send) 前计时。重启路径先关闭驱动，直调计入重新 start，运行时由 send 触发重启，检查实际启动次数。保留同一会话和库，不计关闭或宿主进程重启。
- 复用 assistantText，只有顶层 stream_event / content_block_delta / text_delta 的非空文本触发首时戳。逐轮核对首尾两段，排除空串、思考、工具参数、工具内回答和完整 assistant。完整消息下一轮事件循环才发。运行时在 onEvent 和客户端回调分别打点。每种模式预热 10 对后采 100 对，按升序第 ceil(p × n) 位取 p50/p95。逐对相减后取 p95，目标 ≤50 ms。
- `consumers/bridgePerformance.test.ts:8-103` 先开轮并发一条探针，再以有效非零 after 从下一帧开始。计时前填满 10,000 条独立的 1,024 字节正文并等共享观察者追平。对 events 直读与 bridge.handle(subscribe) 各建新实例，交替先后顺序。计时从同时发起到最后一个消费者收完，含正文序列化比对。逐帧核对会话、epoch、连续 seq、完整载荷和最终总数，排空后再查尾部重复。1 路和 4 路各 20 对，每轮最慢客户端均须 ≤1,000 ms。
- `runtime/deliveryPerformance.test.ts:147-331` 核对跨轮迟到用量和旧进程回报。批量测试每会话同时投 4 条，每条输入 1 KiB，1 路与 8 路各发共 800 条。SQLite 用真实 Store 逐轮写用户和助手各一帧，同时投不应落库的增量。分别测 1 万、5 万帧的尾页 16 条与全读，核前一页边界、回退、删除、等量重填、关库 WAL/SHM 消失及重开全读。
- `consumers/bridgePerformance.test.ts:105-254` 仅暂停一条订阅第一次取帧后的推进。分别以 3 条和 4,096 字节限窗，快端仍收齐 1 至 7。慢端超窗后收到快照尾部 5 至 7 和实时第 8 帧，边界游标补齐 5 至 8。覆盖并发 watch、断连与连接内同 id 重订、同步抛错和载荷隔离。
- `consumers/bridgePerformance.test.ts:256-317` 同一窗口记录订阅前、活跃、断开、释放共享观察者后的内存和监听器，移除后再发事件确认无投递。另建实例用 async_hooks 追踪订阅期间创建的 Timeout，包含 unref 计时器，避免钩子干扰内存采样。

## 2026-12-18 独占自测

以 `885acdbd` 的独立物理副本和独立 npm 依赖为准，无链接。只叠加本包文件，逐一核对 SHA256。共享树另有在制改动，未纳入实测。Windows x64，Node 24.22.3，16 逻辑核，Vitest 2.1.9 串行 forks，暴露 GC。19/19 通过，耗时 57.98 秒。可用内存 86,729 至 87,205 MiB，首增量、批量、SQLite、补发、watch、订阅六项的全机 CPU 忙碌比例依次为 68%、75%、52%、42%、35%、28%。独占调度仍有背景负载。以下对照用于估算这条本机交付路径的增量，缺少改造前后各真实引擎的配对数据，不能据此判定全部引擎无回退。

### 首增量和补发

时间单位为 ms，各格为 p50 / p95。首增量每种模式预热 10 对、测 100 对，新增取同一对客户端减直调。分段各自计算分位数。

| 模式 | 驱动直调 | 客户端 | 配对新增 | send 至发布 | 发布至客户端 |
|---|---|---|---|---|---|
| 热会话 | 0.0048 / 0.0087 | 0.7350 / 1.0665 | 0.7304 / 1.0625 | 0.5973 / 0.8760 | 0.1341 / 0.1966 |
| 驱动重启 | 0.0062 / 0.0121 | 0.8482 / 1.2591 | 0.8405 / 1.2470 | 0.7213 / 1.1029 | 0.1283 / 0.1856 |

| 每端 10,000 帧 × 1 KiB | events 直读 | bridge 补发 | 配对新增 | bridge 最大值 |
|---|---|---|---|---|
| 1 端 | 62.4528 / 73.9747 | 60.5190 / 81.2161 | −2.4242 / 15.1057 | 89.5851 |
| 4 端 | 221.7737 / 265.0274 | 222.1149 / 268.4738 | −0.4011 / 24.9279 | 314.1706 |

首增量新增 p95 均低于 50 ms。补发每轮均低于 1 秒，无截断、重复、错序或载荷差异。配对中位数略负可能受 JIT、GC 和调度波动影响，不能认定桥接提速。

### 批量、文件增长和回收

以下为各阶段单次观测，只对正确性和释放状态设断言。等量 800 条消息，1 路用时 1,123.8252 ms，711.8545 条/秒。8 路用时 1,083.7014 ms，738.2107 条/秒。每路历史和投递有序，无待发残留。迟到用量回写原轮，旧驱动回报未改变新轮结果。

| SQLite 帧数 | 本段写入 ms | 尾 16 条 ms | 全读 ms | 4 KiB 页数 | 主文件 / WAL 字节 |
|---|---|---|---|---|---|
| 0 → 10,000 | 2,753.4403 | 3.9495 | 114.4314 | 3,812 | 15,515,648 / 4,169,472 |
| 10,000 → 50,000 | 11,450.8016 | 17.9153 | 641.4877 | 19,069 | 78,073,856 / 4,169,472 |

回退至 10,000 帧耗时 390.9904 ms，删会话 118.0239 ms，重填 50,000 帧 13,684.4070 ms。总页数维持 19,069，空闲页 15,242 → 19,046 → 0，WAL 采样达 19,059,152 字节。关闭后主库 78,106,624 字节，WAL 和 SHM 均消失。重开后尾页 11.1770 ms，全读 495.6073 ms，逐帧校验通过。5 万帧同步全读占用调用线程数百毫秒，后续应评估长历史场景。

### 慢订阅基线和断连

在第 1 帧后暂停，订阅水位为第 3 帧，连续调用 refreshDecisions，再发第 4 帧并恢复。轻量样本 4、8 次刷新后分别有 4、8 条 deferred。独占实测 2,048、4,096 次后分别积压 2,048、4,096 条，恢复后交付 4,096 条并清零。堆从 16,250,048 增至 16,478,848、16,667,424 字节，排空并清除接收端引用后为 16,302,512 字节。

`consumers/bridge.ts:245-252,289-294,353-369` 初始化期间逐条 push，没有容量上限。长时间不追平会扩大积压，留后包处理。积压规模仅作基线。回归断言要求先补齐水位，再按递增顺序收到 watch 的最新全量状态，随后收到实时第 4 帧，允许合并被后续版本覆盖的全量刷新。

| 256 端订阅阶段 | 客户端 / 订阅 / 监听器 | 等待者 | 堆净增 B | RSS 净增 B | external 净增 B | 新建后仍存活的 Timeout |
|---|---|---|---|---|---|---|
| 活跃 | 256 / 256 / 256 | 257 | 1,349,416 | 122,880 | −335 | 0 |
| 断开 | 0 / 0 / 0 | 1 | 31,968 | 249,856 | −335 | 0 |
| 释放共享观察者 | 0 / 0 / 0 | 0 | 45,928 | 438,272 | −335 | 0 |

订阅前基线为堆 16,410,272、RSS 662,253,568、external 4,615,597 字节。另测计时器总创建数为 0。断开后 watch 和消息均不再投递。进程内存受分配器和 GC 影响，单次释放采样无法排除长期泄漏。

## 2026-12-18 轻量试测

Windows x64，Node 24.22.3，16 逻辑核，Vitest 单文件串行、fork 暴露 GC。各项 CPU 忙碌 48% 至 80%，可用内存约 84 GiB。共享工作树实测，基线取同机同剧本直接调用，未测改造前真实 CLI。5 对样本的 p95 即最大值，不能外推至独占负载或据此判定无回退。

| 预热 2 对、采 5 对，单位 ms | 直调 p50 / p95 | 客户端 p50 / p95 | 配对新增 p50 / p95 |
|---|---|---|---|
| 热会话 | 0.0074 / 0.0120 | 0.8923 / 1.0174 | 0.8849 / 1.0080 |
| 重启 | 0.0144 / 0.0213 | 0.9348 / 0.9532 | 0.9195 / 0.9388 |

- 64 帧直读与桥接，1 路分别 0.636、2.226 ms，4 路分别 1.517、1.791 ms。16 条批量消息，1 路 561 条/秒，2 路 638 条/秒。
- 32 → 64 帧，4 KiB 页数 32 → 43，尾页 0.745 → 0.566 ms，全读 0.544 → 0.553 ms。回退、删除、重填后的空闲页依次为 11、22、0，关库主文件 176,128 字节，WAL 和 SHM 消失。
- 8 路订阅时堆净增 23,864 字节，移除后相对基线为 −19,800 字节。RSS 分别净增 45,056、57,344 字节。监听器 8 → 0，等待者 9 → 1 → 0。内存数字只作观察，不据一次 GC 推断泄漏。

## 隔离变异复核

Vitest Node API 仅收集对应的新测试文件，Vite pre-transform 逐次严格匹配一个规范化绝对路径和一处原文，在内存里替换。每项独立进程，命中 1 次，退出码 1，均为断言失败。撤掉插件后 13/13 通过。每轮复算 4 个生产文件及 3 个测试文件的 SHA256，逐文件与变异前一致。

| 变异处 | 实测失败依据 | 新测试行号 |
|---|---|---|
| runtime/events.ts:22 满额即淘汰 | 尾部丢第 5 条 | bridgePerformance:145 |
| consumers/bridge.ts:397 不转发 stream_event | 仍有最终回答，增量数组为空 | deliveryPerformance:113 |
| runtime/events.ts:92 去除逐订阅克隆 | 正常订阅读到被改写的第 2 条 | bridgePerformance:253 |
| consumers/bridge.ts:366 提前一帧放行 | 第 3 条变成 decisions | bridgePerformance:195 |
| consumers/bridge.ts:522 不停旧订阅 | 旧第 2 条混入重订 | bridgePerformance:228 |
| runtime/session.ts:325 漏写助手帧 | 重开后只剩 3 条用户帧 | deliveryPerformance:180 |
| runtime/store.ts:307 倒序读历史 | 前页末条并非预期助手帧 | deliveryPerformance:267 |
| consumers/bridge.ts:232 不隔离 send 抛错 | 只尝试序号 3、4，缺 5、6 | bridgePerformance:252 |
| runtime/session.ts:392 忽略驱动代次 | 旧结束事件使新回合结果变为 error | deliveryPerformance:171 |
| consumers/bridge.ts:397 同一消息发两次 | 第 2 帧仍为 seq 3 | bridgePerformance:67 |

下表取自独立副本，撤掉插件后及全量后再次核对，逐文件一致。相比轻量阶段，独立基线中只有 store.ts 的生产指纹变更。独占窗口开始时共享树的 session.ts、store.ts 和 bridge.ts 相比轻量阶段均有变化，其中 session.ts 和 bridge.ts 还与独立基线不同。共享树生产文件未写入。

| 相对 server/src/engine 的路径 | 两次 SHA256 |
|---|---|
| runtime/events.ts | `B3A2621552E94C8C1A8F4EA79C9C88FC24A65D26E5A958D71957848BF7BFD40C` |
| runtime/session.ts | `EC931FB2D8DF5497D99AF5809D07B094F1C18ACBBE05FEE989752316A55FCE04` |
| runtime/store.ts | `E74CF73BC9A1C2AE5EE7488B2BD73774EC2C182B508A61F5180476BFF5CCDB1C` |
| consumers/bridge.ts | `71764C3D57F9A4C54265E208E9163285144C8EB22A2C9064529FA16191EBD07D` |
| runtime/deliveryPerformance.test.ts | `AB2433F950B067364C67B4857A374915B99485CD42702A748AA9298FE5299559` |
| consumers/bridgePerformance.test.ts | `F29414CE8D18F54CF0C9DA971FA87D7F01C9B1A9C7B1D23FB060870FDF958B16` |
| runtime/deliveryPerformanceFixture.ts | `5D608B065B7DE2128D9484DCC96A35C28F3AE232EEB44197614C333E34B46CEF` |

## 全量自测

在同一独立副本中关闭重型开关，沿用隔离的临时目录、用户数据目录、端口 0 和禁抓取设置。以下 `<root>` 代表本次副本绝对路径。

```text
node <root>/node_modules/vitest/vitest.mjs run --root <root>/server --no-cache <root>/server/src/engine/ --maxWorkers=4 --minWorkers=1
node <root>/node_modules/typescript/bin/tsc -p <root>/server/tsconfig.json --pretty false
```

engine 一次通过 82 个文件，1,583 项通过，7 项既有跳过，耗时 54.87 秒。跳过分布为 conformance/capabilities 3 项、conformance/skip-cleanup 2 项、claude 和 acp conformance 各 1 项。本包 13 项全过，无新增跳过。server tsc 退出码 0。
