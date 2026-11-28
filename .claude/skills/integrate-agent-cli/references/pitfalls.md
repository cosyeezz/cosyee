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
   - 修法：统一用 `claude/bin.ts` 的 `spawnSpec()`，它内部处理了 `quoteForCmd` 两轮 `^` 转义和 `windowsVerbatimArguments`。**不要自己拼 `cmd /c`**。
   - 出处：`070367d`、`689a4da`。
3. **垫片进程树杀不干净**
   - 现象：`.cmd` → node → exe 是多层包装，直接 kill 会留下孤儿进程。
   - 修法：能穿透就直接 spawn 原生 exe（参考 `resolveNpmShim`）；杀进程一律用 `killTree`/`killTreeSync`，Windows 上走 `taskkill /T /F`。
4. **PATH 项带引号**：Windows 上拆分 PATH 后要先去掉首尾的 `"`。
5. **UTF-8 被拆包**
   - 现象：中文被 chunk 边界切开，导致 JSON 解析失败。
   - 修法：按行读取一律用 `LineSplitter`，它基于 `StringDecoder`。**不要 `chunk.toString().split('\n')`**。
   - 出处：`codexProcess.test.ts` 有对应测试。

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

## 沙箱、权限与递归

10. **打开线程时给可写沙箱，污染了用户配置**
    - 现象：Codex 把 cwd 写进 `~/.codex/config.toml` 的信任列表。
    - 修法：会话创建和恢复时一律用只读，真实权限放在每一轮的 `sandboxPolicy` 里覆盖。
    - 新 CLI 也要检查：它会不会把「信任此目录」之类的信息持久化到用户配置里。
11. **子代理套娃**
    - 现象：用户的全局指令（如 `AGENTS.md`、`CLAUDE.md`）要求「只编排不干活」，导致委派出去的子代理继续派子代理。
    - 修法：在启动参数里禁掉 CLI 自带的多代理和子代理功能（参考 Codex 的 `DELEGATE_FEATURE_ARGS`；Claude 类用 `--disallowedTools` 去掉 `NATIVE_SUBAGENT_TOOLS`），并在系统提示词开头注入 `DELEGATE_ROLE_INSTRUCTIONS`。
12. **跳过权限并不等于全放行**
    - 有的 CLI 加了 `-y` 后，对 HIGH 或 CRITICAL 级别的操作仍然会询问（CodeBuddy 就是这样）。无头模式下这种询问会直接卡死。
    - 探测时要专门测一条高危命令，确认它是被拒绝、会卡住，还是有专门的放行参数。

## 账号隔离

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
17. **只管理在 Cosyee 里登录的账号**
    - 新后端不要提供 Codex 那种 `default`（本机默认账号）：它的形态复杂，和用户自己使用的 CLI 冲突，也没法隔离。
    - 没有账号时，后端就是不可用的，也不弹登录提示。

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
    - SQLite 的 `requests` 表主键是 `(backend, id)`，同一 id 更新时取 MAX。所以 `CachePoint.id` **必须稳定、带后端前缀**，同一次请求重发时 id 不能变。
23. **时间单位**
    - 现象：Codex 的 `resetsAt` 是秒级时间戳。
    - 修法：小于 `1e12` 的值乘以 1000。部分推送只包含部分额度分组，要按 `limitId` 增量合并，不能整体覆盖。
24. **credits 和 USD**：有的 CLI 用 credits 计费，不会写进 `total_cost_usd`。界面的计费类型要通过 `resolveSubagentBilling` 明确设置。
