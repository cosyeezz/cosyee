// 主会话模型目录和强度。委派只共用文案与 Codex 固定顺序，不使用主会话默认占位。
import {
  CODEX_EFFORTS, DEFAULT_MAIN_ENGINE, defaultMainEffort, EFFORTS, hasAccountCatalog, isMainEngineId, mainModelPolicy, isSafeEffortValue,
  clampEffort, effortsFor, findModel, fitEffortForModel, modelEffortOptions, normalizeEffortList,
  type DelegateEffort, type Effort, type MainEngineId, type ModelEffortOption, type ModelListItem,
} from '@cosyee/shared';

type Engine = MainEngineId | undefined;
type List = readonly ModelListItem[] | null | undefined;

export const usesAccountCatalog = (engine: Engine) => hasAccountCatalog(engine ?? DEFAULT_MAIN_ENGINE);
export const usesDynamicCatalog = (engine: Engine) => mainModelPolicy(engine).mode === 'dynamic';

/** 仅控制无目录时的旧菜单文案；请求失败由加载状态单独表示。 */
export function showsCatalogLoading(engine: Engine): boolean {
  const { mode } = mainModelPolicy(engine);
  return mode === 'dynamic' || mode === 'declared' || mode === 'defaultOnly';
}

/** 强度可以是「跟随模型默认」，且只按模型真实返回的档位取值的主代理：Codex、CodeBuddy、DeepSeek Harness、Kiro */
export function followsModelEffort(engine: string | null | undefined): boolean {
  return isMainEngineId(engine) && (mainModelPolicy(engine).mode === 'extended' || defaultMainEffort(engine) === 'default');
}

/** 还没选模型时的强度 */
export const initialEffort = (engine: string | null | undefined): Effort => (followsModelEffort(engine) ? 'default' : 'medium');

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
  return EFFORTS.find((x) => x.id === e)?.label ?? (Object.hasOwn(EFFORT_LABELS, e) ? EFFORT_LABELS[e]! : e);
}

/** 模型真实支持的 Codex 档位（按固定顺序，只保留模型返回的值） */
export function codexEfforts(raw: readonly string[] | null | undefined): Effort[] {
  if (!raw?.length) return [];
  return CODEX_EFFORTS.filter((e) => raw.includes(e)) as Effort[];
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
  // 传入已按引擎过滤的目录；模型声明的自定义档位不一定属于 Codex 枚举。
  return raw.includes(effort) ? effort : 'default';
}

/** Codex 缺档位时保留未知；模型自定义档位排在已知档位之后。 */
export function catalogLevels(engine: MainEngineId, raw: readonly string[] | undefined): string[] | undefined {
  const policy = mainModelPolicy(engine);
  switch (policy.mode) {
    case 'account': return raw?.slice();
    case 'dynamic': return normalizeEffortList(raw);
    case 'fixed': return policy.levels.filter(e => !raw?.length || raw.includes(e));
    case 'defaultOnly': return [];
    case 'extended': return raw === undefined ? undefined : codexEfforts(raw);
    case 'declared': {
      const levels = new Set(codexEfforts(raw));
      for (const id of raw ?? []) if (id !== 'default' && isSafeEffortValue(id)) levels.add(id);
      return [...levels];
    }
  }
}

export function fitMainEffort(engine: Engine, effort: Effort | undefined, model: string, list: List): Effort {
  const current = effort ?? initialEffort(engine);
  const policy = mainModelPolicy(engine);
  if (policy.mode === 'defaultOnly') return 'default';
  if ('levels' in policy) {
    const allowed: readonly string[] = policy.levels;
    const levels = effortsFor(model, list)?.filter(e => allowed.includes(e));
    return clampEffort(current, levels?.length ? levels : allowed);
  }
  const item = list?.find(m => m.value === model);
  if (policy.mode === 'dynamic') {
    const want = isSafeEffortValue(effort) ? effort : undefined;
    return fitEffortForModel(want, item, undefined, 'none') ?? initialEffort(engine);
  }
  return fitCodexEffort(current, item && engine ? catalogLevels(engine, item.efforts) : undefined);
}

/** 下拉沿用旧账号目录的五档兜底，主菜单对无档位的模型隐藏整项。 */
export function mainEffortOptions(engine: Engine, model: string, list: List, view: 'menu' | 'select' | 'switch'): ModelEffortOption[] {
  const policy = mainModelPolicy(engine);
  const item = policy.mode === 'account' ? findModel(model, list) : list?.find(m => m.value === model);
  if (policy.mode === 'dynamic') return modelEffortOptions(item);
  if (!('levels' in policy)) {
    const levels = engine && catalogLevels(engine, item?.efforts);
    if (!levels?.length) return [];
    return [
      { id: 'default', label: view === 'menu' ? '默认' : codexDefaultEffortLabel(item?.defaultEffort) },
      ...levels.map(id => ({ id, label: effortLabel(id) })),
    ];
  }
  if (view === 'switch' && item && !item.efforts?.length) return [];
  const fallback = view === 'select' || (!item && (view === 'switch' || policy.mode === 'account'));
  const levels: readonly string[] = item?.efforts?.length ? item.efforts : fallback ? policy.levels : [];
  const allowed: readonly string[] = policy.levels;
  const options: ModelEffortOption[] = EFFORTS.filter(e => levels.includes(e.id) && allowed.includes(e.id)).map(e => {
    const desc = item?.effortDescriptions?.[e.id]?.trim();
    return desc ? { ...e, label: desc, description: desc } : { ...e };
  });
  if (policy.mode === 'account') {
    for (const id of normalizeEffortList(item?.unsupportedEfforts) ?? []) {
      if (options.some(o => o.id === id)) continue;
      const description = item?.effortDescriptions?.[id]?.trim();
      options.push({ id, label: description || EFFORTS.find(e => e.id === id)?.label || id,
        description, disabled: true, reason: description ?? '当前引擎暂不支持此档位' });
    }
  }
  return options;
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
