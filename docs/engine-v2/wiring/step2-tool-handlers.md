# engine-v2 第 2 步宿主工具处理器接线说明

## 当前进度 / 剩余事项

- 已完成 `server/src/engine/host/toolHandlers.ts`：
  - 导出 `createHostToolHandlers(deps)`，返回 `Record<string, ToolHandler>`，可与 `createDecisionHost().handlers` 合并后交给 `createToolRouter`。
  - 注册 delegate 系列 5 个工具、`session_send`、`confirm_intent`；仅在注入 `vault` 时注册 `vault_save` / `vault_search` / `vault_get` / `vault_request_secret`（与旧 runner 的条件一致）。
  - 通过注入的 `jobsFor(sessionId)` / `ctxFor(sessionId)` / `sessionMessenger` / `vault` / `confirmIntentFor(sessionId)` 取得旧服务，不新增全局状态、不修改热点文件。
- 已新增 `server/src/engine/host/toolHandlers.test.ts`，8 例全部通过（假 jobs/messenger/vault/confirm 卡片，含真实 `VaultCardStore` 临时目录与 `createDecisionHost` 合并、目录覆盖；不启动真实 CLI、网络、账号服务，不写用户目录）。
- 未修改任务禁止清单中的任何文件；未改 `host/tools.ts`、`host/decisions.ts`、`consumers/**`、`runtime/**`、`contract.ts`、旧 `claude/**`、`delegate/**`、`collab/**`、`vault/**`、`kit/**`、`resources/**`、`server.ts`、`http.ts`、`progress.md`，也没有在宿主入口接线或删除旧代码。
- 剩余事项（属后续第 2 步装配）：
  - 在宿主创建新引擎会话时组装 `HostToolHandlerDeps` 并调用 `createHostToolHandlers`，把返回表与 `createDecisionHost().handlers` 合并交给 `createToolRouter` 后注入 `RegistryOptions.callTool`（装配映射见下）。
  - `DelegateCtx` 字段装配不在本包：装配时要补齐旧 `DelegateCtx` 各字段（定义见 `server/src/delegate/jobs.ts:113-150`：`cwd`、`backend`、`agents`，以及可选 `backendFor`、`defaults`、`routeDeps`、`route`、`fallbackRoute`、`chainInfo`、`maxRuns`、`account`、`readOnly`）；`sessionId` 来源对应旧 `server/src/claude/manager.ts:3599-3600`（`jobsFor(id)` 中 `new DelegateJobs({ sessionId: id, ... })`）。
  - 真实 `DelegateJobs` / `DelegateCtx` / `SessionMessenger` / vault 服务 / `MainSession.cards` 注入、旧 runner 删除、真实 CLI/多机联调不在本包范围。
- 验证结果（在本工作树执行，测试时设置临时 `COSYEE_HOME` 与 `COSYEE_PORT=0`）：
  - `npm run test -w server -- src/engine/host/toolHandlers.test.ts` → **1 个文件、8 例全部通过**。
  - 5 处变异自证全部先失败、恢复后 8 例全过；最终 `toolHandlers.ts` sha256 与本次修改前一致（`58F7674AE3FBDC87DC428B6E1090AD473D801577ED3C68F8CCBDEB8E199E1E09`；`7CE7A1…96B2` 是 bb10721d 时的哈希，后续 skill 提交新增 Skill 注入后文件已变化）。
  - 根目录 `npm run typecheck` **已通过**（shared/server/web/desktop）；`npx tsc -p server/tsconfig.json --noEmit` 退出码 0，本包 `toolHandlers.ts` / `toolHandlers.test.ts` 0 条错误。

## 模块与 API

| 文件 | 导出 / 职责 |
|---|---|
| `server/src/engine/host/toolHandlers.ts` | `createHostToolHandlers(deps): Record<string, ToolHandler>`：创建 delegate、session_send、可选 vault、confirm_intent 的宿主处理器；`HostToolHandlerDeps`、`VaultHostDeps`、`ConfirmIntentCards`、`ConfirmIntentOutcome` 为注入契约。 |
| `server/src/engine/host/toolHandlers.test.ts` | 8 例：delegate 5 工具成功/错误与透传、session_send、vault 4 工具与条件注册、confirm_intent 校验/结果映射/未注入/子代理且 understanding 为空优先拒绝、与 decisions 合并、新层工具目录覆盖与豁免表。 |

```ts
import { createHostToolHandlers } from './engine/host/toolHandlers.js';
import { createDecisionHost } from './engine/host/decisions.js';
import { createToolRouter } from './engine/host/tools.js';

const hostHandlers = createHostToolHandlers({
  jobsFor: (sessionId) => /* 该会话的 DelegateJobs，缺失返回 undefined */,
  ctxFor: (sessionId) => /* 该会话的 DelegateCtx（cwd/backend/agents 等） */,
  sessionMessenger: /* SessionMessenger（或结构兼容的 { send(fromSessionId, args) }） */,
  vault: /* 仅旧 runner 有 vaultDeps 时传入：{ vault, cards, currentTurnUserId } */,
  confirmIntentFor: (sessionId) => /* 该会话 MainSession.cards，或 undefined */,
});
const handlers = { ...hostHandlers, ...decisionHost.handlers };
const callTool = createToolRouter(handlers);
```

- 所有处理器返回 `CosyeeToolResult`；抛出的异常由 `createToolRouter` 统一转为 `{ content: [{ type: 'text', text: message }], isError: true }`，与旧 `CosyeeMcp` 的 `toolError(message)` 形状一致。
- `host/tools.ts` 未注册的工具（目录里有但本包不处理、且未豁免于装配的）仍由 `createToolRouter` 抛 `UNSUPPORTED`；未修改 `host/tools.ts` 与公共 index 文件。

### 注入依赖清单（装配时需提供）

| 依赖字段 | 旧实现对应 | 说明 |
|---|---|---|
| `jobsFor(sessionId)` | 旧 `CosyeeMcp` 构造时注入的 `DelegateJobs`（`server/src/delegate/jobs.ts`） | 每次 delegate 工具调用按 `call.sessionId` 取；缺失（`null`/`undefined`）时处理器返回 `isError: true` 的 `委派服务暂不可用`。 |
| `ctxFor(sessionId)` | 旧 `CosyeeMcp` 的 `ctx: () => DelegateCtx`（runner 按会话构造） | 传给 `jobs.callTool(name, args, ctx, toolUseId, signal)`；`DelegateCtx` 需含 `cwd`、`backend`、`agents` 等会话上下文。字段装配不在本包，装配时要补齐旧 `DelegateCtx` 各字段（`server/src/delegate/jobs.ts:113-150`）；对应会话 `sessionId` 来源见 `server/src/claude/manager.ts:3599-3600`。 |
| `sessionMessenger` | 旧 runner `this.sessionSend` / manager 的 `SessionMessenger`（`server/src/collab/sessionMsg.ts`） | 只需 `send(fromSessionId, args): Promise<SessionSendResult>`；参数校验与文案在 `SessionMessenger.send`，本包只按旧 runner 包装成功/失败结果。缺失时返回 `会话间消息暂不可用`。 |
| `vault`（可选） | 旧 runner `this.vaultDeps`（manager 仅在 `this.vault && this.vaultCards` 时注入，`claude/manager.ts:4145` 附近） | 含 `vault`、`cards`、`currentTurnUserId(sessionId)`；只有传入时才注册四个 `vault_*` 工具。处理器每次调用以 `immediate: false` 和 `call.sessionId` 构造 `vaultTools` 子工具，不缓存会话级工具（避免无上限 map）。 |
| `confirmIntentFor(sessionId)`（可选） | 旧 runner 的 `confirm_intent` 卡片等待（`claude/runner.ts:2048-2104`） | 返回 `{ intent(understanding, toolUseId?): Promise<ConfirmIntentOutcome> }`；新层由 `MainSession.cards`（`SessionCards.intent`）提供，缺失或返回 `undefined` 时返回 `confirm_intent 暂不可用`。 |

### 工具行为与旧实现对齐

| 工具 | 行为 |
|---|---|
| `delegate`、`delegate_send`、`delegate_stop`、`delegate_result`、`delegate_agents` | 取 `jobsFor(call.sessionId)` 与 `ctxFor(call.sessionId)`，透传 `call.args`、`call.toolUseId ?? ''`、`o?.signal ?? new AbortController().signal` 给 `jobs.callTool`，原样返回其结果（保留后台标记 `DELEGATE_BG_MARKER`、`isError` 与文本）。不拦截 `call.subagent`（旧 `CosyeeMcp` 无该限制）。 |
| `session_send` | `sessionMessenger.send(call.sessionId, call.args ?? {})`；成功走 `sessionSendOkText(res)`（`消息 id：…`，新建会话时带 `已新建会话，sessionId：…`），失败返回 `{ content:[{type:'text',text:res.error}], isError:true }`。无 `call.subagent` 限制（旧 runner 无）。 |
| `vault_save`、`vault_search`、`vault_get`、`vault_request_secret` | 转发到 `vaultTools({ vault, cards, sessionId: call.sessionId, immediate: false, currentTurnUserId: () => currentTurnUserId(call.sessionId) })` 对应工具并透传 `call.args` 与 `toolUseId`；支持 `vault_request_secret` 等待卡片补填（测试中由 `resolveSecretRequest` 完成并断言不泄漏明文）。无 `call.subagent` 限制（旧 runner 无）。 |
| `confirm_intent` | 依次：`call.subagent` 拒绝（文案 `confirm_intent 只能在主会话调用，不能在子代理中调用。`，`isError: true`）→ `understanding` 必须为非空字符串（trim 后为空返回 `understanding 不能为空。`）→ `confirmIntentFor(call.sessionId)` 缺失返回 `confirm_intent 暂不可用` → `cards.intent(understanding, call.toolUseId || undefined)` → 按 outcome 返回旧 runner 文案：`confirmed：用户确认，按以上理解执行。` / `timeout：倒计时结束用户未反馈，按以上理解执行。` / `corrected：用户纠正如下，按纠正执行：\n<text>` / `cancelled：本轮已中断。`。 |

### confirm_intent 结论

- 新层 `server/src/engine/consumers/cards.ts` 的 `SessionCards.intent(understanding, toolUseId?)` 已实现 intent 卡片、倒计时、hold/retime、取消以及 `intentConfirm` / `intentCorrect` 回复；`consumers/bridge.ts` 已把 `prompt.reply` / `hold` / `retime` 转给 `MainSession.cards`。但仓库中目前没有生产代码调用 `cards.intent`（仅测试），因此旧 `confirm_intent` 工具在新层尚无处理器。
- 本包在 `toolHandlers.ts` 注册 `confirm_intent` 宿主处理器，通过注入的 `confirmIntentFor(sessionId)` 返回结构兼容 `SessionCards.intent` 的对象；**装配时需将该回调接到对应会话的 `MainSession.cards`**（例如 `sessionId => mainSession(sessionId)?.cards`）。未注入或对应会话没有 cards 时返回 `isError` 的 `confirm_intent 暂不可用`，不注册占位 UNSUPPORTED，也不修改 `consumers/**`。
- 子代理拒绝放在理解校验之前，由宿主处理器执行；旧 runner 通过 toolUseId 的 mainThread 记录判断，新层直接使用 `CosyeeToolCall.subagent`（由适配器提供，Claude adapter 会传；ACP/Codex 的 MCP 桥目前不传 `subagent`，见未测项/风险）。

### 主会话专用工具清单

| 工具 | 新层位置 | 子代理拒绝行为 |
|---|---|---|
| `record_decision` | `server/src/engine/host/decisions.ts`（已提交） | 拒绝：`record_decision 只能在主会话调用，不能在子代理中调用。`（`isError: true`） |
| `request_compaction` | `server/src/engine/host/decisions.ts`（已提交） | 拒绝：`request_compaction can only be called from the main conversation, not from a subagent.`（`isError: true`） |
| `confirm_intent` | `server/src/engine/host/toolHandlers.ts`（本包） | 拒绝：`confirm_intent 只能在主会话调用，不能在子代理中调用。`（`isError: true`） |

- 旧 `claude/runner.ts` 仅对以上三个工具检查主会话/主线程；旧 `delegate/mcp.ts` 对 delegate 系列不做子代理检查，旧 runner 对 `session_send` 与 vault 工具也未做子代理检查。本包按旧行为未限制 `delegate*` / `session_send` / `vault_*` 的 `call.subagent`。
- `confirm_intent` 与 decisions 一样需要装配层把合并后的处理器表交给 `createToolRouter`；本包合并测试已验证 `{ ...hostHandlers, ...decisionHost.handlers }` 中三者的拒绝路径可用。

### 目录覆盖与豁免表

`toolHandlers.test.ts` 遍历 `defaultCosyeeTools`（引擎 `claude` / `agy` / `pi` / `codex` / `unknown`，kind `chat` / `automation` / `oneshot` / `delegate`）与 `hostBridgeTools(engine, { vaultEnabled: true, ... })` 的工具名（去掉 `mcp__cosyee__` 前缀），断言合并后的处理器表覆盖所有名字，除下表豁免；同时断言豁免表没有目录之外的名字，并验证未注入 `vault` 时不注册四个 `vault_*` 工具。

| 豁免工具名 | 原因 / 归属 |
|---|---|
| `Skill` | 旧 kitTools 的 Skill 工具；非 Claude 引擎的 Skill 接线不在本包，需由后续 kit 接线处理。当前驱动会把它转发到宿主 `callTool`，未接线前会得到 `UNSUPPORTED`，属已知缺口（见风险）。 |
| `EnterPlanMode` | 计划模式由引擎适配器（ACP / Codex Bridge）内置处理，不经过宿主工具处理器；Claude 使用原生工具。 |
| `ExitPlanMode` | 计划审批卡片由引擎适配器（ACP / Codex Bridge；Claude 原生）处理，不经过宿主工具处理器。 |
| `AskUserQuestion` | 提问卡片由引擎适配器（ACP / Codex Bridge；Claude、Agy 原生）处理，不经过宿主工具处理器。 |

## 验收标准 ↔ 测试对应

| 验收点 | 测试（`server/src/engine/host/toolHandlers.test.ts`） |
|---|---|
| 导出 `createHostToolHandlers(deps)`，合并 decisions 后可交给 `createToolRouter` | `与 createDecisionHost().handlers 合并后经 createToolRouter 跑通`（record_decision、delegate、request_compaction 两次、子代理拒绝、未知工具 UNSUPPORTED）。 |
| delegate 系列透传 `sessionId` / `toolUseId` / `signal` / 后台标记 | `delegate 系列 > 透传 ctx、toolUseId、signal 与后台标记，错误结果同旧 CosyeeMcp`（断言 `jobsFor/ctxFor` 入参、`callTool` 五参、后台标记原样、缺 toolUseId 为 `''`、signal 身份与未中止、返回 isError 原样、抛错/缺 jobs/ctx 抛错）。 |
| delegate 其余 4 个工具成功与错误路径 | `delegate 系列 > delegate_send、delegate_stop、delegate_result、delegate_agents 成功与错误路径`。 |
| `session_send` 接注入 messenger、参数校验/文本同旧版 | `session_send > 透传会话与参数，成功文本与错误结果同旧 runner`（已有会话/新建会话文案、失败 isError、未注入 `会话间消息暂不可用`、抛错、参数与来源会话原样传给 messenger；校验在 `SessionMessenger.send`）。 |
| vault 四工具成功与错误、仅注入时注册 | `vault 工具 > 仅注入 vault 服务时注册，四个工具成功与错误路径`（save 成功含敏感参数拒收/空标题、search 摘要与参数校验、get 存在/不存在、request_secret 等待真实卡片并由 `resolveSecretRequest` 完成且明文不泄漏、putItem 三参 secrets、未注入时路由报 UNSUPPORTED）。 |
| `confirm_intent` 四种 outcome 文案、toolUseId 透传、子代理/空 understanding/子代理+空 understanding 优先拒绝/未注入/异常 | `confirm_intent > 校验主会话与 understanding，映射结果并透传 toolUseId`；`confirm_intent > 子代理且 understanding 为空时仍先返回子代理拒绝文案`。 |
| 新层默认目录工具覆盖与豁免明确 | `目录覆盖：新层工具目录里的每个 cosyee 工具名都有处理器，豁免项有明确理由`。 |
| 测试不写用户目录、不启动真实 CLI/服务 | 全部用临时 `os.tmpdir()` 目录 + 假 jobs/messenger/vault/confirm，通过 `onTestFinished` 清理 `VaultCardStore`、`abortSessionSecretWaiters` 与临时目录；测试进程环境设置临时 `COSYEE_HOME`、`COSYEE_PORT=0`。 |

### 变异自证

`server/src/engine/host/toolHandlers.ts` 在 bb10721d 时 sha256 为 `7CE7A1F5D48F9AD595C132D026481A49787BB2948C878DCE39D5F514A79396B2`，当前工作树（含后续 skill 提交）为 `58F7674AE3FBDC87DC428B6E1090AD473D801577ED3C68F8CCBDEB8E199E1E09`。每处临时改坏 → 跑定向 vitest 确认失败 → 原样恢复 → 核对 sha256 一致（第 1-4 处记录于 bb10721d，第 5 处为本次新增）：

| # | 变异 | 定向测试与失败结果 | 恢复后 sha256 |
|---|---|---|---|
| 1 | delegate 调用中 `call.toolUseId ?? ''` 改为 `''` | `-t "透传 ctx"`：1 failed / 6 skipped；收到 toolUseId `""` 而非 `"tu-bg"` | `7CE7A1…96B2` 一致 |
| 2 | `if (call.subagent)` 改为 `if (call.subagent && false)` | `-t "校验主会话"`：1 failed / 6 skipped；子代理调用返回 confirmed 文本而非拒绝错误 | `7CE7A1…96B2` 一致 |
| 3 | delegate 处理器将返回结果改为 `{ ...result, content: [] }`（吞掉后台标记文本） | `-t "透传 ctx"`：1 failed / 6 skipped；content 为空而非含 `Delegate launched in background.` | `7CE7A1…96B2` 一致 |
| 4 | `DELEGATE_TOOLS` 去掉 `delegate_agents` | `-t "目录覆盖"`：1 failed / 6 skipped；报 `缺少 delegate_agents 的处理器` | `7CE7A1…96B2` 一致 |
| 5 | confirm_intent 校验顺序改为先判 understanding，再判 `call.subagent`（仅 understanding 非空时才拒绝子代理） | `-t "子代理且 understanding 为空"`：1 failed / 7 skipped；收到 `understanding 不能为空。` 而非子代理拒绝文案 | `58F7674A…E1E09` 一致 |

## 未测项 / 风险 / 需复核选择

- **Skill 缺口（已知，需后续接线）**：`defaultCosyeeTools` 对非 Claude 引擎包含 `Skill`，ACP / Codex Bridge 的 `resources` 会把未内置处理的工具转发到宿主 `callTool`，但本包任务范围不包含 Skill 处理器；测试将其列为豁免。切换前需要由 kit / Skill 接线包提供处理器，否则调用会收到 `UNSUPPORTED`。EnterPlanMode / ExitPlanMode / AskUserQuestion 依赖适配器先拦截；真实驱动切换时需复核不会落到宿主路由。
- **真实装配未接**：本包只提供处理器工厂与测试，未在 `server.ts` / `runtime` / `claude/manager.ts` 接线。`jobsFor`、`ctxFor`、`sessionMessenger`、`vault`、`confirmIntentFor` 的实际来源需按上表注入；真实 `DelegateJobs` / `DelegateCtx` / `SessionMessenger` 与宿主生命周期的交互未做集成测试。
- **confirm_intent 未接真实卡片**：新层 `SessionCards.intent` 已实现且测试通过，但仓库尚无生产调用；本包用 mock `ConfirmIntentCards` 验证处理器映射，未用真实 `SessionCards`/桥接跑端到端 intent 卡片。处理器等待 `cards.intent` Promise 时不额外监听 `call` 的 abort signal（与旧 runner extra tool 行为一致，取消由卡片/回合逻辑处理）；若装配层不注入 `confirmIntentFor`，调用会返回 `isError` 的 `confirm_intent 暂不可用`。
- **子代理标记来源**：旧 runner 用 toolUseId 追踪主线程，新层依赖 `CosyeeToolCall.subagent`。Claude adapter 会传该字段；ACP / Codex 的 MCP 资源层目前只转发 `toolUseId` / `signal`，不传 `subagent`，因此来自这两类驱动的 `confirm_intent` 目前不会被 `subagent` 拒绝。装配后需复核各驱动对该字段的填充，或由上层补齐。
- **vault**：单元测试使用假 vault + 真实 `VaultCardStore` 临时目录，未接真实 Vault 数据库/加密服务。`vault_request_secret` 在 `immediate: false` 下会等待用户填写（最长 600s），本包未改其全局 `requests` / `results` 清理逻辑；真实装配需保留会话销毁时 `abortSessionSecretWaiters(sessionId)` / `takeImmediateResults(sessionId)` 等既有清理调用，避免等待者/定时器泄漏。每次调用新建 `vaultTools`（4 个闭包）以避免长期缓存。
- **session_send 校验**：参数校验与具体错误文本在 `SessionMessenger.send` 内，本包只透传结果；未用真实 `SessionMessenger`/CollabDb 做集成测试，仅验证了注入契约和成功/失败映射。
- **delegate 后台标记**：测试验证处理器原样保留 `DELEGATE_BG_MARKER` 文本，未运行真实 `DelegateJobs` 创建后台子代理；实际标记文本由 `delegate/jobs.ts` 生成，不在本包修改。
- **未运行范围**：未运行全量测试、未启动真实 CLI/账号服务/网络、未写用户目录；未改其他正在进行中的未跟踪文件或 staged 文件（如 `step2-notifier.md`），提交仅包含本包 3 个文件。

## 最终命令输出摘要

- 定向测试（临时 `COSYEE_HOME`、`COSYEE_PORT=0`）：
  `npm run test -w server -- src/engine/host/toolHandlers.test.ts`
  → `Test Files 1 passed (1)`、`Tests 8 passed (8)`、退出码 0；恢复变异后 `toolHandlers.ts` sha256 为 `58F7674AE3FBDC87DC428B6E1090AD473D801577ED3C68F8CCBDEB8E199E1E09`（与修改前一致）。
- 类型检查：根目录 `npm run typecheck` 已通过（shared/server/web/desktop）；`npx tsc -p server/tsconfig.json --noEmit` 退出码 0，本包 `toolHandlers.ts` / `toolHandlers.test.ts` 0 条错误。
