---
paths:
  - server/src/engine/adapters/agy/
  - server/src/accounts/agy-env.ts
  - server/src/accounts/guestAgy.ts
  - server/src/systemPrompt/assemble.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
  - docs/engine-v2/wiring/C.md
---

## 概要

- 主会话 `isMainEffort` 只认 low/medium/high/xhigh；Claude 另有 max。旧 Agy max 在引擎配置、会话配置和额度压缩快照读取时由 `storedMainEffort` 回落 medium，交接可选档则省略。
- 主会话与委派统一走 `server/src/engine/adapters/agy/`（方案见 [C.md](../../engine-v2/wiring/C.md)）。ACP 不再传 eagerMcpServers，`tools/list` 仅给核心桥工具附加 `antigravity/alwaysLoad`，其余走 `call_mcp_tool`，调用时解包内层名称检查实时权限。
- 启动 `agy acp` 传账号目录参数和环境，new/load 后登记 `config/cosyee-main-hooks/<UUID>.json`，断连或关闭按 URL 注销。受管主会话的 `PreToolUse` 采取 fail-closed（网关未达、转发失败或结果缺 `decision` 时返回 `deny`），非受管会话或其他事件回 `{}`（`accounts/agy-env.ts`、`adapters/agy/hooks.ts`）。
- 桥以 bare 列名并固定排除 `AskUserQuestion`（agy 走内置 `ask_question`），CLI 拼 `mcp_cosyee_工具名`，提示词同步使用该前缀；拼接后限 128 字符和 `[A-Za-z0-9_-]`。
- 模型按账号经新引擎探测获取完整 id，另选思考强度（`server.ts:1226`）。冷启动返回模型未就绪警告（如 `MODEL_PLACEHOLDER_M437`）时，整轮只有诊断且未用工具、未输出思考、未取消、无 RPC 错误时按 5/20/60 秒退避重试。
- 右栏上下文：agy 不支持 `get_context_usage`，由 `usage_update` 缓存最近一次 used/window 供 `fetchContext` 展示；重启后等下一轮 `usage_update` 才有数。
- 右栏工具：冷启动免拉进程由 `buildStaticEngineContext` 组装，7 项 CLI 固定内置标 `fixed_builtin` 不可停用，9 项冲突原生工具标 `host_blocked` 永久封禁（`shared/src/lockedTools.ts`）。

## 适配器实现（自定义 Agent 白名单）

适配器位于 `server/src/engine/adapters/agy/`，方案与定案见 [C.md](../../engine-v2/wiring/C.md)：

- 工具裁剪：`agents.ts` 按策略生成 `<geminiDir>/config/agents/cosyee-<hash>.md`，显式 `tools: [...]` 白名单并设 `excludeDefaultComponents: false`，启动带 `--agent`；主会话 9 项（读取/写/编辑/命令/搜索/`manage_task`/`ask_question`/`update_steps`/`schedule`，再去宿主封禁）、委派 5 项、无人值守去掉 `ask_question`；`manage_task` 和 MCP meta 工具由 agy 自动加入，不能写进白名单。策略按 `only → unattended → locked → disable/disableCategories` 映射；不再用 `disableBuiltInTools`（`agy-acp-evidence.md` §2.1-2.4、§5.4）。
- 文件与恢复：Agent 文件按规范化策略 sha256 命名，复用、内容相同不重写、只增不删；原生会话 `extra.agent` 记录 Agent 名。恢复时 `session/load` 的 `--agent` 被静默忽略且沿用旧会话快照，记录缺失或不一致时 `driver.ts` 的 `migrateLegacy` 回放旧会话、用空工具摘要 Agent 生成摘要并新建原生会话（§2.5、§5.8）。
- 压缩与观测：自定义 Agent 无 `/compact`（§2.6），手动压缩由 `driver.ts` 在原会话发宿主摘要请求后换新原生会话并回注摘要；agy 自带自动压缩照常工作，阈值经 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传给进程（§5.7）；同一原生会话内 `usage_update.used` 回落 ≥50% 时发 `compaction` 事件 `{ phase:'done', trigger:'auto', beforeTokens, afterTokens }`（契约无来源字段）。
- 回退检测与兜底：每进程 `--log-file` 写 Cosyee 管理目录，`protocol.ts` 扫描日志，出现 `Agent "..." not found, falling back to default` 或空回合伴 `unknown component` 立即报错终止；写入前按 15 个已知原生工具校验；`hooks.ts` 保留为执行时兜底。
- 外部 MCP：统一桥的委派工具按私有原始 ID 过滤清单，钩子和实际调用再次复核，不继承内置工具例外。旧直连路径的 `agyMcpServers` 只支持整服保留/移除（`only` 覆盖整服全部工具、HTTP 预枚举；`disableCategories` 含 `other` 整服移除；按名 `disable`、部分 `only`、stdio `only` 返回 `UNSUPPORTED`），不使用全局 `mcp_config.json`（§2.3、§5.5）。
- 提问：交互会话 `initialize` 声明 `elicitation.form`，`ask_question` 走 `elicitation/create`；`common/resources.ts` 的 `Bridge.elicit` 按 5.10 节映射选项回 `q<n>` 的 const、自由文本只回 `q<n>_other`、选项+补充文本两者都回、多题部分作答只传已答字段、取消/跳过回 `cancel`（§5.6、§5.10）。关键文件还有 `compact.ts`、`usage.ts`、`protocol.ts`、`driver.test.ts`、`fake.mjs`。

## 踩坑

- 同轮原生自动压缩后旧占用回放会覆盖右栏并误报第二次压缩。`driver.ts` 仅用原生 `usage_update` 观测；带累计用量的减半帧先等下一次请求确认，未等到则在轮末确认。确认后，本轮及空闲迟到帧中重复的相邻高位基线、峰值和摘要值只送账本（最多记 24 个值）；新用量可在同轮再次触发观测。换模型、窗口或原生会话重置基线。自定义 Agent 没有 `/compact`，自动观测不发取消或续跑，也不能代替手动摘要成功换会话（对照 52861c5f、008e2411）。

- 受管主会话在 hook 网关异常时可能绕过工具门控 → agy 1.5.30 对缺省 `decision`（`{}`）默认放行 → 主 hook 在受管 `PreToolUse` 改为 fail-closed 返回 `deny`，非受管会话与非 `PreToolUse` 事件仍回 `{}`（`accounts/agy-env.ts`、`adapters/agy/fake.mjs`）。
- 右栏显示 `0 / 0 0%` 和「15 个工具 · 15 已停用」→ 接入时 onContext 只用于压缩判断，空工具数组又与 Claude 停用名单合并 → 已统一按引擎过滤 `disabledTools` 并用静态/实测目录组装（claude/manager.ts:4553-4601）。
- 旧会话恢复不能只靠启动 `--agent` 或改/删 agent 文件：agy 沿用会话内保存的旧工具白名单 → 必须比对 `extra.agent` 并迁移摘要新开；旧会话没有可回放历史时只发 notice 建空会话（§2.5、§5.8）。
- `elicitation/create` 的自由文本只能放 `q<n>_other`，写进 `q<n>` 会被 agy 静默当成 `User Skipped`；两题各题 `const` 独立从 `"1"` 编号（§5.10）。

## 关键变更

- 2026-12-17（未提交）：engine-v2 Agy 适配器落地自定义 Agent 显式工具白名单/策略迁移、宿主摘要压缩与自动压缩观测、日志回退检测、外部 MCP 整服裁剪和 5.10 节 elicitation 映射；方案见 [C.md](../../engine-v2/wiring/C.md)（`adapters/agy/{agents,driver,protocol,compact,hooks,usage}.ts`、`common/resources.ts`）。

## 虚拟机账号

登录信息只存在虚拟机里，仓库约定见[虚拟机账号仓库](../accounts/guest-credentials.md)。

- `guestAgy.ts`：客体 home 固定为 `/home/self/.gemini/antigravity`；`conversations`、`brain`、`annotations` 三个会话子目录留在宿主并挂载进去。根目录的 `conversation_summaries.db` 不挂载，换账号时缺它不影响恢复会话。
- 只支持浏览器 OAuth。身份探测只回传登录状态和邮箱摘要，宿主不读令牌。
- 额度、测试和模型不会自动开机；停机时提示「虚拟机未运行」，保留原有额度。
- `AgyAccounts` 只负责本机登录，虚拟机登录统一走 `guestLogin.ts`。重置探测仅限本机账号。
- 测试：登录在 `managerLogin.agy.test.ts`，不触碰本机在 `agyVm.test.ts`，迁入新账号在 `adapters/agy/host.test.ts`。
