// 上下文栏最底部的「子代理」：原生 / 委派两种模式互斥。
// 原生 = Claude 自带 Agent 工具（跟随主会话账号，按别名设默认模型 / 强度及按类型覆盖）；
// 委派 = 自定义委派工具（默认路线 + 每个代理类型可单独指定账号、模型与思考强度）。
// 全局设置（GET / POST /api/subagents），改动对运行中的会话立即生效。
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DELEGATE_EFFORTS, EFFORTS, SUBAGENT_MODES, backendForGroup, claudeModelDisplayName, clampEffort, effortsFor, menuModelLabel, menuModels, normalizeDisabledAgents,
  type ApiModelMap, type CliModel, type DelegateAccountGroup, type DelegateBackendId, type DelegateEffort, type DelegateModelList,
  type Effort, type ModelAlias, type SubagentAccountOption, type SubagentConfig, type SubagentMode,
  type SubagentRoute, type SubagentRouteStep, type SubagentState, type SubagentTypeInfo, type SubagentTypeOverride,
} from '@cosyee/shared';
import { BrandIcon, type BrandKind } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Menu, type MenuEntry } from '../menus/Menu';
import { useMorph } from '../motion/morph';
import { Markdown } from '../flow/Markdown';
import { leavingProps } from '../motion/usePresence';
import { api } from '../../core/api';
import { Badge, Button, IconButton, SegmentedControl, SortableList, type SortableListItem } from '../kit';
import { Chevron, Fold, Reveal, useFoldOpen } from './Fold';
import { Switch } from './Switch';
import { useRowTip } from './useRowTip';
import '../flow/flow.css';
import '../files/FilePreview.css';
import './Subagents.css';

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

export interface SubagentsProps {
  state: SubagentState;
  onChange: (c: SubagentConfig) => void;
  /** 当前主会话账号的 Claude 模型列表 / 映射表（原生面板与 Claude 账号兜底） */
  modelList?: readonly CliModel[] | null;
  modelMap?: ApiModelMap | null;
  /** 按 Claude 账号 id 缓存的模型列表与映射表（委派 Claude 后端按账号读取） */
  claudeModels?: Record<string, ClaudeAccountModels>;
  /** 打开某个 Claude 账号的模型菜单时按需拉取 */
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  /** 按 `${backend}:${accountId}` 缓存的委派模型列表（agy / codex / pi） */
  delegateModels?: Record<string, DelegateModelsEntry>;
  /** 打开 agy / codex / pi 菜单时按需拉取；refresh = 强制重新拉 */
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  /** 当前会话 CLI 报告的智能体名（SessionMeta.agents）：原生模式额外合并，老服务端兜底；排除 fork */
  sessionAgents?: readonly string[];
  /** 老服务端没给 state.disabledAgents 时兜底（来自 usage.disabledAgents；兼容旧版数组格式） */
  fallbackDisabledAgents?: Record<SubagentMode, readonly string[]> | readonly string[];
  /** 开关代理类型（按模式，POST /api/agents）；不传则开关只读 */
  onToggleAgent?: (mode: SubagentMode, name: string, enabled: boolean) => void;
  /** 「CLI 已更新」提示里的按钮：打开新会话并把这段文字填进输入框；不传则不显示按钮 */
  onStartInNewSession?: (text: string) => void;
  /** 当前工作区：查看代理定义正文时按工作区找项目级定义 */
  cwd?: string | null;
  /** 初始展开状态（调试页使用） */
  defaultOpen?: boolean;
}

interface ModeMeta {
  label: string;
  desc: string;
  agentToolOn: boolean;
  delegateToolOn: boolean;
}

const MODE_META: Record<SubagentMode, ModeMeta> = {
  native: {
    label: '原生',
    desc: '使用 Claude 自带的 Agent 工具派发子代理。',
    agentToolOn: true,
    delegateToolOn: false,
  },
  delegate: {
    label: '委派',
    desc: '通过自定义委派工具派发子代理，可按代理类型分别指定账号类型与模型。',
    agentToolOn: false,
    delegateToolOn: true,
  },
};

const ACCOUNT_GROUPS: { group: DelegateAccountGroup; label: string; brand: BrandKind }[] = [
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

const groupMeta = (group: DelegateAccountGroup) =>
  ACCOUNT_GROUPS.find((g) => g.group === group) ?? { group, label: group, brand: 'api' as BrandKind };

export const brandOf = (group: DelegateAccountGroup): BrandKind => groupMeta(group).brand;

const delegateCacheKey = (backend: DelegateBackendId, accountId: string) => `${backend}:${accountId}`;

/** 内置智能体的中文说明（自定义智能体用它自己的描述） */
const BUILTIN_AGENTS: Record<string, string> = {
  'general-purpose': '通用子智能体：调研复杂问题、搜索代码、执行多步骤任务。',
  Explore: '只读的快速搜索子智能体：按模式找文件、搜关键字，回答「X 定义在哪」。',
  Plan: '架构师子智能体：设计实现方案，列出步骤与关键文件。',
  research: '只读调研：查找、阅读、解释代码、配置、日志和文档，结论附 file:line 证据',
  verify: '运行测试、类型检查、构建等并汇报结果，不改代码',
  implement: '编写和修改代码、配置、文档，改完自己跑检查',
  'ui-review': '只读视觉挑刺：只看截图和验收条目，列出问题位置与严重程度，不改代码',
  'statusline-setup': '配置 Claude Code 状态栏（statusLine）的子智能体。',
  'output-style-setup': '创建 Claude Code 输出风格（output style）的子智能体。',
  'claude-code-guide': '解答 Claude Code / Agent SDK / API 用法问题的子智能体。',
  claude: '兜底子智能体：没有更合适的智能体时使用。',
  'web-fetch': '抓取并阅读网页的子智能体（没有 WebFetch 工具时代替它）。',
};

const DELEGATE_ONLY_BUILTINS = new Set(['research', 'verify', 'implement', 'ui-review']);

const SOURCE_TAG: Partial<Record<SubagentTypeInfo['source'], { label: string; title: string }>> = {
  projectSettings: { label: '项目', title: '项目级自定义智能体' },
  userSettings: { label: '用户', title: '用户级自定义智能体' },
  plugin: { label: '插件', title: '插件提供的智能体' },
};

const EXTRA_EFFORT_LABELS: Record<string, string> = { none: '关闭', minimal: '极低', ultra: '极高' };
const effortLabel = (e: Effort | DelegateEffort) =>
  EFFORTS.find((x) => x.id === e)?.label ?? EXTRA_EFFORT_LABELS[e] ?? e;

/** 换模型后强度落到支持的档位；模型不分强度就回到默认；不知道支持哪些时保留 */
function fitEffort(effort: Effort | null, efforts: readonly Effort[] | null | undefined): Effort | null {
  if (!effort || efforts === undefined) return effort;
  if (!efforts || !efforts.length) return null;
  return clampEffort(effort, efforts);
}

/** 委派后端的思考强度适配（支持 DelegateEffort） */
function fitDelegateEffort(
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

const asClaudeEffort = (e: DelegateEffort | null): Effort | null =>
  e && EFFORTS.some((x) => x.id === e) ? (e as Effort) : null;

/** 解析某个账号类型当前生效的默认委派账号（defaultAccounts > delegateDefault 标记 > 该类型第一个可用账号） */
function resolveGroupDefaultAccount(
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

/** 合并可配置的代理类型：state.agents 优先，原生额外合并会话报告的类型，老服务端用会话列表兜底，始终排除 fork；内置 research/verify/implement/ui-review 仅在委派模式显示 */
export function resolveAgentTypes(
  stateAgents: readonly SubagentTypeInfo[] | undefined,
  sessionAgents: readonly string[] | undefined,
  mode: SubagentMode,
): SubagentTypeInfo[] {
  const out: SubagentTypeInfo[] = [];
  const seen = new Set<string>();
  const add = (info: SubagentTypeInfo) => {
    if (!info.name || info.name === 'fork' || seen.has(info.name)) return;
    if (mode !== 'delegate' && info.source === 'builtin' && DELEGATE_ONLY_BUILTINS.has(info.name)) return;
    seen.add(info.name);
    out.push(info);
  };
  if (stateAgents) {
    for (const a of stateAgents) add(a);
    if (mode === 'native' && sessionAgents) {
      for (const name of sessionAgents) add({ name, description: BUILTIN_AGENTS[name] ?? '', source: 'builtin' });
    }
  } else if (sessionAgents) {
    for (const name of sessionAgents) add({ name, description: BUILTIN_AGENTS[name] ?? '', source: 'builtin' });
  }
  return out;
}

/** 已启用排在已关闭之前，两组内保持原有相对顺序 */
function sortAgentTypes(agents: readonly SubagentTypeInfo[], disabled: ReadonlySet<string>): SubagentTypeInfo[] {
  if (disabled.size === 0 || agents.length <= 1) return [...agents];
  const enabled: SubagentTypeInfo[] = [];
  const off: SubagentTypeInfo[] = [];
  for (const a of agents) {
    if (disabled.has(a.name)) off.push(a);
    else enabled.push(a);
  }
  return [...enabled, ...off];
}

/**
 * 单独路线暂不可用时行内提示的文案。额度用完（服务端 reason 形如「Opus 每周额度已用完，约 4h32m 后重置」）
 * 单独说明是暂时的并带上重置时间；其它原因照旧「已用默认路线：原因」
 */
export function routeFallbackText(reason: string): string {
  const r = reason.trim();
  if (!/额度已用完/.test(r)) return `已用默认路线：${r}`;
  const reset = /约\s*(\S+?)\s*后重置/.exec(r)?.[1];
  return `这条路线因额度用完暂时走默认，${reset ? `约 ${reset} 后重置` : '重置时间未知'}`;
}

const APPEAR_MS = 220;

/**
 * 路线提示条的出现 / 消失：高度 + 淡入淡出，中途反向从当前状态接着走，退场播完才卸载。
 * 用 Web Animations 而不是带「减少动效」降级的 CSS 类（不随该设置关闭）；挂载时就在的不播。
 * gap = 父级 flex 间距，收起时用负外边距一起收掉，卸载时不跳。
 */
const PROBE_BACKEND_LABEL: Record<string, string> = {
  claude: 'Claude',
  agy: 'Antigravity',
  codex: 'Codex',
  codebuddy: 'CodeBuddy',
  dsh: 'DeepSeek',
  pi: 'Pi',
  kirocli: 'Kiro CLI',
};

function Appear({ show, gap, children }: { show: boolean; gap: string; children: ReactNode }) {
  const [mounted, setMounted] = useState(show);
  if (show && !mounted) setMounted(true);
  // 退场期间继续显示最后一次的内容
  const kept = useRef(children);
  if (show) kept.current = children;
  const ref = useRef<HTMLSpanElement>(null);
  const anim = useRef<Animation | null>(null);
  const was = useRef(show);

  useLayoutEffect(() => {
    if (was.current === show) return;
    was.current = show;
    const el = ref.current;
    if (!el || typeof el.animate !== 'function') {
      if (!show) setMounted(false);
      return;
    }
    let from: Keyframe | null = null;
    if (anim.current) {
      const cs = getComputedStyle(el);
      from = { height: `${el.getBoundingClientRect().height}px`, opacity: cs.opacity, marginTop: cs.marginTop };
      anim.current.cancel();
    }
    const hidden: Keyframe = { height: '0px', opacity: '0', marginTop: `calc(-1 * ${gap})` };
    const natural: Keyframe = { height: `${el.offsetHeight}px`, opacity: '1', marginTop: '0px' };
    const next = el.animate([from ?? (show ? hidden : natural), show ? natural : hidden], {
      duration: APPEAR_MS,
      easing: 'cubic-bezier(.16, 1, .3, 1)', // 同 motion.css 的 --ease-out（WAAPI 不认 var()）
      fill: show ? 'none' : 'forwards',
    });
    anim.current = next;
    next.onfinish = () => {
      if (anim.current !== next) return;
      anim.current = null;
      if (!show) setMounted(false);
    };
  }, [show, gap]);

  if (!mounted && !show) return null;
  return (
    <span
      ref={ref}
      style={{ display: 'flex', flexDirection: 'column', flex: 'none', minWidth: 0, overflow: 'hidden' }}
      {...leavingProps(!show)}
    >
      {kept.current}
    </span>
  );
}

/** 代理名只在连字符 / 下划线后折行（插 <wbr>，文本内容不变），长名字不再省略 */
function AgentName({ name }: { name: string }) {
  const parts = name.split(/(?<=[-_])/);
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {p}
        </Fragment>
      ))}
    </>
  );
}

const BOTH_DOWN_NOTE = '（默认路线也不可用）';

/**
 * 单独路线不可用的行内提示：「前缀：」后面的原因整体换行不拆开（如「Antigravity 账号未登录」），
 * 「（默认路线也不可用）」另起一行；只加包裹层，文本内容不变
 */
function FallbackText({ text }: { text: string }) {
  const hasNote = text.endsWith(BOTH_DOWN_NOTE);
  const body = hasNote ? text.slice(0, -BOTH_DOWN_NOTE.length) : text;
  const i = body.indexOf('：');
  return (
    <>
      {i >= 0 ? (
        <>
          {body.slice(0, i + 1)}
          <span className="cz-sub__keep"><KeepTime text={body.slice(i + 1)} /></span>
        </>
      ) : (
        <KeepTime text={body} />
      )}
      {hasNote && <span className="cz-sub__fb-note">{BOTH_DOWN_NOTE}</span>}
    </>
  );
}

/** 「约 3h24m 后重置」这类时间短语整体不拆行（只包一层 nowrap，文本内容不变） */
function KeepTime({ text }: { text: string }) {
  const m = /约\s*\S+?\s*后重置/.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      {text.slice(0, m.index)}
      <span className="cz-sub__nobr">{m[0]}</span>
      {text.slice(m.index + m[0].length)}
    </>
  );
}

function NoMcpTag() {
  return <span className="cz-sub__tag is-nomcp" title="这条路线的子代理不能使用 MCP 工具">不支持 MCP</span>;
}

/** 换账号类型时生成新路线：换了后端或原模型不在新类型默认账号的模型列表里时，model / effort 置为 null */
function switchRouteGroup(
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

/** 给路线换上备选链；空链时不带 fallbacks 字段 */
function withFallbacks(route: SubagentRoute, steps: readonly SubagentRouteStep[]): SubagentRoute {
  const { fallbacks: _drop, ...rest } = route;
  return steps.length ? { ...rest, fallbacks: [...steps] } : rest;
}

function switchRouteGroupMain(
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
  if (nextBackend === 'claude') {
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
    effort: fitDelegateEffort(prev.effort, found.efforts),
  };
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

interface RouteControls {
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

/** 备选项展开成普通路线（backend 由 group 推出） */
function expandStep(step: SubagentRouteStep): SubagentRoute {
  return { backend: backendForGroup(step.group), group: step.group, model: step.model, effort: step.effort };
}

/** 一个代理类型在面板里要显示的信息（chip、悬浮提示、详情浮窗共用） */
interface AgentView {
  agent: SubagentTypeInfo;
  desc: string;
  enabled: boolean;
  hidden: boolean;
  /** 单独配置的摘要（委派 = 单独路线；原生 = 模型 / 强度覆盖）；空 = 跟随默认 */
  custom: string;
  /** 单独路线的主账号类型品牌 */
  brand?: BrandKind;
  /** 单独路线暂不可用的提示文案 */
  downText: string;
  noMcp: boolean;
}

export const Subagents = memo(function Subagents({
  state, onChange, modelList, modelMap, claudeModels, onLoadClaudeModels, delegateModels, onLoadDelegateModels,
  sessionAgents, fallbackDisabledAgents, onToggleAgent, onStartInNewSession, cwd, defaultOpen = false,
}: SubagentsProps) {
  const [open, toggleOpen] = useFoldOpen('agents', defaultOpen);
  // 详情浮窗里正在看的代理类型
  const [detail, setDetail] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // 「忽略本次」已记下的版本（backend → to）：服务端会广播 subagents.changed 刷新，本地同步隐藏保证立刻消失；下次再升级仍会提示
  const [dismissedProbe, setDismissedProbe] = useState<Partial<Record<DelegateBackendId, string>>>({});
  const [dismissingProbe, setDismissingProbe] = useState(false);
  const [dismissProbeError, setDismissProbeError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const { config, effective, accounts, defaultAccounts, routeFallbacks } = state;
  const fallback = effective !== config.mode;

  // 记录切换方向（-1 向左、+1 向右、0 首次渲染）与高度平滑过渡（不随 prefers-reduced-motion 关闭）
  const prevMode = useRef<SubagentMode>(config.mode);
  const dirRef = useRef<number>(0);
  if (prevMode.current !== config.mode) {
    dirRef.current = SUBAGENT_MODES.indexOf(config.mode) > SUBAGENT_MODES.indexOf(prevMode.current) ? 1 : -1;
    prevMode.current = config.mode;
  }
  const panelRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lastHeight = useRef<number | null>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const stage = stageRef.current;
    if (!open || !panel || !stage) {
      lastHeight.current = null;
      return;
    }
    const toH = stage.scrollHeight;
    const fromH = lastHeight.current;
    lastHeight.current = toH;
    if (fromH === null || Math.abs(toH - fromH) < 1) {
      panel.style.height = '';
      panel.style.overflow = '';
      return;
    }
    panel.style.height = `${fromH}px`;
    panel.style.overflow = 'hidden';
    void panel.offsetHeight;
    panel.style.height = `${toH}px`;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      panel.style.height = '';
      panel.style.overflow = '';
      lastHeight.current = stage.scrollHeight;
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === panel && e.propertyName === 'height') finish();
    };
    panel.addEventListener('transitionend', onEnd);
    const timer = window.setTimeout(finish, 240);
    return () => {
      panel.removeEventListener('transitionend', onEnd);
      window.clearTimeout(timer);
      const curH = panel.getBoundingClientRect().height;
      if (curH > 0) lastHeight.current = curH;
    };
  }, [config.mode, open, fallback]);

  useEffect(() => {
    if (open && stageRef.current && panelRef.current && !panelRef.current.style.height) {
      lastHeight.current = stageRef.current.scrollHeight;
    }
  });

  const setMode = (mode: SubagentMode) => {
    if (mode === config.mode) return;
    setDetail(null);
    if (mode === 'delegate' && !config.delegate.default && accounts.length > 0) {
      const first = accounts[0]!;
      onChange({
        ...config,
        mode: 'delegate',
        delegate: {
          ...config.delegate,
          default: { backend: backendForGroup(first.group), group: first.group, model: null, effort: null },
        },
      });
      return;
    }
    onChange({ ...config, mode });
  };

  const setNative = (p: Partial<SubagentConfig['native']>) =>
    onChange({ ...config, native: { ...config.native, ...p } });

  const setNativeAgentOverride = (name: string, next: SubagentTypeOverride<ModelAlias>) => {
    const prevAgents = config.native.agents ?? {};
    const nextAgents: Record<string, SubagentTypeOverride<ModelAlias>> = { ...prevAgents };
    if (next.model === null && next.effort === null) {
      delete nextAgents[name];
    } else {
      nextAgents[name] = next;
    }
    const { agents: _a, ...rest } = config.native;
    onChange({
      ...config,
      native: Object.keys(nextAgents).length > 0 ? { ...rest, agents: nextAgents } : rest,
    });
  };

  const setDelegateDefault = (route: SubagentRoute) =>
    onChange({ ...config, delegate: { ...config.delegate, default: route } });

  const setDelegateAgentRoute = (name: string, route: SubagentRoute | null) => {
    const prevAgents = config.delegate.agents ?? {};
    const nextAgents: Record<string, SubagentRoute> = { ...prevAgents };
    if (route === null) {
      delete nextAgents[name];
    } else {
      nextAgents[name] = route;
    }
    const { agents: _a, ...rest } = config.delegate;
    onChange({
      ...config,
      delegate: Object.keys(nextAgents).length > 0 ? { ...rest, agents: nextAgents } : rest,
    });
  };

  // 隐藏的代理类型（两种模式共用一份名单）：只是不在列表里占位，开关状态不变
  const hiddenSet = useMemo(() => new Set(config.hiddenAgents ?? []), [config.hiddenAgents]);
  const setAgentHidden = (name: string, hide: boolean) => {
    const next = new Set(hiddenSet);
    if (hide) next.add(name);
    else next.delete(name);
    const { hiddenAgents: _h, ...rest } = config;
    onChange(next.size > 0 ? { ...rest, hiddenAgents: [...next] } : rest);
  };

  // 原生：只有别名可选（Agent 工具的 model 参数是枚举）
  const primaryModels = menuModels(modelList, modelMap).primary;
  const nativeLevels = effortsFor(config.native.model, modelList);
  const nativeModels: MenuEntry[] = primaryModels.map((m) => ({
    key: `nm:${m.id}`,
    label: m.label,
    note: m.note,
    checked: config.native.model === m.id,
    onSelect: () => setNative({ model: m.id as ModelAlias, effort: clampEffort(config.native.effort, effortsFor(m.id, modelList)) }),
  }));
  const nativeEfforts: MenuEntry[] = EFFORTS.filter((e) => nativeLevels?.includes(e.id)).map((e) => ({
    key: `ne:${e.id}`,
    label: e.label,
    checked: config.native.effort === e.id,
    onSelect: () => setNative({ effort: e.id }),
  }));

  // 委派默认路线
  const defaultRoute = config.delegate.default;
  const defaultSummary = formatRouteSummary(defaultRoute, accounts, defaultAccounts, claudeModels, delegateModels, modelList, modelMap);
  const defaultGroupItems = buildGroupMenuItems({
    accounts,
    defaultAccounts,
    currentRoute: defaultRoute,
    usedGroups: (defaultRoute?.fallbacks ?? []).map((f) => f.group),
    onSelect: (group) =>
      setDelegateDefault(
        switchRouteGroup(defaultRoute, group, resolveGroupDefaultAccountId(group, accounts, defaultAccounts), claudeModels, delegateModels),
      ),
  });

  // 默认路线现在不可用的原因（只在委派模式提示；老服务端没有 routeStatus 时恒为 null）
  const defaultStatus = state.routeStatus?.default;
  const defaultDown = config.mode === 'delegate' && defaultStatus && !defaultStatus.ok
    ? (defaultStatus.reason ?? '路线不可用')
    : null;

  // 装的 CLI 自上次探测启动成本后升级了的委派后端（只在委派模式提醒；已点「忽略本次」的同版本不再显示）
  const probeStale = config.mode === 'delegate'
    ? (state.probeStale ?? []).filter((p) => dismissedProbe[p.backend] !== p.to)
    : [];

  useEffect(() => {
    if (probeStale.length === 0 && dismissProbeError) setDismissProbeError(null);
  }, [probeStale.length, dismissProbeError]);

  const dismissProbeStale = async () => {
    if (dismissingProbe || probeStale.length === 0) return;
    const items = probeStale;
    const backends = [...new Set(items.map((p) => p.backend))];
    setDismissingProbe(true);
    setDismissProbeError(null);
    try {
      const results = await Promise.allSettled(
        backends.map(async (backend) => {
          await api.recordDelegateProbe(backend);
          return backend;
        }),
      );
      if (!mountedRef.current) return;
      const okBackends = new Set<DelegateBackendId>();
      const errs: string[] = [];
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') okBackends.add(r.value);
        else {
          const msg = r.reason instanceof Error ? r.reason.message : String(r.reason ?? '请求失败');
          const label = PROBE_BACKEND_LABEL[backends[i]] ?? backends[i];
          errs.push(backends.length > 1 ? `${label}：${msg}` : msg);
        }
      });
      if (okBackends.size > 0) {
        setDismissedProbe((prev) => {
          const next = { ...prev };
          for (const item of items) {
            if (okBackends.has(item.backend)) next[item.backend] = item.to;
          }
          return next;
        });
      }
      if (errs.length > 0) setDismissProbeError(`忽略失败：${errs.join('；')}`);
    } finally {
      if (mountedRef.current) setDismissingProbe(false);
    }
  };

  // 标题右侧摘要：模式已由标题上的切换表明，这里只写模型 / 路线
  const nativeLabel = menuModelLabel(config.native.model, modelList, modelMap);
  const delegateExtraParts = [defaultSummary.groupLabel, defaultSummary.modelText].filter(Boolean);
  const extra = fallback
    ? `已退回原生 · ${nativeLabel}`
    : effective === 'native'
      ? nativeLabel
      : defaultDown !== null
        ? `默认路线不可用 · ${defaultSummary.groupLabel}`
        : delegateExtraParts.join(' · ');

  const effMeta = MODE_META[effective];
  const fallbackText =
    state.fallbackReason
    || (accounts.length === 0 ? '暂无可用委派账号' : '默认路线不可用');
  // 退回原生另有原因（如委派工具停用）时，和默认路线的原因一起说清楚
  const extraFallback = state.fallbackReason && state.fallbackReason !== defaultDown ? state.fallbackReason : null;

  // 代理类型与开关状态：已启用排在已关闭之前（组内保序）。
  // 面板展开期间冻结排序所用的停用名单，拨动开关时不跳动；切模式、类型集合变化或下次重新展开时再重排。
  const agentTypes = useMemo(() => resolveAgentTypes(state.agents, sessionAgents, config.mode), [state.agents, sessionAgents, config.mode]);
  const disabledSet = useMemo(
    () => new Set(normalizeDisabledAgents(state.disabledAgents ?? fallbackDisabledAgents)[config.mode]),
    [state.disabledAgents, fallbackDisabledAgents, config.mode],
  );
  const typeNamesKey = useMemo(() => agentTypes.map((a) => a.name).sort().join('\0'), [agentTypes]);
  const prevOpenRef = useRef(open);
  const sortSnapRef = useRef<{ mode: SubagentMode; namesKey: string; disabled: ReadonlySet<string> } | null>(null);
  const justOpened = open && !prevOpenRef.current;
  prevOpenRef.current = open;
  if (
    open
    && (
      justOpened
      || !sortSnapRef.current
      || sortSnapRef.current.mode !== config.mode
      || sortSnapRef.current.namesKey !== typeNamesKey
    )
  ) {
    sortSnapRef.current = { mode: config.mode, namesKey: typeNamesKey, disabled: new Set(disabledSet) };
  }
  const sortDisabled = sortSnapRef.current?.mode === config.mode ? sortSnapRef.current.disabled : disabledSet;
  const orderedAgentTypes = useMemo(() => sortAgentTypes(agentTypes, sortDisabled), [agentTypes, sortDisabled]);
  const offTypesCount = useMemo(() => agentTypes.filter((a) => disabledSet.has(a.name)).length, [agentTypes, disabledSet]);

  const viewOf = (agent: SubagentTypeInfo): AgentView => {
    const base = {
      agent,
      desc: BUILTIN_AGENTS[agent.name] || agent.description || '',
      enabled: !disabledSet.has(agent.name),
      hidden: hiddenSet.has(agent.name),
    };
    if (config.mode === 'native') {
      return { ...base, custom: nativeOverrideSummary(config.native.agents?.[agent.name], modelList, modelMap), downText: '', noMcp: false };
    }
    const route = config.delegate.agents?.[agent.name] ?? null;
    const summary = route
      ? formatRouteSummary(route, accounts, defaultAccounts, claudeModels, delegateModels, modelList, modelMap)
      : null;
    const status = state.routeStatus?.[`agent:${agent.name}`];
    const downReason = routeFallbacks[agent.name] || (route && status && !status.ok ? (status.reason ?? '路线不可用') : undefined);
    return {
      ...base,
      custom: summary ? routeSummaryText(summary) : '',
      brand: summary?.group ? brandOf(summary.group) : undefined,
      downText: !downReason
        ? ''
        : defaultDown !== null
          ? `单独路线不可用：${downReason}${BOTH_DOWN_NOTE}`
          : routeFallbackText(downReason),
      noMcp: !!route && status?.mcp === false,
    };
  };
  const { views, shownViews, hiddenViews } = useMemo(() => {
    const nextViews = orderedAgentTypes.map(viewOf);
    return {
      views: nextViews,
      shownViews: nextViews.filter((v) => !v.hidden),
      hiddenViews: nextViews.filter((v) => v.hidden),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderedAgentTypes, config, state.routeStatus, accounts, defaultAccounts, claudeModels, delegateModels, modelList, modelMap, routeFallbacks, defaultDown, disabledSet, hiddenSet]);
  const detailView = detail ? views.find((v) => v.agent.name === detail) ?? null : null;
  // 收回动画播完才清掉；期间又点开了别的类型就不动它
  const closeDetail = (name: string) => setDetail((cur) => (cur === name ? null : cur));

  const renderAgentConfig = (v: AgentView) =>
    config.mode === 'native' ? (
      <NativeAgentConfig
        agent={v.agent}
        config={config}
        onOverride={(next) => setNativeAgentOverride(v.agent.name, next)}
        primaryModels={primaryModels}
        modelList={modelList}
        modelMap={modelMap}
        nativeLabel={nativeLabel}
      />
    ) : (
      <DelegateAgentConfig
        agent={v.agent}
        route={config.delegate.agents?.[v.agent.name] ?? null}
        defaultRoute={defaultRoute}
        defaultSummaryText={routeSummaryText(defaultSummary)}
        accounts={accounts}
        defaultAccounts={defaultAccounts}
        onChangeRoute={(next) => setDelegateAgentRoute(v.agent.name, next)}
        claudeModels={claudeModels}
        onLoadClaudeModels={onLoadClaudeModels}
        delegateModels={delegateModels}
        onLoadDelegateModels={onLoadDelegateModels}
        fallbackModelList={modelList}
        fallbackModelMap={modelMap}
      />
    );

  const modeSwitch = (
    <SegmentedControl<SubagentMode>
      size="sm"
      role="radiogroup"
      aria-label="子代理模式"
      className={`cz-sub__mode${fallback ? ' is-fallback' : ''}`}
      data-mode={config.mode}
      value={config.mode}
      onChange={setMode}
      items={SUBAGENT_MODES.map((m) => ({
        value: m,
        label: (
          <span className="cz-sub__mode-opt" title={MODE_META[m].desc}>
            {MODE_META[m].label}
            {fallback && effective === m && <span className="cz-sub__opt-eff" title="当前实际生效" aria-hidden="true" />}
          </span>
        ),
      }))}
    />
  );

  const chip = (v: AgentView) => (
    <AgentChip key={v.agent.name} view={v} mode={config.mode} onOpen={() => setDetail(v.agent.name)} />
  );

  return (
    <Fold
      title="子代理"
      icon="tool-agent"
      className={`cz-ctx__agents is-mode-${config.mode}`}
      extra={extra}
      tone={fallback || defaultDown !== null ? 'warn' : 'on'}
      action={modeSwitch}
      open={open}
      onToggle={toggleOpen}
    >
      <div className="cz-sub" data-mode={config.mode}>
        {/* 提示卡：标题、原因、说明各占一行（「 · 」只留在文本里给读屏，视觉上换行） */}
        <Appear show={fallback || defaultDown !== null} gap="var(--sp-2)">
          <div
            // 默认路线不可用比一般的退回提示更要紧：同一张提示卡换成危险色
            className={`cz-sub__banner${defaultDown !== null ? ' is-route-down' : ''}`}
            role={defaultDown !== null ? 'alert' : 'status'}
          >
            <Icon name="info" size={14} />
            <span className="cz-sub__banner-text">
              <strong className="cz-sub__banner-title">{defaultDown !== null ? '默认路线不可用' : '已退回原生'}</strong>
              <span className="cz-sub__banner-meta"><span className="cz-sub__banner-sep">{' · '}</span><KeepTime text={defaultDown ?? fallbackText} /></span>
              {defaultDown !== null && (
                <span className="cz-sub__banner-body">
                  {fallback
                    ? `已退回原生${extraFallback ? `：${extraFallback}` : ''}`
                    : '跟随默认路线的子代理可能派发失败，可换一个账号类型或默认账号。'}
                </span>
              )}
            </span>
          </div>
        </Appear>

        {/* CLI 已更新：一行紧凑提示，说明放在悬浮提示里 */}
        <Appear show={probeStale.length > 0} gap="var(--sp-2)">
          <div
            className="cz-sub__notice"
            role="status"
            title="工具清单可能变了，可在对话里运行 /cosyee:delegate-probe 重新测量启动成本并调整禁用名单。"
          >
            <Icon name="info" size={12} />
            <span className="cz-sub__notice-text">
              <span className="cz-sub__notice-k">CLI 已更新</span>
              {' · '}
              {probeStale.map((p) => `${PROBE_BACKEND_LABEL[p.backend] ?? p.backend} ${p.from} → ${p.to}`).join('、')}
            </span>
            {onStartInNewSession && (
              <Button
                size="sm"
                variant="ghost"
                className="cz-sub__notice-act is-probe"
                title="打开新会话，运行 /cosyee:delegate-probe 重新测量启动成本"
                onClick={() => onStartInNewSession(`/cosyee:delegate-probe ${[...new Set(probeStale.map((p) => p.backend))].join(' ')}`)}
              >
                探测
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="cz-sub__notice-act is-dismiss"
              title="这次升级不再提示"
              disabled={dismissingProbe}
              aria-busy={dismissingProbe || undefined}
              onClick={dismissProbeStale}
            >
              {dismissingProbe ? '处理中…' : '忽略'}
            </Button>
          </div>
          {dismissProbeError && (
            <span className="cz-sub__notice-err" role="alert">{dismissProbeError}</span>
          )}
        </Appear>

        <div ref={panelRef} className="cz-sub__panel">
          <div
            key={config.mode}
            ref={stageRef}
            className="cz-sub__stage"
            style={{ '--sub-dir': dirRef.current } as React.CSSProperties}
          >
            <div className={`cz-sub__card${fallback ? ' is-dim' : ''}`}>
              <div className="cz-sub__tools" aria-label="工具状态">
                {/* 工具开关按实际生效的模式显示：退回原生时这里要和提示条一致 */}
                <span className={`cz-sub__pill${effMeta.agentToolOn ? ' is-on' : ' is-off'}`}>
                  <span className="cz-sub__dot" aria-hidden="true" />
                  Agent 工具{' '}
                  <span className="cz-sub__pill-state">{effMeta.agentToolOn ? '开' : '关'}</span>
                </span>
                <span className={`cz-sub__pill${effMeta.delegateToolOn ? ' is-on' : ' is-off'}`}>
                  <span className="cz-sub__dot" aria-hidden="true" />
                  委派工具{' '}
                  <span className="cz-sub__pill-state">{effMeta.delegateToolOn ? '开' : '关'}</span>
                </span>
              </div>

              {config.mode === 'native' && (
                <>
                  <div className="cz-sub__acct">
                    <span className="cz-sub__acct-k">账号：</span>
                    <span className="cz-sub__acct-v" title="跟随主会话账号">跟随主会话账号</span>
                  </div>
                  <div className="cz-sub__fields">
                    <div className={`cz-sub__field${nativeLevels ? '' : ' is-full'}`}>
                      <span className="cz-sub__field-label">默认模型</span>
                      <Pick name="原生子代理模型" label={nativeLabel} items={nativeModels} />
                    </div>
                    {nativeLevels && (
                      <div className="cz-sub__field">
                        <span className="cz-sub__field-label">默认思考强度</span>
                        <Pick name="原生子代理思考强度" label={effortLabel(config.native.effort)} items={nativeEfforts} effort />
                      </div>
                    )}
                  </div>
                </>
              )}

              {config.mode === 'delegate' && (
                <div className="cz-sub__route">
                  {/* 不可用的原因只在顶部提示卡里说一次，这里只标一个状态点 */}
                  <div className="cz-sub__route-head">
                    <span className="cz-sub__route-title">默认路线</span>
                    <span className="cz-sub__route-tags">
                      {defaultStatus?.mcp === false && <NoMcpTag />}
                      {defaultDown !== null && (
                        <span className="cz-sub__tag is-down" title={defaultDown}>
                          <span className="cz-sub__tag-dot" aria-hidden="true" />
                          不可用
                        </span>
                      )}
                    </span>
                  </div>
                  {accounts.length === 0 && !defaultRoute ? (
                    <p className="cz-sub__route-empty">当前没有可用的委派账号，请先在账号管理中添加或登录，目前保持原生模式生效。</p>
                  ) : (
                    <>
                      {defaultRoute ? (
                        <RouteCards
                          label="默认路线"
                          mainPrefix="默认委派"
                          route={defaultRoute}
                          accounts={accounts}
                          defaultAccounts={defaultAccounts}
                          onChange={setDelegateDefault}
                          claudeModels={claudeModels}
                          onLoadClaudeModels={onLoadClaudeModels}
                          delegateModels={delegateModels}
                          onLoadDelegateModels={onLoadDelegateModels}
                          fallbackModelList={modelList}
                          fallbackModelMap={modelMap}
                        />
                      ) : (
                        <div className="cz-sub__field is-full">
                          <span className="cz-sub__field-label">账号类型</span>
                          <Pick
                            name="默认委派账号类型"
                            label={defaultSummary.groupLabel}
                            icon={defaultSummary.group ? <BrandIcon kind={brandOf(defaultSummary.group)} size={14} /> : undefined}
                            items={defaultGroupItems}
                            minWidth={228}
                          />
                        </div>
                      )}
                      <p className="cz-sub__route-hint">卡片从上到下是优先级，拖动把手调整顺序。账号失败或同时运行已满时换同类型的其它账号（每个账号的上限在账号管理里设置）；整个类型都不可用再按顺序换下一个类型。任务做到一半账号失效不换类型，会结束并通知主代理。</p>
                    </>
                  )}
                </div>
              )}
            </div>

            {agentTypes.length > 0 && (
              <div className={`cz-sub__types${fallback ? ' is-dim' : ''}`}>
                <div className="cz-sub__types-head">
                  <span className="cz-sub__types-title">代理类型</span>
                  <span className="cz-sub__types-meta">
                    {offTypesCount > 0 ? `${agentTypes.length} 个 · ${offTypesCount} 已关闭` : `${agentTypes.length} 个`}
                  </span>
                </div>
                {shownViews.length > 0 && (
                  <ul className="cz-sub__chips" aria-label="代理类型">{shownViews.map(chip)}</ul>
                )}
                {hiddenViews.length > 0 && (
                  <div className={`cz-sub__other${showHidden ? ' is-open' : ''}`}>
                    <button
                      type="button"
                      className="cz-sub__other-head"
                      aria-expanded={showHidden}
                      onClick={() => setShowHidden((v) => !v)}
                    >
                      <Chevron open={showHidden} size={11} />
                      <span className="cz-sub__types-title">其他</span>
                      <span className="cz-sub__types-meta">{`${hiddenViews.length} 个已隐藏`}</span>
                    </button>
                    <Reveal open={showHidden}>
                      <ul className="cz-sub__chips is-hidden" aria-label="已隐藏的代理类型">{hiddenViews.map(chip)}</ul>
                    </Reveal>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {detailView && (
        <AgentDetail
          key={detailView.agent.name}
          view={detailView}
          mode={config.mode}
          cwd={cwd}
          onToggleAgent={onToggleAgent ? (name, enabled) => onToggleAgent(config.mode, name, enabled) : undefined}
          onHide={(hide) => setAgentHidden(detailView.agent.name, hide)}
          onClose={() => closeDetail(detailView.agent.name)}
        >
          {renderAgentConfig(detailView)}
        </AgentDetail>
      )}
    </Fold>
  );
});

/** 原生代理类型单独设置的摘要（「Haiku 5.5 · 低」「默认 · 高」）；没单独设置为空 */
function nativeOverrideSummary(
  ov: SubagentTypeOverride<ModelAlias> | undefined,
  modelList?: readonly CliModel[] | null,
  modelMap?: ApiModelMap | null,
): string {
  if (!ov || (ov.model === null && ov.effort === null)) return '';
  const mStr = ov.model !== null ? menuModelLabel(ov.model, modelList, modelMap) : null;
  const eStr = ov.effort !== null ? effortLabel(ov.effort) : null;
  if (mStr && eStr) return `${mStr} · ${eStr}`;
  if (mStr) return mStr;
  return `默认 · ${eStr}`;
}

/**
 * 代理类型 chip：状态点 + 名字 + 单独路线的品牌图标；悬停显示描述与配置摘要，点击从 chip 位置展开详情浮窗。
 */
function AgentChip({ view, mode, onOpen }: { view: AgentView; mode: SubagentMode; onOpen: () => void }) {
  const { agent, desc, enabled, custom, brand, downText, noMcp } = view;
  const sourceTag = SOURCE_TAG[agent.source];
  const tip = useRowTip<HTMLButtonElement>(() => (
    <>
      <div className="cz-ctx__tip-name">
        {agent.name}
        {(agent.readOnly || sourceTag) && (
          <span className="cz-ctx__tip-full">
            {[agent.readOnly && '只读', sourceTag?.title].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>
      {desc && <div className="cz-ctx__tip-purpose">{desc}</div>}
      <div className="cz-ctx__tip-row">
        <span className="cz-ctx__tip-k">状态</span>
        <span className="cz-ctx__tip-why">{enabled ? '已开启' : '已关闭'}</span>
      </div>
      <div className="cz-ctx__tip-row">
        <span className="cz-ctx__tip-k">{mode === 'native' ? '模型' : '路线'}</span>
        <span className="cz-ctx__tip-why">{custom || '跟随默认'}</span>
      </div>
      {downText && (
        <div className="cz-ctx__tip-row">
          <span className="cz-ctx__tip-k">提示</span>
          <span className="cz-ctx__tip-why">{downText}</span>
        </div>
      )}
      {noMcp && (
        <div className="cz-ctx__tip-row">
          <span className="cz-ctx__tip-k">MCP</span>
          <span className="cz-ctx__tip-why">这条路线的子代理不能使用 MCP 工具</span>
        </div>
      )}
      <div className="cz-ctx__tip-row">
        <span className="cz-ctx__tip-why">点击查看配置与提示词</span>
      </div>
    </>
  ));
  return (
    <li className="cz-sub__chip-item">
      <button
        ref={tip.ref}
        type="button"
        className={`cz-sub__chip${enabled ? '' : ' is-off'}${downText ? ' is-down' : ''}${custom ? ' is-custom' : ''}`}
        data-agent={agent.name}
        aria-haspopup="dialog"
        aria-description={[desc, enabled ? '' : '已关闭', custom ? `单独配置：${custom}` : ''].filter(Boolean).join('；') || undefined}
        {...tip.handlers}
        onClick={() => {
          tip.hide();
          onOpen();
        }}
      >
        <span className="cz-sub__chip-dot" aria-hidden="true" />
        <span className="cz-sub__chip-name"><AgentName name={agent.name} /></span>
        {brand && <BrandIcon kind={brand} size={12} />}
        {!brand && custom && <Icon name="settings" size={11} />}
      </button>
      {tip.node}
    </li>
  );
}

/**
 * 代理类型详情浮窗：从被点的 chip 原位展开（FLIP），关闭时缩回。
 * 头部：名字 / 标签 / 隐藏 / 开关 / 关闭；主体：描述、单独配置、定义提示词正文。
 * 点浮窗外或按 Esc 关闭；下拉菜单（portal）里的点击不算点外面。
 */
function AgentDetail({
  view, mode, cwd, onToggleAgent, onHide, onClose, children,
}: {
  view: AgentView;
  mode: SubagentMode;
  cwd?: string | null;
  onToggleAgent?: (name: string, enabled: boolean) => void;
  onHide: (hide: boolean) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { agent, desc, enabled, hidden, downText, noMcp } = view;
  const sourceTag = SOURCE_TAG[agent.source];
  const panelRef = useRef<HTMLElement>(null);
  const { requestClose } = useMorph(panelRef, { restoreFocus: true });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => requestClose(() => onCloseRef.current()), [requestClose]);

  const [prompt, setPrompt] = useState<{ loading: boolean; text?: string; path?: string; error?: string }>({ loading: true });
  useEffect(() => {
    let alive = true;
    setPrompt({ loading: true });
    api.subagentAgentPrompt(agent.name, cwd).then(
      (r) => { if (alive) setPrompt({ loading: false, text: r.prompt, path: r.path }); },
      (e: unknown) => { if (alive) setPrompt({ loading: false, error: e instanceof Error ? e.message : String(e) }); },
    );
    return () => { alive = false; };
  }, [agent.name, cwd]);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

  // 菜单开着时 Esc 先交给菜单
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || document.querySelector('.cz-menu')) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || panelRef.current?.contains(t)) return;
      if (t.closest('.cz-menu, .ui-menu, [role="menu"], .cz-ctx__tip')) return;
      close();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [close]);

  const defHints: string[] = [];
  if (agent.model) defHints.push(`模型 ${agent.model}`);
  if (agent.effort) defHints.push(`思考强度 ${effortLabel(agent.effort)}`);

  return createPortal(
    <section
      ref={panelRef}
      tabIndex={-1}
      className={`cz-flow cz-fp cz-subd is-mode-${mode}`}
      role="dialog"
      aria-modal="false"
      aria-label={`代理类型：${agent.name}`}
    >
      <header className="cz-fp__head cz-subd__head">
        <div className="cz-fp__title">
          <span className={`cz-subd__dot${enabled ? '' : ' is-off'}`} aria-hidden="true" />
          <span className="cz-fp__name" title={agent.name}>{agent.name}</span>
          {agent.readOnly && <Badge title="只读类型：不能修改文件">只读</Badge>}
          {sourceTag && <Badge title={sourceTag.title}>{sourceTag.label}</Badge>}
          {noMcp && <NoMcpTag />}
        </div>
        <IconButton
          size="sm"
          aria-label={hidden ? '取消隐藏' : '隐藏'}
          title={hidden ? '取消隐藏（移回代理类型列表）' : '隐藏（移到最下方「其他」分组）'}
          aria-pressed={hidden}
          onClick={() => onHide(!hidden)}
        >
          <Icon name={hidden ? 'eye-off' : 'eye'} size={15} />
        </IconButton>
        <span className="cz-subd__sw">
          <Switch
            on={enabled}
            label={`${enabled ? '关闭' : '开启'}代理类型 ${agent.name}`}
            disabled={!onToggleAgent}
            onChange={() => onToggleAgent?.(agent.name, !enabled)}
          />
        </span>
        <IconButton size="sm" aria-label="关闭" title="关闭 (Esc)" onClick={close}>
          <Icon name="close" size={15} />
        </IconButton>
      </header>
      <div className="cz-fp__body cz-subd__body">
        {desc && <p className="cz-subd__desc">{desc}</p>}
        {downText && (
          <p className="cz-subd__warn" role="status">
            <Icon name="info" size={12} />
            <span><FallbackText text={downText} /></span>
          </p>
        )}
        <section className="cz-subd__sec" aria-label={mode === 'native' ? '模型与思考强度' : '路线'}>
          <h3 className="cz-subd__h">{mode === 'native' ? '模型与思考强度' : '路线'}</h3>
          <div className={`cz-subd__config${enabled ? '' : ' is-off'}`}>{children}</div>
          {defHints.length > 0 && <p className="cz-sub__agent-def">定义里写的是 {defHints.join(' · ')}</p>}
        </section>
        <section className="cz-subd__sec" aria-label="提示词">
          <h3 className="cz-subd__h">
            提示词
            {prompt.path && <span className="cz-subd__path" title={prompt.path}>{prompt.path}</span>}
          </h3>
          {prompt.loading ? (
            <p className="cz-subd__state">加载中…</p>
          ) : prompt.error ? (
            <p className="cz-subd__state">{prompt.error}</p>
          ) : prompt.text?.trim() ? (
            <div className="cz-subd__prompt"><Markdown text={prompt.text} /></div>
          ) : (
            <p className="cz-subd__state">定义里没有正文</p>
          )}
        </section>
      </div>
    </section>,
    document.body,
  );
}

interface NativeAgentConfigProps {
  agent: SubagentTypeInfo;
  config: SubagentConfig;
  onOverride: (next: SubagentTypeOverride<ModelAlias>) => void;
  primaryModels: ReturnType<typeof menuModels>['primary'];
  modelList?: readonly CliModel[] | null;
  modelMap?: ApiModelMap | null;
  nativeLabel: string;
}

/** 原生代理类型的单独模型 / 思考强度 */
function NativeAgentConfig({
  agent, config, onOverride, primaryModels, modelList, modelMap, nativeLabel,
}: NativeAgentConfigProps) {
  const ov: SubagentTypeOverride<ModelAlias> = config.native.agents?.[agent.name] ?? { model: null, effort: null };
  const followModelNote = `跟随默认：${nativeLabel}${agent.model ? `（定义里写的是 ${agent.model}）` : ''}`;
  const followEffortNote = `跟随默认：${effortLabel(config.native.effort)}${agent.effort ? `（定义里写的是 ${effortLabel(agent.effort)}）` : ''}`;

  const effModel = ov.model ?? config.native.model;
  const levels = effortsFor(effModel, modelList);
  const defaultLevels = effortsFor(config.native.model, modelList);
  const showEffort = !!levels && levels.length > 0;
  const modelLabel = ov.model ? menuModelLabel(ov.model, modelList, modelMap) : '跟随默认';
  const effortText = ov.effort ? effortLabel(ov.effort) : '跟随默认';

  const modelItems: MenuEntry[] = [
    {
      key: 'follow',
      label: '跟随默认',
      note: followModelNote,
      checked: ov.model === null,
      onSelect: () => onOverride({ model: null, effort: fitEffort(ov.effort, defaultLevels) }),
    },
    ...primaryModels.map((m): MenuEntry => ({
      key: `m:${m.id}`,
      label: m.label,
      note: m.note,
      checked: ov.model === m.id,
      onSelect: () => onOverride({ model: m.id as ModelAlias, effort: fitEffort(ov.effort, effortsFor(m.id, modelList)) }),
    })),
  ];
  const effortItems: MenuEntry[] = [
    {
      key: 'follow',
      label: '跟随默认',
      note: followEffortNote,
      checked: ov.effort === null,
      onSelect: () => onOverride({ model: ov.model, effort: null }),
    },
    ...EFFORTS.filter((e) => levels?.includes(e.id)).map((e): MenuEntry => ({
      key: `e:${e.id}`,
      label: e.label,
      checked: ov.effort === e.id,
      onSelect: () => onOverride({ model: ov.model, effort: e.id }),
    })),
  ];

  return (
    <div className="cz-sub__fields">
      <div className={`cz-sub__field${showEffort ? '' : ' is-full'}`}>
        <span className="cz-sub__field-label">模型</span>
        <Pick name={`${agent.name} 模型`} label={modelLabel} items={modelItems} />
      </div>
      {showEffort && (
        <div className="cz-sub__field">
          <span className="cz-sub__field-label">思考强度</span>
          <Pick name={`${agent.name} 思考强度`} label={effortText} items={effortItems} effort />
        </div>
      )}
    </div>
  );
}

interface DelegateAgentConfigProps {
  agent: SubagentTypeInfo;
  route: SubagentRoute | null;
  defaultRoute: SubagentRoute | null;
  defaultSummaryText: string;
  accounts: readonly SubagentAccountOption[];
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  onChangeRoute: (next: SubagentRoute | null) => void;
  claudeModels?: Record<string, ClaudeAccountModels>;
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  delegateModels?: Record<string, DelegateModelsEntry>;
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
}

/** 委派代理类型的单独路线：没单独设置时是一个「跟随默认」的账号类型下拉 */
function DelegateAgentConfig({
  agent, route, defaultRoute, defaultSummaryText, accounts, defaultAccounts, onChangeRoute, claudeModels, onLoadClaudeModels,
  delegateModels, onLoadDelegateModels, fallbackModelList, fallbackModelMap,
}: DelegateAgentConfigProps) {
  const followNote = defaultRoute ? `跟随默认：${defaultSummaryText}` : '跟随默认路线';
  if (route) {
    return (
      <RouteCards
        label={agent.name}
        mainPrefix={`${agent.name} `}
        route={route}
        accounts={accounts}
        defaultAccounts={defaultAccounts}
        onChange={(next) => onChangeRoute(next)}
        followDefault={{ note: followNote, onSelect: () => onChangeRoute(null) }}
        claudeModels={claudeModels}
        onLoadClaudeModels={onLoadClaudeModels}
        delegateModels={delegateModels}
        onLoadDelegateModels={onLoadDelegateModels}
        fallbackModelList={fallbackModelList}
        fallbackModelMap={fallbackModelMap}
      />
    );
  }
  const groupItems = buildGroupMenuItems({
    accounts,
    defaultAccounts,
    currentRoute: route,
    usedGroups: [],
    allowFollowDefault: true,
    followDefaultNote: followNote,
    onFollowDefault: () => onChangeRoute(null),
    onSelect: (group) =>
      onChangeRoute(
        switchRouteGroup(route, group, resolveGroupDefaultAccountId(group, accounts, defaultAccounts), claudeModels, delegateModels),
      ),
  });
  return (
    <div className="cz-sub__field is-full">
      <span className="cz-sub__field-label">账号类型</span>
      <Pick name={`${agent.name} 账号类型`} label="跟随默认" items={groupItems} minWidth={228} />
    </div>
  );
}

/**
 * 路线的账号类型卡片：主类型 + 备选按优先级排成可拖动的折叠卡片（第 1 张 = 主类型）。
 * 折叠时一条「把手 · 品牌图标 · 类型 · 模型 · 强度 · 删除」，展开后编辑账号类型 / 模型 / 思考强度。
 */
function RouteCards({
  label, mainPrefix, route, accounts, defaultAccounts, onChange, followDefault, claudeModels, onLoadClaudeModels, delegateModels, onLoadDelegateModels,
  fallbackModelList, fallbackModelMap,
}: {
  /** 控件可访问名称前缀（默认路线 / 代理类型名） */
  label: string;
  /** 主类型下拉的可访问名称前缀（如「默认委派」「Plan 」），接「账号类型 / 模型 / 思考强度」 */
  mainPrefix: string;
  route: SubagentRoute;
  accounts: readonly SubagentAccountOption[];
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  onChange: (next: SubagentRoute) => void;
  /** 代理类型的路线：第 1 张卡片的账号类型菜单里多一项「跟随默认」 */
  followDefault?: { note: string; onSelect: () => void };
  claudeModels?: Record<string, ClaudeAccountModels>;
  onLoadClaudeModels?: (accountId: string, refresh: boolean) => void;
  delegateModels?: Record<string, DelegateModelsEntry>;
  onLoadDelegateModels?: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
}) {
  // 换了类型或刚添加的卡片保持展开（卡片按账号类型记 id，换类型等于换了一张）
  const [openHint, setOpenHint] = useState<string[]>([]);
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
  const addable = ACCOUNT_GROUPS.find((g) => !steps.some((st) => st.group === g.group) && accounts.some((a) => a.group === g.group));

  const items: SortableListItem[] = steps.map((step, i) => {
    const asRoute = expandStep(step);
    const name = i === 0 ? mainPrefix : `${label} 备选 ${i} `;
    const rank = i === 0 ? '主类型' : `备选 ${i}`;
    const defAcc = resolveGroupDefaultAccountId(step.group, accounts, defaultAccounts);
    const controls = buildRouteControls({
      route: asRoute,
      defaultAccountId: defAcc,
      onChangeRoute: (next) => patch(i, { group: step.group, model: next.model, effort: next.effort }),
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
      currentRoute: asRoute,
      usedGroups: steps.map((st) => st.group),
      ...(i === 0 && followDefault
        ? { allowFollowDefault: true, followDefaultNote: followDefault.note, onFollowDefault: followDefault.onSelect }
        : {}),
      onSelect: (g) => {
        const sw = switchRouteGroupMain(asRoute, g, resolveGroupDefaultAccountId(g, accounts, defaultAccounts), claudeModels, delegateModels);
        patch(i, { group: g, model: sw.model, effort: sw.effort });
      },
    });
    const summary = formatRouteSummary(asRoute, accounts, defaultAccounts, claudeModels, delegateModels, fallbackModelList, fallbackModelMap);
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
      removable: steps.length > 1,
      removeLabel: `删除${label}的${rank}`,
      content: (
        <div className="cz-sub__card-body">
          <div className="cz-sub__field is-full">
            <span className="cz-sub__field-label">账号类型</span>
            <Pick name={`${name}账号类型`} label={group.label} icon={<BrandIcon kind={group.brand} size={14} />} items={groupItems} minWidth={228} />
          </div>
          <div className="cz-sub__fields">
            <div className={`cz-sub__field${controls.showEffort ? '' : ' is-full'}`}>
              <span className="cz-sub__field-label">模型</span>
              <Pick name={`${name}模型`} label={controls.modelLabel} items={controls.modelItems} onOpen={controls.onOpenModel} />
            </div>
            {controls.showEffort && (
              <div className="cz-sub__field">
                <span className="cz-sub__field-label">思考强度</span>
                <Pick name={`${name}思考强度`} label={controls.effortText} items={controls.effortItems} onOpen={controls.onOpenEffort} effort />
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
      onReorder={(ids) => commit(ids.map((id) => steps.find((st) => st.group === id)!).filter(Boolean))}
      onRemove={(id) => commit(steps.filter((st) => st.group !== id))}
      footer={addable && (
        <button
          type="button"
          className="cz-sub__chain-add"
          onClick={() => {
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

export function Pick({
  name, label, icon, items, onOpen, effort, minWidth = 196,
}: {
  name: string;
  label: string;
  icon?: ReactNode;
  items: MenuEntry[];
  onOpen?: () => void;
  effort?: boolean;
  minWidth?: number;
}) {
  const [at, setAt] = useState<HTMLElement | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`cz-ctx__mode cz-ctx__pick${effort ? ' is-effort' : ''}${at ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={!!at}
        aria-label={`${name}：${label}`}
        title={label}
        onClick={() => {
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
      {at && <Menu anchor={at} items={items} onClose={() => setAt(null)} placement="top" align="end" minWidth={minWidth} />}
    </>
  );
}
