// 账号下的模型 / 思考程度下拉的共用逻辑：切换执行账号框与「交给新会话」框都按账号取可选模型。
// 默认值取该账号最后一次用的配置 → 全局默认 → 第一项（见 SwitchAccountDialog 的 defaultModelConfig）。
import {
  EFFORTS, PI_EFFORT_UNSUPPORTED_REASON, clampEffort, effortsFor, findModel, fitEffortForModel, hasModelMapping,
  menuModelLabel, menuModels, modelEffortOptions, normalizeEffortId, normalizeEffortList, type Effort,
  type ModelEffortOption, type SessionConfig,
} from '@cosyee/shared';
import type { ModelSource } from '../../app/useDraftModelMemory';
import { codexDefaultEffortLabel, codexEfforts, codexModelEfforts, effortLabel, fitCodexEffort, followsModelEffort } from '../../core/effort';

/** 还没读到模型列表（或没有该账号的来源）时按内置模型表 */
export const NO_MODEL_SOURCE: ModelSource = { list: null, map: null };

export interface ModelSelectOption {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export type EffortSelectOption = ModelEffortOption;

type Engine = SessionConfig['engine'];
const piEngine = (engine?: Engine) => engine === 'pi';

/** 下拉里显示的思考程度文字：禁用项只显示短标签与「暂不可用」 */
export function effortSelectLabel(o: EffortSelectOption): string {
  return o.disabled ? `${o.label}（暂不可用）` : o.label;
}

/** 悬停提示：启用项只展示与短标签不同的描述；禁用项说明当前 Pi 不支持并附详细描述 */
export function effortSelectHint(o: EffortSelectOption): string | undefined {
  if (o.disabled) {
    const reason = o.reason || PI_EFFORT_UNSUPPORTED_REASON;
    const desc = o.description && o.description !== o.label && o.description !== reason ? o.description : undefined;
    return desc ? `${reason}\n${desc}` : reason;
  }
  return o.description && o.description !== o.label ? o.description : undefined;
}

/**
 * 模型下拉的选项：该账号可选模型（主要 + 更多）；当前选中的不在其中时补在最前面。
 * 非 Claude 不回退内置 Claude 模型表；已加载空表就是没有选项；列表缺失/未加载时返回空（由调用方显示加载态）。
 */
export function modelOptionList(src: ModelSource, model: string | null, engine?: Engine): ModelSelectOption[] {
  if (piEngine(engine)) {
    if (!Array.isArray(src.list)) return [];
    const all = src.list.map((m) => {
      const out: ModelSelectOption = { id: m.value, label: m.displayName || m.value };
      if (m.description) out.description = m.description;
      return out;
    });
    if (model && !all.some((o) => o.id === model)) {
      if (!all.length) return all;
      const label = `${menuModelLabel(model, src.list, src.map) || model}（不可用）`;
      return [{ id: model, label }, ...all];
    }
    return all;
  }
  if (Array.isArray(src.list) && src.list.length === 0 && !hasModelMapping(src.map)) return [];
  const mm = menuModels(src.list, src.map);
  const all: ModelSelectOption[] = [...mm.primary, ...mm.more].map((o) => ({ id: o.id, label: o.label, ...(o.note ? { description: o.note } : {}) }));
  if (model && !all.some((o) => o.id === model)) {
    return [{ id: model, label: menuModelLabel(model, src.list, src.map) }, ...all];
  }
  return all;
}

function claudeEffortOptions(model: string, src: ModelSource): EffortSelectOption[] {
  const levels = effortsFor(model, src.list);
  const all = levels ?? EFFORTS.map((e) => e.id);
  const matched = Array.isArray(src.list) ? findModel(model, src.list) : undefined;
  const options: EffortSelectOption[] = EFFORTS.filter((e) => all.includes(e.id)).map((e) => {
    const desc = matched?.effortDescriptions?.[e.id]?.trim();
    const out: EffortSelectOption = { id: e.id, label: desc || e.label };
    if (e.badge) out.badge = e.badge;
    if (e.info) out.info = e.info;
    if (desc) out.description = desc;
    return out;
  });
  const known = new Set(options.map((o) => o.id));
  for (const id of normalizeEffortList(matched?.unsupportedEfforts) ?? []) {
    if (known.has(id)) continue;
    known.add(id);
    const builtin = EFFORTS.find((e) => e.id === id);
    const desc = matched?.effortDescriptions?.[id]?.trim();
    options.push({
      id,
      label: desc || builtin?.label || id,
      description: desc,
      disabled: true,
      reason: desc ?? '当前引擎暂不支持此档位',
    });
  }
  return options;
}

/** 思考程度下拉的选项：所选模型支持的档位（Codex、CodeBuddy、DeepSeek Harness、Kiro 按模型实际档位 + 默认项，不补档；Pi 按服务端返回顺序与描述，含禁用未支持项） */
export function effortOptionList(model: string, src: ModelSource, engine?: SessionConfig['engine']): EffortSelectOption[] {
  if (followsModelEffort(engine)) {
    const m = src.list?.find((x) => x.value === model);
    const levels = codexEfforts(m?.efforts);
    if (!levels.length) return [] as { id: string; label: string }[];
    return [
      { id: 'default', label: codexDefaultEffortLabel(m?.defaultEffort) },
      ...levels.map((e) => ({ id: e as string, label: effortLabel(e) })),
    ];
  }
  if (piEngine(engine)) {
    if (!Array.isArray(src.list)) return [];
    const m = src.list.find((x) => x.value === model);
    return m ? modelEffortOptions(m) : [];
  }
  return claudeEffortOptions(model, src);
}

/** 换模型后思考程度收敛到新模型支持的档位（非 Claude 只使用模型元数据，不伪造支持） */
export function clampEffortFor(effort: Effort, model: string, src: ModelSource, engine?: SessionConfig['engine']): Effort {
  if (followsModelEffort(engine)) return fitCodexEffort(effort, codexModelEfforts(model, src.list));
  if (piEngine(engine)) {
    const m = src.list?.find((x) => x.value === model);
    return (m ? fitEffortForModel(effort, m, undefined, 'none') : normalizeEffortId(effort)) as Effort;
  }
  return clampEffort(effort, effortsFor(model, src.list));
}
