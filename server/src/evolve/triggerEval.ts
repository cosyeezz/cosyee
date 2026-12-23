// 自研 Skill 触发评估：不用官方 run_eval.py（select.select 在 Windows 不可用，且 claude -p 会加载真实插件污染结果）。
// 复用服务端已有的一次性模型调用工具（server/src/translate/claudeRunner.ts createClaudeRunner，干净空目录、禁工具/slash/MCP/setting-sources），
// 给模型一份「可用 skill 列表」（全部内置 + 自装 skill 的 name + description，目标 skill 换为候选 description），
// 问处理该用户请求时第一个会加载哪个 skill（或不加载），按 JSON 解析；并发限 4。
import { TRIGGER_PASS_BAR, type SkillTriggerEvalInput, type SkillTriggerEvalResult } from '@cosyee/shared';
import { createClaudeRunner, type ClaudeTranslateDeps } from '../translate/claudeRunner.js';
import type { TextRouteStep, TranslateRun, TranslateRunnerFactory } from '../translate/engine.js';
import { EvolveValidationError } from './apply.js';
import { isEvaluableSkillTarget, readSkillEffectiveFiles } from './skillOpt.js';
import { skillDescription } from './structure.js';
import { builtinTargets, evaluableExtraTargets, userSkillName } from './targets.js';

export const TRIGGER_EVAL_CONCURRENCY = 4;
export { TRIGGER_PASS_BAR };
const DEFAULT_RUNS = 3;
const MAX_RUNS = 10;
const DEFAULT_THRESHOLD = 0.5;
const ONE_SHOT_TIMEOUT_MS = 45_000;

export interface SkillEntry {
  target?: string;
  name: string;
  description: string;
}

export type OneShotModelFn = (systemPrompt: string, userPrompt: string, signal: AbortSignal) => Promise<string>;

export const SYSTEM_PROMPT = [
  '你是一个请求路由判断器。',
  '你会收到一份可用 skill 清单（每项有 name 和 description）以及一条用户请求。',
  '判断在处理该用户请求时，第一步是否应该加载某个 skill；如果要加载，选出最应该优先加载的那一个 skill 的 name；如果不需要加载任何 skill，返回 null。',
  '只输出一行合法 JSON，不要输出任何解释或代码块，格式：{"skill": "<skill name 或 null>"}',
].join('\n');

export function skillDisplayName(target: string): string {
  const user = userSkillName(target);
  if (user !== null) return user;
  if (target.startsWith('skill:')) return target.slice('skill:'.length);
  return target;
}

/** 收集当前全部可评估 skill 的 name + description，目标 skill 的 description 替换为候选值 */
export function collectSkillCatalog(
  target: string,
  candidateDesc: string,
  readFiles: (t: string) => Record<string, string> = readSkillEffectiveFiles,
): SkillEntry[] {
  const seen = new Set<string>();
  const out: SkillEntry[] = [];
  for (const t of [...builtinTargets(), ...evaluableExtraTargets()]) {
    const id = t.target;
    if (!id.startsWith('skill:cosyee:') && !id.startsWith('skill:user:')) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = skillDisplayName(id);
    let desc: string;
    if (id === target) {
      desc = candidateDesc;
    } else {
      const files = readFiles(id);
      desc = skillDescription(files['SKILL.md'] ?? '');
    }
    if (!desc) continue;
    out.push({ target: id, name, description: desc });
  }
  return out;
}

/** 解析模型返回的 JSON，提取 skill 名（null 表示不触发） */
export function parsePickedSkill(raw: string): string | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced ? fenced[1]! : trimmed).trim();
  const jsonMatch = /\{[\s\S]*\}/.exec(body);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]) as { skill?: unknown };
    if (typeof parsed.skill === 'string' && parsed.skill.trim() && parsed.skill.trim().toLowerCase() !== 'null') {
      return parsed.skill.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export function matchesTargetSkill(picked: string | null, target: string): boolean {
  if (!picked) return false;
  const full = skillDisplayName(target);
  if (picked === full || picked === target) return true;
  if (full.startsWith('cosyee:') && picked === full.slice('cosyee:'.length)) return true;
  return false;
}

/** 旧运行器依赖；或新引擎的运行器工厂加同一套候选账号 */
export type ClaudeOneShotDeps = ClaudeTranslateDeps | {
  factory: TranslateRunnerFactory;
  candidates(route: TextRouteStep): readonly string[];
};

/** 基于 translate/claudeRunner.ts 构造一次性模型调用器（优先 claude 订阅组，其次 api / kiro，默认 haiku） */
export function createClaudeOneShot(
  deps: ClaudeOneShotDeps,
  model: string | null = 'haiku',
  timeoutMs = ONE_SHOT_TIMEOUT_MS,
  onUsage?: TranslateRun['onUsage'],
): OneShotModelFn {
  const runOnce = async (
    route: TextRouteStep,
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
  ): Promise<string> => {
    signal.throwIfAborted();
    const options = { systemPrompt, rawMessage: true };
    const runner = 'factory' in deps ? deps.factory.create(route, options) : createClaudeRunner(deps, route, options);
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await runner.run({
        lang: 'zh',
        text: userPrompt,
        signal: ac.signal,
        onDelta: () => {},
        ...(onUsage ? { onUsage } : {}),
      });
      return res.text;
    } catch (e) {
      runner.dispose();
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };

  return async (systemPrompt: string, userPrompt: string, signal: AbortSignal): Promise<string> => {
    const groups: TextRouteStep['group'][] = ['claude', 'api', 'kiro'];
    let lastErr: unknown = null;
    for (const group of groups) {
      const route: TextRouteStep = { backend: 'claude', group, model };
      if (!deps.candidates(route).length) continue;
      try {
        return await runOnce(route, systemPrompt, userPrompt, signal);
      } catch (e) {
        lastErr = e;
        if (signal.aborted) throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('没有可用的 Claude / API / Kiro 账号执行触发评估');
  };
}

/** 限制最大并发数运行任务列表 */
export async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

export interface TriggerEvalDeps {
  oneShot: OneShotModelFn;
  readFiles?: (target: string) => Record<string, string>;
  catalog?: (target: string, candidateDesc: string) => SkillEntry[];
  concurrency?: number;
}

export async function runTriggerEval(
  input: SkillTriggerEvalInput,
  deps: TriggerEvalDeps,
  signal: AbortSignal = new AbortController().signal,
): Promise<SkillTriggerEvalResult> {
  if (!input || typeof input.target !== 'string' || !isEvaluableSkillTarget(input.target)) {
    throw new EvolveValidationError(`不支持对该对象进行触发评估: ${String(input?.target ?? '')}`);
  }
  if (!Array.isArray(input.queries) || input.queries.length === 0) {
    throw new EvolveValidationError('queries 必须是非空数组');
  }
  for (const q of input.queries) {
    if (!q || typeof q.query !== 'string' || !q.query.trim() || typeof q.shouldTrigger !== 'boolean') {
      throw new EvolveValidationError('queries 每项必须包含非空 query 字符串和 shouldTrigger 布尔值');
    }
  }
  const runs =
    input.runsPerQuery === undefined
      ? DEFAULT_RUNS
      : Number.isInteger(input.runsPerQuery) && input.runsPerQuery >= 1 && input.runsPerQuery <= MAX_RUNS
        ? input.runsPerQuery
        : (() => {
            throw new EvolveValidationError(`runsPerQuery 必须是 1..${MAX_RUNS} 的整数`);
          })();
  const threshold =
    input.threshold === undefined
      ? DEFAULT_THRESHOLD
      : typeof input.threshold === 'number' && Number.isFinite(input.threshold) && input.threshold >= 0 && input.threshold <= 1
        ? input.threshold
        : (() => {
            throw new EvolveValidationError('threshold 必须是 0..1 之间的数');
          })();

  const readFiles = deps.readFiles ?? readSkillEffectiveFiles;
  const description =
    input.description !== undefined
      ? input.description.trim()
      : skillDescription(readFiles(input.target)['SKILL.md'] ?? '');
  if (!description) throw new EvolveValidationError('description 不能为空（请传入 description 或确保目标 SKILL.md 含 description）');

  const catalog = deps.catalog ? deps.catalog(input.target, description) : collectSkillCatalog(input.target, description, readFiles);

  const picks = input.queries.map((): Record<string, number> => Object.create(null));
  const hitCounts = new Array<number>(input.queries.length).fill(0);
  const tasks: (() => Promise<void>)[] = [];
  for (let qi = 0; qi < input.queries.length; qi++) {
    const query = input.queries[qi]!.query.trim();
    const userPrompt = routingPrompt(catalog, query);
    for (let r = 0; r < runs; r++) {
      tasks.push(async () => {
        const reply = await deps.oneShot(SYSTEM_PROMPT, userPrompt, signal);
        const picked = parsePickedSkill(reply);
        const name = picked ?? '(无)';
        picks[qi]![name] = (picks[qi]![name] ?? 0) + 1;
        if (matchesTargetSkill(picked, input.target)) hitCounts[qi]! += 1;
      });
    }
  }

  await runWithConcurrency(tasks, deps.concurrency ?? TRIGGER_EVAL_CONCURRENCY);

  const results = input.queries.map((q, i) => {
    const triggers = hitCounts[i]!;
    const rate = triggers / runs;
    const pass = (rate >= threshold) === q.shouldTrigger;
    return { picked: picks[i]!, query: q.query.trim(), shouldTrigger: q.shouldTrigger, triggers, runs, rate, pass };
  });
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  const accuracy = total > 0 ? passed / total : 0;
  const meetsBar = accuracy >= TRIGGER_PASS_BAR;
  return { description, results, passed, total, accuracy, passBar: TRIGGER_PASS_BAR, meetsBar };
}

export interface VisibleSkills {
  catalog: SkillEntry[];
  source: 'session' | 'default';
  sessionId?: string;
}

export function routingPrompt(catalog: SkillEntry[], query: string): string {
  const block = catalog.map(s => `- ${s.name}: ${s.description}`).join('\n');
  return `可用 skill 列表：\n${block}\n\n用户请求：\n${query}`;
}
