---
paths:
  - web/src/ui/evolve/EvolvePanel.tsx
  - web/src/ui/evolve/model.ts
  - web/src/ui/evolve/ProposalsTab.tsx
  - web/src/ui/evolve/SkillsTab.tsx
  - web/src/ui/evolve/GrowthTab.tsx
  - web/src/ui/evolve/DiffView.tsx
  - web/src/ui/evolve/PointStat.tsx
  - web/src/ui/evolve/EvolveTabs.css
  - web/src/dev/evolve.tsx
---

## 页签结构

- 一级 6 个（`model.ts` 的 `STATUS_TAB` / `TAB_LABEL`）：问题、待审批、Skill、自成长、记忆、运行。「问题」「待审批」带数量：问题数取 summary 各对象 count 之和，待审批数进面板拉一次 `evolveProposals('pending')`，summary `rev` 变化再拉。
- 「问题」页顶部 `Chip` 单选筛状态（`ISSUE_STATUS`），底部「优化 / 解决 bug」只在「待处理」显示；`focusTarget` 打开落在「问题 / 待处理」。
- 「运行」页顶部 `SegmentedControl` 切 指标 / 监控 / 网络（`RUN_TAB`），头部刷新作用于当前子页。

## 三个新页

- 待审批 `ProposalsTab`：待处理 / 已处理；每条五选一结论，「改后采纳」出说明框；全部条目选了才可提交，`evolveDecide` 返回的 `delivered` 决定提示文案；证据折叠展开 diff / rules / migration / rendered。
- Skill `SkillsTab`：`evolveSkills()` + overview.points；右侧「纳入成长」开关（失败回滚）、KPI、各节与 references 实际值 / 上限、本 skill 上报点；「发起评估」新开会话发 `/cosyee:evolve structure:<target>`。详情栏是 `cz-evolve-skill` 容器，<560px 时 KPI 2×2、上报点行折两行。
- 自成长 `GrowthTab`：上报点 KPI 与分组、经验库卡片、知识库文件（源码模式且 differs 时可「写入出厂」→ `evolvePromoteGrowth('<dir>/<文件名>')`）。
- 词级 diff：`model.ts` 的 `wordDiff`（空白 / 单个 CJK / \w 串 / 单符号分词，单行超 400 token 退化整行），`DiffView` 相邻删增段配对后包 `<mark class="cz-evolve-diff__w">`；`parseUnifiedDiff` 解析统一 diff 字符串。
- 自装 skill 展示名用 `displayTarget`（`skill:user:<名>` → 「自装技能: <名>」），共享 `evolveTargetLabel` 不覆盖它。

## dev 预览

- `?dev=evolve&mock=src&tab=<issues|proposals|skills|growth|memory|run>&theme=light` 直接打开某页。mock 在模块顶层 `installMock` 里同步执行，mock 用到的辅助函数要写成函数声明（`const` 箭头函数会因暂时性死区让整页崩成「界面出错了」）。
