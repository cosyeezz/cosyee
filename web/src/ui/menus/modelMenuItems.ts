// 模型菜单的数据构造（纯函数，便于单测）。条目来自 shared/models.ts 的 menuModels：
// - list：CLI 报告的该账号实际可用模型（GET /api/models）；没拉到时退回内置表，行为与原来一致；
// - map：配了模型映射的 API 账号，常用项换成映射过的别名，「更多模型」换成「自定义模型」（映射里的全部模型）。
// 子菜单每行带复制按钮，复制实际模型名（别名复制它映射到的模型）。
// 思考强度子菜单只列当前模型支持的档位，不支持强度的模型整项隐藏。
import type { ApiModelMap, CliModel, Effort, SessionConfig } from '@cosyee/shared';
import { EFFORTS, EFFORT_HINT, clampEffort, effortsFor, findModel, menuModelLabel, menuModels } from '@cosyee/shared';
import {
  codexDefaultEffortNote, codexEfforts, effortLabel, fitCodexEffort, PERSISTENT_EFFORT_NOTE,
} from '../../core/effort';
import type { MenuEntry } from './Menu';

export interface ModelMenuCtx {
  /** CLI 报告的模型列表；null / 不传 = 用内置表 */
  list?: readonly CliModel[] | null;
  /** 配了模型映射的 API 账号的映射表 */
  map?: ApiModelMap | null;
  /** 传了就在菜单末尾显示「刷新模型列表」 */
  onRefresh?: () => void;
  refreshing?: boolean;
}

/** 触发按钮上的强度文字；当前模型不支持强度时为 null */
export function effortSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string | null {
  if (config.engine && config.engine !== 'claude' && !ctx.list?.length) return null;
  if (config.engine === 'codex') {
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
  if (!effortsFor(config.model, ctx.list)) return null;
  return EFFORTS.find((e) => e.id === config.effort)?.label ?? config.effort;
}

/** 触发按钮上的文字：「Sonnet 5.5 · 中等」，Ultracode 开启时再加「· Ultracode」；不支持强度的模型不显示强度 */
export function modelSummary(config: SessionConfig, ctx: ModelMenuCtx = {}): string {
  const effort = effortSummary(config, ctx);
  const parts = [menuModelLabel(config.model, ctx.list, ctx.map) || config.model];
  if (effort) parts.push(effort);
  if (config.ultracode) parts.push('Ultracode');
  return parts.join(' · ');
}

/** 换模型：强度不在新模型支持范围内时落到最接近的档位 */
function withModel(config: SessionConfig, id: string, ctx: ModelMenuCtx): SessionConfig {
  if (config.engine === 'codex') {
    const raw = ctx.list?.find((m) => m.value === id)?.efforts;
    return { ...config, model: id, effort: fitCodexEffort(config.effort, raw) };
  }
  return { ...config, model: id, effort: clampEffort(config.effort, effortsFor(id, ctx.list)) };
}

function choices(config: SessionConfig, ctx: ModelMenuCtx): ReturnType<typeof menuModels> {
  if (!config.engine || config.engine === 'claude') return menuModels(ctx.list, ctx.map);
  return {
    primary: (ctx.list ?? []).map((m) => ({ id: m.value, label: m.displayName })),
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
  const foreign = config.engine && config.engine !== 'claude';
  if (foreign) showUltracode = false;
  const pick = (id: string) => () => onChange(withModel(config, id, ctx));
  // 会话里的 id 可能是全名 / 带日期后缀，归一到列表里的那一项再勾选
  const current = findModel(config.model, ctx.list)?.value ?? config.model;
  const codex = config.engine === 'codex';
  const currentModel = ctx.list?.find((m) => m.value === config.model);
  const levels = foreign ? currentModel?.efforts : effortsFor(config.model, ctx.list);
  const item = (m: (typeof primary)[number], withKey: boolean): MenuEntry => ({
    key: `m:${m.id}`,
    label: m.label,
    shortcut: withKey ? m.key : undefined,
    badge: withKey && m.isDefault ? '默认' : undefined,
    note: m.note,
    checked: current === m.id,
    copy: withKey ? undefined : m.target ?? m.id,
    onSelect: pick(m.id),
  });
  // 映射过的别名（有 target）排在前面，和后面的自定义条目之间加一条分隔线
  const moreItems = more.flatMap((m, i): MenuEntry[] =>
    i > 0 && more[i - 1]!.target && !m.target ? [{ kind: 'sep', key: 'sep-more' }, item(m, false)] : [item(m, false)]);
  // Codex：只有模型真实返回的档位（按固定顺序），不显示 Claude 的「中等（推荐）」，另加「默认」项
  const codexLevels = codex ? codexEfforts(currentModel?.efforts) : [];
  const efforts = codex
    ? codexLevels.map((e) => ({ id: e, label: effortLabel(e), badge: undefined as string | undefined, info: false, note: e === 'persistent' ? PERSISTENT_EFFORT_NOTE : undefined }))
    : levels?.length ? EFFORTS.filter((e) => levels.includes(e.id)).map((e) => ({ ...e, note: undefined as string | undefined })) : [];
  const hasEfforts = codex ? codexLevels.length > 0 : efforts.length > 0;
  const currentEffort = codex && (config.effort === 'default' || !codexLevels.includes(config.effort as Effort))
    ? 'default'
    : config.effort;
  const rest: MenuEntry[] = [
    // 不支持强度的模型（如 Haiku 4.5）整项隐藏
    ...(hasEfforts
      ? ([{
          key: 'effort',
          label: '思考强度',
          submenu: [
            { kind: 'text', key: 'hint', text: EFFORT_HINT },
            ...(codex
              ? ([{
                  key: 'e:default',
                  label: '默认',
                  note: codexDefaultEffortNote(currentModel?.defaultEffort),
                  checked: currentEffort === 'default',
                  onSelect: () => onChange({ ...config, effort: 'default' }),
                }] as MenuEntry[])
              : []),
            ...efforts.map((e): MenuEntry => ({
              key: `e:${e.id}`,
              label: e.label,
              note: e.note,
              badge: e.badge,
              info: e.info ? EFFORT_HINT : undefined,
              checked: currentEffort === e.id,
              onSelect: () => onChange({ ...config, effort: e.id as Effort }),
            })),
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
          ...(levels || more.length ? [{ kind: 'sep', key: 'sep-refresh' } as MenuEntry] : []),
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
  if (foreign && !primary.length) return [{ kind: 'text', key: 'empty', text: '该账号暂无可用模型' }, ...rest];
  return [...primary.map((m) => item(m, true)), ...(rest.length ? [{ kind: 'sep', key: 'sep1' } as MenuEntry] : []), ...rest];
}
