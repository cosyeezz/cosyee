import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLockedTool, type DelegateTuningPolicy, type EngineUsage } from '@cosyee/shared';
import { fault, type DriverStart } from '../../contract.js';
import { resolveDriverSpec } from '../../spec.js';
import { safeName } from '../acp/migrate.js';
import { bridgeTool } from '../acp/policy.js';
import { systemText } from '../acp/resources.js';
import type { Json } from '../acp/rpc.js';
import { number } from '../acp/session.js';

export const AGENT = 'cosyee-delegate';
const COMPACT_PERCENT = 80;
/** 委派会话默认禁用的工具：Kiro 自带的子代理 / 工作流 / 会话信息更新 / 交互与技能 */
export const KIROCLI_EXCLUDED_TOOLS = [
  'invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'update_session_information',
  'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill',
] as const;
/** 仅允许放开 tuningView 中非原生子代理项；原生子代理与无人值守 ask/plan/skill 不可放开 */
const TUNABLE_EXCLUDED = new Set(['update_session_information']);
export const KIROCLI_LOCKED_EXCLUDED_TOOLS: readonly string[] = KIROCLI_EXCLUDED_TOOLS.filter(
  n => !TUNABLE_EXCLUDED.has(n) || isLockedTool(n, 'kirocli'),
);

export function kiroEffectiveExcludedTools(tuning?: DelegateTuningPolicy): string[] {
  const allow = new Set((tuning?.allow ?? []).filter(n => TUNABLE_EXCLUDED.has(n) && !isLockedTool(n, 'kirocli')));
  const base = KIROCLI_EXCLUDED_TOOLS.filter(n => !allow.has(n));
  const extra = (tuning?.deny ?? []).filter(n => !bridgeTool(n) && !isLockedTool(n, 'kirocli'));
  return [...new Set([...base, ...extra])];
}

function promptFile(home: string, sid: string) {
  return path.join(home, 'cosyee-session-prompts', safeName(sid) + '.txt');
}

export async function remember(s: DriverStart, sid: string) {
  const file = promptFile(s.account.home, sid);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, s.systemPrompt, { mode: 0o600 });
}

export async function kiroMeta(s: DriverStart) {
  if (s.native?.extra?.legacy && !s.systemPrompt) {
    const file = promptFile(s.account.home, s.native.id);
    s.systemPrompt = await readFile(file, 'utf8').catch(e => {
      if (e.code === 'ENOENT') return '';
      throw e;
    });
  }
  const p = s.resources.tools;
  if (p.only?.some(id => !bridgeTool(id)) ||
    p.disableCategories?.some(c => !['agent', 'ask', 'plan'].includes(c)) && !p.only)
    throw fault('UNSUPPORTED', '无法验证 Kiro CLI 原生工具的白名单或类别过滤');
  const sessionSpec = resolveDriverSpec('kirocli', s);
  const tuning = sessionSpec.launch.pool === 'task' && sessionSpec.persistence !== 'ephemeral' ? s.resources.tuning : undefined;
  const effectiveExcluded = kiroEffectiveExcludedTools(tuning);
  const policyDisable = (p.disable ?? []).filter(n => !bridgeTool(n) && !isLockedTool(n, 'kirocli'));
  // 侧边栏主会话不列技能：CLI 是否另外加载自带技能还没有定论。
  const own = sessionSpec.visibility === 'sidebar' ? { ...s, resources: { ...s.resources, skills: [] } } : s;
  return { kiro: {
    modeId: AGENT,
    customAgents: [{ id: AGENT, description: 'Cosyee', prompt: systemText(own), model: 'auto',
      tools: p.only ? [] : '*', excludedTools: [...new Set([...effectiveExcluded, ...policyDisable])] }],
    settings: { compaction: { enabled: true, autoCompactionThreshold: COMPACT_PERCENT } },
  } };
}

export function kiroCredits(sid: string, meta: Json) {
  const id = meta.turnId || meta.executionId;
  if (!id || !Array.isArray(meta.promptTurnSummaries)) return;
  let sum: number | undefined;
  for (const summary of meta.promptTurnSummaries) {
    if (/^credits?$/i.test(summary.unit ?? 'credit') && number(summary.usage) !== null) sum = (sum ?? 0) + summary.usage;
  }
  if (sum === undefined) return;
  const usage: Partial<EngineUsage> = { final: true, amounts: [{ unit: 'credit', value: Math.round(sum * 1e6) / 1e6 }] };
  return { id: 'kirocli:' + sid + ':' + id, usage };
}

/** 接口只给百分比。窗口由占用明细反推，推不出又没有以前的实测值时标为未知。 */
export function kiroContext(meta: Json, known?: number) {
  if (number(meta.usagePercentage) === null) return;
  const percent = Math.min(100, meta.usagePercentage);
  let window = known ?? null;
  let measured = false;
  let largest = 0;
  for (const b of Object.values<Json>(meta.breakdown ?? {})) {
    if (b?.tokens >= 2000 && b.percent >= 0.2 && b.tokens > largest) {
      largest = b.tokens;
      measured = true;
      const estimate = b.tokens * 100 / b.percent;
      window = [128_000, 200_000, 256_000, 400_000, 1_000_000, 2_000_000].reduce((a, b) =>
        Math.abs(Math.log(a / estimate)) <= Math.abs(Math.log(b / estimate)) ? a : b);
    }
  }
  const threshold = number(meta.summarizationThreshold) ?? number(meta.contextUsage?.summarizationThreshold) ?? COMPACT_PERCENT;
  return { used: window && Math.round(window * percent / 100), percent, window, measured,
    ...(window && { compactAt: Math.round(window * threshold / 100) }) };
}
