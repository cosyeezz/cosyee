---
name: integrate-agent-cli
description: "把一个新的第三方 Agent CLI（如 Qwen Code、Gemini CLI、Kimi CLI、OpenCode 等）完整接入 Cosyee 作为子代理 / 委派后端（delegate backend），包括多账号登录、登录态与可用性、额度、委派运行、组件安装升级、用量账本和全套 UI。流程沉淀自 Claude、Antigravity(agy)、Codex、CodeBuddy、DeepSeek Harness(dsh)、Pi、Kiro CLI 七次接入。Use when the user asks to 接入 / 支持 / 集成某个 CLI 作为子代理、委派后端、新的 agent 后端，或评估「能不能接入 xxx CLI」。"
user-invocable: true
argument-hint: "[CLI 名称或 npm 包名]"
---

# 接入第三方 Agent CLI 作为委派后端

目标：按本流程走一遍，**一次交付一个完备可用的后端**。所有新后端都按 Codex 的完整度接入，**不分档，不留「以后再加」**。

其中，**多账号登录是基础**：
- 后端的可用性完全由「Cosyee 里有没有已登录的账号」推导出来。
- 不依赖、也不接管本机 CLI 的默认登录态。
- CLI 如果做不到配置和凭据隔离，就是阻塞项。探测阶段要直接告诉用户，不要绕过去。

## 现有后端（模板）

| id | 协议 | 进程模型 | 账号隔离 | 范例价值 |
|---|---|---|---|---|
| `codex` | app-server v2 JSON-RPC | 常驻池 `CodexPool` | `CODEX_HOME` + 凭据强制存文件 | **最完整**：账号、登录（OAuth/设备码/API Key）、额度、组件、账本，全部以它为准 |
| `agy` | ACP | 常驻池 `AcpPool` | `--gemini-dir` + `--app-data-dir` | ACP 协议、只有总量的用量怎么分摊、额度从 language server 取 |
| `codebuddy` | ACP | 通用 `AcpPool` + `codebuddyAcpFlavor` | 账号目录当假 home（`USERPROFILE`/`HOME`）+ `CODEBUDDY_CONFIG_DIR` | **ACP 类首选模板**：只写一个 flavor；复制本机登录、空目录网页登录、无额度接口时从用量帧观测额度、取消收尾等待 |
| `dsh` | ACP | 通用 `AcpPool` + `dshAcpFlavor` | `DSH_HOME` 指向账号目录 + `--patch` 插件覆盖层 | 自建 OAuth PKCE 本机回调登录 + API Key（可自定义 Base URL）、余额查询、权限只能用环境变量设、精确用量从会话日志补（`settle`） |
| `claude` | `-p` stream-json | 每次短进程 | 和主会话共用凭据 | stream-json 事件翻译（`ClaudeStreamTranslator`）、`armResultGrace` |
| `pi` | `pi --mode rpc` JSON 行 | 每次短进程 | `PI_CODING_AGENT_DIR` | 短进程也能完整接入；一个账号一个提供方（OAuth 助手 / API Key / 自定义接口）；无额度接口 |
| `kirocli` | ACP（v3 引擎） | 通用 `AcpPool` + `kirocliAcpFlavor` | `KIRO_HOME` 指向 `<cosyee>/kirocli/<账号>`；登录复用 Kiro 账号 | **复用已有账号**：不建账号空间，令牌由 `_kiro/auth/getAccessToken` 反向请求从 kiro.rs 取；只报 credits 不报 token；请求记进原 Kiro 账号的月度窗口 |

## 参考资料（按阶段读，不要一次全读）

| 阶段 | 读 |
|---|---|
| 0 探测 | [probe.md](references/probe.md)、[backends.md](references/backends.md)（看有没有现成的档案） |
| 2 账号 | [accounts.md](references/accounts.md)：账号、登录、登录态、额度的完整契约 |
| 1–7 实现 | [touchpoints.md](references/touchpoints.md)：改动点清单；[pitfalls.md](references/pitfalls.md)：**写代码前必读** |
| 8 验证 | [testing.md](references/testing.md) |

## 阶段 0：探测，并决定协议路线（大约 30 分钟，不写业务代码）

按 [probe.md](references/probe.md) 在临时目录实测，填好档案。**下面 4 个门槛必须全部有答案**：

1. **隔离**：能否用环境变量或参数，把配置目录和凭据整体指到 `<cosyee>/<id>-accounts/<acct>/`？凭据能否强制存成文件（不进系统钥匙串）？
2. **无头登录**：Cosyee 能不能在后台驱动登录，并把登录链接、设备码交给前端？可能的途径按优先级排列：
   - CLI 的 `login` 子命令；
   - 协议层的认证接口（ACP 的 `authenticate`，app-server 的 `account/login/*`）；
   - API Key 环境变量；
   - 最后才考虑用 PTY 驱动 TUI 里的 `/login`。
3. **登录态判定**：只看凭据文件，或者做一次轻量的协议调用（比如 ACP 的 `session/new` 会返回 `Authentication required` 类错误），能否判断出已登录、过期、未登录？要求不调用模型、不产生费用。
4. **委派运行**：无头协议、跳过权限（子代理一律全放行，只读只靠提示词）、模型、思考强度、系统提示词、续聊、取消、禁用它自带的子代理。

**选协议路线**：
- 有常驻协议（ACP 或 app-server），并且登录和账号接口也在这个协议里：走常驻路线（以 Codex/agy 为模板）。账号、额度、模型列表、委派共用一套连接，这是首选。
- 只有 stream-json：以 `claudeBackend.ts` 为模板，新建独立的 `<id>Backend.ts`，复用 `ClaudeStreamTranslator` 和 `ClaudeUsageAdapter`。**不要改 `ClaudeBackend` 本身**。
- 走 ACP 路线时，直接写一个 `AcpFlavor`（`delegate/acpPool.ts`，以 `codebuddyAcp.ts` / `agyAcp.ts` 为模板），不要再改 `AcpPool` 本体；钩子清单见 [touchpoints.md](references/touchpoints.md) 的「ACP 类 CLI 的快捷路线」。

### 开工前给用户的方案（模板）

```
后端 id / 显示名 / 图标来源
协议路线 + 理由
账号：隔离方式；登录方式（逐个列出，说明各自怎么驱动）；登录态判定；额度来源（没有就写「无额度接口」）
委派：参数映射表（全放行 / effort / systemPrompt / resume / 禁子代理；readOnly 不映射成权限）
用量：口径（增量还是累计、是否含 cache 和 reasoning、窗口来源、计费单位）
组件：安装和升级渠道
风险和阻塞项
```

用户说「可以」之后再开工（见记忆「先讨论再审批」）。**开工以后就一口气做完，中途不再逐步确认**。

## 阶段 1–7：实现

依赖顺序是 shared → 纯模块 → 账号 → 后端 → 组件和账本 → 装配 → 前端。每完成一层就跑一次 typecheck。

1. **shared 类型**：`protocol.ts`（后端 id、账号/登录/额度/CLI 状态类型、`ComponentId`、`ServerMsg`）、`ledger.ts`、`pricing.ts`、`usage.ts`。
2. **纯模块，配单测**：
   - 可执行文件定位：`delegate/<id>.ts`；
   - 协议类型和解析；
   - 事件翻译：翻成 ACP `session/update`，写成纯状态机；
   - `usage/<id>Usage.ts`：`CachePoint.id` 带 `<id>:` 前缀；
   - 凭据和额度解析：`accounts/<id>-status.ts`，只做纯解析。
3. **账号**：严格按 [accounts.md](references/accounts.md) 实现 `accounts/<id>-env.ts`、`accounts/<id>.ts`、`paths.ts`、`workspaces.ts`、HTTP 路由和 WS 通知。
4. **后端本体**：实现 `DelegateBackend`。要求如下：
   - `available()`、`availability()`、`accountAvailability(id)` 都从账号状态推导；
   - `onSession` 在发 prompt 之前调用；
   - 失败时抛 `BackendError`，带上 `sessionId` 和 `accountId`；
   - 响应 `signal` 取消；
   - 收到 `result` 后有宽限期兜底，或者走协议层的中断；
   - 用最宽的权限模式，高危命令也不能停下来问（只读只靠提示词，不做工具权限拦截）；
   - 禁掉 CLI 自带的子代理，并注入 `DELEGATE_ROLE_INSTRUCTIONS`；
   - 常驻路线额外实现 `prewarm` 和 `hold`。
5. **组件和账本**：
   - 组件：`delegate/<id>Cli.ts`（npm 用绝对路径，升级后调用 `retireAll()`）、`components/<id>.ts`，并注册到 `standaloneAdapters()` 和 `ComponentUpdater`。
   - 账本：`ledger/collect/<id>.ts`（额度快照），并在 `ledger/collect/delegate.ts` 里补上新后端。
6. **装配**：逐项过 [touchpoints.md](references/touchpoints.md)。顺手把三元表达式和写死的白名单改成查表。
7. **前端**：
   - 品牌图标；
   - 添加账号的入口（`AddTargetSeg`）和 `<Id>AccountDialog`；
   - 账号菜单、管理卡片、额度展示；
   - 子代理路线；
   - 花费统计和账本；
   - dev mock；
   - `client/ui/index.html` 组件列表加一行。

   UI 要精致，深色和浅色主题都要验证（见记忆「UI 质量与动效」）。

### 并行拆分（用 delegate，文件互不重叠）

阶段 1 和 2 完成、类型定下来以后，可以分成 3 个委派并行做：

| 委派 | 负责文件 | 交付物 |
|---|---|---|
| A 后端与组件 | `server/src/delegate/<id>*`、`usage/<id>Usage.ts`、`components/<id>.ts`、`ledger/collect/<id>.ts` 及对应测试 | 能 run、续聊、取消；可以升级 |
| B 账号 | `server/src/accounts/<id>*`、`paths.ts`、`workspaces.ts` 账号段、`http.ts` 账号路由及测试 | 登录、登录态、额度、增删改 |
| C 前端 | `web/src/**` 相关文件、`client/ui/index.html` 组件行 | 全套 UI 和测试 |

装配（`server.ts`、`manager.ts`、`runner.ts`、`routes.ts`、`record.ts`）由主线程最后统一做，避免冲突。给每个委派的提示词里都要附上：探测档案、shared 类型、对应的 reference 文件路径、要模仿的 Codex 文件。

## 阶段 8：验证（完成定义，每一项都要实际跑过）

- [ ] 根目录 `npm run typecheck` 和 `npm test` 全部通过；如果改了 `client/src-tauri`，`cargo test` 也要通过。
- [ ] 单测覆盖 [testing.md](references/testing.md) 里列出的全部矩阵。
- [ ] `COSYEE_<ID>_LIVE=1` 冒烟测试，在临时账号目录里跑通：登录流程能拿到链接或设备码、取消登录；委派一次、续聊一次、停止一次；高危命令不卡在权限询问上。
- [ ] 在 Cosyee 界面里实际走一遍（用 `cosyee:browser`）：
  - 添加账号，完成登录，账号卡片显示身份和额度；
  - 没有账号时，后端在路线里不可选，也不弹登录提示；
  - 选这个后端发起委派：浮层能显示过程，停止后不再显示后台运行，花费和上下文有数据；
  - 组件页能检查版本；
  - 用量账本里有记录；
  - 深色和浅色主题下，图标和对话框都正常。
- [ ] 补充 [backends.md](references/backends.md) 的档案，状态改为「已接入」；新踩到的坑补进 [pitfalls.md](references/pitfalls.md)；如果改动点有变化，更新 [touchpoints.md](references/touchpoints.md)。

## 提交

- 提交信息用中文，格式为 `feat: 接入 <名称> 作为子代理后端（<协议/进程模型>、多账号、额度、组件管理）`。正文用 `- ` 列表逐条写模块改动和设计原因。
- 验证通过后，直接提交并推送（见记忆「直接交付可用结果」）。
