---
paths:
  - server/src/claude/manager.ts
  - server/src/sessions.ts
  - server/src/engine/sessionEngines.ts
  - server/src/engine/kit/transcript.ts
  - server/src/http.ts
---

## 概要

以下路径相对 server/src。

- POST /api/sessions 分配草稿 id，首条 WS send 可带 config.engine 与账号。已开始的会话沿用[引擎绑定](../engine/binding.md)，没有记录的历史会话走 Claude（http.ts:3136、claude/manager.ts:2136、claude/manager.ts:3669）。
- Agy、Pi 保留各自的原生会话用于续接，列表和历史读取宿主侧 JSONL。Sessions.list 合并 Claude 项目目录和 engine-projects，locate 在两处查找（sessions.ts:527、sessions.ts:598、engine/kit/transcript.ts:15）。
- 分支先检查原生 id、宿主历史和配置，调用引擎 fork 后再复制历史，继承原账号并写新 nativeId（claude/manager.ts:5164、claude/manager.ts:5180）。[Agy](../engine/agy.md) 仅支持整会话，[Pi](../engine/pi.md) 也支持从用户消息分支。

## 踩坑

- 草稿提前锁定引擎 → WS config 也会写非 Claude 绑定 → b4fc666c 将[草稿选择](../engine/frontend.md)保留在前端，首条消息一起提交（claude/manager.ts:1558、claude/manager.ts:3664、仓库根目录 web/src/app/MainApp.tsx:1938）。

## 关键变更

- ae59ec42 将非 Claude 历史单独存放，便于复用历史读取逻辑并隔离原生文件（engine/kit/transcript.ts:15）。接入清单与共享组件见[主会话引擎](../engine/kit.md)。
