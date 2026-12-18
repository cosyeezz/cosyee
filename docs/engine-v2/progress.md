# 进度（主代理维护）

## 2026-12-17

- 工作树 `F:/Cosyee-engine`、分支 `engine-v2` 已建，`npm ci` 完成，`@cosyee/*` 链接指向工作树自身。
- 本机条件：Windows 11、WSL 2.7.10、内核 6.18.33.2、无 `.wslconfig`、内存 128 GB、F 盘剩 258 GB、C 盘剩 32 GB（虚拟磁盘放 F 盘）。
- 其他机器：`dane-mac`（macOS）、`office-win`（Windows）。
- 推送、合并 main、发版前要问用户。

### 第 0 步

| 项 | 状态 | 结果 |
|---|---|---|
| ① 盘点（R1–R6、V0 基线、R4 登录态） | 完成 | `research/00`–`08`、`05` |
| ② 契约 | 完成 | `shared/src/engine/contract.ts`、`topology.ts`、`api.ts`，`server/src/engine/contract.ts`（`98750f81`、`7ae4f74d`） |
| ② 能力表 | 完成（必备 9 项七种引擎均为支持，可选项按证据标支持/不支持/待实测） | `capabilities.md` |
| ② 状态折叠、模拟引擎、接口测试 | 完成：95 例通过，独立验收通过（6 种变异全部捕获、全量测试无新增失败），提交 30828b4c | `shared/src/engine/state.ts`、`server/src/engine/testing/mock-engine.ts`、`server/src/engine/conformance/` |
| ③ S1 网络隔离 | 通过 | `research/09-vm-spike-s1.md` |
| ③ S2 真实 Claude 账号（Windows） | 通过 | `research/10-vm-spike-s2.md` |
| ③ kiro.rs 出口查证 | 完成，定为每 Namespace 一个实例 | `research/11-kiro-rs.md` |
| ③ macOS | 未通过（无已登录账号，钥匙串三种做法未实测）→ 按方案 macOS 的 Claude 先只支持直连 | `research/12-macos.md` |
| ③ S3 项目目录提速 | 完成：宿主受限代跑 rg/status/diff，搜索 1.45 倍、枚举 1.65 倍 | `research/13-vm-spike-s3.md` |
| ④ 修订架构稿 | 完成初版 | `docs/engine-architecture-plan.md` |

- 验证脚本与证据在 `spike/engine-vm/`（被 `.gitignore` 忽略，不入库，结论都已写进 `research/`；第 3 步验收按真实实现重新测）。
- 委派注意：账号额度用尽时委派工具会自动换到禁用账号续接（已上报）。遇到额度中断不要用续接，停掉后用允许的账号重派。

### 进入第 1 步前还差
1. （完成）能力表。待实测项由 B、C、D 组在第 1 步实测后再声明。
2. 模拟引擎通过接口测试与独立验收（完成）。
3. 向用户报告项目目录访问慢约 20 倍及 S3 推荐、macOS 的 Claude 先只支持直连（已报告，等用户意见）。
4. 进入第 1 步 A–K 并行开发（任务书 `groups.md`，契约 2026-12-17 冻结为版本 1，之后只增不改）。

### 第 1 步

- 用户 2026-12-17 同意 S3 推荐、放开 Codex 账号 7bb7f23daa 与 dcc40f87c8，要求不再消耗 Claude 额度（implement 用 Codex，verify 用 DeepSeek）。
- Codex 六个账号与 Antigravity 先后用尽；用户 2026-12-17 把 implement 改为 DeepSeek（f887544b11、6073e6db81），十组与修复并行。各组中断时的进度与剩余工作存于系统临时目录 engine-handoff/round3。

| 组 | 状态 | 验收 |
|---|---|---|
| A1 运行时 | 通过，已提交 e73bd14b、fe6d86d4、5c3d4a6e（用量按 turnId 归原回合，分叉与回退同步用量） | 160 例连续 5 轮；7/7 变异；补发 1 万条 81–100 ms |
| A2 链路 | 通过，已提交 | 33/33 连续 5 轮通过；P95 0.068–0.113 ms，补发 1 万条 70–110 ms；6/6 变异捕获；本组类型诊断 0 |
| B Claude | 通过，已提交 fb645930；手动压缩进程可能发现已关闭 Skill，记为待入契约 | 82 过 1 跳过（接口套件 40 过 1 跳过）；复验 6/8 变异，缺口已补测试 |
| C Codex 与 Agy | 状态：已完成，独立验收合格。方案：自定义 Agent 白名单。 | 验收结果：17 处变异抓住 16 处，漏网的已补测试；全量只剩 4 例旧失败。未验证：真实模型回合因账号 429 从未成功，hook 和自动压缩只在伪造响应下验证过。 |
| D 四个 ACP 类 | 通过，已提交 598f490b、e87a57f6（低项：CodeBuddy 固定 deny 补 SkillManage/REPL/子代理/队友/A2A 共 46 项，套件临时目录兜底清理） | 214 过 1 跳过连续 3 轮；接口套件 Pi/CodeBuddy/dsh 41/41、Kiro 40/41+1 跳过；复验 15/15 变异 |
| E 工具与 Skill | 通过，已提交 975d4b7f | 复验 A–G 全过：51 项连续 5 轮；8/8 变异捕获；类型诊断 0；3 处缺陷已修，与旧默认值、插件同名先到先得对齐 |
| F 上层服务 | 通过，已提交 0e4767c0、eb29a95f（换号失败保留最后账号原始错误码） | 委派 75 例；第三轮复验 8/8 变异 |
| G 会话界面 | 通过，已提交 199b8b4f | 35 例；复验 8/8 变异捕获；tsc 0 |
| H 虚拟机 | 通过，已提交 fc373322、88070024（低项：setfsuid 核对、槽位按 netns inode）；host.ts 不加令牌为已接受风险 | src/vm 56 过 9 跳过；WSL 集成 7 过 1 跳过；复验 12/13 变异；事件 P95 1 ms |
| I 出口 | 通过，已提交 2d68a982（.recovery 目录锁协议）及低项（崩溃窗口遗留的死守卫、死 D、锁 tmp 在正常获取时安全清理）；低项未另派复验，留第 3 步覆盖 | 95 过 1 跳过连续 3 轮；8 进程×100 轮三模式 0 双持 0 残留；强杀 20+10 轮恢复；复验 12/12 变异 |
| J 拓扑页 | 已完成；独立验收合格。视图按原型用 React 重做，数据层已提交 34563512、2553ee55；原型 html 暂留，第 2 步删除 | 四档画布尺寸与原型一致；插画、连线、框架区域像素差异为 0；9 处变异全部被测试抓住；前端全量只剩 MailPanel 的旧失败 |
| K 隔离浏览器 | 通过，已提交 ae117e37；宿主 onFailure 回调抛错未隔离，接线时由调用方保证不抛或包裹 | 116 过 1 跳过连续 3 轮；真实 WSL 通过；第三轮复验 10/10 变异 |

已入契约：EngineUsage.turnId?（0072cd73）。

待入契约（第 2 步接线前由主代理统一处理）：
已入契约（见 `docs/engine-v2/contract-notes.md` 的「契约增补（2026-12-17，版本 1 只增）」小节）：
- 套件：原版接口套件已与锁定定案对齐并按 disabledReason 跳过；REQUIRED_CAPS 注释、ToolPolicy.unattended（夹具不再用局部交叉类型）与 conformance/suite.ts 的 afterEach/afterAll 夹具清理已入契约小节。
- I/F/K/H/J/G/WebSocket：KiroEndpoint/KiroEndpoints、EngineAccountInfo.groupLabel/icon/locked（TopologyAccount 保留必填 groupLabel 与局部 kiroId）、浏览器的 attachBrowser/openBrowser、engine.topology 推送帧、会话帧可选 epoch/seq 与 subscribe 可选 after、EngineSessionInfo.resources、ToolPolicy.unattended、ResolvedResources.disabledSkills、ResourceResolver.mcp/skillContent、EngineAdapter.login 已入契约；NamespaceNetwork/SandboxHost 的浏览器入口限制已由 attachBrowser/openBrowser 解决；同 Namespace 多沙箱同号 loopback 端口冲突、unqueue 原文读取、虚拟机不经预览令牌/停止影响/ kind:'none' 组合约束已补注释；changes 批处理入口原已在 `shared/src/engine/topology.ts` 的 `TopologyRequest.changes`。
- C：Codex 登录用的 Placement.forwardLogin 及与 AccountSite.loopback 的方向注释已入契约；HostServices.call 的 op 约定与 Claude compactContext 入参/返回已补注释。
- A2：H 组已提供可重拨桥工厂 `bridgeFactory`，`docs/engine-v2/wiring/A2.md` 已订正。
保持内部（不入契约）：
- 驱动侧内部协议。
- `SandboxClient` / `withSandboxIO` 组合。
- `LinkOptions` / `AcceptingLink`。
- 远程 `connectRemote` / `exposeRegistry`。
- 浏览器 `release(actor)` 与 `VmBrowserOptions`。
留到第 2 步接线：
- Codex 用 `EngineAdapter.login` 包装 `spawnLogin`（需注入 Placement）：已完成，01782f19（Placement 经 `HostOptions.placement` 注入；Agy 不变）。
- `forwardLogin` / `attachBrowser` 的生产实现：已完成，`forwardLogin` 43b88ab2、`attachBrowser` 01782f19；`openBrowser` 已完成（提交 55b91f8e，补测试待复验）。
- `kiroId` 能否用 `loginId` 代替。
- `engine-host` 进构建：已完成，ac709623（纳入 server typecheck；`npm run build:engine-host` 输出 `server/dist/engine-host`，server predev 自动构建；服务端独立包与桌面包都产出 `engine-host/`；`locateEngineHost` 先打包态再开发态，缺失报 `ENGINE_UNAVAILABLE`）。
- 旧顶层 `epoch/seq` 合法游标增量补发缺少断言：已完成，01782f19（bridge 补测试）。

### 第 2 步

| 项 | 状态 | 提交与说明 |
|---|---|---|
| notifier | 合格结案 | `9b0fb3a1` |
| P1-a | 合格结案 | `7f11ba30`、`2518ae3d` |
| 账号投影 | 合格结案 | `559ac4cb`、`46ef4661`、`52ac78a4` |
| automation | 合格结案 | `5db0d384`、`69da1066`、`304a0ec3`、`def3e232`。已接受取消新建会话时多一次 `sessions.changed` / `sidebar.changed` 广播 |
| 知识库更正 | 合格结案 | `9466a15b` |
| ns-entry | 合格结案 | `822dbeaa` → `23a737cb` |
| 通用委派后端 | 独立复验合格 | `cbcca16f`、`a3af029c` → `14f0721b`、`ced8ff36`（两轮复验不合格）→ `503f7a79`（等待在途压缩关闭，补并发回归）→ `19702781` 补测委派在途关闭的同键替换、等待取消与资源释放（定向 47 过，14 处变异均捕获，独立检出引擎 1,472 过、7 跳，server tsc 通过），见 [接线说明](wiring/step2-delegate-backend.md) |
| 浏览器门面 | 合格结案 | `235d60b3` → `1972eb12`，`9937397a` 收紧 stop 顺序与新会话保护断言 |
| 契约只增（onEvent） | 合格结案 | `0264add4`、`5c315ea6`，`9937397a` 补齐 S8 变异复现记录 |
| VM 浏览器安装锁 | 聚合取消独立复验合格 | `8e4ab05f` → `84e9b0c3`（复验合格）→ `3bf7cf68`（聚合取消）→ `06dee542`（隔离桩补测旧任务晚退与读取发行版名时取消，28/28 通过，2 处变异均捕获，引擎 1,461 过、7 跳，server tsc 退出码 0，未测 WSL） |
| oneshot | 合格结案 | `640fec07`，`2ef1683b` 补充验收文档 |
| 收尾小修 | 验收合格 | `5da267da`、`2ef1683b`、`d136c069` |
| 收紧包 | 复验合格 | `9937397a`、`d8431029` |
| P1-d1A | 原独立复验不合格，待二修复验 | `529ee5fb` 停止状态持久化与重启恢复 → `0c1cb116` Q7 匹配新投递后撤下旧待答，补 V1 末轮回填、V9 恢复批次保护（自测定向 86 过，另测主会话 38 过，15 处变异均捕获，独立副本引擎 1,487 过、7 跳，server tsc 通过）。独立复验 Q7 普通路径、V1、V9 通过。文件 SQLite 清空遗留请求时写失败，内存状态与磁盘不一致。q2 和多条 stale 请求的关闭原因两处变异存活，见 [接线说明](wiring/step2-d1a.md) |
| P1-d1A 二修 | 二修独验不合格，待修 | `529ee5fb` → `0c1cb116` → `7e37db81`。旧请求随开轮提交后撤卡，落盘失败保留旧卡与快照，隔离已受理的故障轮并补确认。补非首项 q2 的撤回和抢发保护、多条 stale 逐项关闭原因。定向 398 过，46 处变异均捕获。`c49054b2` 共享树首轮引擎 2,615 过、既有 7 跳，修正测试回调类型后复跑 114 文件、2,624 过、既有 7 跳，server tsc 通过，见 [接线说明](wiring/step2-d1a.md)。独验 Q7、B1、B2、V1、V9 通过。开轮失败仍在线时，真正待答的合法关闭被丢弃，后续新发报 `CONFLICT`。定向 375 过，89 文件 1,894 过、7 跳，server tsc 0，49 处变异命中，性能未核。 |
| P1-d1B | 小修独立复验合格 | `3e8b6241` 到期轮询、统一空闲判定与 Claude 空闲回收 → `931e107c` 补测到期重试发送被拒并校正回收时间线（定向 125 过，14 处变异均捕获，独立检出引擎 1,463 过、7 跳，server tsc 通过），见 [接线说明](wiring/step2-d1b.md) |
| P1-d1C | 原包验收不合格，整体待复验 | `272a1179`、`44655262` 主会话恢复、重试装配与账号进程归零。换号竞态单列，RI5、订阅接手、d2 到期动作和不可用引擎策略分别跟进，见 [接线说明](wiring/step2-d1c.md) |
| P1-d1C 换号竞态专项 | 独验不合格，待修 | `5a9f01f3` 本机手动和到期重试在串行投递前复核绑定与记录归属，保留 d1B 拒收语义。手动保护从 `main.retry()` 进入时生效，UI 在 `observe` 前的绑定保护留后包。提供本机 `Session.resumeQueue` 供「订阅接手冷队列」接入。最终定向 342 过，104 处不同变异均捕获。`e26f3a00` 独立物理副本叠加本包 9 文件，引擎 1,673 过、既有 7 跳，server tsc 通过，见 [接线说明](wiring/step2-d1c.md)。独验已挡住原换号竞态，同值重排、旧观察者迟挂和 N13 待修。两份 13 文件定向 JSON 均为 338 过，与原 342 差 4，来源未定。84 文件 1,673 过、7 跳，server tsc 0。 |
| P1-d1C 订阅接手冷队列 | 原独验不合格，订阅重入与停机只读回调修复自测通过，待独立复验 | `53792076` 经 `5a9f01f3` 的 `Session.resumeQueue` 复核绑定和订阅，启动中全退不投，重订可恢复。原定向 256 过，自测变异 85 + 12，首轮共享引擎 2,304 过、7 跳，server tsc 通过，独立事件顺序 2 过。原独验 85 文件 1,778 过、7 跳，tsc 0，97 编号对应 96 种独立变异均命中，但有效重订四组 40/40 漏投，另 10 次旧检查仍有效时拒绝属预期合并。`0f3bd1a7` 已送独立复验，在决定退出时撤登记，关停仅限时等只读检查和上报，已进入启动或 prompt 仍由运行时收尾。生产入口未接入。定向两组各 133 过，变异先后 39 处、4 处均命中。`da82a0e7` 独立副本引擎 92 文件逐一一致，1,994 过、既有 7 跳，server tsc 0。复测明确否决百次 p50 11.658 → 12.360 ms，关停对照 130.216 → 45.870 ms，见 [接线说明](wiring/step2-d1c-queue.md) |
| P1-d1C RI5 变异补测 | 独立验收合格，仅关闭 RI5 | `8fd75e48` 原验 `272a1179`、`44655262` 的 gate 并发漏检。同账号查询与最后一个会话退出并发时，会话先结束就立即通知一次，无需等待查询，查询成功或失败均不重报。共享树定向 182 过，9 处变异均捕获。`53792076` 独立物理副本复验任意占用阻止归零的变异，补测前 8 项全过，补测后 2 项在关闭时漏报，撤掉变异后 12 项全过。独立验收账号归零与并发查询专项定向 12/12、公开 6/6、变异 11/11，引擎 85 文件、1,782 过、既有 7 跳，server tsc 退出码 0。仅关闭 RI5，d1C 整体仍不合格，待整改复验，换号和冷订阅分别待验，未测真实 CLI 或 VM，见 [接线说明](wiring/step2-d1c-gate.md) |
| 远端启动取消 | 补测后功能独立验收合格，保留流程偏差 | `8d224965` 接通 VM 单次启动取消。初版 30 处变异均捕获，独验发现 X07 漏测。原 VM 清单 143 → 145，仅新增 `startAttempt.ts` 和内置 `node:async_hooks`。模拟启动每次增加约 7–58 微秒，独验增加 10–74 微秒。`bcf9cc75` `process-start-guest` 补测拒绝回包与取消交错、已绑定句柄和进程在驱动释放前回收。定向 23 过，X07 两条路径及 X08、X10、X11 均命中业务断言。`0f3bd1a7` 独立副本引擎 92 文件逐一一致，1,994 过、既有 7 跳，server tsc 0。`bcf9cc75` 独验 VM 定向 22/22、宿主退出 1/1，引擎 92 文件 1,994 过、既有 7 跳，server tsc 0。X07、X08、X10B、X11 均命中业务断言。仅确认功能，保留流程偏差、旧启动开销回退和打包绝对差 294 字节，未测真实 CLI 与 VM。共享池清理阻断另包待复验，宿主本地启动未接，进程托管未完成，见 [接线说明](wiring/step2-process-start-guest.md) |
| 远端启动成本专项 | 自测通过，已送独立验收待结论，零回退目标未达 | `fa60c9a2` `process-start-cost` 保留 B 的逐次校验、启动取消保护和 `bcf9cc75` 的 X07 补测。三版同机七轮每版计时 35,840 次，仅供参考。47 KiB 串行和并发 32 的调用前 p50 分别缩短 5.7、5.6 µs，但四组启动摊销配对差的绝对值均小于各自 MAD，8 KiB 串行 p95 有 6/7 轮变慢，47 KiB 并发 p99 波动大，未采用候选 C。目录外定向 40 过，当前版短测 1 过，五个 B 变体命中九处断言。专项测试交付前仅补末尾 LF。以 `c6bdc9d9` 为父版，独立副本叠加两件，引擎 100 文件与 JSON 逐项一致，2,168 过、既有 7 跳，server tsc 0。未测真实 VM 或 CLI，见 [成本记录](wiring/step2-process-start-cost.md) |
| Codex 共享池启动取消隔离 | 原包独验阻断，停止修复自测通过，已送独立复验，尚未判定 | `a084b0d7` `codex-pool` 承接 `8d224965` 的 StartAttempt。池管理共享进程，最后一名等待者取消才中止握手。真实池配模拟进程，未跑真实 CLI，主程序未切换。同版定向 79 过，97 处变异均捕获。共享树含在制改动，首轮引擎 2,734 过、1 败、7 跳，server tsc 两处错误。已提交 `dd5eb326` 独立物理副本仅叠本包，Git 的 90 文件加池测试与实跑 91 文件逐项一致，1,937 过、既有 7 跳，server tsc 通过。VM 实际构建清单 145 → 146，仅增加 `shared/startScope.ts`，单份 ALS，无新增宿主依赖。独验新增迟到注销失败且无人持有的场景，异步 `stop` 拒绝引发 `unhandledRejection`，原空闲回收也有同型问题。见 [原接线说明](wiring/step2-codex-pool.md)。`c6bdc9d9` `codex-pool-stop` 以 `60f9e405` 为父版，后台失败固定文案上报，显式释放保留原错，未确认退出的对象不复租，不加积压门槛。定向 88 过、92 处变异命中。独立副本 99+1 文件与 JSON 逐项一致，2,168 过、既有 7 跳。新增测试先后有 16、14 条类型诊断，仅修类型，转译 JS 逐字节一致，最终 server tsc 0。宿主 146 项不变，包体增加 2,751 字节。保留压缩恢复后未重新获准写入的流程偏差、守卫拦截 1 次及两项 Agy 清理状态未知，未证实系统进程退出。见 [停止修复](wiring/step2-codex-pool-stop.md) |
| 会话最近活动时间与保留待答 | 独立门禁已过，尚待对照，未结案 | `da82a0e7` `last-active` 承接 `a084b0d7`。关机保留待答时略过整行保存，原来热值 100、冷重开 1。现同事务补时间并更新版本，普通保存成功只增版本，零行拒绝与回滚不提前改镜像。历史大记录千轮直接 end 的 p50 为 82.31 → 130.06 ms。独占同机 A 基线、B 等效无条件改写、C 本版，大记录千轮 p50（ms）普通已保存内层 end 18.49 / 31.78 / 19.81，公开 send 674.88 / 700.33 / 701.36，带待答 close 221.00 / 337.17 / 345.05。C 普通 JSON 补写 0 次，保留待答 1,000 次，未证实 send 整体提速。定向 72 过，变异 38 处均检出。独立物理副本 92 文件逐项一致，1,966 过、既有 7 跳，server tsc 通过。独立门禁 JSON 与 Git 92 文件逐项相同，1,966 过、既有 7 跳，server tsc 0。保留早先两段验收操作偏差（越过停报、恢复后未重新获准），见 [接线说明](wiring/step2-last-active.md) |
| W1 Windows 宿主原生组件 | 已取得独验数据，旧开发计数差异未证 | `759c6213` `windows-native` 锁定 koffi 3.5.1，构建复用 tar 7.5.23。独立服务端与桌面后端均携带原生件和 MIT 许可，VM 清单保持 145 项。Windows x64 Node 24 实测源码和两种打包布局，模拟无 Windows 包的构建机，未实测 Ubuntu CI 或 Electron。专项 17 过（含真实原生调用，异常路径用替身），23 处变异均捕获。`7e37db81` 独立副本引擎 91 文件、1,904 过、既有 7 跳，server tsc 通过。`759c6213` 干净提交独验引擎 90 文件、1,901 过、既有 7 跳，server tsc 0，原生专项 17/17 无跳。`dd5eb326` 仅 `quotaJournal` 从 10 项增至 13 项。旧开发数据 91 文件、1,904 过未独立复现，多出文件的来源未证。宿主启动接线另包，见 [接线说明](wiring/step2-windows-native.md) |
| W1 Windows 原生归档下载边界补测 | 原包独验未通过，补测自测通过，待独立复验 | `windows-native-download` 保持产品不变。`759c6213` 有原生件的独验中，W26（上限改为 ≥）和 W21（去掉无响应体检查）均存活，各 17/17。W20 执行缺口不计实证。W52 错误许可字节触发失败，未实际替换路径。W53 因错误期望值失败。开发及两模拟目录首载单点分别为 3.7199、5.9441、5.663 ms，热调 100 次均值分别为 281、165、198 ns，未按 25 进程、预热 1 万、复用 100 万次的口径测量，不能据此判定真机性能。本次强制缺件并拦截下载，覆盖 30 秒实参、信号同一性、单块及跨块 2 MiB ±1 字节和恰达上限。独验用 204，补测用 200，两者均为成功状态且无响应体。目录外用 Vitest 单线程定向 `server/scripts/windowsNative.test.ts`，20 过，缺原生件的真实调用 1 项条件跳过。14 个内存变体触发 19 次断言失败，逐项恢复复验通过，含 W26 `6953193fbe6e`、W21 `8524bf70544e`，另测超时。以 `fa60c9a2` 为父版的独立副本叠加测试和接线说明，从副本 server 单次运行 `vitest run --root <server> --no-cache <server>/src/engine/ --maxWorkers=4 --minWorkers=1 --reporter=json`，Git 与 JSON 各 100 文件，缺失、多余、重复各 0，2,175 项中 2,168 过、既有 7 跳。`tsc -p <server>/tsconfig.json --pretty false` 退出 0。[接线说明](wiring/step2-windows-native.md) |
| P1-d2 原件与隔离 | 产品判断及回归独验初步合格，待性能和流程终报 | `ce535b75` `quota-journal` 持久化额度换号压缩原件与独立隔离标记，覆盖旧库升级、事务回滚和同 ID 删除重建（定向 17 过，36 处变异均捕获，独立副本引擎 1,508 过、7 跳，server tsc 通过）。独立验收确认产品基线正确，QX1、QX2 两处变异存活。本次隔离标记轮换补测分别验证改写已有原件和保留原件再次隔离，另补 M20 双 NULL 建表约束，产品不变。三处变异各触发对应断言，恢复后定向 20/20。`759c6213` 独立副本叠加本包，初次从副本 runner 启动，4 项子进程未找到 tsx。改从副本 server 启动后引擎 90 文件、1,904 过、既有 7 跳，server tsc 退出码 0。原件禁止写入凭据。同 ID 同原文须由宿主核对实例及操作归属，尚未接入控制器和迁移，见 [接线说明](wiring/step2-quota-journal.md)。`dd5eb326` 独验定向 20 过，QX1、QX2、M20 均触发业务断言且撤销后通过。90 文件与 JSON 逐项一致，1,904 过、7 跳，server tsc 0。性能与 W1 文件集合对照待补。JSON 路径误判后有一次未先停报的流程偏差，保留至终报。 |
| P1-d2 闲置看门狗 | 原包不合格，产品修复独验合格，流程有偏差，专项补测待独立复验 | `885acdbd` `d2-idle` 阶段一按消息和回合静默收尾。仅明确 TTL 为 1 小时才在第 50 分钟复核，每个空闲期至多投递一次。Claude 默认第 30 分钟回收后不唤醒。重启只恢复设置，不恢复用量、计时或静默标记。主会话尚未接入。原包定向 62 过、44 处变异均捕获，独立副本引擎 1,570 过、7 跳，server tsc 通过。独立验收发现跨 TTL 仍投递及 M34 存活。补包 `3b4af180` 交付前复核缓存期限并保护同步重排，覆盖最后读取 live 跨界、同毫秒回合归属、禁用不枚举及计时释放（定向 81 过，整改 24 处变异均捕获，独立副本引擎 1,801 过、既有 7 跳，server tsc 通过）。补包独验定向 81 过，引擎 85 文件 1,801 过、7 跳，tsc 0。独立变异 43 处中 41 处触发失败，M04、M18 两处父版保护存活，未见原版误发。`60f9e405` `d2-idle-M04-M18` 仅补测试和说明，显式禁用不读宿主，撤观测同步关闭或同一 live 重排时旧回调不再读取。定向 87 过，M04、M18 分别命中 3 个新增用例。`a8f08d1d` 独立物理副本仅叠本包，Git 与 JSON 99 文件逐项一致，引擎 2,115 过、既有 7 跳，server tsc 0。两项旧保护补测已送独立验收，待复验。保留流程偏差，不认定全流程合规，见 [接线说明](wiring/step2-d2-idle.md) |
| P1-d2 到点动作分派与回退 | 独验不合格，待修 | `c49054b2` 普通到期重试透传 d1C 初始绑定，换号失效只跳过当轮。特殊动作和立即借号仍核始发账号。压缩先分派，未知引擎中断并标未读，暂不可用保留排期。权威注册源、生产宿主和 HTTP/WS 接线待补。阶段一 173 处变异，换号修正版本另验 25 处，均捕获。`3b4af180` 独立物理副本叠加本包，引擎 1,873 过、既有 7 跳，server tsc 通过。128 个换号到期点读 128 → 640，复测 p50 15.150 → 20.820 ms，见 [接线说明](wiring/step2-reset-actions.md)。独验未覆盖临时码范围扩大的 C41，P1 仅超时，均不能计为有效捕获。独验定向 72 过，87 文件 1,873 过、7 跳，server tsc 0。 |
| P1-d2 手动压缩归属第 1 包 | 自测通过，已送独立验收，待验 | `6079371f` `compact-tag` 仅在驱动私有压缩事件顶层携带操作标记，覆盖 Claude、Agy、Pi、CodeBuddy、Kiro CLI、DSH。Pi 和 ACP 已发失败后隔离无编号回执，运行时校验、看门狗及 Codex 另包。定向 151 过（含独立 VM 回传与重放），48 处变异均命中业务断言。`bcf9cc75` 独立物理副本叠加本包，4 worker 引擎 97 文件逐一一致，2,029 过、既有 7 跳、0 失败，server tsc 0。VM 专项不计入引擎全量。六驱动使用受控假 CLI，未测真实 CLI，见 `wiring/step2-compact-tag.md` |
| P1-d2 主会话引擎可用性与恢复上报 | 自测通过，已送独立验收，待验 | `a8f08d1d` `retry-availability` 仅接新层，权威目录区分未知和暂不可用，恢复异常可上报，删除立即注销旧任务。原定向 321 过，类型修正后宿主 58 过并复核 B01、B02、B05、B16。原 76 处与即时注销 5 处变异均命中，新增两例通过。`da82a0e7` 副本首轮 94 文件 2,043 过、7 跳、1 败，冷队列旧测试在删除后取回调，已由 `0f3bd1a7` 修正。`6079371f` 独立物理副本仅叠本包，最终集成定向 4 过，引擎 99 文件逐项一致，2,109 过、既有 7 跳，server tsc 0。万条未到期一次查询、零投递，另加 5 条到期时每条多 18 次 SELECT，见 [接线说明](wiring/step2-retry-availability.md) |
| 首增量、补发与持久化交付 | 独立验收合格 | `e26f3a00` `delivery-performance` 定向 13 过，另开重型 6 过，10 处变异均捕获。独立副本引擎 1,583 过、7 跳，server tsc 通过。模拟驱动热会话和重启首增量新增 p95 均低于 50 ms，1 路和 4 路各补发万帧均低于 1 秒。独验隔离定向 19/19，引擎 82 文件、1,583 过、7 跳，server tsc 退出码 0，10 处变异均检出。模拟热会话和重启首增量配对新增 p95 分别为 0.9746、1.0341 ms，4 端各补发 1 万条 1 KiB 至最慢端 p95 为 228.0756 ms。未测真实 VM、生产链路和 CLI。历史同步全读与慢端初始化 watch 积压分别留后包处理，见 [接线说明](wiring/step2-delivery-performance.md) |
| P1-d/e | d1 待验收 | 按 d1 → d2 → e1 → e2 → e3 串行推进 |
