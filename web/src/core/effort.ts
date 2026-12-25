// 思考强度文案与 Codex 档位适配（纯函数）：主菜单、委派菜单、会话设置共用。
// Claude 的 EFFORTS 保持原定义（含推荐徽标 / 提示）；Codex 只按模型实际返回的档位取交集，不补档、不伪造选项。
import { CODEX_EFFORTS, defaultMainEffort, EFFORTS, isMainEngineId, type DelegateEffort, type Effort } from '@cosyee/shared';

/** 强度可以是「跟随模型默认」，且只按模型真实返回的档位取值的主代理：Codex、CodeBuddy、DeepSeek Harness、Kiro */
export function followsModelEffort(engine: string | null | undefined): boolean {
  return engine === 'codex' || (isMainEngineId(engine) && defaultMainEffort(engine) === 'default');
}

/** 还没选模型时的强度 */
export const initialEffort = (engine: string | null | undefined): Effort => (followsModelEffort(engine) ? 'default' : 'medium');

/** 主会话「跟随模型默认」的占位值（委派仍是 null） */
export const CODEX_DEFAULT_EFFORT = 'default' as const;
/** 两处菜单里「持续」的说明小字 */
export const PERSISTENT_EFFORT_NOTE = '适合长时间任务';

const EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中等',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极高',
  persistent: '持续',
  default: '默认',
};

export function effortLabel(e: Effort | DelegateEffort | string): string {
  return EFFORTS.find((x) => x.id === e)?.label ?? EFFORT_LABELS[e] ?? e;
}

/** 模型真实支持的 Codex 档位（按固定顺序，只保留模型返回的值） */
export function codexEfforts(raw: readonly string[] | null | undefined): Effort[] {
  if (!raw?.length) return [];
  return CODEX_EFFORTS.filter((e) => raw.includes(e)) as Effort[];
}

/** 某模型（Codex 引擎的 CliModel 列表）实际支持的档位；undefined = 不知道 / 不在列表里 */
export function codexModelEfforts(model: string | null | undefined, list: readonly { value: string; efforts?: readonly string[] }[] | null | undefined): readonly string[] | undefined {
  if (!model || !list?.length) return undefined;
  return list.find((m) => m.value === model)?.efforts;
}

/** 菜单默认项备注：模型有明确默认档位时才显示 */
export function codexDefaultEffortNote(defaultEffort: string | null | undefined): string | undefined {
  return defaultEffort && defaultEffort !== 'default' ? `模型默认：${effortLabel(defaultEffort)}` : undefined;
}

/** 下拉选项里的默认项（没有备注位置，把实际默认档位写进名称） */
export function codexDefaultEffortLabel(defaultEffort: string | null | undefined): string {
  return defaultEffort && defaultEffort !== 'default' ? `默认（${effortLabel(defaultEffort)}）` : '默认';
}

/**
 * 主会话 Codex 换模型 / 刷新模型列表后的强度：仍支持则保留（含默认占位）；
 * 明确不支持则回默认占位；能力未知（undefined）时保持原值，不覆盖已有设置。
 */
export function fitCodexEffort<E extends string>(effort: E, raw: readonly string[] | null | undefined): E | 'default' {
  if (effort === 'default' || raw === undefined || raw === null) return effort;
  return codexEfforts(raw).some((e) => e === effort) ? effort : 'default';
}

/**
 * 委派路线 Codex 的强度：仍支持则保留，明确不支持回默认 null；
 * 能力未知（undefined / null）时保持原值，不覆盖已有设置。
 */
export function fitCodexDelegateEffort<E extends string>(effort: E | null, raw: readonly string[] | null | undefined): E | null {
  if (!effort || effort === 'default') return null;
  if (raw === undefined || raw === null) return effort;
  return codexEfforts(raw).some((e) => e === effort) ? effort : null;
}
