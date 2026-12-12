---
paths:
  - server/src/server.ts
  - server/src/claude/manager.ts
  - server/src/http.ts
  - server/src/engine/agy/index.ts
  - server/src/engine/pi/index.ts
  - server/src/engine/validate.ts
  - web/src/app/useSessionAccount.tsx
---

## 概要

以下路径相对 server/src，前端从仓库根目录起算。

- Agy、Pi 主会话各用本引擎的账号池。指定 id 时查 accountFor，未指定取各自活动账号。摘要按绑定的账号是否仍可解析标记 accountMissing（server.ts:513、server.ts:880）。引擎和账号一起存入 [SessionEngines](../engine/binding.md)。
- GET /api/engines 支持 account 和 refresh=1（http.ts:3126）。Agy 冷查或强刷最多等 10 秒，从 [AcpPool](../delegate/agy.md) 取未分组完整 id，思考强度另选四档。Pi 用账号 provider 拼接模型值（server.ts:883、server.ts:898）。
- Manager.engineList 按「引擎:账号」缓存。Agy 查询空时保留最近非空表，无记录时展示 agyCaps.models()。Pi 查询失败可写空表（claude/manager.ts:3618）。草稿和会话配置按账号缓存校验，换号按目标账号检查传入模型，空表跳过成员判断（claude/manager.ts:3658、claude/manager.ts:6227）。
- POST /api/defaults 调 rememberEngineChoice，Bootstrap 返回 engineConfigs（http.ts:3490、http.ts:2882）。换号框根据目标会话加载账号与模型，优先读 engineConfigs 中的账号偏好，再用引擎默认值（web/src/app/useSessionAccount.tsx:307、web/src/app/useSessionAccount.tsx:332）。服务端换号排空并等待退出，写新绑定后创建引擎并 loadSession（claude/manager.ts:6259、claude/manager.ts:6401）。
- Agy 先复制 `conversations/<nativeId>.db` 和存在的 -wal、-shm，源目录缺失的边文件从目标删除。新账号用原 id 调 session/load（claude/manager.ts:643、claude/manager.ts:6393、engine/agy/index.ts:187）。Pi 改 PI_CODING_AGENT_DIR，沿用原生文件（claude/manager.ts:3704、engine/pi/index.ts:180）。

## 踩坑

- Agy 换号后找不到会话 → 数据库在原账号目录 → 239c89a4 先迁移再加载。若已开始排空且在 switching 阶段失败，有旧配置时尝试恢复绑定与配置，由原账号整理交接给目标账号（claude/manager.ts:6440）。
- Agy 可选模型保存默认值却报错 → 11ddcdb5 后 POST /api/defaults 与 parseHandoffChoice 仍传静态 agyModels（仅 gemini-4-hydrogen-low）。已修：/api/defaults 改用 engineList(account) 的按账号列表，交接设置只校验形状（http.ts:421、http.ts:3479）。

## 关键变更

- 11ddcdb5 按账号隔离模型表，防止一个账号可用的 id 在另一个账号触发 Unknown model ID（server.ts:887、claude/manager.ts:3629）。
