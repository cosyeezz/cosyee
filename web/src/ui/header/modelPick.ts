// 账号下的模型 / 思考程度下拉的共用逻辑：切换执行账号框与「交给新会话」框都按账号取可选模型。
// 默认值取该账号最后一次用的配置 → 全局默认 → 第一项（见 SwitchAccountDialog 的 defaultModelConfig）。
import { EFFORTS, clampEffort, effortsFor, menuModelLabel, menuModels, type Effort, type SessionConfig } from '@cosyee/shared';
import type { ModelSource } from '../../app/useDraftModelMemory';
import { codexDefaultEffortLabel, codexEfforts, codexModelEfforts, effortLabel, fitCodexEffort } from '../../core/effort';

/** 还没读到模型列表（或没有该账号的来源）时按内置模型表 */
export const NO_MODEL_SOURCE: ModelSource = { list: null, map: null };

/** 模型下拉的选项：该账号可选模型（主要 + 更多）；当前选中的不在其中时补在最前面 */
export function modelOptionList(src: ModelSource, model: string | null): { id: string; label: string }[] {
  const mm = menuModels(src.list, src.map);
  const all = [...mm.primary, ...mm.more].map((o) => ({ id: o.id, label: o.label }));
  return model && !all.some((o) => o.id === model) ? [{ id: model, label: menuModelLabel(model, src.list, src.map) }, ...all] : all;
}

/** 思考程度下拉的选项：所选模型支持的档位（Codex 按模型实际档位 + 默认项，不补档） */
export function effortOptionList(model: string, src: ModelSource, engine?: SessionConfig['engine']) {
  if (engine === 'codex') {
    const m = src.list?.find((x) => x.value === model);
    const levels = codexEfforts(m?.efforts);
    if (!levels.length) return [] as { id: string; label: string }[];
    return [
      { id: 'default', label: codexDefaultEffortLabel(m?.defaultEffort) },
      ...levels.map((e) => ({ id: e as string, label: effortLabel(e) })),
    ];
  }
  const levels = effortsFor(model, src.list);
  const all = levels ?? EFFORTS.map((e) => e.id);
  return EFFORTS.filter((e) => all.includes(e.id));
}

/** 换模型后思考程度收敛到新模型支持的档位 */
export function clampEffortFor(effort: Effort, model: string, src: ModelSource, engine?: SessionConfig['engine']): Effort {
  if (engine === 'codex') return fitCodexEffort(effort, codexModelEfforts(model, src.list));
  return clampEffort(effort, effortsFor(model, src.list));
}
