# 交接：把 codex 接入为主会话引擎

> 这份文档写给接手的新会话。前半是 agy/pi 的接入经验（怎么走、踩了什么坑），后半是 codex 的具体判断。
> 设计与背景读 `docs/main-agent-engine-plan.md`；代码现状读 `docs/hello/engine/`。本文只写这两处看不到的东西：**顺序、判据、坑、证据**。

## 一句话

cc、agy、pi 已经是并列的主会话引擎。codex 的接入与它们同构：写一个 `server/src/engine/codex/` 适配器，把 codex app-server 的原生事件翻译成 `engine/kit/events.ts` 的 `EngineEvent`，其余全部复用 kit；不改 cc Runner，不改前端渲染。

## 一、必须先守住的三条

这三条是整套设计的承重墙，破一条后面全要返工。

1. **接口缝只有 `MainEngine`**。`server/src/engine/types.ts:65` 定义，成员签名必须与 `claude/runner.ts` 的 Runner 公开面一致（`types.test.ts` 编译期兜底）。凡引擎做不到的能力，进 `EngineCaps`（`types.ts:28`），**不许**在 Manager 里写 `engine === 'codex'` 分支。
2. **输出必须与 cc stream-json 同构**。前端 reducer 是唯一的 schema 事实来源，没有为任何新引擎加过渲染路径。归一化事件 → `CcShaper`（`engine/kit/shaper.ts:59`）→ 写 `TranscriptStore`（`engine/kit/transcript.ts:15`，落在 `~/.cosyee/engine-projects/<encodeCwd>/<sid>.jsonl`）。**禁止**把 codex 自己的 rollout 文件当应用历史。
3. **工具走宿主桥，不走引擎原生加载**。`engine/kit/mcpBridge.ts` + `kitTools`（`engine/kit/tools.ts:35`）。关闭 codex 自己的 skill/MCP 加载，只保留 `Skill`、`AskUserQuestion`、`EnterPlanMode`、`ExitPlanMode` 四个 kit 工具名不带前缀，其余加 `mcp__cosyee__`。

## 二、接入顺序（按实际走过的六步，别跳）

agi/pi 是两个人并行做的，互相校验才把接口磨出来。单人接 codex 时按这个顺序推进，每一步都有可验证的产出。

| 步 | 做什么 | 关键文件 | 验收判据 |
|---|---|---|---|
| 1 | 补引擎标识与配置校验 | `shared/src/protocol.ts:77`（申明式联合类型）、`server/src/engine/types.ts:20`、`server/src/engine/validate.ts`、`server/src/engine/sessionEngines.ts` | 类型检查通过；旧会话无绑定仍落到 cc（`sessionEngines.ts:59` 缺省兼容） |
| 2 | 先只做「启动 + 一轮对话 + 落盘」，不做任何卡片和工具 | `engine/codex/index.ts`（新建）、`engine/codex/events.ts`（事件翻译） | 一轮问答在前端正常流式显示；`~/.cosyee/engine-projects` 下 jsonl 条目与 cc 同构；重开会话历史正常 |
| 3 | 接 Manager 与服务端（进程工厂、账号、额度、会话列表） | `server/src/claude/manager.ts:3618 engineList`、`:3669 createEngine`、`:3752 buildRunner`、`server/src/server.ts:877` 附近 | 草稿能选 codex、能发消息、重启服务后能续接 |
| 4 | 工具桥 + 系统提示 + skills + 卡片 | `engine/codex/bridge.ts`（新建）、`engine/kit/mcpBridge.ts`、`systemPrompt/assemble.ts:164` | 模型能调 `record_decision`、`delegate`、`Skill`；方案卡、意图卡、AskUserQuestion 正常 |
| 5 | 前端：账号来源、模型刷新、caps 入口 | `web/src/app/useEngineData.ts`、`MainApp.tsx`、`DraftEnginePicker.tsx` | 换号后模型表跟着变、旧响应被丢弃；`rewind` 按 caps 隐藏 |
| 6 | 逐项跑对齐清单，记录差异与未测项 | 见第四节 | 每行有「通过 / 差异 / 未测」+ 证据 |

**step 2 之所以要单独拆出来**：agy 和 pi 都是先做过硬（协议握手、事件翻译）再做软的（卡片、压缩、换号）。一次性全做，出问题时无法判断是协议层还是业务层，实测阶段会浪费大量额度和时间。

## 三、真实踩到的坑（都是实测复现过的，不是推测）

### 3.1 hook 类引擎：默认值是陷阱

agy 的 PreToolUse hook 返回 `{}` 被 CLI 当作**拒绝**，导致主会话所有工具全被拒、错误信息还是空的（`tool call denied by pre-tool hook:` 后面什么都没有）。修法：所有「不表态」的分支都显式返回 `{"decision":"allow"}`，只有真正要拒才 deny。提交 7902daed，位置 `server/src/accounts/agy-env.ts:288`。

**codex 的对应点**：app-server 的审批回调（approval）同样有「返回空 / 不处理」被当成拒绝的风险。落代码前先写一个 fake 验证「不表态时是什么语义」，别照抄 agy 的结论。

### 3.2 一个工具名违规，整组工具消失

agy 会把桥工具名拼成 `mcp_<server>_<原名>`，总长 ≤128、字符集 `[A-Za-z0-9_-]`。一个名字违规，**整个 server 的工具清单都不加载**，且报错不指向具体那一个。排查顺序：先 `tools/list` 拿全集，再逐个校验长度和字符集。

工具名显示还有第二层坑：桥（`mcpBridge.ts:60` 附近）与 shaper（`toolNames.ts:60 ccTool`）各管一段。agy 已经自带一层前缀，如果桥再列成 `mcp__cosyee__xxx`，就变成 `mcp_cosyee_mcp__cosyee__xxx` 双层前缀。修法是桥列**裸名**，由 shaper 循环剥前缀还原成 cc 名（提交 11ddcdb5）。

### 3.3 计划模式不能一刀切拒绝

agy 计划模式最初「拒绝所有 ACP 权限请求」，结果连 `ExitPlanMode` 都被拒，方案卡永远出不来。修法：抽出 `engine/kit/plan.ts`，只拒 Edit/MultiEdit/Write/PowerShell 和不安全的 Bash，其余放行（提交 a451bf63）。

**注意权限请求里的工具名与工具清单里的名字可能不同**：ACP 权限请求里是 `cosyee/ExitPlanMode`，不是 `ExitPlanMode`。`toolNames.ts` 里要做前缀兼容。

### 3.4 桥工具阻塞有上限，超时就得改成「立即返回 + 下轮注入」

agy 对桥上阻塞的 MCP 调用有 3 分钟硬上限（`context deadline exceeded`）。confirm_intent 倒计时最长 10 分钟，所以所有可能等用户超 3 分钟的卡，agy 一律走 `immediate: true`（`kitTools` 第三参数，`engine/kit/tools.ts:35`）：立刻返回「已提交，等待用户回应，结果会在下一轮送达。请结束本轮。」，用户答复后再注入。

pi 没有这个上限，就用 `immediate: false`，工具调用阻塞到答复，反馈直接作为工具结果返回，与 cc 一致。

**codex 必须先测这一项**：确认 app-server 的工具调用有没有超时。有 → `immediate: true`；没有 → `immediate: false`（更接近 cc）。

### 3.5 模型表不能硬编码

agy 不同账号可用模型不同，静态表（`validate.ts` 里原来的 `agyModels`）会把账号实际支持的模型判成非法。修法：校验时用 `engineList(account)` 拿到的动态列表；静态表只用于界面兜底展示（提交 9f97ec04，`server/src/http.ts` defaults 与交接设置两处）。

同一逻辑在两个地方翻过车：`POST /api/defaults`（`:3475` 附近）和交接设置。**新增引擎时全文搜 `validateEngineConfig` 的调用点，别只改一处。**

### 3.6 配置序列化会因为「模型名像不像 cc」而丢字段

pi 的 `provider/model` 里带斜杠，`workspaces.ts:934` 原来用 Claude 的模型正则校验，失败就整条记录丢弃，表现为「重启后 pi 配置丢了」。修法：按 engine 分支校验并保留引擎字段（提交 239c89a4）。

### 3.7 异步返回顺序不等于选择顺序

换号时并发拉模型表，快速连点会显示旧账号的模型。修法：请求序号 + 账号双重校验（`useEngineData.ts:41`、`:52`，提交 11ddcdb5）。

### 3.8 纪要注入：cc 每轮，agy/pi 只在压缩后

cc 是轮间注入纪要。agy/pi 只有压缩成功后才把 `renderDecisions` 的结果排进待注入队列、注入一次。两条路径分开测：压缩失败不能注入、续接不能重复注入、换号不能重复注入。

### 3.9 测试要按事件等，不要睡固定时长

agy/pi 的测试原本用 `setTimeout` 等，真实协议下时序不稳。统一改成按事件等到期望状态再断言（提交 32ddcd95）。fake 也要模拟**严格行为**：缺 decision 就拒绝并短路、非法工具名让整服失效、配置被拒后进程还能继续对话。宽松 fake 会掩盖真实缺陷。

### 3.10 不要杀不是自己启动的进程

agy.exe 可能是用户手动开的。探测只用账号目录的**临时副本**，清理只清自己 spawn 的 pid。

## 四、对齐清单的用法

清单在 `server/src/engineOnboarding/assets/references/alignment.md`，33 行场景，每行写清 agy、pi 各自的做法和「无法对齐的差异」，最后一列是判据。

用法：
- 每行用**相同输入**分别跑 cc 和 codex，结果标「通过 / 差异 / 失败 / 未测」，附事件与历史证据。
- 记录应用 sid、原生 id、消息 uuid、toolUseId。对照 WS 与 jsonl 的最终消息，确认流式增量没有变成重复历史。
- 不通过的行不要直接改代码：先沿「原生事件 → 桥 → WS → 历史」找第一次偏离的位置，那里才是要改的地方。

codex 对齐时需要特别确认的几行：fork / rewind / 插话 / 压缩 / 重启恢复 / 浏览器页签。

## 五、验收标准（照抄给 codex）

主会话验收的标准是**覆盖 cc 的全部场景**，每项写清 codex 的做法与无法对齐的差异。场景清单就是 alignment.md 的 33 行，不另起一套。

实测三件套：
1. 真实服务上跑三种会话（cc / 已有引擎 / codex），各跑一轮对话 + `record_decision`，确认工具名均为 cc 名、纪要文件生成。
2. 断线重连后能引用前文。
3. `POST /api/defaults` 保存账号支持的模型返回 200、不支持的返回 400。

另外必测：计划模式写被拒 + 方案能提交、意图卡确认/修正/超时、压缩后纪要注入一次、换号后原生历史仍在、重启恢复。

## 六、环境与操作约束

- **重启服务唯一方式**：`node "C:/Users/dane/.cosyee/claude-plugin/bin/cosyee-toolkit.mjs" rebuild`。不要自己杀进程，不要跑 `npm run dev`。
- **发版**：push main 后 GitHub Actions `server-dist.yml` 自动按 `server-v*` 标签出服务端包；本地预览用 `node server/scripts/release.mjs plan`。客户端 `release.yml` 需手动触发。
- **耗额度实测先征得用户同意**，用最便宜模型、短提示。agy 用 `4bd357722c` + `gemini-4-hydrogen-low/low`；pi 用 `openai-codex/gpt-5.6-luna low`；cc 用 haiku。
- **工作区有他人未提交的改动**（`server/src/android/devices.json`、`server/src/evolve/growth/skill__cosyee__toolkit/`、`skill__cosyee__ui-design/`、`web/src/dev/heads*`），不能改、还原、stash 或整体 `git add`。
- 有 `package-lock.json` 的仓库用 npm。

## 七、codex 专属：能复用什么、缺什么

> 以下结论基于 `server/src/delegate/codex*.ts` 与 `server/src/accounts/codex*.ts` 的现有实现。写主会话适配器前先读这一节，避免重复实现已经有的协议层。

### 7.1 codex 怎么被驱动

`codex app-server --listen stdio://`，按行分隔的 JSON-RPC 2.0 over stdio（`delegate/codexAppServer.ts:467`、`delegate/jsonRpc.ts:75`）。**不是** `codex exec`、不是 resume 子命令、不是 MCP 传输。

| 动作 | 方法 | 位置 |
|---|---|---|
| 握手 | `initialize` → `initialized` 通知 | `codexAppServer.ts:432`、`:441` |
| 新建 | `thread/start` | `:1190` |
| 续接 | `thread/resume { threadId }` | `:1217` |
| 提交一轮 | `turn/start` | `:1254` |
| 中断 | `turn/interrupt` | `:1411` |
| 压缩 | `thread/compact/start` | `:1453` |
| 模型列表 | `model/list`（分页） | `:972` |
| 额度 | `account/rateLimits/read` + `account/rateLimits/updated` 推送 | `:1013`、`:548` |
| 登录态 | `account/read` | `:1002` |

回包不带 `jsonrpc` 字段（`codexProtocol.ts:3`）。最低版本 `0.144.0`（`codexProtocol.ts:11`）。

### 7.2 能力矩阵与 EngineCaps 取值

| 能力 | codex | 建议 caps | 说明 |
|---|---|---|---|
| 新建 / 续接 | 有 | — | `thread/start` / `thread/resume` |
| 中断 | 有 | — | `turn/interrupt`，TurnStatus 有 `interrupted` |
| 插话 steer | **无** | `steer: false` | 全仓库无 `turn/steer`。一轮只有一个 `turn/start`，新输入只能等本轮结束 |
| fork | **无** | `fork: false` | 无 `thread/fork` |
| rewind | **无** | `rewind: false` | 无 rollback。`interrupt` 不等于回退 |
| 压缩 | 有（双通道） | `compact: 'host'` | 宿主 `thread/compact/start`；原生 `model_auto_compact_token_limit` 只作兜底（`:276`）。与 cc 的 19 万主动压缩流水线契合 |
| 计划模式 | **无原生模式位** | — | 只有 `sandboxPolicy: readOnly` + 提示词（`:212` 注释）。`turn/plan/updated` 只是计划步骤通知，不是模式 |
| 模型切换 | 有 | — | `turn/start` / `thread/*` 的 `model`，另有 `effort` |
| 思考强度 | 有 | — | `supportedReasoningEfforts`（`codexProtocol.ts:250`） |
| 图片输入 | **无** | `images: false` | `UserInput` 只有 `{type:'text'}`（`codexProtocol.ts:56`），`turn/start` 只拼文本 |
| 额度 / 用量 | 有 | — | 见上表；口径 input 已含 cached、output 含 reasoning |
| controlRequests | 无 cc 式通道 | `[]` | 与 agy、pi 一致 |

`models()` 实现真异步查询（`model/list` 分页），比 agy 的静态表更干净，不需要 `modelLists` 那套缓存兜底。

### 7.3 能直接复用（协议层几乎全在）

- **线路层**：`JsonRpcConnection`（`delegate/jsonRpc.ts:43`）——分行、id 关联、超时、服务端请求应答、stderr 脱敏。直接拿来用。
- **协议类型与解析**：`delegate/codexProtocol.ts` 全套（`MIN_CODEX_VERSION`、`parseTokenUsage`、`parseModelPage`、`parseRateLimits*`、`SR` 方法名常量）。
- **进程**：`CodexProc`（`codexAppServer.ts:353`）——spawn、握手、看门狗、崩溃重连、线程状态表。
- **事件翻译素材**：`CodexTurnTranslator`、`unwrapShellCommand`、`fileToolShape`、`mcpOutput`（`delegate/codexEvents.ts`）。
- **用量**：`CodexUsageAdapter`（`delegate/usage/codexUsage.ts`）。
- **账号**：`accounts/codex-env.ts`（`CODEX_HOME` 隔离、凭据强制落 `auth.json`）、`accounts/codex-status.ts`、`accounts/codex.ts`。
- **二进制定位**：`delegate/codex.ts:157 resolveCodexInfo`（含 npm 垫片解析）。
- **MCP 注入**：`codexMcpConfig` + `mcpConfigParam`（`codexAppServer.ts:248`）→ 线程 config 的 `mcp_servers.<名字>`。与 agy 用 HTTP 桥不同，codex 这里直接吃标准 MCP 配置，把 Cosyee 引擎桥注册成 http server 即可。

### 7.4 必须新写

- `engine/codex/index.ts`、`events.ts`、`bridge.ts`。**不要**直接复用 `CodexPool` 做会话进程。
- 引擎 id 联合类型：`shared/src/protocol.ts:77` 和 `:2249`、`engine/types.ts:20`、`sessionEngines.ts` 的 `ENGINE_IDS`。
- `createEngine` 的 codex 分支（`manager.ts:3669` 旁）、`engineList`（`:3618`）、`server.ts:877` 的 `engineAccount`。
- **交互式审批**：委派的 `onServerRequest` 无条件放行（`codexAppServer.ts:580`）。主会话必须改成走 gate 与 `openCard`，否则工具权限和提问会被静默自动批准。

### 7.5 codex 独有的四个坑（agy/pi 的经验套不上）

**坑 1：进程池不能直接复用。**
`CodexPool` 按 `account + cwd` 分桶，一个 app-server 进程上挂多个 thread（`codexAppServer.ts:656`），有 idle 回收（`processIdleMs`）、prewarm、hold。委派用它是对的，主会话不行：多个会话共一个进程时，中断、崩溃重连、idle 回收会互相影响，而主会话要求「每会话隔离进程」（这是 agy/pi 已经定下的规则）。做法：直接用 `CodexProc`，**每会话 new 一个**，不走 Pool 的分桶与保活。

**坑 2：环境变量到不了 codex 的 shell。**
codex 的 shell 命令只继承 `shell_environment_policy`，进程 env 传不进去（`codexAppServer.ts:254` 的注释）。而浏览器页签归属靠 `COSYEE_SESSION_ID` / `COSYEE_BROWSER_CALLER`。所以必须用 `-c` 或线程 config 传（`codexBrowserCallerArgs`、`identityConfigParam`，`codexAppServer.ts:254-275`）。接手后先验这件事，否则页签会串到别的会话。

**坑 3：没有 hook，gate 只能落在 approval 回调上。**
agy 靠 PreToolUse hook 做 gate、禁用原生子代理、拦截写类工具。codex 侧 `features.hooks` 是**关闭**的（`codexAppServer.ts:236`），唯一拦截点是 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval` 这三个服务端请求（`codexProtocol.ts:159-170`）。计划模式的「只拦写类」只能在 fileChange/commandExecution 的审批里判，命令级白名单比 agy 的 hook 粗。这是无法对齐的差异，写进对齐清单时如实记录。

**坑 4：工具名拼法与 agy 相反。**
codex 的 MCP 工具名是 `mcp__<server>__<tool>`（`codexEvents.ts:418`），**与 cc 同构**，所以桥可以按 cc 命名（`mcpBridge.ts` 的默认分支），不像 agy 要选 bare 再剥前缀。但 server 名会被清洗成 `[^A-Za-z0-9_-]→_`（`mcpSync.ts:27`），且**没有 128 字符上限处理**——agy 那个「一个名字违规整组消失」的坑在这里不会以同样形式出现，但工具名过长是否被 codex 拒绝，需要实测确认。工具输出按 32KB 截尾（`codexEvents.ts:9`）。

### 7.6 事件映射缺口

`codexEvents.ts` 现在把原生通知翻译成 ACP `session/update` 形状，再聚合成 `TurnResult`，**不是** `EngineEvent`。新增的 `engine/codex/events.ts` 要做这层转换：

| 原生 | EngineEvent | 缺口 |
|---|---|---|
| agentMessage delta | `textDelta` | 直接可映射 |
| reasoning delta | `thinkingDelta` | 直接可映射 |
| item/started | `toolStart` | 需拆成 `{type,name,input}` |
| 工具参数增量 | `toolInputDelta` | **无**，codex 不推参数增量，工具卡一次性出现 |
| tool update completed/failed | `toolEnd` | `rawOutput` 改名 `output`，按 `isError`/`diff` 归一 |
| tokenUsage | `usage` | 需另合成 `contextUsed` / `contextWindow` |
| contextCompaction | `compactStart` / `compactEnd` | 需在 `thread/compact/start` 两侧合成并 `markCompacted()` |
| turn 终态 | `turnEnd` | 需显式发 `stopInfo` |
| 额度耗尽 | `rateLimit` | 现在只翻成用户文案，需补事件 |
| plan/auto | `mode` | codex 无模式事件，只能靠 `permissionMode` 表达 |
| `turn/plan/updated` | —— | `EngineEvent` 没有 `plan` 变体，改走方案卡或直接忽略 |
| 子代理 | `subagent` | 不适用，委派态已关闭下级代理 |

### 7.7 实施顺序（codex 版）

1. 只做 `thread/start` + `turn/start` + 事件翻译 + TranscriptStore，跑通一轮对话。
2. 接 MCP 桥，验证 `mcp__cosyee__record_decision` 能调通、工具名与 cc 一致。
3. 把 approval 回调改成 gate + openCard，验方案卡与意图卡（注意有没有阻塞超时，见 3.4）。
4. 接账号、模型列表、额度、账本。
5. 接压缩（`thread/compact/start`，caps 记 `host`），验压缩后纪要注入一次。
6. 前端 caps 入口（steer/fork/rewind/images 全关）。
7. 按 alignment.md 逐项记录，重点补 plan 模式与页签归属的差异说明。

## 八、知识库与 skill 的同步义务

接入完成后必须在同一批改动里：
1. 新建 `docs/hello/engine/codex.md` 叶子，并在 `docs/hello/engine/index.md` 加一行（保持 ≤300 字，超了先压缩别的行）。
2. `docs/hello/accounts/engine.md` 补 codex 账号与模型说明。
3. 若代码与 `engine-onboarding` skill 的 `references/alignment.md` / `pitfalls.md` 不符，以代码为准修正。
4. 新增的一切默认配置项、内置 skill 登记、evolve 登记都要补齐（这次 engine-onboarding 需要登记 6 处：`server.ts` 渲染、`evolve/skill.ts`、`evolve/targets.ts`、`evolve/userAssets.ts`、`manager.ts BUILTIN_MANUAL_SKILLS`、`growth/<name>/spec.json`）。
