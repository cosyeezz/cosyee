import type { EngineType } from '@cosyee/shared';
import type { AgentReport, ExecutionResult } from '../../scheduler/judge.js';
import type { EngineRegistry } from '../contract.js';
import {
  executeAgent as executeAutomationAgent,
  type AutomationPayload,
  type AutomationRun,
} from '../consumers/automation.js';

export type AgentPayload = AutomationPayload;
export type AgentRun = AutomationRun;

export type DefaultEffortResolver = (backend: EngineType) => string | undefined;

/**
 * 旧执行器的默认思考强度，仅作为历史兼容的默认解析器。
 * - claude：'low'
 * - 旧委派后端：'none'
 * - kirocli 没有思考强度能力（旧驱动也忽略该字段），未传 effort 时不指定
 * - 其他新引擎：不猜值，交给引擎自己的默认模型强度；避免被新层以 UNSUPPORTED 拒绝
 *
 * 装配层可以用 deps.defaultEffort 覆盖（例如按实际引擎能力/模型给默认值）。
 */
const LEGACY_DEFAULT_EFFORTS: Readonly<Record<string, string>> = {
  claude: 'low',
  agy: 'none',
  codex: 'none',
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
  const result = await executeAutomationAgent(input, run, {
    registry: deps.registry,
    toolkitCommand: deps.toolkitCommand,
  });
  return mergeAgentReport(result, deps.report?.(run.id));
}
