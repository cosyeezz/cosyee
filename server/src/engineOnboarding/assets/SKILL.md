---
name: {{SKILL_NAME}}
description: 仅在用户主动要求时触发。在本应用源码仓库接入与 cc、`agy`、pi 并列的主会话引擎（如 ACP/RPC 编码代理 CLI），或排查已接入引擎的对齐缺陷。不用于 delegate 后端接入。
---

# 主会话引擎接入

先读 `docs/hello/engine/engine-v2.md` 和 `docs/hello/engine/local-dual.md`。排障先在 [对齐清单](references/alignment.md) 找失败场景，再沿原生事件、桥、WS、历史定位第一次偏离。涉及协议、权限或账号时先读 [实测陷阱](references/pitfalls.md)。

## 硬规则

- 适配器只放在 `server/src/engine/adapters/<名>/`，实现统一 `EngineAdapter` 契约，由 `server/src/engine/runtime/` 驱动并经 `server/src/engine/host/` 接入宿主，前端不另建渲染路径。
- `engine/runtime/` 管会话状态、队列、权限与压缩；宿主投影与历史读写由 `engine/host/` 统一处理，禁止写入 `~/.claude/projects`。原生库只供引擎续接，应用历史只读宿主记录。
- 复用宿主工具与资源桥（`engine/host/appTools.ts`、`engine/host/appResources.ts`），工具名和入参在各家驱动里还原成 cc 形状（参考 `engine/adapters/pi/tools.ts`、`engine/adapters/codex/items.ts`）。关闭原生 skill 加载，只通过宿主桥的 Skill 工具取正文。

## 接入顺序

每一步都要有独立可验收的产出，不要一次性全做完再测。

1. 在 shared/src/protocol.ts、engine/types.ts、sessionEngines.ts 和 validate.ts 补引擎标识、EngineCaps 和配置校验。检查所有默认落到 pi 的分支。`server/src/claude/manager.ts` 的 engineList 注册能力，validateSessionConfig 在草稿阶段绑定，createEngine 经 buildRunner 构造。session-engines.json 保存 engine、accountId、nativeId，旧会话无绑定沿用 cc，已绑定禁止改引擎。
2. **先只做「启动 + 一轮对话 + 落盘」**，不接工具、卡片、压缩。每会话隔离进程、账号目录与桥令牌。实现握手、新建、加载、请求关联、取消、异常收尾和注销。把协议事件映射到引擎契约事件，补工具名映射和驱动回调。判据：前端流式显示正常，重开有历史。
3. 接 Manager 与服务端：进程工厂、账号目录、额度、会话列表。判据：草稿能选该引擎、能发消息、重启后能续接。
4. 在宿主工具桥（`engine/host/appTools.ts`、`engine/host/appResources.ts`）核对工具列表、调用和权限请求。在 `systemPrompt/assemble.ts` 的 engine 分支同步实际可调用名、可见技能和记忆，再用协议支持的追加方式传入。判据：record_decision、delegate、Skill、方案卡、意图卡、AskUserQuestion 都能用。
5. 固定模型可用静态表。按账号变化时接入发现、刷新、缓存和失败回退。接通账号解析、换号、交接、额度错误和账本。在 web/src/app/useEngineData.ts 补账号来源，按账号刷新模型并丢弃过期响应，按 caps 控制入口。
6. 先跑 fake、契约测试和类型检查，再按清单逐项记录证据、差异与未测项。需要编译重启时只能用 `{{TOOLKIT}} rebuild`。耗额度前先征得用户同意，选最便宜的可用模型和短提示。只用账号目录临时副本探测，只清理自己启动的进程。

## 验收

覆盖 cc 的全部场景，逐项写做法与无法对齐的差异，判据见 [对齐清单](references/alignment.md)。最低必测：

- 新增引擎、cc 与另一个已有引擎各跑一轮对话加 record_decision，工具名必须是 cc 名，纪要文件要生成。
- 断线重连后能引用前文。
- 默认配置保存账号支持的模型返回 200、不支持的返回 400。
- 计划模式写被拒且方案能提交；意图卡确认、修正、超时各一次；压缩后纪要只注入一次；换号后原生历史仍在。

## 新引擎引入时的连带登记

新增内置 skill 或默认配置项时，除适配器外还要登记：server.ts 的渲染调用、evolve/skill.ts、evolve/targets.ts、evolve/userAssets.ts、capabilities/skillMode.ts 的 BUILTIN_MANUAL_SKILLS、growth/<名>/spec.json。漏一处会导致 skill 不渲染或不进自我优化范围。知识库同步见 hello 的 engine 主题。
