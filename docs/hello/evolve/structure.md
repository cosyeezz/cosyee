---
paths:
  - server/src/evolve/spec.ts
  - server/src/evolve/structure.ts
  - server/src/evolve/budget.ts
  - server/src/evolve/targets.ts
  - server/src/evolve/roots.ts
  - server/src/evolve/apply.ts
---

## 概要

- 规范配置 `growth/<对象目录>/spec.json`（`spec.ts`）：type（single / guide / domain / conditional，与 `SkillPattern` 一致）、descriptionMax、skillMdMax、sectionMax、referenceMax、conditionalRatio、hardRuleMax，字段必须齐全；用户层 `<dataHome>/evolve/growth` 整文件覆盖出厂层 `server/src/evolve/growth`，出厂层暂无 spec。
- skill 对象（内置 / 自装）的字数与硬性规则是软上限：`apply` 照常写入，`EvolveChange.overLimits` 记录超限项，HTTP 另返回 `warnings`（token 硬/软上限 `SKILL_TOKEN_BUDGETS` 已移除，只保留 `estimateTokens` 用于列表展示）。有 spec 用 spec 上限，没有用出厂 ×1.15、规则 +3。度量在 `structure.ts` `analyzeSkill`（description、SKILL.md 总字数、按 `##` 切分的每节、references 单文件、硬性规则条数）；`list --target skill:...` 返回 `skillStructures`。
- 非 skill 对象（`hello/global.md` 300 字、@hello 索引 / 叶子、@memory 只减不增、delegate 提示词、Schema 描述）仍是硬上限。
- 评估对象比 apply 白名单多：`isEvaluableTarget` = 内置对象 + `skill:cosyee:evolve`（只 list，apply 路径 `targetOfFile` 仍排除）+ 自装 skill `skill:user:<name>`（配置目录 `skills/<name>`，skillsDisk 的 userSettings 来源；插件、项目级、云端同步的不算）。
- 新路径前缀：`@growth/<对象 id>/points.json|spec.json`（写用户层成长目录，内容做结构校验）；`@userskill/<name>/<rel>.md`（自装 skill 原件，apply 必须带已批准的 `proposalId`，由 `setApprovalHook` 注入的钩子判定，默认一律拒绝）。

## 踩坑

- `SKILL_TOKEN_BUDGETS` 已随 Skill 五阶段重做移除，避免静态 token 预算卡住结构拆分；正文 token 仍由 `budget.ts` `estimateTokens` 估算并在 `listSkillRows` 展示。
