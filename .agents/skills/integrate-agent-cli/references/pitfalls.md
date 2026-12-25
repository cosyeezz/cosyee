# 历史踩坑清单

每条按「现象 → 根因 → 修法 → 出处」记录。接入新后端时逐条对照，确认新代码不会重犯。

## Windows 进程与路径

1. **裸名 `npm.cmd` 升级崩溃**
   - 现象：Windows 上升级 CLI 时报错，npm 找不到 `npm-cli.js`。
   - 根因：`spawnSpec()` 会把命令包成 `cmd.exe /d /s /c "npm.cmd ..."`，这时批处理里的 `%~dp0` 变成了 cwd。
   - 修法：用 `findNpm()` 在 PATH（过滤掉相对路径）和 `dirname(process.execPath)` 里找到 `npm.cmd` 的**绝对路径**，找不到就直接报错。
   - 出处：`d69e8c8`，`delegate/codexCli.ts`。
2. **`.cmd` 垫片参数二次展开**
   - 现象：参数里有 `" & | > % ^` 或末尾反斜杠时，会被截断，甚至被注入。
   - 修法：统一用 `cli/process.ts` 的 `spawnSpec()`，它内部处理了 `quoteForCmd` 两轮 `^` 转义和 `windowsVerbatimArguments`。**不要自己拼 `cmd /c`**。
   - 出处：`070367d`、`689a4da`。
3. **垫片进程树杀不干净**
   - 现象：`.cmd` → node → exe 是多层包装，直接 kill 会留下孤儿进程。
   - 修法：能穿透就直接 spawn 原生 exe（参考 `resolveNpmShim`）；杀进程一律用 `killTree`/`killTreeSync`，Windows 上走 `taskkill /T /F`。
4. **PATH 项带引号**：Windows 上拆分 PATH 后要先去掉首尾的 `"`。
5. **UTF-8 被拆包**
   - 现象：中文被 chunk 边界切开，导致 JSON 解析失败。
   - 修法：按行读取一律用 `LineSplitter`，它基于 `StringDecoder`。**不要 `chunk.toString().split('\n')`**。
   - 出处：`codexProcess.test.ts` 有对应测试。

27. **npm 的 latest 是预发布版**
    - 现象：DSH 的 `npm view @deepseek-ai/dsh version` 返回 `0.2.2-rc.5`，只支持 `x.y.z` 的版本解析会判成「无法识别」，或把 rc 当成比正式版新。
    - 修法：版本比较按 semver 处理预发布段（`dshCli.ts` 的 `compareDshVersion`），测试里覆盖 `rc.5 < rc.10 < 正式版`。
28. **CLI 对 node 版本有硬性要求**
    - 现象：DSH 要求 node ≥ 24.9，低版本启动即崩，ACP 握手超时，看起来像「卡住」。
    - 修法：起进程前先探测 node 版本（结果缓存），不满足时 `availability()` 给出明确原因，组件页也显示出来。
29. **平台接口挡 curl**
    - 现象：DeepSeek 开放平台的 WAF 会拦截 curl 的请求，探测时容易误以为接口不存在或要求登录。
    - 修法：探测和实现都用 node 的 `fetch`。

## 进程生命周期

6. **收到 `result` 后进程不退**
   - 现象：`claude -p` 已经输出 `result`，进程却一直挂着。
   - 修法：收到 `result` 或 stdout 结束后，用 `armResultGrace` 启动宽限计时器，超时就强杀并按已拿到的结果结算。
   - 出处：`claudeBackend.ts`。
7. **常驻进程取消时误杀同进程的其他会话**
   - 修法：先发协议层的中断（`turn/interrupt` 或 `session/cancel`），等 `cancelGraceMs`。超时后只把进程标成 `draining`（不再接新任务），并删掉这一个线程，**不杀整个进程**。
   - 意外崩溃时自动 resume 重试一次，prompt 加上 `CRASH_RETRY_PREFIX`，防止重复执行操作。
8. **升级后旧进程继续被复用**
   - 修法：给进程加代际 `generation`。升级成功后调用 `pool.retireAll()`：空闲进程立刻退，忙的进程跑完再退。
9. **停止或超时后界面仍显示「后台运行」**
   - 根因：停止后服务端还会补发 `content_block_stop`，前端 reducer 收到后又把这个委派标回 running。
   - 修法：在 `web/src/core/reducer/live.ts` 里，如果 `delegateEnded(s, scope)` 为真就忽略这类事件。
   - 新后端如果停止后还会吐尾帧，要确认这条仍然有效。
   - 出处：`2b2bfd3`。
9a. **取消后立刻续接，返回 cancelled**
   - 现象：CodeBuddy 发完 `session/cancel` 后，立刻在同一会话上 prompt，会直接以 `cancelled` 返回、内容为空。即使 close + load 再试一次也一样，约 3 秒后才恢复。
   - 修法：给 flavor 设 `cancelSettleMs`。`AcpPool` 会记下每个会话的取消时间，下次 prompt 前等够（可被 abort 打断）。
   - 真机测试要覆盖「abort 后马上续接同一会话」。
9b. **报错写在回答里、以 end_turn 结束**
   - 现象：agy 账号额度用完时，prompt 照常以 `end_turn` 返回，回答只有一句「⚠ Individual quota reached. … Resets in 3h36m4s.」。委派因此被标成「完成」，结果就是这句话。
   - 修法：flavor 的 `resultError` 检查回答，认出是报错就返回文案，`AcpPool` 会抛 `BackendError`，委派按出错结束（agy 的是 `agyQuotaError`）。
   - 新 CLI 真机测试时要用额度用完、未登录的账号各跑一次，看报错是走协议的 error，还是写在回答文字里。

## 沙箱、权限与递归

> **硬规则：子代理一律不做工具权限拦截。** 所有后端都用最宽的权限模式 / 沙箱，`request_permission` 和审批一律放行；`readOnly` / `agentReadOnly`（计划模式、Explore、Plan）只靠提示词约束，不映射成 CLI 的只读模式、plan 模式、工具白名单或拒绝权限。只有防套娃的禁用（`NATIVE_SUBAGENT_TOOLS`、CodeBuddy 的隐藏工具）和用户 frontmatter 里自己写的 `tools` / `disallowedTools` 例外。

10. **打开线程时给可写沙箱，污染了用户配置**
    - 现象：Codex 把 cwd 写进 `~/.codex/config.toml` 的信任列表。
    - 修法：会话创建和恢复时一律用只读，真实权限放在每一轮的 `sandboxPolicy` 里覆盖。
    - 新 CLI 也要检查：它会不会把「信任此目录」之类的信息持久化到用户配置里。
11. **子代理套娃**
    - 现象：用户的全局指令（如 `AGENTS.md`、`CLAUDE.md`）要求「只编排不干活」，导致委派出去的子代理继续派子代理。
    - 修法：在启动参数里禁掉 CLI 自带的多代理和子代理功能（参考 Codex 的 `codexNativeSubagentArgs`；Claude 类用 `--disallowedTools` 去掉 `NATIVE_SUBAGENT_TOOLS`），并在系统提示词开头注入 `DELEGATE_ROLE_INSTRUCTIONS`。
12. **跳过权限并不等于全放行**
    - 有的 CLI 加了 `-y` 后，对 HIGH 或 CRITICAL 级别的操作仍然会询问（CodeBuddy 就是这样）。无头模式下这种询问会直接卡死。
    - 探测时要专门测一条高危命令，确认它是被拒绝、会卡住，还是有专门的放行参数。
    - CodeBuddy ACP 的 `bypassPermissions` 模式同样会对高危命令发 `request_permission`，要换成 `fullAccess` 才完全不问。只读也用 `fullAccess`，权限请求全部放行。
12a. **拒绝一次权限，整轮被 CLI 取消**（这是以前「只读拒绝权限」踩的坑，也是现在不做权限拦截的原因之一；`AcpPool` 的兜底仍保留，防 CLI 自己拒绝）
    - 现象：CodeBuddy 只读会话里模型调 Bash（常和 Grep 并行），我们拒绝权限后，这一轮以 `stopReason: cancelled` 结束、回答为空，委派报「异常结束（cancelled）」。更隐蔽的是，之后模型哪怕答完了，被拒的这一轮和续跑的那一轮也照样报 `cancelled`。被拒的工具也收不到失败结果，界面一直转圈。
    - 修法（`AcpPool` 通用）：
      - 记下每轮被拒的工具（`isRejectedPermission`），并给它补一个 `status: failed` 的 `tool_call_update`。
      - 没取消却报 `cancelled`、且本次运行有过拒绝时：最后一次工具调用之后有回答文字，就按 `end_turn` 返回；否则用 `rejectedContinuePrompt` 在同一会话续跑，最多 `MAX_REJECTED_CONTINUES` 次。
    - 现在内置后端都不再拒绝权限，这条兜底只在 CLI 自己拒绝时用到。
12c. **并行工具里一个被拒，CLI 吞掉本轮结果、进程从此不再执行 prompt**
    - 现象（CodeBuddy 2.187.0）：模型并行调两个 Bash，拒绝第一个后 CLI 日志 `Session aborted during interruption loop, skipping remaining 1 tool approval(s)`、会话转 idle，但 `session/prompt` 的结果被 `RESULT: suppressed by interceptorGate` 吞掉，永不返回；第二个工具既没权限请求也没结束事件。旧看门狗在「有工具进行中」时整个关掉，委派无限挂住。同一进程之后的新 prompt 会被 `parkInQueue` 到旧会话队列，也不执行（下一个委派要等 90s 首包看门狗才换进程，看起来像「启动很慢」）。
    - 修法（`AcpPool` 通用）：本轮拒绝过权限后，看门狗不管有没有进行中的工具都按 `rejectedIdleMs`（默认 45s）计时；触发后发 cancel 短等，返回了就走 12a 的续跑，没返回就排空这个进程、换新进程 `session/load` 原会话再用 `rejectedContinuePrompt` 续跑，次数用完报错。
12b. **工具参数是流式补齐的，第一帧只有工具名**
    - 现象：CodeBuddy 先发 `rawInput: {}` 的 `tool_call`，再用 `tool_call_update` 逐步补参数（中间是半截值），参数齐了再发一次同 id 的 `tool_call`（`status: pending`，`_meta["codebuddy.ai/toolArgumentsComplete"]`）。工具名在 `_meta["codebuddy.ai/toolName"]`，输出在 `rawOutput: {type:'text', text}`。按第一帧发 `tool_use`，子代理面板就只有「Grep」「Read」，没有参数。
    - 修法：`AcpProgress` 对空参数的工具先挂起，直到收到完整信号、状态离开 `in_progress`、开始新工具或开始输出文字时再发 `tool_use`。新 ACP 后端要用真实事件跑 `AcpProgress` 回放，确认每个工具都带参数。
25. **禁用工具的参数在 ACP 下不生效**
    - 现象：CodeBuddy 用 `--acp` 启动时，`--disallowedTools` 被忽略，子代理工具照样可用。
    - 修法：写进账号目录自己的配置文件（CodeBuddy 是 `<acct>/.codebuddy/settings.json` 的 `permissions.deny`），每次 spawn 前都确保写好。
26. **系统提示词参数被忽略**
    - 现象：CodeBuddy 的 `session/new` 不认 `systemPrompt` 和 `_meta`。
    - 修法：用 flavor 的 `preparePromptText`，在新会话第一条 prompt 前面拼上角色指令。崩溃重试时也要拼。
    - 探测时要真的问一句「你的角色指令是什么」来验证，不要只看参数被接受。

30. **权限模式只能用环境变量设**
    - 现象：DSH 的权限模式只认 `DSH_PERMISSION_MODE`，ACP 里没有按会话切换的接口；常驻进程起好以后就改不了。
    - 修法：一律设 `danger-full-access`（子代理不做权限拦截）。flavor 的 `variantOf` 机制还在，留给确实要按运行参数分进程的场景，但不要拿它分只读 / 可写。
31. **用插件开关禁掉子代理和外发**
    - 现象：DSH 的工具和行为都由插件提供，命令行没有 `--disallowedTools`；`session-log-deepseek` 会把会话内容上传到 DeepSeek，`goal` / `plan-mode` / `user-questions` 会停下来等人回答。
    - 修法：每次 spawn 前写 `--patch` 覆盖层，按插件 id 设 `disabled: true`。注意同一能力往往拆成多个插件（如 `goal`、`tool-goal`、`goal-round-driver`、`command-goal`），要全部禁掉；用 mock 模型服务看请求里的 tools 列表来确认。

## 账号隔离

13a. **凭据不在配置目录里**
    - 现象：CodeBuddy 设了 `CODEBUDDY_CONFIG_DIR` 之后，登录凭据仍然写到 `os.homedir()` 下的 `CodeBuddyExtension/…/auth`，多账号会互相覆盖。
    - 修法：把账号目录当成假 home。Windows 设 `USERPROFILE`，posix 设 `HOME`，并用 `GIT_CONFIG_GLOBAL` 指回真实 gitconfig，免得工具里跑的 git 丢失用户身份。
    - 探测时要在**空 home** 里登录一次，然后 `find` 新出现的文件，确认凭据到底落在哪里。
13b. **对已登录的 home 调 authenticate 会把它登出**
    - 现象：CodeBuddy 的 ACP `authenticate` 会先登出当前账号，再发登录链接。在一次探测中，用户本机的登录就这样被清掉了，只好从备份恢复。
    - 修法：网页登录**只在全新空目录里**调用。探测阶段碰本机凭据前先备份；对本机 home 只读不写。
    - 退出登录时 CLI 可能不删凭据，只写标记文件（CodeBuddy 写的是 `.logged-out` 和 `.logout-origin.json`），判断登录态时要检查这些标记。
13. **环境变量串号**
    - 现象：宿主环境里的 `OPENAI_API_KEY`、`CODEX_HOME`、`CLAUDE_*`、`COSYEE_*` 会覆盖掉隔离账号的设置。
    - 修法：在 `<id>-env.ts` 里**不区分大小写**地删除这些变量，再注入隔离目录（先建好 `0700` 权限的目录）。
14. **凭据存进系统钥匙串，多账号互相覆盖**
    - 修法：强制让 CLI 把凭据存成文件，比如 Codex 用 `-c cli_auth_credentials_store="file"`，agy 用 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。
15. **refresh token 互踢**
    - 现象：主会话和子代理各复制了一份凭据，其中一方刷新 token 后，另一方的凭据失效，甚至被清成空串。
    - 修法：如果新后端也要和主会话共用登录态，就让两边指向同一份凭据目录并共用刷新锁；不要复制凭据。
    - 出处：`a89aaa0`、`subagent-space.ts` 的 `wipedCredAccount()`。
16. **起进程探测登录态又重又不准**
    - 现象：agy 授权码没填就退出了，退出码却是 0，被误判成登录成功，还留下空会话目录。
    - 修法：**以凭据文件是否存在作为登录态的唯一依据**；需要实时信息时，优先复用存活的委派进程，探测完在 `finally` 里清理临时产物。
    - 缓存策略：成功缓存 30 分钟，失败缓存 1 分钟，额度缓存 90 秒；并发请求合并成一次（单飞）。
    - 出处：`74d89dd`、`12ce625`。
16a. **孤儿目录清理把真实账号删了（测试跑完用户就被登出）**
    - 现象：`init()` 会删 `<id>-accounts` 下「不在 state 列表里、超过 1 小时」的目录。测试只给 `startServer` 传了临时 `stateFile`、没设 `COSYEE_HOME`，账号根目录仍是真实的 `~/.cosyee/<id>-accounts`，空列表一对比，用户所有超过 1 小时的账号目录都被当孤儿删掉。agy 因此反复「登录失效」。
    - 修法：孤儿清理**跳过有凭据文件的目录**（真正的残留只会是没登录成功的临时目录）；`server/test-setup/isolate-home.ts` 让每个测试文件默认把 `COSYEE_HOME` 指到临时目录。新后端的 `cleanupOrphanDirs` 照抄时必须带上凭据检查，并补一条「未登记但有凭据的旧目录不删」的测试。
17. **只管理在 Cosyee 里登录的账号**
    - 新后端不要提供 Codex 那种 `default`（本机默认账号）：它的形态复杂，和用户自己使用的 CLI 冲突，也没法隔离。
    - 没有账号时，后端就是不可用的，也不弹登录提示。

32. **OAuth 回调是本机 127.0.0.1**
    - 现象：DSH 的开放平台登录用 `http://127.0.0.1:<port>/oauth/callback` 接 code。用户通过 Tailscale 远程打开 Cosyee 时，浏览器在另一台机器上，回调永远到不了。
    - 修法：对话框默认推荐 API Key；OAuth 选项保留但说明要在本机浏览器完成；登录有超时，取消时调平台的 `auth_cancel` 作废这次授权。
33. **自定义 Base URL 没法验证 key**
    - 现象：中转服务没有 `/user/balance`，拿官方接口验证会误报「key 无效」。
    - 修法：自定义地址只校验 URL 形状（仅 http(s)，不带凭据、查询串、片段），不验证 key、不查余额，界面上写明。

## 用量与额度

18. **累计值被当成增量**
    - 现象：Codex 的 `total` 是线程自创建以来的累计值，包含 resume 之前的历史，直接用会重复计算。
    - 修法：单次请求取 `last`；整轮汇总时用基线做减法，基线未知就用第一条的 `total - last` 反推。
19. **同一请求出现在多帧里被重复计数**
    - 现象：Claude 的同一个 `message.id` 会在 `message_start`、`message_delta`、`assistant` 多帧中出现。
    - 修法：以 `message.id` 为键，用 `pushCachePoint` 合并，output 取最大值。
20. **只有总量、没有拆分**
    - 现象：agy 每次请求只给 `used` 总量，到本轮结束时才给拆分明细。
    - 修法：先发 `estimated: true` 的点；拆分到齐后，用最大余数法按比例分摊，并用**相同 id** 重发一次覆盖。
21. **阶段事件和终态快照重复相加**
    - CodeBuddy 文档明确说明，`usage_update`（`_meta["codebuddy.ai/turnUsage"]`）和 `result.usage` 不能相加。
    - 修法：只取一种来源，或者按 requestId 去重。
22. **账本去重**
    - SQLite 的 `requests` 表主键是 `(backend, id)`，同一 id 更新时取 MAX（估算 → 精确例外，见 24b）。所以 `CachePoint.id` **必须稳定、带后端前缀**，同一次请求重发时 id 不能变。
23. **时间单位**
    - 现象：Codex 的 `resetsAt` 是秒级时间戳。
    - 修法：小于 `1e12` 的值乘以 1000。部分推送只包含部分额度分组，要按 `limitId` 增量合并，不能整体覆盖。
23a. **prompt 响应里没有 usage**
    - 现象：CodeBuddy 的 `session/prompt` 返回值不带 `usage`，只有每次模型请求结束时的 `usage_update._meta.usage` 才有。
    - 修法：用量适配器只吃 `usage_update`。测试里断言 `onUsage` 回调，不要断言 `result.usage`。
23b. **没有额度接口时从用量帧里捎带**
    - CodeBuddy 的 `_meta.usage.quota {model, percent, reset_at}` 是该模型的已用百分比。通过 flavor 的 sink 交给账号管理，记为「最近一次观测」，只放内存，界面上注明「无额度接口」。
24. **credits 和 USD**：有的 CLI 用 credits 计费，不会写进 `total_cost_usd`。界面的计费类型要通过 `resolveSubagentBilling` 明确设置。
24a. **精确用量只在 CLI 自己的会话日志里**
    - 现象：DSH 的 ACP 只发 `usage_update {used,size}`（上下文占用估算），prompt 响应里没有 usage。
    - 修法：流式期间先出估算点；prompt 返回后读 `$DSH_HOME/sessions/…/session.v4.jsonl.zstd`（多帧 zstd，用 `zlib.zstdDecompressSync` 逐帧解）里的 `assistant/message.usage`，同 id 重发精确点。日志落盘有延迟，等最后一轮的 `turn/end` 出现（最多约 1.5 秒），读不到就保留估算值。
24b. **账本 upsert 取 MAX 会把估算值留下来**
    - 现象：估算点把整段上下文都记成 input（DSH 实测估算 4505、精确 1009），精确点用同 id 覆盖时，按 MAX 合并会留下估算值，多记费用。
    - 修法：`ledger/store.ts` 的 upsert 规则改为：估算 → 精确时直接用精确值；已经是精确值时，迟到的估算点不覆盖；同为估算或同为精确时才取 MAX。

## Pi 接入新增

34. **CLI 参数有隐藏的配对要求**
    - 现象：Pi 只给 `--provider` 不给 `--model` 时直接报错退出，单测全绿，真机第一次跑就失败。
    - 修法：只有确定了模型才同时传 `--provider` 和 `--model`；读模型列表的进程两个都不传。
    - 教训：**真机冒烟测试（`COSYEE_<ID>_LIVE=1`）要尽早跑**，不要等全部写完；参数组合以真机为准，不要只信 `--help`。
35. **登录超时被「进程异常退出」覆盖**
    - 现象：登录超时后界面显示的是「登录进程异常退出」，而不是「登录超时」。
    - 根因：先杀进程，进程的 `close` 事件先一步把登录结果记成异常退出。
    - 修法：**先记录结果（`finishLogin(job, '登录超时')`），再杀进程**；`finishLogin` 要幂等，后到的结果一律忽略。
36. **测试里用 `node -e` 跑大段脚本**
    - 现象：在 bash 里用 `node -e '…'` 跑带模板字符串、正则或反斜杠的脚本时，转义层层出错（Windows 路径的反斜杠会被吃掉）。
    - 修法：脚本写成文件，用 Write 工具或带引号的 heredoc（`<<'EOF'`）；Windows 路径用 `path.win32.normalize('C:/…')` 生成。
37. **全新的 `COSYEE_HOME` 默认会自动升级组件**
    - 现象：起一个隔离的验证服务时，组件自动更新默认开启，会顺手升级用户本机的全局 CLI。
    - 修法：先写好 `<COSYEE_HOME>/components.json`，把所有组件的自动更新都关掉，再启动服务。
38. **Windows 上有一批与后端无关的既有失败用例**
    - `browser/skill.test.ts`、`browser/window.test.ts`、`kiro-engine.test.ts` 共 8 个用例依赖 POSIX 文件权限或 `sh`，在 Windows 上 main 分支本身就失败。验证时先在 main 上跑一次确认基线，不要误判成新改动引入的回归。
39. **curl 在 Windows 上发中文参数会乱码**
    - 现象：`curl -d '{"label":"中文"}'` 存进去的备注名是乱码，看起来像服务端编码问题。
    - 根因：Windows 版 curl 按 ANSI 代码页转换命令行参数。
    - 修法：把请求体写成 UTF-8 文件，用 `--data-binary @file` 发送。

## Kiro CLI 接入新增

40. **共用别的组件的登录态时，测试不能碰真实凭据**
    - 现象：kiro.rs 的 `POST /credentials/<id>/refresh` 会轮换 refresh token。拿用户真实的 kiro.rs 做探测，可能把用户的登录顶掉。
    - 修法：探测和冒烟测试一律在临时目录另起一个 kiro.rs（另开端口、另一份管理密钥），只放一条假凭据，过期时间设在一小时后，这样不会触发刷新。测试结束按 PID 杀进程。探测输出只打印形状或脱敏后的值，探测用的令牌文件用完就删。
41. **kiro.rs export 的形状和自己猜的不一样**
    - 实测 0.9.9：`accounts[].id` 是 UUID，不是凭据序号；`credentials.expiresAt` 是毫秒数字，不是 ISO 字符串；`authMethod` 是 `social` / `IdC`；`?ids=N` 只返回那一条（`ids=1,2` 返回两条）。刷新失败返回 HTTP 500，body 是 `{error:{type:'internal_error', message}}`。
    - 修法：按凭据 id 过滤后取唯一的一条，不要拿 `accounts[].id` 去匹配凭据号。解析时两种时间格式都要接受。
42. **只报 credits、不报 token 的后端，所有「按 token 算钱」的地方都要放行**
    - 现象：Kiro CLI 的点 token 全为 0。`sessionCost` 会跳过这些点，或者把它们记成「无价格请求」；上下文占用显示 0；账本的「全部无价格」判断也出错。
    - 修法：
      - `SubagentCost.credits` 和账本 `requests.credits` 列单独累计，不折算成美元，也不计入无价格。
      - `usageStats` 的 `creditsOnly` 模式用 `contextTokens` 显示上下文，并隐藏缓存命中率。
      - 花费卡改为显示「用量（Kiro credits）」。
43. **英文报错要映射成能照着处理的中文提示**
    - 现象：令牌被拒时，kiro-cli 不报 401，只报 `Kiro could not load the available models. Please try again.`。
    - 修法：把它加进 flavor 的 `isAuthError` 正则，统一显示 `notLoggedInMessage`。真机冒烟测试里要断言最终的报错文案。
44. **编辑工具链的小坑**
    - Python 在 Windows 上写文件会变成 CRLF，改文件用 Node 或 Edit 工具，并且保留原来的换行。
    - 批量替换的 spec 用 JSON 文件写时，正则里的 `\.` 不是合法的 JSON 转义，这类替换改用 Edit 工具。
