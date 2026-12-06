---
paths:
  - design/ui-spec.json
  - design/baseline.json
  - web/src/styles/designSpec.test.ts
  - web/src/styles/tokens.css
  - server/src/uiDesign/assets/scripts/spec.mjs
---

## 概要

- 规范：`design/ui-spec.json` 是唯一来源（角色、阶梯、组件契约、规则），`design/designs/<id>.json` 只填取值，`active.json` 选当前设计。
- 生成物：`spec gen` 用两者刷新 `tokens.css` 标记区（`@spec-gen:start/end`）、`design/ui-spec.md`、`design/gallery.html`；tokens 与 `kitDir` 不参与 lint。生成区整段替换，新变量加进 `designs/<id>.json`（如 `passthrough.dark/light`）再 gen，不要手改生成区。
- 测试拦截：`web/src/styles/designSpec.test.ts` 跑 `spec validate` 与 `spec lint --baseline --max 50`，任一「规则 × 文件」超基线即失败。
- 收紧：单模块先 `spec lint --files <文件…>` 自查；修完跑 `node server/src/uiDesign/assets/scripts/ui.mjs spec baseline`，有增项会拒绝，`--force` 才覆盖。

## 关键变更

- 2026-12-02 用户决定：存量违规不集中全量迁移，只靠棘轮基线拦新增；改到哪个模块就顺手迁哪个并收紧基线，每次附前后对比图；不主动排期批量迁移。落地 75c5f68（548 条基线 + 测试棘轮），工具 18fa6d6。
