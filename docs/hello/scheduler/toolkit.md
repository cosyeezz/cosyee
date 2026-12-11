---
paths:
  - server/src/toolkit/assets/schedule/
  - server/src/toolkit/assets/SKILL.md
  - server/src/pack/cli.ts
---

## 概要

工具包入口列出 schedule 子技能。使用时先读渲染后的 `skills/toolkit/schedule/SKILL.md`，其中包含 spec 字段、脚本/智能体/提醒示例、Vault 引用与汇报规则。ensurePackPlugin 会递归渲染该目录并替换 W、TOOLKIT_DIR。

`cosyee-toolkit schedule` 支持 list、get、create、update、delete、pause、resume、run、runs、report、internal、preview。create/update 使用 `--json <文件路径|->` 提交完整 spec。create 可用 `--origin-session <id>`，省略时读取 COSYEE_SESSION_ID。使用 `schedule help` 查看参数。CLI 通过现有 toolkit agent API 和输出信封运行。
