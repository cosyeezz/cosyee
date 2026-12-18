# engine-v2 第 2 步：定时任务自动化、提醒与通知接线

## 范围与文件

本次只新增以下文件，未修改任何旧生产文件：

| 文件 | 职责 |
|---|---|
| `server/src/engine/host/automation.ts` | 旧 `scheduler/executors/agent.ts` 的新版 `executeAgent(payload, run, deps)`；统一走 `engine/consumers/automation.ts` 的 `executeAgent`，保留旧签名、`onSession`、abort 行为和 `ExecutionResult` 契约；提供默认强度解析和报告合并。 |
| `server/src/engine/host/notice.ts` | 注入式系统通知：`sendNotice(sessionId, text, deps, fallbackCwd?)` / `createNotice(deps)`；会话不存在返回 `false`，投递失败告警后返回 `false` 不抛出。 |
| `server/src/engine/host/notify.ts` | 旧 `scheduler/notify.ts` 的替代版：`notifyRun(task, run, stopped, notice, broadcast)`，广播协议和渠道过滤完全保留。 |
| `server/src/engine/host/remind.ts` | 旧 `scheduler/executors/remind.ts` 的替代版：`executeReminder(payload, notice)`，结果文本和结构不变。 |
| `server/src/engine/host/automation.test.ts` | 新执行器、默认强度、未知引擎、报告合并、取消/超时、提醒/通知测试（假引擎，无真实 CLI/账号）。 |
| `server/src/engine/host/notice.test.ts` | notice / notify / remind 的假投递和广播测试。 |

没有新建或修改 host 公共 `index.ts`；没有修改 `scheduler/**`、`claude/manager.ts`、`engine/consumers/**`、`engine/runtime/**`、`engine/adapters/**`、`shared/**`。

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
- 超时由调度器侧 `AbortController` 触发（原 `tasks.ts:340-347` 风格）。`signal` 已取消会在打开会话前直接抛出 reason；运行中 abort 由 consumer `runTurn` 取消当前消息/回合后重抛 reason。host 不吞掉异常，保持旧执行器的抛错契约。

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
- 语义：`deliver` 返回 `'ok'` → `true`；返回 `'not_found'` → `false`（不告警）；`deliver` 抛错 → 告警并返回 `false`（不向调用方抛出）。告警前缀改为 `[notice] 补发内部通知失败 (前 8 位):`，可通过 `warn` 注入日志实现。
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

1. **执行路径统一**：旧 `scheduler/executors/agent.ts` 有 `claude` 专用 `deliverSessionMessage/onTurnEnd` 分支和其他后端的 `backendFor` 分支；新 host 只有 `executeAgent` 一条路径，全部走 `consumers/automation.ts`，不再有 Claude 特判或旧 `DelegateBackend`。这不是按引擎名执行的业务分支；`legacyDefaultEffort` 只保存旧默认强度兼容表，且可被依赖注入覆盖。
2. **会话类型与复用**：新会话 `kind='automation'`、`unattended=true`、`ephemeral=false`，进入新 registry/SQLite；旧 Claude 自动化经 `deliverSessionMessage` 建的是普通主会话（`chat`，侧栏历史 JSONL）。因此新 automation 会话不会自动出现在旧 `sessions.list` 的侧栏数据源中（需后续会话列表接线/历史适配），而且旧 `chat` 会话不能作为 `session:'reuse'` 的目标（`resumeSession` 要求 `kind==='automation'`，返回“用途不匹配”）；旧 Claude 自动化可复用普通 chat 会话。
3. **权限模式**：旧 Claude 自动化传 `permissionMode:'auto'`（旧 runner 的 auto 最终也是 bypassPermissions，但会话是普通交互会话，still 有 ask/plan 工具）。新 Claude 适配器启动始终带 `--allow-dangerously-skip-permissions --permission-mode bypassPermissions`；由于自动化会话 `unattended=true`，资源层移除 ask/plan 工具，且适配器禁止进入 plan 模式。其他引擎的权限由各自新适配器决定，未在本次真实 CLI 验证。
4. **默认强度**：旧 Claude 默认 `'low'`，旧非 Claude 委派后端默认 `'none'`。新 host 保留旧已知后端的默认值；`kirocli` 在新层无 effort 能力，旧后端也忽略该字段，默认不传；未知新引擎不传 effort 由引擎默认决定。显式 `payload.effort` 总是优先。需注意新 consumer 在复用会话时如果 `payload.effort` 为空会应用默认值，并按需 `configure({effort})`；旧 Claude 复用普通会话时 `handoff.effort` 被忽略、不会改既有会话强度。装配层可用 `defaultEffort` 调整或关闭默认注入。
5. **错误与摘要文本**：
   - 未注册/未知后端：旧返回 `{status:'fail', summary:'未知委派后端'}`；新 registry 抛 `ENGINE_UNAVAILABLE`，consumer 转 `{status:'fail', summary:'引擎未注册'}`（EngineFault.message）。
   - 目标不可用：旧 Claude 按 `deliverSessionMessage` 结果返回 `'会话工作目录不可用'` / `'目标会话不存在'`；新层返回打开/复用失败的具体 `EngineFault.message`（如“会话不存在”“指定账号不可用”“工作目录…”），由 consumer 截断 500 字。
   - 回合失败：旧非 Claude 对非成功 stopReason 在无文本时返回 `'回合结束：<stopReason>'`；新 consumer 用 `end.error?.message ?? end.text ?? '任务被中断'`。旧 `BackendError` 的专用 `sessionId/accountId` 保留逻辑改为 consumer 的已绑定局部变量；打开/复用失败时 `sessionId` 可能仍是复用的目标 ID、`accountId` 为空。
   - 摘要仍由 consumer 截断到 500 字；长输出保留在 `output`。
6. **账号校验**：新层校验 `payload.account`（目标绑定）、`run.backendAccount`（复用绑定）、目录和 `kind`；显式坏账号/不匹配都返回 fail，不悄悄换账号。旧非 Claude 的 `routeAccountId` 与新层 `account` 语义不同；新层只保留一个实际绑定账号，复用要求目标 `payload.account` 与 `run.backendAccount` 都与会话一致。
7. **报告合并**：旧 `tasks.ts` 在 `Promise.race` 后统一合并 `reports` Map；新 host 提供相同规则的 `deps.report`/`mergeAgentReport` 注入，未注入时行为与旧相同。attention 只能由报告/判定产生，执行器自身只会 ok/fail；报告不会在 abort 时读取。
8. **只读**：旧执行器靠 `payload.readOnly` 传给旧后端（且 `spec.ts` 禁止 claude 只读）；新 consumer 统一用 `restrictedResources(undefined, readOnly)` 禁用 `edit` 类别，对 Claude 同样生效，切换时需放开 `spec.ts:99`。
9. **通知/提醒**：旧 `Manager.sendNotice` 依赖 Manager 内存 cwd/config 并用 `sendInternal` 的默认 mode（next/插话语义）；新 `notice` 只定义带 `mode` 的注入接口，缺省 `'queue'`（空闲启动/忙碌排队），不直接读 Manager cwd/config；不存在返回 false、异常 warn 后 false 的返回语义保留。旧默认配置回落 `{model:'sonnet',effort:'medium'}` 不再由通知层提供，新层保留目标会话既有配置，除非装配层显式创建。旧广播 `schedule.notify` 字段/级别/频道过滤/会话消息文本完全保留；会话通知失败仍吞掉。`[manager]` 日志前缀改为 `[notice]`。
10. **依赖形状**：新 `AgentDeps` 不再有 `manager`、`backendFor`、`defaultClaudeAccount`，改为 `registry`、`toolkitCommand`，可选 `defaultEffort`、`report`；`remind`/`notify` 接收 `NoticeSender` 而不是 `Pick<Manager,'sendNotice'>`。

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
   - 恢复后哈希：`01D7E5A6D7270B74E180C8C32EED449FDF3E5075B704BA23DEE68C08BB0CD635`（前后一致）。

## 验证结果

```text
npm run test -w server -- src/engine/host/automation.test.ts src/engine/host/notice.test.ts
Test Files  2 passed (2)
Tests       22 passed (22)
```

类型检查：`npm run typecheck` 的 `shared` 步骤通过；`npm run typecheck -w server` 中本任务新增的两个测试文件和四个生产文件均为 0 条错误。工作树中同时存在其他并行改动的未提交文件，server 类型检查在 `engine-host/egress-guest.ts`、`src/egress/entry/entry.ts`、`src/engine/adapters/acp/accounts.test.ts`、`src/engine/adapters/capabilities.test.ts`、`src/engine/host/auxiliary.ts`、`src/engine/host/oneshotRunner.ts` 等处报错；这些不是本任务改动的文件，未修改它们。因 server 步骤失败，`web`/`desktop` 步骤未执行。

## 验收标准 ↔ 测试 ↔ 结果

| 验收标准 | 测试名（文件） | 结果 |
|---|---|---|
| 新开：统一走 consumer、kind=automation/unattended、prompt 与 report 指令、onSession、只读资源 | “新开自动化会话：无人值守、只读资源、提示词与回报命令、onSession 回写”（automation.test.ts） | 通过 |
| 复用：校验 cwd/目标账号/backendAccount/kind，按需配置 model+effort | “复用自动化会话：校验目录、账号与用途，按需配置模型和强度”；“复用只接受 automation 会话，普通 chat 会话不能复用”（automation.test.ts） | 通过 |
| 账号不符/坏账号/未知引擎/回合失败/长摘要截断 | “回合错误、坏账号、未知引擎与长摘要截断”（automation.test.ts） | 通过 |
| 超时与 AbortSignal 取消、取消已排队消息 | “AbortSignal：预取消直接抛原因且不打开会话；运行中取消/超时清除消息”（automation.test.ts） | 通过 |
| 报告合并 attention/fail/summary 规则 | “报告合并：attention/fail/summary 覆盖并保留未覆盖字段”（automation.test.ts） | 通过 |
| 强度默认：claude low、其他旧后端 none、显式/注入覆盖 | “旧 claude 默认 low，其他旧后端默认 none，显式指定与注入覆盖优先”（automation.test.ts） | 通过 |
| 仓库未见过的引擎类型作为自动化目标 | “仓库从未见过的引擎类型与无强度能力引擎也能运行”（automation.test.ts） | 通过 |
| 通知：会话存在/不存在/投递失败 | “notice：系统通知投递”三条测试（notice.test.ts） | 通过 |
| 提醒替换：成功/不存在/投递失败 | “remind：提醒执行器”两条测试（notice.test.ts） | 通过 |
| 通知替换：事件级别、渠道、广播、sessionId 优先级、错误吞掉 | “notify：定时任务通知”六条测试（notice.test.ts） | 通过 |
| 3 处变异自证与恢复哈希 | 见上节 | 通过 |

## 未测项与风险

- 未启动真实 Claude/Codex/agy/pi/codebuddy/dsh/Kiro CLI，也未使用真实账号、代理、沙箱、虚拟机或远端机器；只用假引擎/内存注册中心验证协议级行为。真实适配器的 effort 可选值、权限模式和 unattended 工具过滤需实机验证。
- 新 automation 会话在 registry/SQLite 中持久化，当前没有自动清理/保留策略；旧侧栏 `sessions.list` 不自动列出 `kind='automation'` 会话，且 `EngineSocketBridge`/全局 `sessions.changed` 的生产接线未在本任务完成，需在第 2 步宿主装配和第 3 步实机联调确认会话可见性与广播。
- `notice` 的投递和全局广播依赖装配层正确实现 `NoticeDeliver`；`fallbackCwd` 的旧补建语义没有自动实现（需要知道目标引擎/账号）。`mode` 缺省使用 `'queue'`，若产品要求旧式运行中插话，装配层可按引擎 steer 能力改传 `mode:'steer'` 或保持 queue。
- 默认强度兼容表基于旧后端经验值；某些旧后端模型的 `efforts` 列表可能不接受 `'none'`，新层会拒绝不支持的 effort。装配层应按实际引擎/模型注入 `defaultEffort`（例如返回 `undefined` 或模型支持的默认值）。本次未知类型和 kirocli 已按不传 effort 处理。
- 调度器 `spec.ts` 尚未放行新引擎类型和 Claude 只读；`tasks.ts` 尚未切换；在这两处完成前，本实现包尚不能从生产调度入口运行。
