> 注：本文档中的传输层方案（WS 直发任务、重连预算与 detail 兜底）已被 `docs/cross-machine-mailbox-plan.md` 替代。

# 跨机协同：把 tailnet 里的其他 Cosyee 当成委派后端

## Context
两台装了 Cosyee 的宿主机（如本机 Windows 与 Mac），各自的 agent 只了解自己的环境。现在靠手动在两边粘贴信息协调，慢、低效、易错。
目标：A 机 agent 像普通委派一样把任务交给 B 机 —— `delegate(agent: "mac-mini", prompt)`；B 机新建一个普通会话处理；B 这一轮的最终回复作为回执回到 A，生成 result_id、发完成通知、用 `delegate_result` 取结果；同一问题追问用 `delegate_send` 续进 B 的同一会话；`delegate_stop` 中止。远端对 A 完全是黑盒委派，委派卡片按通用委派显示进度。多台机器天然支持（每个请求带来源），B 想找 A 也是同样方式。

用户已定：不做广播 / 协同组 / 轮次限制 / 单独 collab skill；调用方不指定工作空间；B 上来自同一来源会话的会话在左侧列表归成虚拟分组；标题栏加「跨机协同」入口。

## 方案

### 1. 通信方式：A 服务端作为 WS 客户端连 B（不新造事件通道）
- B 在 Tailscale 模式（`COSYEE_HOST=tailscale`）下对 tailnet 免令牌，A 直接连 `ws://<B 的 tailnet IP>:7878/ws`，复用现有 `ClientMsg` / `ServerMsg`：`subscribe`、`send`（isNew / mode:'later' 排队）、`interrupt`、`queue.cancel`，接收 `event` / `status` / `replay` / `stop`。
- 「回执」= B 推回的这一轮 `result` 事件（服务端推送，A 不轮询）；断线重连后若这一轮已结束，用 `GET /api/sessions/:id/detail` 的 `lastReply` 兜底。A 侧的「信箱」就是现有委派结果存储（`res_xxx`）。
- B 端只新增两处：
  - `GET /api/collab/info` → `{ version, machine, workspace, defaults: SessionConfig }`，同时作为「对方是 Cosyee 且支持协同」的探测。
  - `ClientMsg.send` 增加可选 `peer?: { machine, sessionId, title }`；`Manager.send` 收到时写入 `state.json` 的 `sessionPeers[sessionId]`（每次请求刷新 title），`SessionSummary` 增加可选 `peer` 下发给列表。字段名用 `peer`，避开已有的 `CosyeeUserEvent.origin`。

### 2. 机器发现与代理类型
- 新模块 `server/src/collab/peers.ts`：复用 `TailnetNodes.overview()`，取在线、有 IP、非 android/ios 的 peers，对每台探测 `http://<ip>:7878/api/collab/info`（1.5s 超时，30s 缓存）；成功的就是可协同机器。本机别名取 overview 的 self 名。提供开发用环境变量 `COSYEE_COLLAB_PEERS="name=http://127.0.0.1:7880,..."` 覆盖发现结果（本地双实例联调用）。
- 每台可协同机器合成一个 `DelegateAgent`：name = 机器短名（与已有 agent 重名时加 `remote-` 前缀），description「在 <机器>（<OS>）上执行：由那台机器上的 agent 用它自己的环境处理，适合需要该机器文件、进程、网络、配置的任务」，`source:'userSettings'`，新增服务端可选字段 `remote: { machine }`。注入点 `listAllAgents/listAllAgentsAsync`（同步读 peers 缓存，后台定时刷新）。
- `delegate` 工具描述补一句：其他机器的代理名就是机器名，用 `delegate_agents` 查看。

### 3. 远端后端 `RemoteBackend`（`server/src/delegate/remote.ts`，id `'remote'`）
- `run(opts)`：
  1. 机器 = 续接时 `opts.accountId`，新会话时 `opts.routeAccountId`；从 peers 缓存解析 IP（找不到 → `BackendError('机器不在线')`）。
  2. 新会话：取 B 的 info，`cwd = info.workspace`、`config = info.defaults`，`sessionId = randomUUID()`；续接：用 `opts.sessionId`。立刻 `onSession(sessionId, machine)`。
  3. WS 连接 → `subscribe` → `send {sessionId, isNew, cwd, config, id: msgId, mode:'later', peer, text}`，text = 来源头 + prompt：
     ```
     ⟦跨机协同｜来自 {本机名}｜会话「{来源会话标题}」⟧
     以下是 {本机名} 上的 agent 发来的委派任务，不是用户本人输入。请在本机环境里处理；你这一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。
     ---
     {prompt}
     ```
  4. 等到 `cosyee_user` 事件的 `id === msgId`（这一轮开始）后，把后续 `event` 喂给现有 `ClaudeStreamTranslator`（`server/src/delegate/claudeBackend.ts:98`），产出的 ACP update → `onUpdate`、model → `onModel`、`result` → 返回 `BackendResult { response, stopReason, sessionId, accountId: machine, toolCalls }`；result 是错误 → `BackendError`。此前的事件（B 上用户自己的轮次）忽略。
  5. `signal` 中止：本轮已开始 → `{t:'interrupt'}`；仍在排队 → `{t:'queue.cancel', id: msgId}`。
  6. 断线：退避重连（2s/5s/15s/60s，累计上限 10 分钟），重连后重新 subscribe；`replay` 不转发给 onUpdate，只检查是否含本轮 result；B 已空闲且本轮已开始却没收到 result → 取 `detail.lastReply` 作为结果。
- 来源会话标题：`BackendRunOptions` 加可选 `origin?: { sessionId; title }`，由 jobs.ts 从父会话填入（标题经 `DelegateJobsOptions` 注入一个 `titleOf(sessionId)` 回调）。

### 4. 接入委派任务（跳过账号 / 额度体系）
- 注册：`server.ts` 的 `delegateBackends` 与 `backendFor` 守卫、`manager.ts` 的 `routeDeps` / `snapshotRouteDeps`、`runner.ts` 的 `backendFor` 识别 `'remote'`。
- 路由：`runner.ts` 的 `ctx().route(agentName)` 遇到带 `remote` 的 agent → 返回 `{ backend: remoteBackend, accountId: machine }`，不走 `SubagentRoute`。
- jobs.ts：`inferGroup` 对 remote 不回落 `'claude'`；续接前账号检查 / 换号 / 迁移、quota 记账、`fallbackRoute` 对 remote 全部跳过；并发 key 用 `remote:<machine>` 而不是本地 cwd；A 重启时 remote 任务走 `markRestartInterrupted`（不发续跑提示词，B 的会话照常跑完，模型可 `delegate_send` 追问结果）。
- 卡片显示：`protocol.ts` 的 `DelegateRunRoute.backend` 放宽为 `DelegateBackendId | 'remote'`，`delegateRouteOf` 放行 `'remote'`；`web/src/ui/flow/subagentLabels.ts` 加标签「远端」，账号位显示机器名；`web/src/ui/context/cost.ts` 的 `inferRunSource` 处理 remote。进度、工具步骤、模型、状态、停止按钮全部走现有链路。

### 5. 界面
- **左侧虚拟分组**：`sidebarUtil.ts` 新增 `groupByPeer(sessions)`，按 `peer.machine + peer.sessionId` 聚合，合成 `path = "peer:<machine>|<sessionId>"`、`name = "⇄ <机器> · <来源会话标题>"`、`virtual: true`；这些会话从工作目录分组中移出，虚拟组放在最前；复用折叠 / 搜索；虚拟组不显示组头删除按钮。
- **标题栏「跨机协同」按钮 + 面板**：Web 在 `MainApp` 的 `topActions` 加按钮与面板（仿 `TailnetPanel` 的 open/onClose/lazy/portal）；桌面 `client/src-tauri/src/titlebar.js` 工具组加同款按钮，经 `cosyee:*` 自定义事件打开。面板内容：可协同机器列表（名称、系统、版本、在线）、本机「跨机协同工作空间」设置（默认用户主目录）、收到的协同会话（点击跳转）。发出的委派看委派卡片，面板不重复。只用 `web/src/ui/kit` 组件与 tokens 变量，过设计棘轮。按用户偏好，先出面板静态稿给用户挑，再实现。
- 接口：`GET /api/collab/peers`、`GET/POST /api/collab/settings`（state.json 新增 `collab?: { workspace?: string }`，仿视频设置 `getVideoSettings/setVideoSettings`）。

## 验证
1. 单测：`remote.test.ts`（用 `ws` 起假 B：新会话、排队后开轮、忽略他人轮次、中止 / 撤回、断线重连取 lastReply、错误 result）；`peers.test.ts`（探测与缓存、覆盖变量）；agents 注入与重名；jobs 中 remote 路由不触发换号；`sidebarUtil.test.ts` / `Sidebar.test.tsx` 虚拟分组；state 的 peer / collab sanitize。
2. 全量：`npm test`、类型检查、设计棘轮（`web/src/styles/designSpec.test.ts`）。
3. 本机双实例联调：第二个实例 `COSYEE_PORT=7880`、独立 `COSYEE_HOME`；第一个设 `COSYEE_COLLAB_PEERS=test=http://127.0.0.1:7880`。跑通：`delegate(agent:"test")` → 卡片实时进度 → 完成通知 → `delegate_result` → `delegate_send` 追问续进同一会话 → `delegate_stop`；第二实例左侧出现「⇄ 本机名 · 会话标题」分组。
4. 真机：Windows ↔ Mac 双向各跑一次（双方都需升级到新版本）。
5. 完成后提交、推送、发版并验证（用户偏好）。

## Execution handoff

### 先做
- `git status` 显示 `server/src/http.ts`、`shared/src/protocol.ts`、`web/src/core/api.ts` 已有本方案之外的未提交改动（设计 API 相关）。开工前先看 `git diff` 这三个文件；提交时只提交本方案的改动，不确定归属时先问用户。
- 包管理用 npm（仓库有 package-lock.json；`pnpm-lock.yaml` 是未跟踪文件，不要用 pnpm）。
- 方案定稿后另存一份到 `docs/cross-machine-delegate-plan.md`。

### 要读 / 改的文件
| 文件 | 位置 | 做什么 |
|---|---|---|
| `server/src/delegate/backend.ts` | :18-56 `BackendRunOptions`、:58-68 `BackendResult`、:71-82 `BackendError`、:84-111 `DelegateBackend` | 实现接口；`BackendRunOptions` 加 `origin?: { sessionId: string; title: string }` |
| `server/src/delegate/claudeBackend.ts` | :79-97 `TranslatedResult`/`TranslateStep`、:98-267 `ClaudeStreamTranslator.push(msg): TranslateStep`、:863-910 translator 驱动 onUpdate/onModel 的方式 | 远端复用同一 translator |
| `server/src/delegate/agents.ts` | :10-27 `DelegateAgent`、:421-431 `mergeBuiltinAndDisk`、:434/:439 `listAllAgents(Async)`、:491 `resolveAgent`、:521 `formatAgentList` | 加 `remote?: { machine: string }`；注入动态 agent（模块级 `setRemoteAgentsProvider(() => DelegateAgent[])`） |
| `server/src/delegate/mcp.ts` | :41 `FEATURED_AGENTS`、:44-48 占位与提示、:90-102 `delegateTool` | 描述补一句远端代理说明 |
| `server/src/delegate/jobs.ts` | :84 backendFor 选项；:1267-1293 `markRestartInterrupted`、:1295-1348 `resumeInterruptedJob`、:1364-1437 restore；:1666-1675 新任务选路线；:2052/:2068/:2081 并发 key；:2290-2302 `inferGroup`；:2356-2428 `switchAccount`；:2463-2570 loop 续接与账号检查；:2655-2828 构建 opts；:2897/:2945-2957 quota；:2984-3019 换号；:3035 fallback | remote 特判（见方案 4）；opts 填 `origin` |
| `server/src/delegate/limiter.ts` | :5、:21-30 | 并发 key 支持 `remote:<machine>` |
| `server/src/claude/runner.ts` | :765-767 `backendFor`、:781-795 `anyAvailableBackend`（remote 不参与）、:978-1015 `ctx()`/`route` | remote 路由 |
| `server/src/claude/manager.ts` | :880-949 `handle`、:1157-1179 `send`、:2601-2602 `routeDeps`、:2627-2628 `snapshotRouteDeps` | 识别 remote；send 存 `peer` |
| `server/src/server.ts` | :569 `delegateBackends`、:639 守卫、:211 端口、:1295-1348 WS 升级 | 注册 RemoteBackend，传入 peers 与 titleOf |
| `server/src/security.ts` | :24-30、:69-84、:102-161 | 只读：确认 tailscale 模式下 A→B 的 WS（无 Origin、Host=IP:7878）能通过 |
| `server/src/tailnet/nodes.ts` | :8、:25-42 `toNode`、:111-123 `probe`、:125-142 `overview()` | peers 复用 overview |
| `server/src/workspaces.ts` | :14-35 状态字段、:91-93 可选单项、:535 默认值、:750-751 sanitize、:933-945 `getVideoSettings/setVideoSettings` 模板 | 加 `sessionPeers`、`collab` |
| `server/src/sessions.ts` | :287-302 `SessionFlags`、:487-499 `placeholder`、:501-515 `summarize` | spread `peer` |
| `server/src/http.ts` | :1184-1189 视频设置模板、:1245 tailnet status、:1667-1679 bootstrap、:1831-1833 detail | 新增 `/api/collab/info`、`/api/collab/peers`、`/api/collab/settings` |
| `shared/src/protocol.ts` | :38-53 `SessionSummary`、:2085-2106 `ClientMsg.send`、:2107-2111 interrupt/queue、:2227 已有 `origin`（不要复用）、:2262-2310 `DelegateRunRoute`/`delegateRouteOf`、:2438-2498 `ServerMsg` | 加 `PeerOrigin` 类型与字段；放行 remote 路线 |
| `web/src/ui/sidebar/sidebarUtil.ts` | :20-54 | `groupByPeer`，`WorkspaceGroup` 加 `virtual?` |
| `web/src/ui/sidebar/Sidebar.tsx` | :79-100 折叠、:89-94 分组、:145-180 渲染 | 虚拟组前置、无删除按钮 |
| `web/src/ui/sidebar/Sidebar.test.tsx` | :1-41 挂载方式、:163-184 分组用例 | 加虚拟分组用例 |
| `web/src/app/MainApp.tsx` | :74、:329-388 tailnet 面板状态、:2331-2395 `topActions`、:2645-2678 面板挂载 | 加跨机协同按钮与面板 |
| `web/src/ui/tailnet/TailnetPanel.tsx` | :156、:278-349、:1357 | 面板模板 |
| `client/src-tauri/src/titlebar.js` | :229、:392-405、:433、:466、:495 | 桌面标题栏按钮 |
| `web/src/ui/flow/subagentLabels.ts` :4-12、`web/src/ui/context/cost.ts` :160-170 | | remote 标签 |
| `web/src/core/api.ts` | :139-140、:549-550 模板 | collab 接口 |
| `design/ui-spec.md` :114-129、`web/src/styles/designSpec.test.ts` :16-31 | | UI 约束：禁硬编码颜色 / 字号 / 行内样式 / 自造按钮卡片；新增违规不得超基线 |

### 步骤与依赖
1. shared 类型（PeerOrigin、SessionSummary.peer、ClientMsg.send.peer、remote 路线）
2. B 端：state 存储 + `Manager.send` 存 peer + sessions 下发 + `/api/collab/info`、`/api/collab/settings`
3. `collab/peers.ts` + `/api/collab/peers`
4. `RemoteBackend` + 单测
5. agents 注入 + runner 路由 + jobs / limiter / server / manager 特判
6. 前端标签与路线
7. 侧栏虚拟分组 + 测试
8. 面板静态稿给用户挑 → 实现面板与桌面按钮
9. 全量测试 + 双实例联调 + 真机
10. 提交、推送、发版

步骤 2、3、7 可并行；4 依赖 1；5 依赖 3、4。

### 已否决的做法
- 扩展 `DelegateBackendId` 加 'remote'：会牵动路线设置、账号、账本、探测、迁移等大量位置，设置页还会出现空项。
- 新增 HTTP 推送 / 轮询接口传事件：WS 协议已有事件、replay、排队、停止，重造会变成两套状态机。
- 单独的 collab skill（send / reply / result 三命令）：用户要求完全复用委派机制。
- 协同组、广播、轮次限制：用户明确说不需要。
- 调用方指定工作空间：A 不了解 B 的目录；B 用自己的「跨机协同工作空间」设置。
- 远端进度不同步到卡片：用户要求按通用委派卡片显示。
- 探测 7879（客户端管理口）或纯 TCP：不能证明 7878 上是支持协同的 Cosyee。

### 风险与不确定点
- B 必须以 Tailscale 模式运行，否则 A 连不上；不支持带令牌的远程模式（本期不做）。
- 需实测 B 的 WS 事件经 `ClaudeStreamTranslator` 后字段完整（工具调用 / 结果 / 用量）。
- `delegate_send` 续跑时进度复用原 toolUseId，可能挂在原卡片上（委派调查的推断），联调时确认。
- B 重启：原轮无 result，B 自动开续接轮；按「本轮开始后下一个 result」认作结果，需联调验证。
- A 重启：remote 任务标为中断，不自动续接（本期接受）。
- 来源会话改名 / 删除：组名只在下一次请求时刷新，不实时同步（比讨论时说的「跟着更新 / 标已删除」简化）。
- `listAllAgents` 是同步接口，peers 探测异步：靠缓存 + 后台刷新，服务刚启动时可能暂时列不出机器。
