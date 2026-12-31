// 交接框与停止提示条共用新会话默认值，与服务端 resetHandoffRequest 保持一致。
import type { HandoffChoice, HandoffPref, SessionConfig } from '@cosyee/shared';
import { defaultModelConfig } from './SwitchAccountDialog';
import { NO_MODEL_SOURCE } from './modelPick';
import { usesDynamicCatalog } from '../../core/effort';
import { ENGINE_NAME } from '../../core/engineNames';
import type { ModelSource } from '../../app/useDraftModelMemory';

/** 优先使用按来源账号记忆的目标，否则使用该账号的默认模型。 */
export function handoffDefaults(args: {
  from: string;
  /** 原会话引擎（各引擎的默认强度不同） */
  engine?: SessionConfig['engine'];
  pref?: HandoffPref | null;
  /** 动态目录未读且该账号没有模型记忆时，沿用会话的实际选择 */
  session?: Partial<SessionConfig> | null;
  memory: Record<string, SessionConfig> | undefined;
  defaults: SessionConfig;
  models?: Record<string, ModelSource | undefined>;
}): HandoffPref {
  const { from, engine, pref, session, memory, defaults, models } = args;
  if (pref?.target) return { target: { ...pref.target } };
  const src = models?.[from] ?? NO_MODEL_SOURCE;
  // 动态目录未读时，全局默认不代表这个账号实际可用的模型。
  const saved = memory?.[from];
  const config = usesDynamicCatalog(engine) && !Array.isArray(src.list)
    ? (saved?.model ? saved : session)
    : defaultModelConfig(from, memory, defaults, src, engine);
  return { target: { account: from, model: config?.model ?? '', ...(config?.effort ? { effort: config.effort } : {}) } };
}

/** 停止提示条「立即执行」使用同一份目标设置。 */
export const resetHandoffChoices = handoffDefaults;

type Engine = NonNullable<HandoffChoice['engine']>;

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

/** 停止提示条的交接摘要；跨引擎时写明新引擎。 */
export function handoffSummaryText(
  c: HandoffPref,
  labelOf: (account: string, engine?: Engine) => string,
  modelLabel: (account: string, model: string, engine?: Engine) => string,
  sourceEngine: Engine = 'claude',
): string {
  const te = c.target.engine && c.target.engine !== sourceEngine ? c.target.engine : undefined;
  return `新会话 ${choiceText(c.target, labelOf, modelLabel, te)}`;
}
