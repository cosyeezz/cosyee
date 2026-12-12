---
paths:
  - server/src/engine/sessionEngines.ts
  - server/src/engine/validate.ts
  - server/src/claude/manager.ts
  - server/src/workspaces.ts
  - server/src/http.ts
---

## 概要

以下路径相对 server/src。

- SessionEngines 按宿主会话 id 原子保存 `{engine, accountId?, nativeId?}`。默认文件为 `~/.cosyee/session-engines.json`，随 cosyeeHome 变化。get 缺项返回 claude，has 只判断显式记录（engine/sessionEngines.ts:9、engine/sessionEngines.ts:23、engine/sessionEngines.ts:55）。
- 草稿创建、WS config 与首条 send 都经过 Manager.validateSessionConfig（claude/manager.ts:3644、claude/manager.ts:1558、claude/manager.ts:2136）。省略 engine 沿用绑定。只允许尚无绑定、正式 runner、档案绑定和历史的草稿改引擎。非 Claude 草稿校验后写账号，已有 nativeId 或档案绑定时不能借草稿改账号（claude/manager.ts:3650）。
- validateEngineConfig 对 Claude 调 validateConfig。Agy、Pi 要求非空模型，账号模型表非空时还要命中，effort 限 low、medium、high、xhigh，permissionMode 可省略或选 auto、plan（engine/validate.ts:8、claude/manager.ts:3658）。默认设置和交接另有校验，见[账号模型](../accounts/engine.md)。
- createEngine 对 Claude 沿用 createRunner，其他引擎复用 buildRunner 初始化与事件处理，onNativeId 更新绑定。Agy 保存原生 sessionId，Pi 保存会话文件路径，初始指向数据目录的 pi-sessions/<id>.jsonl（claude/manager.ts:3669、claude/manager.ts:3704）。

## 踩坑

- 重启后 Pi 配置丢失 → provider/model 含斜线，套用 Claude 模型正则会跳过整条记录 → 239c89a4 加载 sessionConfigs 时按 engine 校验并保留引擎字段（workspaces.ts:934）。

## 关键变更

- 0b1e5d7e 用缺省绑定兼容历史 Claude 会话，旧数据无需逐条迁移（engine/sessionEngines.ts:59）。
