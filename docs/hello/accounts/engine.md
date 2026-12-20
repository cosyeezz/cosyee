---
paths:
  - server/src/server.ts
  - server/src/claude/manager.ts
  - server/src/http.ts
  - server/src/engine/agy/index.ts
  - server/src/engine/pi/index.ts
  - server/src/engine/codex/index.ts
  - server/src/delegate/migrate/codex.ts
  - server/src/engine/validate.ts
  - web/src/app/useSessionAccount.tsx
---

## 概要

以下路径相对 server/src，前端从仓库根目录起算。

- Agy、Pi 主会话各用本引擎的账号池。`server.ts` 的 `engineAccount` 仅在未指定 id 时取 `activeId()`，指定后须由 `accountFor` 解析到同一账号。摘要由 `accountMissingOf` 在缺少绑定账号 id 或无法解析时标记 `accountMissing`。引擎和账号一起存入 [SessionEngines](../engine/binding.md)。
- `GET /api/engines` 支持 `account` 和 `refresh=1`。指定一个 `engine` 时 `Manager.engineList(account, refresh, engine)` 只加载该引擎，重复或非法值返回 400。旧 URL 省略 `engine` 仍返回 Claude、Agy、Codex、Pi 四项。主界面非 Claude 模型菜单展开时按目标加载，复用引擎、账号和 `modelKey` 匹配的缓存。新会话发送前还没有模型表时先加载，等用户确认后再发。`server.ts` 的 `agyModels` 冷查或强刷最多等 10 秒，从 [AcpPool](../delegate/agy.md) 取未分组完整 id，思考强度另选四档。`piModels` 用账号 provider 拼接模型值。
- Manager.engineList 按「引擎:账号」缓存。Agy 查询空时保留最近非空表，无记录时展示 agyCaps.models()。Pi 查询失败保留已有缓存，无缓存时返回空表。非 Claude 草稿和会话配置有非空缓存表才核对模型成员。换号 HTTP 请求显式传模型时更严格，`validateEngineModels` 按目标账号调用 `engineList(account.id, false, engine)`，缓存表缺失或不含该模型就拒绝，不能拿展示兜底表通过校验。
- 非 Claude 的 `POST /api/defaults` 调 `rememberEngineChoice`，Bootstrap 返回 `engineConfigs`。换号框按目标会话的引擎取[共享快照](account-snapshot.md)中的账号，展开模型下拉才加载目标账号的模型，优先读 engineConfigs 中的账号偏好，再用引擎默认值。服务端换号排空并等待退出，写新绑定后创建引擎并 loadSession。
- Agy 先复制 `conversations/<nativeId>.db` 和存在的 -wal、-shm，源目录缺失的边文件从目标删除。新账号用原 id 调 session/load（claude/manager.ts:643、claude/manager.ts:6393、engine/agy/index.ts:187）。Pi 改 PI_CODING_AGENT_DIR，沿用原生文件（claude/manager.ts:3704、engine/pi/index.ts:180）。

### Codex

- 与委派共用 CodexAccounts。指定 id 查 accountFor，只有未指定时取 active。原绑定不可用须[显式改绑](session-switch.md)。各账号独立设置 `CODEX_HOME`，默认在 `~/.cosyee/codex-accounts/<accountId>/`，默认账号子目录为 `default`（server.ts:369–373、898，paths.ts:84–91，accounts/codex-env.ts:34）。
- engineList 经 codexBackend.models 分页查 `model/list`，返回模型 id、显示名、实际强度（CODEX_EFFORTS 交集）与 defaultEffort。按 `codex:<accountId>` 缓存，强刷为空保留最近非空表（server.ts:1123–1134，delegate/codexAppServer.ts:1231 起，claude/manager.ts:4260–4272）。前端 Codex 保留实际档位与 defaultEffort，其它非 Claude 仍在四档内取值（web/src/app/useEngineData.ts:10、22–39）。
- Codex 默认/引擎/会话/交接配置与压缩快照白名单含 CODEX_EFFORTS 与 `'default'`；未知引擎会话配置保留全部 Effort 值，其它引擎不变（workspaces.ts:891–972、1364–1385，stops.ts:107–122）。
- 订阅账号通过 CodexPool.readRateLimitsRaw 查 `account/rateLimits/read`，记录窗口并用 parseCodexUsage 解析。API 账号或账号缺失返回 null（server.ts:1290–1300，delegate/codexAppServer.ts:1044–1048）。
- 普通轮和压缩轮的 CodexUsageAdapter 将用量转成 CachePoint，经 onUsage、cachePointToRequest、emitLedgerRequest 写入主会话账本，记录账号、账号类型、会话和思考强度（engine/codex/index.ts:295、334、439–447，claude/manager.ts:3860–3865、3886）。
- 交接偏好按来源账号读写 `codex:<accountId>`（仓库根目录 shared/src/protocol.ts:3010–3012，claude/manager.ts:6832、6848）。换号时若有 nativeId，先复制原线程的 rollout 到目标账号，再写绑定、创建引擎并 loadSession，用原 threadId 调 `thread/resume`（delegate/migrate/codex.ts:134，claude/manager.ts:6600–6616，engine/codex/index.ts:117、214、476）。

## 踩坑

- Agy 换号后找不到会话 → 数据库在原账号目录 → 239c89a4 先迁移再加载。若已开始排空且在 switching 阶段失败，有旧配置时尝试恢复绑定与配置，由原账号整理交接给目标账号（claude/manager.ts:6440）。
- Agy 可选模型保存默认值却报错 → 11ddcdb5 后 POST /api/defaults 与 parseHandoffChoice 仍传静态 agyModels（仅 gemini-4-hydrogen-low）。现在 `/api/defaults` 按目标引擎和账号校验。保存[交接设置](handoff.md)也经 `validateHandoffModels` 分别校验整理和新会话所选的非 Claude 模型。

## 关键变更

- 11ddcdb5 按账号隔离模型表，防止一个账号可用的 id 在另一个账号触发 Unknown model ID（server.ts:887、claude/manager.ts:3629）。
