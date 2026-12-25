// 模型菜单的数据构造（纯函数，便于单测）。条目来自 shared/models.ts 的 menuModels：
// - list：CLI 报告的该账号实际可用模型（GET /api/models）；没拉到时退回内置表，行为与原来一致；
// - map：配了模型映射的 API 账号，常用项换成映射过的别名，「更多模型」换成「自定义模型」（映射里的全部模型）。
// 子菜单每行带复制按钮，复制实际模型名（别名复制它映射到的模型）。
// 思考强度子菜单只列当前模型支持的档位（按服务端顺序），未支持项仅在服务端返回时禁用展示；不支持强度的模型整项隐藏。
import type { ApiModelMap, Effort, ModelEffortOption, ModelListItem, SessionConfig } from '@cosyee/shared';
import {
  EFFORTS, EFFORT_HINT, PI_EFFORT_UNSUPPORTED_REASON, clampEffort, effortsFor, findModel, fitEffortForModel,
  menuModelLabel, menuModels, modelEffortOptions, normalizeEffortId, normalizeEffortList, validDefaultEffort,
} from '@cosyee/shared';
import {
  codexDefaultEffortNote, codexEfforts, effortLabel, fitCodexEffort, followsModelEffort, PERSISTENT_EFFORT_NOTE,
} from '../../core/effort';
import type { MenuEntry } from './Menu';

export interface ModelMenuCtx {
  /** CLI 报告的模型列表；null / 不传 = 用内置表 */
  list?: readonly ModelListItem[] | null;
  /** 配了模型映射的 API 账号的映射表 */
  map?: ApiModelMap | null;
  /** 传了就在菜单末尾显示「刷新模型列表」 */
  onRefresh?: () => void;
  refreshing?: boolean;
}

const distinctHint = (text: string | undefined, label: string): string | undefined =>
  text && text !== label ? text : undefined;

/** 触发按钮上的强度文字；当前模型不支持强度时为 null */
export function effortSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string | null {
  if (followsModelEffort(config.engine)) {
    if (!ctx.list?.length) return null;
    const model = ctx.list?.find((m) => m.value === config.model);
    if (model?.efforts) {
      const supported = codexEfforts(model.efforts);
      if (!supported.length) return null;
      return config.effort === 'default' || !supported.includes(config.effort as Effort)
        ? '默认'
        : effortLabel(config.effort);
    }
    // 模型能力未知：不凭空补档位，只显示当前值
    return config.effort === 'default' ? '默认' : effortLabel(config.effort);
  }
  if (config.engine === 'pi') {
    if (!Array.isArray(ctx.list)) return null;
    const model = ctx.list.find((m) => m.value === config.model);
    if (!model) return null;
    const options = modelEffortOptions(model);
    if (!options.some((o) => !o.disabled)) return null;
    const cur = normalizeEffortId(config.effort);
    const hit = options.find((o) => o.id === cur && !o.disabled);
    if (hit) return hit.label;
    if (options.some((o) => o.id === cur)) return null;
    return cur ? `${cur}（不可用）` : null;
  }
  if (config.engine && config.engine !== 'claude' && !ctx.list?.length) return null;
  if (!effortsFor(config.model, ctx.list)) return null;
  const matched = Array.isArray(ctx.list) ? findModel(config.model, ctx.list) : undefined;
  const desc = matched?.effortDescriptions?.[config.effort]?.trim();
  if (desc) return desc;
  return EFFORTS.find((e) => e.id === config.effort)?.label ?? config.effort;
}

/** 触发按钮上的文字：「Sonnet 5.5 · 中等」，Ultracode 开启时再加「· Ultracode」；不支持强度的模型不显示强度 */
export function modelSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string {
  const effort = effortSummary(config, ctx);
  const pi = config.engine === 'pi';
  const matched = config.engine && config.engine !== 'claude' && Array.isArray(ctx.list)
    ? ctx.list.find((m) => m.value === config.model)
    : undefined;
  const label = matched ? matched.displayName || matched.value : menuModelLabel(config.model, ctx.list, ctx.map) || config.model;
  const modelGone = pi && Array.isArray(ctx.list) && !!config.model && !matched;
  const parts = [modelGone ? `${label}（不可用）` : label];
  if (effort) parts.push(effort);
  if (config.ultracode) parts.push('Ultracode');
  return parts.join(' · ');
}

/** 换模型：强度不在新模型支持范围内时落到最接近的档位 */
function withModel(config: SessionConfig, id: string, ctx: ModelMenuCtx): SessionConfig {
  if (followsModelEffort(config.engine)) {
    const raw = ctx.list?.find((m) => m.value === id)?.efforts;
    return { ...config, model: id, effort: fitCodexEffort(config.effort, raw) };
  }
  if (config.engine === 'pi') {
    const model = Array.isArray(ctx.list) ? ctx.list.find((m) => m.value === id) : undefined;
    const effort = model ? (fitEffortForModel(config.effort, model, undefined, 'none') ?? config.effort) : config.effort;
    return { ...config, model: id, effort: effort as SessionConfig['effort'] };
  }
  return { ...config, model: id, effort: clampEffort(config.effort, effortsFor(id, ctx.list)) };
}

function choices(config: SessionConfig, ctx: ModelMenuCtx): ReturnType<typeof menuModels> {
  if (!config.engine || config.engine === 'claude') return menuModels(ctx.list, ctx.map);
  const list = Array.isArray(ctx.list) ? ctx.list : [];
  if (config.engine !== 'pi') {
    return {
      primary: list.map((m) => ({ id: m.value, label: m.displayName })),
      more: [], moreLabel: '更多模型',
    };
  }
  return {
    primary: list.map((m) => ({
      id: m.value,
      label: m.displayName || m.value,
      ...(m.description ? { note: m.description } : {}),
      ...(m.isDefault ? { isDefault: true } : {}),
    })),
    more: [], moreLabel: '更多模型',
  };
}

function claudeEffortChoices(model: string, ctx: ModelMenuCtx): ModelEffortOption[] {
  const levels = effortsFor(model, ctx.list);
  const matched = Array.isArray(ctx.list) ? findModel(model, ctx.list) : undefined;
  const options: ModelEffortOption[] = (levels?.length ? EFFORTS.filter((e) => levels.includes(e.id)) : []).map((e) => {
    const desc = matched?.effortDescriptions?.[e.id]?.trim();
    const out: ModelEffortOption = { id: e.id, label: desc || e.label };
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

function legacyForeignEffortChoices(model: string, ctx: ModelMenuCtx): ModelEffortOption[] {
  const matched = Array.isArray(ctx.list) ? ctx.list.find((m) => m.value === model) : undefined;
  const levels = matched?.efforts;
  if (!levels?.length) return [];
  return EFFORTS.filter((e) => levels.includes(e.id)).map((e) => ({
    id: e.id,
    label: e.label,
    ...(e.badge ? { badge: e.badge } : {}),
    ...(e.info ? { info: e.info } : {}),
  }));
}

/** 数字热键 → 常用项（按顺序 1–4） */
export function modelHotkeys(
  config: SessionConfig,
  onChange: (c: SessionConfig) => void,
  onDone: () => void,
  ctx: ModelMenuCtx = {},
): Record<string, () => void> {
  const out: Record<string, () => void> = {};
  for (const m of choices(config, ctx).primary) {
    if (m.key) out[m.key] = () => { onChange(withModel(config, m.id, ctx)); onDone(); };
  }
  return out;
}

/** showUltracode=false 时隐藏 Ultracode 开关（会话实际设置表明当前模型不可用） */
export function buildModelMenu(
  config: SessionConfig,
  onChange: (c: SessionConfig) => void,
  showUltracode = true,
  ctx: ModelMenuCtx = {},
): MenuEntry[] {
  const { primary, more, moreLabel } = choices(config, ctx);
  const foreign = config.engine && config.engine !== 'claude';
  const pi = config.engine === 'pi';
  /** 强度可跟随模型默认（Codex 等） */
  const codex = followsModelEffort(config.engine);
  if (foreign) showUltracode = false;
  const pick = (id: string) => () => onChange(withModel(config, id, ctx));
  // 会话里的 id 可能是全名 / 带日期后缀，归一到列表里的那一项再勾选
  const selectedModel = pi && Array.isArray(ctx.list)
    ? ctx.list.find((m) => m.value === config.model)
    : undefined;
  const current = pi ? selectedModel?.value ?? config.model : findModel(config.model, ctx.list)?.value ?? config.model;
  const currentModel = ctx.list?.find((m) => m.value === config.model);
  const effortChoices = pi
    ? (selectedModel ? modelEffortOptions(selectedModel) : [])
    : foreign ? (codex ? [] : legacyForeignEffortChoices(config.model, ctx)) : claudeEffortChoices(config.model, ctx);
  const defaultEffort = pi ? validDefaultEffort(selectedModel) : undefined;
  const currentMissing = pi && Array.isArray(ctx.list) && ctx.list.length > 0 && !!config.model && !selectedModel;
  const currentEffort = normalizeEffortId(config.effort);
  const effortMissing = pi && !!selectedModel && !!currentEffort && !effortChoices.some((o) => o.id === currentEffort);
  const item = (m: (typeof primary)[number], withKey: boolean): MenuEntry => {
    const tooltip = pi ? distinctHint(m.note, m.label) : undefined;
    return {
      key: `m:${m.id}`,
      label: m.label,
      shortcut: withKey ? m.key : undefined,
      badge: withKey && m.isDefault ? '默认' : undefined,
      // Pi 的模型描述只做悬停提示；其他引擎保留原来的可见备注
      ...(pi ? {} : m.note ? { note: m.note } : {}),
      ...(tooltip ? { tooltip } : {}),
      checked: current === m.id,
      copy: withKey ? undefined : m.target ?? m.id,
      onSelect: pick(m.id),
    };
  };
  // 映射过的别名（有 target）排在前面，和后面的自定义条目之间加一条分隔线
  const moreItems = more.flatMap((m, i): MenuEntry[] =>
    i > 0 && more[i - 1]!.target && !m.target ? [{ kind: 'sep', key: 'sep-more' }, item(m, false)] : [item(m, false)]);
  // Codex 等：只有模型真实返回的档位（按固定顺序），不显示 Claude 的「中等（推荐）」，另加「默认」项
  const codexLevels = codex ? codexEfforts(currentModel?.efforts) : [];
  const codexCurrent = codex && (config.effort === 'default' || !codexLevels.includes(config.effort as Effort))
    ? 'default'
    : config.effort;
  const effortItems: MenuEntry[] = codex
    ? []
    : effortChoices.map((e): MenuEntry => {
        const disabledReason = e.reason || PI_EFFORT_UNSUPPORTED_REASON;
        const piHint = pi
          ? e.disabled
            ? [
                disabledReason,
                e.description && e.description !== e.label && e.description !== disabledReason ? e.description : undefined,
              ].filter((x): x is string => !!x).join('\n')
            : distinctHint(e.description, e.label)
          : undefined;
        const note = e.disabled
          ? pi ? '暂不可用' : e.reason
          : pi ? undefined : distinctHint(e.description, e.label);
        return {
          key: `e:${e.id}`,
          label: e.label,
          badge: pi && e.id === defaultEffort && !e.disabled ? '默认' : e.badge,
          info: e.info ? EFFORT_HINT : undefined,
          ...(note ? { note } : {}),
          ...(piHint ? { tooltip: piHint } : {}),
          disabled: e.disabled,
          checked: !e.disabled && normalizeEffortId(config.effort) === e.id,
          onSelect: e.disabled ? undefined : () => onChange({ ...config, effort: e.id as SessionConfig['effort'] }),
        };
      });
  const codexEffortItems: MenuEntry[] = codex
    ? [
        {
          key: 'e:default',
          label: '默认',
          note: codexDefaultEffortNote(currentModel?.defaultEffort),
          checked: codexCurrent === 'default',
          onSelect: () => onChange({ ...config, effort: 'default' }),
        } as MenuEntry,
        ...codexLevels.map((e): MenuEntry => ({
          key: `e:${e}`,
          label: effortLabel(e),
          note: e === 'persistent' ? PERSISTENT_EFFORT_NOTE : undefined,
          checked: codexCurrent === e,
          onSelect: () => onChange({ ...config, effort: e }),
        })),
      ]
    : [];
  const hasEfforts = codex ? codexLevels.length > 0 : effortChoices.length > 0;
  const rest: MenuEntry[] = [
    // 不支持强度的模型（如 Haiku 4.5）整项隐藏
    ...(hasEfforts
      ? ([{
          key: 'effort',
          label: '思考强度',
          submenu: [
            { kind: 'text', key: 'hint', text: EFFORT_HINT },
            ...(effortMissing
              ? [{ kind: 'text', key: 'effort-missing', text: `当前强度 ${currentEffort} 已不可用` } as MenuEntry]
              : []),
            ...codexEffortItems,
            ...effortItems,
            ...(showUltracode
              ? ([
                  { kind: 'sep', key: 'sep-ultra' },
                  {
                    key: 'ultracode',
                    label: 'Ultracode',
                    toggle: !!config.ultracode,
                    keepOpen: true,
                    onSelect: () => onChange({ ...config, ultracode: !config.ultracode }),
                  },
                ] as MenuEntry[])
              : []),
          ],
        }] as MenuEntry[])
      : []),
    // 配了映射时这是「自定义模型」（映射过的别名 + 自定义条目）；没有自定义条目就不显示
    ...(more.length
      ? ([{ key: 'more', label: moreLabel, submenu: moreItems }] as MenuEntry[])
      : []),
    ...(ctx.onRefresh
      ? ([
          ...(hasEfforts || more.length ? [{ kind: 'sep', key: 'sep-refresh' } as MenuEntry] : []),
          {
            key: 'refresh',
            label: ctx.refreshing ? '正在刷新模型列表…' : '刷新模型列表',
            disabled: ctx.refreshing,
            keepOpen: true,
            onSelect: ctx.onRefresh,
          },
        ] as MenuEntry[])
      : []),
  ];
  if (pi) {
    if (!Array.isArray(ctx.list)) return [{ kind: 'text', key: 'loading', text: '正在加载模型…' }, ...rest];
    if (!primary.length) return [{ kind: 'text', key: 'empty', text: '该账号暂无可用模型' }, ...rest];
  } else if (foreign && !primary.length) {
    if (codex && config.engine !== 'codex' && !Array.isArray(ctx.list)) return [{ kind: 'text', key: 'loading', text: '正在加载模型…' }, ...rest];
    return [{ kind: 'text', key: 'empty', text: '该账号暂无可用模型' }, ...rest];
  }
  const missing: MenuEntry[] = currentMissing
    ? [{ kind: 'text', key: 'current-missing', text: `当前模型 ${menuModelLabel(config.model, ctx.list, ctx.map) || config.model} 已不可用` }]
    : [];
  return [
    ...primary.map((m) => item(m, true)),
    ...missing,
    ...(rest.length ? [{ kind: 'sep', key: 'sep1' } as MenuEntry] : []),
    ...rest,
  ];
}
