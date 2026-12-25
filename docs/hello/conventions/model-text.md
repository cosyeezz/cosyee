---
paths:
  - server/src/delegate/
  - server/src/evolve/
  - server/src/hello/
  - server/src/engine/host/appResources.ts
  - server/src/engine/host/appTools.ts
---

## 概要

模型能看到的文本（追加系统提示、MCP 工具描述和结果、注入的通知和标记、hook additionalContext、skill/插件描述和正文、脚本输出、子代理后端提示词）不写品牌名，用「内置浏览器」「宿主」「本应用」等中性说法；标记名也用中性名（如 `delegate-notification`、`plan-handoff`）。

机器标识保留不改：MCP 服务名 `cosyee`、插件命名空间 `cosyee:*`、`~/.cosyee`、`cosyee-<工具>` 包装脚本名。改名要迁移数据，2026-11-29 决定保留。

## 确认时机

提示词和 skill 流程涉及「何时问用户」时，讲清工具或模式的限制让模型自己判断，不加「先汇报、看完再决定」式确认环节，流程里也不设多个确认点；只在不可逆、越界、付费、对外发布前确认。

## 踩坑

- 模型过早调 `EnterPlanMode` → 根因是不知道计划模式里没有提问工具，以为进去还能确认 → 第一次修成「调用前先汇报、让用户决定」被否（变成频繁询问），最终在 `WORK_PROMPT`（`server/src/systemPrompt/assemble.ts:15-27`）讲明该限制（见 plan/enter-plan.md）。2026-12-04。

## 关键变更

- 用户审批计划时要求「给系统的提示词不要加品牌信息」。
