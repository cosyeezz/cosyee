// 路线选择控件与纯函数（账号类型 / 模型 / 思考强度）：供 Subagents / TranslateSection / MailSettings 共用，
// 独立于 Subagents.tsx 避免把 Markdown / FilePreview 等重模块带入邮件等轻面板。
import { useRef, useState, type ReactNode } from 'react';
import {
  DELEGATE_EFFORTS, EFFORTS, backendForGroup, claudeModelDisplayName, clampEffort, effortsFor, menuModelLabel, menuModels,
  type ApiModelMap, type CliModel, type DelegateAccountGroup, type DelegateBackendId, type DelegateEffort, type DelegateModelList,
  type Effort, type SubagentAccountOption, type SubagentRoute, type SubagentRouteStep,
} from '@cosyee/shared';
import { BrandIcon, type BrandKind } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Menu, type MenuEntry } from '../menus/Menu';
import './routeControls.css';

export interface ClaudeAccountModels {
  list: readonly CliModel[] | null;
  map: ApiModelMap | null;
  loading?: boolean;
}

export interface DelegateModelsEntry {
  list: DelegateModelList | null;
  error: string | null;
  loading: boolean;
}

export const ACCOUNT_GROUPS: { group: DelegateAccountGroup; label: string; brand: BrandKind }[] = [
  { group: 'claude', label: 'Claude 订阅', brand: 'claude' },
  { group: 'api', label: 'API', brand: 'api' },
  { group: 'kiro', label: 'Kiro', brand: 'kiro' },
  { group: 'agy', label: 'Antigravity', brand: 'agy' },
  { group: 'codex', label: 'Codex', brand: 'codex' },
  { group: 'codebuddy', label: 'CodeBuddy', brand: 'codebuddy' },
  { group: 'dsh', label: 'DeepSeek', brand: 'dsh' },
  { group: 'pi', label: 'Pi', brand: 'pi' },
  { group: 'kirocli', label: 'Kiro CLI', brand: 'kiro' },
];

export const groupMeta = (group: DelegateAccountGroup) =>
  ACCOUNT_GROUPS.find((g) => g.group === group) ?? { group, label: group, brand: 'api' as BrandKind };

export const brandOf = (group: DelegateAccountGroup): BrandKind => groupMeta(group).brand;

export const delegateCacheKey = (backend: DelegateBackendId, accountId: string) => `${backend}:${accountId}`;

const EXTRA_EFFORT_LABELS: Record<string, string> = { none: '关闭', minimal: '极低', ultra: '极高' };
export const effortLabel = (e: Effort | DelegateEffort) =>
  EFFORTS.find((x) => x.id === e)?.label ?? EXTRA_EFFORT_LABELS[e] ?? e;

/** 换模型后强度落到支持的档位；模型不分强度就回到默认；不知道支持哪些时保留 */
export function fitEffort(effort: Effort | null, efforts: readonly Effort[] | null | undefined): Effort | null {
  if (!effort || efforts === undefined) return effort;
  if (!efforts || !efforts.length) return null;
  return clampEffort(effort, efforts);
}

/** 委派后端的思考强度适配（支持 DelegateEffort） */
export function fitDelegateEffort(
  effort: DelegateEffort | null,
  efforts: readonly DelegateEffort[] | null | undefined,
): DelegateEffort | null {
  if (!effort || efforts === undefined) return effort;
  if (!efforts || !efforts.length) return null;
  if (efforts.includes(effort)) return effort;
  const idx = DELEGATE_EFFORTS.indexOf(effort);
  if (idx < 0) return efforts[0] ?? null;
  for (let j = idx - 1; j >= 0; j--) if (efforts.includes(DELEGATE_EFFORTS[j]!)) return DELEGATE_EFFORTS[j]!;
  for (let j = idx + 1; j < DELEGATE_EFFORTS.length; j++) if (efforts.includes(DELEGATE_EFFORTS[j]!)) return DELEGATE_EFFORTS[j]!;
  return efforts[0] ?? null;
}

export const asClaudeEffort = (e: DelegateEffort | null): Effort | null =>
  e && EFFORTS.some((x) => x.id === e) ? (e as Effort) : null;

/** 解析某个账号类型当前生效的默认委派账号（defaultAccounts > delegateDefault 标记 > 该类型第一个可用账号） */
export function resolveGroupDefaultAccount(
  group: DelegateAccountGroup,
  accounts: readonly SubagentAccountOption[],
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>,
): SubagentAccountOption | undefined {
  const list = accounts.filter((a) => a.group === group);
  if (!list.length) return undefined;
  const explicitId = defaultAccounts?.[group];
  if (explicitId) {
    const hit = list.find((a) => a.id === explicitId);
    if (hit) return hit;
  }
  return list.find((a) => a.delegateDefault) ?? list[0];
}

export const resolveGroupDefaultAccountId = (
  group: DelegateAccountGroup,
  accounts: readonly SubagentAccountOption[],
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>,
): string | undefined =>
  defaultAccounts?.[group] ?? resolveGroupDefaultAccount(group, accounts, defaultAccounts)?.id;

/** 备选项展开成普通路线（backend 由 group 推出） */
export function expandStep(step: SubagentRouteStep): SubagentRoute {
  return { backend: backendForGroup(step.group), group: step.group, model: step.model, effort: step.effort };
}

/** 构建按账号类型（group）展示的下拉菜单项：每项显示品牌图标、类型名、账号数与当前默认账号；无账号的类型置灰 */
export function buildGroupMenuItems(o: {
  accounts: readonly SubagentAccountOption[];
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  currentRoute: SubagentRoute | null;
  allowFollowDefault?: boolean;
  followDefaultNote?: string;
  onFollowDefault?: () => void;
  onSelect: (group: DelegateAccountGroup) => void;
  /** 本路线里别处已经用了的账号类型（主类型与其它备选）：置灰不可选；当前项自己不算 */
  usedGroups?: readonly DelegateAccountGroup[];
  /** 可选过滤：只展示满足条件的账号类型组 */
  filterGroup?: (group: DelegateAccountGroup) => boolean;
}): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (o.allowFollowDefault) {
    items.push({
      key: 'follow',
      label: '跟随默认',
      note: o.followDefaultNote,
      checked: o.currentRoute === null,
      onSelect: o.onFollowDefault,
    });
    items.push({ kind: 'sep', key: 'sep-follow' });
  }
  for (const g of ACCOUNT_GROUPS) {
    if (o.filterGroup && !o.filterGroup(g.group)) continue;
    const list = o.accounts.filter((a) => a.group === g.group);
    const defAcc = resolveGroupDefaultAccount(g.group, o.accounts, o.defaultAccounts);
    const noAccount = list.length === 0;
    const usedElsewhere = !!o.usedGroups?.includes(g.group) && o.currentRoute?.group !== g.group;
    const disabled = noAccount || usedElsewhere;
    const note = noAccount
      ? '暂无可用账号，请先在账号管理中添加'
      : usedElsewhere
        ? '本路线里已经用了这个类型'
        : defAcc
        ? `${list.length} 个账号 · 默认 ${defAcc.label}`
        : `${list.length} 个账号`;
    items.push({
      key: `grp:${g.group}`,
      label: (
        <span className="cz-sub__menu-acct">
          <BrandIcon kind={g.brand} size={14} />
          <span>{g.label}</span>
        </span>
      ),
      note,
      checked: !!o.currentRoute && o.currentRoute.group === g.group,
      disabled,
      onSelect: disabled ? undefined : () => o.onSelect(g.group),
    });
  }
  return items;
}

export interface RouteControls {
  modelLabel: string;
  effortText: string;
  modelItems: MenuEntry[];
  effortItems: MenuEntry[];
  showEffort: boolean;
  onOpenModel?: () => void;
  onOpenEffort?: () => void;
}

/** 为某条委派路线（默认路线或某代理类型的独立路线）构造模型与思考强度下拉（按该类型默认账号取模型列表） */
export function buildRouteControls(o: {
  route: SubagentRoute;
  defaultAccountId?: string;
  onChangeRoute: (next: SubagentRoute) => void;
  claudeModels?: Record<string, ClaudeAccountModels>;
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  delegateModels?: Record<string, DelegateModelsEntry>;
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
}): RouteControls {
  const { route, defaultAccountId, onChangeRoute, claudeModels, onLoadClaudeModels, delegateModels, onLoadDelegateModels, fallbackModelList, fallbackModelMap } = o;
  const cleanRoute = (patch: Partial<Pick<SubagentRoute, 'model' | 'effort'>>): SubagentRoute => ({
    backend: route.backend,
    group: route.group,
    model: patch.model !== undefined ? patch.model : route.model,
    effort: patch.effort !== undefined ? patch.effort : route.effort,
    ...(route.fallbacks?.length ? { fallbacks: route.fallbacks } : {}),
  });

  if (route.backend === 'claude') {
    const accData = defaultAccountId ? claudeModels?.[defaultAccountId] : undefined;
    const accList = accData ? accData.list : fallbackModelList;
    const accMap = accData ? accData.map : fallbackModelMap;
    const accLoading = !!accData?.loading;
    const mm = menuModels(accList, accMap);
    const levels = route.model ? effortsFor(route.model, accList) : EFFORTS.map((e) => e.id);
    const showEffort = !!levels && levels.length > 0;
    // Kiro 等账号的模型 id 是 claude-sonnet-4.5 这种写法，显示成「Sonnet 4.5」；已有显示名 / 第三方模型名原样不变
    const modelLabel = route.model ? claudeModelDisplayName(menuModelLabel(route.model, accList, accMap)) : '跟随主会话';
    const curEffort = asClaudeEffort(route.effort);
    const effortText = curEffort ? effortLabel(curEffort) : '跟随主会话';

    const selectClaudeModel = (id: string) => {
      const nextLevels = effortsFor(id, accList);
      onChangeRoute(cleanRoute({ model: id, effort: fitEffort(curEffort, nextLevels) }));
    };

    const allKnown = new Set([...mm.primary.map((m) => m.id), ...mm.more.map((m) => m.id)]);
    const modelItems: MenuEntry[] = [
      {
        key: 'cm:follow',
        label: '跟随主会话',
        note: '使用主会话当前的模型',
        checked: route.model === null,
        onSelect: () => onChangeRoute(cleanRoute({ model: null, effort: curEffort })),
      },
      ...mm.primary.map((m): MenuEntry => ({
        key: `cm:${m.id}`,
        label: claudeModelDisplayName(m.label),
        note: m.note,
        checked: route.model === m.id,
        onSelect: () => selectClaudeModel(m.id),
      })),
    ];
    if (mm.more.length > 0) {
      modelItems.push({
        key: 'cm:more',
        label: mm.moreLabel,
        submenu: mm.more.map((m): MenuEntry => ({
          key: `cm:${m.id}`,
          label: claudeModelDisplayName(m.label),
          note: m.note,
          checked: route.model === m.id,
          onSelect: () => selectClaudeModel(m.id),
        })),
      });
    }
    if (route.model && !allKnown.has(route.model)) {
      modelItems.push({ key: 'cm:gone', label: claudeModelDisplayName(route.model), note: '不在当前模型列表里', checked: true, disabled: true });
    }
    if (onLoadClaudeModels && defaultAccountId) {
      modelItems.push(
        { kind: 'sep', key: 'cm:sep' },
        {
          key: 'cm:refresh',
          label: accLoading ? '正在刷新模型列表…' : '刷新模型列表',
          disabled: accLoading,
          keepOpen: true,
          onSelect: () => onLoadClaudeModels(defaultAccountId, true),
        },
      );
    }

    const effortItems: MenuEntry[] = [
      {
        key: 'ce:follow',
        label: '跟随主会话',
        note: '使用主会话当前的思考强度',
        checked: route.effort === null,
        onSelect: () => onChangeRoute(cleanRoute({ effort: null })),
      },
      ...EFFORTS.filter((e) => levels?.includes(e.id)).map((e): MenuEntry => ({
        key: `ce:${e.id}`,
        label: e.label,
        checked: curEffort === e.id,
        onSelect: () => onChangeRoute(cleanRoute({ effort: e.id })),
      })),
    ];

    const openClaude = onLoadClaudeModels && defaultAccountId
      ? () => {
          if (!accData?.list && !accLoading) onLoadClaudeModels(defaultAccountId, false);
        }
      : undefined;

    return { modelLabel, effortText, modelItems, effortItems, showEffort, onOpenModel: openClaude, onOpenEffort: openClaude };
  }

  // agy / codex / codebuddy / dsh / pi / kirocli 委派后端：按该类型默认账号按需拉取模型列表
  const entry = defaultAccountId ? delegateModels?.[delegateCacheKey(route.backend, defaultAccountId)] : undefined;
  const list = entry?.list ?? null;
  const error = entry?.error ?? null;
  const loading = !!entry?.loading;
  const models = list?.models ?? [];
  const cur = list?.current ?? null;
  const nameOf = (v: string) => models.find((m) => m.value === v)?.displayName ?? v;
  const effortsOf = (v: string | undefined) => models.find((m) => m.value === v)?.efforts;
  const effortsList = effortsOf(route.model ?? cur?.model);
  // 模型列表已加载且该模型没有 efforts 时隐藏强度菜单；Kiro CLI 没有思考强度参数，一律不显示
  const showEffort = route.backend !== 'kirocli' && !(effortsList && effortsList.length === 0);

  const statusEntries: MenuEntry[] = [];
  if (!defaultAccountId) statusEntries.push({ kind: 'text', key: 'noacct', text: '该类型暂无可用账号' });
  else if (error) statusEntries.push({ kind: 'text', key: 'err', text: `读取模型列表失败：${error}` });
  else if (!list) statusEntries.push({ kind: 'text', key: 'load', text: '正在读取模型列表…' });

  const modelItems: MenuEntry[] = [
    {
      key: 'default',
      label: '默认',
      note: cur ? `跟随后端默认：${nameOf(cur.model)}` : '跟随后端自己的设置',
      checked: route.model === null,
      onSelect: () => onChangeRoute(cleanRoute({ model: null, effort: fitDelegateEffort(route.effort, effortsOf(cur?.model)) })),
    },
    ...models.map((m): MenuEntry => ({
      key: `m:${m.value}`,
      label: m.displayName,
      checked: route.model === m.value,
      onSelect: () => onChangeRoute(cleanRoute({ model: m.value, effort: fitDelegateEffort(route.effort, m.efforts) })),
    })),
  ];
  if (route.model && list && !effortsOf(route.model)) {
    modelItems.push({ key: 'gone', label: route.model, note: '不在当前模型列表里', checked: true, disabled: true });
  }
  modelItems.push(...statusEntries);
  if (defaultAccountId) {
    modelItems.push(
      { kind: 'sep', key: 'sep' },
      {
        key: 'refresh',
        label: loading ? '正在刷新模型列表…' : '刷新模型列表',
        disabled: loading,
        keepOpen: true,
        onSelect: () => onLoadDelegateModels?.(route.backend, defaultAccountId, true),
      },
    );
  }

  const effortItems: MenuEntry[] = [
    {
      key: 'default',
      label: '默认',
      note: route.model === null && cur?.effort ? `跟随后端默认：${effortLabel(cur.effort)}` : undefined,
      checked: route.effort === null,
      onSelect: () => onChangeRoute(cleanRoute({ effort: null })),
    },
    ...(effortsList ?? []).map((e): MenuEntry => ({
      key: `e:${e}`,
      label: effortLabel(e),
      checked: route.effort === e,
      onSelect: () => onChangeRoute(cleanRoute({ effort: e })),
    })),
    ...statusEntries,
  ];

  const openDelegate = defaultAccountId
    ? () => {
        if (!list && !loading) onLoadDelegateModels?.(route.backend, defaultAccountId, false);
      }
    : undefined;

  return {
    modelLabel: route.model ? nameOf(route.model) : '默认',
    effortText: route.effort ? effortLabel(route.effort) : '默认',
    modelItems,
    effortItems,
    showEffort,
    onOpenModel: openDelegate,
    onOpenEffort: openDelegate,
  };
}

/** 把某条委派路线格式化成简短摘要（收起行或标题栏用） */
export function formatRouteSummary(
  route: SubagentRoute | null,
  accounts: readonly SubagentAccountOption[],
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>,
  claudeModels?: Record<string, ClaudeAccountModels>,
  delegateModels?: Record<string, DelegateModelsEntry>,
  fallbackModelList?: readonly CliModel[] | null,
  fallbackModelMap?: ApiModelMap | null,
): { group: DelegateAccountGroup | undefined; groupLabel: string; modelText: string | null; effortText: string | null; fallbackTexts: string[] } {
  if (!route) return { group: undefined, groupLabel: '未选择账号类型', modelText: null, effortText: null, fallbackTexts: [] };
  const groupLabel = groupMeta(route.group).label;
  const defaultAccountId = resolveGroupDefaultAccountId(route.group, accounts, defaultAccounts);
  let modelText: string | null = null;
  if (route.model) {
    if (route.backend === 'claude') {
      const accData = defaultAccountId ? claudeModels?.[defaultAccountId] : undefined;
      modelText = claudeModelDisplayName(menuModelLabel(route.model, accData ? accData.list : fallbackModelList, accData ? accData.map : fallbackModelMap));
    } else {
      const list = defaultAccountId ? delegateModels?.[delegateCacheKey(route.backend, defaultAccountId)]?.list : undefined;
      modelText = list?.models.find((m) => m.value === route.model)?.displayName ?? route.model;
    }
  }
  const effortStr = route.effort ? effortLabel(route.effort) : null;
  // 备选各项的摘要「类型 · 模型 · 强度」，调用方用「 → 」接在主类型后面
  const fallbackTexts = (route.fallbacks ?? []).map((step) => {
    const sub = formatRouteSummary(expandStep(step), accounts, defaultAccounts, claudeModels, delegateModels, fallbackModelList, fallbackModelMap);
    return [sub.groupLabel, sub.modelText, sub.effortText].filter(Boolean).join(' · ');
  });
  return { group: route.group, groupLabel, modelText, effortText: effortStr, fallbackTexts };
}

/** 路线摘要整句：「Kiro · Sonnet 5.5 → CodeBuddy · DeepSeek」 */
export function routeSummaryText(summary: ReturnType<typeof formatRouteSummary>): string {
  const main = [summary.groupLabel, summary.modelText, summary.effortText].filter(Boolean).join(' · ');
  return [main, ...summary.fallbackTexts].join(' → ');
}

export function Pick({
  name, label, icon, items, onOpen, effort, minWidth = 196, disabled = false,
}: {
  name: string;
  label: string;
  icon?: ReactNode;
  items: MenuEntry[];
  onOpen?: () => void;
  effort?: boolean;
  minWidth?: number;
  disabled?: boolean;
}) {
  const [at, setAt] = useState<HTMLElement | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const open = !disabled && !!at;
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`cz-ctx__mode cz-ctx__pick${effort ? ' is-effort' : ''}${open ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name}：${label}`}
        title={label}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          if (!at) onOpen?.();
          setAt(at ? null : ref.current);
        }}
      >
        <span className="cz-ctx__pick-label">
          {icon}
          <span className="cz-ctx__pick-text">{label}</span>
        </span>
        <Icon name="chevron-down" size={11} />
      </button>
      {open && at && <Menu anchor={at} items={items} onClose={() => setAt(null)} placement="top" align="end" minWidth={minWidth} />}
    </>
  );
}
