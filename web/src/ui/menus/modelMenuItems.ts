// 模型菜单：账号目录按映射和别名分组，其它目录按引擎返回顺序展示。
import {
  EFFORTS, EFFORT_HINT, effortsFor, findModel, menuModelLabel, menuModels,
  normalizeEffortId, validDefaultEffort,
  type ApiModelMap, type ModelListItem, type SessionConfig,
} from '@cosyee/shared';
import {
  codexDefaultEffortNote, effortLabel, fitMainEffort, followsModelEffort, mainEffortOptions,
  catalogLevels, PERSISTENT_EFFORT_NOTE, showsCatalogLoading, usesAccountCatalog, usesDynamicCatalog,
} from '../../core/effort';
import { modelLabels } from '../../core/accountModels';
import { effortSelectHint } from '../header/modelPick';
import type { MenuEntry } from './Menu';

export interface ModelMenuCtx {
  list?: readonly ModelListItem[] | null;
  map?: ApiModelMap | null;
  onRefresh?: () => void;
  refreshing?: boolean;
}

/** 触发按钮上的强度文字；当前模型不支持强度时为 null */
export function effortSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string | null {
  const { engine, model, effort } = config;
  if (!usesAccountCatalog(engine) && !ctx.list?.length) return null;
  if (engine && followsModelEffort(engine)) {
    const item = ctx.list?.find(m => m.value === model);
    const levels = item && catalogLevels(engine, item.efforts);
    if (!levels) return effortLabel(effort);
    if (!levels.length) return null;
    return levels.includes(effort) ? effortLabel(effort) : '默认';
  }
  if (usesDynamicCatalog(engine)) {
    const options = mainEffortOptions(engine, model, ctx.list, 'menu');
    if (!options.some(o => !o.disabled)) return null;
    const cur = normalizeEffortId(effort);
    const hit = options.find(o => o.id === cur);
    if (hit) return hit.disabled ? null : hit.label;
    return cur ? `${cur}（不可用）` : null;
  }
  if (!effortsFor(model, ctx.list)) return null;
  return findModel(model, ctx.list)?.effortDescriptions?.[effort]?.trim() || EFFORTS.find(e => e.id === effort)?.label || effort;
}

export function modelTitle(config: SessionConfig, ctx: ModelMenuCtx): string {
  const matched = modelLabels(ctx.list).get(config.model);
  if (matched) return matched;
  if (!usesAccountCatalog(config.engine)) return Array.isArray(ctx.list) && config.model ? `${config.model}（不可用）` : config.model;
  return menuModelLabel(config.model, ctx.list, ctx.map) || config.model;
}

export function modelSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string {
  const parts = [modelTitle(config, ctx)];
  const effort = effortSummary(config, ctx);
  if (effort) parts.push(effort);
  if (config.ultracode) parts.push('Ultracode');
  return parts.join(' · ');
}

function withModel(config: SessionConfig, id: string, ctx: ModelMenuCtx): SessionConfig {
  return { ...config, model: id, effort: fitMainEffort(config.engine, config.effort, id, ctx.list) };
}

function choices(config: SessionConfig, ctx: ModelMenuCtx): ReturnType<typeof menuModels> {
  if (usesAccountCatalog(config.engine)) return menuModels(ctx.list, ctx.map);
  const dynamic = usesDynamicCatalog(config.engine);
  return {
    primary: (ctx.list ?? []).map(m => ({
      id: m.value, label: dynamic ? m.displayName || m.value : m.displayName,
      ...(dynamic && m.description ? { note: m.description } : {}),
      ...(dynamic && m.isDefault ? { isDefault: true } : {}),
    })),
    more: [], moreLabel: '更多模型',
  };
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
  const { engine, model, effort } = config;
  const account = usesAccountCatalog(engine);
  const dynamic = usesDynamicCatalog(engine);
  const follows = followsModelEffort(engine);
  const current = dynamic ? model : findModel(model, ctx.list)?.value ?? model;
  const selected = ctx.list?.find(m => m.value === model);
  const options = mainEffortOptions(engine, model, ctx.list, 'menu');
  const defaultEffort = dynamic ? validDefaultEffort(selected) : undefined;
  const currentEffort = follows ? (options.some(o => o.id === effort) ? effort : 'default') : normalizeEffortId(effort);
  const effortMissing = dynamic && selected && currentEffort && !options.some(o => o.id === currentEffort);
  const labels = modelLabels(ctx.list);
  const item = (m: (typeof primary)[number], withKey: boolean): MenuEntry => ({
    key: `m:${m.id}`,
    label: labels.get(m.id) ?? m.label,
    shortcut: withKey ? m.key : undefined,
    badge: withKey && m.isDefault ? '默认' : undefined,
    ...(!dynamic && m.note ? { note: m.note } : {}),
    tooltip: dynamic && m.note && m.note !== m.label ? `${m.id}\n${m.note}` : m.id,
    checked: current === m.id,
    copy: withKey ? undefined : m.target ?? m.id,
    onSelect: () => onChange(withModel(config, m.id, ctx)),
  });
  // 映射别名和自定义条目之间加一条分隔线。
  const moreItems = more.flatMap((m, i): MenuEntry[] =>
    i > 0 && more[i - 1]!.target && !m.target ? [{ kind: 'sep', key: 'sep-more' }, item(m, false)] : [item(m, false)]);
  const effortItems = options.map((e): MenuEntry => {
    const tooltip = dynamic ? effortSelectHint(e) : undefined;
    const note = follows
      ? e.id === 'default' ? codexDefaultEffortNote(selected?.defaultEffort) : e.id === 'persistent' ? PERSISTENT_EFFORT_NOTE : undefined
      : e.disabled ? dynamic ? '暂不可用' : e.reason : undefined;
    return {
      key: `e:${e.id}`, label: e.label,
      badge: dynamic && e.id === defaultEffort && !e.disabled ? '默认' : e.badge,
      info: e.info ? EFFORT_HINT : undefined,
      ...(note ? { note } : {}),
      ...(tooltip ? { tooltip } : {}),
      disabled: e.disabled,
      checked: !e.disabled && currentEffort === e.id,
      onSelect: e.disabled ? undefined : () => onChange({ ...config, effort: e.id }),
    };
  });
  const rest: MenuEntry[] = [];
  if (effortItems.length) {
    const submenu: MenuEntry[] = [{ kind: 'text', key: 'hint', text: EFFORT_HINT }];
    if (effortMissing) submenu.push({ kind: 'text', key: 'effort-missing', text: `当前强度 ${currentEffort} 已不可用` });
    submenu.push(...effortItems);
    if (account && showUltracode) submenu.push({ kind: 'sep', key: 'sep-ultra' }, {
      key: 'ultracode', label: 'Ultracode', toggle: !!config.ultracode, keepOpen: true,
      onSelect: () => onChange({ ...config, ultracode: !config.ultracode }),
    });
    rest.push({ key: 'effort', label: '思考强度', submenu });
  }
  if (more.length) rest.push({ key: 'more', label: moreLabel, submenu: moreItems });
  if (ctx.onRefresh) {
    if (rest.length) rest.push({ kind: 'sep', key: 'sep-refresh' });
    rest.push({ key: 'refresh', label: ctx.refreshing ? '正在刷新模型列表…' : '刷新模型列表',
      disabled: ctx.refreshing, keepOpen: true, onSelect: ctx.onRefresh });
  }
  if (!account && !primary.length) {
    if (!ctx.list && showsCatalogLoading(engine)) return [{ kind: 'text', key: 'loading', text: '正在加载模型…' }, ...rest];
    return [{ kind: 'text', key: 'empty', text: '该账号暂无可用模型' }, ...rest];
  }
  const entries = primary.map(m => item(m, true));
  if (!account && model && !selected) entries.push({ kind: 'text', key: 'current-missing', text: `当前模型 ${model} 已不可用` });
  if (rest.length) entries.push({ kind: 'sep', key: 'sep1' }, ...rest);
  return entries;
}
