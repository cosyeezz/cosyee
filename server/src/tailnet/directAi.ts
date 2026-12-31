import type { SubagentRoute } from '@cosyee/shared';
import { PromptService } from '../promptEngineering/service.js';
import { tailnetDirect } from '../promptEngineering/units/tailnet-direct.js';
import {
  createAuxiliaryUsageRecorder, runAuxiliaryText,
  type AuxiliaryTextDeps, type AuxiliaryUsageRecorderOptions,
} from '../translate/auxiliaryText.js';

type Deps = AuxiliaryTextDeps & Pick<AuxiliaryUsageRecorderOptions, 'resolveAccountKind'> & {
  route(): SubagentRoute | null | undefined;
};

type Input = { peer: string; steps: string[]; candidates: number[]; signal: AbortSignal };
type Proposal = { ports: number[]; title: string; reason: string; reverse: boolean };

const prompts = new PromptService([tailnetDirect], {});
const stop = (reason: string): Proposal => ({ ports: [], title: '停止直连尝试', reason, reverse: false });
const port = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 10240 && n <= 65535;
const label = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max &&
  !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);

function parse(text: string, excluded: Set<number>): Proposal {
  const invalid = stop('AI 未返回安全有效的新候选');
  if (text.length > 2048) return invalid;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return invalid; }
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return invalid;
  const { ports, reverse, title, reason } = value as Record<string, unknown>;
  if (!Array.isArray(ports) || ports.length > 3 || new Set(ports).size !== ports.length ||
      !ports.every(n => port(n) && !excluded.has(n)) || typeof reverse !== 'boolean' ||
      !label(title, 40) || !label(reason, 240)) return invalid;
  return { ports, reverse: ports.length > 0 && reverse, title: title.trim(), reason: reason.trim() };
}

/** 宿主确认授权、在线中继及必要回滚后，每次点击至多交接一次；steps 只接收本次脱敏摘要。 */
export function createDirectAi(deps: Deps) {
  return async ({ peer, steps, candidates, signal }: Input): Promise<Proposal> => {
    signal.throwIfAborted();
    if (!label(peer, 256) || !steps.length || steps.length > 64 || candidates.length > 256 ||
        steps.some(step => step.length > 1024 || !step.trim())) return stop('缺少完整的直连诊断摘要');
    // 即使调用方漏列了某个步骤中的端口，也不重复探测。证据超限则停止，不截掉失败或回滚记录。
    const excluded = new Set(candidates.filter(port));
    for (const step of steps) {
      for (const n of step.match(/(?<!\d)\d{5}(?!\d)/g) ?? []) if (port(Number(n))) excluded.add(Number(n));
    }
    const evidence = JSON.stringify({ peer, steps, excludedPorts: [...excluded] });
    if (evidence.length > 12000) return stop('直连诊断摘要过长');
    const context = { audience: 'main', mode: 'standard', event: 'tailnet-direct/first', roles: [], tools: {} } as const;
    const system = prompts.compose({ ...context, at: 'system', facts: {} });
    const task = prompts.compose({ ...context, at: 'task', facts: { 'fact:evidence': evidence } });
    if (system.blocked || task.blocked || system.parts.length !== 1 || task.parts.length !== 1) return stop('直连任务装配失败');

    const budget = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    try {
      const route = deps.route();
      if (!route) return stop('没有可用的授权辅助模型');
      // 此次交接不切换路线或因额度耗尽换号重试，但仍记录额度和实际用量。
      const quota = deps.quota;
      const result = await runAuxiliaryText({
        factory: deps.factory,
        quota: quota && {
          noteSuccess: (...args) => quota.noteSuccess(...args),
          noteFailure: (...args) => { quota.noteFailure(...args); return null; },
        },
      }, {
        route: { ...route, fallbacks: [] }, signal: budget,
        systemPrompt: system.parts[0].text, userMessage: task.parts[0].text,
        onUsage: createAuxiliaryUsageRecorder({
          idPrefix: 'tailnet-direct', agent: 'tailnet-direct', session: null, resolveAccountKind: deps.resolveAccountKind,
        }),
      });
      budget.throwIfAborted();
      return parse(result.text, excluded);
    } catch {
      signal.throwIfAborted();
      return stop(budget.aborted ? 'AI 建议超时' : '辅助模型不可用');
    }
  };
}
