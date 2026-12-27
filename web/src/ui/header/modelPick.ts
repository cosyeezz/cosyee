// 切换账号与交接框共用的模型选项和强度提示。
import {
  PI_EFFORT_UNSUPPORTED_REASON, hasModelMapping, menuModelLabel, menuModels,
  type ModelEffortOption, type SessionConfig,
} from '@cosyee/shared';
import type { ModelSource } from '../../app/useDraftModelMemory';
import { usesAccountCatalog, usesDynamicCatalog } from '../../core/effort';

export const NO_MODEL_SOURCE: ModelSource = { list: null, map: null };

export interface ModelSelectOption {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function effortSelectLabel(o: ModelEffortOption): string {
  return o.disabled ? `${o.label}（暂不可用）` : o.label;
}

export function effortSelectHint(o: ModelEffortOption): string | undefined {
  if (o.disabled) {
    const reason = o.reason || PI_EFFORT_UNSUPPORTED_REASON;
    const desc = o.description && o.description !== o.label && o.description !== reason ? o.description : undefined;
    return desc ? `${reason}\n${desc}` : reason;
  }
  return o.description && o.description !== o.label ? o.description : undefined;
}

/** 当前选中的不在目录时补在最前面；只有账号目录可回退到内置模型。 */
export function modelOptionList(src: ModelSource, model: string | null, engine?: SessionConfig['engine']): ModelSelectOption[] {
  if (!usesAccountCatalog(engine) && !src.list?.length) return [];
  if (Array.isArray(src.list) && !src.list.length && !hasModelMapping(src.map)) return [];
  const dynamic = usesDynamicCatalog(engine);
  let all: ModelSelectOption[];
  if (dynamic) {
    all = (src.list ?? []).map(m => ({ id: m.value, label: m.displayName || m.value, ...(m.description ? { description: m.description } : {}) }));
  } else {
    const mm = menuModels(src.list, src.map);
    all = [...mm.primary, ...mm.more].map(o => ({ id: o.id, label: o.label, ...(o.note ? { description: o.note } : {}) }));
  }
  if (model && !all.some(o => o.id === model)) {
    const label = menuModelLabel(model, src.list, src.map);
    return [{ id: model, label: dynamic ? `${label || model}（不可用）` : label }, ...all];
  }
  return all;
}
