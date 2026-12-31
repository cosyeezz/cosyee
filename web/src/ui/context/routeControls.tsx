// 路线选择控件与纯函数（账号类型 / 模型 / 思考强度）：供 Subagents / TranslateSection / MailSettings 共用，
// 独立于 Subagents.tsx 避免把 Markdown / FilePreview 等重模块带入邮件等轻面板。
import { modelLabels } from '../../core/accountModels';
import { useRef, useState, type ReactNode } from 'react';
import {
  DELEGATE_ACCOUNT_GROUPS, DELEGATE_LABELS, DELEGATE_EFFORTS, EFFORTS, backendForGroup, delegatePolicy, mainModelPolicy, claudeModelDisplayName, clampEffort, effortsFor, menuModelLabel, menuModels,
  type ApiModelMap, type CliModel, type DelegateAccountGroup, type DelegateBackendId, type DelegateEffort, type DelegateModelList,
  type Effort, type SubagentAccountOption, type SubagentRoute, type SubagentRouteStep,
} from '@cosyee/shared';
import {
  codexDefaultEffortNote, codexEfforts, effortLabel, fitCodexDelegateEffort, PERSISTENT_EFFORT_NOTE,
} from '../../core/effort';
import { BrandIcon, type BrandKind } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { SortableList, type SortableListItem } from '../kit';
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

const GROUP_BRANDS: Record<DelegateAccountGroup, BrandKind> = {
  claude: 'claude', api: 'api', kiro: 'kiro', agy: 'agy', codex: 'codex',
  codebuddy: 'codebuddy', dsh: 'dsh', pi: 'pi', kirocli: 'kiro',
};
const GROUP_LABELS = { ...DELEGATE_LABELS, claude: 'Claude 订阅', api: 'API', kiro: 'Kiro' };
export const ACCOUNT_GROUPS = DELEGATE_ACCOUNT_GROUPS.map(group => ({
  group, label: GROUP_LABELS[group], brand: GROUP_BRANDS[group],
}));

export const groupMeta = (group: DelegateAccountGroup) =>
  ACCOUNT_GROUPS.find((g) => g.group === group) ?? { group, label: group, brand: 'api' as BrandKind };

export const brandOf = (group: DelegateAccountGroup): BrandKind => groupMeta(group).brand;

export const delegateCacheKey = (backend: DelegateBackendId, accountId: string) => `${backend}:${accountId}`;

export { effortLabel };

/** 换模型后强度落到支持的档位；模型不分强度就回到默认；不知道支持哪些时保留 */
export function fitEffort(effort: Effort | null, efforts: readonly Effort[] | null | undefined): DelegateEffort | null {
  if (!effort || efforts === undefined) return effort as DelegateEffort | null;
  if (!efforts || !efforts.length) return null;
  return clampEffort(effort, efforts) as DelegateEffort;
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

/** Codex 委派路线的模型能力变化（刷新 / 换默认账号）后，不再支持的强度回默认 null；能力未知时保持原值 */
export function normalizeRouteStepEffort(
  step: { backend: DelegateBackendId; group: DelegateAccountGroup; model: string | null; effort: DelegateEffort | null },
  accounts: readonly SubagentAccountOption[],
  defaultAccounts: Partial<Record<DelegateAccountGroup, string>> | undefined,
  delegateModels: Record<string, DelegateModelsEntry> | undefined,
): DelegateEffort | null {
  if (delegatePolicy(step.backend).effort !== 'extended' || step.effort === null) return step.effort;
  const accId = resolveGroupDefaultAccountId(step.group, accounts, defaultAccounts);
  const list = accId ? delegateModels?.[delegateCacheKey(step.backend, accId)]?.list : undefined;
  if (!list) return step.effort;
  const modelId = step.model ?? list.current?.model;
  const entry = modelId ? list.models.find((m) => m.value === modelId) : undefined;
  if (!entry?.efforts) return step.effort;
  return fitCodexDelegateEffort(step.effort, entry.efforts);
}

export const asClaudeEffort = (e: DelegateEffort | null): DelegateEffort | null =>
  e && EFFORTS.some((x) => x.id === e) ? e : null;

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

/** DeepSeek Harness 版本不足提示的前缀（server/src/delegate/dsh.ts 的 dshNodeError） */
const DSH_NODE_REASON_PREFIX = 'DeepSeek Harness 需要 Node.js ';

/**
 * 把服务端 routeStatus.reason 里的 DeepSeek Node 版本提示转成路线下拉的简短说明。
 * 只接受以「DeepSeek Harness 需要 Node.js 版本范围...」开头的受控提示；任意错误、超长文本和含本地路径的内容返回 undefined。
 */
export function formatDshUnavailableReason(reason: string | undefined): string | undefined {
  const text = reason?.trim();
  if (!text || text.length > 160) return undefined;
  if (!text.startsWith(DSH_NODE_REASON_PREFIX)) return undefined;
  if (!/^[>=<^~\d]/.test(text.slice(DSH_NODE_REASON_PREFIX.length))) return undefined;
  if (/[\/\\:\u0000-\u001f\u007f]/.test(text)) return undefined;
  return `运行环境不可用：${text}`;
}

/** 构建按账号类型（group）展示的下拉菜单项：每项显示品牌图标、类型名、账号数与当前默认账号；无账号的类型置灰 */
export function buildGroupMenuItems(o: {
  accounts: readonly SubagentAccountOption[];
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  currentRoute: SubagentRoute | null;
  allowFollowDefault?: boolean;
  followDefaultLabel?: string;
  followDefaultNote?: string;
  onFollowDefault?: () => void;
  onSelect: (group: DelegateAccountGroup) => void;
  /** 本路线里别处已经用了的账号类型（主类型与其它备选）：置灰不可选；当前项自己不算 */
  usedGroups?: readonly DelegateAccountGroup[];
  /** 可选过滤：只展示满足条件的账号类型组 */
  filterGroup?: (group: DelegateAccountGroup) => boolean;
  /** 组内没有可用账号时的替代说明（如 DeepSeek 的 Node 版本原因）；只替换无账号提示，不影响置灰条件 */
  unavailableGroupReasons?: Partial<Record<DelegateAccountGroup, string>>;
}): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (o.allowFollowDefault) {
    items.push({
      key: 'follow',
      label: o.followDefaultLabel ?? '跟随默认',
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
    const unavailableReason = o.unavailableGroupReasons?.[g.group];
    const note = noAccount && unavailableReason
      ? unavailableReason
      : noAccount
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
  /** 独立辅助能力（不跟随主会话）：默认模型与默认思考强度显示为「默认」「不思考 / 最低」 */
  standalone?: boolean;
  claudeModels?: Record<string, ClaudeAccountModels>;
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  delegateModels?: Record<string, DelegateModelsEntry>;
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
}): RouteControls {
  const {
    route, defaultAccountId, onChangeRoute, standalone = false,
    claudeModels, onLoadClaudeModels, delegateModels, onLoadDelegateModels, fallbackModelList, fallbackModelMap,
  } = o;
  const cleanRoute = (patch: Partial<Pick<SubagentRoute, 'model' | 'effort'>>): SubagentRoute => ({
    backend: route.backend,
    group: route.group,
    model: patch.model !== undefined ? patch.model : route.model,
    effort: patch.effort !== undefined ? patch.effort : route.effort,
    ...(route.fallbacks?.length ? { fallbacks: route.fallbacks } : {}),
  });

  if (mainModelPolicy(route.backend).mode === 'account') {
    const accData = defaultAccountId ? claudeModels?.[defaultAccountId] : undefined;
    // 已指定目标时不要用主会话另一账号的列表或映射冒充它的目录。
    const scoped = defaultAccountId && claudeModels;
    const accList = scoped ? accData?.list : fallbackModelList;
    const accMap = scoped ? accData?.map : fallbackModelMap;
    const accLoading = !!accData?.loading;
    const mm = menuModels(accList, accMap);
    const labels = modelLabels(accList);
    const levels = route.model ? effortsFor(route.model, accList) : EFFORTS.map((e) => e.id);
    const showEffort = !!levels && levels.length > 0;
    // Kiro 等账号的模型 id 是 claude-sonnet-4.5 这种写法，显示成「Sonnet 4.5」；已有显示名 / 第三方模型名原样不变
    const modelLabel = route.model
      ? labels.get(route.model) ?? claudeModelDisplayName(menuModelLabel(route.model, accList, accMap))
      : standalone ? '默认' : '跟随主会话';
    const curEffort = asClaudeEffort(route.effort);
    const effortText = curEffort ? effortLabel(curEffort) : standalone ? '不思考' : '跟随主会话';

    const selectClaudeModel = (id: string) => {
      const nextLevels = effortsFor(id, accList);
      onChangeRoute(cleanRoute({ model: id, effort: fitEffort(curEffort, nextLevels) }));
    };

    const allKnown = new Set([...mm.primary.map((m) => m.id), ...mm.more.map((m) => m.id)]);
    const modelItems: MenuEntry[] = [
      {
        key: 'cm:follow',
        label: standalone ? '默认' : '跟随主会话',
        note: standalone ? '使用该账号的默认模型' : '使用主会话当前的模型',
        checked: route.model === null,
        onSelect: () => onChangeRoute(cleanRoute({ model: null, effort: curEffort })),
      },
      ...mm.primary.map((m): MenuEntry => ({
        key: `cm:${m.id}`,
        label: labels.get(m.id) ?? claudeModelDisplayName(m.label),
        tooltip: m.id, note: m.note,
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
          label: labels.get(m.id) ?? claudeModelDisplayName(m.label),
          tooltip: m.id, note: m.note,
          checked: route.model === m.id,
          onSelect: () => selectClaudeModel(m.id),
        })),
      });
    }
    if (route.model && !allKnown.has(route.model)) {
      modelItems.push({ key: 'cm:gone', label: claudeModelDisplayName(route.model), note: accList ? '不在当前模型列表里' : undefined, checked: true, disabled: true });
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
        label: standalone ? '不思考' : '跟随主会话',
        note: standalone ? '关闭思考，最快、省额度（默认）' : '使用主会话当前的思考强度',
        checked: route.effort === null,
        onSelect: () => onChangeRoute(cleanRoute({ effort: null })),
      },
      ...EFFORTS.filter((e) => levels?.includes(e.id)).map((e): MenuEntry => ({
        key: `ce:${e.id}`,
        label: e.label,
        checked: curEffort === e.id,
        onSelect: () => onChangeRoute(cleanRoute({ effort: e.id as DelegateEffort })),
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
  const labels = modelLabels(models);
  const nameOf = (v: string) => labels.get(v) ?? v;
  const effortsOf = (v: string | undefined) => models.find((m) => m.value === v)?.efforts;
  const effortMode = delegatePolicy(route.backend).effort;
  const isCodex = effortMode === 'extended';
  const routeModelId = route.model ?? cur?.model;
  const currentModel = routeModelId ? models.find((m) => m.value === routeModelId) : undefined;
  const effortsList = effortsOf(routeModelId);
  const codexLevels = isCodex ? codexEfforts(effortsList) : [];
  // 模型列表已加载且该模型没有 efforts 时隐藏强度菜单；Kiro CLI 没有思考强度参数，一律不显示
  const showEffort = effortMode !== 'absent' && (
    isCodex ? !(effortsList !== undefined && codexLevels.length === 0) : !(effortsList && effortsList.length === 0)
  );
  // Codex 默认项提示模型实际默认档位；无明确默认值时保留原有 cur.effort 提示
  const modelDefaultNote = isCodex ? codexDefaultEffortNote(currentModel?.defaultEffort) : undefined;
  const fitEffortFor = (effort: DelegateEffort | null, levels: readonly DelegateEffort[] | undefined) =>
    isCodex ? fitCodexDelegateEffort(effort, levels) : fitDelegateEffort(effort, levels);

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
      onSelect: () => onChangeRoute(cleanRoute({ model: null, effort: fitEffortFor(route.effort, effortsOf(cur?.model)) })),
    },
    ...models.map((m): MenuEntry => ({
      key: `m:${m.value}`,
      label: nameOf(m.value), tooltip: m.value,
      checked: route.model === m.value,
      onSelect: () => onChangeRoute(cleanRoute({ model: m.value, effort: fitEffortFor(route.effort, m.efforts) })),
    })),
  ];
  if (route.model && !models.some((m) => m.value === route.model)) {
    modelItems.push({ key: 'gone', label: route.model, note: list ? '不在当前模型列表里' : undefined, checked: true, disabled: true });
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

  const defaultEffortNote = standalone
    ? (isCodex
        ? modelDefaultNote ?? '使用该模型的默认思考强度'
        : '用该类型最低的思考强度，最快、省额度（默认）')
    : modelDefaultNote ?? (route.model === null && cur?.effort ? `跟随后端默认：${effortLabel(cur.effort)}` : undefined);
  const concreteEfforts: readonly DelegateEffort[] = isCodex
    ? (codexLevels as readonly DelegateEffort[])
    : (effortsList ?? []);
  const effortItems: MenuEntry[] = [
    {
      key: 'default',
      label: standalone && !isCodex ? '最低' : '默认',
      note: defaultEffortNote,
      checked: route.effort === null,
      onSelect: () => onChangeRoute(cleanRoute({ effort: null })),
    },
    ...concreteEfforts.map((e): MenuEntry => ({
      key: `e:${e}`,
      label: effortLabel(e),
      note: isCodex && e === 'persistent' ? PERSISTENT_EFFORT_NOTE : undefined,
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
    modelLabel: route.model ? nameOf(route.model) + (list && !currentModel ? '（不可用）' : '') : '默认',
    effortText: route.effort ? effortLabel(route.effort) + (currentModel && !concreteEfforts.includes(route.effort) ? '（不可用）' : '') : standalone && !isCodex ? '最低' : '默认',
    modelItems,
    effortItems,
    showEffort: showEffort || !!route.effort && !!currentModel && effortMode !== 'absent',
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
    if (mainModelPolicy(route.backend).mode === 'account') {
      const accData = defaultAccountId ? claudeModels?.[defaultAccountId] : undefined;
      const scoped = defaultAccountId && claudeModels;
      const list = scoped ? accData?.list : fallbackModelList;
      modelText = modelLabels(list).get(route.model) ?? claudeModelDisplayName(menuModelLabel(route.model, list, scoped ? accData?.map : fallbackModelMap));
    } else {
      const list = defaultAccountId ? delegateModels?.[delegateCacheKey(route.backend, defaultAccountId)]?.list : undefined;
      modelText = modelLabels(list?.models).get(route.model) ?? route.model;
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
  const selected = items.find(item => (!item.kind || item.kind === 'item') && item.checked && item.tooltip);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`cz-ctx__mode cz-ctx__pick${effort ? ' is-effort' : ''}${open ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${name}：${label}`}
        title={selected && 'tooltip' in selected ? selected.tooltip : label}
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

/** 给路线换上备选链；空链时不带 fallbacks 字段 */
export function withFallbacks(route: SubagentRoute, steps: readonly SubagentRouteStep[]): SubagentRoute {
  const { fallbacks: _drop, ...rest } = route;
  return steps.length ? { ...rest, fallbacks: [...steps] } : rest;
}

export function switchRouteGroupMain(
  prev: SubagentRoute | null,
  nextGroup: DelegateAccountGroup,
  defaultAccountId: string | undefined,
  claudeModels?: Record<string, ClaudeAccountModels>,
  delegateModels?: Record<string, DelegateModelsEntry>,
): SubagentRoute {
  if (prev && prev.group === nextGroup) return prev;
  const nextBackend = backendForGroup(nextGroup);
  if (!prev || prev.backend !== nextBackend || !prev.model) {
    return { backend: nextBackend, group: nextGroup, model: null, effort: null };
  }
  if (mainModelPolicy(nextBackend).mode === 'account') {
    const accData = defaultAccountId ? claudeModels?.[defaultAccountId] : undefined;
    if (!accData) return { backend: nextBackend, group: nextGroup, model: null, effort: null };
    const mm = menuModels(accData.list, accData.map);
    const exists = mm.primary.some((m) => m.id === prev.model) || mm.more.some((m) => m.id === prev.model);
    if (!exists) return { backend: nextBackend, group: nextGroup, model: null, effort: null };
    const levels = effortsFor(prev.model, accData.list);
    return {
      backend: nextBackend,
      group: nextGroup,
      model: prev.model,
      effort: fitEffort(asClaudeEffort(prev.effort), levels),
    };
  }
  const entry = defaultAccountId ? delegateModels?.[delegateCacheKey(nextBackend, defaultAccountId)] : undefined;
  const found = entry?.list?.models.find((m) => m.value === prev.model);
  if (!found) return { backend: nextBackend, group: nextGroup, model: null, effort: null };
  return {
    backend: nextBackend,
    group: nextGroup,
    model: prev.model,
    effort: delegatePolicy(nextBackend).effort === 'extended' ? fitCodexDelegateEffort(prev.effort, found.efforts) : fitDelegateEffort(prev.effort, found.efforts),
  };
}

/** 换账号类型时生成新路线：换了后端或原模型不在新类型默认账号的模型列表里时，model / effort 置为 null */
export function switchRouteGroup(
  prev: SubagentRoute | null,
  nextGroup: DelegateAccountGroup,
  defaultAccountId: string | undefined,
  claudeModels?: Record<string, ClaudeAccountModels>,
  delegateModels?: Record<string, DelegateModelsEntry>,
): SubagentRoute {
  const next = switchRouteGroupMain(prev, nextGroup, defaultAccountId, claudeModels, delegateModels);
  if (next === prev) return next;
  // 换主类型时备选保留（备选里已有同一类型的项去掉，类型在一条路线里只能出现一次）
  return withFallbacks(next, (prev?.fallbacks ?? []).filter((f) => f.group !== nextGroup));
}

export interface RouteCardsProps {
  /** 控件可访问名称前缀（默认路线 / 代理类型名 / 辅助能力名） */
  label: string;
  /** 主类型下拉的可访问名称前缀（如「默认路线」「Plan 」「翻译」），接「账号类型 / 模型 / 思考强度」 */
  mainPrefix: string;
  route: SubagentRoute;
  accounts: readonly SubagentAccountOption[];
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  onChange: (next: SubagentRoute) => void;
  /** 第 1 张卡片的账号类型菜单顶部附加项（子代理「跟随默认」或辅助能力「未开启」） */
  followDefault?: { label?: string; note?: string; onSelect: () => void };
  filterBackend?: (b: DelegateBackendId) => boolean;
  standalone?: boolean;
  disabled?: boolean;
  initialOpenMain?: boolean;
  effortFieldLabel?: string;
  claudeModels?: Record<string, ClaudeAccountModels>;
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  delegateModels?: Record<string, DelegateModelsEntry>;
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
  /** 组内没有可用账号时的替代说明（如 DeepSeek 的 Node 版本原因） */
  unavailableGroupReasons?: Partial<Record<DelegateAccountGroup, string>>;
}

/**
 * 路线的账号类型卡片：主类型 + 备选按优先级排成可拖动的折叠卡片（第 1 张 = 主类型）。
 * 折叠时一条「把手 · 品牌图标 · 类型 · 模型 · 强度 · 删除」，展开后编辑账号类型 / 模型 / 思考强度。
 */
export function RouteCards({
  label, mainPrefix, route, accounts, defaultAccounts, onChange, followDefault,
  filterBackend, standalone = false, disabled = false, initialOpenMain = false, effortFieldLabel = '思考强度',
  claudeModels, onLoadClaudeModels, delegateModels, onLoadDelegateModels, fallbackModelList, fallbackModelMap,
  unavailableGroupReasons,
}: RouteCardsProps) {
  // 换了类型或刚添加的卡片保持展开（卡片按账号类型记 id，换类型等于换了一张）
  const [openHint, setOpenHint] = useState<string[]>(() => (initialOpenMain ? [route.group] : []));
  const steps: SubagentRouteStep[] = [
    { group: route.group, model: route.model, effort: route.effort },
    ...(route.fallbacks ?? []),
  ];
  const commit = (next: readonly SubagentRouteStep[]) => {
    const [head, ...rest] = next;
    if (!head) return;
    const { fallbacks: _f, ...base } = route;
    const main: SubagentRoute = head.group === route.group
      ? { ...base, model: head.model, effort: head.effort }
      : { backend: backendForGroup(head.group), group: head.group, model: head.model, effort: head.effort };
    onChange(withFallbacks(main, rest));
  };
  const patch = (i: number, step: SubagentRouteStep) => {
    if (step.group !== steps[i]!.group) setOpenHint((h) => [...h, step.group]);
    commit(steps.map((x, j) => (j === i ? step : x)));
  };
  // 刷新或切换默认账号只更新可用性，不主动改写已保存的路线。
  const allowGroup = (g: DelegateAccountGroup) => (filterBackend ? filterBackend(backendForGroup(g)) : true);
  const addable = ACCOUNT_GROUPS.find(
    (g) => allowGroup(g.group) && !steps.some((st) => st.group === g.group) && accounts.some((a) => a.group === g.group),
  );

  const items: SortableListItem[] = steps.map((step, i) => {
    const asRoute = expandStep(step);
    const name = i === 0 ? mainPrefix : `${label} 备选 ${i} `;
    const rank = i === 0 ? '主类型' : `备选 ${i}`;
    const defAcc = resolveGroupDefaultAccountId(step.group, accounts, defaultAccounts);
    const controls = buildRouteControls({
      route: asRoute,
      defaultAccountId: defAcc,
      onChangeRoute: (next) => patch(i, { group: step.group, model: next.model, effort: next.effort }),
      standalone,
      claudeModels,
      onLoadClaudeModels,
      delegateModels,
      onLoadDelegateModels,
      fallbackModelList,
      fallbackModelMap,
    });
    const groupItems = buildGroupMenuItems({
      accounts,
      defaultAccounts,
      unavailableGroupReasons,
      currentRoute: asRoute,
      usedGroups: steps.map((st) => st.group),
      filterGroup: filterBackend ? allowGroup : undefined,
      ...(i === 0 && followDefault
        ? {
            allowFollowDefault: true,
            followDefaultLabel: followDefault.label,
            followDefaultNote: followDefault.note,
            onFollowDefault: followDefault.onSelect,
          }
        : {}),
      onSelect: (g) => {
        const target = resolveGroupDefaultAccountId(g, accounts, defaultAccounts);
        // 同后端换分组，尚未读取的目录不能证明原模型无效。
        const sw = mainModelPolicy(asRoute.backend).mode === 'account' && backendForGroup(g) === asRoute.backend && target && !claudeModels?.[target]?.list
          ? asRoute : switchRouteGroupMain(asRoute, g, target, claudeModels, delegateModels);
        patch(i, { group: g, model: sw.model, effort: sw.effort });
      },
    });
    const scoped = defAcc && claudeModels;
    const summary = formatRouteSummary(asRoute, accounts, defaultAccounts, claudeModels, delegateModels,
      scoped ? undefined : fallbackModelList, scoped ? undefined : fallbackModelMap);
    const group = groupMeta(step.group);
    return {
      id: step.group,
      summary: (
        <span className="cz-sub__card-sum" title={routeSummaryText(summary)}>
          {steps.length > 1 && <span className="cz-sub__card-rank">{rank}</span>}
          <BrandIcon kind={group.brand} size={14} />
          <span className="cz-sub__card-name">{group.label}</span>
          {summary.modelText && <span className="cz-sub__card-meta">{[summary.modelText, summary.effortText].filter(Boolean).join(' · ')}</span>}
        </span>
      ),
      removable: !disabled && steps.length > 1,
      removeLabel: `删除${label}的${rank}`,
      content: (
        <div className="cz-sub__card-body">
          <div className="cz-sub__field is-full">
            <span className="cz-sub__field-label">账号类型</span>
            <Pick name={`${name}账号类型`} label={group.label} icon={<BrandIcon kind={group.brand} size={14} />} items={groupItems} minWidth={228} disabled={disabled} />
          </div>
          <div className="cz-sub__fields">
            <div className={`cz-sub__field${controls.showEffort ? '' : ' is-full'}`}>
              <span className="cz-sub__field-label">模型</span>
              <Pick name={`${name}模型`} label={controls.modelLabel} items={controls.modelItems} onOpen={controls.onOpenModel} disabled={disabled} />
            </div>
            {controls.showEffort && (
              <div className="cz-sub__field">
                <span className="cz-sub__field-label">{effortFieldLabel}</span>
                <Pick name={`${name}${effortFieldLabel}`} label={controls.effortText} items={controls.effortItems} onOpen={controls.onOpenEffort} effort disabled={disabled} />
              </div>
            )}
          </div>
        </div>
      ),
    };
  });

  return (
    <SortableList
      className="cz-sub__cards"
      label={`${label}的账号类型优先级`}
      items={items}
      defaultOpenIds={openHint}
      onReorder={(ids) => { if (!disabled) commit(ids.map((id) => steps.find((st) => st.group === id)!).filter(Boolean)); }}
      onRemove={(id) => { if (!disabled) commit(steps.filter((st) => st.group !== id)); }}
      footer={addable && (
        <button
          type="button"
          className="cz-sub__chain-add"
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            setOpenHint((h) => [...h, addable.group]);
            commit([...steps, { group: addable.group, model: null, effort: null }]);
          }}
        >
          + 添加备选账号类型
        </button>
      )}
    />
  );
}
