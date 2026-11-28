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

### CodeBuddy Code（`codebuddy`，暂定 id）— 探测中
- 包：`@tencent-ai/codebuddy-code`，bin 为 `codebuddy` 或 `cbc`。本机测试版本 2.184.0，npm 最新版 2.187.0（2026-11-28）。
- 无头协议有三种：
  1. 类 Claude 的 stream-json：`-p --output-format stream-json [--input-format stream-json] [--include-partial-messages]`，帧结构和 Claude Code 一致。
  2. ACP：`--acp`（stdio）或 `--acp-transport streamable-http`。
  3. HTTP：`--serve`，提供 REST 和基于 SSE 的 ACP。
- 关键参数与 Claude Code 基本同名：`-y/--dangerously-skip-permissions`（注意 HIGH/CRITICAL 级别仍会询问）、`--permission-mode`（acceptEdits/bypassPermissions/default/plan/dontAsk/auto）、`--model`、`--effort`（minimal 到 max）、`--append-system-prompt`、`--resume`、`--session-id`、`--mcp-config`、`--strict-mcp-config`、`--tools`、`--disallowedTools`、`--max-turns`、`--setting-sources`、`--no-session-persistence`。还有 `--subagent-permission-mode`。
- 模型：`--help` 里列出了 auto、hy3、deepseek、gpt、gemini、glm、kimi 等，没有找到 RPC 可以拉取模型列表。
- 帧与 Claude Code 的差异：
  - 多了 `system/status` 和 `system/usage_update`；
  - 每帧都带 `_meta`（`codebuddy.ai/conversationRequestId`、`turnUsage`）和 `_requestId`、`__timestamp`；
  - `init` 带 `apiKeySource`；
  - `result.modelUsage[model].contextWindow` 有值；
  - 认证失败时不报协议错误，而是以 assistant 文本形式返回 "Authentication required…"，同时 `result.subtype = error_during_execution`、`is_error: true`。
- 用量：`usage_update` 和 `result.usage` 不能相加；计费单位是 credits，不写进 `total_cost_usd`。
- 子代理：工具列表里有 `Agent`、`Team*`、`A2A*`、`Workflow` 等，委派时需要通过 `--disallowedTools` 或 `--tools` 禁掉。
- 配置目录：`~/.codebuddy`。能否通过环境变量隔离多账号，待查（文档有「环境变量」一页）。
- 推荐模板：`claudeBackend.ts`（stream-json）。先做最小接入。
