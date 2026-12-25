# 第七阶段 A5 一次性调用、自动化、通知：接线说明

> 现状：历史接线记录；已接入生产，旧翻译执行器与旧进程池均已删除。

不接线时没有行为变化。行号是 engine-next-a `a8326592` 上的。

原则：调用方的换号循环、超时、错误类型、记账编号都沿用旧代码，只换底下的运行器和执行器。

## 1. 一次性调用

### `server.ts` 导入（已有的 `randomUUID` 来自 `node:crypto`，`DelegateBackendId` 来自 `@cosyee/shared`，不重复导入）

```ts
import { familyForBackend, type LedgerBackend } from '@cosyee/shared';
import { fault, type AccountGate } from './engine/contract.js';
import { createEngineRunnerFactory, type TranslateRunnerFactory, type TextRouteStep } from './engine/host/oneshotRunner.js';
import { createScheduledAgent } from './engine/host/automation.js';
import { createGlobalNotifier } from './engine/host/notifier.js';
import { executeAgent, type AgentDeps } from './scheduler/executors/agent.js';
import type { ClaudeOneShotDeps } from './evolve/triggerEval.js';
```

### 工厂

`engine/host/oneshotRunner.ts` 的 `createEngineRunnerFactory` 传入 `candidates` 后，可以直接顶替旧工厂：`create` 里同步选定账号，没有候选时同步抛 `NoTranslateAccountError`，账号重新登录过抛 `StaleTranslateAccountError`。

```ts
const onNewEngine = (backend: string) =>
  !!dual && (backend === 'claude' || backend === 'codex' || backend === 'pi');

const engineText = (pin?: string): TranslateRunnerFactory => {
  let factory: TranslateRunnerFactory | undefined;
  return { create(route, o) {
    factory ??= createEngineRunnerFactory({
      registry: dual!.local.registry,       // 首次读取会建宿主，所以要延后到第一次调用
      cwd: translateCwd,
      candidates: r => {
        const ids = translateCandidates(r as TextRouteStep);
        return pin === undefined ? ids : ids.filter(id => id === pin);
      },
      executionGeneration: (backend, id) => executionGeneration(backend as DelegateBackendId, id),
      cliInstalled: b => b === 'claude' ? !!claudeOneShotDeps.claudePath()
        : b === 'codex' ? !!resolveCodexInfo() : b === 'pi' ? !!resolvePiInfo() : undefined,
      accountKind: (b, id) => textAccountKind(b as LedgerBackend, id),
    });
    return factory.create(route, o);
  } };
};
```

| 选项 | 说明 |
|---|---|
| `candidates` | 旧候选账号，已按额度和默认账号排好。必须传：旧路线的 `codex` 分组在新层没有对应账号 |
| `executionGeneration` | 必须传，否则关键词生成拿不到代次，会拒绝执行 |
| `cliInstalled` | 决定没装命令行时的错误文案，与旧运行器相同 |
| `defaultEffort` | 不用传。缺省按旧规则：Claude、Codex、Agy 为 `low`，Pi、CodeBuddy、DSH 为 `none`，Kiro 不传；模型不支持时先调整 |
| `accountKind` | 传现有的 `textAccountKind` |

### 改哪里

| 位置（`server.ts`） | 改法 | 怎么验 |
|---|---|---|
| 1151-1180 `makeTextFactory` | `claude`、`codex`、`pi` 三项先判断 `onNewEngine`，是就走 `engineText(pin).create(route, o)`，否则走原代码。`engineText(pin)` 在 `makeTextFactory` 开头建一次，不要每次 `create` 都新建 | 翻译、标题、关键词各跑一次，结果和账目各一条 |
| 同上，`agy`、`codebuddy`、`dsh`、`kirocli` | 等 A4 四个适配器注册后再加进 `onNewEngine`，在此之前留在旧进程池 | 注册后逐个切换 |
| 1130-1131 `conflictScan`、`oneShotModel` | 首参换成下面的 `claudeText`。`dual` 在 1253 行才定义，所以判断要放在 `create` 里 | 触发评估能返回所选技能 |
| 2185、2189 `claudeDeps`，2219 `aiDeps` | 同样换成 `claudeText` | 未选模型时，邮件整理、标签和备忘录仍能得出结果 |
| 1184、1197、1264、1360、2185、2189、2220、2493 | 都经过 `makeTextFactory`，不用再改 | |

把 1181-1182 行的 `textAccountKind` 提到工厂之前，确保首次 `create` 时已初始化。

```ts
const claudeEngineText = engineText();
const claudeText = {
  candidates: translateCandidates,
  factory: { create: (route, o) => onNewEngine('claude')
    ? claudeEngineText.create(route, o) : createClaudeRunner(claudeOneShotDeps, route, o) },
} satisfies ClaudeOneShotDeps;      // 类型在 evolve/triggerEval.ts
```

`placement` 为空时 `dual` 也为空，全部走旧代码。

记账不用改，仍由调用方调 `emitLedgerRequest`。`usage.engine` 本来就不记临时会话（`engine/host/usageLedger.ts` 394 行），不会记两笔。

### 接线前要处理的

1. **账号占用。** 旧链路已确认的占用：Claude 在 `server.ts:743` 调 `useAccount`，Pi 在 `server.ts:1165` 经 `trackPi` 到 `accounts/pi.ts:428`。新引擎的一次性会话和自动化会话都没有占用，账号可能在运行中被彻底删除。建议包一层账号门控，一处覆盖两类会话：

   ```ts
   const leasedGate = (gate: AccountGate): AccountGate => ({
     holders: ref => gate.holders(ref),
     exclusive: (ref, reason, fn) => gate.exclusive(ref, reason, fn),
     async enter(ref, holder, signal) {
       const leave = await gate.enter(ref, holder, signal);
       if (holder.sessionId === undefined) return leave;
       const family = familyForBackend(ref.type);
       if (family === null) return leave;
       const lease = useAccount({ family, id: ref.accountId });
       if (!lease) { leave(); throw fault('ACCOUNT_UNAVAILABLE', '指定账号不可用'); }
       return () => { leave(); lease.release(); };
     },
   });
   ```

   `family` 按现有 `familyForBackend` 换算。主会话已由 `manager` 占用，再占一次不冲突，但两边都要释放。`placement.routing.gate` 与 `o.gate` 必须是同一个对象（`assemble.ts` 开头有检查），所以要在建门控的地方包，不能只包一边。`bindGate` 对非 `RuntimeGate` 走另一条清理路径，需要跑一遍 `gate.test.ts` 和出口切换。这段代码只是建议，仅做类型检查，没有实现或运行测试。

   不要用运行器的 `exited` 释放占用：新运行器主动释放时不触发 `exited`，沿用 1165 行的写法会一直占着。
2. **Claude 模型列表没有缓存。** 每次打开会话先跑 `--version`，再起一个进程查模型列表，然后才起正式进程。翻译有待命进程，影响小；标题、关键词、邮件每次都要多等。建议用 `assemble.ts` 65 行的 `o.models` 注入带缓存的列表（按账号和代次缓存 60 秒，与 Codex 一致）。注意 `o.models` 同时作用于 Claude 和 Codex，且会影响主会话的模型校验（234-237 行）。
3. **菜单外的模型会被拒绝。** 完整名（如 `claude-haiku-4-5`）和 Kiro 映射名在旧链路可用，新层在 `engine/runtime/engine.ts` 154 行和 `adapters/claude/session.ts` 107 行报 `MODEL_UNAVAILABLE`。委派已有放行办法（`assemble.ts` 66-71 行的 `delegateLaunch`），建议一次性调用照做。放行前，选了这类模型的翻译和标题会失败。

### 已知差异

- 模型不在列表或列表读取失败时不带默认强度；模型没有强度档时也不传显式强度，避免因无法满足强度要求而拒绝打开。候选账号模式下只有 Codex 保留 `persistent`。
- 旧 Claude 一次性调用会关闭思考，还设了 `CLAUDE_CODE_DISABLE_CLAUDE_MDS` 和 `CLAUDE_CODE_DISABLE_AUTO_MEMORY`。新适配器表达不了，现在用最低档 `low`，且可能读到用户的 `CLAUDE.md` 和自动记忆。建议在 Claude 适配器里给 `purpose` 为一次性的会话补上这三项。
- 待命的 Claude 会话空闲 30 分钟会被回收，Codex 空闲进程 10 分钟回收（多个工作进程时 2 分钟）。回收后由翻译的待命机制重新预热，下一次翻译可能慢一次。
- 旧 Pi 运行时账号列表显示“运行中”的数量，一次性调用走新引擎后不再计入。

## 2. 定时任务

从 `server.ts:2202-2210` 的构造参数抽出以下变量，原构造中用 `...legacyAgentDeps` 替代这四项。新增的 `runAgent`、`notice` 都可选，两项都不传时行为不变。

```ts
const toolkitCommand = shq(path.join(dataHome(), 'claude-plugin', 'bin', 'cosyee-toolkit').replace(/\\/g, '/'));
const defaultClaudeAccount = () => accounts?.activeId() ?? DEFAULT_ID;
const legacyAgentDeps = { manager, backendFor: id => delegateBackends[id], defaultClaudeAccount, toolkitCommand } satisfies AgentDeps;
let agent: ReturnType<typeof createScheduledAgent> | undefined;   // 建立时就读取 registry，所以延后到第一次执行

const runAgent: ConstructorParameters<typeof ScheduleService>[0]['runAgent'] = dual && ((payload, run) => (agent ??= createScheduledAgent({
  engine: { registry: dual.local.registry, toolkitCommand },
  supports: onNewEngine,
  owns: id => dual.record(id)?.kind === 'automation',
  legacy: (payload, run) => executeAgent(payload, run, legacyAgentDeps),   // scheduler/executors/agent.ts
  defaultModel: (backend, account) => backend === 'claude'
    ? manager.defaultConfigForAccount(randomUUID(), account ?? defaultClaudeAccount()).model : undefined,
}))(payload, run));
// 在 new ScheduleService({ ... }) 中加入 runAgent，notice 沿用默认值。
```

| 项 | 说明 |
|---|---|
| `legacyAgentDeps` | 现在传给 `ScheduleService` 的 `manager`、`backendFor`、`defaultClaudeAccount`、`toolkitCommand` |
| `owns` | 新库里有这个会话且用途是自动化才走新引擎。主会话和旧会话走旧执行器，否则会报“会话用途不匹配” |
| 选定后不换 | 新执行器失败不会改走旧的，避免同一次任务执行两遍 |
| `report` | 不要传，回报仍由 `scheduler/tasks.ts` 合并 |
| `notice` | 不用传，缺省就是 `manager` |

`scheduler/tasks.ts` 只加了两个可选注入点，不注入时逻辑不变。调度、错过、重启、失败重试、跨机仍由原调度链路处理。

**记账**：旧链路的非 Claude 自动化没有记账。按 stage7-usage.md 接 `usage.engine` 后会开始入账。`skip` 照那份文档的写法只跳过 Claude 主会话，不能跳过 `kind === 'automation'`。

**怎么验**：建一个 1 分钟一次的任务，分别设成新建会话和复用会话，各跑两次；停一次服务再起；把账号停用看退避；改绑一个旧会话确认走旧执行器。

### 已知差异

- 会话用途是自动化，不登记到 `manager`，活动会话列表里没有它；标题是任务名。
- 账号与任务指定的不一致时直接失败，不迁移账号。
- 会话打开后才回报会话编号，旧执行器更早。
- 刚建好就被取消时会删掉空会话，多发一次 `sessions.changed` 和 `sidebar.changed`。
- 非引擎错误的摘要固定为“自动化执行失败”，不带原始报错。
- 运行结束后会话进程仍待命，到空闲时间才回收。
- Claude 任务仍不支持只读（`scheduler/spec.ts` 95-100 行不变），因为旧执行器还可能接手。

### 绑定旧会话的任务

删除旧引擎后，这类任务仍在原会话里继续，接线见 [schedule-legacy.md](schedule-legacy.md)。原来“改成新建会话”的建议作废。

## 3. 通知

### 会话通知和提醒

继续用 `manager.sendNotice`（`claude/manager.ts` 9644 行）。它经 `sendInternal`（2996 行）由 `dualFor` 判断归属，归新引擎的交给新引擎宿主，所以新旧会话都能收到。不要绕过它直接投给新引擎，会出现两个会话持有者。

限制：通知目标是自动化会话时送不到。`sendNotice` 会把它当主会话打开，`assemble.ts` 198 行要求 `kind` 为 `chat`，报冲突；而此时 `sendNotice` 可能已经返回 `true`。建议选择通知会话时排除自动化会话。这一条是读代码得出的，没有实测。

`engine/host/notice.ts` 里的投递器目前不用接，等主会话不再由 `manager` 持有时再换。

### 全局帧

`createGlobalNotifier` 与旧广播同时存在会重复发帧。`accept` 决定收哪些变化，旧广播移除一类，这里就放开一类：

```ts
if (dual) createGlobalNotifier({
  registry: dual.local.registry, broadcast: broadcastGlobal,
  accept: c => c.kind === 'session' && c.info.kind === 'automation',   // 第一步
});
```

| 变化 | 现在由谁发 | 放开前要移除 | 必须保留的副作用 |
|---|---|---|---|
| `session`，用途为自动化 | 没有人发 | 无，可以先放开 | |
| `session`，用途为主会话 | `manager.changed`（1994 行） | 归新引擎会话的那部分调用 | 标题、计划等只有 `manager` 知道的变化仍要发 |
| `session.removed` | `manager.notifySidebar`（2004 行） | `forgetSession` 末尾的调用 | 不带用途，不能只放开自动化 |
| `accounts`，Codex | 1729 行 | `manager.notifyCodex()` | `codexListeners` 循环必须留，新引擎靠它得知账号变化 |
| `accounts`，Pi | 1743 行 | `manager.notifyPi()` | `localPi?.changed()` |
| `accounts`，CodeBuddy | 1734 行 | `manager.notifyCodeBuddy()` | `checkin?.onAccountsChanged()` |
| `accounts`，DSH、Kiro | 1739、1748 行 | 对应的 `manager.notify*` | |
| `accounts`，Claude | 1972、2722、2725 行 | 先不放开：Claude 适配器没有传 `watchAccounts` | |
| `engines` | 组件更新后由各 `notify*Changed` 发 | 2576-2620 行里的广播 | `retireBackend`、`clearIncompatible`、`syncCli` |

- `notifySubagentAccounts()` 除了发 `subagents.changed`，还刷新账号拓扑，去掉广播时要保留拓扑刷新。
- `syncCli`、`notifyProjection` 与广播写在同一批回调里（594、628、663、704、732、1969（Claude）、2080（Agy）、2094、2103、2242、2255（Pi）、2291-2292（委派组件）行），不要一起删掉。
- `engineUpdated(type)` 不经过 `accept`，只在 2576 行旧广播移除后才调用。
- `schedule.notify` 只由 `scheduler/notify.ts` 发，不要再接第二处。

**怎么验**：连着前端看帧，改一次 Codex 账号，`codex.changed` 和 `subagents.changed` 各一条；跑完一次定时任务，`schedule.notify` 一条。

## 4. 测试

| 验收 | 测试 |
|---|---|
| 各调用方新旧结果结构一致 | `engine/host/callers.test.ts`：翻译、标题、关键词、邮件、标签、备忘录、触发评估，同一组用例分别跑旧形状的假工厂和新工厂 |
| 错过、重启、失败重试不变 | `scheduler/tasks.test.ts`：“智能体任务”，默认执行器和注入的执行器各跑一遍 |
| 旧会话走旧执行器，失败不换 | `engine/host/automation.test.ts`：“createScheduledAgent” |
| 通知不重复 | `engine/host/notifier.test.ts`：“与旧广播并存”；`scheduler/tasks.test.ts`：“注入的通知发送器” |

未测：真实命令行的一次性调用和自动化，接线后联调时覆盖。
