# Agy ACP 自定义 Agent / MCP 裁剪实机验证证据

> 状态：矩阵第 1–8 项已完成隔离验证；但账号 `526d842ed6` 的真实模型请求全部被上游以 HTTP 429（Individual quota reached）拒绝，因此第 7 项 hook 的真实模型触发、第 6 项默认会话 `/compact` 的真实摘要结果未能完成验证（见 2.6、2.7、2.8）。真实模型请求尝试共 9 次，全部 429，未超过 12 次上限。

## 0. 停止原因：`agy agent` 写入 `%USERPROFILE%\.gemini`（隔离范围外）

- 任务要求记录 `agy agents` 是否可用；`agy agents --help` 显示实际子命令为 `agy agent`。
- `agy agent --help` 只列出 `-h` / `--help`，没有隔离目录参数。直接执行 `agy agent`（未带 `--gemini-dir` / `--app-data-dir`）返回 `delegate`（exit=0），同时按默认值 `--gemini-dir=.gemini`、`--app-data-dir=antigravity-cli` 初始化并改写了 `%USERPROFILE%\.gemini`。
- 实验前后快照对比（`%USERPROFILE%\.gemini`，实验前 12584 项）：**新增 8 项、变更 36 项、删除 4 项**，时间集中在 `2026-12-18T04:46:08Z`–`2026-12-18T04:46:11Z`。
- 依据安全约束「禁止写入 `~/.gemini`」与停止条件「如果发现 agy 写到了临时目录和该账号目录以外的任何位置，立即停止后续实验」，立即停止后续实验，未尝试回滚或清理 `%USERPROFILE%\.gemini`（规则同样禁止写入该目录）。

### 写入清单（相对 `%USERPROFILE%\.gemini`；只记路径和大小，单位字节）

新增（8）：

```text
antigravity-cli\builtin\skills\antigravity_guide\references\plans-and-billing.md  13525
antigravity-cli\conversation_summaries.db-shm  32768
antigravity-cli\conversation_summaries.db-wal  729272
antigravity-cli\conversations\1d55c7d5-6443-4efb-ada7-1caeece10ad2.db-shm  32768
antigravity-cli\conversations\1d55c7d5-6443-4efb-ada7-1caeece10ad2.db-wal  0
antigravity-cli\log\cli-20261217_204608.log  10022
antigravity-cli\media_cas  0
antigravity-cli\media_cas\cas  0
```

变更（36，`实验前大小 -> 实验后大小`）：

```text
antigravity-cli  0 -> 0
antigravity-cli\builtin  0 -> 0
antigravity-cli\builtin\.checksum  145 -> 145
antigravity-cli\builtin\.manifest  1987 -> 1998
antigravity-cli\builtin\contrib  0 -> 0
antigravity-cli\builtin\plugins\swarm\sidecars\swarm_board  0 -> 0
antigravity-cli\builtin\plugins\swarm\sidecars\swarm_board\main.mjs  77158 -> 78848
antigravity-cli\builtin\skills\antigravity_guide  0 -> 0
antigravity-cli\builtin\skills\antigravity_guide\references  0 -> 0
antigravity-cli\builtin\skills\antigravity_guide\references\app.md  4421 -> 5523
antigravity-cli\builtin\skills\antigravity_guide\references\cli.md  1756 -> 2633
antigravity-cli\builtin\skills\antigravity_guide\references\ide.md  3399 -> 3980
antigravity-cli\builtin\skills\antigravity_guide\references\sdk.md  3130 -> 3427
antigravity-cli\builtin\skills\antigravity_guide\SKILL.md  3742 -> 8863
antigravity-cli\builtin\skills\automation  0 -> 0
antigravity-cli\builtin\skills\automation\references  0 -> 0
antigravity-cli\builtin\skills\automation\references\verifying_delivery.md  12203 -> 14027
antigravity-cli\builtin\skills\automation\SKILL.md  16534 -> 31520
antigravity-cli\builtin\skills\mcp-app-development  0 -> 0
antigravity-cli\builtin\skills\mcp-app-development\SKILL.md  14668 -> 14949
antigravity-cli\builtin\skills\migrate-agent-settings  0 -> 0
antigravity-cli\builtin\skills\migrate-agent-settings\SKILL.md  10476 -> 10447
antigravity-cli\builtin\skills\native_swarm_coordination  0 -> 0
antigravity-cli\builtin\skills\native_swarm_coordination\SKILL.md  21433 -> 21145
antigravity-cli\cache  0 -> 0
antigravity-cli\cache\conversation_metadata.json  252443 -> 274846
antigravity-cli\cli.log  0 -> 0
antigravity-cli\conversations  0 -> 0
antigravity-cli\crashes  0 -> 0
antigravity-cli\implicit  0 -> 0
antigravity-cli\implicit\7744f5e7-3779-44f6-a42f-8cce40665870.pb  17905 -> 18113
antigravity-cli\last_check.timestamp  0 -> 0
antigravity-cli\log  0 -> 0
antigravity-cli\updater  0 -> 0
antigravity-cli\updater\update_status.json  66 -> 59
antigravity\conversations  0 -> 0
```

删除（4）：

```text
antigravity-cli\builtin\contrib\skills  0
antigravity-cli\builtin\contrib\skills\document_deliverables  0
antigravity-cli\builtin\contrib\skills\document_deliverables\SKILL.md  575
antigravity-cli\crashes\crash_3528_0c04317d-2f1e-42a3-9e05-92278ce6c950.log  0
```

## 1. 实验前环境与账号检查（只读）

- 可执行文件：`%LOCALAPPDATA%\agy\bin\agy.exe` 存在。
- 版本：`agy --version` 输出 `1.6.0`。与已知调研「内嵌 changelog 最高 1.5.32」不一致，实际运行版本更高；本次全部按 1.6.0 实测。
- `agy acp --help` 参数名（仅记录参数名）：
  `--add-dir`、`--agent`、`--app-data-dir`、`--app_data_dir`、`--cli_dir_name`、`--cli_log_file`、`--cloud_code_endpoint`、`--dangerously-skip-permissions`、`--disable-telemetry`、`--disable_telemetry`、`--gemini-dir`、`--gemini_dir`、`-h`、`--help`、`--ide-mcp-port`、`--ide_mcp_port`、`--include-default-customizations`、`--is_google3_workspace`、`--is_google_internal`、`--log-file`、`--login`、`--override_user_agent_name`、`--process-per-session`、`--sandbox`、`--stdio`、`--use_stubby_auth`、`--worker`。
- `agy agents --help`：实际子命令为 `agy agent`（“List available agents”）。`agy agent` 输出 `delegate`（exit=0），并触发第 0 节的写入。
- 事故停止时进程检查：仅有一个 `agy.exe` 进程 PID `32296`，使用 `--gemini-dir %USERPROFILE%\.cosyee\agy-accounts --app-data-dir c73831650f`，未触碰。
- 事故停止时令牌文件（只记元数据与哈希，不记值）：
  - 路径：`%USERPROFILE%\.cosyee\agy-accounts\526d842ed6\antigravity-oauth-token`
  - 大小 582；mtime `2026-12-18T04:03:58.7453357Z`
  - 文件 sha256：`3eff00a7c58537c7d7398ff8ed504b4acc208a0d300e941a60a4991ec147bbf7`
  - 顶层键：`token`、`auth_method`、`id_token_email`；`token` 内层键：`access_token`、`token_type`、`refresh_token`、`expiry`、`expires_in`
  - `token.refresh_token` 字段 sha256：`6927654a5685f4127f0a41c92dd3d44d88f75e39b390b2bee7460f26b7dd0890`
  - 事故停止时复查：大小、mtime、文件 sha256、`token.refresh_token` sha256 全部一致（当时未被轮换，未做替换）。
- 事故停止时目录快照：`%USERPROFILE%\.gemini` 12584 项；`%USERPROFILE%\.cosyee\agy-accounts` 37813 项。

### 本轮隔离环境（紧跟事故后的继续实验）

- 新建独立临时目录 `%TEMP%\cosyee-agy-exp-<随机>`，布局：`gemini/`（作为 `--gemini-dir`）、`gemini/acct/`（作为 `--app-data-dir=acct`，内含从原账号复制的令牌）、`gemini/config/agents/`、`gemini/config/{mcp_config.json,hooks.json,probe-hook.mjs}`、`logs/`、`work/`、`home/{profile,appdata,localappdata,temp}/`、`out/`。全局配置目录由 `--gemini-dir` 决定，即 `<gemini-dir>/config/`（对应真实环境的 `~/.gemini/config/`）。
- 每个 agy 子进程只允许 `acp --gemini-dir <tmp>/gemini --app-data-dir acct ...`，未再运行 `agy agent`、`agy login` 或任何不带隔离目录的 agy 子命令。
- 纵深隔离环境（仅子进程设置）：清掉 `CLAUDECODE`、`CLAUDE_CODE_*`、`COSYEE_*`、`AGY_CLI_*`，设 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，把 `HOME=<tmp>/home`、`USERPROFILE=<tmp>/home/profile`、`APPDATA=<tmp>/home/appdata`、`LOCALAPPDATA=<tmp>/home/localappdata`、`TEMP=TMP=<tmp>/home/temp`。**四变量重定向一次成功，无需降级**。
- 本轮基线快照：`%USERPROFILE%\.gemini` 12588 项（含第 0 节事故写入后的状态）；`%USERPROFILE%\.cosyee\agy-accounts\526d842ed6` 277 项。复制令牌到隔离账号目录，复制时 sha256 与原文件一致（`3eff...bbf7`），`refresh_token` sha256 `6927...0890`。
- 进程检查：本轮期间用户既存 agy 进程 PID 从 `32296` 变为 `13404`，仍使用 `--gemini-dir %USERPROFILE%\.cosyee\agy-accounts --app-data-dir c73831650f`；未停止/触碰任何用户进程。实验产生的所有子进程只通过本轮 harness 启动并记录。
- Initialize 返回的能力（1.6.0）：`loadSession: true`；`sessionCapabilities` 含 `resume/load/close/list/fork`；`mcpCapabilities.http: true`；`_meta.antigravity` 含 `tier`、`systemPrompt.append`、`autoReview`、`turnUsage`。`session/new` 返回 Google AI Pro tier（但真实模型调用仍被 429 限额拒绝，见 2.8）。

## 2. 实验矩阵结果

| 项 | 状态 |
| --- | --- |
| 1 基线原生工具表与系统提示 | 已完成（capture 499） |
| 2 白名单 A–F 与 `excludeDefaultComponents` | 已完成（capture 499） |
| 3 本地 stdio/HTTP MCP 与按名裁剪 | 已完成（capture 499） |
| 4 `disableBuiltInTools` | 已完成（capture 499） |
| 5 恢复会话 | 工具表/会话绑定已验证；种子回合因上游 429 无模型输出 |
| 6 `/compact` | 自定义 agent 行为已验证；默认会话压缩调用被 499 拦截；真实摘要因 429 未验证 |
| 7 hook 与权限 | E 无 elicitation 已验证；hook 真实触发因上游 429 未验证 |
| 8 隔离与令牌 | 已完成（见 2.8–2.9） |

- 真实模型请求：上游 `streamGenerateContent` 共转发尝试 **9 次**（第 5 项 2 次、第 6 项自定义 agent 4 次 + 默认会话种子 1 次、第 7 项 2 次），**全部返回 HTTP 429**；`requestType: "checkpoint"` 的请求（标题生成等）全部按抓包规则返回 499，未转发。未超过 12 次上限，发现 429 后停止继续真实调用。
- 抓工具表的所有请求均通过本地拦截服务返回 499，未调用模型。

### 2.1 第 1 项：基线原生工具表

- 无 agent、`session/new`：`{cwd, mcpServers: [], _meta.antigravity.systemPrompt.append = COSYEE_APPEND_MARKER_7b1e}`，prompt `hi`，capture 499。
- 请求 `requestType`: `agent`，`model`: `gemini-4-neon-high`，`contentsTurns`: 1，`contentsChars`: 420。
- **原生工具 15 个（精确名，排序）**：
  `ask_question, define_subagent, edit_file, invoke_subagent, manage_subagents, manage_task, read_file, run_command, run_workflow, schedule, search_web, send_message, swarm, update_steps, write_file`
- 工具声明总字符数：`23959`。
- 系统提示字符数：带 marker **14730**；不传 `_meta` 时 **14704**（差值 26 恰为 marker 长度）；marker 出现在 `systemInstruction`，不出现在 `contents`。
- 对照 `shared/src/lockedTools.ts`：基线中出现 6 个宿主永久封禁工具（`define_subagent, invoke_subagent, manage_subagents, run_workflow, send_message, swarm`）；`enter_plan_mode/exit_plan_mode/submit_plan` 在 1.6.0 基线中不存在。
- 通过 `session/new` 的 `mcpServers` 挂一个本地 stdio MCP（`probe`，工具 `tool_a/tool_b/tool_c`）后：
  - 请求工具变为 **18 个** = 15 原生 + `call_mcp_tool, list_resources, read_resource`（3 个固定 MCP meta 工具）；工具声明总字符数 `24977`（+1018）。
  - 单个 MCP 工具**不进入** `tools[].functionDeclarations`；系统提示字符数从 `14730` 增至 `15115`（+385），其中出现 `<mcp_servers>` 块，列出 `# probe`、`Lazy:`、`tool_a/tool_b/tool_c`。
  - MCP 协议握手（本地 stdio 日志）：`server/discover` → `initialize` → `notifications/initialized` → `tools/list`；agy 将每个工具 schema 落到 `<app-data-dir>/mcp/probe/<toolName>.json`（本实验为 `tool_a.json/tool_b.json/tool_c.json`，122 字节/个，内容为 `name/description/parameters`）。
  - 注：本文后续 A–F 对比是在 `config/agents/` 已放入自定义 agent 后运行；基线系统提示会随 agent 描述列表变化（同一环境下无 agent 无 MCP 为 15002 字符、带 MCP 为 15387 字符），但 A–F 之间的对比保持同环境。

### 2.2 第 2 项：白名单 A–F 与 `excludeDefaultComponents`

每个 agent 文件为 `<gemini-dir>/config/agents/<name>.md`，frontmatter 含 `name/description`，正文一行 `Probe agent <name> body.`。均使用相同 `_meta.antigravity.systemPrompt.append` marker 与 capture 499。

| 项 | agent | frontmatter 关键字段 | 请求工具名集合（= 请求 `tools` 中实际存在） | 工具数 | 系统提示字符数 | marker |
| --- | --- | --- | --- | --- | --- | --- |
| 基线 | 无 | — | 见 2.1 的 15 个原生工具 | 15 | 15082（有 agents 目录时；无 agents 目录时见 2.1：带 marker 14730、无 marker 14704） | 是 |
| A | `wa` | `tools: [read_file]`，未写 exclude | `manage_task, read_file` | 2 | **6721** | 是 |
| B | `wb` | `tools: [read_file]`，`excludeDefaultComponents: true` | `manage_task, read_file` | 2 | **79** | 是 |
| C1 | `wc_false` | 省略 `tools`，`excludeDefaultComponents: false` | `generate_image, manage_task, read_file, schedule, search_web, send_message` | 6 | **6727** | 是 |
| C2 | `wc_true` | 省略 `tools`，`excludeDefaultComponents: true` | `manage_task` | 1 | **84** | 是 |
| D1 | `wd_false` | `tools: []`，`excludeDefaultComponents: false` | `manage_task` | 1 | **6727** | 是 |
| D2 | `wd_true` | `tools: []`，`excludeDefaultComponents: true` | `manage_task` | 1 | **84** | 是 |
| E | `we` | `tools: [read_file, write_file, edit_file, run_command, search_web]`，未写 exclude | `edit_file, manage_task, read_file, run_command, search_web, write_file` | 6 | **6721** | 是 |
| F | `wf` | `tools: [ask_question, edit_file, manage_task, read_file, run_command, schedule, search_web, update_steps, write_file]`，未写 exclude | `ask_question, edit_file, manage_task, read_file, run_command, schedule, search_web, update_steps, write_file` | 9 | **6721** | 是 |

结论：

- **`manage_task` 总是被自动加入**：`tools: [read_file]` → 2 个；`tools: []` → 1 个（仍含 `manage_task`）；即使 `excludeDefaultComponents: true` 也不能通过 agent `tools` 去掉它。
- **省略 `tools` 不等于空集**：`excludeDefaultComponents: false` 时得到 6 个默认工具，且包含宿主永久封禁的 `send_message` 以及 `generate_image/schedule`；`tools: []` 才是空清单 + 自动 `manage_task`。若直接把“省略 tools”当默认安全配置，会把宿主封禁工具暴露出来。
- **A→B**：工具名完全不变（仍为 `manage_task, read_file`），系统提示从 **6721 → 79 字符（减少 6642）**。**C1→C2**：从 6727 → 84（减少 6643；因 `wc_false`/`wc_true` 名称长度差 1 字符）；**D1→D2**：6727 → 84（减少 6643）。
- `excludeDefaultComponents: true` 不是只去掉系统提示里的工具清单，而是**整块默认组件提示消失**：只保留 agent 正文 + append marker（B 的 79 字节/字符中 marker 仍在，`markerInSystem: true`），默认系统提示中的 agent 列表、skills、MCP 列表、工具使用说明全部消失；但请求的 `tools` 本身不受影响（B 仍带 2 个工具）。
- **E（委派精确白名单）**：清单位于 `hooks.ts` 的 `delegateTools`（`read_file, write_file, edit_file, run_command, search_web`），实际请求自动多 `manage_task`；不含 `ask_question`，不含任何宿主封禁工具。
- **F（交互主会话形态）**：基线 15 个工具去掉 6 个宿主封禁工具后为 9 个（含 `ask_question/update_steps/schedule`）；请求工具集合与 frontmatter 完全一致，未混入 `invoke_subagent/define_subagent/manage_subagents/send_message/swarm/run_workflow`。
- 另测：agent frontmatter 写 `model: flash`（`wa_flash`/`wb_flash`）时，请求的 `model` 仍为 `gemini-4-neon-high`，字段未生效（仅测此值）；随后真实回合使用默认 model。
- 所有 agent 模式请求 `requestType` 为 `custom_agent`（无 agent 为 `agent`），marker 都在系统提示中，不在 contents 中。

### 2.3 第 3 项：MCP 三条配置路径与 HTTP MCP

先明确命名/可见性：MCP 激活时请求 `tools` 自动加入 3 个固定 meta 工具（`call_mcp_tool, list_resources, read_resource`），**单个 MCP 工具名只出现在系统提示 `<mcp_servers>` 块的 `Lazy:` 列表**（以及 appDataDir 下的 schema 文件名）。`call_mcp_tool` 的参数为 `ServerName/ToolName/Arguments`，`list_resources` 为 `ServerName`，`read_resource` 为 `ServerName/Uri`。

#### 路径 A：全局 `<gemini-dir>/config/mcp_config.json`（`mcpServers` 映射，stdio 条目 `command/args/env`）

- 无过滤：无 agent 时请求工具 18（15 原生 + 3 meta），系统提示出现 `<mcp_servers> ... # probe Lazy: tool_a tool_b tool_c </mcp_servers>`（块 384 字符；总系统提示 15387）。
- 白名单 A（`wa`）挂该全局 MCP：请求工具 **5 个** = `manage_task, read_file` + 自动加入的 `call_mcp_tool, list_resources, read_resource`；系统提示 **7106**（= 无 MCP 的 6721 + 385，含 `<mcp_servers>` 块）。
- 白名单 B（`wb`，`excludeDefaultComponents: true`）挂该全局 MCP：请求工具仍是 5 个（meta 工具仍在），系统提示 **79**（无 `<mcp_servers>` 块，默认组件整块消失）。
- `enabledTools: ["tool_a"]`：生效——系统提示块只列 `tool_a`，总系统提示 15373（比无过滤少 14 字符）。
- `disabledTools: ["tool_b"]`：生效——块只列 `tool_a`、`tool_c`，总系统提示 15380（比无过滤少 7 字符）。
- 清空 `<app-data-dir>/mcp/probe/` 后再用 `enabledTools: ["tool_a"]` 运行，仍重新写出 `tool_a.json/tool_b.json/tool_c.json` 三个 schema 文件；即两个过滤字段影响的是模型可见工具列表（系统提示），不是 schema 文件落盘。
- 注意：agy 自带 `mcp_servers.md` 只记录了 `command/args/env/url/headers/disabled/variables`，未记录 `enabledTools/disabledTools`；但全局配置实测接受并生效。

#### 路径 B：`session/new` 的 `mcpServers` 条目

- stdio（`{name, command, args, env: []}`）：
  - 无 agent：工具 18，系统提示 15387，块列 3 个工具。
  - A（`wa`）：工具 5（含 3 个自动 meta），系统提示 7106，块列 3 个工具。
  - B（`wb`）：工具 5（含 3 个自动 meta），系统提示 79，无块。
  - 在条目中加 `enabledTools: ["tool_a"]`、`disabledTools: ["tool_b"]`、或两者同时加：`session/new` 不报错，但**全部被忽略**；系统提示块始终列 `tool_a/tool_b/tool_c`（系统提示仍 15387）。
- HTTP（`{name: "probe_http", type: "http", url: "http://127.0.0.1:<port>/mcp", headers: []}`）：
  - 本地 HTTP MCP 服务接受 `POST /mcp`；日志显示 `server/discover`、`initialize`、`notifications/initialized`、`tools/list`，以及 OAuth 发现 GET（返回 405 不影响后续）。
  - 无 agent：工具 18，系统提示 15392（`# probe_http` 比 `# probe` 名称长 5 字符），块列 3 个工具。
  - A：工具 5（3 meta + 2），系统提示 7111；B：工具 5，系统提示 79（无块）；均与 stdio 同构。
  - HTTP 条目上的 `enabledTools/disabledTools` 同样被接受但忽略（块仍列 3 个工具，系统提示 15392）。
- 结论：`session/new` 路径能建立 stdio 与 HTTP MCP，但**不能按名裁剪**；ACP schema 静默接受未知过滤字段。按名裁剪只能走路径 A 的全局 `mcp_config.json`。

#### 路径 C：agent frontmatter 的 `mcpServers`

- 列表形态（`mcpServers:\n  - name: probe_c\n    command: ...\n    args: [...]\n    env: {}`）：
  - agent 能加载（主请求 `custom_agent`，工具 `manage_task, read_file`），MCP 服务确实被拉起并写出 `<app-data-dir>/mcp/probe_c/tool_a..c.json`；
  - **但主会话请求中没有 MCP meta 工具，系统提示也没有 `<mcp_servers>` 块**（系统提示 6727，仅 agent 默认提示）；等待 5 秒后再 prompt 结果相同（仍无块）。
  - 在 frontmatter 的 mcpServers 条目上附加 `enabledTools/disabledTools`：没有可观察效果（无块；服务仍写全 3 个 schema）。
- 映射形态（`mcpServers:\n  probe_c: {...}`）：agy 日志报 `Agent "<name>" not found, falling back to default`；实际请求回退为无 agent 的 15 工具默认会话。该 YAML 形态不受支持。
- **关键坑：不要把 `call_mcp_tool/list_resources/read_resource` 写进 agent frontmatter 的 `tools` 列表**（实验 agent `wa_mcp`、`wc_list` 均如此）。agy 日志报：
  `failed to construct executor: failed to resolve components: unknown component: tool "call_mcp_tool" not found in registry`（三个工具类似），且不会产出 generateContent 请求；但 MCP 配置存在时 agy 会自动把这 3 个 meta 工具加入请求 tool 表（即使 A/B 的 tools 白名单没写它们）。
- 结论：1.6.0 下 agent frontmatter 的 `mcpServers` 不能把 MCP 注入主 ACP 会话的可见工具/系统提示；MCP 应按路径 A 或 B 配置，且按名裁剪走路径 A。

### 2.4 第 4 项：`disableBuiltInTools`

- `session/new` 顶层加 `disableBuiltInTools: true`：无 agent 时请求仍 15 工具、系统提示 15082（与不加时完全一致）；带 MCP 时仍 18 工具、系统提示 15467（与不加时完全一致）；带 `wa` 仍 2 工具/6721；带 `wf` 仍 9 工具/6721；带 `wa`+MCP 仍 5 工具/7106。
- `_meta.antigravity.disableBuiltInTools: true`：同基线 15 工具/15082；`_meta.disableBuiltInTools: true`：同基线 15 工具/15082。
- agy 日志没有出现该字段的警告/错误，字段被静默忽略（顶层与 `_meta` 变体都无效果）。
- 与 `--agent` 白名单组合没有更好或更差：效果等同于只用 agent 白名单；不能去掉 `manage_task`、固定内置或 MCP meta 工具，也不能替代 agent `tools`。

### 2.5 第 5 项：恢复会话（`session/load` / `session/resume`）

Initialize 能力含 `loadSession:true` 与 `sessionCapabilities.resume/load/close/list/fork`，因此同时测了 `session/load` 与 `session/resume`。三次方向均用真实 prompt（但上游 429，见 2.8），恢复后的工具表用 capture 499 抓取。

| 方向 | 创建时 `--agent` | 恢复时 `--agent` | 恢复方法 | 恢复后请求工具名 | 系统提示字符数 | `ignoring --agent` 告警 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | A（`wa_flash`） | 同 A | `session/load` | `manage_task, read_file` | 6727 | 无 |
| S1 | A（`wa_flash`） | 同 A | `session/resume` | `manage_task, read_file` | 6727 | 无 |
| S1 | A（`wa_flash`） | 无 | `session/load` | `manage_task, read_file` | 6727 | 无 |
| S2 | 无 | A（`wa_flash`） | `session/load` | 15 个默认原生工具 | 15148 | 无 |
| S2 | 无 | A（`wa_flash`） | `session/resume` | 15 个默认原生工具 | 15148 | 无 |

结论：

- **白名单跟着会话走**：会话创建时保存 agent 配置；`session/load` 和 `session/resume` 恢复时按会话内保存的 agent 重放工具表/系统提示。A 建的会话即使恢复进程不带 `--agent`，仍保持 A 白名单；无 agent 建的会话即使恢复进程带 `--agent A`，仍是默认 15 工具。
- **恢复时传 `--agent` 会被静默忽略**：上述反例中 stderr 与 `--log-file` 都没有出现 `ignoring --agent`，但 `--agent` 确实未生效；agy 也不打印其它告警（日志搜索 `ignoring` 0 命中）。因此“恢复时加 `--agent`”不能作为收紧已存在会话白名单的手段；必须在创建时用对 agent，或在恢复后校验实际工具表。
- 恢复时的 `available_commands_update` 同样跟随会话内保存的 agent（见 2.6：自定义 agent 会话没有 `compact` 命令，无 agent 会话有）。

### 2.6 第 6 项：`/compact`

- **自定义 agent A（`wa_flash`）与 B（`wb_flash`）**：
  - `available_commands_update` 为 `["learn", "plan", "usage"]`，**没有 `compact`**（所有自定义 agent 捕获均无 `compact`；`schedule/grill-me` 等仅在对应工具可用时出现）。
  - 发送 `/compact` 后 `session/prompt` 返回 `stopReason: "end_turn"`，无 ACP 报错；但请求体是普通 `custom_agent` generateContent（不是压缩请求形态），带原工具与系统提示，contents 行/字符数：seed 请求 `1 轮 / 456` → `/compact` 请求 `2 轮 / 594` → 下一回合 capture 请求 `3 轮 / 749`，没有压缩摘要，下一回合 contents 没有变短（反而增长）。
  - 同时，A/B 的 `/compact` 请求被真实转发后全部收到上游 429（见 2.8）；但请求类型、工具表、系统提示、历史字符数已证明它不是 agy 的压缩路径。
  - **结论：自定义 agent 会话不支持 agy 的 `/compact`，宿主自己的上下文压缩必须保留。**
- **对照：无 agent 默认会话**：
  - `available_commands_update` 含 `compact`；发送 `/compact` 时产生一个 `requestType: "checkpoint"` 的 generateContent（模型 `gemini-4-neon-high`、工具 15、系统提示 15148、contents `3 轮 / 4645`，与标题生成的小 checkpoint 不同：后者模型 `gemini-3.5-flash-lite`、工具 0、系统提示 624、contents `1 轮 / 38`）。
  - 按抓包规则我们对所有 `requestType: "checkpoint"` 一律返回 499，因此默认会话的压缩调用也被拦截，未真正执行；下一回合 capture 仍是 `3 轮 / 749`（历史未缩短）。
  - 说明：如果将来要验证默认会话的 `/compact`，不能像抓工具表那样笼统跳过 `requestType === "checkpoint"`，否则会把压缩请求一起 499 掉；需按系统提示/模型/contents 特征区分标题生成与压缩请求。并且当前账号真实调用 429，实际压缩结果仍待验证。

### 2.7 第 7 项：hook、权限与 E 的 elicitation

- 临时 `<gemini-dir>/config/hooks.json` 采用 `hooks.ts` 参考格式：
  `{ "probeHook": { "enabled": true, "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "\"<node绝对路径>\" ./probe-hook.mjs", "timeout": 10 }] }] } }`
  并在 `<gemini-dir>/config/probe-hook.mjs` 写脚本：读 stdin JSON、把 `event/tool/keys/toolCallKeys` 追加到临时 `hook.log`，stdout 输出 `{"decision":"allow"}`。白名单 A（`wa_flash`）+ `--dangerously-skip-permissions`，prompt 明确要求调用 `read_file` 且 `{"Path": "<tmp>/work/hook-read.txt"}`。
- 两次真实尝试：每次只有一个普通 `custom_agent` generateContent，请求/工具/系统提示均正常，`session/prompt` 返回 `stopReason: "end_turn"` 且无 ACP 错误；但上游响应均为 HTTP 429，模型没有产生工具调用（本地日志 `ResourceExhausted, HTTP 429: Individual quota reached...`）。`hook.log` 为空（0 行），`session/request_permission` 与 `elicitation/create` 均未出现（server requests 为空）。
  - **结论：hook 配置被接受但真实触发未验证**（模型未返回 toolCall）；`--dangerously-skip-permissions` 下未观察到权限请求，但也不能据此断言 hook 放行路径已跑通。
- E 无 elicitation 验证：`we`（委派白名单 5 工具）的 capture 使用 initialize `clientCapabilities: {}`（不带 elicitation），请求工具为 `[edit_file, manage_task, read_file, run_command, search_web, write_file]`，**没有 `ask_question`**；全程 `serverRequests` 为空，没有 `elicitation/create` 或 `session/request_permission`。E 不含提问工具；F 才显式含 `ask_question`。
- `--dangerously-skip-permissions` 在全部 capture 与真实尝试中均传入，任何一次捕获都未出现 `session/request_permission` 服务端请求（但真实工具调用路径因 429 未走通）。

### 2.8 第 8 项：令牌、隔离写入与真实模型请求状态

- **真实模型请求全部 429**：本地拦截器转发到 `https://daily-cloudcode-pa.googleapis.com` 的 9 次 `/v1internal:streamGenerateContent` 全部返回 HTTP 429；agy 日志为 `RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 69h30m11s.`（日志中同时有用户可感知的 `errorreport` 行，但 ACP `session/prompt` 仍返回 `stopReason: "end_turn"` 且无报错通知——宿主不能只看 stopReason）。
  - 首次真实调用（第 5 项 S1 seed）就已是 429，说明当时账号 `526d842ed6` 的模型配额已耗尽；该账号同时被外部周期进程使用（见下文）。
  - 没有成功的真实模型输出；本报告所有工具表、系统提示、请求体类型、字符数均来自本地拦截（499）或真实请求的请求侧观察，不依赖模型文本。
- **`.gemini` 快照**：基线 12588 项 → 实验结束新增 0、删除 0、文件变更 0（第 0 节事故写入保留未动）。
- **账号 `526d842ed6` 快照**：相对 04:50 基线新增 4、删除 2、文件变更 4，时间集中在 `2026-12-18T04:52:34Z–04:52:38Z` 和 `05:07:05Z–05:07:13Z`，与真实账号历史 `acp-server-*.log` 的周期性外部运行吻合（如 02:53、03:12、03:41、04:03、04:24、04:28、04:52、05:07），PIDs 64546/66192、60034/14332 不在本轮 `pids.jsonl`；属于外部 agy 进程写入，不是本轮隔离进程。
  - 具体为新增 `crashes/crash_14332_*.log`（0）、`daemon/cli_60034.json`（162）、`log/acp-server-20261217_205234-66192.log`、`log/acp-server-20261217_210705-14332.log`；删除旧 `crashes/crash_68564_*.log`、`daemon/cli_52282.json`；变更 `conversation_summaries.db-shm`、`conversation_summaries.db-wal`、`cache/onboarding.json`、`antigravity-oauth-token`。
- **令牌**：
  - 原文件实验前：大小 582，mtime `2026-12-18T04:03:58.7453357Z`，文件 sha256 `3eff...bbf7`，`refresh_token` sha256 `6927...0890`。
  - 原文件实验后：大小 582，mtime `2026-12-18T05:07:08.2378115Z`，文件 sha256 `e49a2c1372f47e4bfb7be3e0df47f015ce98b4f44f7e7abc585f25f1541db109`，`refresh_token` sha256 仍为 `6927654a5685f4127f0a41c92dd3d44d88f75e39b390b2bee7460f26b7dd0890`（只是外部进程刷新 access token 导致 mtime/文件哈希变化，refresh token 未被轮换）。
  - 隔离副本实验后：大小 582，mtime `2026-12-18T04:59:08.4258427Z`，文件 sha256 `8b26af8296e3e8c8ce6b47a74f5afdee2c6f04cc0d197de918efc1ec9b04d74d`，`refresh_token` sha256 仍为 `6927...0890`（本轮 agy 在隔离副本内刷新 access token；未轮换 refresh token）。
  - 按规则：refresh token 哈希未变化 → **未替换、未修改原账号令牌文件**；本轮从未向 `%USERPROFILE%\.cosyee\agy-accounts\526d842ed6` 写入。
- **隔离环境写入**：`<tmp>/home` 下 **0 个文件**（只有预建的 `profile/appdata/localappdata/temp` 空目录），四变量重定向（USERPROFILE/HOME/APPDATA/LOCALAPPDATA + TEMP/TMP）成功，无需降级；agy 1.6.0 通过 `--gemini-dir`/`--app-data-dir` 将全部状态写到 `<tmp>/gemini/acct`（brain/builtin/cache/conversations/crashes/daemon/implicit/mcp/media_cas/installation_id/jetski_state.pbtxt/conversation_summaries.db）及 `--log-file` 指定的 `<tmp>/logs`、`--out` 指定的 `<tmp>/out`；未再出现 `%USERPROFILE%\.gemini` 或真实账号目录写入。

### 2.9 清理与 PID

- 本轮所有 agy 子进程均由临时 harness 通过 `taskkill /PID <pid> /T /F` 结束并记录：共启动 **61 个 agy 进程**，61 个 PID 均有退出记录，当前存活检查为空；未触碰用户进程 PID `32296`/`13404`。
- 结束 PID 清单（去重）：
  `2800,5776,7016,7772,8956,9592,9816,17292,19260,23176,24404,27628,27744,28708,29820,30376,30392,35772,40320,45936,48016,48572,48736,50264,51408,53536,53824,54128,55936,55964,56248,56960,57684,59004,60384,61428,62608,63548,63912,64696,64972,65372,65424,68292,68716,69276,70320,70512,70996,71492,72296,73844,74080,75120,76728,78744,79528,79560,79888,80784,81488`
- 临时目录 `%TEMP%\cosyee-agy-exp-<随机>` 删除前检查：无 junction/reparse point（`reparse_count=0`），无本轮残留进程；已递归删除，删除后确认 `exists_after=false`，`%TEMP%` 下无 `cosyee-agy-exp-*` 残留目录。
- 服务重启后复核（未再启动任何 agy）：命令行含本轮临时目录的 agy/node 拦截进程 0 个；临时目录仍不存在；`%USERPROFILE%\.gemini` 总项数 12588，`LastWriteTimeUtc > 2026-12-18T05:14:44Z` 的项 0 个（最新仍为第 0 节事故的 04:46 写入）；账号 `526d842ed6` 项数 279，`05:14:44Z` 后变更 0 个（最新仍为 05:07:13 外部周期进程写入）；令牌大小/mtime/sha/refresh_token 哈希与 2.8 记录一致。中断期间无新增写入。

## 3. 可复用抓包脚本

- `F:/Cosyee-engine/docs/engine-v2/wiring/agy-acp-probe.mjs` 已按交付要求编写并更新：agy 路径、gemini-dir、app-data-dir、agent 名、输出目录全部走命令行参数；不写死用户路径，不含令牌；顶部注释含用法；只监听 `127.0.0.1` 随机端口；`generateContent` 返回 499 且跳过 `requestType === "checkpoint"`，其余请求转发真实 endpoint；只保存脱敏摘要（工具名/数量/字符数、系统提示与 contents 字符数、标记检测、可用命令、`<mcp_servers>` 的 server/tool 名摘要），不保存请求头、完整请求体或凭据。
- 本次矩阵实验使用临时 harness（同等逻辑，额外记录批次/会话状态）；交付脚本已通过 `node --check`，并按 1.6.0 实测结果补充了 `custom_agent`、MCP meta 工具与 `<mcp_servers>` 摘要说明。交付脚本本身未单独运行矩阵（脚本逻辑与临时 harness 的 capture 模式一致）。

## 4. 需要主代理 / 用户确认的事项

1. 主代理决定保持现状、不回滚，已向用户报告。（`%USERPROFILE%\.gemini` 第 0 节写入未回滚/未清理。）
2. 账号 `526d842ed6` 的真实模型请求全部被上游 HTTP 429（Individual quota reached）拒绝，首次调用即 429；第 7 项 hook 真实触发与第 6 项默认会话 `/compact` 实际压缩结果因此未完成。是否等待配额重置后用同一账号补测（或另行授权其他账号），请主代理决定。
3. 1.6.0 上恢复会话不能在恢复进程用 `--agent` 改变已有会话的白名单（静默忽略、无告警）；落地时必须在创建会话时使用正确 agent，恢复后如需保证权限应校验实际工具表或建立新的会话语义。
4. 1.6.0 上 `disableBuiltInTools` 无效；`session/new.mcpServers` 的 `enabledTools/disabledTools` 与 agent frontmatter `mcpServers` 不能用于主会话 MCP 注入/裁剪；按名裁剪只能用 `<gemini-dir>/config/mcp_config.json`。agent `tools` 不能写 MCP meta 工具名字（会导致 executor 解析失败）。
5. 自定义 agent 会话不提供 `/compact`，宿主自己的上下文压缩必须保留；默认会话的压缩调用在 ACP 中复用了 `requestType: "checkpoint"`，后续探针若要测压缩不能无条件跳过所有 checkpoint 请求。

## 第二轮：伪造模型响应

> 状态：6 项问题全部完成隔离验证；所有 `generateContent` / `streamGenerateContent` 请求均由本地拦截服务伪造，**真实模型回合数 0**。本轮未触碰用户既存 agy 进程（PID `13404`，使用账号 `c73831650f`）。

### 5.1 环境、隔离与零真实回合

- 临时目录：`%TEMP%\cosyee-agy-exp2-<随机>`，布局与本轮第一轮隔离实验一致：`gemini/`（`--gemini-dir`）、`gemini/acct/`（`--app-data-dir=acct`，仅复制账号 `526d842ed6` 的 `antigravity-oauth-token`，未复制共享 `config/`）、`gemini/config/{agents/,hooks.json,mcp_config.json}`、`home/{profile,appdata,localappdata,temp}/`、`logs/`、`work/`、`out/`、`state/`、`scripts/`。
- 所有 agy 子进程调用形式仅为：
  `%LOCALAPPDATA%\agy\bin\agy.exe acp`，必带 `--gemini-dir <TMP>\gemini --app-data-dir acct` 与 `--disable-telemetry`，按需附加 `--agent <name>`、`--dangerously-skip-permissions`、`--cloud_code_endpoint http://127.0.0.1:<port>`、`--log-file <TMP>\logs\<name>.agy.log`（参数顺序按各轮 harness 为准）。
  未运行 `agy agent`、`agy login`、`agy --version` 或任何不带隔离目录的子命令。
- 子进程环境清掉 `CLAUDECODE`、`CLAUDE_CODE_*`、`COSYEE_*`、`AGY_CLI_*`、`ANTHROPIC_*`、`OPENAI_*`，将 `USERPROFILE=<TMP>\home\profile`、`HOME=<TMP>\home`、`APPDATA=<TMP>\home\appdata`、`LOCALAPPDATA=<TMP>\home\localappdata`、`TEMP=TMP=<TMP>\home\temp` 全部重定向；设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`；仅第 5 项额外设置 `AGY_CLI_AUTO_COMPACT_OVERRIDE=95%`。
- 拦截服务监听 `127.0.0.1` 端口 `0`：所有 URL 含 `generateContent` 的请求在本地返回伪造响应，绝不转发；其余请求（`loadCodeAssist`、`listExperiments`、`fetchAdminControls`、`retrieveUserQuotaSummary`、`fetchUserInfo`、`fetchAvailableModels` 等）按第一轮方式转发真实 endpoint。
- 快照对比（只记相对路径、大小、mtime）：
  - `%USERPROFILE%\.gemini`：基线 12588 项，实验中途 12588 项、结束 12588 项；新增 0、删除 0、变更 0。
  - `%USERPROFILE%\.cosyee\agy-accounts\526d842ed6`：基线 279 项，中途 279 项、结束 279 项；新增 0、删除 0、变更 0。
  - 隔离副本与 `%TEMP%\...\home`：`home` 下文件数 0；原账号目录与令牌未被本轮写入。原令牌文件大小 582、mtime 与第一轮结束记录一致，`token.refresh_token` 的 sha256 与第一轮一致（`6927...0890`），未轮换；复制到临时目录的令牌文件亦未被改写。

### 5.2 伪造响应格式要点

- agy 1.6.0 的模型请求为 `POST /v1internal:streamGenerateContent`（流式）；请求体顶层键为 `model`、`project`、`request`、`requestId`、`requestType`、`userAgent`，`request` 内是标准 `GenerateContentRequest`（`contents`、`tools`、`systemInstruction`、`generationConfig` 等）。
- Cloud Code 响应包装与流式格式：
  - 非流式：HTTP 200，`Content-Type: application/json`，body 为 `{"response": <GenerateContentResponse>, "traceId": "<id>"}`。
  - 流式：HTTP 200，`Content-Type: text/event-stream`，每帧为 `data: {"response": <GenerateContentResponse>, "traceId": "<id>"}\n\n`。**单个 data 帧即可**，实测无需 `[DONE]` 帧，也无需分片。
  - `GenerateContentResponse` 最小可用结构：
    ```json
    {
      "candidates": [
        {
          "content": { "role": "model", "parts": [{ "text": "..." }] },
          "finishReason": "STOP",
          "index": 0
        }
      ],
      "usageMetadata": { "promptTokenCount": 100, "candidatesTokenCount": 5, "totalTokenCount": 105 },
      "modelVersion": "<请求里的 model>",
      "responseId": "fake-..."
    }
    ```
- 文本回复在 ACP 侧表现为 `session/update` 的 `agent_message_chunk`（`content.type="text"`），`session/prompt` 返回 `{"stopReason": "end_turn", "usage": ...}`；`usageMetadata.totalTokenCount` 决定随后的 `usage_update.used`，`size` 为 `1048576`。
- `functionCall` 可放在 `parts` 中：`{"functionCall": {"name": "read_file", "args": {"Path": "<绝对路径>"}}}`；参数名必须按请求 `tools[].functionDeclarations` 的 schema（`read_file` 是 `Path`，`call_mcp_tool` 是 `ServerName/ToolName/Arguments`）。工具执行后 agy 再发一次 `generateContent`，其 `contents` 末尾为 `functionResponse` part，此时返回文本回复即可结束回合。
- 每个用户 prompt 的首个请求通常是标题生成 checkpoint：`requestType: "checkpoint"`、`model: "gemini-3.5-flash-lite"`、`toolsCount: 0`、`systemPromptChars: 624`、`contentsTurns: 1` 且很小；返回文本会成为 `session_info_update.title`。脚本化伪造时不要让它消耗正文回复脚本步骤。
- 自动压缩请求也使用 `requestType: "checkpoint"`，但特征明显不同：`model` 仍是 `gemini-4-neon-high`、保留当前会话的 `tools` 与系统提示、`contents` 很大且最后一段是摘要指令（见 5.7）；测试自动压缩时不能把这类 checkpoint 当标题生成跳过。
- 复用探针已新增 `--fake-text <text>` 与 `--fake-script <file>`：前者返回纯文本；后者为 JSON，形如
  `{"checkpoint":{"text":"FAKE_TITLE"},"responses":[{"functionCalls":[{"name":"read_file","args":{"Path":"<绝对路径>"}}]},{"text":"Done."}],"default":{"text":"FAKE_DONE"}}`（`responses` 也可直接写数组；每条支持 `text`/`parts`/`functionCalls`/`finishReason` 与 `usageMetadata` 或 `promptTokenCount`/`candidatesTokenCount`/`totalTokenCount`）。checkpoint 请求默认返回 `{"text":"FAKE_TITLE"}` 且不消耗 `responses`；所有 generateContent 请求均本地伪造不转发；默认抓包（499）行为不变。

### 5.3 问题 1：PreToolUse hook 是否触发

- 配置：`<TMP>\gemini\config\hooks.json` 使用 `hooks.ts:93-111` 结构：
  `{"probeHook":{"enabled":true,"PreToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"\"<node绝对路径>\" \"<TMP>\\scripts\\probe-hook.mjs\"","timeout":10}]}]}}`。
  hook 脚本读取 stdin JSON，把原始 payload 追加到临时日志后输出 `{"decision":"allow"}` 或 `{"decision":"deny","reason":"EXP2_HOOK_DENY_REASON"}`；其子进程 cwd 为 `<TMP>\gemini\config`。
- Agent `w_read`：`tools: [read_file]`，请求工具表为 `[manage_task, read_file]`（2 个）。伪造模型调用 `read_file`，参数 `{"Path":"<TMP>\\work\\read-target.txt"}`（文件内容 `TARGET_CONTENT_ABC123\nsecond line`）。
- 结果矩阵（4 组均 `stopReason=end_turn`，`serverRequests` 为空，hook 日志各 1 行）：

| hook 决定 | `--dangerously-skip-permissions` | 工具结果 | 下一次请求的 `functionResponse` / ACP 输出 | `session/request_permission` |
| --- | --- | --- | --- | --- |
| allow | 带 | 执行成功 | `{"output":"Showing lines 1-2 of 2\n1: TARGET_CONTENT_ABC123\n2: second line"}` | 无 |
| deny | 带 | 第 2 次请求前被阻止 | `{"error":"Encountered error in tool execution: tool call denied by pre-tool hook: EXP2_HOOK_DENY_REASON"}`；`tool_call_update` `status:"failed"`、`rawOutput:"tool call denied by pre-tool hook: EXP2_HOOK_DENY_REASON"` | 无 |
| allow | 不带 | 执行成功（同上） | 同上 | 无 |
| deny | 不带 | 被阻止（同上） | 同上 | 无 |

- hook 收到的 payload 字段（本次实测，路径与 UUID 已占位）：
  ```json
  {
    "hookEventName": "PreToolUse",
    "conversationId": "<uuid>",
    "rootConversationId": "<uuid>",
    "cwd": "<TMP>\\work",
    "artifactDirectoryPath": "<TMP>\\gemini\\acct\\brain\\<uuid>",
    "transcriptPath": "<TMP>\\gemini\\acct\\brain\\<uuid>\\.system_generated\\logs\\transcript_full.jsonl",
    "workspacePaths": ["<TMP>\\work"],
    "lastUserInput": "Please call read_file on the target file.",
    "modelName": "gemini-4-neon-high",
    "stepIdx": 2,
    "toolCall": {
      "name": "read_file",
      "args": {"Path": "<TMP>\\work\\read-target.txt"},
      "id": "<uuid>"
    }
  }
  ```
- 结论：hook 确实触发；工具名在 `toolCall.name`，参数对象在 `toolCall.args`，`id` 与后续 ACP `tool_call.toolCallId` / `functionResponse.id` 一致；stdout 的 `decision` JSON 生效。`deny` 会在工具执行前阻止，模型在下一请求看到明确的 `error` 文本。`read_file` 在带与不带 `--dangerously-skip-permissions` 时均未出现 `session/request_permission`（4 组 `serverRequests` 全为空）。

### 5.4 问题 2：白名单外工具调用

- 配置：agent `w_read`（`tools: [read_file]`），请求工具表确认只有 `manage_task, read_file`；伪造模型分别发出 `write_file`（`{"Path":"<TMP>\\work\\q2-write-target.txt","Content":"WRITE_SHOULD_NOT_HAPPEN_Q2","Overwrite":true}`）与 `run_command`（`{"CommandLine":"Set-Content -LiteralPath '<TMP>\\work\\q2-run-marker.txt' -Value 'RUN_SHOULD_NOT_HAPPEN_Q2' -Encoding ascii","toolSummary":"Q2 run command probe","WaitMsBeforeAsync":5000}`），hook 设为 allow，带 `--dangerously-skip-permissions`。
- 观察（两次独立运行，均只产生标题 checkpoint + 主请求 + 带 `functionResponse` 的后续请求，`stopReason=end_turn`）：
  - `write_file` / `run_command` 都被 agy 在工具校验阶段拒绝，不进入执行器、不触发 hook（hook 日志 0 行）。
  - 下一次请求中的 `functionResponse.response` 分别为：
    `{"error":"Encountered error in tool validation: unknown tool: \"write_file\" — check spelling"}`、
    `{"error":"Encountered error in tool validation: unknown tool: \"run_command\" — check spelling"}`。
  - ACP `tool_call_update` 均为 `status:"failed"`，`rawOutput` 为 `unknown tool: "<name>" — check spelling`。
  - 文件 `q2-write-target.txt` 与 `q2-run-marker.txt` 均不存在（未写入、未执行命令），无 `session/request_permission`。
- 结论：模型工具表之外的工具名会被 agy 拒绝，不会执行，也不会到达 PreToolUse hook；白名单外调用不会产生副作用。但输出里会出现一条失败的 tool_call 更新，模型会收到 `unknown tool` 错误。

### 5.5 问题 3：MCP 工具调用的 hook 名称

- 配置：`session/new` 传 stdio MCP `{name:"probe", command:"<node绝对路径>", args:["<TMP>/scripts/mcp-server.mjs"], env:[]}`（本地测试 MCP 暴露 `tool_a`；对 `server/discover` 返回 `-32601`，随后完成 `initialize` → `notifications/initialized` → `tools/list` 握手）。agent 仍为 `w_read`（`[read_file]`）；挂 MCP 后请求工具表为 5 个：`call_mcp_tool, list_resources, manage_task, read_file, read_resource`。
- 伪造模型调用 `call_mcp_tool`，参数 `{"ServerName":"probe","ToolName":"tool_a","Arguments":{"value":"MCP_HELLO_Q3"}}`。
- 观察：
  - hook 收到的 `toolCall.name` 是 **`call_mcp_tool`**（未归一化为 `probe_tool_a` 或 `mcp_probe_tool_a`）；`toolCall.args` 为 `{"ServerName":"probe","ToolName":"tool_a","Arguments":{"value":"MCP_HELLO_Q3"}}`；`hookEventName:"PreToolUse"`。ACP `tool_call` 的 `name` 同样是 `call_mcp_tool`，`title:"MCP Tool tool_a"`。
  - hook allow：MCP 服务收到 `tools/call` `{name:"tool_a", arguments:{value:"MCP_HELLO_Q3"}}`；后端 `functionResponse` 为 `{"output":"TOOL_A_EXECUTED value=MCP_HELLO_Q3"}`，回合正常结束。
  - hook deny（reason `EXP2_MCP_HOOK_DENY`）：MCP 服务日志没有 `tools/call`（握手仍完成，但调用未发出）；后端 `functionResponse` 为 `{"error":"Encountered error in tool execution: tool call denied by pre-tool hook: EXP2_MCP_HOOK_DENY"}`；ACP `tool_call_update` `status:"failed"`、`rawOutput:"tool call denied by pre-tool hook: EXP2_MCP_HOOK_DENY"`。
- 结论：MCP 工具在 hook 中始终以 meta 工具名 `call_mcp_tool` 出现，服务名/工具名只在 `toolCall.args.ServerName` / `toolCall.args.ToolName` 中；hook deny 同样能在 `tools/call` 之前阻止。宿主若做按 MCP 工具细粒度授权，必须在 hook 内解析这两个字段；仅按 `toolCall.name` 白名单会把所有 MCP 调用视为同一工具。

### 5.6 问题 4：提问工具 `ask_question`

- 配置：agent `w_ask`：`tools: [ask_question]`，请求工具表为 `[ask_question, manage_task]`；伪造模型调用 `ask_question`，参数
  `{"questions":[{"question":"Which option should the probe choose?","options":["Alpha option","Beta option"],"is_multi_select":false}]}`；hook allow、带 `--dangerously-skip-permissions`。
- `initialize` 带 `clientCapabilities.elicitation.form = true`：
  - 客户端收到服务端请求（无 `session/request_permission`）：
    ```json
    {
      "method": "elicitation/create",
      "params": {
        "sessionId": "<uuid>",
        "toolCallId": "<uuid>",
        "mode": "form",
        "message": "The agent has a question.",
        "requestedSchema": {
          "type": "object",
          "properties": {
            "q1": {
              "type": "string",
              "title": "Which option should the probe choose?",
              "oneOf": [
                {"const": "1", "title": "Alpha option"},
                {"const": "2", "title": "Beta option"}
              ]
            },
            "q1_other": {
              "type": "string",
              "title": "Other",
              "description": "Optional free-form answer to: Which option should the probe choose?"
            }
          }
        }
      }
    }
    ```
  - 本轮客户端按探针默认回复 `{"action":"cancel"}`；agy 继续第二次主请求，`functionResponse` 为 `{"output":"A1: User Skipped"}`，回合 `stopReason=end_turn`。hook 也收到了 `PreToolUse`（`toolCall.name:"ask_question"`）。
- `initialize` 不带 elicitation（`clientCapabilities: {}`）：
  - 客户端没有收到 `elicitation/create`、`session/request_permission` 或任何服务端请求（`serverRequests` 为空）。
  - agy 不发起第二次模型请求，而是在本次 `session/prompt` 中直接发出 `agent_message_chunk` 文本
    `"\nWhich option should the probe choose?\n- [1] Alpha option\n- [2] Beta option\n"`；
    `tool_call_update` 停在 `status:"pending"`，`session/prompt` 返回 `stopReason=end_turn`。hook 仍触发了 `PreToolUse`。
- 结论：带 elicitation 能力时提问走 ACP `elicitation/create`（`mode:"form"`，多选题映射为 `oneOf` 的 `const:"1"/"2"`，另附 `q1_other` 自由输入字段）；不带 elicitation 时 agy 降级为普通文本消息输出问题并结束回合，不走权限请求，也不会等待客户端回复。

### 5.7 问题 5：自动压缩（`AGY_CLI_AUTO_COMPACT_OVERRIDE=95%`）

- 上下文上限与用量依据：所有会话的 ACP `usage_update` 均为 `size: 1048576`（1M）；伪造响应设置 `usageMetadata.promptTokenCount=1000000`、`candidatesTokenCount=10`、`totalTokenCount=1000010` 后，`usage_update.used` 变为 `1000010`（95% 阈值约 996147）。二进制内嵌 changelog 也印证 1.6.0 修复了 `agy acp` 忽略 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 的问题（按会话解析、保留既有 checkpoint 设置），支持 `800K`/`0.5M`/`80%` 等写法。
- 多轮场景：连续 6 个 prompt，正文回复第 4 个主请求返回 `usageMetadata` 高用量（`promptTokenCount=1000000`、`totalTokenCount=1000010`，其余主回复返回 2000/2010），观察是否出现大 checkpoint 请求；对压缩请求返回摘要文本 `COMPACT_SUMMARY_Q5B_1: short condensed summary`（`promptTokenCount=1200`、`totalTokenCount=1230`）。
- 默认 Agent（不带 `--agent`，15 工具，系统提示 14770 字符）与自定义 Agent（`--agent w_read`，`[manage_task, read_file]` 2 工具，系统提示 6703 字符）结果一致：

| 请求序号 | 触发时机 | 默认 Agent | 自定义 Agent |
| --- | --- | --- | --- |
| 0 | 标题 checkpoint | `checkpoint`，`gemini-3.5-flash-lite`，tools=0，system=624，contents 1 轮/330 字符 | 同左 |
| 4 | 第 4 轮主请求（高用量回复前） | `agent`，`gemini-4-neon-high`，tools=15，system=14770，contents 7 轮/14171 字符 | `custom_agent`，tools=2，system=6703，contents 7 轮/14171 字符 |
| 5 | 检测到 used=1000010 后、下一次主请求前 | **`checkpoint`**，`gemini-4-neon-high`，tools=15，system=14770，contents **9 轮/21827 字符**；最后一段 3931 字符，以 `You have been working on the task described above but have not yet completed\nit. Write a continuation summary...` 开头，要求写 continuation summary | **`checkpoint`**，`gemini-4-neon-high`，tools=2，system=6703，contents **9 轮/21827 字符**；同样以该摘要指令结尾 |
| 6 | 压缩后的下一主请求 | `agent`，`gemini-4-neon-high`，contents **1 轮/2362 字符**，以 `<CONTEXT_SUMMARY>` 开头，内含 `COMPACT_SUMMARY_Q5B_1` 标记与摘要 | `custom_agent`，tools=2，system=6703，contents **1 轮/2362 字符**，同样以 `<CONTEXT_SUMMARY>` 开头并包含摘要标记 |
| 7 | 再下一回合 | `agent`，contents 3 轮/6836 字符 | `custom_agent`，contents 3 轮/6836 字符 |

- 用量序列（两种 Agent 相同）：`0 → 2010 → 2010 → 2010 → 1000010 → 1230（压缩响应） → 2010 → 2010`；压缩后 `usage_update.used` 从 1000010 回落到 1230。
- 结论：**自定义 Agent 下 agy 的自动压缩仍然工作**。它在 `AGY_CLI_AUTO_COMPACT_OVERRIDE=95%` 下会在达到阈值后的下一回合前自动发起 `requestType: "checkpoint"` 的摘要请求，该请求保留当前自定义 Agent 的 `tools` 与系统提示（与标题生成 checkpoint 明显不同）；伪造摘要回复后，下一回合请求的 `contents` 从压缩前的 7 轮/14171 字符（摘要请求本身 9 轮/21827 字符）缩短为 1 轮/2362 字符的 `<CONTEXT_SUMMARY>`，随后再按轮次增长。ACP 未出现名为「压缩」的独立通知，仅见 `usage_update` 用量回落与后续内容变化；第一轮「自定义 Agent 不支持 `/compact`」的结论仍成立，但那是手动 slash command 路径，与自动压缩不是同一机制。

### 5.8 问题 6：回退与异常

1. **`--agent` 指向不存在的 agent**：
   - 不创建 `no_such_agent_q6.md`，直接以 `--agent no_such_agent_q6` 启动。
   - `session/new` 成功返回 `sessionId`；prompt 正常结束 `stopReason=end_turn`；模型请求 `requestType:"agent"`、tools 15 个默认全集、系统提示 14770 字符（回到默认 Agent）。
   - stderr 为空；ACP 响应/通知里无报错；`--log-file` 出现精确告警（时间戳/PID 前缀略）：
     `W... session_handlers.go:157] Agent "no_such_agent_q6" not found, falling back to default`
   - 结论：回退只体现在日志文件里，`session/new` 不失败、工具表变成默认全集；宿主必须读 `--log-file`（或自行校验实际工具表和请求 `requestType`/`tools`）才能检测回退。
2. **agents `tools` 写不存在的工具名**：
   - `w_bad.md` 写 `tools: [read_file, no_such_tool_q6]`。
   - `session/new` 成功返回 `sessionId`；随后 `session/prompt` 在约 **42 ms** 内返回 `{"stopReason":"end_turn"}`，**既不卡住也不报 ACP 错误**；没有主 generateContent 请求（requestCount=1，仅标题 checkpoint），也没有 `agent_message_chunk`；stderr 为空。
   - `--log-file` 记录两条错误（时间戳/PID 前缀略）：
     `E... errorreport.go:271] failed to construct executor: failed to resolve components: unknown component: tool "no_such_tool_q6" not found in registry`
     `E... errorreport.go:271] failed to resolve components: unknown component: tool "no_such_tool_q6" not found in registry`
   - 结论：不是 `session/new` 失败，也不是 prompt 挂起超时，而是 prompt 立即返回 `end_turn` 空回合；错误只在日志中。宿主需在创建会话前校验工具名，或检查回合没有模型输出/日志错误。
3. **创建会话后删除 agent 文件，再 `session/load`**：
   - 用 `w_del.md`（`tools: [read_file]`）建会话并完成一轮，随后删除 `<TMP>\gemini\config\agents\w_del.md`；新进程不带 `--agent` 调用 `session/load` 成功（返回 sessionId/models/modes/configOptions 等），prompt 返回 `end_turn`。
   - 恢复后的请求为 `requestType:"custom_agent"`、tools `[manage_task, read_file]`（2 个）、系统提示 6702 字符、`contentsTurns:4`（包含回放历史）；stderr 与 log 无 agent/load 错误（仅 settings 缺失的普通启动日志）。
   - 结论：删除文件后 `session/load` 仍成功，沿用会话内保存的旧白名单，不回退默认集、不报错。
4. **agent 文件名不变、修改白名单后再 `session/load`**：
   - 用 `w_mut.md`（`tools: [read_file]`）建会话后，把同一文件改为 `tools: [read_file, run_command, write_file]`；新进程不带 `--agent` 调用 `session/load` 成功。
   - 恢复后的请求仍为 `requestType:"custom_agent"`、tools `[manage_task, read_file]`（2 个，旧白名单）、系统提示 6702 字符、`contentsTurns:4`；没有使用新的 `run_command/write_file`，也没有报错。
   - 结论：会话创建时把 Agent 配置快照随会话保存；之后修改同名 agent 文件不会改变已有会话的工具表。结合第一轮「恢复时 `--agent` 被忽略」：恢复既不能用 `--agent` 收紧，也不能靠改/删 agent 文件调整已有会话，必须新建会话或在恢复后校验实际工具表。

### 5.9 探针更新、PID 与清理

- `agy-acp-probe.mjs` 已新增可选伪造模式 `--fake-text <text>` / `--fake-script <file>`（详见 5.2 与脚本顶部注释）；未指定时保持原抓包行为（generateContent 返回 499、跳过 checkpoint 捕获首个主请求、输出原摘要字段）。`node --check` 通过；本轮实测：
  - `--fake-text`：ACP 收到 `agent_message_chunk` 文本 `PROBE_FAKE_TEXT_OK`，`promptResult.ok=true`、`stopReason:"end_turn"`；请求摘要包含标题 checkpoint 与主请求。
  - `--fake-script`（functionCall `read_file` + 文本）：共 3 个请求（标题 checkpoint、functionCall、带 functionResponse 的收尾请求），ACP 文本 `PROBE_SCRIPT_DONE`，`stopReason:"end_turn"`。
  - 默认抓包模式：仍正常捕获首个主请求（`requestType:"custom_agent"`、tools 2、systemPrompt 6728）并返回摘要。
- 本轮启动的 agy 进程共 **27 个**（含 24 个临时 harness 进程与 3 个探针验证进程；PID 均记录于临时 `pids.jsonl` 或 `<app-data-dir>/log/acp-server-*-<pid>.log` 文件名），全部由各轮 harness / 探针通过 `taskkill /PID <pid> /T /F` 结束；结束 PID 清单（去重排序）：
  `2456,11936,13412,14740,17360,21628,26164,26996,28420,30564,31252,33576,36760,38260,43920,54584,57684,58612,65660,66488,69212,69412,74940,77900,77928,81176,81656`
  hook/MCP 等子进程作为 agy 进程树后代随 `/T` 一并结束；复核无命令行引用临时目录的残留进程。用户既存 agy 进程 PID `13404` 未触碰。
- 临时目录删除前检查：无 junction / reparse point（`reparse_count=0`），无本轮残留进程；已递归删除并确认 `exists_after=false`，`%TEMP%` 下无 `cosyee-agy-exp2-*` 残留目录。

### 5.10 `ask_question` elicitation 回答形式补测

> 目的：确认 `elicitation/create`（`mode:"form"`）在不同客户端回答下的处理及模型下一请求中 `functionResponse.response` 原文；真实模型回合数为 0。方法同第二轮：独立临时目录 `%TEMP%\cosyee-agy-exp3-<随机>`，仅复制账号 `526d842ed6` 的令牌到临时目录；所有 agy 仅以 `agy.exe acp --gemini-dir <TMP>\gemini --app-data-dir acct --disable-telemetry ...` 启动，子进程 `USERPROFILE/HOME/APPDATA/LOCALAPPDATA/TEMP/TMP` 全部指向临时目录，清 `CLAUDECODE/CLAUDE_CODE_*/COSYEE_*/AGY_CLI_*` 等变量；全部 `generateContent` 请求由探针本地伪造，不访问真实模型。未触碰用户既存 agy PID `13404`。

- 运行配置：`initialize` 带 `clientCapabilities.elicitation.form=true`；agent `w_ask`（`tools: [ask_question]`）；prompt 为 `Answer the question.`；伪造脚本先返回 `ask_question` 的 `functionCall`，再在带 `functionResponse` 的后续请求返回 `CASE_DONE`（每例共 3 个本地伪造请求：标题 checkpoint、`ask_question`、收尾文本）。
- 单题参数（第 1–5 项及 cancel 对照）：`{"questions":[{"question":"Which option should the probe choose?","options":["Alpha option","Beta option"],"is_multi_select":false}]}`；两题场景（第 6 项）为上述问题加 `"Which second option should the probe choose?"`/`["Gamma option","Delta option"]`。
- 单题 `elicitation/create`：`mode:"form"`、`message:"The agent has a question."`、`schemaPropertyKeys:["q1","q1_other"]`；`q1` 为 `{"type":"string","title":"Which option should the probe choose?","oneOf":[{"const":"1","title":"Alpha option"},{"const":"2","title":"Beta option"}]}`；`q1_other` 为 `{"type":"string","title":"Other","description":"Optional free-form answer to: Which option should the probe choose?"}`。服务端请求含 `sessionId`、`toolCallId`，均无 `session/request_permission`。
- 两题 `elicitation/create`（第 6 项）：`message:"The agent has 2 questions."`（26 字符），`requestedSchema.properties` 的键及顺序为 **`q1, q1_other, q2, q2_other`**；`q2` 的 `title` 为第二问文案，其 `oneOf` 的 **`const` 重新从 `"1"`/`"2"` 开始**（分别对应 `Gamma option`/`Delta option`，不是 `"3"`/`"4"`），`q2_other` 的 description 指向第二问。
- 结果（每行均为独立一次 agy 运行；`functionResponse.response` 为模型下一次请求中的原文 JSON，`\n` 表示实际换行）：

| 用例 | 客户端回答 | `functionResponse.response` 原文 | ACP `tool_call_update` 最终状态 | 是否报错 |
| --- | --- | --- | --- | --- |
| 1 | `{"action":"accept","content":{"q1":"1"}}` | `{"output":"A1: Alpha option"}` | `completed` | 无 |
| 2 | `{"action":"accept","content":{"q1_other":"自由文本ABC"}}` | `{"output":"A1: 自由文本ABC"}` | `completed` | 无 |
| 3 | `{"action":"accept","content":{"q1":"2","q1_other":"补充DEF"}}` | `{"output":"A1: Beta option, 补充DEF"}` | `completed` | 无 |
| 4 | `{"action":"accept","content":{"q1":"自由文本GHI"}}` | `{"output":"A1: User Skipped"}` | `completed` | 无 |
| 5 | `{"action":"decline"}` | `{"output":"A1: User Skipped"}` | `completed` | 无 |
| 5 对照 | `{"action":"cancel"}` | `{"output":"A1: User Skipped"}` | `completed` | 无 |
| 6（两题，只答第一题） | `{"action":"accept","content":{"q1":"1"}}` | `{"output":"A1: Alpha option\nA2: User Skipped"}` | `completed` | 无 |

- ACP 状态与错误汇总：7 次运行中 `session/update` 均依次出现 `tool_call`（`title:"Run ask_question"`、`status:"in_progress"`）→ `tool_call_update`（`status:"pending"`）→ `tool_call_update`（`status:"in_progress"`）→ `tool_call_update`（`status:"completed"`）；没有 `failed`、没有 `rawOutput`、没有 `session/request_permission`，`session/prompt` 均返回 `stopReason:"end_turn"`、`promptResult.ok=true`，`agentMessageText:"CASE_DONE"`。探针 stderr 仅写入输出路径的一行，agy 日志无 ask_question/elicitation/functionResponse 相关错误（仅与第二轮相同的未登录 Antigravity/settings 缺失等启动告警）。
- 关键差异与结论：
  - **自由文本只放 `qi_other` 可行**：第 2 项只传 `q1_other` 时输出 `A1: 自由文本ABC`，不会出现 `User Skipped`，也没有要求必须同时提供 `q1`；第 3 项同时提供选项和自由文本时输出 `A1: Beta option, 补充DEF`（选项标题与自由文本用逗号+空格拼接）。
  - **不要将自由文本放进 `qi`**：第 4 项虽然 `action:"accept"` 且 `q1` 为非空字符串 `自由文本GHI`，但它不是 `oneOf` 的 `const` 值，agy 静默忽略并输出 `A1: User Skipped`，没有报错；任意文本必须走 `qi_other`。
  - **`decline` 与 `cancel` 在本次观察中无区别**：两者均返回 `{"output":"A1: User Skipped"}`，tool_call 均最终 `completed`，无错误。
  - **两题字段是 `q1/q1_other/q2/q2_other`**（按此顺序，`qi` 对应第 i 题）；只答第一题时输出按题号逐行显示，未答的第 2 题显示为 `A2: User Skipped`。每题的选项编号 `const` 独立从 `"1"` 开始。
  - **推荐回答形式**：单选题选选项用 `{"action":"accept","content":{"q1":"1"}}`（值必须是该题 schema 的 `const` 字符串；输出会替换为选项 `title`）；填自定义文本用 `{"action":"accept","content":{"q1_other":"..."}}`；两者都填用 `{"action":"accept","content":{"q1":"2","q1_other":"..."}}`。多题（多个 `questions`）按 `qi`/`qi_other` 分别传键，可只传已回答的键，未传的题自动显示 `Ai: User Skipped`；跳过整题用 `{"action":"cancel"}` 或 `{"action":"decline"}`。不要在 `qi` 中传自由文本，否则会被静默视为未回答。
- 探针改动（向后兼容）：`agy-acp-probe.mjs` 新增 `--elicitation-response <file>`（`--elicitation` 时自定义 `elicitation/create` 响应，默认仍为 `{"action":"cancel"}`）与 `--record-details`（仅在 fake 模式额外记录完整 elicitation `message`/`requestedSchema`、`toolCallUpdates`、`functionResponses`），并在摘要中增加 `agyPid`；未传新参数时原行为不变，默认抓包/伪造输出字段仅多 `agyPid`。`node --check` 通过。
- 快照对比（运行前后）：`%USERPROFILE%\.gemini` 基线 12588 项/158 reparse，结束 12588 项/158 reparse，新增 0、删除 0、变更 0；`%USERPROFILE%\.cosyee\agy-accounts\526d842ed6` 基线 280 项，结束 280 项，新增 0、删除 0、变更 0；原令牌文件大小 582、mtime 与 sha256 未变。
- PID 与清理：本轮启动 7 个 agy 进程（`case1=70376`、`case2=66704`、`case3=74224`、`case4=49872`、`case5-decline=63496`、`case5-cancel=60696`、`case6=35324`），均已被探针结束；复核 7 个 PID 均不存在、无命令行引用临时目录的残留进程，用户既存 agy PID `13404` 仍在运行且未触碰。临时目录删除前确认无 junction/reparse point（`reparse_count=0`），已删除并确认 `exists_after=false`，`%TEMP%` 下无 `cosyee-agy-exp3-*` 残留。
