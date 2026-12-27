---
paths:
  - server/src/claude/manager.ts
  - server/src/session/transcripts.ts
  - server/src/server.ts
  - server/src/engine/sessionEngines.ts
  - server/src/engine/kit/transcript.ts
  - server/src/http.ts
---

## 概要

以下路径相对 server/src。

- POST /api/sessions 分配草稿 id，首条 WS send 可带 config.engine 与账号。已开始的会话沿用[引擎绑定](../engine/binding.md)，没有记录的历史会话走 Claude（http.ts:3136、claude/manager.ts:2136、claude/manager.ts:3669）。
- 列表通过 server.ts 注入的 knownEngineId 读取引擎。未知绑定保留会话行，省略协议无法表达的 engine 字段。
- 会话配置按自身的 engine 判断。旧配置缺省 engine 时仍按 Claude 加载，配置显式指定未知引擎时走[配置旁路](../engine/binding.md)，不作为普通 config 下发。
- 未知绑定在 WS send 省略引擎或显式指定其他引擎时都拒绝执行。重启续跑、队列恢复和到期重试通过 Manager.stopUnavailableEngine 标记引擎不可用，保留待投递消息。启动对账跳过这些绑定，避免因找不到当前版本可识别的历史而清除记录。
- Agy、Pi 保留各自的原生会话用于续接，列表和历史读取宿主侧 JSONL。Sessions.list 合并 Claude 项目目录和 engine-projects，`Transcripts.locate` 在两处查找（server/src/session/transcripts.ts）。`locate` 为正命中建立按根/ID/cwd 的缓存，用 fs.watch（两个根与命中目录）和 5 秒 TTL 作废，同根并发扫描合并为一次，保留 Claude 根优先、cwd 快路径与旧数据回退。
- 分支先检查原生 id、宿主历史和配置，调用引擎 fork 后再复制历史，继承原账号并写新 nativeId（claude/manager.ts:5164、claude/manager.ts:5180）。[Agy](../engine/agy.md) 仅支持整会话，[Pi](../engine/pi.md) 也支持从用户消息分支。

## 踩坑

- 草稿提前锁定引擎 → WS config 也会写非 Claude 绑定 → b4fc666c 将[草稿选择](../engine/frontend.md)保留在前端，首条消息一起提交（claude/manager.ts:1558、claude/manager.ts:3664、仓库根目录 web/src/app/MainApp.tsx:1938）。

## 关键变更

- ae59ec42 将非 Claude 历史单独存放，便于复用历史读取逻辑并隔离原生文件（engine/kit/transcript.ts:15）。接入清单与共享组件见[主会话引擎](../engine/kit.md)。
