// 「整理后交给新会话」两组选择的默认值（交接框与停止提示条小字共用）。
// 服务端到点自动交接按同一规则取值（manager.ts 的 resetHandoffRequest）。
import type { HandoffChoice, HandoffPref, SessionConfig } from '@cosyee/shared';
import { defaultModelConfig } from './SwitchAccountDialog';
import { NO_MODEL_SOURCE } from './modelPick';
import type { ModelSource } from '../../app/useDraftModelMemory';

/**
 * 有原账号（交接前会话所用账号）的记忆就用记忆；没有时：
 * 整理 = 原账号 + 会话当前的模型与思考程度；新会话 = 原账号 + 该账号的默认模型。
 */
export function handoffDefaults(args: {
  from: string;
  pref?: HandoffPref | null;
  /** 会话当前的模型 / 思考程度；缺失时退回原账号的默认模型 */
  session?: Partial<SessionConfig> | null;
  memory: Record<string, SessionConfig> | undefined;
  defaults: SessionConfig;
  models?: Record<string, ModelSource | undefined>;
}): { organize: HandoffChoice; target: HandoffChoice } {
  const { from, pref, session, memory, defaults, models } = args;
  if (pref) return { organize: { ...pref.organize }, target: { ...pref.target } };
  const own = defaultModelConfig(from, memory, defaults, models?.[from] ?? NO_MODEL_SOURCE);
  const model = session?.model || own.model;
  const effort = session?.model ? session.effort ?? own.effort : own.effort;
  return {
    organize: { account: from, model, ...(effort ? { effort } : {}) },
    target: { account: from, model: own.model, ...(own.effort ? { effort: own.effort } : {}) },
  };
}

/**
 * 「整理到新会话执行」实际采用的两组（到点自动执行、停止提示条「立即执行」；与 manager.ts 的 resetHandoffRequest 同一规则）：
 * 有原账号的交接设置就用设置，没有时按 handoffDefaults 的默认值。
 */
export function resetHandoffChoices(args: Parameters<typeof handoffDefaults>[0]): { organize: HandoffChoice; target: HandoffChoice } {
  return handoffDefaults(args);
}

/** 一组选择的简短文字：「账号·模型」 */
export function choiceText(c: HandoffChoice, labelOf: (account: string) => string, modelLabel: (account: string, model: string) => string): string {
  return `${labelOf(c.account)}·${modelLabel(c.account, c.model)}`;
}

/** 停止提示条选「整理到新会话执行」时的说明小字 */
export function handoffSummaryText(
  c: { organize: HandoffChoice; target: HandoffChoice },
  labelOf: (account: string) => string,
  modelLabel: (account: string, model: string) => string,
): string {
  return `整理 ${choiceText(c.organize, labelOf, modelLabel)} → 新会话 ${choiceText(c.target, labelOf, modelLabel)}`;
}
