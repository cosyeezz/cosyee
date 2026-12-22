---
paths:
  - server/src/storage/
  - server/src/session/
  - server/src/collab/phase3
  - server/src/delegate/phase3
  - server/src/systemPrompt/phase3
  - server/src/phase3/
  - phase3.cjs
---
## 概要

在固定副本根运行 phase3.cjs，参数 storage session mail jobs tools prompt integration perf server。入口依赖上两级 integration 中的守卫和固定凭证。仅用于合成数据，未接入 Manager、正式服务或 CLI。

Storage 提供夹具事务及版本操作。Sessions 是关系唯一写者，通过 relation 为 Phase3Jobs 供数。交接按预期版本和交接标识确认。inspectMail 和 reconcile 只读比较。route 区分旧宿主映射、Runtime 能力和通知时机。createAgentTools 注入 AgentPorts，调用方每次提供可信授权。PromptService 按自然边界装配，实际可见性未知。

PromptService 在 continue 时独立校验角色、引擎、模型和项目，不因授权换代放行。相同授权代次下，静态选项导致正文摘要变化须显式重建；peer 留在动态尾部，工具和技能逐次授权。Sessions.summary 返回前复核 pending、状态和绑定版本，engine.info 的 cwd/model 与配置不一致时拒绝。

Phase3Jobs.turn 按追加记录或可信 JobSources.message 核对任务和尝试，同轮同序重放幂等，跨轮占用由 turn_messages 唯一约束和事务保护。旧夹具已有消息却缺少归属时拒绝打开，不回填。restore 读取结果前和落库前均由 JobSources.legacy 将旧 conversationId/toolUseId 对应到父子会话、任务和尝试；缺映射拒绝。真实消息来源、旧任务映射及外部引擎字段一致性待核。

已组装的会话遇到授权拒绝时，PromptService 清除旧层并保留失效标记，预览和辅助调用不能恢复续用。成功的安全边界组装可替换标记；显式 release 结束该会话的内存生命周期。不要在拒绝路径调用 release。

旧结果映射还必须包含可信 resultId，在读取前及落库前核对。打开旧夹具时，建表和消息归属预检同处保存点，失败回滚结构。该检查不替代正式迁移。

## 踩坑

消息离队且未标记完成时，不能据缺失的 job 重发。任务追加要显式区分纠偏、重试和新要求。取消不等于终止，结果分页按 UTF-16 偏移，越界不能清未读。公共前缀稳定仅指合成请求内容。
