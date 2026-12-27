# 交接：agy / pi 提升为主代理（调研阶段）

> 现状：历史调研交接记录；旧主会话引擎、旧委派后端类与旧进程池已全部删除，现状见 `docs/hello/engine/`。

## 任务与用户要求

- 目标：目前只有 cc（Claude Code CLI）能当主代理。调研把 agy（Antigravity CLI）提升为主代理需要兼容的全部场景，出完整、详细、可执行的方案。本阶段只调研 + 出方案，不改代码。
- 用户要求：
  - 为新引擎写**专门定制的代码路径**，不在现有 cc 流程里加大量 if 判断，避免隐藏问题；每个改动都要评估对现有功能的影响。
  - **不参考 CodeBuddy 网关模式**（claude CLI 外壳 + 换底层模型）；要完全用 agy 自身作为主代理引擎。
  - **pi 与 agy 一起调研、相互验证**接口设计（pi SDK 功能齐全，含工具注册，用户以前做过）。
  - 后续实现时要把「接入主代理」的流程写成一个 skill，方便以后把其他后端提升为主代理。
- 方案格式（用户全局偏好）：一句目标 → 改动清单表（改什么 / 为什么 / 代价）→ 细节 → 执行交接。

## 进度

| 调研项 | 状态 |
|---|---|
| 前端 / shared 协议对 cc 消息格式的耦合 | 已完成（摘要见下） |
| 服务端主会话对 cc 的全部依赖 | 已完成（摘要见下） |
| agy 作为主会话引擎的能力矩阵 | 已完成（摘要见「结论三」） |
| pi 作为主会话引擎的能力矩阵（RPC 还是内嵌 SDK） | 已完成（被要求提前收尾，摘要见「结论四」，未确认项待新会话补调研） |
| 汇总成完整可执行方案 | 未开始 |

## 结论一：前端 / 协议层

- shared 协议不定义消息 schema：`{t:'event', e: unknown}`（`shared/src/protocol.ts:3315`）、replay（`:3320`）、历史 `entries?: unknown[]`（`:2411`）。**schema 事实上由前端 reducer 定义**：`web/src/core/reducer/live.ts:449 applyLive`、`core.ts:717-761`、`history.ts`。
- 前端依赖的 cc 形状：
  - `stream_event`：message_start / content_block_start / content_block_delta（text_delta / input_json_delta / thinking_delta）/ content_block_stop，带 `api_message_id`、`parent_tool_use_id`（`live.ts:315-398`）
  - 完整 `assistant`（text / thinking / tool_use）、`user`（tool_result）
  - `result`（is_error / subtype / modelUsage[*].costUSD 等，`live.ts:402-448`）
  - `system` 的各 subtype：init（`live.ts:91-107`）、thinking_tokens、cosyee_agent_params、cosyee_delegate_route、compact_boundary、background_tasks_changed、task_*
- 历史条目字段：uuid / parentUuid / logicalParentUuid / isSidechain / isMeta / isCompactSummary / sourceToolUseID / toolUseResult / attachment.queued_command（`history.ts`）。
- 前端按工具名特判的地方：Agent/Task 与 `mcp__cosyee__delegate` → 委派卡（`util.ts:145-151`、`core.ts:451-478`）；Skill（`core.ts:634-711`）；AskUserQuestion（`Steps.tsx:126-208`、`format.ts:477-537`）；ExitPlanMode 与 `mcp__cosyee__confirm_intent` → 方案卡 / 意图卡（`PromptBlock.tsx:123-219`、`TurnView.tsx:138-225`）；EnterPlanMode → 模式同步（`runner.ts:2456`、WS `{t:'mode'}`）；Bash / 文件工具的格式化（`format.ts:373-391`）；MCP 分组（`mcp.ts:14-75`）；图标（`toolIcon.ts`）。仓库里没有 diff 渲染器，TodoWrite 也没有专门的清单面板。
- **委派子代理的过程记录已经在服务端转成 cc 同构消息**：`server/src/delegate/progress.ts:59-238 AcpProgress`（ACP session/update → stream_event / assistant(tool_use) / user(tool_result)）；pi 走 `piEvents.ts:34-77 piToolShape` + `PiEventTranslator`（92-253）→ ACP 形状 → AcpProgress；落盘用 `record.ts DelegateRecorder`。
- 工具名映射：前端 `web/src/.../foreignTool.ts:55-76`（read_file / edit_file / write_file / run_command / update_steps 等）；agy 的 `search_web`、`view_file`、`replace_file_content`、`list_dir` 还没映射。
- 图片在输入里是 `@"<绝对路径>"` 文本（`web/src/core/composer.ts:139-170`），粘贴的图片落盘走 `/api/pastes`。**新引擎要能把 @路径 的图片当图片输入**（cc 是自己解析 @ 引用的）。
- 历史接口：`GET /api/sessions/:id/history`（`server/src/http.ts:3125`）→ `sessions.ts:1084 historyVersioned`，读的是 cc jsonl（`~/.claude/projects`），`HISTORY_FORMAT = 6`。子代理记录接口：`http.ts:3161` → `sessions.ts:1142`。
- 输入侧的 cc 专属实现都在 `server/src/claude/runner.ts`：send 参数（480-506）、interrupt（2549）、queue.cancel（2584 cancel_async_message）、queue.sendNow（2607）、rewind（2621 rewind_conversation）、config（1762 set_model / set_permission_mode / apply_flag_settings）、prompt.reply（2486，来源 can_use_tool 2432）。
- **结论：新引擎在服务端输出 cc 同构消息与 cc 同构的历史条目，不新增前端渲染路径。**

## 结论二：服务端主会话

- 主会话**没有后端抽象**：`server/src/claude/manager.ts`（约 6400 行）在 `:3519 createRunner` → `:3549 new Runner`；`runner.ts`（约 3300 行）写死了 claude 的 argv（`:428-506`，包括 `--permission-prompt-tool stdio`、`--plugin-dir`、`--mcp-config` sdk 型、`--settings`、`--append-system-prompt`、`--resume`）、spawn（`:1149-1353`）、initialize 握手（`:1379-1419`，含 sdkMcpServers 和 hooks 注册）、stream-json 解析（`:2699 onLine` / `:2706 handleMessage`）、控制请求（`:2715-2738`）、result 与 limbo（`:3022-3118`）、后台任务（`:2950-2991`）。
- 账号：`CLAUDE_CONFIG_DIR = ~/.claude-accounts/<id>`（`paths.ts:49`、`claude/bin.ts:70 claudeEnv`）；会话绑定 `manager.ts:365-380 SessionAccounts`；换号 `:5997 switchSessionAccount`（drain → 等进程退出 → bind → `--resume`）；交接 `:5747`、`handoff.ts:23`；到点交接 `:5814-5892`；额度 `usage.ts:115 UsageProvider`（get_usage 控制请求、rate_limit_event）；账本 `ledger/collect/claudeSession.ts:108`。
- 编排：cosyee MCP 的工具定义和执行逻辑与后端无关（`server/src/delegate/mcp.ts:12-377`：request_compaction / confirm_intent / record_decision / delegate* / session_send），只有传输层绑在 cc（sdk MCP 走 mcp_message）。
- hook 逻辑本身是通用的，但触发点依赖 cc hooks：gate（`runner.ts:2199`）、UserPromptSubmit 注入待送达上下文（`:2163 collectPendingContext`）、PostToolBatch 连续查找提醒（`:2311`，`searchStreak.ts`）、压缩后回注留档（`:2332-2354`）、PreCompact 拦截（`:2390`）。
- 系统提示：`systemPrompt/assemble.ts:59 assembleMainPrompt` 与后端无关，下发方式是 `--append-system-prompt`（`runner.ts:468-479`）。
- 计划模式 / AskUserQuestion：依赖 cc 的 can_use_tool（`runner.ts:2432-2469`），方案卡倒计时 `:1877`；confirm_intent 卡 `:1997-2048`；权限只有 auto（bypass）和 plan 两档（`:378-380`）。计划交给新会话执行：`manager.ts:4962`。
- 压缩：手动 /compact 被拦截（`manager.ts:2209`、`:2655`、`:2944-3054`）；自动压缩看 compact_boundary（`runner.ts:2803`）；闲置预压缩 `claude/idleCompact.ts`；压缩卡与成本 `manager.ts:2718`、`compactCost.ts`。
- 持久化：jsonl（`sessions.ts:515-580`、`transcript.ts`）；fork（`sessions.ts:1450`）；rewind 走 cc 控制请求；重启恢复 `manager.ts:5324 recoverInterrupted`；回收站 `trash.ts`。
- 其他：浏览器页签归属靠启动时注入的环境变量 `COSYEE_SESSION_ID` / `COSYEE_BROWSER_CALLER`（`manager.ts:3578-3581`）；memory（CLAUDE.md / MEMORY.md）靠 cc 原生加载；skill 可见性靠 `--plugin-dir`（`server.ts:628-663`）；skill 提及展开在 `skillMention.ts:39`。
- 可参考的范式：`translate/engine.ts:29 TranslateRunner`（已经有 claude / pi / acp / codex 多实现）、`delegate/backend.ts:145 DelegateBackend`。
- 子代理给出的最小引擎接口建议：
  - 方法：start / send(priority) / interrupt / cancelQueued / sendNow / rewind / setConfig / compact / shutdown
  - 事件：status / phase / queue / prompts / tool-use / tool-result / partial / subagent / result / rate-limit / background-tasks / exit
  - 能力面：会话存储（历史、分页、fork、resume、rewind）、工具注入、上下文注入点、系统提示、审批通道、账号与用量、模型枚举

## 结论三：agy 能力矩阵（agy 1.5.29，ACP v1 stdio，2026-12-11，只读探测，没发过 session/prompt）

只有一种接入方式：`agy acp` 作为 ACP stdio server，Cosyee 当 ACP client；没有官方 SDK，也没有进程内嵌入模式。

| 类别 | 支持度 | 要点 / 补齐办法 |
|---|---|---|
| 会话 | 支持 | initialize 实测给出 `loadSession:true` 和 `sessionCapabilities {resume, close, load, list, additionalDirectories, fork}`；现有代码只用了 new / load（`acpPool.ts:1449-1489`）。`session/load` 会回放 update（实测 tool_call 带 args / rawInput / rawOutput），没有 tool_call_update / plan / usage。落盘：`agy-accounts/<id>/conversations/<sid>.db` 是 SQLite + protobuf，不能用；`brain/<sid>/.system_generated/logs/transcript_full.jsonl` 是内部格式，只能兜底。**历史建议由 Cosyee 自己落 cc 同构 jsonl**（委派记录已有先例）。Windows 下 session/list 的 cwd 带前导 `/`；没有 delete 方法。 |
| 流式 | 部分 | 有 agent_message / thought / tool_call / tool_call_update / available_commands / config_option / current_mode / session_info / usage_update；**没有 plan / todo 事件**。edit 的输出不含 diff，要用 `content[{type:'diff'}]`，拿不到就用 rawInput 自己算。`AcpProgress` 截断 16KB、丢掉其他 update（`progress.ts:7-9, 87-96`），主会话要全量处理。 |
| 输入 | 部分 | promptCapabilities 支持 image / audio / embeddedContext；现有发送只发 text（`acpPool.ts:1605`）。官方说运行中再发 prompt 就是 steer，但池在 busy 时会拒绝（`acpPool.ts:1435`），要另开路径。session/cancel 已有（`:1659`）。steer 和图片的实际形状都没实测。 |
| 扩展 | 部分 | mcpServers 支持 stdio 和 http（无 sse），但 **Cosyee 编排 MCP 是进程内 handler（`mcp.ts:315`），要写一个 stdio / Streamable HTTP 桥**——这是最大的工作量。agy 注入的 MCP 默认懒加载，要用 `_meta.antigravity.eagerMcpServers` 改成 eager。**系统提示只能 `_meta.antigravity.systemPrompt.append`，不能替换**。规则文件 GEMINI.md / AGENTS.md / CLAUDE.md 都会加载；skills 会扫 `.agents/skills`、`.claude/skills`、`.gemini/skills`。hooks：SessionStart / PreToolUse / PostToolUse / PreInvocation / PostInvocation / Stop（没有 UserPromptSubmit / PreCompact）；PreToolUse 可以返回 allow / deny / ask / **force_ask** / overwrite 参数；PreInvocation 的 `injectSteps` 可以注入 systemMessage，**但会写进历史，要去重**。 |
| 计划 / 权限 | 部分 | 模式有 default / accept-edits / auto / plan（session/set_mode）；agy 的 plan 模式里 `exit_plan_mode` 会**直接进入执行，不等批准** → 用 PreToolUse 给 exit_plan_mode 返回 force_ask，转成 request_permission，渲染成方案卡。AskUserQuestion 对应原生的 `ask_question` → `session/questions`（多选 / 自由填写）。主会话要去掉 `--dangerously-skip-permissions`（`agyAcp.ts:78-81`）。都没实测。 |
| 压缩 | 部分 | /compact 可用（`agyAcp.ts:156-184`）；没有 PreCompact，也没有压缩完成事件。用 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 调高原生阈值，由宿主按 usage 自己发 /compact；压缩前清单靠先发一轮提示，压缩后回注只能等下一轮（injectSteps 或 prompt 前缀）。 |
| 模型 / 账号 | 支持 | session/set_model、thought_level（set_config_option）、多账号 `--gemini-dir --app-data-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`（`agy-env.ts:194-212`）；用量用 `AgyUsage`；额度不足是文本 `⚠ Individual quota reached…`（已有正则，`agyAcp.ts:26-62`）；`agy usage --json` 可以查额度；session/load 返回的模型列表不是全量。 |
| 进程 | 部分 | 单进程可以跑多会话，现有 flavor 是 `maxPromptsPerProc:1`（浏览器 caller 隔离，`agyAcp.ts:69`）；崩溃后用 load 重试（`acpPool.ts:1335-1410`）；Windows 下 hook 走 cmd /c，要注意引号。 |
| 子代理 | 支持 | 原生 invoke_subagent / swarm 等；和 cosyee delegate 二选一（推荐禁用原生子代理，统一走 delegate，可以用 PreToolUse deny）；子代理的审批是否会透传给 ACP 根会话没实测。 |

**硬性阻塞**：①编排 MCP 要做成独立的 stdio / http 桥；②系统提示只能追加；③没有 plan / todo 事件；④计划审批要靠 force_ask 自己桥接；⑤主会话的权限和 steer 要新开宿主通路（不能复用委派用的 AcpPool.run）。

**没实测、要验证的**：带 mcpServers 的 session/new、fork、set_mode、force_ask → request_permission、session/questions、图片 prompt、steer 的返回形状、多轮 load 回放、子代理事件透传。

## 结论四：pi 能力矩阵（本机 `@earendil-works/pi-coding-agent`，文档在 `C:/Users/dane/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/docs/`）

**推荐 RPC 长驻进程**：每个活跃主会话一个 `pi --mode rpc` 进程，加一个 cosyee pi 扩展（用 `-e` 加载）。不建议在 server 里内嵌 SDK，原因：
- pi 是 ESM-only，要求 node >=22.19；dist 23MB、node_modules 127MB；靠 jiti 动态加载，还带原生 `.node`，和现在 esbuild 单文件发布（`server/scripts/bundle.mjs:30-40`）不兼容。
- 内嵌后失去进程隔离。
- RPC 可以复用现有的 `piRpc`、`piEvents`、`engine/adapters/pi/driver.ts`、`pi.ts`（`process.execPath + cli.js` 已解决 Windows 启动）。

| 类别 | 支持度 | 要点 / 补齐办法 |
|---|---|---|
| 会话 | 支持 / 部分 | 有 new_session / switch_session / fork（从某条 user 消息分叉出新文件）/ clone / get_entries（含压缩前和被放弃的分支）/ get_tree。落盘是 JSONL v3 的 id / parentId 树（`docs/session-format.md`）。**RPC 没有会话列表、也没有原地 branch / rewind**，只能自己扫目录、用 fork 新文件代替 rewind。主会话建议用 `--session-dir` 统一目录，放在账号目录外面。历史用 get_entries，不用 get_messages。 |
| 流式 | 支持 | message_update（text / thinking / toolcall delta）、tool_execution_start / update / end、turn_end、agent_settled（真正结束）、auto_retry、compaction_start / end、queue_update；用量含 cacheRead / cacheWrite（复用 `PiSession`）。现有 piEvents 丢掉了 tool_execution_update 和 toolcall_delta（`piEvents.ts:131,140`）。 |
| 输入 | 支持 | prompt.images（base64）、steer（当前工具批结束后送达）、follow_up（本轮结束后送达）、abort + clear_queue。 |
| 扩展 | 支持 | `pi.registerTool`，`execute(toolCallId, params, signal, onUpdate, ctx)`；工具阻塞等前端的方式是 `ctx.ui.select / confirm / input / editor`，会发出 `extension_ui_request`，现有 piRpc 一律自动回 cancelled（`piRpc.ts:133-135`），要改成转给前端。RPC 下 `ctx.ui.custom()` 不可用。有内置 MCP 扩展（`-e builtin:mcp`）；支持 `--append-system-prompt`。skills 用 SKILL.md 目录。轮间注入用扩展的 `pi.sendMessage(deliverAs: nextTurn / steer / followUp)` 和 `before_agent_start`；hooks 有 `tool_call`（可以拦截、改参数）、`tool_result`、`input`、`context`、`session_before_compact`。现有委派用的是 `--no-extensions --no-skills --no-mcp`（`piBackend.ts:162`）。 |
| 计划 / 权限 | 不支持（要自建） | 没有内置 plan 模式，也没有工具审批（`docs/security.md:3`）。用扩展实现：EnterPlanMode / ExitPlanMode 工具 + `setActiveTools` + `tool_call` 拦截写操作，参考官方 `examples/extensions/plan-mode/index.ts`、`permission-gate.ts`。 |
| 压缩 | 支持 | RPC `compact(customInstructions)`、自动压缩（reserveTokens，`pi-env.ts:57-94` 已有）、`session_before_compact` 可以自定义摘要、`session_compact` 事件之后由扩展用 sendMessage 回注。 |
| 模型 / 账号 | 部分 | get_available_models / set_model / set_thinking_level；账号是进程级的 `PI_CODING_AGENT_DIR`，换号要重启进程，再用同一个 `--session` 续接；**没有额度接口**（`accounts/pi.ts:7`），限流只能从文本识别（`pi-status.ts:248-254`）。 |
| 进程 | 支持 | 一进程一会话（switch_session 只是换文件，不能并行），空闲回收后用 `--session` 续接。 |
| 子代理 | 不支持（内置） | 用 cosyee delegate：扩展 registerTool 调用 server 本地 API（推荐，能流式 onUpdate、透传 signal 取消），或者用 MCP 桥。 |

**硬性阻塞**：①要交付一个 cosyee pi 扩展（编排工具、计划模式、审批、AskUserQuestion）；②RPC 没有 server→扩展的注入 / 回调命令，要加侧信道（本地 HTTP / WS）；③没有额度查询；④如果选 SDK 内嵌，发布模型本身就是阻塞。

**有代价的差异**：没有会话列表和原地 rewind；AskUserQuestion 多个问题没法放在一屏（只有 select / input）；计划模式的拦截覆盖面要自己保证；工具名要映射（read / bash / edit / write / grep / find / ls → cc 名，`piEvents.ts:34-77` 已经有）；技能正文里写的 cc 工具名要迁移；用量和限流靠文本识别。

**没确认的**（新会话补调研）：流式中能否 set_model；switch_session 后扩展状态会不会重置；`ctx.compact` 的触发时机；换号凭据能否续接；SDK + jiti + 单文件 bundle（只有选 SDK 才需要）。

## 两个引擎对照（给方案用的初步观察，未定稿）

- **共同点**：都要服务端转成 cc 同构消息；都要自己落 cc 同构历史（agy 落盘不可用，pi 的格式不同）；编排工具都不能走 cc 的 sdk MCP 通道。agy 需要独立的 stdio / http MCP 桥；pi 可以用扩展 registerTool 调 server 本地 API，也可以复用同一个 MCP 桥。→ **建议做一个与引擎无关的 cosyee MCP 桥（stdio / http，转发给 `CosyeeMcp.handle`），两边共用。**
- **计划 / 审批**：agy 用原生 plan 模式 + force_ask hook；pi 用扩展 + extension_ui_request。两边都要把结果映射到现有的 PendingPrompt（question / plan / intent）。
- **轮间注入**：agy 用 PreInvocation injectSteps（会进历史，要去重）或 prompt 前缀；pi 用扩展 sendMessage（需要侧信道）。
- **插话**：agy 是运行中再发 prompt（没实测）；pi 有明确的 steer / follow_up。
- **会话存储**：都由 Cosyee 自己写 cc 同构 jsonl，再交给现有 sessions.ts / transcript.ts 读取。历史路径要换成按引擎分目录，或者统一放到 `~/.claude/projects` 同构的位置。

## 接手后的下一步

1. 四份调研都已完成（摘要在上面）。先补齐结论三、结论四里列出的「没实测 / 没确认」项。其中会消耗额度的实测（agy 的 force_ask、session/questions、steer、带 mcpServers 的 session/new；pi 的 set_model 时机、switch_session）要先问用户，再用便宜模型跑。
2. 对照两边的能力矩阵，定出引擎接口（agy 和 pi 两个实现互相验证）。cc 保持现有 Runner 不动，或只做一层薄适配。
3. 出方案：目标 → 改动清单表 → 细节（各场景兼容办法、对现有功能的影响、无法对齐的差异）→ 执行交接；方案里要有一步「沉淀主代理接入 skill」。
