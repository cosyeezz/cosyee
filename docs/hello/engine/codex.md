---
paths:
  - server/src/engine/codex/
  - server/src/delegate/codexAppServer.ts
  - server/src/delegate/codexEvents.ts
  - server/src/engine/kit/transcript.ts
---

## 概要

- createCodexEngine 为每个会话创建独立 CodexProc。跳过委派 tuning，启动与恢复都传 developerInstructions 和 shell 会话身份。nativeId 保存 threadId，恢复时只读宿主转录，不导入原生 turns。
- runningSubagent 固定返回 delegate。initInfo 和 turnStart 共用 sessionInfo，列出当前模型、映射为 cc 名的原生工具和 visibleSkills 筛选出的技能。
- CodexEvents 把通知交给 CcShaper。system init 和 result 仅实时发送，TranscriptStore 与 Agy、Pi 共用落盘规则。CodexUsageAdapter 单独向账本报告用量。get_context_usage 取最近一次 last.totalTokens 和 modelContextWindow，缺数据时返回空对象。
- 交接设置按 codex:<账号 ID> 保存。Claude 仍读写原账号键，避免 default 互相覆盖。
- 当前仅适配器和 fake 测试可用。Manager 尚未开放创建入口。turn/start 临时使用 never 和 dangerFullAccess，接入前需处理审批。未接 MCP 桥、卡片和压缩。

## 踩坑

- Windows 上 onGone 早于进程释放工作目录。等待 CodexProc.whenClosed 后再发 onExit，避免清理临时目录时报 EPERM。
- 现有 Codex 委派回归在 server/src/codexAppServer.test.ts、codexEvents.test.ts 和 codexProcess.test.ts。离线验证需避开 live 用例。
