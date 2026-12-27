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
- 沙箱：`thread/start`/`thread/resume` 一律只读（只为不让它把 cwd 写进 config.toml 信任列表），每轮用 `turn/start.sandboxPolicy` 覆盖为 `dangerFullAccess`（只读也一样），审批一律放行；用 `DELEGATE_FEATURE_ARGS` 禁掉 computer_use 等功能，多代理由 `codexNativeSubagentArgs` 按版本禁用。
- 模型：通过 `model/list` RPC 分页拉取。
- 用量：`thread/tokenUsage/updated` 每次请求一条，`last` 是本次、`total` 是累计；input 已包含 cached，output 已包含 reasoning；窗口取 `modelContextWindow`。
- 账号：隔离用 `CODEX_HOME`，并加 `-c cli_auth_credentials_store="file"`；支持 OAuth、设备码、API Key 三种登录；额度用 `account/rateLimits/read`，`resetsAt` 是秒级时间戳。
- 组件：`codexCli.ts` 用 npm 绝对路径升级，升级后调用 `retireAll()`。
- 提交：`57393d3`（完整接入）、`d69e8c8`。

### CodeBuddy Code（`codebuddy`）— 已接入（2026-11-28，CLI 2.187.0）
- 包：`@tencent-ai/codebuddy-code`，bin 为 `codebuddy` / `cbc` / `codebuddy-code`。入口是 node 脚本，`codebuddySpawnSpec` 用 node 直接跑，不经过 `.cmd` 垫片。
- 协议：ACP，启动命令 `codebuddy --acp`。复用通用 `AcpPool` 加 `codebuddyAcpFlavor`（`delegate/codebuddyAcp.ts`）。agy 也已经改成 `agyAcpFlavor`，新的 ACP 类 CLI 照这两个写一个 flavor 即可。
- **账号隔离（关键）**：
  - 凭据**不在** `CODEBUDDY_CONFIG_DIR` 里，而是按 `os.homedir()` 定位：`<home>/AppData/Local/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`（macOS 在 `~/Library/Application Support/…`，Linux 在 `~/.local/share/…`）。
  - 所以要把每个账号目录当作假 home：Windows 设 `USERPROFILE`，其它平台设 `HOME`，并用 `GIT_CONFIG_GLOBAL` 指回真实的 gitconfig；同时设 `CODEBUDDY_CONFIG_DIR=<acct>/.codebuddy`。
  - 剥离的变量：`CODEBUDDY_API_KEY`、`_AUTH_TOKEN`、`_HOME`、`_CONFIG_DIR`、`_AUTH_SNAPSHOT_PATH`、`_CREDENTIALS_IN_MEMORY`、`_BASE_URL`、`_INTERNET_ENVIRONMENT`。
  - 退出登录时 CLI 不删凭据，而是写 `.logged-out` 和 `.logout-origin.json` 两个标记；判断登录态时要检查它们。
- **登录**：
  - `importLocal`：复制本机凭据文件，只读不改。两边共用同一个登录会话，refresh token 轮换可能让一方失效。
  - `browser`：在**全新空目录**里起进程，调 `authenticate {methodId:'internal'}`。登录链接通过 `_codebuddy.ai/authUrl` 通知给出，请求会一直挂到网页登录完成。
  - **对已登录的 home 调 `authenticate` 会先把它登出。**
- **登录态与资料**：
  - 登录态只看凭据文件：没有登出标记、有 accessToken、refresh 未过期。
  - 昵称和账号类型只读 `account.uid/nickname/type`，令牌和手机号绝不读出。
  - 后台用 `_codebuddy.ai/getUserInfo` 确认登录（不调用模型）。判重用 uid 的 sha256。
- **权限**：
  - `bypassPermissions` 对高危命令仍会请求权限，要用 `session/set_mode fullAccess` 才完全不问。
  - 一律 `fullAccess`、`request_permission` 全部放行，只读只靠提示词。以前只读用 `plan` + 拒绝权限，并行工具里一个被拒就会让 CLI 吞掉本轮结果、进程从此卡死（见 pitfalls 12a / 12c）。
- **工具事件**：参数流式补齐，第一帧 `rawInput` 为空；工具名在 `_meta["codebuddy.ai/toolName"]`，输出在 `rawOutput.text`（见 pitfalls 12b）。
- **禁用工具**：ACP 模式下 `--disallowedTools` 不生效。改为写 `<acct>/.codebuddy/settings.json` 的 `permissions.deny`，禁掉 Agent、Team*、A2A*、Workflow 等。
- **系统提示词**：`session/new` 的 `systemPrompt` 和 `_meta` 都会被忽略，只能拼在新会话第一条 prompt 前面（`preparePromptText`）。
- **模型和强度**：
  - 模型从 `session/new` 返回的 `models.availableModels` 读取，实测 17 个，含免费的 `hy4flash-free`；用 `session/set_model` 切换。
  - 强度用 `session/set_config_option configId=thought_level`，取值来自模型 `_meta.effortOptions`。
- **用量**：
  - `session/prompt` 的响应里**没有 usage**。
  - 只能从 `usage_update` 帧的 `_meta.usage` 读取（OpenAI 形状，`prompt_tokens` 已含 cached），按 `_meta["codebuddy.ai/messageId"]` 去重。
  - 窗口取 `size`（如 960000）。
  - 点 id 为 `codebuddy:<sessionId>:<messageId>`。
- **额度**：ACP 本身没有查询接口，但 WorkBuddy 积分接口 `POST https://www.workbuddy.cn/billing/meter/get-user-resource-summary` 可用（`server/src/checkin/client.ts` 的 `fetchWorkbuddyBalance`，解析 `TotalCredits` 与 `CreditGroups`；积分按 ¥0.05/积分折算，`CODEBUDDY_CNY_PER_CREDIT`）。签到服务缓存余额快照，账号列表请求时按账号 5 分钟节流后台刷新，账号条目 `credits` 字段携带，界面显示各积分类别进度条。`_meta.usage.quota {model, percent, reset_at}` 仍会被记作「最近一次观测」（只放内存，`quota` 字段），接在积分行之后。
- **取消**：取消后立刻在同一会话上 prompt 会直接返回 `cancelled`，约 3 秒后才恢复。flavor 设了 `cancelSettleMs: 3000`，另外还有一次 close + load 重试兜底。
- 测试：`server/src/codebuddy.test.ts`（单测）；`server/src/codebuddyLive.test.ts`（真机测试，需 `COSYEE_CODEBUDDY_LIVE=1`，在临时账号目录里复制本机登录后跑免费模型）。

### DeepSeek Harness（`dsh`）— 已接入（2026-11-28，0.2.2-rc.5）
- 名字：用户口中的「DeepSeek Honeycomb / DSH」实际产品名是 **DeepSeek Harness**，npm 包 `@deepseek-ai/dsh`，bin 为 `dsh`。入口是 node 脚本 `lib/bin.js`，`spawnCommand` 用 node 直接跑。
  - **需要 node ≥ 24.9**：`dshNodeError` 检查版本，不够就给出明确的不可用原因。
  - npm 的 `latest` tag 本身就是预发布版（`0.2.2-rc.5`），版本比较要支持 semver 预发布段（`dshCli.ts` 的 `compareDshVersion`）。
- 协议：ACP，启动命令 `node lib/bin.js --profile acp --patch <DSH_HOME>/cosyee.patch.yml`。复用 `AcpPool`，flavor 是 `dshAcpFlavor`（`delegate/dshAcp.ts`）。
- **账号隔离**：`DSH_HOME=<cosyee>/dsh-accounts/<id>`（凭据 `.credentials.yaml`、profiles、sessions 都在里面），`DSH_AGENTS_HOME` 也指进去（不读用户的 `~/.agents`）。`DSH_TELEMETRY_DISABLED=1`。剥离宿主的 `DSH_*`、`DEEPSEEK_*`、`CLAUDE_CODE_*` 和 Cosyee 内部变量。
- **插件覆盖层**：`--patch` 指向的 YAML（`dshPatch.ts`）按插件 id 禁用：子代理 / 团队 / 工作流、`session-log-deepseek`（会把会话上传到 DeepSeek）、otel、goal（含 `tool-goal`）、plan-mode、user-questions。自定义 Base URL 写进 `llm-deepseek` 条目的 `config.baseURL`。
- **登录**（`accounts/dsh.ts`）：
  - `account`：DeepSeek 开放平台 OAuth PKCE，和 dsh 自己的 `/login` 同一套接口：`POST platform.deepseek.com/auth-api/v0/dsh/auth_init`（`redirect_uri` 是 Cosyee 起的 `http://127.0.0.1:<port>/oauth/callback`）→ 浏览器授权 → 回调带 code → `auth_exchange` 换令牌，按 dsh 格式写 `.credentials.yaml`；取消 / 超时调 `auth_cancel`。
  - `apiKey`：DeepSeek API Key，可选自定义 Base URL（兼容 Anthropic Messages 的中转）。官方地址先 `GET api.deepseek.com/user/balance` 验证；自定义地址不验证、不查余额。界面默认推荐 API Key（远程连接时 127.0.0.1 回调走不通）。
- **登录态与余额**：凭据文件里有令牌或 key 即视为已登录；后台用 `users/current` + `get_user_summary`（平台账号）或 `/user/balance`（API Key）确认并读余额，都不调用模型。平台接口请求头 `x-dsh-auth-token`，业务码 40003 或 HTTP 401 = 凭据失效。判重用平台用户 id 或 key（+Base URL）的 sha256，state.json 只存哈希。
- **权限**：权限模式只能用环境变量 `DSH_PERMISSION_MODE` 设，一律 `danger-full-access`，不分只读 / 可写进程。
- **系统提示词**：没有参数，新会话第一条 prompt 前拼 `DELEGATE_ROLE_INSTRUCTIONS` 和智能体正文。
- **模型和强度**：`session/new` / `session/resume` 返回 `configOptions`；模型值是 JSON 元组字符串，如 `'["deepseek-official","deepseek-v4-flash"]'`（路由组 + 模型），用 `session/set_config_option` 设；强度选项 `reasoning_effort`（none/low/high/max）。可选模型来自 dsh 自己请求 Base URL 源站的 `/models`，加上内置目录过滤。
- **续聊**：`session/resume`（flavor 的 `loadSessionMethod`）。
- **用量**：`usage_update {used,size}` 只有上下文占用估算 → 先出估算点；prompt 返回后 `settle()` 读 `$DSH_HOME/sessions/<cwd 编码>/<sid>/session.v4.jsonl.zstd`（多帧 zstd）里 `assistant/message` 的 `usage` 出精确点，同 id 覆盖。点 id 为 `dsh:<messageId>`。
- **额度**：平台账号和官方 API Key 有余额（普通钱包和赠送钱包按币种合并显示）；自定义 Base URL 无。
- 测试：`server/src/dsh.test.ts`（单测，含假平台 fetch 的整套登录流程）；`server/src/dshLive.test.ts`（`COSYEE_DSH_LIVE=1`，配 `COSYEE_DSH_LIVE_KEY` 走官方 API，或 `COSYEE_DSH_LIVE_BASE_URL` 指向本机 Anthropic SSE 假服务）。

### Pi Agent（`pi`）— 已接入（2026-11-28）
- 包：`@earendil-works/pi-coding-agent`，bin 为 `pi`。接入时本机 1.4.0，npm 最新 1.7.0。Windows 上 npm 只放 `.cmd`/`.ps1`/sh 垫片，`delegate/pi.ts` 解析到 `dist/bundle/cli.js`，用 `process.execPath` 直接跑（不经 cmd.exe）。
- 协议：`pi --mode rpc`，stdin 写 JSON 行命令（`prompt`、`abort`、`get_state`、`get_available_models`），stdout 读 JSON 行（命令响应和事件）。
- 进程：**每次委派一个短进程**（启动约 0.3 秒，不需要常驻池），跑完杀进程树。不要靠关 stdin 让它退出：Windows 上偶尔会崩溃退出。读模型列表也起一个短进程。
- 结束判定：等 `agent_settled` 事件（不是 `agent_end`）；取消发 `{type:'abort'}`，等 `agent_settled`，超时再杀。
- **隔离**：`PI_CODING_AGENT_DIR=<cosyee>/pi-accounts/<acct>/`，里面放 `auth.json`、`models.json`、`settings.json`、`sessions/`。Pi 会优先读环境里的各家 Key（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`…）和 `PI_*`，`accounts/pi-env.ts` 按前缀一律剥掉。
- **一个账号 = 一个提供方的凭据**。三种添加方式：
  - oauth：Pi 没有无头 `login` 子命令，TUI 的 `/login` 不好驱动。改为用 `node --input-type=module -e <piLoginHelper 源码>` 直接调用 Pi 包里 pi-ai 的提供方登录模块，把登录链接、设备码、需要回答的问题（选择题、粘贴授权码）用 JSON 行交给 Cosyee；令牌只写进 `auth.json`（原子写、0600），不经 stdout。
  - apiKey：Key 直接写进账号目录的 `auth.json`（不进命令行、不进日志、不进 state.json）。
  - custom：OpenAI 兼容的自定义接口。地址写 `models.json`（提供方名 `cosyee-custom`），Key 写 `auth.json`；模型列表用用户填的，或 `GET <base>/models`。
- 登录态：`auth.json` 里有这个提供方的凭据，并且最近一次运行没有报认证失败。Pi 自己会刷新 OAuth 令牌。判重只存哈希。
- 额度：**无额度接口**（界面显示「按量计费（无额度接口）」或订阅说明，账本没有快照采集）。
- 委派参数：
  - 模型：`--provider <p> --model <m>`。**`--provider` 必须和 `--model` 一起给**，单独给 `--provider` 会直接报错退出；路线里的模型不在这个账号的提供方下时，回退到提供方当前模型或列表第一个。
  - 思考强度：`--thinking off|minimal|low|medium|high|xhigh|max`，按模型的 `thinkingLevelMap` 落到它支持的最近一档；模型不支持选强度时不传。
  - 工具一律 `--tools read,grep,find,ls,bash,edit,write`（Windows 再加 `powershell`），只读不缩减工具。
  - 系统提示词：写进账号目录里的文件，用 `--append-system-prompt <文件>`，续聊时再传同一个文件。
  - 续聊：`--session-dir <账号>/sessions --session-id <uuid>`，同一个 id 续上。
  - 禁子代理：Pi 没有内置子代理，扩展是唯一来源：`--no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp --no-approve`；保留 AGENTS.md/CLAUDE.md。
- 用量：每条 `message_end`（role=assistant）带这次请求的 usage。Pi 已把各家口径归一：`input` 是未缓存输入，`cacheRead`/`cacheWrite` 分开，`output` 已含推理。窗口取 `get_state` 的 `contextWindow`。`CachePoint.id = pi:<sessionId>:<responseId>`。
- 组件：`delegate/piCli.ts`，版本读包里的 `package.json`（不起进程），升级走 npm 绝对路径。短进程模型，升级后不需要 `retireAll()`。
- 关键文件：`delegate/pi*.ts`、`engine/adapters/pi/driver.ts`、`accounts/pi*.ts`、`components/pi.ts`、`web/src/ui/sidebar/PiAccountDialog.tsx`；冒烟测试 `server/src/piLive.test.ts`（`COSYEE_PI_LIVE=1`，内置 OpenAI SSE 模拟接口，不花钱）。

### Kiro CLI（`kirocli`）— 已接入（2026-11-29，kiro-cli 3.7.1）
- 安装：官方脚本，Windows 是 `irm https://cli.kiro.dev/install.ps1 | iex`，macOS / Linux 是 `curl -fsSL https://cli.kiro.dev/install | bash`。Windows 默认装到 `%LOCALAPPDATA%\Kiro-Cli\kiro-cli`。升级用 `kiro-cli update`（非交互），查新版用 `kiro-cli update --check`，自己不查网络。升级完成后要调 `retireAll()`。
- 协议：ACP，启动命令 `kiro-cli acp --agent-engine v3 --auth-method client`。用通用 `AcpPool`，flavor 是 `kirocliAcpFlavor`（`delegate/kirocliAcp.ts`），常驻池。
- **不另设账号，和 kiro.rs 共用登录态**：
  - 账号就是 Cosyee 里已有的 Kiro 账号（claude 后端 group `kiro`）。`accounts/kirocli-env.ts` 的 `KirocliAccountSource` 从 kiro.rs 的凭据状态推导可用性：ok / quota 算已登录（quota 只表示额度用完），missing / disabled 不可用，服务没在跑算未知。旧版独立端口账号不可用。
  - v3 引擎要令牌时，会反向发请求 `_kiro/auth/getAccessToken`。这个请求由 flavor 的 `handleAgentRequest` 应答，返回 `{accessToken, expiresAt(ISO，须晚于 now+180s), profileArn, authMethod: social|IdC, provider: Google|BuilderId…}`。
  - 令牌来自 `kiro/accessToken.ts` 的 `KiroTokenSource`：先调 kiro.rs Admin API `GET /credentials/export?ids=<凭据 id>`；剩余不到 5 分钟时，先 `POST /credentials/<id>/refresh` 再导出。同一账号的并发请求合并成一次。令牌只在内存里短暂缓存，不落盘、不写日志。
  - API Key（`ksk_`）账号不走令牌：从 kiro.rs 的 `credentials.json` 读 `kiroApiKey`，通过环境变量 `KIRO_API_KEY` 传入。非 API Key 账号要剥掉继承来的 `KIRO_API_KEY`（大小写不敏感）。
- **隔离**：`KIRO_HOME` / `KIRO_TEST_DB_PATH` 指向 `~/.cosyee/kirocli/<账号 id>`（必须是绝对路径；测试用 `COSYEE_KIROCLI_DIR` 覆盖），不碰本机 `~/.kiro` 和 kiro-cli 自己的登录。
- **角色指令和禁子代理**：在 `session/new` 的 `_meta.kiro` 里定义自定义智能体 `cosyee-delegate`，再用 modeId 选中它。
  - 它的 prompt 是委派角色说明加上智能体正文。
  - `excludedTools` 排除 `invoke_sub_agent` / `delegate` / `run_workflow` / `subagent_*`。
  - 智能体必须带 `model`（固定 `auto`），否则 configOptions 里的 model 选项会消失。
- **权限**：v3 的每次工具调用都会发 `session/request_permission`，一律放行。只读只靠提示词约束。
- **模型**：`session/new` 不返回 models，模型在 `configOptions` 里（`id = model`），选项的 `_meta.kiro.rateMultiplier` 是 credits 倍率。切换用 `session/set_config_option configId=model`。**没有思考强度**。
- **续聊**：`session/load` 会回放历史。load 之后 mode 会回到 vibe，要再设一次 `mode=cosyee-delegate`；这一步会把模型重置成智能体的 `auto`，所以要先记下 load 返回的当前模型，切完再设回去。
- **取消**：`session/cancel` 必须以通知发送（作为请求发会回 -32603），约 30ms 收尾，之后可以立刻再 prompt。
- **隐私**：`contentCollection` 默认是 enabled（上传对话内容用于改进服务），每个会话都设成 disabled。
- **用量**：**只报 credits，不报 token**。
  - 每轮结束时有一条 `session_info_update`，`_meta.kiro.kind='turn_completion'`，其中 `promptTurnSummaries[{unit:'credit', usage}]` 是本轮 credits。被取消的轮这一项为空，不计费。
  - 上下文来自 `kind='context_usage'` 的 `usagePercentage`。窗口按 breakdown 的 tokens ÷ percent 推算，再贴到常见窗口（约 1M）。
  - 点 id 是 `kirocli:<sid>:<turnId>`，所有 token 字段都是 0，`credits` 记本轮合计，`contextTokens` 只用于上下文展示。回放的旧 turn 按 turnId 去重。
- **额度**：没有单独的额度。Kiro CLI 的请求记进同一 Kiro 账号的月度窗口：`windowRequestBackends` 对 Kiro 账号返回 `['claude','kirocli']`，界面上额外显示「+ N credits」。credits 不折算成美元。
- 报错：令牌被拒时，kiro-cli 报 `Kiro could not load the available models`，归为认证错误，显示中文的「凭据不可用」提示。
- 测试：`server/src/kirocli.test.ts`（单测，含 kiro.rs 0.9.9 实测的 export 形状）；`server/src/kirocliLive.test.ts`（`COSYEE_KIROCLI_LIVE=1`）。冒烟测试在临时目录另起一个 kiro.rs，只放一条假凭据，走真的 Admin API 和真的 kiro-cli。它验证三件事：令牌应答链路通；假令牌被拒后按出错结束；取消能及时收尾。真实回答、续聊和 credits 要有真 Kiro 账号，只能在 Cosyee 里实际跑一次委派来验证。
