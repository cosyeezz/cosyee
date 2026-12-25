// 「整理后交给新会话」两组选择的默认值（交接框与停止提示条小字共用）。
// 服务端到点自动交接按同一规则取值（manager.ts 的 resetHandoffRequest）。
import type { HandoffChoice, HandoffPref, SessionConfig } from '@cosyee/shared';
import { fitEffortForModel } from '@cosyee/shared';
import { modelAvailable } from '../../app/useDraftModelMemory';
import { defaultModelConfig } from './SwitchAccountDialog';
import { NO_MODEL_SOURCE } from './modelPick';
import { codexModelEfforts, fitCodexEffort } from '../../core/effort';
import type { ModelSource } from '../../app/useDraftModelMemory';

/**
 * 有原账号（交接前会话所用账号）的记忆就用记忆；没有时：
 * 整理 = 原账号 + 会话当前的模型与思考程度；新会话 = 原账号 + 该账号的默认模型。
 */
export function handoffDefaults(args: {
  from: string;
  /** 原会话引擎（Codex 的默认强度与其它引擎不同） */
  engine?: SessionConfig['engine'];
  pref?: HandoffPref | null;
  /** 会话当前的模型 / 思考程度；缺失时退回原账号的默认模型 */
  session?: Partial<SessionConfig> | null;
  memory: Record<string, SessionConfig> | undefined;
  defaults: SessionConfig;
  models?: Record<string, ModelSource | undefined>;
}): { organize: HandoffChoice; target: HandoffChoice } {
  const { from, engine, pref, session, memory, defaults, models } = args;
  if (pref) return { organize: { ...pref.organize }, target: { ...pref.target } };
  const src = models?.[from] ?? NO_MODEL_SOURCE;
  if (engine === 'pi' && !Array.isArray(src.list)) {
    // 目录未读时全局默认不代表原账号可用；只复用该会话或原账号的真实选择。
    const choice = (config?: Partial<SessionConfig> | null): HandoffChoice => ({
      account: from, model: config?.model ?? '', ...(config?.effort ? { effort: config.effort } : {}),
    });
    const saved = memory?.[from];
    return {
      organize: choice(session?.model ? session : saved),
      target: choice(saved?.model ? saved : session),
    };
  }
  const own = defaultModelConfig(from, memory, defaults, src, engine);
  let model = session?.model || own.model;
  let effort = session?.model ? session.effort ?? own.effort : own.effort;
  if (engine === 'codex') {
    effort = fitCodexEffort(effort as SessionConfig['effort'], codexModelEfforts(model, src.list));
  }
  if (engine === 'pi' && session?.model) {
    if (modelAvailable(session.model, src, engine) === false) {
      model = own.model;
      effort = own.effort;
    } else if (Array.isArray(src.list)) {
      const matched = src.list.find((m) => m.value === model);
      if (matched) {
        const fit = fitEffortForModel(effort, matched, undefined, 'none');
        if (fit) effort = fit as SessionConfig['effort'];
      }
    }
  }
  return {
    organize: { account: from, model, ...(effort ? { effort } : {}) },
    target: { account: from, model: own.model, ...(own.effort ? { effort: own.effort } : {}) },
  };
}

/**
 * 「整理到新会话执行」实际采用的两组（到点自动执行、停止提示条「立即执行」；与 manager.ts 的 resetHandoffRequest 同一规则）：
 * 有原账号的交接设置就用设置（新会话可以是别的引擎类型，target.engine 缺省 = 原类型），没有时按 handoffDefaults 的默认值。
 */
export function resetHandoffChoices(args: Parameters<typeof handoffDefaults>[0]): { organize: HandoffChoice; target: HandoffChoice } {
  return handoffDefaults(args);
}

type Engine = NonNullable<HandoffChoice['engine']>;
const ENGINE_NAME: Record<Engine, string> = { claude: 'Claude', agy: 'Agy', pi: 'Pi', codex: 'Codex',
  codebuddy: 'CodeBuddy', dsh: 'DeepSeek Harness', kirocli: 'Kiro CLI' };

/** 一组选择的简短文字：「账号·模型」；engine 给了（跨类型的新会话）时前面加类型名「Agy 账号·模型」 */
export function choiceText(
  c: HandoffChoice,
  labelOf: (account: string, engine?: Engine) => string,
  modelLabel: (account: string, model: string, engine?: Engine) => string,
  engine?: Engine,
): string {
  const text = `${labelOf(c.account, engine)}·${modelLabel(c.account, c.model, engine)}`;
  return engine ? `${ENGINE_NAME[engine]} ${text}` : text;
}

/** 停止提示条选「整理到新会话执行」时的说明小字；新会话换了类型时写明类型 */
export function handoffSummaryText(
  c: { organize: HandoffChoice; target: HandoffChoice },
  labelOf: (account: string, engine?: Engine) => string,
  modelLabel: (account: string, model: string, engine?: Engine) => string,
  sourceEngine: Engine = 'claude',
): string {
  const te = c.target.engine && c.target.engine !== sourceEngine ? c.target.engine : undefined;
  return `整理 ${choiceText(c.organize, labelOf, modelLabel)} → 新会话 ${choiceText(c.target, labelOf, modelLabel, te)}`;
}
