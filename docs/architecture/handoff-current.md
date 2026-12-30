# Cosyee Engine 最新架构交接

> **用户确认 · 管家双主代理**：[实施方案](fleet.md) · [架构图](cosyee-fleet-tasks.svg) · [G1–G5](fleet.md#验收场景)。交由「重构任务」会话实施。默认管家，设置中才可打开调试模式。分析员负责需求、架构复审、最终证据验收；架构师自主拆分和委派，统一负责实现、接线、测试和返工。简单修复只免单独提审，不绕开架构师。此版取代程序按表派单、每块开主会话和独立验收主会话的设计。以下历史状态不代表本次实施进展。

更新于 2026-12-21 21:05（UTC−08:00）。工作区 F:/Cosyee，机器 home-server。当前方案讨论会话 c9768353-4a0a-4aa6-bb71-d5e075655387，2026-12-22 由 c5976568-fe83-4ffd-937d-d1910e6039cf 移交。历史架构会话 c5976568…、48e0cc9d-9d31-4a7c-b968-4258bc94db22、14ebf754-f949-4b44-a22c-bc2f6568535a、189da8d0-3174-49aa-afc5-cbdd0f6aaf9e 均已停止，勿再发消息。以用户最新明确决定为准。

**角色变更（用户 2026-12-22 决定）**　本会话（c5976568 及其接手会话 c9768353）只作方案讨论，不再担任协调者，不承担接口协调、进度跟进和验收统筹。下文各方进展停在 2026-12-21 21:05，此后不再由本会话更新。协调工作由谁接手，用户尚未指定。监控登记可能仍把 c5976568 列为架构会话，尚未通知监控。

## 新会话先做什么

1. 先读[架构索引](README.md)、[系统提示词规则](design-system-prompt.md)和本页，再按主题读专题。[原始交接](engine-discussion-handoff-2026-12-21.md)是早期切面，阶段状态和分工以本页为准。
2. 发消息前按下方“现行会话”核对 ID。会话移交频繁，本页可能滞后，以监控登记文件 F:/Cosyee/tmp/engine-monitor/sessions.json 和移交原文为准。
3. 第三阶段已在本地 main，勿重复引入。engine-v2 的正式接线由主开发负责。
4. 继续第四阶段[上下文预算与超大工具结果](usage-and-context.md)，压缩、纪要与交接已有[定案](usage-and-context.md#压缩纪要与交接定案)，尚待验证。用户喜欢中文、层次图、具体例子，只确认方向。已定方案本轮落档。交付新会话提示词用单个可复制代码框。
5. 开发会话由用户创建，计时窗口和巡检由监控会话管理，架构会话不重复启动调度或催办。

## 第三阶段共享面 · 放行来源已查实

- **放行方**：16769b14-98f7-4e5a-affa-fe97e6b7c0b2（当时负责一二阶段架构统筹），2026-12-21 07:33:28（UTC−08:00）回复 2开发“共享面协调通过”。原文在 2开发 01af6433… 的本机会话记录中，14 秒后产生提交 c6c17120。先前的架构讨论会话 14ebf754 未参与放行，两份记录并不矛盾。
- **放行范围**：九个文件原样引入，[共享入口](../../shared/src/index.ts)仅追加 contract、tooling、capabilities、topology 四个导出，落点为 F:/Cosyee 本地 main。不含 v1 签名调整、宿主注册、迁移或新增正式写者。
- **归属**：共享类型及导出归 Engine 架构，服务端 Engine 接口、资源和工具定义归架构与能力负责人，decisionEngine/protocol.ts 归 Decision Engine 接口。
- **来源核对**：2965b695 是候选源码清单的 SHA-256，不是 Git 提交，因此本地 Git 无法解析。架构侧将 main 的九个文件与[固定候选](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-UVBGOn/repo/)逐个比对，换行归一后全部一致。
- **合入授权**：2开发记录用户明确授权将第三阶段合入开发主分支，架构侧未见用户原话。

main 仍为 98800a77，未推送远端。[合并报告](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-rJ4KDp/MERGE.md)记第三阶段 93 项、既有回归 118 项全过，三端类型通过，架构侧未复跑。回退先撤 98800a77，确认无后续依赖后再撤 c6c17120。

**engine-v2 的情况不同，合并时须协调**。55003f06 的历史不含上述两个提交。九个文件中七个与 main 相同，server/src/engine/tools/hosted.ts 与 shared/src/engine/contract.ts 已有差异。第三阶段 29 项只有知识索引和 delegate/phase3-tools 四个文件在内，存储、会话、信箱、任务、提示词模块尚未提交进来。主开发以完整候选 bfebe7e5 及 a17ec576 权限修正作接线来源，宿主注册、单写权、投递对账和跨库恢复均未完成。

主开发已开始在隔离克隆 cosyee-merge-S3WIXb 中把 main 并入 engine-v2（方向只此一个，不动 main），第三阶段文件随之进入，宿主部分默认关闭。架构侧比对两个差异文件，engine-v2 均为 main 的纯增量，合并时都取 engine-v2 版，已排队告知主开发：

- shared/src/engine/contract.ts 多出模型档位说明和不支持档位两个可选字段。
- server/src/engine/tools/hosted.ts 多出五项 Agent 工具的权限登记与“仅主会话可用”限制。

### 历史请求与验证范围（已结案，仅追溯）

来自 home-server 的主开发2，ID 01af6433-c84d-4c31-8367-7bcb7d31ad96。对方称正按用户授权推进第三阶段合入，报告 main e4e5dbdc 加 83bc7a87 后离线四组加载失败、类型检查失败。请求核实共享文件归属和最小可选增量能否放行。对方要求仅回复其会话、不代合、不切服。

- 对方拟从 2965b695 原样引入九个文件。server/src/engine 下的 contract.ts、resources/tools.ts、tools/session.ts、tools/hosted.ts，server/src/decisionEngine/protocol.ts，shared/src/engine 下的 contract.ts、tooling.ts、capabilities.ts、topology.ts。
- shared/src/index.ts 原 SHA-256 为 2e5247be0b307429f6f1fb8944b3a90b0d7ad018144924d9f08ed39e5f572478。拟只追加上述四个 shared engine 导出，保持 v1 签名，不注册宿主、不迁移、不新增正式写者，独立可逆提交。
- 对方报告补齐后四组和类型通过，整体验证未完成。所报日志位置为 integration/cosyee-server-bKNcrY/result.log。此架构会话未复验，未确认写权或回复放行。该请求已由 16769b14… 放行并执行，无需再回复。

## 协作状态和责任人

### 现行会话（均在 home-server）

2026-12-21 21:00 核对。每条都查到前任会话发出的移交原文，与监控登记一致。常规协调用 mode=queue，同一事项不堆积。

| 角色 | 现行会话 | 前任（仅追溯，勿发消息） |
|---|---|---|
| 方案讨论（2026-12-22 起不再协调） | c9768353-4a0a-4aa6-bb71-d5e075655387 | c5976568…、48e0cc9d… |
| 1主开发，负责 engine-v2 集成和 VM | 72743412-ea17-4554-8036-c1587d93ab02 | 6a5c7f50… |
| 2开发，第三阶段 | f3ea59ba-0482-41b6-98da-39a9758c870c | 01af6433… |
| 3存储 | b431f954-120e-42d7-a886-3a8dcc782aaa | 2c027969…、07f19f49…、f49e2f6f… |
| 4可观测性 | 9e711e52-a1ca-4ed2-b263-a4bdda34f895 | bb58cea6… |
| 5用量 | c95624ac-f2b4-4794-a7fa-c34991f3cf95 | 6a58df7f…、2505c7cf…、22a672f6…。b2b4e222… 为重复会话，不使用 |
| 监控 | 263c9789-d0bc-4ed6-8036-9f6af0773dc4 | 000aa764… |

### 各方进展（对方报告，除注明外架构侧未复核）

- **主开发**：engine-v2 为 55003f06，工作区约 200 项未提交。首要门槛是 Codex、Pi 主子四组合。完整应用装配尚未打通，最近一次隔离装配 66 过 23 败。Codex 首字超时原因未定位。
- **存储**：正式基线十并发交互 p95 退化约 45%，目标 ≤10%。wave3 整改尚无有效计时数据，见[存储专题](storage.md#wave3-整改)。
- **用量**：提交 p95 与持续追平未达标，R12、R13 推进源端终局协议，见[用量专题](usage-and-context.md#r7-窗口与源端终局进展)。
- **可观测性**：#24 场景通过，#16 场景待正式计时，见[观测专题](observability.md#第八轮复测)。
- **计时窗口顺序**：存储（21:00 起持有）→ 2开发 → 用量 → 可观测性 → 24 小时长稳。只以监控直接通知为准。

### 持续阻断

正式源端终局、迟到提交围栏和跨进程防换库未达标前，禁止业务清热。全部工作完成前不合入 main、不迁移、不切库、不切服、不上线。

v2 [架构总图](cosyee-engine-target-v2.png)和[压缩与主子协作图](cosyee-engine-target-v2-flow.png)已交付，可编辑版见[索引](README.md)。未在实体笔记本或各编辑器验证。

以下为历史分工和交付记录，会话 ID 均已过期。

| 工作 | 会话及现状 |
|---|---|
| 第一、二阶段、双引擎及工具统筹 | 16769b14-98f7-4e5a-affa-fe97e6b7c0b2。双引擎 e3776913 独验未通过。旧问题、性能数据及冻结约束查原始交接第 3、5、6 节。离线接口可用不能推断真实 CLI 或生产通过。 |
| 第三阶段 | 原 a6b378b6-cafc-4816-a114-acf58cc040bf，接手 01af6433-c84d-4c31-8367-7bcb7d31ad96。原评审回复 042b8efa-368e-4849-bd9b-1f0c0dc1563e。BP2kDt 保留业务契约和同步夹具。退修候选 54151d4f 与 02760a84 均相对 b6b0dd81，不叠加。对方报告退修 87 过、Storage 4 过，本会话核对三份夹具文件哈希，未重跑。 |
| Storage | f49e2f6f-71ed-47d6-b7f9-06c0ba781565。第二次交付 1b3e77ec 隔离功能用例通过，性能未通过，12 对中 10 对维护退化超过 10%。[验收边界与复验](storage.md#storage-v1-第二次交付)。interface-v1 仅用于签名与并行，完整候选补丁只对干净 b6b0dd81 使用，二者禁止叠加。 |
| Observability | 专项评估请求 5700ce3d-b2c4-405a-9dfd-fea103561b49 已回传。已见[观测 v1 接口](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-aRnK8r/observability-interface-v1/docs/observability/interface-v1.md)及隔离回归日志，前端 17 项、服务端 13 项通过，未复跑。会话 ID、真实接入和生产验收未确认。 |
| Usage | 请求 6504bdb5-ac24-49c2-ba4b-dbf6a49a7ad6 已获主开发专项回传。可独立做契约、计价修正、临时库、模拟查询与共用详情页方案。[启动提示词](usage-development-prompt.md)已备好，未确认新会话 ID。现有采集器、旧账本写权、跨库送达与真实逐请求覆盖仍待协调。本次评估未实施或重跑。 |
| 绘图 | 正确 ID 为 02834027-c64e-41fb-8f41-55238dadec15。补图消息 5ff485b3-c192-4f57-a4b7-6030dcd61266，已原位交付。SVG 4800×2700、PNG 9600×5400，第三方编辑器兼容性未全面验证。 |

## 离线基线与接口凭据

本机参考目录为 G:/cosyee-tmp-dual-bridge-38c9a39d/integration/。禁止在只读交付目录运行测试。开发使用用户授权范围内的新物理副本，守卫、临时根、隔离数据。共享路径变更先列原哈希、符号、兼容与回退、失败验证和责任方。不得据此改主仓、切服务、接真实账号或迁移。

- [固定复制方法和六组入口](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-capability-delivery-5IBn5G/phase3-interfaces.md) · [复制凭证](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-22SuaO/verified.json)。固定源码 3010 项 b6b0dd81e1a8c27c550a6e1ef3b5b5b92f27042b1eba0523663ba9e70971c4c6，依赖 35935 项 30113fc3cbf1f35e25368477a24b38e8158c3a2f24a7556721be3f6c415b9c3d。已含一二阶段补丁。六组基线 253 过、0 败、1 条件跳过。
- [第三阶段协调](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BP2kDt/repo/docs/phase3-coordination.md) · [退修凭据](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BP2kDt/cosyee-phase3-aqsoCL/metadata.json)。
- [Storage v1 交付说明](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-tGOQNd/interface-v1/README.md) · [导出入口](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-tGOQNd/interface-v1/index.ts) · [清单](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-tGOQNd/interface-v1/SHA256SUMS)。清单 SHA-256 f80695ec1a1c4ba8f18e23e8100e7817bd3c523f3efe5a581ab6649bbbed410e，本会话核实全部 20 项匹配，未重跑。仅复制至自有固定副本 server/src/storage/v1 后按交付说明验证。v1 仅可选增量，破坏性变化须协调。

## 后续阶段

第五阶段处理交接、重启、回退、分支和外部副作用。第六阶段处理权限、辅助模型、跨会话及跨账号授权、提示词真实正文留存。第七阶段核查真实 CLI、性能、生产切换及待办落实。阶段可并行设计，授权和实测单列。

本架构会话仅改动架构文档与图件，无业务代码、提示配置、服务或生产数据变更。原图和原始交接保留。文档及图件尚未纳入 Git，跨工作区前须确认文件可见。
