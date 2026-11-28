---
name: integrate-agent-cli
description: "把一个新的第三方 Agent CLI（如 CodeBuddy Code、Qwen Code、Gemini CLI、Kimi CLI、OpenCode 等）接入 Cosyee 作为子代理 / 委派后端（delegate backend）的标准流程，沉淀自 Claude、Antigravity(agy)、Codex 三次接入。Use when the user asks to 接入 / 支持 / 集成某个 CLI 作为子代理、委派后端、新的 agent 后端，或评估「能不能接入 xxx CLI」。"
user-invocable: true
argument-hint: "[CLI 名称或 npm 包名] [可选：最小接入 / 完整接入]"
---

# 接入第三方 Agent CLI 作为委派后端

Cosyee 的委派（`delegate` / `delegate_send` MCP 工具）可以把任务交给不同的后端。目前有三个后端：

| id | 协议 | 进程模型 | 主要文件 |
|---|---|---|---|
| `claude` | `claude -p --output-format stream-json`，stdin 传 prompt，续聊用 `--resume` | 每次 spawn 一个短进程 | `server/src/delegate/claudeBackend.ts` |
| `agy` | ACP（`agy acp`，按行 JSON-RPC） | 常驻进程池 `AcpPool` | `server/src/delegate/acp.ts` |
| `codex` | Codex app-server v2（`codex app-server --listen stdio://`） | 常驻进程池 `CodexPool` | `server/src/delegate/codexAppServer.ts` |

新 CLI **一定要先选好最像的一个作为模板**，照着它抄结构，不要从零设计。整个接入按下面的阶段推进，**每个阶段完成后再进入下一个**，因为上层依赖下层的数据形状。

## 参考资料（按需读）

- [references/probe.md](references/probe.md)：阶段 0 的真机探测清单和记录模板
- [references/touchpoints.md](references/touchpoints.md)：要改的文件清单（server / shared / web / client），分「必改」和「完整接入才改」
- [references/pitfalls.md](references/pitfalls.md)：历史上踩过的坑，**写代码前必读**
- [references/testing.md](references/testing.md)：测试矩阵、假 CLI 的写法、live 测试开关
- [references/backends.md](references/backends.md)：每个已接入或已探测后端的档案。**接入完成后要把新后端补进去**

## 阶段 0：真机探测（不写业务代码）

按 [probe.md](references/probe.md) 实测并填好档案，至少要回答下面这些问题：

1. 怎么安装：npm 包名和 bin 名；Windows 上是 `.cmd` 垫片还是原生 `.exe`；装在哪个目录；有没有自带的升级命令。
2. 无头协议是哪一种：类 Claude 的 `stream-json`、ACP（`--acp` 或 `acp` 子命令）、JSON-RPC app-server，还是 HTTP/SSE。
3. 关键参数：跳过权限、只读或沙箱、指定模型、思考强度、追加系统提示词、续聊（resume 或 session-id）、MCP 配置、禁用工具，以及**如何禁掉它自己的子代理**（防止套娃）。
4. 认证：登录方式（OAuth、设备码、API Key）；凭据存在哪（配置目录、钥匙串）；**能不能用环境变量或参数把配置目录隔离出来做多账号**。
5. 模型列表从哪来：静态写死、`--help` 里列出、RPC 返回，还是 `session/new` 返回。
6. 用量口径：每次请求有没有 usage 事件；拿到的是增量还是累计；input 是否已经包含 cache；output 是否已经包含 reasoning；从哪拿上下文窗口；有没有额度或 credits 字段。
7. 取消：怎么中断一轮（杀进程、`session/cancel`、`turn/interrupt`）；收到 `result` 之后进程会不会自己退出。

**选模板的规则**：
- 支持 `-p --output-format stream-json`，并且帧结构和 Claude Code 一致（`system/init` → `assistant`/`user` → `result`）：**以 `claudeBackend.ts` 为模板**。新建一个独立的 `<id>Backend.ts`，复用 `ClaudeStreamTranslator` 和 `ClaudeUsageAdapter`。**不要直接改 `ClaudeBackend`**，因为它和 Claude 账号、Kiro、`PRIMARY_MODELS` 绑得很深。
- 支持标准 ACP：以 `acp.ts` 为模板。`AcpProc`/`AcpPool` 里写死了 agy 的启动参数、`_meta.antigravity.systemPrompt`、`plan model not specified` 重试和 `AgyUsageAdapter`。先把这些抽成配置项（启动命令、env、系统提示词注入方式、模型解析、用量适配器工厂），再给新后端用。传输层优先换成通用的 `jsonRpc.ts`（`JsonRpcConnection`）。
- 自有 JSON-RPC 或 app-server 协议：以 Codex 为模板（`codexProtocol.ts` + `codexEvents.ts` + `codexAppServer.ts`）。
- 两种协议都有时：**优先选改动面小的那个**。一般是 stream-json，代价是每次委派都冷启动；只有冷启动明显慢（超过约 5 秒）或者需要进程内多路复用时，才选常驻协议。

把探测结论和推荐的接入档位（见下）写给用户，**用户确认后才开工**（见记忆「先讨论再审批」）。

## 接入档位

- **最小接入**：能在子代理路线里选到这个后端，能委派、续聊、停止，过程能在界面上显示，用量能进 `cosyee_usage`。账号直接用本机默认登录态，只提供一个 `default` 账号选项；不做组件管理和账本。
- **完整接入**（对齐 Codex）：在最小接入之外，再加上 Cosyee 内多账号登录和隔离、额度显示、组件检查/安装/升级、订阅用量账本、客户端组件白名单。

## 阶段 1–7：实现顺序

1. **shared 类型**：在 `protocol.ts` 的 `DelegateBackendId`、`DELEGATE_BACKEND_IDS`、`SubagentAccountOption['group']`、`SubagentCost['source']` 里补上新 id。完整接入还要补 `ComponentId`/`COMPONENT_IDS`、`ledger.ts` 的 `LedgerBackend`、`pricing.ts` 的价格和 `modelKey` 别名，以及 `usage.ts` 的 `contextWindowOf`。
2. **纯模块先行，并配单测**：
   - `server/src/delegate/<id>.ts`：定位可执行文件，优先级为 `COSYEE_<ID>` > PATH > 默认安装目录。Windows 上能穿透 npm 垫片的，就直接找到原生 `.exe` 来 spawn。
   - 事件翻译器：把 CLI 事件翻成 ACP `session/update`，包括 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`plan`。要写成**不做 IO 的纯状态机**。
   - `server/src/delegate/usage/<id>Usage.ts`：实现 `UsageAdapter`，每次请求产出一个 `CachePoint`。**`id` 必须带 `<id>:` 前缀**，因为 `record.ts` 的 `inferSourceFromPoints` 会把 `msg_` 开头的 id 当成 claude。
3. **账号隔离**（完整接入才做）：`accounts/<id>-env.ts`、`<id>-status.ts`、`<id>.ts`，再加上 `paths.ts` 的 `<id>AccountsRoot()` 和 `workspaces.ts` 的持久化与 sanitize。
4. **Backend 本体**：实现 `DelegateBackend`（`backend.ts`），要求如下：
   - `onSession` 必须在发 prompt **之前**调用。
   - 失败时抛 `BackendError`，并带上 `sessionId`/`accountId`，这样重试才能续接。
   - 监听 `signal`，响应取消。
   - 收到 `result` 之后启动宽限计时器，到时间进程还没退就强杀（参考 `armResultGrace`）。
   - 用 `readOnly` 和 `agentReadOnly` 映射 CLI 的只读或沙箱能力。
   - 禁掉 CLI 自带的子代理工具，并注入「你是执行者」的角色说明（参考 `DELEGATE_ROLE_INSTRUCTIONS`）。
5. **组件管理**（完整接入才做）：`delegate/<id>Cli.ts` 负责版本检查、安装和升级，用 **npm 的绝对路径**执行；`components/<id>.ts` 做适配，并注册到 `components/cli.ts` 的 `standaloneAdapters()` 和 `server.ts` 的 `ComponentUpdater`。升级后调用 `retireAll()`，淘汰旧进程。
6. **装配**：在 [touchpoints.md](references/touchpoints.md) 的「必改·装配」里逐项补齐。凡是写成 `'claude' | 'agy' | 'codex'` 的三元表达式或白名单，能顺手改成查表或 `DELEGATE_BACKEND_IDS` 的就改掉，下次接入的人会轻松很多。
7. **前端**：加品牌图标（`BrandIcon.tsx` + `brand/<id>.svg`），然后补 `Subagents.tsx` 的 `ACCOUNT_GROUPS`、`SubagentStatsDock.tsx` 的 `BACKEND_LABEL` 和 `resolveSubagentBilling`、`cost.ts` 里的 6 处、`api.ts` 的 `delegateModels` 参数类型。完整接入还有账号管理 UI、账本，以及 `client/` 组件白名单（`local.rs` 的 `COMPONENT_IDS` 和 `client/ui/index.html` 的组件行）。

**最快的定位手段**：拿 `codex` 当参照物，执行 `git grep -nE "'codex'|\"codex\"|codex" -- server/src shared/src web/src client`。凡是 codex 出现、新后端也需要的地方，都要补一份。也可以 `git show --stat 57393d3`，查看 Codex 完整接入改过哪些文件。

## 阶段 8：验证（必须实际跑通）

1. 在根目录跑 `npm run typecheck`（覆盖 shared、server、web、desktop）和 `npm test`，必须全部通过。如果改了 `client/src-tauri`，还要跑 `cargo test`（其中包括 `component_id_whitelist`）。
2. 新增的单测：事件翻译、用量适配、可执行文件定位、假 CLI 子进程（见 [testing.md](references/testing.md)）。
3. live 冒烟测试：用 `COSYEE_<ID>_LIVE=1` 开关，在临时目录里真跑一次委派、一次 `delegate_send` 续聊、一次停止，再跑一次只读模式，确认写不进文件。
4. 在 Cosyee 界面里实际委派一次（可以借助 `cosyee:browser` skill）：子代理浮层能显示过程，停止后不再显示「后台运行」，花费和上下文图表有数据，品牌图标在深色和浅色主题下都正常。
5. 把新后端的档案补进 [backends.md](references/backends.md)；接入中新踩到的坑，补进 [pitfalls.md](references/pitfalls.md)。

## 提交

- 提交信息用中文，格式为 `feat: 接入 <名称> 作为子代理后端（<协议/进程模型>、<多账号/额度/组件管理等范围>）`。正文用 `- ` 列表逐条写模块改动和设计原因。
- 修 bug 的提交写成 `fix: <现象>（<根因>）`。
- 按记忆「直接交付可用结果」的要求，验证通过后直接提交并推送。
