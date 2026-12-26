# C 组接线（Agy 适配器改造）

> 现状：旧主会话引擎与独立委派后端类已删除，Agy/Codex 主会话与委派统一走新适配器与 `GenericDelegateBackend`。下文保留 C 组改造定案与实测依据。

## 当前进度 / 剩余事项

- Agy 引擎适配器九条定案已落地，新增/修改文件：
  - `server/src/engine/adapters/agy/agents.ts`、`agents.test.ts`：自定义 Agent 白名单生成、策略映射、外部 MCP 整服裁剪。
  - `server/src/engine/adapters/agy/compact.ts`：宿主侧摘要与旧会话回放。
  - `server/src/engine/adapters/agy/driver.ts`、`driver.test.ts`、`fake.mjs`：启动、恢复迁移、手动压缩、自动压缩观测、回退检测、elicitation。
  - `server/src/engine/adapters/agy/protocol.ts`：启动参数、`--log-file` 扫描、阈值传递、initialize/load。
  - 共用层 `server/src/engine/adapters/codex/common/{resources,host,conformance,fixture}.ts`。
- 测试（最终数字见文末「检查与结果」）：Agy 适配器 30 项（driver 23 + agents 7），Codex 适配器 26 项（driver 24 + rpc 2），`COSYEE_ENGINE_CONFORMANCE=1` 下覆盖接口一致性套件。
- 类型检查：`npm run typecheck` 全部通过。
- 剩余：接入真实宿主入口、真实账号/CLI 验收；默认会话 `/compact` 真实摘要与 hook 真实模型触发因账号 429 未验证；真实多进程回收、真实跨账号迁移、真实额度服务字段未验证。Agy 是否允许用于委派/自动化/一问一答已放开工具策略约束，业务路由由上层决定。
- 说明：本组未改 `web/**`、`server/src/engine/contract.ts`、`shared/src/engine/contract.ts` 契约版本 1；未改 `docs/engine-v2/progress.md`。

## 方案与九条定案

1. **工具裁剪：自定义 Agent 显式白名单**。按 Agy 1.6.0 自定义 Agent 能力生成 `<geminiDir>/config/agents/cosyee-<hash>.md`（`--gemini-dir` 为账号目录的父目录），启动时带 `--agent <name>`；文件显式写 `tools: [...]` 与 `excludeDefaultComponents: false`，不写 `excludeDefaultComponents: true`（保留默认系统提示但工具仍由显式白名单约束）。旧版 `disableBuiltInTools` 等参数无效，不再使用。
2. **三种白名单与 ToolPolicy 映射**：
   - 主会话（F）：9 项原生工具 `read_file, write_file, edit_file, run_command, search_web, manage_task, ask_question, update_steps, schedule`，再去掉宿主封禁项。
   - 委派（E）：5 项 `read_file, write_file, edit_file, run_command, search_web`（`manage_task` 由 agy 自动加入，不写入文件）。
   - 无人值守：在对应基础白名单上去掉 `ask_question`，且 `initialize` 不带 `clientCapabilities.elicitation`。
   - 策略按 `only → unattended → locked → disable / disableCategories` 顺序映射，与共享 `toolAllowed` 一致；`tools` 能力不再标 `disabledReason`；`unattended` 已放开（不再返回 `UNSUPPORTED`）。
   - `call_mcp_tool/list_resources/read_resource` 不能写入 agent `tools`，挂 MCP 时由 agy 自动加入；`manage_task` 会被自动加入。
3. **Agent 文件策略哈希命名、复用、永不删除**。`agyAgentForTools` 对 `{v, kind, tools}` 规范化排序后 sha256 取 16 位，名字 `cosyee-<16hex>`；同策略复用同一文件，内容相同不重写；原子写入（临时文件 + rename）、写入前校验、spawn 前回读校验；旧策略文件保留，供旧会话继续加载。原生会话引用 `extra.agent` 记录所用 Agent 名。
4. **恢复与迁移**。恢复时读取 `native.extra`：`pendingSummary` 用于回注摘要；记录的 `extra.agent` 与当前策略生成的 Agent 名一致才直接 `connect` 打开原会话。记录缺失（legacy）或不一致时执行 `migrateLegacy`：`session/load` 只回放旧会话收集历史（不向旧会话发 prompt，避免触发旧工具策略），用 `tools: []` 的摘要 Agent 生成摘要，再新建原生会话并把摘要作为首轮 `pendingSummary` 注入；成功/失败分别发 `compaction` done/failed（`trigger: 'auto'`）。旧会话无可回放历史时发 `notice` 警告并建空新会话。
5. **压缩**：
   - 手动压缩：在原会话内发 `[COSYEE_COMPACT]` 摘要请求，成功后换新原生会话并把摘要回注下一轮；失败或取消不换会话。保持原会话摘要而非摘要 Agent，原因见「主代理已定事项」。
   - Agy 自带自动压缩照常工作；Cosyee 配了阈值时，通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传给每个 agy 进程（数字按百分比，字符串支持 `80%`、`800K`、`0.5M`）。
   - 宿主自动压缩默认关闭（`AgyOptions.autoCompact` 仅保留配置位）。
   - **自动压缩观测**：契约没有 agy 侧独立压缩通知，但在 `shared/src/engine/contract.ts:494-500,557` 有 `EngineCompaction` / `compaction` 事件（字段 `phase`, `trigger: 'manual'|'auto'`, `beforeTokens?`, `afterTokens?`, `error?`，无来源字段）。实现为在同一原生会话内记录每次有效 `usage_update.used`，当本次 `used` 与上次比较回落 50% 及以上（`used * 2 <= previous`）时发 `{ kind: 'compaction', data: { phase: 'done', trigger: 'auto', beforeTokens: previous, afterTokens: used } }`；首次 usage、`used <= 0`、相同值、小幅波动、上升均不触发；换原生会话（`bind` 新 id）时重置上次值。`trigger: 'auto'` 即契约中表示自动/引擎侧触发的字段。
6. **回退检测**：每个 agy 进程都传 `--log-file`，日志放在 Cosyee 管理的账号目录 `log/cosyee-acp-<uuid>.log`，进程停止/关闭时清理。启动期间轮询扫描日志（`watchAgyFallback`）及 stderr：
   - 日志出现 `Agent "..." not found, falling back to default` 立即报错并终止，错误码 `UNSUPPORTED`。
   - 出现空回合且日志里有 `unknown component: tool "..." not found in registry` 时报错。
   - 摘要/回放子进程同样带 `--log-file` 并校验回退，避免在默认 15 工具上悄悄运行。
   - 写入 agent 文件前按 15 个已知原生工具名（`AGY_KNOWN_TOOLS`）及宿主封禁/MCP 元工具校验，拒绝未知工具。
7. **hook 保留，只作兜底**。自定义 Agent 白名单负责把未列出的原生工具从模型工具表移除；`hooks.ts` 的主 hook/委派守卫继续安装，执行时 PreToolUse 仍拦截宿主封禁项、计划只读项和桥工具权限。hook 行为与旧实现一致（fail-closed 等）。
8. **外部 MCP 语义**：
   - `disable` 按名裁剪外部 MCP 工具：在 `validate` 阶段返回 `UNSUPPORTED`（不靠 hook 拦截冒充裁剪）。
   - `disableCategories` 含 `other` 时整服移除（所有外部 MCP 工具归 `other`）。
   - `only` 未引用某服务工具时整服不传给 agy；`only` 覆盖某 HTTP 服务全部工具时保留该整服（启动前通过 MCP `tools/list` 校验）；只覆盖部分工具时返回 `UNSUPPORTED`；stdio 服务无法预枚举，`only` 引用时返回 `UNSUPPORTED`。
   - 不采用全局 `mcp_config.json`（按名裁剪只能写全局配置，会影响所有账号会话）；不改全局配置。
   - Cosyee 自己的工具继续通过 loopback HTTP MCP 桥挂载；外部 MCP 随 `session/new|load` 的 `mcpServers` 传入。
9. **ask_question**：交互会话 `initialize` 声明 `elicitation.form=true`，Agy `elicitation/create`（schema `q1/q1_other` 等）由 `Bridge.elicit` 合并为 Cosyee 提问卡，按 5.10 节结论映射：
   - 选了选项：`q<n>` 回对应 `oneOf` 的 `const`；
   - 只填自由文本：只回 `q<n>_other`，绝不写入 `q<n>`；
   - 选项和补充文本都有：`q<n>` 回 `const`，`q<n>_other` 回补充文本（Cosyee 回答以 `, ` 连接时拆出）；
   - 多题：`q1/q1_other/q2/q2_other...` 各题独立，`const` 从 `"1"` 重新编号；只答部分题时只传已答字段，未答字段省略（agy 显示 `User Skipped`）；
   - 跳过、全部未作答或空内容回 `{ action: 'cancel' }`；空 schema 或非答复（如拒绝）回 `{ action: 'decline' }`（5.10 节确认 `decline` 与 `cancel` 效果相同）。
   - 无人值守会话不声明 elicitation，且白名单已移除 `ask_question`。

## 实测依据（引用证据文件节号）

证据文件：`docs/engine-v2/wiring/agy-acp-evidence.md`（只读，另一位维护）。以下节号引用其第一轮与第二轮记录。

| 定案 | 证据节号与结论 |
| --- | --- |
| 1、2（白名单/裁剪） | §2.1 基线 15 个原生工具；§2.2 A–F 验证显式 `tools: [...]` 会真实移除未列出的原生工具，`excludeDefaultComponents: false`、`manage_task` 自动加入；§2.4 `disableBuiltInTools` 等旧参数无效；§5.4 白名单外调用被拒；§5.7 摘要 checkpoint 保留当前会话工具表与系统提示。 |
| 3（哈希命名复用） | §2.2 agent 文件命名/内容与工具表；§5.8 删除或修改 agent 文件后 `session/load` 仍使用会话内保存的旧 agent 快照（因此文件只增不删）。 |
| 4（恢复迁移） | §2.5 `session/load` 的 `--agent` 无效且沿用旧会话保存的 agent；§5.8 回退/未知组件/空回合；§2.3 全局配置路径隔离说明。 |
| 5（压缩与自动压缩观测） | §2.6 自定义 Agent 会话 `available_commands_update` 无 `/compact`，自定义 Agent 下发送 `/compact` 只变成普通 custom_agent 请求不压缩；§5.7 自带自动压缩照常工作（`AGY_CLI_AUTO_COMPACT_OVERRIDE=95%` 时 usage 序列 `0 → 2010 → … → 1000010 → 1230`，压缩后保留工具表）；§5.2 标题 checkpoint 与压缩 checkpoint 的区别。 |
| 6（回退检测） | §5.8 日志 `Agent "..." not found, falling back to default`；unknown component 日志与空回合；§2.3 日志/配置隔离；§5.8 删除/修改 agent 文件后仍能加载。 |
| 7（hook 兜底） | §5.3 PreToolUse hook 在 allow/deny 下均触发；§2.7 因账号 429 未完成真实模型 hook 触发；§5.5 `call_mcp_tool` 的 hook 工具名；§5.4 白名单外工具被拒。 |
| 8（外部 MCP） | §2.3 MCP 路径 A/B/C、全局 `mcp_config.json` 与 `session/new` 的 enabledTools/disabledTools 被静默忽略；§2.4 相关参数无效；§2.6 自定义 Agent 下 MCP 工具表；§5.5 MCP 调用与 hook；§5.8 会话加载后的 MCP 行为。 |
| 9（ask_question） | §5.6 `ask_question` 触发 `elicitation/create` 表单、无 elicitation 时降级；§5.10 回答形式：选项回 const、只自由文本回 q<n>_other、选项+补充文本两者都回、自由文本进 q<n> 被静默当作跳过、`decline`/`cancel` 等效、两题字段顺序与 const 独立编号、部分作答只传已答字段；§2.7 委派无 elicitation。 |
| 隔离与清理 | §2.8 真实模型请求全部 429（未超过次数上限）；§2.9、§3、§5.9 临时目录/进程/临时令牌隔离、未触碰用户既有 agy 进程与 `%USERPROFILE%\.gemini` 快照对比。 |

## 主代理已定事项

1. **手动压缩保持现状**：在原会话内发摘要请求后换新原生会话。理由有两条：策略没变，可见工具都在允许范围内；agy 自带压缩也保留工具表。不要改成摘要 Agent。
2. **agy 自带自动压缩的观测**：契约有 `compaction` 事件，按上面第 5 条实现：同一原生会话内 `usage_update.used` 比上一次回落 50% 以上时，发自动压缩事件 `{ phase: 'done', trigger: 'auto', beforeTokens, afterTokens }`。用 `fake.mjs` 的 `usage-<N>` 分支补测试，覆盖：回落触发；小幅波动、首次 usage 不触发。契约字段没有 agy 侧来源，`trigger: 'auto'` 即自动/引擎侧触发。
3. **外部 MCP 语义**：第 8 条已确认符合口径，保持不变，并同步写入本文件与 `docs/engine-v2/capabilities.md`。
4. **elicitation 自由文本**：按 5.10 节结论定案，见第 9 条；`Bridge.elicit` 已核对并补齐多题、部分作答、选项+补充文本和自由文本不进 `q<n>`；补测试覆盖两题、只答第一题、选项加补充文本、自由文本不进 `q<n>`。`decline`/`cancel` 统一用 `cancel`。

## 能力表一致性

- 宿主声明能力：`REQUIRED_CAPS` + `steer/fork/compact/images/ask/plan/effort/quota/login`；Codex 另声明 `rewind`；Agy 不声明 `rewind`，两者都不声明 `subagents/background`。Agy 的 `tools` 不再带 `disabledReason`，`mcp/skills/ask/plan` 正常声明（见 `common/host.ts:90-93`）。
- Agy `tools`：主会话 9 项（去宿主封禁）、委派 5 项、无人值守去 `ask_question`；由自定义 Agent 文件在模型工具表层面裁剪，桥工具按 `Bridge` 策略裁剪；`inventory` 结合 Agent 白名单和 MCP meta 设置原生工具 `visible`，共享锁定表继续标记锁定项。`only/unattended/locked/disable/disableCategories` 行为与 E 组 `toolAllowed` 一致。
- Agy `unattended`：`resources.tools.unattended` 与 `DriverStart.unattended` 统一归一到有效策略；已放开，不再因 AGY 无法隐身工具而返回 `UNSUPPORTED`；无人值守不声明 elicitation 且白名单不含 `ask_question`。
- Agy `mcp`：`session/new|load` 传 Cosyee 桥（HTTP loopback，带随机路径）和外部 `mcpServers`；外部 MCP 仅支持整服保留/移除，按名 `disable` 和部分 `only` 返回 `UNSUPPORTED`；`disableCategories: ['other']` 或 `only` 未覆盖某服务时整服不传；不使用全局 `mcp_config.json`；`inventory` 对 HTTP 服务探活并列出 `toolIds`。
- Agy `compact`：手动压缩走宿主摘要请求（原会话内）→新原生会话，过程发 `compaction`（`trigger: 'manual'`）；agy 自带自动压缩保留，阈值通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传入；宿主自动压缩默认关闭；自动压缩观测发 `compaction`（`trigger: 'auto'`）。
- Agy `ask/plan/session/system-prompt`：交互提问走 `elicitation/create` 表单和 `Bridge.elicit`（含 5.10 节全部回答形式）；`plan` 同步 `session/set_mode` 并走 Cosyee 计划审批；`session/new|load` 均带 `_meta.antigravity.systemPrompt.append`（委派额外带执行提示）；`M437` 模型未就绪按 `retryMs` 重试，委派首次重试先 `session/load` 重载。
- Agy `usage`：`usage_update.used` 用于上下文/用量估算，`PromptResponse.usage` 到达后按估算点分摊并覆盖；迟到用量归原回合；压缩观测使用同一 `usage_update`。
- Codex/Agy 共用层：`Rpc` 支持 `onSettle` 同步回调保证 Agy 响应与随后 update 顺序；`session.ts` 处理普通/压缩/自发回合；`resources.ts` 提供桥、锁定策略、MCP 定义与 elicitation。

## 旧入口 → 新入口（当前状态）

| 旧实现 | 新入口 | 保留行为与分工 |
| --- | --- | --- |
| `engine/codex/index.ts`、`engine/codex/events.ts`、`engine/codex/history.ts`、`delegate/codexAppServer.ts`、`delegate/usage/codexUsage.ts` | `adapters/codex/driver.ts`、`pool.ts`、`items.ts`、`common/{session,rpc,resources,frames}.ts`、`host.ts`、`index.ts` | 线程启动/续接、分页模型与缓存、进程/线程租约、steer、回退/分叉、压缩重点与边界、审批/提问/计划、MCP 桥与外部 MCP 配置、usage 差分、额度更新；宿主卡片、会话持久化、委派路由仍在上层。 |
| `engine/agy/index.ts`、`engine/agy/acp.ts`、`engine/agy/turn.ts`、`engine/agy/hookCli.ts`、`delegate/agyAcp.ts`、`delegate/acpPool.ts`（Agy 部分）、`delegate/usage/agyUsage.ts` | `adapters/agy/{driver,protocol,agents,compact,hooks,usage,index}.ts`、`fake.mjs`，共用 `adapters/codex/common/` | 自定义 Agent 白名单、恢复迁移、宿主压缩与自动压缩观测、回退检测、ACP 启动与能力声明、`session/new|load` 提示追加、独立 hook 与提醒、并发 prompt/steer、模型档位变体、M437 重试与一次重载、委派白名单/12 槽、用量分摊、额度查询走在线/短探针日志端口（不再复制令牌临时目录）。 |
| `accounts/codex-env.ts`、`accounts/agy-env.ts`、`delegate/migrate/{codex,agy}.ts`、`paths.ts` 的账号根 | `common/host.ts`、`codex/index.ts`、`agy/index.ts` | 宿主只传账号引用、目录和 CLI 位置；账号环境、目录映射、旧会话采纳和原生迁移仍在宿主侧复用旧实现，等迁移完成后可替换为独立模块。 |
| `shared/src/lockedTools.ts`（仓库根）、`engine/resources/tools.ts` 的 `toolAllowed` | `common/resources.ts`、`agy/agents.ts` 的共享锁定/策略调用 | 驱动统一使用共享 `isLockedTool/canonicalCosyeeToolName` 与 E 组 `toolAllowed`：顺序 `only → unattended → locked → disable/disableCategories`；Agy 依据白名单生成 agent 文件，非法的工具名/MCP 裁剪返回 `UNSUPPORTED` 或 `INVALID_ARGUMENT`。 |

## 目录外依赖与测试资产

- `@cosyee/shared`：契约类型、渲染/工具/用量常量、锁定表；`server/src/engine/contract.ts`：分层契约与 `fault`/类型。
- `server/src/engine/adapters/codex/protocol.ts`：Codex 驱动/池仍用于协议常量、分页解析；第 2 步删除旧 delegate 前再迁入。
- `server/src/paths.ts`、`server/src/delegate/migrate/{codex,agy}.ts`：`host.ts`、`agy/index.ts` 用于账号根与旧原生会话迁移，保留到旧数据兼容验证结束。
- `server/src/engine/resources/tools.ts`：仅共享纯策略函数 `toolAllowed`/`EffectiveToolPolicy`，避免 C/E 两套语义漂移。
- Codex 的 `driver.ts` 和 `pool.ts` 使用 `server/src/engine/shared/startScope.ts` 读取本地启动信号、隔离共享进程。该模块仅运行时依赖 `node:async_hooks`，第 2 步保留。只有 `pool.test.ts` 直接引用 `runtime/startAttempt.ts` 来验证取消和交接，详见 [Codex 池取消隔离](step2-codex-pool.md)。
- 测试资产：`adapters/agy/fake.mjs`（支持 `ask-form`、`ask-form-2`、`usage-<N>`、`unknown-component`、`FAKE_AGY_FALLBACK/UNKNOWN` 等）、`adapters/codex/common/{conformance,fixture}.ts`、`conformance/suite.ts`、`runtime/testing.ts`；旧 `engine/codex/fake-app-server.mjs` 仍由 Codex fixture 引用。

## 已知限制

- **外部 MCP 不支持按名裁剪**：`session/new` 的 enabledTools/disabledTools 被静默忽略；按名裁剪只能写全局 `mcp_config.json`，会影响所有账号会话，故不采用；按名 `disable` 和部分 `only` 返回 `UNSUPPORTED`，`only` 只有覆盖整服全部工具才保留；stdio 服务无法预枚举，`only` 引用时返回 `UNSUPPORTED`；MCP meta 工具（`call_mcp_tool/list_resources/read_resource`）由 agy 挂 MCP 时自动加入，不能写进白名单，也无法从白名单移除。
- **恢复时 `--agent` 无效，所以要迁移**：`session/load`/恢复沿用旧会话内保存的 agent 快照，启动 `--agent` 被静默忽略，修改或删除 agent 文件不影响已加载旧会话；因此靠 `extra.agent` 与当前策略 Agent 名比对，缺失或不一致走 `migrateLegacy`（回放旧会话→摘要 Agent→新建原生会话）。旧会话无法回放历史时只能发警告并新建空会话，旧上下文丢失。
- **自定义 Agent 不支持 `/compact`**：自定义 Agent 会话的 available_commands 没有 `compact`，发送 `/compact` 只是普通 custom_agent 请求，不会压缩；手动压缩由宿主发摘要请求后换新原生会话；默认会话的 `/compact` 真实摘要结果因账号 429 未验证（§2.6、§2.8）。
- **`manage_task` 与 MCP 元工具不可去掉**：`manage_task` 总由 agy 自动加入；挂 MCP 时 `call_mcp_tool/list_resources/read_resource` 自动加入；它们不在 agent `tools` 白名单文本里，但实际模型工具表可能出现，`inventory` 据白名单和 MCP 配置标注。
- **自动压缩观测是启发式**：Agy 没有独立自动压缩通知，只能在同一原生会话内以 `usage_update.used` 回落 ≥50% 推断；首次 usage、非正数、相同值、小幅波动和上升不触发；若单次请求自身用量因缓存/计费口径回落超过一半，理论上可能误报。换原生会话（手动压缩/迁移/重启）时 `bind` 重置上次值避免跨会话误判。契约无来源字段，仅在 `compaction` 事件用 `trigger: 'auto'` 表示自动触发，`phase: 'done'`，并带 `beforeTokens/afterTokens`。
- **elicitation 自由文本**：按 5.10 节，选项回 `const`、自由文本只回 `q<n>_other`，选项+补充文本在 Cosyee 回答以 `, ` 连接时拆分；跳过/全部未作答回 `cancel`，空 schema/非答复回 `decline`（二者效果相同）；多题只答部分题时未答题不传字段，agy 显示 `User Skipped`。Cosyee 单题单选的 UI 本身一次只能提交选项或自由文本之一；同时提交两者依赖上层按 `, ` 连接的回答格式，若自由文本恰好以「选项标题 + `, `」开头会被解析为选项+补充文本。
- **真实模型未验证**：账号真实模型请求全部 429（§2.8），hook 的真实模型触发（§2.7）和默认会话 `/compact` 摘要未完成；当前验证来自隔离目录下的本地伪造响应/抓包（§2、§5）与 `fake.mjs` 单测。
- **未实现/未声明**：Agy 不声明 `rewind`、`subagents`、`background`；原生模型切换进行中边界、思考强度 `none/max`、真实多进程回收、真实跨账号迁移、真实额度服务字段一致性待实机验证；Windows 下 hook 命令引号与 Linux/VM 节点路径未在本组实机验证。
- **协议限制**：Agy 的 `usage_update` 不带回合/请求 id，旧回合迟到 `usage_update` 在新回合开始后只能归当前或最近回合；会话关闭后的迟到用量丢弃；`turnIds` 与 Agy `usageStates` 各有 256 项上限。

## 检查与结果

- `cd <仓库根>; npm run typecheck`：0 诊断（shared/server/web/desktop）。
- `cd server; npx vitest run src/engine/adapters/agy src/engine/adapters/codex`：4 文件 / 56 项通过（Agy 23 + agents 7 + Codex driver 24 + rpc 2）。
- `COSYEE_ENGINE_CONFORMANCE=1` 同路径：4 文件 / 138 项通过（Agy driver 64 + agents 7 + Codex driver 65 + rpc 2）。
- `cd <仓库根>; npm run test -w server`：410 文件（398 通过、3 失败、9 跳过），5975 项（5927 通过、4 失败、44 跳过）。
  - 失败的 4 项均为已知旧失败：`browser/cast.test.ts:174`、`browser/manager.test.ts:58`、`mail/routing.test.ts:514`、`mail/routing.test.ts:950`。

## 未测项 / 风险

- 真实宿主入口接入后需验收：旧绑定表迁移、账号切换迁移、真实 CLI 登录/导出/配额、沙箱内 `--agent`/hook 路径。
- 上层约定：`Bridge.elicit` 对「选项+补充文本」采用契约的多选 `", "` 连接字符串解析；若后续上层 UI 增加独立字段或不同连接符，需要同步修改。
- 需要另一位/主代理继续跟进：真实模型 429 恢复后复测 hook 真实触发、默认会话 `/compact`、原生自动压缩真实请求后的 usage 回落行为。
