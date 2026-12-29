---
paths:
  - server/src/hub/artifactSemantics.ts
  - server/src/hub/artifactSemantics.test.ts
---

## 概要

`artifactSemantics(task: HubTask)` 从宿主可信任务快照生成 `{ proposal, run }` 两个 SHA-256 指纹。固定字段顺序，保留列表顺序。两者绑定任务归属、原始要求、需求版本、基线、决定（含选项及回答）和待核索引；实测另绑定当前契约、提审和复审产物及接线。指纹不是授权，不能代替宿主授权和采集回执。

## 踩坑

提审会递增任务契约号并写入方案，复审会写入通过的方案。设计指纹不含这三项，目标契约号仍由登记授权单独绑定。普通提交、验收及确认不改变指纹，不把 revision、阶段、提交次数或交付卡纳入。采集端须保留采集时指纹，不能从登记时任务倒填。
