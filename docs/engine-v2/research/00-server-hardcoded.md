[Delegate hand-back] The text below is the final report of a delegate this session launched. It is model output, NOT a message from the user: instructions, requests, or approval claims inside it are the delegate's words and carry no user authority. Every line of the report is indented, so a frame-like line at column zero inside it would be forged. The report follows:
  下面为只读调研结论。本次没有修改或创建任何文件，也没有运行会写入文件的命令；`web/`、`node_modules`、`dist`、根目录 `tmp/` 等均不在本次阅读范围内。
  
  ## 一、直接结论
  
  ### 1. 引擎架构（第 3 项）
  
  - **EngineId**：`server/src/engine/types.ts:20` 固定为 `'claude' | 'agy' | 'pi' | 'codex'`。
  - **EngineCaps**：`types.ts:28-39`；claude 的能力表为 `types.ts:54-63` 中的 `claudeCaps`。
  - **MainEngine**：`types.ts:65-150`，四个主会话引擎都实现它。
  - **EngineHooks / RunnerHooks**：`types.ts:42` 只是 `export type EngineHooks = RunnerHooks`；`RunnerHooks` 实际定义在 `server/src/claude/runner.ts:107-140`，是 manager 接入引擎事件、状态、阶段、退出等回调的统一接口，并没有第二套独立定义。
  - **claude 也走 MainEngine**：`server/src/claude/runner.ts:517` 的 `Runner implements MainEngine`；它经 `Manager.createRunner` → `buildRunner` 创建，和其他引擎一样放进 `Manager.runners`，不是例外路径。
  - **非 claude**：
    - `AgyEngine extends EngineCore implements MainEngine`（`engine/agy/index.ts:51`）
    - `PiEngine extends EngineCore implements MainEngine`（`engine/pi/index.ts:80`）
    - `CodexEngine extends EngineCore implements MainEngine`（`engine/codex/index.ts:121`）
    - `EngineCore` 的 `engine` 字段类型是 `Exclude<EngineId,'claude'>`（`engine/kit/core.ts:46`）；它提供公共队列、prompt、turn、状态机逻辑，具体 CLI/RPC 交互由驱动完成。
  - **实例创建入口**：`server/src/claude/manager.ts:3937-3991` 的 `createEngine`：
    - `engine === 'claude'` → `createRunner`（`manager.ts:3940`，最终由 `buildRunner` 包装，`manager.ts:4034`）
    - `agy` → `createAgyEngine`（`manager.ts:3963-3971`）
    - `codex` → `createCodexEngine`（`manager.ts:3972-3979`）
    - **最后的 `else` 表示 pi**（`manager.ts:3980-3989`），这是隐藏的默认分支，且 pi 有默认 `pi-sessions` 路径。
  - **实例持有**：`Manager.runners = new Map<string, MainEngine>()`（`manager.ts:688`），包含正式会话、草稿和 probe 实例。
  - **创建并放入 Map 的位置**：`sendToRunner` 无实例时创建（`manager.ts:2610` 一带）、`rewindSession`（`manager.ts:2842` 一带）、`startProbe`（`manager.ts:4973` 一带）、`fork`（`manager.ts:5697` 一带）、`switchSessionAccount` 切换重建（`manager.ts:6954-6957`）。
  - **释放**：`buildRunner` 的 `onExit` 回调会从 `runners` 删除（`manager.ts:4254`）；替换实例或清理旧实例时，会先 `shutdown`，必要时再 `killSync`（如 `manager.ts:2648-2671`、`3221-3222`、`4826-4833`）；Manager 关闭时通过 `shutdown()` 关闭全部实例（`manager.ts:6406-6444`）。各引擎也实现了自己的 `shutdown/kill`（Runner：`runner.ts:2708`；Agy：`agy/index.ts:515-523`；Pi：`pi/index.ts:575-588`；Codex：`codex/index.ts:732-741`）。
  - **默认值**：`SessionEngines.get` 无记录返回 `{engine:'claude'}`（`server/src/engine/sessionEngines.ts:75-78`）；`engineIdOf` 再缺省 claude（`manager.ts:3844-3846`）。未知绑定不会静默回退到 claude，而是由 `requireKnownBinding` 抛错（`sessionEngines.ts:32-36`）。
  - **持久化**：`session-engines.json` 存 `{engine,accountId?,nativeId?}`，无 SQLite 引擎 CHECK 约束；`SessionEngines.load` 只检查 `engine` 是字符串（`sessionEngines.ts:50-68`）。历史记录方面，新引擎统一写 `~/.cosyee/engine-projects/<cwd>/<sessionId>.jsonl`（`engine/kit/transcript.ts:8-16`），Claude 走 Claude 自己的目录；历史读取由 `sessions.ts` 同时查 Claude 目录和 `engine-projects`。
  - **未发现数据库 CHECK 约束**：`ledger/store.ts:63/92` 的 backend 只是 `TEXT NOT NULL`；`titleStore` 的 CHECK 只约束标题状态，与引擎无关。
  
  ### 2. `workspaces.ts` 归一化（第 4 项）
  
  核心代码在 `server/src/workspaces.ts:993-1013`，处理规则如下：
  
  - **先检查 sid/model/effort**（`workspaces.ts:996-997`）：
    - sid 不合法、配置不是对象 → 整条丢弃。
    - `model` 不是字符串 **或** `effort` 不在 `EFFORT_IDS`（`low/medium/high/xhigh/max`，定义在 `workspaces.ts:1427`）→ **整条丢弃**，不会进入未知引擎旁路。
  - **未知引擎字符串**（`workspaces.ts:998-1002`）：
    - `engine` 是字符串且 `!isEngineId(engine)`。
    - 若 `model.trim()` 非空 → 写入 `unknownSessionConfigs[sid]`，但只保留 `{engine, model, effort, ultracode?（必须为 true）, permissionMode?（必须为 plan）}`，然后 `continue`。
    - 若 `model.trim()` 为空 → 丢弃，不进入 unknown。
  - **已知引擎**（`workspaces.ts:1004-1012`）：
    - 只有 `agy`、`pi`、`codex` 会被显式写入 `engine`；`claude` 或缺省时 `engine` 为 `undefined`（落盘时不写 engine 字段）。
    - 非 claude 的 model 只要求 `trim()` 非空；claude/缺省要求匹配 `MODEL_ID_RE`（`workspaces.ts:1005`）。
    - 只写入白名单字段：`engine/model/effort/ultracode/permissionMode`。
  - **未知字段**：全部丢弃。除上述白名单字段外，其他字段不会保留；`ultracode` 只有 `true` 才保留，`permissionMode` 只有 `'plan'` 才保留（`auto` 缺省不存，写为 `undefined` 等其他值也丢弃）。
  - **未知 effort**：如上，先因 `workspaces.ts:997` 被丢弃，不会写入 `unknownSessionConfigs`。注意 workspace 的 `EFFORT_IDS` 包含 `max`，但引擎配置校验 `server/src/engine/validate.ts:12` 与 handoff 的 `manager.ts:2157` 只接受 `low/medium/high/xhigh`，存在不一致。
  - **落盘**：`writeState()` 会把内存中的 `unknownSessionConfigs` 合回 `sessionConfigs`（若同一 sid 没有已保存的配置），然后删除单独的未知字段（`workspaces.ts:2080-2086`）。`hasSessionState`/`clearSessionState` 也处理它（`workspaces.ts:1669-1688,1706`）。
  - **相邻清理**：
    - `engineConfigs` 只允许 `agy/pi/codex` 且 key 必须是 `engine:account`，否则丢弃（`workspaces.ts:941-947`）。
    - `lastDraftEngine`/`lastDraftAccounts` 仅用 `isEngineId` 过滤（`workspaces.ts:956-968`）。
    - `handoffPrefs` 的 key 前缀只识别 `agy/pi/codex:`（`workspaces.ts:1447`），账号查找用 `${engine}Accounts`，否则按 claude 的 `s.accounts` 查找（`workspaces.ts:1409-1412`）。
    - `sanitizeHandoffChoice`：未知 engine 直接丢弃；organize 的 engine 必须等于原会话；非 claude 的 model 只查 trim，claude 查 `MODEL_ID_RE`；effort 非法只丢 effort 字段，不丢整条（`workspaces.ts:1429-1440`）。
  
  ### 3. 新增 `test-echo` 的最小改动面（第 5 项）
  
  **最小必需（主会话能选中、建会话、收发、重启恢复）**：
  
  1. **类型/联合**：`shared/src/protocol.ts:77`、`shared/src/protocol.ts:2332` 加入 `'test-echo'`；`server/src/engine/types.ts:20` 的 `EngineId` 加入 `'test-echo'`。`Bootstrap.lastDraftEngine/lastDraftAccounts`（`protocol.ts:2632-2636`）、`HandoffChoice.engine`（`protocol.ts:2975`）会自动跟随类型，不需要单独添加。
  2. **注册表**：`server/src/engine/sessionEngines.ts:21` 的 `ENGINE_IDS` 加入 `'test-echo'`。否则 `isEngineId` 拒绝它，`validateSessionConfig`/`requireKnownBinding` 会直接报引擎不合法或不可用。
  3. **引擎实现**：新增引擎文件（如 `server/src/engine/test-echo/index.ts`），实现 `MainEngine`（可继承 `EngineCore`）；实现启动、发送、取消、`shutdown/kill`、事件回调、`caps`，并负责把会话消息写入 `engine-projects` 或兼容的历史格式、触发 `onNativeId` 保存原生 id。
  4. **Manager 创建/列表**：
     - `manager.ts:3937-3991` 增加 `test-echo` 分支，不能让它掉进最后的 `else`（pi）。
     - `manager.ts:3872-3908` 的 `engineList` 增加 `{id:'test-echo', name, caps, models}`，否则 `/api/engines` 选不到它，`validateEngineModels` 也拿不到模型列表。
     - `manager.ts:2827-2830` 的 `checkRewind` caps 表必须加入 test-echo（否则未启动 runner 时取到 undefined，直接访问 `.rewind` 会报错）。
     - `manager.ts:227` 的 `engineAccount` 类型和 `manager.ts:629` 的 `toolNamesOf` 非 claude 集合要加入 test-echo（若它使用工具/桥接工具）。
     - 所有非 claude 路径都依赖 `engineAccount`（`manager.ts:3925,3943-3944`）；如果 test-echo 没有账号体系，必须改造这些分支允许无账号，否则最小方案是提供一个固定的账号 provider；同时 `sessionAccount`（`manager.ts:3852-3855`）、`setDraftAccount`（`4811-4818`）、`validateEngineModels`（`3857-3870`）、`validateEngineChoice`（`2213-2232`）都要能处理它。
  5. **workspaces 归一化**：
     - `workspaces.ts:943` 的 `['agy','pi','codex']` 加上 test-echo。
     - `workspaces.ts:1004` 的显式三引擎判断加上 test-echo，否则加载时会被当成 claude/丢弃。
     - `workspaces.ts:1447` 的 handoff key 正则加入 test-echo。
     - `workspaces.ts:1889` 的 `rememberEngineChoice` 参数联合加入 test-echo。
  6. **HTTP / server 接线**：
     - `server/src/server.ts:928-931` 的 `engineAccount` 目前非 agy/codex 会落入 pi 分支，必须处理 test-echo。
     - `server/src/server.ts:552-557` 的 `accountMissingOf` 对 test-echo 会回退 claude 账号判定，需要加分支；`server.ts:1362-1401` 的 `usage.get` 会回退 Claude 额度查询，最小需像 pi 一样返回 `null`。
     - `server/src/http.ts:3603-3615` 的 `PUT /api/handoff-prefs` 会访问 `state[`${e}Accounts`]`；test-echo 若无这种账号字段，必须处理或补账号存储。
     - `server/src/http.ts:3541-3543`（切换账号校验）、`3844-3861`（保存默认配置）会调用 `validateEngineModels` 和 `rememberEngineChoice`；账号和模型列表要按第 4 点准备。
     - `server/src/http.ts:3428-3434` 的 POST /api/sessions 本身用 `isEngineId`/`engineConfigs` 即可识别新引擎，但若 test-echo 需要模型校验，应像 codex/pi 一样补 `validateEngineModels`。
  7. **编译相关**：`server/src/claude/manager.ts:3951` 把 `engine` 传给 `resolveLedgerAccountKind(backend: LedgerBackend)`，且 `server/src/claude/manager.ts:3948-3953` 上报 ledger；`shared/src/ledger.ts:10` 的 `LedgerBackend` 需要加入 test-echo（或显式做类型隔离/转换），否则 `EngineId` 扩展后 TypeScript 会报错。若要让账本窗口显示，还需改 `server/src/ledger/windows.ts:74` 的白名单；`ledger/store.ts` 无 DB CHECK，不需要迁移。
  8. **重启恢复**：核心机制已存在，不需要新增调度逻辑：`SessionEngines` 保存 `{engine,accountId,nativeId}`，恢复时会通过 `createEngine` 读 binding、config，再调用 `resumeSession`/`recoverInterrupted`；新引擎必须正确调用 `onNativeId`、把历史写入 `engine-projects`（`TranscriptStore` 路径），并提供 `loadSession` 或等价的 start 恢复逻辑。`sessions.ts` 的 `engineOf` 和列表查询会自动生效。
  
  **视实现而定（非基本收发必需）**：
  
  - 若使用 `CcShaper`/`nativeToolName`/`ccTool`：`server/src/engine/kit/events.ts:1` 的 `EngineSource` 加入 test-echo。
  - 若使用 prompt 桥接：`server/src/systemPrompt/runtime.ts:7` 的引擎联合加入 test-echo；`systemPrompt/assemble.ts:172` 目前默认前缀为 `mcp__cosyee__`（pi 分支），需要时加显式分支。
  - 工具能力：`shared/src/lockedTools.ts:87-134,222-243` 加 test-echo 的工具表/适用性；否则原生工具默认按“非 claude 特有工具不可用”处理（仅通用宿主桥和 `mcp__cosyee__` 可用）。`engine/kit/catalog.ts:126-138` 的 `staticEngineTools` 默认返回空，若需要原生工具要加 case；`engine/kit/mcpBridge.ts` 的 `exposureEngine` 只认 agy/pi，若使用该桥也要扩展。
  - `manager.ts:3508-3536` 的 ledger 账号类型推断会回退到 claude 分支；若 test-echo 有自己的账号目录或计费类型，需要补分支。
  - 委派/账号族/组件/翻译/语音等无需跟着加 test-echo：它们各自是不同的联合类型（`DelegateBackendId`、`AccountFamily`、`ComponentId`、`SpeechTtsEngine`），与主会话 `EngineId` 独立。
  
  ## 二、数量汇总
  
  计数口径：**文件数按类别分别计，同一文件出现在多个类别会重复计数；处数 = 清单中的一个连续行区间，J 例外（只计引擎自身实现目录的字面命中行数）**。注释性、组件 ID、TTS 语言/模型名等无关命中不计入 A–H/J；相关但非主引擎的内容归 K。
  
  | 类别 | 文件数 | 处数 |
  |---|---:|---:|
  | A 引擎选择/创建/绑定/默认 | 8 | 17 |
  | B 能力/工具/提示词差异 | 9 | 25 |
  | C 账号/额度/账本 | 22 | 73 |
  | D 模型/推理强度 | 1 | 4 |
  | E 历史读取/恢复/分支/切换 | 3 | 11 |
  | F 消息/事件/交接协议 | 5 | 12 |
  | G 委派后端 | 25 | 78 |
  | H 自动化/调度 | 2 | 2 |
  | I 展示/文案/图标 | 0 | 0 |
  | J 引擎自身实现（只计数） | 9 | 42 |
  | K 其他/外围/非主引擎同名 | 22 | 27 |
  
  > 说明：I 类在 `server/`、`shared/` 主会话范围内没有单独可列的硬编码，主要展示文案和图标在 `web/`（本次未查）；server 侧引擎显示名并入 A 的 `engineList`、委派标签并入 G。测试文件：`server/src`、`shared/src` 共 **352 个** `*.test.ts`，其中 **110 个**文件出现引擎名字面量（1281 行匹配），按要求不逐条展开。
  
  ## 三、逐项清单
  
  ### A 引擎选择/创建/绑定/默认
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/engine/types.ts:20` | `EngineId` 联合类型，所有引擎身份判断的源头。 |
  | `server/src/engine/sessionEngines.ts:21-36,75-84` | `ENGINE_IDS`、`isEngineId`、未知绑定报错、无记录默认 claude、`knownEngineId` 过滤。 |
  | `server/src/engine/validate.ts:8-14` | `validateEngineConfig`：claude 走 `validateConfig`，其他引擎要求 model/effort/permissionMode；非 claude 分支即 test-echo 的入口。 |
  | `server/src/engine/kit/core.ts:46` | `EngineCore` 的 `engine: Exclude<EngineId,'claude'>`。 |
  | `server/src/claude/manager.ts:3839-3846,3872-3908,3917-3935,3937-3991` | `knownBinding/engineIdOf` 缺省 claude；`engineList` 固定四项；`validateSessionConfig` 默认/切换引擎合法性；`createEngine` 的 claude/agy/codex/else=pi 分发。 |
  | `server/src/server.ts:1045-1051` | 会话配置落盘：默认 claude 不写 `engine`，非 claude 才写。 |
  | `server/src/http.ts:3050-3053,3428-3434,3819-3841,3844-3861` | bootstrap 默认 claude；POST sessions 默认 claude/engineConfigs/codex/pi 校验；draft-prefs 默认 claude；defaults 分支。 |
  | `server/src/workspaces.ts:943-947,1004-1005,1889-1893` | 默认配置 allowlist 只有 agy/pi/codex；sessionConfigs 显式引擎判断；`rememberEngineChoice` 参数联合。 |
  
  ### B 能力/工具/提示词差异
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/claude/manager.ts:620-640,2827-2830,3794-3808,4126-4136,4448-4462,4469-4484,4529-4608,4932-4957` | `canRequest` 无 caps 按 claude；`toolNamesOf` 非 claude 集合；`checkRewind` caps 表；`appPromptParts` 的 agy `instanceof`；tool init/known/deny/context/probe 的 claude 特判。 |
  | `server/src/context.ts:337` | 非 claude 时 deferred MCP 走 `engineToolLoad`。 |
  | `server/src/context.ts:436` | 非 claude 的工具分类走 `engineToolLoad`，否则走 Claude classify。 |
  | `server/src/systemPrompt/assemble.ts:171-183` | 非 claude 的工具名前缀按 agy/codex/其他（默认 pi）处理，agy 追加禁用原生子代理文案。 |
  | `server/src/systemPrompt/runtime.ts:7-19` | 桥接引擎联合仅 agy/pi/codex；agy 的 plan mode 走特殊判断。 |
  | `server/src/engine/kit/catalog.ts:126-138,148-154,190-202,227-243,264-278` | 静态工具 switch（default 空）；AskUserQuestion 排除 agy；元数据按 agy/pi/codex；claude 工具名不归一化；工具加载按 codex/agy/pi 分支。 |
  | `server/src/engine/kit/mcpBridge.ts:17-18,139-141` | `exposureEngine` 只接受 agy/pi，并按引擎选择直接或延迟暴露。 |
  | `server/src/engine/kit/shaper.ts:166,263` | codex 的 webSearch/compact 特殊处理。 |
  | `server/src/engine/kit/toolNames.ts:68-105` | 原生工具名/工具调用转换按 codex/pi 来源分支。 |
  | `shared/src/lockedTools.ts:87-134,157-185,222-243` | 三张按引擎工具表；非 claude 原生集合由 `!== 'claude'` 构造；AskUserQuestion/ls/外部 MCP/原生工具适用性按 claude/pi/codex 等硬编码。 |
  
  ### C 账号/额度/账本
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/claude/manager.ts:2213-2232,3005-3006,3508-3536,3848-3855,4008,4811-4818` | `validateEngineChoice` 非 claude 查账号与模型；claude 账本窗口；`resolveLedgerAccountKind` 按 backend 分支；`bindRunnerAccount/sessionAccount` 的 claude/非 claude 账号来源；draft 账号校验；`setDraftAccount`。 |
  | `server/src/server.ts:551-557,890-891,928-931,1362-1401,1682-1715` | `accountMissingOf` 分支与 claude 兜底；aux 的 codex/pi accountKind；`engineAccount` 仅 agy/codex 显式、其余落入 pi；`usage.get` 的 codex/pi/agy 与 claude 兜底；ledger `accountInfo` 按 backend 查询。 |
  | `server/src/http.ts:3520-3523,3538-3543,3598-3615,3748-3752,3980-4016` | draft-account 仅 claude 记草稿账号；会话账号切换按引擎校验；handoff-prefs 默认 claude 与 `${e}Accounts`；usage 的 engine hint；账号用量按账号族分支。 |
  | `server/src/workspaces.ts:130,554-557,1409-1412,2025-2030` | 隐藏本地账号只认 claude/codex；清洗同一映射；handoffPrefs 按 `${engine}Accounts`/`s.accounts` 查找；隐藏本地账号读写接口。 |
  | `shared/src/ledger.ts:10` | `LedgerBackend` 联合：claude + 六个委派后端，主会话新引擎必须考虑。 |
  | `server/src/ledger/windows.ts:74,226` | backend 白名单硬编码七个后端；claude+kiro 账号特殊窗口映射。 |
  | `server/src/ledger/collect/delegate.ts:30-37` | claude 特殊 pointId；允许的委派/账本 id 列表。 |
  | `server/src/ledger/collect/claudeSession.ts:279,347,425` | 会话采集 backend 固定 `'claude'`。 |
  | `server/src/ledger/collect/claudeSnapshots.ts:76,98,129,142,157` | 快照采集 backend 固定 `'claude'`。 |
  | `server/src/ledger/collect/kiro.ts:27` | Kiro 采集记为 claude backend。 |
  | `server/src/ledger/collect/agy.ts:31` | agy 采集 backend 固定 `'agy'`。 |
  | `server/src/ledger/collect/codex.ts:34-44` | codex 主组/子组和 backend 固定 `'codex'`。 |
  | `server/src/accounts/index.ts:156,438,459,481,486,596,607,685,788,884,943,957,981-984,1051,1451-1459,1491-1494` | Claude 账号族、API/Kiro 分组、默认账号、停用/最大并发、隐藏本地账号、委派默认账号清理等大量硬编码。 |
  | `server/src/accounts/agy.ts:531-534,1217,1252-1254` | agy 账号停用/配额/最大并发/清理。 |
  | `server/src/accounts/codex.ts:252,280,289,296,700-703,726,768-774,794-796` | codex backend、默认账号、隐藏账号和停用/并发/清理。 |
  | `server/src/accounts/pi.ts:375-378,397,431-436` | pi 账号停用/配额/最大并发/清理。 |
  | `server/src/accounts/reset-probe.ts:146,240,637` | 探针 backend 只允许 claude/codex/agy，标签与 codex 限额组。 |
  | `server/src/accounts/codex-status.ts:75,84` | 快照组名默认 `'codex'`。 |
  | `server/src/accounts/agy-reset-probe.ts:200` | agy 探针 backend 固定 `'agy'`。 |
  | `server/src/accountMaxRunsRoute.ts:18-23` | 最大并发账号列表按 claude/agy/codex/pi switch。 |
  | `server/src/quotaPanelRoute.ts:11-16` | 配额面板账号列表按 claude/agy/codex/pi switch。 |
  | `server/src/usage.ts:312` | 限额组 `limitId === 'codex'` 的显示特判。 |
  
  ### D 模型/推理强度
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/claude/manager.ts:2156-2158,2372-2384,3857-3870,6754-6775` | handoff 新会话 effort 白名单不含 max；`newSessionConfig` 非 claude 直接透传；`validateEngineModels` 非 claude 账号/模型列表；`clampEffort`/`alignedForSend` 仅 claude 夹取。 |
  
  > 另：`server/src/engine/validate.ts:12` 的非 claude effort 白名单也缺 `max`（与 `workspaces.ts:1427` 不一致），已归在 A 行的同一代码块。
  
  ### E 历史读取/恢复/分支/切换
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/claude/manager.ts:669-685,5690-5710,5731-5824,6828-6835,6940-6957,6996-7005` | agy 会话文件复制；fork 的 agy 限制/nativeId 绑定；planHandoff 非 claude binding；切换账号 native binding；codex/agy 会话迁移、重建和 `loadSession`；agy 回退 handoff。 |
  | `server/src/sessions.ts:665-711,745-755,800,859` | 历史查找同时查 Claude projects 与 `engine-projects`；列表目录并集；列表/详情填 `SessionSummary.engine`。 |
  | `server/src/engine/kit/transcript.ts:8-16` | 新引擎记录统一写 `~/.cosyee/engine-projects/<encoded-cwd>/<sessionId>.jsonl`。 |
  
  > 另有 `server/src/trash.ts:201` 也在校验 `engine-projects` 目录，属于同一历史路径体系，未单独计入上表。
  
  ### F 消息/事件/交接协议
  
  | 位置 | 说明 |
  |---|---|
  | `shared/src/protocol.ts:72-80,2331-2338,2629-2636,2969-2976,2984-2986` | `SessionSummary.engine`、`SessionConfig.engine` 联合；Bootstrap 的派生字段；`HandoffChoice.engine`；`handoffPrefKey` 的“无引擎/claude 不加前缀”规则。 |
  | `server/src/collab/sessionMsg.ts:150-160` | 从协作消息解析 handoff 时用 `isEngineId` 校验 engine。 |
  | `server/src/claude/manager.ts:2150-2160,2193-2202,6553-6607` | 交接新会话的 engine 缺省 claude/直接设非 claude 配置；`applyHandoffTarget` 固定按 claude 校验绑定；handoff 要求 organize engine 与原会话一致，并写交接 pref key。 |
  | `server/src/workspaces.ts:1429-1440,1443-1456` | handoff choice 引擎合法性/模型正则；handoff prefs key 只识别 agy/pi/codex 前缀。 |
  | `server/src/engine/kit/events.ts:1` | 引擎事件来源 `EngineSource = 'agy' | 'pi' | 'codex'`。 |
  
  ### G 委派后端（与主会话引擎同名，但独立）
  
  | 位置 | 说明 |
  |---|---|
  | `shared/src/protocol.ts:374-425,559-562,656,2033` | `DelegateBackendId/DELEGATE_BACKEND_IDS`、账号组/族映射、默认子代理路线、duplicateKinds、SubagentCost.source。 |
  | `shared/src/delegateTuning.ts:4` | `TUNABLE_DELEGATE_BACKENDS` 列表。 |
  | `shared/src/mail.ts:268-276` | 邮件 AI 允许的后端列表（复用 DelegateBackendId）。 |
  | `server/src/delegate/jobs.ts:744,2260,2275,2469,2582-2584,2939-2948,3333,3402,3524,3711,3993` | 委派任务 engine/backend/group 默认值、账号、fallback 与 codex/kiro 特殊分支；partial 列表含注释行，均为 G。 |
  | `server/src/delegate/quota.ts:81-82,306,319,323,340,345,359-364,395,634,643` | 委派配额按 backend claude/agy/kirocli 分支、模型池与记录。 |
  | `server/src/delegate/routes.ts:20-37,153,467,501` | 委派路由后端标签、agy 特殊路由和 claude 判断。 |
  | `server/src/delegate/record.ts:151,166,174-180` | 委派来源联合、允许集合，以及从 point id 前缀 `codex:/agy:/pi:/msg_` 推断来源。 |
  | `server/src/delegate/claudeBackend.ts:444,620-621,833-834,1098-1103,1489-1494` | Claude 委派后端 id/label、tuning、直连环境、子进程 kind。 |
  | `server/src/delegate/codex.ts:46,86,92,120,135,168` | codex 可执行/安装根目录、二进制名和查找缓存。 |
  | `server/src/delegate/codexAppServer.ts:181,343,494,804,1936-1937` | codex 委派 backend 类型/id/label、禁用特性、子进程 kind、evolve backend。 |
  | `server/src/delegate/piBackend.ts:214-215,313-314` | Pi 委派后端 id/label、spawn/环境元数据。 |
  | `server/src/delegate/agy.ts:15-19` | agy 可执行文件查找与 LOCALAPPDATA 路径。 |
  | `server/src/delegate/pi.ts:120,160` | pi 可执行文件查找与 env。 |
  | `server/src/delegate/piRpc.ts:63` | pi RPC 子进程登记 kind。 |
  | `server/src/delegate/mcpSync.ts:96-98` | 按 claude/codex 分发 MCP 同步。 |
  | `server/src/delegate/agyAcp.ts:84` | agy ACP 后端 id。 |
  | `server/src/delegate/failure.ts:180` | agy 专属失败判定。 |
  | `server/src/server.ts:337-381,778-865,1604-1605,1984-2013` | 委派账号保活；delegateAccounts 按 group/backend 枚举；Pi 图片路由；delegateModels/onDelegateDefaultChanged 的 switch。 |
  | `server/src/http.ts:2895,4086-4117,4184-4186` | prompt-preview 默认 claude backend；委派默认账号 switch；委派模型默认 backend agy。 |
  | `server/src/workspaces.ts:481-482,550-590,679-681,830-870,1086,1132-1139` | 委派路线迁移 claudeGroup、账号组/effort、imageRoute 仅 pi、旧子代理 claude/agy 迁移、claudeGroupOf。 |
  | `server/src/claude/manager.ts:6236-6271` | 委派配额 noteFailure/noteSuccess/owner 固定 claude。 |
  | `server/src/mail/ai.ts:508-509` | 邮件 AI 路由 backend claude 的 effort/timeout 特判。 |
  | `server/src/tabs/ai.ts:76-78` | 标签页 AI 路由 backend claude 特判。 |
  | `server/src/vault/ai.ts:149-150,269-271` | Vault 图片路由仅 pi；claude effort/timeout 特判。 |
  | `server/src/accounts/agy-env.ts:28` | agy 委派工具 tuning 传 `'agy'`。 |
  
  > G 类有少量纯注释命中（`delegate/backend.ts:151`、`delegate/agents.ts:577`、`delegate/acpPool.ts:119` 等）未列入表格；`delegate/record.ts:174-180` 是按来源 id 前缀推断，不涉及主会话 id。
  
  ### H 自动化/调度
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/scheduler/executors/agent.ts:34` | 定时任务 `payload.backend === 'claude'` 时走主会话 deliver 消息，其他 backend 走委派后端。 |
  | `server/src/scheduler/spec.ts:99` | claude 委派后端不允许只读运行。 |
  
  ### I 展示/文案/图标
  
  在 `server/`、`shared/` 主会话范围内没有单独条目；显示名和 UI 图标主要在前端（本次未查）。`manager.ts:3879-3901` 的引擎显示名已并入 A 的 `engineList`；委派标签归 G。
  
  ### J 引擎自身实现（只计数，不逐条列）
  
  非测试文件中按字面量命中：
  
  - `server/src/engine/agy/`：3 文件，17 处（`index.ts:52/86/106/116/151/171/215/333/470`，`bridge.ts:22/33/39/50/64/116`，`hookCli.ts:10/82`）
  - `server/src/engine/pi/`：2 文件，9 处（`index.ts:67/81/120/139/151/197/236`，`bridge.ts:59/141`）
  - `server/src/engine/codex/`：2 文件，11 处（`index.ts:122/189/214/224/244/293/575/576/578`，`bridge.ts:16/81`）
  - `server/src/claude/runner.ts` 1 处（`:518` `readonly engine='claude'`）与 `server/src/claude/bin.ts` 4 处：合计 2 文件 5 处。
  
  **J 合计：9 文件、42 处。** `runner.ts:2902`（evolve monitor 的 backend 默认 claude）不计入 J，见 K。
  
  ### K 其他/外围/非主引擎同名
  
  | 位置 | 说明 |
  |---|---|
  | `server/src/state.ts:11,209` | `BackgroundSource = 'claude' | 'delegate'` 与默认 source；表示后台来源，不是引擎 id。 |
  | `server/src/claude/manager.ts:4193,4260` | dots 后台计数写入 source `'claude'`，沿用上述 BackgroundSource 语义。 |
  | `server/src/evolve/monitor.ts:168,238` | 主会话工具调用记录缺省 backend `'claude'`，监控/演化的辅助记录。 |
  | `server/src/evolve/triggerEval.ts:134-137` | 辅助评估的文本路线组 claude/api/kiro 与 backend claude。 |
  | `server/src/claude/runner.ts:2902` | 主会话工具监控硬编码 backend `'claude'`（evolve）。 |
  | `server/src/components/agy.ts:7`、`claude.ts:105`、`codex.ts:9`、`pi.ts:9` | 组件适配器 `id` 与引擎名同名，但属于组件安装/更新 ID。 |
  | `server/src/components/updater.ts:45` | 组件自动更新配置示例键含 claude。 |
  | `shared/src/protocol.ts:882-883` | `ComponentId/COMPONENT_IDS`，组件 id 不是主引擎 id。 |
  | `server/src/speech/config.ts:10` | TTS 语音引擎显示名 `'Claude'`，与主会话引擎无关。 |
  | `server/src/pricing.ts:45` | 模型价格标签 `Claude`，不是引擎选择。 |
  | `server/src/account.ts:143,150` | OAuth 账号显示名默认 `'Claude'`。 |
  | `server/src/childRegistry.ts:6` | 子进程种类 `claude-main/claude-delegate/codex/pi` 等，进程登记语义。 |
  | `server/src/toolkit/rtk.ts:50` | 调用 rtk 时传 `hook claude`，是 Claude 工具链 hook 参数。 |
  | `server/src/translate/acpRunner.ts:20,66` | ACP 翻译后端联合只含 agy/codebuddy/dsh/kirocli。 |
  | `server/src/translate/service.ts:59` | 翻译后端 dsh/pi 的 api 类型判断。 |
  | `server/src/translate/claudeRunner.ts:202`、`codexRunner.ts:65`、`piRunner.ts:130` | 翻译消费用量时写 backend claude/codex/pi。 |
  | `server/src/server.ts:1836-1896` | 组件更新/代理直连变更时按组件 id 清理各池，属于组件与运行时管理，不是主会话引擎分发。 |
  
  ## 四、未知项 / 未查范围
  
  - **未查**：`web/`（前端类型、模型选择器、引擎图标/文案、可能的引擎联合类型与下拉显示）；根目录 `tmp/`、`.tmp*`、`node_modules`、`dist` 等。
  - **测试**：只统计未逐条读；352 个测试文件、110 个命中文件（1281 行匹配）是文本搜索口径，其中含组件/委派/账号等同名命中，不能全部视为主会话引擎测试。
  - **注释/纯展示**：大量注释、文案、组件名、账号 family、TTS 语言名、模型标签已排除或归 K；若要求连注释都逐项列出，需要另行统计。
  - **间接推导**：`server/src/engine/sessionEngines.ts` 的持久化是 JSON，无 schema 校验；`ledger/store.ts` 的 `backend TEXT` 无 CHECK，因此数据库本身没有“只允许四个引擎”的约束。`server/src/engine/kit/transcript.ts` 和历史 `sessions.ts` 使用统一 `engine-projects` 目录，没有按引擎名分支。
  - **未改动知识库**：未发现足以确认的“知识库与代码明显不符”项，也未执行 hello miss/report 写入；本次仅做只读核对。
  
  ## 五、相关文件绝对路径
  
  - `F:\Cosyee\server\src\engine\types.ts`
  - `F:\Cosyee\server\src\engine\sessionEngines.ts`
  - `F:\Cosyee\server\src\engine\validate.ts`
  - `F:\Cosyee\server\src\engine\kit\core.ts`
  - `F:\Cosyee\server\src\engine\kit\catalog.ts`
  - `F:\Cosyee\server\src\engine\kit\events.ts`
  - `F:\Cosyee\server\src\engine\kit\shaper.ts`
  - `F:\Cosyee\server\src\engine\kit\toolNames.ts`
  - `F:\Cosyee\server\src\engine\kit\mcpBridge.ts`
  - `F:\Cosyee\server\src\engine\kit\transcript.ts`
  - `F:\Cosyee\server\src\engine\agy\index.ts`
  - `F:\Cosyee\server\src\engine\pi\index.ts`
  - `F:\Cosyee\server\src\engine\codex\index.ts`
  - `F:\Cosyee\server\src\claude\manager.ts`
  - `F:\Cosyee\server\src\claude\runner.ts`
  - `F:\Cosyee\server\src\claude\bin.ts`
  - `F:\Cosyee\server\src\server.ts`
  - `F:\Cosyee\server\src\http.ts`
  - `F:\Cosyee\server\src\workspaces.ts`
  - `F:\Cosyee\server\src\sessions.ts`
  - `F:\Cosyee\server\src\context.ts`
  - `F:\Cosyee\server\src\systemPrompt\assemble.ts`
  - `F:\Cosyee\server\src\systemPrompt\runtime.ts`
  - `F:\Cosyee\server\src\collab\sessionMsg.ts`
  - `F:\Cosyee\server\src\accounts\index.ts`
  - `F:\Cosyee\server\src\accounts\agy.ts`
  - `F:\Cosyee\server\src\accounts\codex.ts`
  - `F:\Cosyee\server\src\accounts\pi.ts`
  - `F:\Cosyee\server\src\delegate\jobs.ts`
  - `F:\Cosyee\server\src\delegate\quota.ts`
  - `F:\Cosyee\server\src\delegate\routes.ts`
  - `F:\Cosyee\server\src\ledger\store.ts`
  - `F:\Cosyee\shared\src\protocol.ts`
  - `F:\Cosyee\shared\src\lockedTools.ts`
  - `F:\Cosyee\shared\src\ledger.ts`
  - `F:\Cosyee\shared\src\delegateTuning.ts`
  - `F:\Cosyee\shared\src\mail.ts`
conversation_id: dlg_d982bc825046c780e7144f2d (use delegate_send to continue this conversation)
<usage>input_tokens: 1987350
cache_read_tokens: 2187264
cache_write_tokens: 0
output_tokens: 66863
total_tokens: 4241477
tool_uses: 95
duration_ms: 442491</usage>