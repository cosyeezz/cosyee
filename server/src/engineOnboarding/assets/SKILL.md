---
name: {{SKILL_NAME}}
description: 仅在用户主动要求时触发。在本应用源码仓库接入与 cc、`agy`、pi 并列的主会话引擎（如 ACP/RPC 编码代理 CLI），或排查已接入引擎的对齐缺陷。不用于 delegate 后端接入。
---

# 主会话引擎接入

先读 `docs/main-agent-engine-plan.md` 第 2、3 节和 `docs/hello/sessions/main-engine.md`。方案记录设计目标，按当前代码核对。排障先在 [对齐清单](references/alignment.md) 找失败场景，再沿原生事件、桥、WS、历史定位第一次偏离。涉及协议、权限或账号时先读 [实测陷阱](references/pitfalls.md)。

## 硬规则

- 适配器只放在 `server/src/engine/<名>/`，实现 types.ts 的 MainEngine，复用 engine/kit。cc Runner 不加引擎分支，前端不另建渲染路径。
- EngineCore 管队列、卡片和纪要。CcShaper 输出与 cc stream-json 同构的消息，TranscriptStore 写 `~/.cosyee/engine-projects/<encodeCwd>/<sid>.jsonl`。禁止写入 `~/.claude/projects`。原生库只供引擎续接，应用历史只读宿主记录。
- 复用 MCP 桥 `/mcp/engine/:token`，ccTool 还原 cc 工具名。关闭原生 skill 加载，只通过宿主桥的 Skill 工具取正文。

## 接入顺序

1. 在 shared/src/protocol.ts、engine/types.ts、sessionEngines.ts 和 validate.ts 补引擎标识、EngineCaps 和配置校验。检查所有默认落到 pi 的分支。`server/src/claude/manager.ts` 的 engineList 注册能力，validateSessionConfig 在草稿阶段绑定，createEngine 经 buildRunner 构造。session-engines.json 保存 engine、accountId、nativeId，旧会话无绑定沿用 cc，已绑定禁止改引擎。
2. 每会话隔离进程、账号目录与桥令牌。实现握手、新建、加载、请求关联、取消、异常收尾和注销。把协议事件映射到 kit/events.ts 的 EngineEvent，补 EngineSource、toolNames.ts 和驱动回调。对照 kit/contract.test.ts 测试。
3. 在 mcpBridge.ts 选 cc 或 bare 命名，核对工具列表、调用和权限请求。在 systemPrompt/assemble.ts 的 engine 分支同步实际可调用名、可见技能和记忆，再用协议支持的追加方式传入。
4. 固定模型可用静态表。按账号变化时接入发现、刷新、缓存和失败回退。接通账号解析、换号、交接、额度错误和账本。在 web/src/app/useEngineData.ts 补账号来源，按账号刷新模型并丢弃过期响应，按 caps 控制入口。
5. 先跑 fake、契约测试和类型检查，再按清单逐项记录证据、差异与未测项。需要编译重启时只能用 `{{TOOLKIT}} rebuild`。耗额度前先征得用户同意，选最便宜的可用模型和短提示。只用账号目录临时副本探测，只清理自己启动的进程。
