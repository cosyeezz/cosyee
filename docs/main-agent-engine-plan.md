# 方案：agy / pi 提升为主代理引擎

> 现状：历史方案记录；旧主会话引擎、旧委派后端类与旧进程池已全部删除，现行实现统一位于 `server/src/engine/**`，现状见 `docs/hello/engine/`。

> 调研依据：[main-agent-engine-handoff.md](main-agent-engine-handoff.md)（结论一至四）及本文末「附录 A 补充调研」。版本：agy 1.5.29、pi-coding-agent 1.9.1，2026-12-11。

## 一句目标

主会话在 cc 之外可选 agy 或 pi 作为引擎。新引擎走独立代码路径（`server/src/engine/`），在服务端产出 cc 同构的消息和历史，前端渲染路径不变；cc 的 `Runner` 一行不改。

## 改动清单

| # | 改什么 | 为什么 | 代价 / 对 cc 的影响 |
|---|---|---|---|
| 0 | **验证 spike**：用最便宜的模型在临时会话里跑 6 项实测（见 §0） | force_ask、elicitation、steer、子代理、hooks 位置、MCP 调用超时这几项只能靠二进制推断，它们决定计划卡、问题卡、插话的实现方式 | 消耗少量 agy 额度；不动代码 |
| 1 | `engine/types.ts`：新增 `MainEngine` 接口与 `EngineHooks` / `EngineCaps`，签名照 Runner 现有公开面抽取；Runner 只加 `implements MainEngine` | 给 Manager 一个可替换的类型缝 | 纯类型改动，Runner 行为不变；Runner 签名以后变了，接口也要跟着改 |
| 2 | Manager：`runners` 的类型改成 `MainEngine`；`createRunner` 拆成工厂，按会话绑定的引擎分发；6 处 `request()` 调用和 `initInfo` 改为先看 `caps` 再调用 | 让 Manager 能持有新引擎 | 改动集中在 `manager.ts` 约 15 处；cc 分支逻辑不变，靠类型检查和现有测试兜底 |
| 3 | `SessionEngines` 绑定表（sessionId → `{engine, nativeId}`，落盘到 `~/.cosyee/session-engines.json`），参照 `SessionAccounts` | 会话启动、续接、fork、换号时都要知道用哪个引擎、对应哪个原生会话 id | 新文件；没有绑定记录的会话一律按 cc 处理，老会话零影响 |
| 4 | `engine/kit/core.ts` `EngineCore`：队列、待回应卡（question / plan / intent，含倒计时）、纪要、排空 / held / restart、phase / status 状态机，复用现有 `QueueStore` / `PromptStore` / `DecisionStore` | Runner 里这部分逻辑与引擎无关，新引擎都需要；按决定不动 Runner，所以在 kit 里重写一份 | 重写约 800–1200 行，有与 Runner 语义漂移的风险 → 用一套共享契约测试同时跑 Runner 和 EngineCore（§2.1） |
| 5 | `engine/kit/shaper.ts` `CcShaper`：归一化事件 → cc stream-json（stream_event / assistant / user / result / system 各 subtype） | 前端、账本、自动标题、activity 都只认 cc 形状 | 新文件；从 `delegate/progress.ts` 的 AcpProgress 演化而来，但不截断、全量处理 |
| 6 | `engine/kit/transcript.ts`：写 cc 同构 jsonl 到 `~/.cosyee/engine-projects/<编码 cwd>/<sid>.jsonl`；`sessions.ts:551` 的 roots 加入这个目录 | 历史、分页、fork、activity、回收站都读 cc jsonl；agy 的 SQLite+protobuf 落盘不可用，pi 的格式也不同 | `sessions.ts` 加一个扫描根；cc 会话列表多扫一个目录，体积可忽略。不写进 `~/.claude/projects`，避免被 `claude --resume` 误用 |
| 7 | `engine/kit/mcpBridge.ts`：把 `CosyeeMcp.handle`（`delegate/mcp.ts:315`）挂到 Streamable HTTP `/mcp/engine/:token`，token 按会话签发 | agy 只能经 stdio 或 http 接 MCP；pi 扩展也走这条通道。编排工具的定义和执行仍只有一份 | 新路由；cc 继续走 sdk MCP，互不影响。要兼容 agy 先发的 `server/discover`（返回 method not found 让它回退）和 `/.well-known/oauth-protected-resource`（返回 404） |
| 8 | 桥上加几个 kit 工具：`Skill`（按名返回 skill 正文）、`ExitPlanMode` / `EnterPlanMode`（pi 用，agy 作为兜底）、`AskUserQuestion`（pi 用） | 新引擎拿不到 cc 的 `--plugin-dir` 和原生计划工具；工具名与 cc 一致，前端现有卡片直接复用 | 只在 engine token 的桥上暴露，cc 看不到 |
| 9 | `systemPrompt/assemble.ts`：`assembleMainPrompt` 加可选参数 `engine`，默认 `'claude'` 时输出与现在逐字相同；新引擎换成对应的工具名说明、MEMORY.md 索引、skills 清单 | 现有提示词写的是 cc 的工具名和机制 | 加一条快照测试：cc 输出必须与改前逐字一致 |
| 10 | `engine/agy/`：`AgyEngine`（每会话一个 `agy acp` 进程）、ACP→归一化事件、hooks 桥（`cosyee-engine-hook` 小 CLI + `hooks.json`）、权限 / elicitation 映射 | agy 主引擎本体 | 新目录；不复用 `AcpPool.run`（它在 busy 时拒绝、只发 text），可抽用其中的进程启动与 env 工具函数 |
| 11 | `engine/pi/`：`PiEngine`（每会话一个 `pi --mode rpc` + `-e cosyee-pi-ext`）、扩展本体（本地 WS 连宿主、桥工具代理、计划模式拦截、压缩钩子、隐藏注入） | pi 主引擎本体 | 新目录；扩展作为资源文件随包分发，不打进 esbuild 主 bundle |
| 12 | 账号 / 额度 / 账本：`engine/<id>/account.ts`，复用 `accounts/agy-env.ts`、`pi-env.ts`、`AgyUsageAdapter` / `PiUsageAdapter`；`ClaudeSessionCollector` 按引擎换成对应的 collector | 换号、交接、额度提示、用量账本 | `manager.ts` 的 `switchSessionAccount` 按引擎能力分流（§3.12） |
| 13 | 前端：新建会话时选引擎；模型选择器按引擎取模型列表（`GET /api/engines`）；按 `caps` 隐藏不支持的操作（rewind 等）；`foreignTool.ts` 补 agy 的工具名 | 唯一必须新增的界面；消息渲染路径不变 | 改动小；没有绑定记录的会话按 cc 处理，界面不变 |
| 14 | `http.ts` 的 `validateConfig` 按引擎校验 model（新引擎的 model 从引擎模型列表校验） | 现在的正则只认 claude 的 model id（`runner.ts:372`） | cc 分支不变 |
| 15 | **沉淀 skill**：用 `cosyee:builtin-skill-creator` 新建内置 skill「engine-onboarding」（接入主代理） | 用户要求：以后把其他后端提升为主代理时照着做 | 新增一个内置 skill，需要在仓库里逐项登记 |
| 16 | 知识库：`cosyee-hello` 新增 `engine` 主题，并更新 `sessions` / `accounts` / `delegate` 主题 | 项目约定：改功能后同步维护知识库 | 只改文档 |

## 细节

### §0 验证 spike（实现前的第一步，耗少量额度）

用 agy 最便宜的模型（如 `gemini-4-neon-low`），在临时 cwd 和临时 gemini dir 副本上跑，pi 用便宜模型。每项都给出「通过时怎么做 / 不通过时的兜底」，兜底已经写进后面各节，所以 spike 结果只决定选哪条路，不会推翻整体方案。

| # | 验证什么 | 通过时 | 不通过时 | 结果（2026-12 实测，agy 1.5.29 / gemini-4-hydrogen-low） |
|---|---|---|---|---|
| S1 | 不带 `--dangerously-skip-permissions`、在 `auto` / `default` 模式下，PreToolUse 对 `exit_plan_mode` 返回 `force_ask`：是否发出 `session/request_permission`，params 与 outcome 的精确形状 | 计划卡走原生的 `exit_plan_mode` | agy 也改用桥上的 `ExitPlanMode`：hook 对原生 `exit_plan_mode` 返回 deny，并在 reason 里引导模型改调桥工具 | **兜底**：agy 没有原生 `exit_plan_mode`，`set_mode plan` 只注入 /plan 流程。PreToolUse `force_ask` 在 default / auto 下都会发 `session/request_permission`（选项 allow/deny，kind `allow_once`/`reject_once`，auto 带 `_meta.antigravity.autoReview`）；allow 后工具完成，deny 后模型收到 "user denied permission" 空文本 end_turn。→ 计划卡走桥上 `ExitPlanMode`，force_ask 只用于普通工具审批 |
| S2 | `ask_question` → `elicitation/create` 的 params / result 精确 JSON；拒绝时回退到「在对话里问」 | 问题卡走原生 elicitation | 用 hook deny 原生 `ask_question`，改用桥上的 `AskUserQuestion` | **通过**：`initialize` 必须声明 `clientCapabilities.elicitation={form:true}` 才会发 `elicitation/create`；accept 时按 `oneOf` 回对应 `const` 值；decline 后模型不停顿、继续执行 |
| S3 | 运行中再发 `session/prompt`：前一个 prompt 的 stopReason、新 prompt 何时返回、steer 的文本落在哪一轮 | 插话直接映射到 `send(mode:'next')` | 改成排队：本轮结束后再发（`later` 语义），并在界面提示「agy 不支持插话」 | **通过**：运行中再发 `session/prompt` 即 steer，文本落在下一个回合；前一个 prompt 会在长工具结束前就 end_turn（EngineCore 不能把首个 prompt 返回当成回合结束，要等后续回合收尾） |
| S4 | 子代理的 `session/update` 用的是什么 sessionId；hook 对 `invoke_subagent` 返回 deny 是否生效 | 禁用原生子代理，统一走 delegate | 若 deny 不生效：在系统提示里禁止调用，并把子代理事件包进 `parent_tool_use_id` | **通过**：子代理的 update 全用父 sessionId，无法拆成子会话；PreToolUse matcher `invoke_subagent\|define_subagent` 返回 deny 生效 → 禁用原生子代理，统一走 delegate |
| S5 | `--gemini-dir` 多账号下用户级 hooks.json 放哪里能被加载；PreInvocation 的触发频率（每个用户轮一次还是每次模型调用一次）；`injectSteps.systemMessage` 是否写进历史 | 轮间注入走 PreInvocation | 改走 prompt 前缀（§3.6） | **通过**：hooks 只从 `<gemini-dir>/config/hooks.json` 和 `<cwd>/.agents/hooks.json` 加载；SessionStart / PreInvocation / PostInvocation / Stop 是扁平 handler 数组，PreToolUse / PostToolUse 是 `{matcher, hooks}`；SessionStart 在首个 prompt 时触发；PreInvocation 按每次模型调用触发（宿主注入必须幂等：同一条提醒只注入一次）；注入形状 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` |
| S6 | 桥上阻塞型 MCP 调用（confirm_intent 等倒计时、最长 10 分钟）的 agy 客户端超时；pi 流式中 `set_model`、steer 落盘（附录 A pi Q1/Q7） | 意图卡在桥上阻塞等待 | 改为工具先立即返回「等待用户确认」，确认结果在下一轮注入 | **兜底**：agy 对桥上阻塞 MCP 调用有 3 分钟上限（300000 ms 报 `context deadline exceeded`）→ 倒计时可能超过 3 分钟的卡（confirm_intent、方案卡、AskUserQuestion 桥工具）一律立即返回「等待用户确认」，结果在下一轮注入。pi：运行中 `set_model` 生效且 thinking level 不重置；steer 条目是普通 user 消息、无来源字段 |

另外两项不耗额度，可以在 spike 时一起做（结果：agy 复制 `.db`(+wal/shm) 到另一账号 `conversations` 目录后 `session/load` **通过**；pi 扩展顶层只执行一次、factory 每个 session 重跑、工具每次重新注册，new / switch 后仍在，**通过**；另外 pi 只自动加载 `AGENTS.md`，不加载 `CLAUDE.md`）：把一个已有的 agy `conversations/<sid>.db` 复制到另一个账号目录后能否 `session/load`（决定 §3.12 换号方式）；pi 用 `-e` 加载扩展后 `switch_session` 时计数器是否保持（附录 A pi Q2）。

### §1 引擎接口（`server/src/engine/types.ts`）

以调研给出的 `MainEngine` 草稿为准（Runner 公开面全量），分三类：

- **必须实现**：身份（sessionId / cwd / accountId）、状态（status / phase / config / alive / exited）、生命周期（start / shutdown / killSync）、回合（send(text, config, id, mode, origin, source) / inject / pushExternal / interrupt / sendNow / cancelQueued）、队列与卡片（queueItems / promptItems / reply / holdPrompt / addPendingNote）、排空（setHoldForRestart / setDraining / awaitingBackground / clearHeldForRestart / reclaimStdinQueued）、重建四元组（resetPending / canReset / compactedAt / liveChangedAt）、setConfig、snapshot、waitingDetail、liveApply / liveDisabled / runningSubagent / profileId。
- **能力可选**（由 `caps` 声明，Manager 先查再调）：`rewind`、`request(subtype)`、`initInfo`、`fork`、`compact`。
- **新增**：`readonly engine: EngineId`；`readonly caps: EngineCaps`。

```ts
interface EngineCaps {
  steer: boolean;            // 运行中插话（mode:'next'）
  rewind: 'native' | 'fork' | false;
  fork: boolean;
  compact: 'native' | 'host';  // host = 由 Cosyee 按用量触发
  controlRequests: readonly string[]; // cc 的 6 种 subtype；新引擎为空
  images: boolean;
  models: () => Promise<EngineModel[]>;
}
```

Hooks 沿用 RunnerHooks 的 17 个事件，名字不变，Manager 的监听代码（`manager.ts:3594-3752`）不用改。

**两个实现互相验证的方式**：EngineCore 和 CcShaper 先按 agy、pi 两套事件源设计，每个接口成员都要标出 agy 和 pi 各自的实现点（§3 的对照表）；只有一方能实现的成员，必须进 `caps`，不许写成引擎专属分支。另外 kit 的单元测试同时跑 agy 和 pi 的回放夹具。

### §2 共享 kit

#### §2.1 EngineCore 与契约测试

- 语义照抄 Runner：队列的 next / later、held(restart)、draining、待回应卡的倒计时与 hold、PLAN_APPROVED_NOTE、SHUTDOWN_PROMPT_DENY_MESSAGE、DRAIN_STOP_REASONS。
- **契约测试** `engine/kit/contract.test.ts`：用一组场景（排队→撤回、运行中 next、排空时新消息 held、卡片倒计时到期自动通过、shutdown 时卡片写 deny）分别驱动 Runner（用现有测试里的假 claude）和 EngineCore（用假引擎），断言 hooks 的调用序列一致。Runner 以后改了语义，契约测试会挂，提醒同步修改 EngineCore。
- 不动 Runner 的代价：两份实现长期并存。后续可选做法：等新引擎稳定后，再评估把 Runner 迁到 EngineCore 上（不在本方案范围内）。

#### §2.2 CcShaper（归一化事件 → cc 消息）

归一化事件（两个引擎各自翻译成这一组）：

`turnStart` / `textDelta` / `thinkingDelta` / `toolStart{id,name,input}` / `toolInputDelta` / `toolEnd{id,output,isError,diff?}` / `usage{input,output,cacheRead,cacheWrite,contextUsed,contextWindow}` / `compactStart` / `compactEnd{summary?}` / `turnEnd{stopReason,error?}` / `rateLimit{resetsAt?,text}` / `mode{plan|auto}` / `subagent{parentToolId,...}`

输出与前端依赖对齐（结论一）：
- **文本、思考、工具**：`stream_event`（message_start、content_block_* 带 `api_message_id`、`parent_tool_use_id`）。每个 content block 结束后补一条完整的 `assistant`。
- **工具结果**：`user(tool_result)`，带 `toolUseResult`。edit 类工具用 agy 的 `content[{type:'diff'}]` 或 pi 的入参，按 cc 的 Edit 结果形状给出 `structuredPatch`。
- **回合结束**：`result`，带 is_error / subtype / modelUsage[*]（含 costUSD，订阅制的填 0）。
- **system 事件**：`system/init`（skills / tools / model 由引擎填）、`compact_boundary`、`thinking_tokens`、`rate_limit_event`。

**工具名映射**：用一张共享表，把引擎工具名改成 cc 工具名，并把 input 键名改成 cc 的写法。
- agy：`view_file` / `read_file` → `Read`，`replace_file_content` / `edit_file` → `Edit`，`write_file` → `Write`，`run_command` → `Bash`（input 里的 `CommandLine` 改成 `command`），`list_dir` → `LS`，`search_web` → `WebSearch`，`ask_question` → `AskUserQuestion`，`exit_plan_mode` → `ExitPlanMode`。
- pi：复用 `piEvents.ts:34-77` 现有的映射。

  未知工具按原名透传，由 `foreignTool.ts` 兜底显示。cosyee 桥工具统一改名成 `mcp__cosyee__<name>`，`Skill`、`AskUserQuestion`、`ExitPlanMode` 改成 cc 的原名，这样前端的委派卡、意图卡、方案卡、Skill 卡都能直接复用。

#### §2.3 历史（TranscriptStore）

- **写入**：CcShaper 每产出一条完整消息，就按 cc jsonl 的格式追加一行，字段包括 uuid / parentUuid / sessionId / cwd / timestamp / message / toolUseResult / isMeta / isCompactSummary。
- **轮间注入的内容**：写成 `isMeta` 的 user 条目，或者 `attachment`，不显示成用户气泡。
- **压缩**：写 `compact_boundary` 系统条目和 `isCompactSummary` 条目，与 cc 的写法一致。
- **会话标题**：写 `custom-title` 条目。`autotitle` 走 `rename_session` 时，新引擎由 kit 处理，不调 control request。
- **位置**：`~/.cosyee/engine-projects/<encodeCwd>/<sid>.jsonl`。`sessions.ts:551` 的 roots 加上这个目录后，`historyVersioned`、分页、fork 复制、activity、回收站都按原逻辑工作。`HISTORY_FORMAT` 不升级。
- **导入兜底**：agy 的 `session/load` 回放（实测能完整回放多轮）可以转成 jsonl，用于修复 jsonl 损坏、或从 agy 原生会话导入。

#### §2.4 MCP 桥

- **路由**：`POST /mcp/engine/:token`（Streamable HTTP，返回 JSON 响应，不用 SSE）。
- **token**：每个会话签一个，和现有 `COSYEE_AGENT_TOKEN` 同源，服务重启后作废并重新签发。
- **能力范围**：只代理 `tools/list` 和 `tools/call`，对 `server/discover` 返回 -32601；工具集合按会话的 profile 过滤（`liveApply`、`disabledAgents` 同样生效）。
- **对 `CosyeeMcp` 的改动**：需要一个按 sessionId 找到 handler 上下文的入口。现有 handler 由 Runner 构造，新引擎由 EngineCore 构造同一个类。
- **pi 的接法**：pi 扩展不走 MCP 协议，改走本地 WS（§3 pi 列）。工具清单在 `session_start` 时通过 WS 拉取，再逐个 `registerTool` 代理执行；`onUpdate` 用来流式回传委派进度，`signal` 用来取消调用。

#### §2.5 系统提示、skills、memory

- **系统提示**：`assembleMainPrompt(…, { engine })`。
  - agy：通过 `_meta.antigravity.systemPrompt.append` 下发，每次 `session/new` 和 `session/load` 都要带上。
  - pi：通过 `--append-system-prompt` 下发；也可以在扩展的 `before_agent_start` 里改写。
- **skills**：不依赖引擎原生加载 skill。系统提示里列出 skill 名和描述（与 cc 看到的列表一致，按 skillOverrides 过滤），模型调用桥上的 `Skill` 工具拿到正文。`skillMention.ts:39` 的提及展开照旧在 `expandText` 里生效。
  - agy 原生会扫描 `.agents/skills`、`.claude/skills`：保留不动，属于用户自己的项目 skill。
  - pi 主进程：加 `--no-skills`，避免两套 skill 重复。
- **memory**：
  - CLAUDE.md / AGENTS.md：agy 原生加载；pi 是否加载 CLAUDE.md，在 spike 时确认，不加载就由宿主注入。
  - auto-memory（MEMORY.md 索引）：是 cc harness 的功能，新引擎由宿主把索引追加到系统提示末尾。

### §3 场景兼容对照

每行列出 agy 和 pi 各自的做法、无法对齐的差异，以及对 cc 的影响。「cc 影响：无」表示只走新代码路径。

| 场景 | agy | pi | 无法对齐的差异 | 对 cc 的影响 |
|---|---|---|---|---|
| 3.1 启动 / 新建 | 每个会话 spawn 一个 `agy acp --gemini-dir <accRoot> --app-data-dir <acc>`（不带 skip-permissions，见 S1）；`initialize` → `session/new{cwd, mcpServers:[{type:'http',url:桥}], _meta:{antigravity:{systemPrompt:{append}, eagerMcpServers:['cosyee']}}}`，随后 `set_mode auto`、`set_model`。原生 sessionId 记进 `SessionEngines` | spawn `pi --mode rpc --session-dir ~/.cosyee/pi-sessions --session <file> -e <扩展> --no-skills --append-system-prompt …`，env `PI_CODING_AGENT_DIR=<账号>`；扩展在 `session_start` 时用 token 连宿主 WS | 无 | 无 |
| 3.2 续接 / 重启恢复 | `session/load`：回放的 update 全部丢弃，以 jsonl 为准。崩溃后用 load 重试，逻辑参照 `acpPool.ts:1335-1410`。`recoverInterrupted` 照旧发 `origin:'continue'` | 重启进程，用同一个 `--session` 文件 | agy 续接要多花回放时间（实测 133 条 update 用时不到 1 秒） | `recoverInterrupted` 按引擎调工厂，cc 路径不变 |
| 3.3 历史 | §2.3 | §2.3 | 无 | `sessions.ts` 多扫一个根目录 |
| 3.4 fork | `session/fork` 得到新的原生 id；jsonl 用 `sessions.ts:1450` 现有逻辑复制 | RPC `fork`（从某条 user entry 分叉）或 `clone` | agy 只能整会话 fork，不能从中间某条消息分叉 → 中间 fork 在 `caps.fork` 里标成整会话 fork；前端「从此处分叉」对 agy 隐藏 | 无 |
| 3.5 rewind | **不支持**：`caps.rewind=false`，前端隐藏按钮 | 用 `fork` 生成新文件，替换掉当前会话的原生文件，jsonl 截到回退点；`caps.rewind='fork'` | agy 没有 rewind | 前端按 caps 显示按钮，cc 的 caps 是 native，行为不变 |
| 3.6 流式输出 | ACP update 全量翻译（不截断）→ CcShaper | `message_update` / `tool_execution_*`（含被现有代码丢掉的 update / toolcall_delta）→ CcShaper | agy 没有 tool_call 的输入增量，工具卡一次性出现 | 无 |
| 3.7 插话 / 打断 / 排队 | next：运行中再发 `session/prompt`（S3）；later：EngineCore 排队，本轮结束后再发；打断：`session/cancel`；sendNow：cancel 之后立即发 | next → `steer`，later → `follow_up` 或 EngineCore 排队（统一用 EngineCore 排队，这样撤回语义一致），打断 → `abort`，cancelQueued → EngineCore 撤回（还没送达引擎的才能撤回） | pi 的 steer 在当前工具批结束后才送达；已经交给引擎的 steer 无法撤回（cc 能用 cancel_async_message 撤回）→ next 消息先留在 EngineCore，等引擎可接收时再交出去，缩短不可撤回的窗口 | 无 |
| 3.8 计划模式 / 方案卡 | 进入：`set_mode plan`（实测可用）。退出审批：走桥上的 `ExitPlanMode`（S1 兜底：agy 无原生 exit_plan_mode）——桥工具立即返回「等待审批」，方案卡批准后宿主 `set_mode auto` 并在下一轮注入批准结果（S6：阻塞上限 3 分钟）；hook 对 agy 原生的计划类工具名返回 deny 并引导改调桥工具。「交给新会话执行」（`manager.ts:4962`）只需要「新建同引擎会话并发首条消息」 | 扩展实现：`EnterPlanMode` / `ExitPlanMode` 桥工具，加 `tool_call` 拦截写类工具（edit / write / bash 白名单外的都拦），参考 pi 官方的 `plan-mode` 示例；审批走桥上阻塞调用 | pi 计划模式的拦截面要自己保证（bash 写操作只能靠白名单） | 无 |
| 3.9 意图确认卡 | 桥上的 `confirm_intent`：倒计时不超过 3 分钟时阻塞等待；超过则立即返回「等待用户确认」，结果下一轮注入（S6 兜底） | 走 WS 代理，可阻塞到倒计时结束（pi 无 3 分钟上限） | 无 | 无 |
| 3.10 AskUserQuestion | 原生 `ask_question` → `elicitation/create` → question 卡（S2 通过；`initialize` 声明 `clientCapabilities.elicitation={form:true}`，accept 回 `const` 值） | 桥上的 `AskUserQuestion` 工具（不用 `ctx.ui.select`，因为它一次只能问一个问题） | 无 | 无 |
| 3.11 编排 MCP | 桥（http） | 扩展经 WS 代理同一个 handler | 无 | `CosyeeMcp` 增加按会话取 handler 的入口 |
| 3.12 账号 / 换号 / 交接 | 换号：先排空 → 停进程 → 把 `conversations/<sid>.db`（含 wal）复制到新账号目录 （含 wal / shm）→ 用新账号 `session/load`（spike 已实测通过）；交接（新建同引擎会话 + 交接摘要，`handoff.ts`）只作失败兜底 | 换号：停进程 → 换 `PI_CODING_AGENT_DIR` → 用同一个 `--session` 文件（调研已确认可行） | 无 | `switchSessionAccount` 按引擎分流，cc 分支保持原样 |
| 3.13 额度 / 限流 | 识别文本 `⚠ Individual quota reached…`（已有正则，`agyAcp.ts:26-62`）→ `rateLimit` 事件 → `onStopped`；`agy usage --json` 接 `UsageProvider` | 从文本识别（`pi-status.ts:248-254`）；没有额度查询接口 | pi 不显示剩余额度 | 无 |
| 3.14 用量账本 | 用 `AgyUsageAdapter` 写账本 | 用 `PiUsageAdapter` 写账本 | 订阅制的 cost 记 0 | createRunner 的 collector 改由工厂注入 |
| 3.15 模型切换 | `set_model`（实测返回 `{}`）；effort 映射到 `thought_level`（low / medium / high / xhigh）；也可以直接选带档位的 model id | `set_model`（spike 实测运行中调用生效且不重置思考等级）；effort 变化时再发 `set_thinking_level`；可在流式中调用 | 新引擎没有 cc 的 `max` effort 和 ultracode，前端按引擎隐藏 | `validateConfig` 按引擎分流 |
| 3.16 轮间提醒注入（collectPendingContext / 委派完成 / init notes） | 默认用 prompt 前缀：在 ContentBlock 数组里加一个 `<system-reminder>` 文本块，jsonl 里记成 isMeta；S5 已通过，可改走 PreInvocation（按每次模型调用触发，宿主按提醒 id 幂等去重） | 用扩展 `sendMessage({display:false, deliverAs:'nextTurn'})`，运行中用 `'steer'` | agy 的前缀会进 agy 自己的历史，不影响 Cosyee 显示 | 无 |
| 3.17 连续查找提醒（PostToolBatch） | PostToolUse hook 的 `overwriteResult`：在工具结果后追加提醒 | 扩展的 `tool_result` 钩子：追加到结果末尾 | 提醒的粒度是单个工具，不是一批工具 | 无 |
| 3.18 gate / 禁用原生子代理 | PreToolUse：`invoke_subagent` / `define_subagent` 返回 deny（S4）；gate 规则通过 hook CLI 问宿主 | 扩展 `tool_call` 拦截 | 无 | 无 |
| 3.19 压缩（手动 / 自动 / 闲置 / 压缩后回注） | 手动：发 prompt `/compact`，prompt 返回后产出合成的 `compact_boundary`；自动：env `AGY_CLI_AUTO_COMPACT_OVERRIDE=95%` 压住原生阈值，由宿主根据 `usage_update` 的已用量 / 窗口大小（`caps.compact='host'`）调用现有的「清单轮 → 压缩轮」流水线；闲置预压缩照旧；回注走下一轮前缀 | RPC `compact(customInstructions)`；自动压缩用扩展的 `session_before_compact` 替换为宿主生成的摘要指令；`compaction_end` → `compact_boundary`；回注用 `sendMessage nextTurn` | agy 没有 PreCompact 和压缩完成事件，压缩成本卡（`compactCost.ts`）用压缩前后的用量差估算 | Manager 的流水线只读 `TurnEndInfo.compactedInTurn`，接口不变 |
| 3.20 后台任务 / limbo | agy 原生的后台命令（run_command async）不计入 background；delegate 后台任务由 `DelegateJobs` 计数，与 cc 一致 | 同左 | agy 原生后台命令结束后不会自动续轮 | 无 |
| 3.21 状态点 / activity / waiting | EngineCore 发 onStatus / onPhase / onWaiting；activity 读 jsonl | 同左 | 无 | 无 |
| 3.22 浏览器页签归属 | 每个会话独占一个进程，env 注入 `COSYEE_SESSION_ID` / `COSYEE_BROWSER_CALLER`（与 `manager.ts:3578` 相同） | 同左 | 无 | 无 |
| 3.23 图片输入 | 把 `@"路径"` 解析成 ACP 的 image ContentBlock（base64） | 解析成 `prompt.images` | 无 | 无 |
| 3.24 session_send / 跨机 | 桥工具；跨机执行器只依赖 `TurnEndInfo`，不受影响 | 同左 | 无 | 无 |
| 3.25 control request 类面板（上下文用量 / MCP 状态 / settings） | 上下文用量从 `usage_update` 合成；MCP 状态面板对新引擎只显示桥 | 从 `get_session_stats` 合成 | 新引擎没有 mcp_toggle | Manager 的这 6 处先查 caps |

### §4 风险

1. **EngineCore 与 Runner 语义漂移**：用契约测试兜底；新增场景时两边都要补。
2. **agy 二进制行为随版本变化**：hook 字段、elicitation 形状都是内部实现。缓解办法：在 `engine/agy/version.ts` 里锁定验证过的版本区间，超出区间就在界面上提示；spike 脚本保留成 `engine/agy/probe.test.ts`（手动运行）。
3. **hook 延迟**：每次工具调用都要 spawn 一次 node（约 50–100 ms）。matcher 只匹配需要的工具（exit_plan_mode、ask_question、invoke_subagent、define_subagent、查找类工具），不用 `*`。
4. **Manager 类型替换的波及面**：`runners` 的类型改成接口后，所有调用 claude 专属成员的地方编译期会报错，逐个按 caps 处理；cc 行为由现有 `manager*.test.ts` 全量回归。
5. **历史双写**：agy 和 pi 自己的落盘与 Cosyee 的 jsonl 可能不一致（例如 agy 内部压缩后的上下文与显示不同）。原则是显示以 jsonl 为准、上下文以引擎为准；rewind / fork 只在能保持两者一致的引擎上开放。
6. **pi 扩展的生命周期**：会话级资源（WS 连接、定时器）都在 `session_start` 建、`session_shutdown` 关，模块顶层不持有会话状态。
7. **agy 桥上阻塞 3 分钟上限**（S6）：所有可能等用户超过 3 分钟的桥工具都改成「立即返回 + 下一轮注入」，意味着 agy 会话在等卡期间已经 end_turn，EngineCore 要把「卡片待回应」与「回合进行中」解耦。
8. **agy steer 落下一回合**（S3）：首个 prompt 可能在长工具结束前就返回 end_turn，EngineCore 的回合结束判定不能只看 `session/prompt` 返回。

### §5 不做 / 推迟

- 不迁移 cc 的 Runner 到 EngineCore。
- 不支持同一会话中途换引擎（跨引擎交接用现有的「交接到新会话」）。
- 不做 pi 的 SDK 内嵌。
- 委派后端（`delegate/`）不改；主引擎复用其中的工具函数时只抽纯函数。

## 执行交接

按阶段分派，每阶段验收后再开下一阶段。阶段 3a / 3b 互相独立，可并行（目录互不重叠）。

| 阶段 | 内容 | 派给 | 验收标准 |
|---|---|---|---|
| P0 | §0 spike S1–S6，外加 .db 复制和 pi 扩展计数器两项 | verify（耗额度，用最便宜的模型） | 每项给出 JSON 原文和结论；按结果在本文件里勾选「通过 / 兜底」；临时目录删除 |
| P1 | 改动 1–3、14：接口、工厂、SessionEngines、validateConfig 分流 | implement | `npm run typecheck` 和全量测试通过；cc 会话手测（新建、续接、插话、计划卡、压缩、换号）行为不变；diff 中 runner.ts 只多一行 `implements` |
| P2 | 改动 4–9：EngineCore + 契约测试、CcShaper、TranscriptStore、MCP 桥、kit 工具、系统提示分流 | implement | 契约测试对 Runner 和 EngineCore 都通过；用 agy / pi 回放夹具驱动 CcShaper 生成的 jsonl，能被 `historyVersioned` 读出，并在前端正确渲染（截图）；cc 的系统提示快照与改前逐字一致 |
| P3a | 改动 10：AgyEngine | implement | 在 agy 会话里依次跑通 §3 各场景的手测清单（新建、续接、重启恢复、插话、打断、排队、计划卡、意图卡、问题卡、delegate、压缩、换模型、换号、浏览器页签），每项有截图或日志 |
| P3b | 改动 11：PiEngine + 扩展 | implement | 同上，跑 pi 的清单 |
| P4 | 改动 12–13：账号、额度、账本、前端引擎选择、caps 显隐 | implement（界面部分由主会话按 ui-design 做） | 新建会话可选引擎；不支持的操作隐藏；账本里能看到 agy 和 pi 的用量 |
| P5 | 改动 15：用 `cosyee:builtin-skill-creator` 写「engine-onboarding」skill，内容为本方案提炼出的接入清单（接口成员、kit 用法、caps 填写、工具名映射、spike 模板、契约测试、手测清单） | implement | skill 渲染实测通过；按 skill 走读一遍 pi 的接入，没有遗漏的步骤 |
| P6 | 改动 16：知识库更新；整体回归；提交、推送、发版 | verify + 主会话 | 全量测试通过；版本发布后验证 cc、agy、pi 三种会话 |

**交给实现者的关键位置**：`manager.ts:3519/3549/3594-3752/2914/3789/3960-3962/4761/4799/4887/4909/4962/5324/5997`、`runner.ts:101-225/372/743-1911/2488-2666`、`sessions.ts:551/1084/1450`、`delegate/mcp.ts:315`、`delegate/progress.ts:59-238`、`delegate/piEvents.ts:34-253`、`delegate/acpPool.ts:1335-1489`、`accounts/agy-env.ts:194-212`、`accounts/pi-env.ts:57-94`、`systemPrompt/assemble.ts:59`、`web/src/.../foreignTool.ts:55-76`。

---

## 附录 A 补充调研（2026-12-11）

### agy 协议实测（不发 prompt）

- **initialize**：`agentCapabilities._meta.antigravity` = `{tier:true, systemPrompt:{append:true}, autoReview:true}`；`mcpCapabilities.http:true`；`promptCapabilities` 支持 image / audio / embeddedContext；sessionCapabilities 有 resume / close / load / list / additionalDirectories / fork。
- **带 mcpServers 的 session/new**：stdio 和 http 两种都在 session/new 响应之前拉起，并完成 `tools/list`，eager 与否没有差别。顺序是先发 `server/discover`（MCP 2026-07-28 草案），再回退到 `initialize`（2025-11-25）。http 方式还会 GET `/.well-known/oauth-protected-resource`。stdio 子进程继承 agy 进程的 env，cwd 是会话 cwd。
- **systemPrompt.append**：被接受。
- **会话控制**：
  - `set_mode plan` / `set_mode default` 返回 `{}`，并推送 `current_mode_update` + `config_option_update`。
  - `set_model` 返回 `{}`。
  - `set_config_option thought_level` 返回全量 configOptions。
  - 模型列表包含 gemini-4-neon / carbon / hydrogen 各档位、orchestrator，以及 claude opus / sonnet。
- **fork / close / resume**：都能用，resume 不回放历史。session/list 的 cwd 参数不起过滤作用。
- **多轮 session/load**：完整回放（4 轮：user_message_chunk ×4、thought ×16、tool_call ×107、agent_message ×4），没有 tool_call_update 和 plan。回放在 load 响应之前送达。tool_call 带 name / args / rawInput / rawOutput / content，edit 带 diff 的 oldText / newText，run_command 的 rawOutput 是 `{output, exit_code}`。load 时的 cwd 可以和原来的不同。

### agy 二进制推断（需 spike 确认）

- **force_ask**：交互模式下会发 `session/request_permission`，选项是 allow_once / allow_always / reject_once；headless 和 autonomous 运行时会直接 deny。
- **问题卡**：wire 方法是 ACP `elicitation/create`，并不存在 `session/questions`。被拒绝时，agy 会回退到在对话里提问。
- **运行中再发 prompt**：按 steer 处理（`Lease.Steer` / `Superseded`），不会拒绝。
- **子代理**：子代理的审批、表单和问题都会转发到父会话。
- **hooks**：
  - 配置文件是 customization root 下的 `hooks.json`，格式为 `{name:{enabled, Event:[...]}}`。
  - `PreToolUse` / `PostToolUse` 写成 `{matcher(正则), hooks:[{type:'command', command, timeout}]}`。
  - stdin 带 conversationId / transcriptPath / hookEventName / cwd 等字段。
  - `PreToolUse` 的输出字段：decision / reason / permissionOverrides / overwrite。
  - `PostToolUse` 的输出字段：overwriteResult。
  - `PreInvocation` 的输出字段：injectSteps{systemMessage, userMessage} + terminationBehavior。
  - `Stop` 的输出字段：decision:continue。
  - 用户和工作区的 hook 失败时放行（fail open）。
- **自动压缩阈值**：`AGY_CLI_AUTO_COMPACT_OVERRIDE` 支持 `80%`、`800K` 这类写法。

### pi 1.9.1（源码确认）

1. **流式中 set_model**：立即生效于下一次 LLM 请求，不打断当前流式；但会重置 thinking level。
2. **switch / new / fork**：都会 abort 当前 run，再依次触发 `session_shutdown` → `session_start`。扩展工厂会重跑，registerTool 注册的工具仍在；setActiveTools 会重置；没有 session_switch 事件。
3. **ctx.compact 与自动压缩**：`ctx.compact` 发出后不等结果，并且会先 abort 当前 run；RPC 的 `compact` 走同一条路径，但会等结果返回。自动压缩在请求前判断 `contextTokens > window - reserveTokens`。`session_before_compact` 可以取消压缩，也可以整份替换摘要。
4. **宿主→扩展通道**：没有通用通道，只有 `/cmd` 和 `extension_ui_response`。扩展在同一个进程里运行、没有沙箱，可以自己连宿主的本地 WS（推荐）。
5. **extension_ui_request**：方法有 select / confirm / input / editor / notify / setStatus / setWidget / setTitle / set_editor_text。不传 timeout 就永久阻塞，期间可以用 abort 解除。
6. **换账号**：换 `PI_CODING_AGENT_DIR` 后，`--session` 原文件可以续接。会话文件不绑账号；模型在新账号下不可用时，会回退到默认模型。
7. **插话 / 注入的落盘**：steer / follow_up 落盘后是普通 user 消息，和用户输入区分不出来。隐藏注入要用 `sendMessage(display:false)`，它记为 `custom_message`，仍会进上下文；`appendEntry` 记为 `custom`，不进上下文。
