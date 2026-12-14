---
paths:
  - server/src/engine/types.ts
  - server/src/engine/kit/
  - shared/src/agyFile.ts
  - web/src/core/reducer/foreignTool.ts
  - web/src/core/reducer/core.ts
  - web/src/core/reducer/util.ts
  - web/src/ui/flow/format.ts
  - server/src/engineOnboarding/assets/
  - server/src/claude/manager.ts
---

## 概要

- 接入新主会话引擎时手动调用内置 skill `cosyee:engine-onboarding`。按 [接入顺序](../../../server/src/engineOnboarding/assets/SKILL.md) 第 16 行实施，用 [alignment](../../../server/src/engineOnboarding/assets/references/alignment.md) 和 [pitfalls](../../../server/src/engineOnboarding/assets/references/pitfalls.md) 对照 cc 场景和协议陷阱。
- 以下路径相对 server/src。engine/types.ts:20 定义引擎 id，cc 用 claude。MainEngine（engine/types.ts:65）统一发送、中断、回退和生命周期。EngineCaps（engine/types.ts:28）声明 steer、rewind、fork、压缩归属、控制请求、图片和模型查询。claude/manager.ts:626 canRequest 按 controlRequests 判断能否发送控制请求。
- EngineCore 管理回合、插话、队列和等待中的委派（engine/kit/core.ts:72、engine/kit/core.ts:811）。适配器把原生事件交给 CcShaper，输出 cc 格式的初始化、工具块与消息（engine/kit/shaper.ts:59、engine/kit/shaper.ts:170）。TranscriptStore 续读并串行追加到 `engine-projects/<编码 cwd>/<会话 id>.jsonl`（engine/kit/transcript.ts:15、engine/kit/transcript.ts:40）。
- kitTools 提供 Skill、AskUserQuestion、EnterPlanMode、ExitPlanMode（engine/kit/tools.ts:35）。MCP 桥按令牌区分会话。cc 命名保留这四个裸名，其他工具加 `mcp__cosyee__`，bare 全列裸名。调用时剥前缀再分发，按 delegate 启动顺序关联进度（engine/kit/mcpBridge.ts:102、engine/kit/mcpBridge.ts:21、engine/kit/mcpBridge.ts:87）。
- Agy 的 Read、Edit、Write、MultiEdit 可能已有标准工具名，参数仍带 Path。shared/src/agyFile.ts 仅归一化路径，优先 file_path、path，再取 Agy 别名。范围、编辑内容等仍由各端原有转换处理。ccTool 处理新调用，Web 的 ensureTool、setToolInput 兼容旧记录和流式更新，toolSummary 与 toolFilePath 共用路径选择。foreignTool 将 update_steps 转为 TodoWrite，摘要按有效状态显示完成数/总数，缺少有效条目时沿用原摘要。
- ccTool 将原生工具及参数对齐 cc。桥工具先剥多重前缀，四个 kit 工具显示裸名，其余恢复 cc 前缀（engine/kit/toolNames.ts:60）。计划模式共用 planReason，拒绝 Edit、MultiEdit、Write、PowerShell 及不符合 safeCommand 的 Bash（engine/kit/plan.ts:2）。
- 批准计划时立即将后续消息切到 auto，模型与思考档等待驱动确认（engine/kit/core.ts:193、engine/kit/core.ts:680）。Agy 和 Pi 的 request_compaction 都把 focus 提交给 CompactAdvisor，再标记压缩请求（engine/agy/bridge.ts:88、engine/pi/bridge.ts:101）。

## 踩坑

- 限流后队列又启动、停止信息消失 → 新轮 beginTurn 清理状态 → ae59ec42 的 resume 在 stopped 时先收回排队输入再收尾（engine/kit/core.ts:746、engine/kit/core.ts:811）。

## 关键变更

- 11ddcdb5 将桥列名和界面显示分开。Agy 自行加服务名前缀，历史仍要兼容旧双前缀，见 [Agy](agy.md)（engine/kit/toolNames.ts:62）。
