import { isDelegateBackendId, type EngineType, type ScheduleTaskPayload } from '@cosyee/shared';
import type { AgentReport, ExecutionResult } from '../../scheduler/judge.js';
import type { EngineRegistry } from '../contract.js';
import {
  executeAgent as executeAutomationAgent,
  type AutomationPayload,
  type AutomationRun,
} from '../consumers/automation.js';
import { raceAbort } from '../runtime/cancellation.js';
import { withDirectScope } from './directScope.js';
import { withVmStart } from '../../vm/startScope.js';
import { fitEffort } from './oneshotRunner.js';

export type AgentPayload = AutomationPayload;
export type AgentRun = AutomationRun;

export type DefaultEffortResolver = (backend: EngineType) => string | undefined;

/**
 * 旧执行器的默认思考强度，仅作为历史兼容的默认解析器。
 * - claude：'low'
 * - 旧委派后端：'none'；codex 不传，用模型自己的默认强度
 * - kirocli 没有思考强度能力（旧驱动也忽略该字段），未传 effort 时不指定
 * - 其他新引擎：不猜值，交给引擎自己的默认模型强度；避免被新层以 UNSUPPORTED 拒绝
 *
 * 装配层可以用 deps.defaultEffort 覆盖（例如按实际引擎能力/模型给默认值）。
 */
const LEGACY_DEFAULT_EFFORTS: Readonly<Record<string, string>> = {
  claude: 'low',
  agy: 'none',
  codebuddy: 'none',
  dsh: 'none',
  pi: 'none',
};

export function legacyDefaultEffort(backend: EngineType): string | undefined {
  return Object.hasOwn(LEGACY_DEFAULT_EFFORTS, backend) ? LEGACY_DEFAULT_EFFORTS[backend] : undefined;
}

export interface AgentDeps {
  registry: EngineRegistry;
  toolkitCommand: string;
  /** 默认思考强度解析器；缺省按旧执行期规则。返回 undefined 表示不传 effort。 */
  defaultEffort?: DefaultEffortResolver;
  /** 读取本次运行的 schedule report 结果，与执行结果合并（旧 tasks.ts 的合并行为）。 */
  report?: (runId: string) => AgentReport | undefined;
}

/** 报告覆盖执行结果的状态与摘要；报告没写 summary 时保留执行结果的摘要。 */
export function mergeAgentReport(result: ExecutionResult, report: AgentReport | undefined): ExecutionResult {
  if (!report) return result;
  return { ...result, ...report, summary: report.summary ?? result.summary };
}

export async function executeAgent(
  payload: AgentPayload,
  run: AgentRun,
  deps: AgentDeps,
): Promise<ExecutionResult> {
  const resolveEffort = deps.defaultEffort ?? legacyDefaultEffort;
  const effort = payload.effort ?? resolveEffort(payload.backend);
  const input: AutomationPayload = effort === undefined ? payload : { ...payload, effort };
  const runAgent = () => executeAutomationAgent(input, run, {
    registry: deps.registry,
    toolkitCommand: deps.toolkitCommand,
  });
  const result = await withVmStart(false, () => isDelegateBackendId(payload.backend)
    ? withDirectScope({ origin: 'automation', backend: payload.backend }, runAgent)
    : runAgent());
  return mergeAgentReport(result, deps.report?.(run.id));
}

type ScheduledPayload = Extract<ScheduleTaskPayload, { kind: 'agent' }>;

export interface ScheduledAgentOptions {
  /** 不要传 report：回报由调度服务合并，这里再合并会做两遍 */
  engine: Omit<AgentDeps, 'report'>;
  /** 该引擎的新会话是否走新引擎 */
  supports(backend: EngineType): boolean;
  /** 新库里有这个会话，且用途是自动化 */
  owns(sessionId: string): boolean;
  /** 旧执行器，处理还没接入新引擎的类型和旧会话 */
  legacy?: (payload: ScheduledPayload, run: AgentRun) => Promise<ExecutionResult>;
  /** 新会话未指定模型时用的账号默认模型 */
  defaultModel?: (backend: EngineType, accountId: string | undefined) => string | undefined;
  /** 账号当前的执行代次，重新登录后会变，用来避免沿用旧的模型目录。账号不可用时返回 undefined */
  generation?: (backend: EngineType, accountId: string) => number | undefined;
  directoryReady?: (backend: EngineType, accountId: string | undefined, sessionId: string | undefined) => Promise<void> | undefined;
}

/**
 * 定时任务的执行器分派，签名与 scheduler/tasks.ts 的 runAgent 一致。
 * 按会话归属选定一条后不再改走另一条：失败时可能已经投递过，换一条会让同一次任务执行两遍。
 */
export function createScheduledAgent(options: ScheduledAgentOptions) {
  const { engine, supports, owns, legacy, defaultModel, generation } = options;
  const { registry } = engine;
  const defaultEffort = engine.defaultEffort ?? legacyDefaultEffort;

  /** 新层会拒绝模型不支持的强度，旧执行器则忽略或就近取档，这里先调整。读不到会话或模型时交给执行器报错。 */
  async function effortFor(payload: ScheduledPayload, reuse: string | undefined, signal: AbortSignal) {
    const { backend, effort } = payload;
    const fallback = defaultEffort(backend);
    if (!effort && !fallback) return;
    try {
      const info = reuse ? await (await registry.session(reuse)).info() : undefined;
      const account = info?.account.accountId ?? payload.account;
      const current = account ? generation?.(backend, account) : undefined;
      if (account && generation && current === undefined) return effort;
      return await fitEffort(registry, await registry.get(backend), account,
        payload.model || info?.model, effort, fallback, current, signal);
    } catch { return effort; }
  }

  async function execute(payload: ScheduledPayload, run: AgentRun): Promise<ExecutionResult> {
    const reuse = payload.session === 'reuse' ? payload.sessionId : undefined;
    const pending = options.directoryReady?.(payload.backend, payload.account, reuse);
    if (pending) await raceAbort(pending, run.signal, () => run.signal.reason);
    if (!(reuse ? owns(reuse) : supports(payload.backend))) {
      return legacy ? legacy(payload, run) : {
        status: 'fail', sessionId: reuse,
        summary: reuse ? '任务绑定的旧会话已不能继续，请把任务改为新建会话' : '该引擎暂不支持定时任务',
      };
    }
    run.signal.throwIfAborted();
    const model = payload.model || (reuse ? undefined : defaultModel?.(payload.backend, payload.account || undefined));
    const input = { ...payload, model, account: payload.account || undefined };
    const effort = await raceAbort(effortFor(input, reuse, run.signal), run.signal, () => run.signal.reason);
    run.signal.throwIfAborted();
    return executeAgent({ ...input, effort }, run, { registry, toolkitCommand: engine.toolkitCommand, defaultEffort: () => undefined });
  }

  // 同一运行的多个等待者共享一次打开和投递。最后一个取消时才向执行层传递取消。
  interface Running {
    controller: AbortController;
    listeners: Set<AgentRun>;
    accepted?: [string, string?];
    result: Promise<ExecutionResult>;
  }
  const active = new Map<string, Running>();
  return async (payload: ScheduledPayload, run: AgentRun): Promise<ExecutionResult> => {
    run.signal.throwIfAborted();
    const key = JSON.stringify([run.machine, run.id, payload.sessionId]);
    let entry = active.get(key);
    const listener = { ...run };
    if (!entry) {
      const controller = new AbortController();
      const listeners = new Set<AgentRun>();
      const current: Running = {
        controller, listeners,
        result: Promise.resolve().then(() => withVmStart(false, () => execute(payload, {
          ...run, signal: controller.signal,
          onSession(id, account) {
            current.accepted = [id, account];
            for (const waiter of listeners) waiter.onSession(id, account);
          },
        }))).finally(() => active.delete(key)),
      };
      active.set(key, current);
      entry = current;
    }
    const { listeners, controller, result, accepted } = entry;
    listeners.add(listener);
    const detach = new AbortController();
    const abort = () => {
      listeners.delete(listener);
      // 最后一位等待者必须等撤回证据及只读还原完成，不能先退出。
      if (!listeners.size) controller.abort(run.signal.reason);
      else detach.abort(run.signal.reason);
    };
    run.signal.addEventListener('abort', abort, { once: true });
    try {
      if (accepted) listener.onSession(...accepted);
      return await raceAbort(result, detach.signal, () => detach.signal.reason);
    } finally {
      run.signal.removeEventListener('abort', abort);
      listeners.delete(listener);
    }
  };
}
