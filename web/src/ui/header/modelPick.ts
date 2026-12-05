// 账号下的模型 / 思考程度下拉的共用逻辑：切换执行账号框与「交给新会话」框都按账号取可选模型。
// 默认值取该账号最后一次用的配置 → 全局默认 → 第一项（见 SwitchAccountDialog 的 defaultModelConfig）。
import { EFFORTS, clampEffort, effortsFor, menuModelLabel, menuModels, type Effort } from '@cosyee/shared';
import type { ModelSource } from '../../app/useDraftModelMemory';

/** 还没读到模型列表（或没有该账号的来源）时按内置模型表 */
export const NO_MODEL_SOURCE: ModelSource = { list: null, map: null };

/** 模型下拉的选项：该账号可选模型（主要 + 更多）；当前选中的不在其中时补在最前面 */
export function modelOptionList(src: ModelSource, model: string | null): { id: string; label: string }[] {
  const mm = menuModels(src.list, src.map);
  const all = [...mm.primary, ...mm.more].map((o) => ({ id: o.id, label: o.label }));
  return model && !all.some((o) => o.id === model) ? [{ id: model, label: menuModelLabel(model, src.list, src.map) }, ...all] : all;
}

/** 思考程度下拉的选项：所选模型支持的档位 */
export function effortOptionList(model: string, src: ModelSource) {
  const levels = effortsFor(model, src.list);
  const all = levels ?? EFFORTS.map((e) => e.id);
  return EFFORTS.filter((e) => all.includes(e.id));
}

/** 换模型后思考程度收敛到新模型支持的档位 */
export function clampEffortFor(effort: Effort, model: string, src: ModelSource): Effort {
  return clampEffort(effort, effortsFor(model, src.list));
}
