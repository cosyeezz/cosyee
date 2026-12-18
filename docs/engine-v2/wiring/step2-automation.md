# engine-v2 第 2 步：定时任务自动化、提醒与通知接线

## 范围与文件

原接线包新增以下文件，未修改旧生产文件。

| 文件 | 职责 |
|---|---|
| `server/src/engine/host/automation.ts` | 旧 `scheduler/executors/agent.ts` 的新版 `executeAgent(payload, run, deps)`；统一走 `engine/consumers/automation.ts` 的 `executeAgent`，保留旧签名、`onSession`、abort 行为和 `ExecutionResult` 契约；提供默认强度解析和报告合并。 |
| `server/src/engine/host/notice.ts` | 注入式系统通知：`sendNotice(sessionId, text, deps, fallbackCwd?)` / `createNotice(deps)`；会话不存在返回 `false`，投递失败告警后返回 `false` 不抛出；告警回调自身抛错也被隔离。 |
| `server/src/engine/host/notify.ts` | 旧 `scheduler/notify.ts` 的替代版：`notifyRun(task, run, stopped, notice, broadcast)`，广播协议和渠道过滤完全保留。 |
| `server/src/engine/host/remind.ts` | 旧 `scheduler/executors/remind.ts` 的替代版：`executeReminder(payload, notice)`，结果文本和结构不变。 |
| `server/src/engine/host/automation.test.ts` | 新执行器、默认强度、未知引擎、报告合并、取消/超时、提醒/通知测试（假引擎，无真实 CLI/账号）。 |
| `server/src/engine/host/notice.test.ts` | notice / notify / remind 的假投递和广播测试。 |

验收修复另改了 `server/src/engine/consumers/automation.ts` 和 `automation-oneshot.test.ts`，处理会话打开或复用期间的取消（见第 19 条）。host 公共 `index.ts`、`scheduler/**`、`claude/manager.ts`、`engine/runtime/**`、`engine/adapters/**`、`shared/**` 均未改动。

## 模块接口与装配注入

### 1. `automation.ts`

```ts
export type AgentPayload = AutomationPayload;   // 旧 Agent + 可选 machine
export type AgentRun = AutomationRun;
export interface AgentDeps {
  registry: EngineRegistry;
  toolkitCommand: string;
  defaultEffort?: (backend: EngineType) => string | undefined;
  report?: (runId: string) => AgentReport | undefined;
}
export function legacyDefaultEffort(backend: EngineType): string | undefined;
export function mergeAgentReport(result: ExecutionResult, report: AgentReport | undefined): ExecutionResult;
export function executeAgent(payload: AgentPayload, run: AgentRun, deps: AgentDeps): Promise<ExecutionResult>;
```

- 执行器只做三件事：计算默认 effort；调用 `consumers/automation.ts` 的 `executeAgent`；读取 `deps.report(run.id)` 并合并结果。所有会话打开/复用、账号绑定、`kind='automation'`、`unattended`、资源限制、提示词追加和 `runTurn` 都走 consumer，不按引擎名写执行分支。
- `payload.effort` 显式给出时优先；否则用 `deps.defaultEffort`，缺省用 `legacyDefaultEffort`。
- 默认努力兼容表：`claude → 'low'`；旧委派后端 `agy / codex / codebuddy / dsh / pi → 'none'`。`kirocli` 在新层没有 effort 能力（旧驱动也忽略该字段），未知的新引擎类型不猜值，返回 `undefined` 让引擎使用自己的默认强度；这样无 effort 能力的陌生引擎也能直接作为自动化目标。装配层可注入能力感知的 `defaultEffort` 覆盖（返回 `undefined` 即不传 effort）。
- 报告合并：`mergeAgentReport` 与原 `tasks.ts:369-371` 完全相同——报告覆盖 `status/summary`，报告无 `summary` 时保留执行摘要。装配时可传 `report` 让 host 合并；也可不传而继续由 `tasks.ts` 合并，两者结果一致。`report` 只在正常 resolve 后读取，abort 抛出不读取。
- 超时由调度器侧 `AbortController` 触发（`tasks.ts:340-347`）。consumer 在打开会话前、打开或复用返回后、复用配置完成后检查取消。取消时的清理范围和等待点见第 19 条。host 原样传递取消原因。

装配示例：

```ts
import { executeAgent, legacyDefaultEffort, type AgentDeps } from './engine/host/automation.js';

const deps: AgentDeps = {
  registry,
  toolkitCommand: config.toolkitCommand,
  // 缺省即 legacyDefaultEffort；需要按实际模型能力覆盖时再显式传入
  defaultEffort: legacyDefaultEffort,
  report: (runId) => reports.get(runId),
};

const result = await executeAgent(payload, {
  id: run.id, taskName, number, backendAccount, signal,
  onSession: (sessionId, accountId) => { /* 原有 run.sessionId/backendAccount 回写 */ },
}, deps);
```

### 2. `notice.ts`

```ts
export type NoticeDeliveryResult = 'ok' | 'not_found';
export interface NoticeMessage {
  sessionId: string; text: string; source: 'system'; mode: SendMode; fallbackCwd?: string;
}
export type NoticeDeliver = (message: NoticeMessage) => Promise<NoticeDeliveryResult>;
export interface NoticeDeps {
  deliver: NoticeDeliver;
  mode?: SendMode;              // 缺省 'queue'
  warn?: (message: string, error: unknown) => void;
}
export interface NoticeSender {
  sendNotice(sessionId: string, text: string, fallbackCwd?: string): Promise<boolean>;
}
export function sendNotice(sessionId: string, text: string, deps: NoticeDeps, fallbackCwd?: string): Promise<boolean>;
export function createNotice(deps: NoticeDeps): NoticeSender;
```

- `createNotice(deps).sendNotice(sessionId, text)` 是旧 `Manager.sendNotice(sessionId, text)` 的直接替代；也可直接调 `sendNotice(sessionId, text, deps)`。
- 语义：`deliver` 返回 `'ok'` → `true`；返回 `'not_found'` → `false`（不告警）；`deliver` 抛错 → 告警并返回 `false`（不向调用方抛出）；`warn` 自身抛错也被隔离，仍返回 `false`。告警前缀改为 `[notice] 补发内部通知失败 (前 8 位):`，可通过 `warn` 注入日志实现。
- 新层没有旧 `Manager` 的 cwd/默认 config 补发逻辑：`deliver` 必须由装配层按会话层实现；`mode` 缺省 `'queue'`（空闲开始、忙碌排队，对应旧 `next` 在新层最接近的通用语义；旧层的 `next`/steer 能力差异见下文风险）。
- 装配层用 `MainSessions` 实现 `deliver` 的示例：

```ts
import { randomUUID } from 'node:crypto';
import { EngineFault } from '../contract.js';
import { createNotice } from '../host/notice.js';
import type { MainSessions } from '../consumers/main.js';

const notice = createNotice({
  deliver: async ({ sessionId, text, source, mode }) => {
    if (shuttingDown) return 'not_found'; // 对应旧 Manager shuttingDown 直接 false、不告警
    try {
      await sessions.deliver(sessionId, {
        messageId: randomUUID(),
        content: [{ type: 'text', text }],
        source,
        mode,
      });
      return 'ok';
    } catch (error) {
      if (error instanceof EngineFault && error.code === 'SESSION_NOT_FOUND') return 'not_found';
      throw error; // notice 统一告警并返回 false
    }
  },
});
```

- 广播说明：`MainSessions.deliver` 会把消息交给引擎会话，产生消息/会话事件；会话帧广播由 `EngineSocketBridge` 的订阅负责，全局 `sessions.changed`/侧栏刷新仍由宿主入口负责。旧 `sendNotice` 经 `sendInternal` 触发的会话事件在新层由这条链产生。`fallbackCwd` 原样传给 `deliver`；若装配层需要保留旧“没有会话时按 fallbackCwd 补建会话”的行为，应在知道目标 `type/account` 时用 `sessions.deliver(id, message, create)` 补建，否则按 `not_found` 处理。`MainSessions.deliver` 若带 `create`（`NewSession`）可补建 `chat` 会话，注意新层 `create` 需要 `type` 等字段，不能只凭 cwd。

### 3. `notify.ts` 与 `remind.ts`

- `notifyRun(task, run, stopped, notice, broadcast)`：事件集合、levels 映射、`notify.on` 过滤、`run.changed !== false` 的 success 条件、`stoppedReason ?? '任务已停止'`、`run.summary ?? run.status`、`channels` 过滤掉 `session` 后广播、`notify.sessionId ?? originSessionId` 优先、仅 `channels` 含 `session` 且有会话 ID 时异步发送并吞掉错误，全部与旧实现一致。
- `executeReminder(payload, notice)`：`sendNotice(payload.sessionId, payload.text)` 为 true 返回 `{status:'ok', summary:'已发送提醒', sessionId}`，否则返回 `{status:'fail', summary:'会话不存在或无法接收提醒', sessionId}`，与旧实现一致。

装配示例：

```ts
notifyRun(task, run, stopped, notice, broadcast);
const result = await executeReminder(payload, notice);
```

## 切换到旧调度器的调用点（本次未改）

以下文件仍是旧实现；切换时按此清单修改：

| 文件:行 | 现在 | 切换后 |
|---|---|---|
| `server/src/scheduler/tasks.ts:3` | 只读 `Manager` 类型用于依赖 | 去掉旧 manager 依赖，改用 `NoticeSender`（以及装配层的 registry/toolkitCommand） |
| `server/src/scheduler/tasks.ts:8-12` | import 旧 `executors/agent`、`executors/remind`、`notify` | 改为 `../engine/host/automation.js`、`../engine/host/remind.js`、`../engine/host/notify.js` |
| `server/src/scheduler/tasks.ts:18-19` | `Dependencies extends Omit<AgentDeps,'manager'>` 且 `manager: ... & Pick<Manager,'sendNotice'>` | 注入新 `AgentDeps` 的 `registry/toolkitCommand/defaultEffort?/report?` 与 `notice: NoticeSender`；如保留 manager 供其他用途，另接 `notice` |
| `server/src/scheduler/tasks.ts:228` | `notifyRun(..., this.deps.manager, ...)` | 传 `this.deps.notice` |
| `server/src/scheduler/tasks.ts:333` | 同上 | 传 `this.deps.notice` |
| `server/src/scheduler/tasks.ts:357` | `executeReminder(payload, this.deps.manager)` | `executeReminder(payload, this.deps.notice)` |
| `server/src/scheduler/tasks.ts:358-367` | `executeAgent(payload, run, this.deps)`（旧 deps 形状） | `executeAgent(payload, run, {registry, toolkitCommand, defaultEffort?, report?, ...})`；保留 `run` 的 `onSession` 回写和 report Map 合并（或传 `report` 给 host 后删除 369-371 的重复合并） |
| `server/src/scheduler/tasks.ts:369-371` | 读取 `reports` 合并 | 可保留，或改为 host 的 `report` 注入；不要两边使用不同报告源 |
| `server/src/scheduler/tasks.ts:429` | `notifyRun(..., this.deps.manager, ...)` | 传 `this.deps.notice` |
| `server/src/scheduler/tasks.ts:49,185-189,351,381` | report Map 初始化/写入/删除 | 若用 `deps.report` 注入，仍保持同一 Map 生命周期（执行前占位、结束时删除） |
| `server/src/scheduler/spec.ts:96` | `isDelegateBackendId(backend)` 拒绝新引擎类型 | 改为接受注册中心里的新引擎类型（或按装配配置校验），否则未知引擎不能在调度器创建 |
| `server/src/scheduler/spec.ts:99` | 拒绝 `claude + readOnly` | 新 consumer 已支持 `claude` 只读（`restrictedResources` 禁 edit），切换后可放行并更新对应错误测试 |
| `server/src/scheduler/tasks.test.ts:38` | 测试夹具 `manager: { sendNotice }` | 换成 `notice` 夹具或同时注入旧 manager 适配器 |
| `server/src/server.ts` 装配处 | 给 `ScheduleService` 传旧 `AgentDeps`/manager | 传入新 `registry`、`toolkitCommand`、`NoticeSender`（由 `createNotice` + `MainSessions` 构成）、可选 `defaultEffort`/`report` |

## 新旧行为差异

| # | 差异 | 旧行为 | 新行为 | 影响 | 是否接线待办 |
|---|---|---|---|---|---|
| 1 | 执行路径统一 | 旧 `scheduler/executors/agent.ts` 有 `claude` 专用 `deliverSessionMessage/onTurnEnd` 分支和其他后端的 `backendFor` 分支。 | 新 host 只有 `executeAgent` 一条路径，全部走 `consumers/automation.ts`，不再有 Claude 特判或旧 `DelegateBackend`。这不是按引擎名执行的业务分支；`legacyDefaultEffort` 只保存旧默认强度兼容表，且可被依赖注入覆盖。 | 所有引擎共用打开/复用/资源/回合逻辑；默认强度可覆盖，不按引擎写业务分支。 | 是：切换 `tasks.ts` 调用点到 host `executeAgent`，装配 `registry`/`toolkitCommand`。 |
| 2 | 会话类型与复用 | 旧 Claude 自动化经 `deliverSessionMessage` 建的是普通主会话（`chat`，侧栏历史 JSONL），可被普通会话复用。 | 新会话 `kind='automation'`、`unattended=true`、`ephemeral=false`，进入新 registry/SQLite；`resumeSession` 要求 `kind==='automation'`（`consumers/session.ts:57`），普通 `chat` 会话返回“用途不匹配”，新 automation 会话也不会自动出现在旧 `sessions.list` 的侧栏数据源中。 | 旧 `chat` 会话不能作为 `session:'reuse'` 的目标；新 automation 会话需后续会话列表接线/历史适配后才可见。 | 是：接入会话列表/侧栏与历史适配，迁移旧任务时复核复用目标与会话类型。 |
| 3 | 权限模式 | 旧 Claude 自动化传 `permissionMode:'auto'`（旧 runner 的 auto 最终也是 bypassPermissions，但会话是普通交互会话，仍有 ask/plan 工具）。 | 新 Claude 适配器启动始终带 `--allow-dangerously-skip-permissions --permission-mode bypassPermissions`；自动化会话 `unattended=true`，资源层移除 ask/plan 工具，且适配器禁止进入 plan 模式（`runtime/operations.ts:116`）。其他引擎的权限由各自新适配器决定。 | 自动化 Claude 会话不能提问/进入计划模式；其他引擎权限与工具过滤未在本次真实 CLI 验证。 | 是：第 3 步实机复核各引擎权限模式与 `unattended` 工具过滤。 |
| 4 | 默认强度 | 旧 Claude 默认 `'low'`，旧非 Claude 委派后端默认 `'none'`；旧 Claude 复用普通会话时 `handoff.effort` 被忽略，不会改既有会话强度。 | host 维护旧后端的默认强度表和解析器（`server/src/engine/host/automation.ts:24-35`），优先取显式 `payload.effort`，缺省时才用 `deps.defaultEffort` 或内置解析器注入默认值（`host/automation.ts:57-59`）。`kirocli` 在新层无 effort 能力，旧后端也忽略该字段，内置解析器对它和未知引擎均不传默认值。consumer 复用会话时，只有收到的 `effort` 非空且与现值不同时，才把它加入 `configure` 的变更项（`server/src/engine/consumers/automation.ts:29,48-56`）。 | 复用已有 automation 会话可能被按默认强度改组；未知引擎不再收到可能不支持的 effort。 | 是：装配层按实际模型能力注入 `defaultEffort`（返回 `undefined` 可关闭默认注入），并复核复用会话语义。 |
| 5 | 错误与摘要文本 | 未注册/未知后端旧返回 `{status:'fail', summary:'未知委派后端'}`；旧 Claude 按 `deliverSessionMessage` 结果返回 `'会话工作目录不可用'` / `'目标会话不存在'`；旧非 Claude 对非成功 stopReason 在无文本时返回 `'回合结束：<stopReason>'`；旧 `BackendError` 的 `sessionId/accountId` 专用保留；摘要由 `finish` 截断 500 字。 | 新 registry 抛 `ENGINE_UNAVAILABLE`，consumer 转 `{status:'fail', summary:'引擎未注册'}`（EngineFault.message）；打开/复用失败返回具体 `EngineFault.message`（如“会话不存在”“指定账号不可用”“工作目录…”）；回合失败用 `end.error?.message ?? end.text ?? '任务被中断'`；`sessionId/accountId` 改为 consumer 的已绑定局部变量；摘要仍截断到 500 字，长输出保留在 `output`。 | 失败文案与 `sessionId/accountId` 来源变化；打开/复用失败时 `sessionId` 可能仍是复用的目标 ID、`accountId` 为空。依赖旧文案的展示/判断需同步。 | 否（新 consumer 已统一）；如前端/报告按旧错误文本匹配需复核。 |
| 6 | 账号校验 | 旧非 Claude 用 `routeAccountId`（与新层 `account` 语义不同），路由可按路线换号；旧 Claude 用 `payload.account || defaultClaudeAccount()`。 | 新层只保留一个实际绑定账号，校验 `payload.account`（目标绑定）、`run.backendAccount`（复用绑定）、目录和 `kind`；显式坏账号/不匹配都返回 fail，不悄悄换账号；复用要求目标 `payload.account` 与 `run.backendAccount` 都与会话一致（`consumers/automation.ts:34-47`、`consumers/session.ts:21-28,50-68`）。 | 显式指定错误账号或历史绑定不一致会失败，不再自动换号；调度器记录的 `backendAccount` 必须与实际绑定一致。 | 是：切换时确认 `payload.account` 与 `state.backendAccount` 的旧数据迁移/校验规则。 |
| 7 | 报告合并 | 旧 `tasks.ts` 在 `Promise.race` 后统一合并 `reports` Map。 | 新 host 提供相同规则的 `deps.report`/`mergeAgentReport` 注入，未注入时行为与旧相同；`attention` 只能由报告/判定产生，执行器自身只会 ok/fail，报告不会在 abort 时读取。 | 两种合并方式结果一致；不要两边使用不同报告源。 | 是：切换 `tasks.ts` 时二选一（保留旧合并或改由 host `report` 注入），并保持 Map 生命周期。 |
| 8 | 只读 | 旧执行器靠 `payload.readOnly` 传给旧后端（且 `spec.ts:99` 禁止 claude 只读）。 | 新 consumer 统一用 `restrictedResources(undefined, readOnly)` 禁用 `edit` 类别（`consumers/automation.ts:28`），对 Claude 同样生效。 | Claude 也可只读自动化；旧 spec 的拒绝不再符合新能力。 | 是：放开 `server/src/scheduler/spec.ts:99` 的 claude 只读拒绝并更新对应测试。 |
| 9 | 通知/提醒 | 旧 `Manager.sendNotice` 依赖 Manager 内存 cwd/config 并用 `sendInternal` 的默认 mode（next/插话语义）；无配置回落 `{model:'sonnet',effort:'medium'}`；日志前缀 `[manager]`。 | 新 `notice` 只定义带 `mode` 的注入接口，缺省 `'queue'`（空闲启动/忙碌排队），不直接读 Manager cwd/config；不存在返回 false、异常 warn 后 false 的返回语义保留；旧默认配置不再由通知层提供，新层保留目标会话既有配置，除非装配层显式创建。旧广播 `schedule.notify` 字段/级别/频道过滤/会话消息文本完全保留，会话通知失败仍吞掉；日志前缀改为 `[notice]`。 | 通知行为依赖注入的 `deliver`；默认 `queue` 与旧 `next` 插话语义不同；默认配置不再由通知层兜底。 | 是：装配 `NoticeDeliver`（`MainSessions`）、选择 `mode`、处理默认配置/补建策略，并把 `tasks.ts` 的 `notify`/`remind` 切到 `NoticeSender`。 |
| 10 | 依赖形状 | 旧 `AgentDeps` 有 `manager`、`backendFor`、`defaultClaudeAccount`、`toolkitCommand`；`remind`/`notify` 接收 `Pick<Manager,'sendNotice'>`。 | 新 `AgentDeps` 改为 `registry`、`toolkitCommand`，可选 `defaultEffort`、`report`；`remind`/`notify` 接收 `NoticeSender`。 | 调用点与测试夹具需按新形状装配，不再依赖旧 Manager/DelegateBackend。 | 是：更新 `tasks.ts`、`server.ts` 装配与 `tasks.test.ts` 夹具。 |
| 11 | 默认模型 | 旧 Claude 自动化用 `manager.defaultConfigForAccount(toId, account).model` 补默认模型（`server/src/scheduler/executors/agent.ts:38`，实现见 `server/src/claude/manager.ts:2274-2280`）。 | 新 consumer 只在显式 `payload.model` 时传 `settings.model`（`server/src/engine/consumers/automation.ts:29`），未指定时交给引擎默认模型。 | 未指定 model 时可能由引擎/账号默认模型决定，与旧 Claude 账号配置解析结果不同。 | 是：如需保持旧默认模型，装配层/任务迁移时显式补齐 `payload.model`。 |
| 12 | onSession 时机与参数 | 旧 Claude 路径在投递前就调用 `onSession(toId)` 且不带 `accountId`（`server/src/scheduler/executors/agent.ts:39`；非 Claude 路径把 `onSession` 交给 `backend.run`，见 `agent.ts:76`）；旧 Claude 即使投递失败也已调用 `onSession(toId)` 并在失败结果中带回 `sessionId: toId`（`agent.ts:39,58`）。 | 新 consumer 在打开/复用、绑定校验与配置完成后才调用 `run.onSession(sessionId, accountId)`（`server/src/engine/consumers/automation.ts:58-60`），此前失败不调用；新开会话失败时新 consumer 返回的 `sessionId` 为 `undefined`（`automation.ts:30-31,72-73`）。 | 调度器写回 `run.sessionId/backendAccount` 更晚；打开/校验失败时 run 不再记录目标 sessionId。 | 否；切换 `tasks.ts` 时确认取消后忽略回写的逻辑仍按新时机工作。 |
| 13 | 非 EngineFault 异常摘要 | 旧非 Claude 路径对普通 Error 取 `error.message.slice(0, 500)`（`server/src/scheduler/executors/agent.ts:84-88`，具体 `:86`）；旧 Claude 的异常由 `server/src/scheduler/tasks.ts:372-377` 捕获为 `error.message`，随后在 `finish` 截断到 500。 | 新 consumer 只有 `EngineFault` 才保留 `message.slice(0, 500)`，其他异常摘要统一为 `自动化执行失败`（`server/src/engine/consumers/automation.ts:70-75`，具体 `:74`）。 | 非 EngineFault 的运行时错误不再把具体 message 暴露到任务摘要。 | 否；若产品需要展示其他异常详情，应在引擎侧包装为 `EngineFault` 或另调 consumer。 |
| 14 | 复用校验更严格 | 旧 Claude 复用已有会话时按 `toId` 找到会话即用，`createCwd` 只在目标不存在时使用、`handoff`（账号/模型）也只在新建时应用（`server/src/claude/manager.ts:2143-2150,2171-2189`；调用见 `server/src/scheduler/executors/agent.ts:54-59`），因此忽略既有会话的 cwd 和 account，也不校验账号是否禁用/auth-required。 | 新 `resumeSession` 拒绝绑定账号为 `disabled` 或 `auth-required` 的会话（`server/src/engine/consumers/session.ts:63-67`）；consumer 还要求 `run.backendAccount` 与会话绑定一致且 `payload.cwd` 与 `info.cwd` 相同（`server/src/engine/consumers/automation.ts:45-47`），并要求 `kind==='automation'`。 | 旧任务若复用普通会话、账号禁用/需重登、或 cwd 已变，会直接失败（`CONFLICT`/`ACCOUNT_UNAVAILABLE`/用途不匹配）。 | 是：切换前清理/迁移旧 `reuse` 任务的目标会话、cwd 与 backendAccount。 |
| 15 | 投递模式 | 旧 Claude 调用 `deliverSessionMessage` 传 `mode: 'later'`（`server/src/scheduler/executors/agent.ts:55`）。 | 新 consumer 写消息用 `mode: 'queue'`（`server/src/engine/consumers/automation.ts:61-64`，具体 `:62`）。 | 统一按新层 `SendMode.queue` 语义（空闲启动、忙碌排队），不再经过旧 `later` 分支。 | 否。 |
| 16 | 通知关闭/无 cwd 时的返回 | 旧 `Manager.sendNotice` 在 `shuttingDown` 时直接静默返回 `false`（`server/src/claude/manager.ts:7537`），无 cwd 或目录不存在时也静默返回 `false`（`manager.ts:7541-7547`），只有 catch 才告警（`:7551-7553`）。 | 新 `notice.sendNotice` 把这些判断交给注入的 `deliver`：`'not_found'` 返回 `false` 且不告警，抛错才告警并返回 `false`（`server/src/engine/host/notice.ts:40-56`）；告警回调自身抛错也被吞掉。装配示例把 `shuttingDown` 映射为 `'not_found'`（本文档 `:92-108`）。 | 是否静默/告警取决于 `deliver` 的返回值与抛错；装配映射错误会产生多余告警或漏告警。 | 是：装配层按示例实现 `deliver`（`shuttingDown`→`not_found`，会话不存在→`not_found`）。 |
| 17 | fallbackCwd 透传 | 旧 `Manager.sendNotice` 用 `fallbackCwd` 在 `dirExists` 时补会话 cwd 后再 `sendInternal`（`server/src/claude/manager.ts:7539-7549`），必要时补建会话。 | 新 `notice` 不查目录也不建会话，只把 `fallbackCwd` 作为 `NoticeMessage.fallbackCwd` 原样透传给 `deliver`（`server/src/engine/host/notice.ts:41-48`，具体 `:46`）。 | 目标会话不存在时通知不再自动补建会话；是否补建及需要的 `type/account` 由装配层决定。 | 是：若保留旧补建语义，装配层在 `deliver` 内按 `fallbackCwd` 调用 `sessions.deliver(..., create)`；否则按 `not_found`。 |
| 18 | 新增 payload.machine | 旧 `ScheduleTaskPayload` 的 agent 分支没有 `machine`（`shared/src/schedule.ts:134-146`），跨机由任务级 `spec.machine` 另行路由（`shared/src/schedule.ts:159`、`server/src/scheduler/tasks.ts:203-205,262-302`）。 | 新 `AutomationPayload` 增加可选 `machine?: string`（`server/src/engine/consumers/automation.ts:8`）并传给目标 `machine: payload.machine`（`automation.ts:27`）。 | 自动化目标可选择机器；任务级跨机路由与 `payload.machine` 并存，需避免不一致。 | 是：调度器切换/跨机使用 `payload.machine` 时校验来源与任务级 `spec.machine` 的一致性。 |
| 19 | 打开或复用会话时取消 | 旧 Claude 的 `onSession(toId)` 只交出预生成的 UUID（`server/src/scheduler/executors/agent.ts:35-39`）；`findCwd` 返回后立即检查取消，到 `sendInternal` 前没有其他等待点，因此查找期间取消不会建会话（`server/src/claude/manager.ts:2171-2194`）。旧 Codex 和 ACP 在打开后先调用 `onSession` 再检查取消，未关闭新会话（`server/src/delegate/codexAppServer.ts:1152-1158`、`server/src/delegate/acpPool.ts:1346-1353`）。调度器取消后忽略 `onSession` 回写，`Promise.race` 也可能先于会话打开返回（`server/src/scheduler/tasks.ts:360-369`）。 | 新 consumer 在打开/复用返回时若已取消，跳过 `onSession` 和投递；只对本次新建的空会话调用一次 `remove()`（首次指定 `reuse` 但没有 `sessionId` 也走新建），删除失败时告警并尝试 `close()`，关闭也失败再次告警，始终抛出原取消原因；已有会话不删除也不关闭（`server/src/engine/consumers/automation.ts:26,33-44,79-97`）。删除成功后同一句柄再 `remove()` 报 `SESSION_CLOSED`（`runtime/session.ts:86-97,122`）。 | 新建取消清理后不留记录，结果与旧 Claude 一致；删除失败可能留下未关联运行的持久化记录；打开/复用/配置/清理/发送的等待可能延迟取消错误，调度器仍可先结束等待。 | 否（consumer 已实现）；切换调度器时保持传 `AbortSignal`，并注意清理可能晚于 `Promise.race` 完成。 |
| 20 | 取消新建会话的广播 | 旧 Claude 在取消时（`findCwd` 返回后、`sendInternal` 前检查）不创建会话，因此不发 `sessions.changed` / `sidebar.changed`。 | 新 consumer 在打开期间被取消时等于「建了又删」：`openSession` 先持久化会话并触发 `sessions.changed`（runtime `add()` → `Session.changed()` → registry `session` → global notifier），随后 `remove()` 触发 `sidebar.changed`（runtime `forget()` → registry `session.removed` → global notifier）；最终不留记录。 | 前端会多收到一次 `sessions.changed` 与一次 `sidebar.changed`（多一次列表/侧栏刷新，可能出现短暂的建删抖动）；旧 Claude 不发这两个广播。删除失败时仍会留下记录（见第 19 条）。 | 是：装配全局 notifier 与侧栏刷新时接受这条已验收确认的额外广播；无需为取消单独改 consumer。 |
| 21 | 会话标题 | 旧 Claude 新会话标题经 `autoTitle` 从提示词生成（`server/src/claude/manager.ts:2201-2205`，具体 `:2203` 的 `this.autoTitle.first(p.toId, cwd!, titleSeedText(p.text, true))`；由旧自动化 `server/src/scheduler/executors/agent.ts:56` 传入的 `handoff` 触发）。 | 新 consumer 新建会话直接传 `title: run.taskName`（`server/src/engine/consumers/automation.ts:37`）。 | 侧栏标题不同：旧为新会话经 `autoTitle` 从提示词生成，新直接使用任务名。 | 是：接线时决定是否保留 `autoTitle`（如需保留需在装配层另行触发或调整 consumer）。 |

### 第 19 条补充：删除语义与剩余等待窗口

- `openSession` 或 `resumeSession` 返回时若已取消，consumer 跳过 `onSession` 和投递，只对本次新建的空会话调用一次 `remove()`。首次指定 `reuse` 但没有 `sessionId` 也走新建。删除失败时告警并尝试 `close()`，关闭也失败时再次告警，始终抛出原取消原因。已有会话不删除也不关闭（`server/src/engine/consumers/automation.ts:26,33-44,79-97`）。
- **删除语义**。`close()` 停止进程，保留持久化会话。`remove()` 先停止进程，有原生历史引用且适配器支持删除时一并清理，再用 SQLite 事务删除会话及关联行，最后由注册中心释放句柄并发出 `session.removed`（`server/src/engine/runtime/session.ts:573-598`、`runtime/store.ts:103-110`、`runtime/index.ts:197-202`）。此处新会话尚未投递，没有原生历史。成功后同一句柄再次调用 `remove()` 会报 `SESSION_CLOSED`（`runtime/session.ts:86-97,122`）。
- 新建会话清理成功后不留记录，结果与旧 Claude 一致。旧 Claude 的 `onSession(toId)` 只交出预生成的 UUID（`server/src/scheduler/executors/agent.ts:35-39`）。`findCwd` 返回后立即检查取消，到 `sendInternal` 前没有其他等待点，因此查找期间取消不会建会话（`server/src/claude/manager.ts:2171-2194`）。新版优于旧 Codex 和 ACP，它们在打开后先调用 `onSession` 再检查取消，未关闭新会话（`server/src/delegate/codexAppServer.ts:1152-1158`、`server/src/delegate/acpPool.ts:1346-1353`）。
- **剩余等待窗口**。以下等待可能延迟 consumer 抛出取消错误，调度器仍可先结束等待。
  - 打开与复用都不接收 `signal`。复用时要依次等待取会话、读信息、取引擎和查询账号（`server/src/engine/consumers/session.ts:30-45,50-68`）。复用配置的 `configure` 也不接收 `signal`，挂起会阻塞取消，返回后才重新检查，已生效的配置不会回滚（`consumers/session.ts:72-78`、`consumers/automation.ts:53-55`）。
  - 清理没有超时。`remove()` 挂起时无法进入兜底，`close()` 挂起也会阻塞返回。删除失败后即使关闭成功，仍可能留下未关联运行的记录（`consumers/automation.ts:86-96`）。
  - `onSession` 到 `runTurn` 入口之间没有 `await`。只有回调内同步触发取消才会在入口检查处抛出，此时会话保留，尚无消息可撤回（`consumers/automation.ts:60-64`、`consumers/turn.ts:25-30`）。
  - `session.send` 不接收 `signal`，挂起会阻塞取消。只有发送成功后进入事件处理并捕获取消，才会尝试撤回排队消息，或中断仍包含该消息的回合。发送本身抛错不会进入这段清理（`consumers/turn.ts:13-17,30-37,61-65`）。
- **低风险观察**。consumer 未校验复用返回的会话 ID 是否与请求一致。`RuntimeRegistry.session(id)` 按该 ID 查找句柄、恢复记录或接管会话，当前实现不会返回其他 ID（`consumers/session.ts:53-55`、`runtime/index.ts:206-226`）。

## 变异自证

均在修改前后记录 SHA-256，改坏后跑对应测试确认失败，再恢复并确认哈希与测试全过：

1. **账号校验**：`server/src/engine/host/automation.ts` 传 consumer 时暂时把 `run` 改为 `{ ...run, backendAccount: undefined }`。
   - 失败：`automation.test.ts` 的“复用自动化会话：校验目录、账号与用途，按需配置模型和强度”失败（`expected 'ok' to be 'fail'`，1 failed | 7 passed）。
   - 恢复后哈希：`92573A8447BDE83CE836BB5A587010FB5B495489A6E54F4A2B7FBAF8EAC7D0C0`（前后一致）。
2. **强度默认**：`automation.ts` 的默认表暂时把 `claude: 'low'` 改成 `claude: 'high'`。
   - 失败：`automation.test.ts` 的“旧 claude 默认 low，其他旧后端默认 none，显式指定与注入覆盖优先”失败（`expected 'high' to be 'low'`，1 failed | 7 passed）。
   - 恢复后哈希：同文件前后均为 `92573A8447BDE83CE836BB5A587010FB5B495489A6E54F4A2B7FBAF8EAC7D0C0`。
3. **通知会话不存在分支**：`server/src/engine/host/notice.ts` 暂时把 `return await deps.deliver(message) === 'ok'` 改成无脑 `return true`。
   - 失败：`notice.test.ts` 的“notice：系统通知投递 > 会话不存在：deliver 返回 not_found 时 false 且不告警”失败（`expected true to be false`，1 failed | 13 passed）。
   - 恢复后哈希：`01D7E5A6D7270B74E180C8C32EED449FDF3E5075B704BA23DEE68C08BB0CD635`（前后一致；此为 69da1066 之前 notice.ts 的哈希；69da1066 加入 warn 隔离后当前基线为 C71FED72…A48A（5da267da 变异自证恢复后一致））。
4. **通知告警隔离**：`server/src/engine/host/notice.ts` 暂时去掉 catch 内包住 `(deps.warn ?? defaultWarn)(...)` 的 try/catch（恢复为直接调用）。
   - 失败：`notice.test.ts` 的“notice：系统通知投递 > 投递失败且告警回调自身抛错：仍返回 false 不向调用方抛出”失败（`promise rejected "Error: 日志坏了" instead of resolving`，定向 `-t` 1 failed | 14 skipped）。
   - 恢复后哈希：`C71FED72937608D96CA51F7501C7EA710410273A3BB54CC8E0B00298E7B3A48A`（前后一致）。

提交 `304a0ec3` 的以下三次变异只改 `server/src/engine/consumers/automation.ts`，每次单独运行当时 `automation-oneshot.test.ts` 中匹配 `自动化 .*返回前取消` 的 5 个用例。

| 变异 | 失败 / 通过 | 失败原因 |
|---|---|---|
| 5. 删除打开或复用后的 `if (signal.aborted)` 检查块 | 4 / 1 | 三个新建用例未调用 `close()`，复用取消后仍调用了 `configure` |
| 6. 删除 `await session.close()` | 3 / 2 | 三个新建用例的关闭次数均为 0，预期为 1 |
| 7. 将 `if (!reuse)` 改为 `if (true)` | 1 / 4 | 复用已有会话时误调用一次 `close()` |

每次变异前和恢复后的 SHA-256 均为 `F17AEA10FB7F0B72C9967E7C6B5E9AC2996DB73C595DF2BF9012207B14DA3E11`。恢复后重跑上述 5 个用例全部通过。

本次在同一文件验证删除逻辑，沿用上述筛选条件，共 6 个用例。修复前 4 个失败，2 个通过。两条新建路径都能在内存 SQLite 中读到残留记录，另两条失败路径都缺少删除告警。

| 变异 | 失败 / 通过 | 失败原因 |
|---|---|---|
| 8. 把 `await session.remove()` 改回 `await session.close()` | 4 / 2 | 两条新建路径残留记录，删除失败用例缺少告警，双重失败用例调用两次关闭 |
| 9. 去掉 `if (!reuse)`，复用时也删除 | 1 / 5 | 复用已有会话时误调用一次 `remove()` |

两次变异前和恢复后的 SHA-256 均为 `7ECB5BA49931965E99677D8996FEE890F5D70669FB6264694BAC030A604A842B`。恢复后重跑整个测试文件，17 个用例全部通过。

## 验证结果

```text
npm run test -w server -- src/engine/host/automation.test.ts src/engine/host/notice.test.ts
Test Files  2 passed (2)
Tests       23 passed (23)

vitest run src/engine/consumers/automation-oneshot.test.ts
Test Files  1 passed (1)
Tests       17 passed (17)

vitest run src/engine/consumers/ --maxWorkers 2 --minWorkers 1
Test Files  7 passed (7)
Tests       93 passed (93)
```

原接线包已通过根目录 `npm run typecheck`（shared/server/web/desktop）。本次取消修复重跑了上述三组测试和 `npx tsc -p server/tsconfig.json --noEmit`，退出码均为 0。

## 验收标准 ↔ 测试 ↔ 结果

| 验收标准 | 测试名（文件） | 结果 |
|---|---|---|
| 新开：统一走 consumer、kind=automation/unattended、prompt 与 report 指令、onSession、只读资源 | “新开自动化会话：无人值守、只读资源、提示词与回报命令、onSession 回写”（automation.test.ts） | 通过 |
| 复用：校验 cwd/目标账号/backendAccount/kind，按需配置 model+effort | “复用自动化会话：校验目录、账号与用途，按需配置模型和强度”；“复用只接受 automation 会话，普通 chat 会话不能复用”（automation.test.ts） | 通过 |
| 账号不符/坏账号/未知引擎/回合失败/长摘要截断 | “回合错误、坏账号、未知引擎与长摘要截断”（automation.test.ts） | 通过 |
| 超时与 AbortSignal 取消、取消已排队消息 | “AbortSignal：预取消直接抛原因且不打开会话；运行中取消/超时清除消息”（automation.test.ts） | 通过 |
| 打开、复用或配置返回前取消，删除新会话记录，失败时兜底关闭并保留原取消原因，已有会话不删除也不关闭 | `automation-oneshot.test.ts` 的 6 个“返回前取消”用例 | 通过 |
| 报告合并 attention/fail/summary 规则 | “报告合并：attention/fail/summary 覆盖并保留未覆盖字段”（automation.test.ts） | 通过 |
| 强度默认：claude low、其他旧后端 none、显式/注入覆盖 | “旧 claude 默认 low，其他旧后端默认 none，显式指定与注入覆盖优先”（automation.test.ts） | 通过 |
| 仓库未见过的引擎类型作为自动化目标 | “仓库从未见过的引擎类型与无强度能力引擎也能运行”（automation.test.ts） | 通过 |
| 通知：会话存在/不存在/投递失败/告警回调自身抛错 | “notice：系统通知投递”四条测试（notice.test.ts） | 通过 |
| 提醒替换：成功/不存在/投递失败 | “remind：提醒执行器”两条测试（notice.test.ts） | 通过 |
| 通知替换：事件级别、渠道、广播、sessionId 优先级、错误吞掉 | “notify：定时任务通知”六条测试（notice.test.ts） | 通过 |
| 9 处变异自证与恢复哈希 | 见“变异自证” | 通过 |

## 未测项与风险

- 未启动真实 Claude/Codex/agy/pi/codebuddy/dsh/Kiro CLI，也未使用真实账号、代理、沙箱、虚拟机或远端机器。新会话取消测试使用假驱动、真实 `RuntimeRegistry` 和内存 SQLite，同时检查会话表与 `registry.sessions()`。真实适配器的 effort 可选值、权限模式和 unattended 工具过滤需实机验证。
- 新 automation 会话在 registry/SQLite 中持久化。除第 19 条的取消清理外，当前没有通用的自动清理或保留策略。旧侧栏 `sessions.list` 不自动列出 `kind='automation'` 会话，且 `EngineSocketBridge`/全局 `sessions.changed` 的生产接线未在本任务完成，需在第 2 步宿主装配和第 3 步实机联调确认会话可见性与广播。
- `notice` 的投递和全局广播依赖装配层正确实现 `NoticeDeliver`；`fallbackCwd` 的旧补建语义没有自动实现（需要知道目标引擎/账号）。`mode` 缺省使用 `'queue'`，若产品要求旧式运行中插话，装配层可按引擎 steer 能力改传 `mode:'steer'` 或保持 queue。
- 默认强度兼容表基于旧后端经验值；某些旧后端模型的 `efforts` 列表可能不接受 `'none'`，新层会拒绝不支持的 effort。装配层应按实际引擎/模型注入 `defaultEffort`（例如返回 `undefined` 或模型支持的默认值）。本次未知类型和 kirocli 已按不传 effort 处理。
- 调度器 `spec.ts` 尚未放行新引擎类型和 Claude 只读；`tasks.ts` 尚未切换；在这两处完成前，本实现包尚不能从生产调度入口运行。
