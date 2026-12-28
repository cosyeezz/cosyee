---
paths:
  - server/src/promptEngineering/
  - server/src/systemPrompt/assemble.ts
---

## 概要

内置 `cosyee:prompt-engineering` 默认开启，涉及模型行为的能力开发可用它设计、编写、审查和分析迁移。正文在 `server/src/promptEngineering/assets/SKILL.md`，由 `ensurePromptEngineeringPlugin` 渲染；`visibleSkills` 按内置清单与会话覆盖决定可见性。

## 踩坑

标准取自当前工作树的 `docs/architecture/prompt-authoring-standard.md` 和 `docs/architecture/prompt-engineering.md`，不是服务安装目录。缺标准或专题时列出缺项和假设，不推断实现契约，不自动写运行资产。源码存在不等于已加载，需核对运行插件和会话实际 Skill 返回。
