---
paths:
  - server/src/server.ts
  - server/src/claude/manager.ts
  - server/src/http.ts
  - server/src/engine/adapters/agy/
  - server/src/engine/adapters/pi/
  - server/src/engine/adapters/codex/
  - server/src/engine/host/delegateBackend.ts
  - server/src/engine/adapters/codex/migrate.ts
  - server/src/engine/validate.ts
  - server/src/accounts/modelCatalog.ts
  - server/src/accounts/modelCatalogStore.ts
  - server/src/accounts/modelCatalogMigration.ts
  - server/src/engine/host/bindLocalDelegates.ts
  - web/src/core/accountModels.ts
  - web/src/ui/manage/AccountModelsDialog.tsx
  - server/src/accounts/pi.ts
  - server/src/accounts/pi-status.ts
  - web/src/ui/manage/AccountTools.tsx
  - web/src/core/manageClient.ts
  - server/src/engine/adapters/pi/levels.ts
  - shared/src/models.ts
  - shared/src/protocol.ts
  - server/src/http.ts
  - web/src/app/useEngineData.ts
  - web/src/ui/menus/modelMenuItems.ts
  - web/src/ui/header/modelPick.ts
  - web/src/app/useSessionAccount.tsx
---

## 账号模型目录、别名与迁移

- `AccountModelCatalog` 按账号族、账号 ID、backend、完整模型 ID 隔离；`AccountDatabase` 的 `account_models` 表独立于 Claude/API 的模型映射。按账号代次读取、并发探测合并、非空结果事务替换；旧项下架保留别名，首次用末段，清空后展示完整 ID。失败不更新时间。探测入口为 `GenericDelegateBackend.models`，配置换代和首次就绪见 `bindLocalDelegates`，旧账号可按需初始化。
- 账号管理「可用模型」使用可信界面 `GET /api/account-models?backend=…&account=…` 读目录和别名，POST `op: refresh` 或 `op: alias`（`modelId`、`alias`）。主会话、委派和换号只用真实 ID，展示用 `displayName`。手动刷新失败先查账号位置、登录状态和引擎探测，不能把旧缓存当新结果。
- `migratePiRoutes` 在启动和目录写入后检查旧 Pi 配置，只有候选账号目录齐全且唯一命中才写回完整 ID；不改历史或存活会话。无法确认时保留原配置，请重新选择。详见 `docs/architecture/account-models.md`。

## 概要
- VM Claude 订阅与普通 API 通过[客体账号引用](guest-credentials.md)选择模型探测分支，不再靠宿主隔离目录识别；其他引擎仍使用原有路径。

- `DEFAULT_MAIN_ENGINE` 是旧会话缺字段时的默认引擎。`MAIN_ENGINES` 的 `family` 决定交接查哪张账号表，`extraGroups` 只扩展委派组，不改变交接键。账号目录用裸账号键，其余用 `引擎:账号`。新草稿按 `mainModelPolicy` 分流：扩展档、目录声明档和仅默认档先校验模型，动态档先预热，固定档与账号目录直接建草稿。主会话和委派模型强刷共用 `sessionOnlyModelRefresh` 门禁。

以下路径相对 server/src，前端从仓库根目录起算。

- Agy、Pi 主会话各用本引擎的账号池。`server.ts` 的 `engineAccount` 仅在未指定 id 时取 `activeId()`，指定后须由 `accountFor` 解析到同一账号。摘要由 `accountMissingOf` 在缺少绑定账号 id 或无法解析时标记 `accountMissing`。引擎和账号一起存入 [SessionEngines](../engine/binding.md)。
- `GET /api/engines` 支持 `account` 和 `refresh=1`。指定一个 `engine` 时 `Manager.engineList(account, refresh, engine)` 只加载该引擎，重复或非法值返回 400。旧 URL 省略 `engine` 仍返回 Claude、Agy、Codex、Pi 四项。主界面非 Claude 模型菜单展开时按目标加载，复用引擎、账号和 `modelKey` 匹配的缓存。新会话发送前还没有模型表时先加载，等用户确认后再发。`server.ts` 的 `agyModels`（`server.ts:1226`）经新引擎 `engineModels('agy', ...)`（虚拟机账号走 `vmAgyModels`）获取完整模型 id，思考强度另选四档。Pi 与 Agy 的账号和模型表不混用。
- `piModels` 用账号 provider 拼接模型值，保留模型顺序与动态 efforts（off→none），透传 defaultEffort、effortDescriptions、unsupportedEfforts；不支持可选档位时不补四档。模型探测由 `engine/adapters/pi/probe.ts` 与 `GenericDelegateBackend` 执行，解析不到模型即抛错，只缓存非空目录。
- Pi 模型范围管理、主会话（含全部引擎）和委派的 Pi 强刷只接受无 Agent 令牌的界面会话。模型管理与能力同步在异步返回后、重读账号前复核账号根和目录真实路径；凭据、模型、能力快照和备份拒绝符号链接及多硬链接。强刷 RPC 另在创建 sessions 前、能力同步和模型/档位请求返回后检查 sessions、settings.json 和账号目录，再读能力或写压缩配置。此检查不代表旧账号所有读写入口都已加固。
- 自定义接口（accounts/pi.ts、accounts/pi-status.ts）：本机仅在新账号未指定模型或自动范围重登时拉普通 GET /models 确定范围。虚拟机登录通过登录沙箱请求同源清单验证密钥，即使手填模型或保留旧范围也要验证，自动范围复用验证结果，不回落本机；显式输入替换范围，旧账号无范围记录或手动范围重登留空保留原列表。管理面板「管理模型」通过 `POST /api/manage/accounts/{kind}/{id}/actions/{action}` 操作，使用现有目录凭据，不下发 Key。`models-view` 用 `preview: false/true` 读取或预览，`manage-models` 用 `{mode: 'auto'}` 或 `{mode: 'list', models}` 保存。自动模式保存和强刷按上游清单同步；手动模式只保留指定项。清单与手填均不再截断至 50 项。本机能力补全另取同源 GET /models?client_version=1 能力目录按模型 id 合并（只向同源发 Key、禁重定向、15s 超时、4MB 响应上限、白名单字段解析）；能力快照写账号目录 `pi-capabilities.json`（`{version, baseUrl, checkedAt?, range?, models}`），models.json 只为对应模型更新 `reasoning` / `thinkingLevelMap`（上游声明 ∩ Pi 原生档位，none/off→off，ultra/persistent 等未知档不写入），其它模型字段与旧能力保留，普通全量 / 指定范围记作 `range: auto / specified`。`preparePiCustomModels` 按 ids 合并并双文件原子替换（失败回滚）；`ensurePiCustomCapabilities` 只处理有 API Key 且已有模型的自定义账号，15 分钟 TTL（失败缓存 60s，refresh=true 绕过），同目录并发合并，写前重读地址/凭据；旧账号无能力快照时首次成功写入前单次备份 models.json 到 `models.json.bak`（不覆盖，失败中止）。能力补全失败保留旧能力；自动同步列表为空或失败时保留原列表并提示。读取时 `readPiCapabilities` 优先快照，缺失项从 models.json 的 reasoning/thinkingLevelMap 推导；模型解析时再用 `mergePiCapabilities` 与实际支持档位按声明顺序取交集，未命中的声明档位进入 unsupportedEfforts，空 efforts/空模型表不补固定四档（与回读/空闲重载见 [Pi](../engine/pi.md)）。
- Pi 自定义模型：`writeCustomModels` 和 `mergePiCustomModels` 为新模型及缺少 `input` 的旧模型默认写入 `['text', 'image']`。已有 `['text']` 无法区分旧默认值和用户选择，保留所有显式配置；需要图片时单独修改目标账号 `models.json` 中对应模型的 `input`。默认声明不保证上游支持图片。
- `Manager.engineList` 按「引擎:账号」缓存。Agy、Codex 查询失败或返回空表都保留旧表；无缓存时只有 Agy 用 `agyCaps.models()` 兜底展示，Codex 返回 `[]`。Pi 查询失败保留旧表，无缓存返回 `[]`；只有 `piModels` 回调成功返回 `[]` 才会用空表覆盖旧表，实际提供方解析为空走失败路径。Codex、Pi 按请求序号防止迟到响应覆盖新结果。 账号缺配置（没选网络、没登录等）导致取不到模型时，`validateEngineModels` 和交接、到点压缩直接报缺什么（409 或对应失败文案），不说“不支持模型”；其他错误不透出原文。
- 默认设置、交接和显式带模型的换号请求经 `Manager.validateEngineModels` 按引擎加载目标账号模型表；缺表、空表或模型不在表中均拒绝，不能用展示兜底表通过。传了 effort 还须经 `validateEngineConfig` 按模型能力校验，见[引擎绑定](../engine/binding.md)。
- 非 Claude 的 `POST /api/defaults` 调 `rememberEngineChoice`，Bootstrap 返回 `engineConfigs`。换号框按目标会话的引擎取[共享快照](account-snapshot.md)中的账号，展开模型下拉才加载目标账号的模型，优先读 engineConfigs 中的账号偏好，再用引擎默认值。服务端换号排空并等待退出，写新绑定后创建引擎并 loadSession。
- Agy 先复制 `conversations/<nativeId>.db` 和存在的 -wal、-shm，源目录缺失的边文件从目标删除。新账号用原 id 调 session/load（`copyAgyConversation`、`engine/adapters/agy/`）。Pi 改 `PI_CODING_AGENT_DIR`，沿用原生文件。主会话启动前 `ensurePiCustomCapabilities`，用账号 models.json 的 sha256 指纹在空闲发送前经 `/cosyee-reload-models` 热重载模型配置，不重启进程，失败时要求重新打开会话（`engine/adapters/pi/`、`engine/adapters/pi/levels.ts`）。

- Pi 虚拟机账号的模型预览、保存与强刷经 `guestProbe` 在已运行的客体中完成。`guestPi` 从 `/models` 读取模型及可用的窗口、推理能力，最多处理 500 个模型，不执行本机的独立能力目录补全和压缩配置写入。`models.json` 与能力文件不离开仓库。停机预览只读同代内存缓存，无缓存或保存时明确报停机。手动测试连接不开机，无额度接口。

### Codex

- 与委派共用 CodexAccounts。指定 id 查 accountFor，只有未指定时取 active。原绑定不可用须[显式改绑](session-switch.md)。各账号独立设置 `CODEX_HOME`，默认在 `~/.cosyee/codex-accounts/<accountId>/`，默认账号子目录为 `default`（`codexAccountSource`、`codexAccountEnv`、`codexDefaultAccountHome`）。
- `engineList` 经新引擎 `engineModels('codex', ...)`（`server.ts:1222`、`engine/adapters/codex/pool.ts`、`claude/manager.ts`）分页查 `model/list`，返回模型 id、显示名、实际强度（`CODEX_EFFORTS` 交集）与 `defaultEffort`；后端给出 `effortDescriptions`/`unsupportedEfforts` 时一并透传。按 `codex:<accountId>` 缓存，强刷为空保留最近非空表。前端 Codex 保留实际档位与 `defaultEffort`，Pi 保留动态档位元数据，Agy 仍四档（`web/src/app/useEngineData.ts`）。
- Codex 默认/引擎/会话/交接配置与压缩快照白名单含 CODEX_EFFORTS 与 `'default'`；未知引擎会话配置只保留 `ALL_EFFORT_VALUES` 中的已知档位（`sanitize`、`cloneQuotaCompact`）。
- 订阅账号经新引擎 `dual.local.codexRateLimits`（`server.ts:2087`、`engine/adapters/codex/pool.ts`）查 `account/rateLimits/read`，记录窗口并用 `parseCodexUsage` 解析；迟到或缺少账号代次时不更新当前额度。API 账号或账号缺失返回 null。
- 普通轮和压缩轮的用量经 `engine/adapters/codex/` 与 `engine/host/usageLedger.ts` 写入新用量账本，记录账号、账号类型、会话和思考强度。
- 交接偏好按来源账号读写 `codex:<accountId>`（`handoffPrefKey`）。换号时若有 nativeId，先复制原线程的 rollout 到目标账号，再写绑定、创建引擎并 loadSession，用原 threadId 调 `thread/resume`（`engine/adapters/codex/migrate.ts`、`performAccountSwitch`、`engine/adapters/codex/`）。

## 踩坑

- Agy 换号后找不到会话 → 数据库在原账号目录 → 239c89a4 先迁移再加载。若已开始排空且在 switching 阶段失败，有旧配置时尝试恢复绑定与配置，直接交接给目标账号，不执行原账号整理轮，也不覆盖手动偏好（`performAccountSwitch`）。
- Agy 可选模型保存默认值却报错 → 11ddcdb5 后 POST /api/defaults 与 parseHandoffChoice 仍传静态 agyModels（仅 gemini-4-hydrogen-low）。现在 `/api/defaults` 按目标引擎和账号校验。保存[交接设置](handoff.md)时仅经 `validateEngineModels` 校验新会话目标，来源引擎和账号只作为记忆键。

## 关键变更

- 11ddcdb5 按账号隔离模型表，防止一个账号可用的 id 在另一个账号触发 Unknown model ID（`Manager.engineList`）。
