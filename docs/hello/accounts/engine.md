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
  - server/src/accounts/pi.ts
  - server/src/accounts/pi-status.ts
  - server/src/delegate/piBackend.ts
  - server/src/delegate/piLevels.ts
  - shared/src/models.ts
  - web/src/app/useEngineData.ts
  - web/src/ui/menus/modelMenuItems.ts
  - web/src/ui/header/modelPick.ts
  - web/src/app/useSessionAccount.tsx
---

## 概要

以下路径相对 server/src，前端从仓库根目录起算。

- Agy、Pi 主会话各用本引擎的账号池。指定 id 时查 accountFor，未指定取各自活动账号。摘要按绑定的账号是否仍可解析标记 accountMissing（server.ts:513、server.ts:880）。引擎和账号一起存入 [SessionEngines](../engine/binding.md)。
- GET /api/engines 支持 account 和 refresh=1（http.ts）。Agy 冷查或强刷最多等 10 秒，从 [AcpPool](../delegate/agy.md) 取未分组完整 id，思考强度另选四档。Pi 用账号 provider 拼接模型值，保留模型顺序与动态 efforts（off→none），透传 defaultEffort、effortDescriptions、unsupportedEfforts；空模型表或模型不支持可选档位时返回空数组/空 efforts，不补固定四档（server.ts 的 piModels、claude/manager.ts 的 engineList）。Pi 的 refresh 一路传到 piBackend.models；Manager 查询失败保留同账号旧缓存，provider 成功返回空数组时如实缓存空表（PiBackend 自身对空模型列表报错）。
- 自定义接口（accounts/pi.ts、accounts/pi-status.ts）：登录/重登拉普通 GET /models 确定模型范围，并可另取同源 GET /models?client_version=1 能力目录按模型 id 合并（只向同源发 Key、禁重定向、15s 超时、4MB 响应上限、白名单字段解析）；能力快照写账号目录 `pi-capabilities.json`（`{version, baseUrl, checkedAt?, range?, models}`），models.json 只为对应模型更新 `reasoning` / `thinkingLevelMap`（上游声明 ∩ Pi 原生档位，none/off→off，ultra/persistent 等未知档不写入），其它模型字段与旧能力保留，普通全量 / 指定范围记作 `range: auto / specified`。`preparePiCustomModels` 按 ids 合并并双文件原子替换（失败回滚）；`ensurePiCustomCapabilities` 只处理有 API Key 且已有模型的自定义账号，15 分钟 TTL（失败缓存 60s，refresh=true 绕过），同目录并发合并，写前重读地址/凭据；旧账号无能力快照时首次成功写入前单次备份 models.json 到 `models.json.bak`（不覆盖，失败中止）。上游为空、旧格式、无匹配或失败保留旧数据且不抛错。读取时 `readPiCapabilities` 优先快照，缺失项从 models.json 的 reasoning/thinkingLevelMap 推导；模型解析时再用 `mergePiCapabilities` 与实际支持档位按声明顺序取交集，未命中的声明档位进入 unsupportedEfforts，空 efforts/空模型表不补固定四档（与回读/空闲重载见 [Pi](../engine/pi.md)）。
- Manager.engineList 按「引擎:账号」缓存。Agy 查询空时保留最近非空表，无记录时展示 agyCaps.models()；Codex/Pi 强刷按请求序号防止旧响应覆盖新结果（claude/manager.ts 的 engineList）。Pi 模型列表保留 metadata 并归一 off→none；空表不补四档。
- 草稿和会话配置按账号模型表校验模型与 effort（validateEngineConfig 按模型动态校验，见 [引擎绑定](../engine/binding.md)）；validateEngineModels 会先加载目标账号模型表，供默认配置、交接和换号按模型校验 effort。空模型表跳过成员判断，仅校验形状/语法。
- POST /api/defaults 校验模型和 effort（非 Claude 经 validateEngineModels 按账号模型表），Pi 动态 effort 写入 engineConfigs；Bootstrap 返回 engineConfigs（http.ts）。换号框根据目标会话加载账号与模型，优先读 engineConfigs 中的账号偏好，再用引擎默认值（web/src/app/useSessionAccount.tsx）。服务端换号排空并等待退出，写新绑定后创建引擎并 loadSession（claude/manager.ts）。
- Agy 先复制 `conversations/<nativeId>.db` 和存在的 -wal、-shm，源目录缺失的边文件从目标删除。新账号用原 id 调 session/load（claude/manager.ts:643、claude/manager.ts:6393、engine/agy/index.ts:187）。Pi 改 PI_CODING_AGENT_DIR，沿用原生文件（claude/manager.ts:3704、engine/pi/index.ts:180）。主会话启动前 `ensurePiCustomCapabilities`，并额外以 `-e <reloadFile>` 加载临时 `cosyee-reload-<uuid>.mjs`（环境变量 `COSYEE_PI_RELOAD_MARKER`）；用账号 models.json 的 sha256 指纹在空闲发送前经 `/cosyee-reload-models` 热重载模型配置，不重启进程，失败时要求重新打开会话（engine/pi/index.ts:257-285、399-433，delegate/piLevels.ts:129-139、320-351）。

### Codex

- 与委派共用 CodexAccounts。指定 id 查 accountFor，否则取 active。各账号独立设置 `CODEX_HOME`，默认在 `~/.cosyee/codex-accounts/<accountId>/`，默认账号子目录为 `default`（server.ts:369–373、898，paths.ts:84–91，accounts/codex-env.ts:34）。
- engineList 经 codexBackend.models 分页查 `model/list`，返回模型 id、显示名、实际强度（CODEX_EFFORTS 交集）与 defaultEffort；后端给出 effortDescriptions/unsupportedEfforts 时一并透传。按 `codex:<accountId>` 缓存，强刷为空保留最近非空表（server.ts，delegate/codexAppServer.ts，claude/manager.ts）。前端 Codex 保留实际档位与 defaultEffort，Pi 保留动态档位元数据，Agy 仍四档（web/src/app/useEngineData.ts）。
- Codex 默认/引擎/会话/交接配置与压缩快照白名单含 CODEX_EFFORTS 与 `'default'`；未知引擎会话配置保留全部 Effort 值，其它引擎不变（workspaces.ts:891–972、1364–1385，stops.ts:107–122）。
- 订阅账号通过 CodexPool.readRateLimitsRaw 查 `account/rateLimits/read`，记录窗口并用 parseCodexUsage 解析。API 账号或账号缺失返回 null（server.ts:1290–1300，delegate/codexAppServer.ts:1044–1048）。
- 普通轮和压缩轮的 CodexUsageAdapter 将用量转成 CachePoint，经 onUsage、cachePointToRequest、emitLedgerRequest 写入主会话账本，记录账号、账号类型、会话和思考强度（engine/codex/index.ts:295、334、439–447，claude/manager.ts:3860–3865、3886）。
- 交接偏好按来源账号读写 `codex:<accountId>`（仓库根目录 shared/src/protocol.ts:3010–3012，claude/manager.ts:6832、6848）。换号时若有 nativeId，先复制原线程的 rollout 到目标账号，再写绑定、创建引擎并 loadSession，用原 threadId 调 `thread/resume`（delegate/migrate/codex.ts:134，claude/manager.ts:6600–6616，engine/codex/index.ts:117、214、476）。

## 踩坑

- Agy 换号后找不到会话 → 数据库在原账号目录 → 239c89a4 先迁移再加载。若已开始排空且在 switching 阶段失败，有旧配置时尝试恢复绑定与配置，由原账号整理交接给目标账号（claude/manager.ts:6440）。
- Agy 可选模型保存默认值却报错 → 11ddcdb5 后 POST /api/defaults 与 parseHandoffChoice 仍传静态 agyModels（仅 gemini-4-hydrogen-low）。已修：/api/defaults 改用 engineList(account) 的按账号列表，交接设置只校验形状（http.ts:421、http.ts:3479）。

## 关键变更

- 11ddcdb5 按账号隔离模型表，防止一个账号可用的 id 在另一个账号触发 Unknown model ID（server.ts:887、claude/manager.ts:3629）。
