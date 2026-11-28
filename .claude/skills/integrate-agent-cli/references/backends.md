# 后端档案

每接入或探测一个后端，就在这里补一节，作为下次接入的对照。具体字段见 `probe.md` 第 6 节的模板。

### Claude Code（`claude`）— 已接入
- 协议：`claude -p --output-format stream-json --verbose --include-partial-messages`，stdin 传 prompt，续聊用 `--resume`。
- 进程：每次委派 spawn 一个短进程。收到 `result` 后由 `armResultGrace` 兜底强杀。
- 关键文件：`delegate/claudeBackend.ts`（`ClaudeStreamTranslator` 负责把事件翻成 ACP update）、`usage/claudeUsage.ts`。
- 用量：stream-json 和 `~/.claude-subagents/<acct>/projects/...jsonl` 的结构相同；窗口取 `result.modelUsage[model].contextWindow`；按 `message.id` 去重。
- 账号：和主会话共用凭据目录（`CLAUDE_SECURESTORAGE_CONFIG_DIR`），不复制 refresh token。
- 模型：写死在 `PRIMARY_MODELS`（opus/sonnet/fable/haiku）。

### Antigravity（`agy`）— 已接入
- 协议：ACP，启动命令 `agy acp --dangerously-skip-permissions`，按行 JSON-RPC。
- 进程：`AcpPool` 常驻进程池，按「可执行文件 + 账号 + cwd」分桶，一个进程同时跑多个会话。
- 系统提示词：通过 `_meta.antigravity.systemPrompt.append` 注入。冷启动时遇到 `plan model not specified`，要先 close 再 load 重试。
- 模型：由 `session/new` 返回 `models.availableModels`，`models.ts` 按 `-low/-medium/...` 后缀分组。
- 用量：`usage_update {used,size}` 每次请求一条，只有总量；`PromptResponse.usage` 是本轮合计，output 已包含 thought。先按比例估算分摊，再用相同 id 重发修正。
- 账号：隔离参数 `--gemini-dir` + `--app-data-dir`，并设 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`；以令牌文件 `antigravity-oauth-token` 是否存在判断登录态；额度优先从存活进程的 language server 读取。
- 提交：`070367d`、`24bc108`、`74d89dd`、`12ce625`。

### Codex（`codex`）— 已接入（最完整的范例）
- 协议：Codex app-server v2，启动命令 `codex app-server --listen stdio://`；传输层是 `jsonRpc.ts`。
- 进程：`CodexPool` 常驻进程池，一个进程同时跑多个线程；看门狗；崩溃后 `thread/resume` 重试一次；取消走 `turn/interrupt`，宽限期过后标记 draining。
- 沙箱：`thread/start`/`thread/resume` 一律只读，每轮用 `turn/start.sandboxPolicy` 覆盖真实权限；用 `DELEGATE_FEATURE_ARGS` 禁掉多代理和 computer_use。
- 模型：通过 `model/list` RPC 分页拉取。
- 用量：`thread/tokenUsage/updated` 每次请求一条，`last` 是本次、`total` 是累计；input 已包含 cached，output 已包含 reasoning；窗口取 `modelContextWindow`。
- 账号：隔离用 `CODEX_HOME`，并加 `-c cli_auth_credentials_store="file"`；支持 OAuth、设备码、API Key 三种登录；额度用 `account/rateLimits/read`，`resetsAt` 是秒级时间戳。
- 组件：`codexCli.ts` 用 npm 绝对路径升级，升级后调用 `retireAll()`。
- 提交：`57393d3`（完整接入）、`d69e8c8`。

### CodeBuddy Code（`codebuddy`，暂定 id）— 探测中（2026-11-28）
- 包：`@tencent-ai/codebuddy-code`，bin 为 `codebuddy`、`cbc`（还有 `codebuddy-code`）。本机测试版本 2.184.0，npm 最新 2.187.0。自带 `codebuddy update` 和 `install` 子命令。
- **隔离：`CODEBUDDY_CONFIG_DIR` 已实测生效**。指向空目录后，CLI 会在里面建 `channels/`、`local_storage/`、`logs/`、`projects/`、`sessions/` 等。凭据会不会进钥匙串还没确认：包里引用了 keytar，另外有 `CODEBUDDY_CREDENTIALS_IN_MEMORY`。
  - 需要从宿主环境剥离的变量（候选）：`CODEBUDDY_API_KEY`、`CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_HOME`、`CODEBUDDY_CONFIG_DIR`、`CODEBUDDY_AUTH_SNAPSHOT_PATH`。
- **登录**：
  - 没有 `login` 子命令，TUI 里用 `/login`。
  - ACP `initialize` 返回的 `authMethods` 有：`iOA`、`external`（Google/Github）、`internal`（微信）、`selfhosted`（企业域名）。要走 ACP 的 `authenticate` 驱动登录，**返回什么还没测**（url？本地回调？自动弹浏览器？）。
  - 另外支持 `CODEBUDDY_API_KEY` 环境变量。
- **登录态探测**：ACP `session/new` 在未登录时返回 `{code:-32000, message:"Authentication required", data:{category:"auth"}}`，不调用模型。`-p` 模式下未登录时返回 assistant 文本 "Authentication required…"，同时 `result.subtype=error_during_execution`、`is_error:true`。
- **无头协议**有三种：
  1. 类 Claude 的 stream-json：`-p --output-format stream-json [--input-format stream-json] [--include-partial-messages]`；
  2. ACP：`--acp`（stdio）或 `--acp-transport streamable-http`；`agentCapabilities` 里有 `loadSession`、`delegateToolsSupport`、`metaPromptSupport`；
  3. `--serve`：HTTP REST 加基于 SSE 的 ACP。
- **关键参数**和 Claude Code 基本同名：`-y`（注意 HIGH/CRITICAL 级别仍会询问）、`--permission-mode`（含 plan、dontAsk）、`--model`、`--effort`（minimal 到 max）、`--append-system-prompt`、`--resume`、`--session-id`、`--mcp-config`、`--strict-mcp-config`、`--tools`、`--disallowedTools`、`--max-turns`、`--setting-sources`、`--no-session-persistence`、`--subagent-permission-mode`。
- **模型**：`--help` 里列出了 auto、hy3、deepseek、gpt、gemini、glm、kimi 等。ACP 的 `session/new` 是否返回可选模型，需要登录后再测。
- **stream-json 和 Claude Code 的差异**：
  - 多了 `system/status` 和 `system/usage_update`；
  - 每帧带 `_meta`（`conversationRequestId`、`turnUsage`），还有 `_requestId`、`__timestamp`；
  - `init` 里有 `apiKeySource`；
  - `result.modelUsage[model].contextWindow` 有值。
- **用量**：`usage_update` 和 `result.usage` 不能相加；计费单位是 credits，不写进 `total_cost_usd`。
- **子代理**：工具列表里有 `Agent`、`Team*`、`A2A*`、`Workflow`、`*Colleague*` 等，委派时要禁掉。
- **初步路线**：ACP 常驻。理由是登录（`authenticate`）、登录态（`session/new` 的 auth 错误）、续聊（`loadSession`）、委派可以共用一个协议，对应 agy 的路线，需要先把 `acp.ts` 里写死的 agy 细节抽成配置项。备选是 stream-json 跑委派、ACP 只管账号。
- **待测**：`authenticate` 的交互方式、凭据文件的名字和是否进钥匙串、ACP 的模型列表和用量字段、额度或 credits 查询接口、`-y` 下高危命令的行为。
