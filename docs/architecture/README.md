# Cosyee 架构索引

2026-12-22 更新。新会话先读[最新交接](handoff-current.md)，再读当前议题对应的专题。以下文件记录目标设计，正式集成和测试范围单独核对。

| 要查什么 | 当前依据 |
|---|---|
| 设计会话的留档规则 | [系统提示词片段](design-system-prompt.md) |
| Session、Agent、委派和提示词 | [会话与协作](sessions-and-prompts.md) |
| SQLite、线程、写入、故障恢复和流式体验 | [存储与性能](storage.md) |
| 请求、费用、上下文、压缩 | [用量与上下文](usage-and-context.md)，含第四阶段定案（纪要、压缩、大结果截短，未实现）、七个引擎截短回查实测、Claude 订阅政策核对 |
| 第四至第七阶段怎么做、谁做、怎么验收 | [实施方案](stage4-7-plan.md) |
| Usage 独立离线开发 | [可复制启动提示词](usage-development-prompt.md) |
| 健康中心、异常提醒、AI 诊断 | [可观测性](observability.md) |
| 原生与隔离两种网络模式、账号出口、回退保证 | [网络模式与隔离出口](network-isolation.md)（2026-12-23 定） |
| v2 目标架构总图 | [可编辑 SVG](cosyee-engine-target-v2.svg) · [高清 PNG](cosyee-engine-target-v2.png) |
| v2 压缩与主子协作 | [可编辑 SVG](cosyee-engine-target-v2-flow.svg) · [高清 PNG](cosyee-engine-target-v2-flow.png) |
| v2 实现对照与验收 | [对照清单](target-v2-checklist.md)，现状以 engine-next 的 `docs/engine-v2/target/` 副本为准 |
| 第三阶段旧图（历史） | [SVG](cosyee-engine-target.svg) · [PNG](cosyee-engine-target.png) |
| 早期决策、工具、Skill、Decision Engine、源码调研和验收证据 | [原始交接](engine-discussion-handoff-2026-12-21.md)，重点看第 3、5、6、7 节 |

## 分层与责任

| 层次 | 职责 |
|---|---|
| L1 入口和策略 | 判断何时发起请求，包括用户操作、模型、阈值、闲置和重启。 |
| L2 会话编排 | Manager 收敛为 Session Coordinator。负责生命周期、安全点、压缩、交接、恢复。Mailbox 统一调度消息。 |
| L3 领域服务 | Delegate、Session Memory、Prompt、Capability、Permission、Context、Usage 各自维护业务事实。Session 对外汇总。 |
| L4 执行和持久化 | Agent Engine 内部有 Runtime 和 Driver。Decision Engine 独立判断，辅助模型承担生成。Storage 与执行层并列。Observability 跨层采集，不能成为关键执行依赖。 |

## 如何维护

- 每项决定只在一个专题维护正文，索引和交接保留引用。确认后当轮更新，压缩前复查。新决定取代原始交接中相应的待讨论或旧状态。
- 用户确认方向，技术参数以测试和专项设计为依据。设计确认、接口冻结、实现验收、上线授权分别记录。
- v2 图展示目标设计，存储、计量、观测及恢复细节以专题为准。实现与性能验收查最新交接。
- [最新交接](handoff-current.md)单独维护协作状态和待办。外部候选路径为本机证据，换机时按版本凭据核对。
