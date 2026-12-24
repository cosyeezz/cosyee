// 右侧上下文面板：已用占比 / 分段条 / 分类明细 / deferred / Skills（范围策略或旧版开关）/ MCP（按服务器开关）/ 子代理 / 压缩。
// 约定：ContextUsage.percent 与 categories[].percent 均按 0–100 解释（22.6 表示 22.6%）。
import { Fragment, memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  BUILTIN_PRICES, compareSkills,
  type AccountEntry, type CachePoint, type CliModelCost, type CompactMark, type ContextMcpServer, type ContextSkill, type ContextUsage, type EvolveSummary, type PriceTable,
  type SessionUsage, type SkillMode, type SubagentCost, type ToolCatalogEntry, type ToolLoadClass, type ToolLoadEntry, type ToolProfileApply, type ToolStats as ToolStatsData, type ToolTokenEntry, type Turn,
} from '@cosyee/shared';
import { Icon, type IconName } from '../icons/Icon';
import { Button } from '../kit/Button';
import { viewportBounds } from '../layout/viewport';
import { useWake } from '../motion/useWake';
import { useHeld } from '../motion/useHeld';
import { reducedMotion } from '../motion/reduced';
import { Subagents, type SubagentsProps } from './Subagents';
import { useRowTip } from './useRowTip';
import { TranslateSection } from './TranslateSection';
import { ContextTrend } from './ContextTrend';
import { UsageSection, type Billing } from './UsageSection';
import { Chevron, Fold, FoldGroupContext, Reveal, useFoldGroupState, type FoldPart, type FoldTone } from './Fold';
import { CountBadge, GhostButton, MeterBar, SettingRow, Switch } from '../panel';
import { EvolveSection } from '../evolve/EvolveSection';
import { SpeechSection } from '../speech/SpeechSection';
import { ToolResultsRow } from './ToolResultsRow';
import { toolInfo } from './toolCatalog';
import { IDLE_COMPACT_DEFAULT, IDLE_COMPACT_MIN_TOKENS_MAX, IDLE_COMPACT_MIN_TOKENS_MIN, isFixedBuiltinTool, isHostBlockedTool, isLockedTool } from '@cosyee/shared';
import { COSYEE_TOOL_PREFIX, isCosyeeTool } from '../../core/reducer/util';
import { useActivitySummary } from '../../core/activitySummary';
import {
  callsOf, COSYEE_MCP_SERVER, DELEGATE_TOOL, delegateAuxItems, groupToolRows, sessionSkillCallCounts, sessionToolCallCounts, skillCallsOf, toolLabel, toolRows, totalCallsOf, totalSkillCallsOf,
  type DelegateAuxItem, type SkillCalls, type ToolCalls, type ToolGroup, type ToolRow,
} from './tools';
import { formatPercent, formatTokens } from './formatTokens';
import { skillBaseName, skillInfo } from './skillCatalog';
import { groupSkillsBySource } from './skillGrouping';
import './ContextPanel.css';

export interface ContextPanelProps {
  onCapabilities?: () => void;
  showClaudeControls?: boolean;
  usage: ContextUsage | null;
  /** 「账号轨迹」小节（这个会话先后由哪些账号执行）；放在用量与花费后面，没有切换过不传 */
  accountTrail?: ReactNode;
  loading: boolean;
  onRefresh: () => void;
  onCompact: () => void;
  /** 当前会话 id */
  sessionId?: string | null;
  /** 点击 skill 芯片或标题栏魔棒图标：跳到自我优化 · Skill 页（带 name 时选中该 skill） */
  onJumpSkill?: (name?: string) => void;
  /** 右键或长按 skill 芯片打开详情预览浮窗 */
  onOpenSkill?: (name: string, el: HTMLElement | null) => void;
  /** 开关 MCP 服务器；不传则只读 */
  onMcpToggle?: (server: string, enabled: boolean) => void;
  /** 正在切换的 MCP 服务器名（切换期间所有 MCP 开关禁用） */
  mcpBusy?: string | null;
  /** 本会话 init 报告的工具名。只读引擎优先使用服务端归一化后的 usage.tools。 */
  tools?: string[];
  /** 启用 / 停用内置工具；不传则只读 */
  onToolToggle?: (name: string, enabled: boolean) => void;
  /** 点击工具名称打开详情预览浮窗 */
  onOpenTool?: (name: string, el: HTMLElement | null) => void;
  /** 缓存命中率走势（SessionMeta.cache）；不传或为空则显示空态 */
  cache?: CachePoint[];
  /** 会话流（上下文走势点开某次请求时，按 tool_use id 找工具摘要与结果大小） */
  turns?: Turn[];
  /** 所有会话的工具累计调用次数（GET /api/tools/stats）；不传或为 null 时只显示本会话的次数 */
  toolStats?: ToolStatsData | null;
  /** 「压缩会话」不可用（例如还没发过消息的新会话、回合进行中） */
  compactDisabled?: boolean;
  /** 设置自动压缩窗口（全局，token 数；null = 恢复默认）；不传则只显示不可改 */
  onCompactWindow?: (window: number | null) => void;
  /** 修改闲置预压缩设置（全局）；不传则控件禁用 */
  onIdleCompact?: (change: { enabled?: boolean; minTokens?: number }) => void;
  /** 收起面板；不传则不显示收起按钮 */
  onCollapse?: () => void;
  /** 压缩记录（SessionMeta.compactions）：花费图上画成虚线，并用于预估下一次请求 */
  compactions?: CompactMark[];
  /** 价格表（GET /api/pricing）；不传用内置表 */
  pricing?: PriceTable;
  /** 子代理花费；还没取到为 null */
  subCosts?: SubagentCost[] | null;
  /** 服务端会话 token 用量快照（GET /api/sessions/:id/usage）；未取到或旧服务端为 null */
  sessionUsage?: SessionUsage | null;
  /** CLI result 报告的按模型花费（SessionMeta.cliCost），用来核对价格表 */
  cliCost?: CliModelCost[];
  /** 会话的模型（请求里没带模型时按它定价） */
  model?: string;
  /** 计费方式，决定用量与花费一节的标题与说明 */
  billing?: Billing;
  /** 「子代理」（智能体下方）；不传则不显示 */
  subagents?: SubagentsProps | null;
  /** 主会话账号列表（用于花费来源的混合计费判断） */
  accounts?: readonly AccountEntry[];
  /** 点花费图的柱子跳到会话流里的这一轮 */
  onJumpTurn?: (turn: number) => void;
  /** 点击花费来源明细里的子代理打开其浮层 */
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
  /** 工具 / 子代理草稿状态与生效操作（底部操作条 + 本会话旧设置横幅按钮） */
  toolDraft?: ToolDraftProps;
  /** 内置能力自我优化设置（摘要、开关切换与打开面板回调） */
  evolve?: {
    summary: EvolveSummary | null;
    onOpen?: () => void;
    onToggle?: (enabled: boolean) => void | Promise<void>;
  };
  /** 「新功能」小节，放在全局设置末尾；没有上下文数据时也显示 */
  featureSection?: ReactNode;
  /** 「虚拟机与网络」小节，放在全局设置最下方；没有上下文数据时也显示 */
  networkSection?: ReactNode;
  /** 本会话的出口与能力（新引擎） */
  enginePanel?: ReactNode;
  /** 引擎不支持旧工具管理时，用它替换「工具」小节的只读列表 */
  resourcePanel?: ReactNode;
  /** 面板处于收起隐藏态：保持 DOM 供收起/展开动画，但跳过重渲染与重计算；展开时立即更新到最新数据 */
  hidden?: boolean;
}

export interface ToolDraftProps {
  /** 面板上有未提交的工具 / 子代理修改 */
  dirty: boolean;
  /** 正在提交 */
  busy?: boolean;
  /** 本次修改包含「放开」方向（重新启用工具或智能体） */
  hasEnable?: boolean;
  /** 待生效的改动项数（提示条标题用；不传时标题不写数字） */
  count?: number;
  /** 改动过的工具名：工具折叠头显示「N 项未生效」，对应芯片加黄色描边 */
  changedTools?: readonly string[];
  /** 点击「仅新会话」或「所有会话立即生效」 */
  onCommit: (apply: ToolProfileApply) => void;
  /** 点击「取消」放弃未提交修改 */
  onCancel: () => void;
  /** 点击横幅「应用到本会话」 */
  onApplySession?: () => void;
}

type SkillDisplayMode = NonNullable<ContextSkill['skillPolicy']>['mode'] | SkillMode;
// 范围策略和旧版开关分别计数；颜色沿用现有三档，不代表 CLI 可见性。
const MODE_INFO = {
  resident: { label: '常驻', icon: 'skill-on', tone: 'on', w: 0 },
  deferred: { label: '按需', icon: 'tool-skill', tone: 'on', w: 1 },
  manual: { label: '仅手动', icon: 'skill-manual', tone: 'user-invocable-only', w: 1 },
  disabled: { label: '禁用', icon: 'skill-off', tone: 'off', w: 2 },
  on: { label: '开', icon: 'skill-on', tone: 'on', w: 0 },
  'user-invocable-only': { label: '手动', icon: 'skill-manual', tone: 'user-invocable-only', w: 1 },
  off: { label: '关', icon: 'skill-off', tone: 'off', w: 2 },
} satisfies Record<SkillDisplayMode, { label: string; icon: IconName; tone: SkillMode; w: FoldPart['w'] }>;
const skillDisplayMode = (skill: ContextSkill) => skill.skillPolicy?.mode ?? skill.mode;

const MCP_STATUS: Record<string, string> = {
  disabled: '已停用',
  pending: '连接中',
  failed: '连接失败',
  'needs-auth': '需登录',
  unknown: '状态未知',
};

/** 插件 skill 去掉前缀显示：anthropic-skills:pdf -> pdf */
const skillLabel = skillBaseName;

/** 分类名 → 颜色变量（局部变量定义在 ContextPanel.css；未识别的归入 other） */
function categoryColor(name: string): string {
  const k = name.trim().toLowerCase();
  if (k.includes('free')) return 'var(--cz-ctx-free)';
  if (k.includes('autocompact') || k.includes('buffer')) return 'var(--cz-ctx-buffer)';
  if (k.includes('mcp') && k.includes('instruction')) return 'var(--cz-ctx-mcp-instr)';
  if (k.includes('mcp')) return 'var(--cz-ctx-mcp-tools)';
  if (k.includes('system tools')) return 'var(--cz-ctx-sys-tools)';
  if (k.includes('system prompt')) return 'var(--cz-ctx-sys-prompt)';
  if (k.includes('message')) return 'var(--cz-ctx-messages)';
  if (k.includes('skill')) return 'var(--cz-ctx-skills)';
  if (k.includes('agent')) return 'var(--cz-ctx-agents)';
  return 'var(--cz-ctx-other)';
}

const isFree = (name: string) => name.toLowerCase().includes('free');

function shallowEqualProps(a: ContextPanelProps, b: ContextPanelProps): boolean {
  if (Object.is(a, b)) return true;
  const keysA = Object.keys(a) as (keyof ContextPanelProps)[];
  const keysB = Object.keys(b) as (keyof ContextPanelProps)[];
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) return false;
  }
  return true;
}

export const ContextPanel = memo(function ContextPanel({
  onCapabilities,
  showClaudeControls = true, usage: liveUsage, loading, onRefresh, onCompact, onJumpSkill, onOpenSkill, onMcpToggle, mcpBusy = null, tools: liveTools, onToolToggle, onOpenTool, cache: liveCache, turns: liveTurns, toolStats = null, compactDisabled = false, onCompactWindow, onIdleCompact, onCollapse,
  compactions: liveCompactions, pricing = BUILTIN_PRICES, subCosts: liveSubCosts = null, sessionUsage: liveSessionUsage = null, cliCost: liveCliCost, model: liveModel, billing = 'api', onJumpTurn, onOpenSubagent, accounts, subagents, toolDraft, evolve, accountTrail, sessionId, featureSection, networkSection, enginePanel, resourcePanel,
}: ContextPanelProps) {
  // 切换会话时新会话的上下文要晚到一点：这期间留着上一份（变淡），不闪成空态，也不从 0 重新滚一遍
  const live = useMemo(
    () =>
      liveUsage
        ? {
            usage: liveUsage, cache: liveCache, turns: liveTurns, tools: liveTools,
            compactions: liveCompactions, subCosts: liveSubCosts, sessionUsage: liveSessionUsage, cliCost: liveCliCost, model: liveModel,
          }
        : null,
    [liveUsage, liveCache, liveTurns, liveTools, liveCompactions, liveSubCosts, liveSessionUsage, liveCliCost, liveModel],
  );
  const held = useHeld(live);
  const usage = held.value?.usage ?? null;
  const { cache, turns, tools, compactions, subCosts, sessionUsage, cliCost, model } = held.value ?? {};
  const stale = held.stale;
  // 右侧各折叠小节同一时间最多展开一个：展开新的自动收起旧的
  const folds = useFoldGroupState();
  const skillsOpen = folds.isOpen('skills');
  const toolsOpen = folds.isOpen('tools');
  const mcpOpen = folds.isOpen('mcp');
  // 点击「用量与花费」里的「主会话」行：把顶部主会话走势滚进视野并短暂高亮
  const overviewRef = useRef<HTMLElement>(null);
  const [overviewFlash, setOverviewFlash] = useState(false);
  const flashTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);
  const focusMainTrend = useCallback(() => {
    const el = overviewRef.current;
    if (!el) return;
    const box = el.closest('.cz-ctx__body');
    const behavior: ScrollBehavior = reducedMotion() ? 'auto' : 'smooth';
    if (box && typeof box.scrollTo === 'function') {
      const padTop = Number.parseFloat(getComputedStyle(box).paddingTop) || 0;
      box.scrollTo({ top: Math.max(0, el.offsetTop - padTop), behavior });
    } else if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior, block: 'start' });
    }
    if (reducedMotion()) return;
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setOverviewFlash(false);
    requestAnimationFrame(() => {
      setOverviewFlash(true);
      flashTimerRef.current = window.setTimeout(() => {
        setOverviewFlash(false);
        flashTimerRef.current = null;
      }, 1200);
    });
  }, []);
  // 数据第一次到达时：数字滚动、条形擦出、走势描出、各块依次出现
  const waking = useWake(!!usage);
  // 流式期间让出主线程；外层已按 running 节流，这里再加一层 useDeferredValue 兜底
  const deferredTurns = useDeferredValue(turns);
  // 每个工具在本会话里的调用次数：以服务端汇总为准（历史懒加载，已加载轮次不全），叠加进行中轮次的本地增量
  const activitySummary = useActivitySummary(sessionId);
  const callCounts = useMemo(() => sessionToolCallCounts(deferredTurns, activitySummary), [deferredTurns, activitySummary]);
  const skillCounts = useMemo(() => sessionSkillCallCounts(deferredTurns, activitySummary), [deferredTurns, activitySummary]);
  const denom = usage ? usageDenom(usage) : 1;
  const breakdownBar = useMemo(
    () => (usage ? <Breakdown usage={usage} denom={denom} /> : null),
    [usage, denom],
  );
  const skills = useMemo(() => [...(usage?.skills ?? [])].sort(compareSkills), [usage?.skills]);
  const skillGroups = useMemo(() => groupSkillsBySource(skills), [skills]);
  const skillStats = useMemo(() => summarizeSkills(skills), [skills]);
  // Skills 头部：本会话 / 所有会话累计的加载次数
  const skillSession = useMemo(
    () => skills.reduce((n, s) => {
      const c = skillCallsOf(skillCounts, s.name);
      return n + c.model + c.user + c.sub;
    }, 0),
    [skills, skillCounts],
  );
  const skillAll = useMemo(
    () => (toolStats?.skills ? skills.reduce((n, s) => n + (totalSkillCallsOf(toolStats.skills, s.name) ?? 0), 0) : null),
    [skills, toolStats?.skills],
  );

  const refreshBtn = (
    <button
      type="button"
      className={`cz-ctx__icon-btn${loading ? ' is-busy' : ''}`}
      onClick={onRefresh}
      disabled={loading}
      title={loading ? '刷新中…' : '刷新'}
      aria-label={loading ? '刷新中' : '刷新上下文'}
    >
      <Icon name="refresh" size={16} />
    </button>
  );

  const collapseBtn = onCollapse && (
    <button type="button" className="cz-ctx__icon-btn" onClick={onCollapse} title="收起上下文栏" aria-label="收起上下文栏">
      <Icon name="panel-collapse" size={18} />
    </button>
  );

  const capabilityButton = onCapabilities && (
    <Button variant="ghost" size="sm" onClick={onCapabilities} disabled={stale} aria-haspopup="dialog">能力管理</Button>
  );
  if (!usage) {
    return (
      <div className="cz-ctx">
        {collapseBtn && (
          <div className="cz-ctx__head">
            <div className="cz-ctx__head-actions">{collapseBtn}</div>
          </div>
        )}
        <div className="cz-ctx__empty">
          <div className="cz-ctx__empty-text">{loading ? '正在读取上下文…' : '暂无上下文数据'}</div>
          <button type="button" className="cz-ctx__btn" onClick={onRefresh} disabled={loading}>
            {loading ? '刷新中…' : '刷新'}
          </button>
          {capabilityButton}
        </div>
        {(featureSection || networkSection) && (
          <div className="cz-ctx__fgroup cz-ctx__fgroup--global cz-ctx__fgroup--alone" role="group" aria-label="全局设置">
            <p className="cz-ctx__fgroup-label" aria-hidden="true">全局设置</p>
            <div className="cz-ctx__prefs">
              {featureSection}
              {networkSection}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Cosyee 自带的 MCP 服务器不在这里列：它的工具（delegate 等）归到「工具」一节，按工具开关
  const servers = (usage.mcpServers ?? []).filter((s) => s.name !== COSYEE_MCP_SERVER);
  // 本会话收到过 init 就用它；非 Claude 引擎服务端 usage.tools 已按真实原生名 + 桥目录对齐，优先取 usage.tools 避免混入旧折叠别名
  const toolsManaged = usage.toolsManaged !== false;
  const resources = toolsManaged ? undefined : resourcePanel;
  const tokensKnown = usage.toolTokensKnown !== false;
  const hasToolState = Object.values(usage.toolCatalog ?? {}).some(t => t.runtime || t.sessionDisabled !== undefined);
  const activeInitTools = !tokensKnown || hasToolState
    ? (usage.tools?.length ? usage.tools : tools)
    : toolsManaged ? (tools?.length ? tools : usage.tools) : (usage.tools ?? tools);
  const toolList = toolRows(activeInitTools, usage.disabledTools, toolsManaged);
  const toolTok = toolTokenSummary(usage);
  const toolTokOf = new Map((usage.toolTokens ?? []).map((t) => [t.name, t]));
  const liveDisabledSet = new Set(usage.liveDisabled ?? []);
  const bootToolSet = usage.bootTools ? new Set(usage.bootTools) : null;
  const runningToolSet = new Set(usage.runningTools ?? []);
  const toolGroups = usage.toolLoad ? groupToolRows(toolList, usage.toolLoad) : null;
  // Cosyee 自带工具（mcp__cosyee__*）挂在 cosyee 这台 MCP 服务器下：定义原文与 token 从那里取
  const cosyeeDefs = new Map<string, ContextMcpServer['tools'][number]>(
    (usage.mcpServers ?? [])
      .find((s) => s.name === COSYEE_MCP_SERVER)
      ?.tools.map((t) => [`${COSYEE_TOOL_PREFIX}${t.name}`, t]) ?? [],
  );
  const delegateRow = toolList.find((t) => t.name === DELEGATE_TOOL);
  const delegateAux = delegateRow
    ? delegateAuxItems({
        initTools: activeInitTools,
        cosyeeTools: cosyeeDefs,
        mcpTools: usage.mcpTools,
        toolTokens: toolTokOf,
        toolLoad: usage.toolLoad,
        delegateEnabled: delegateRow.enabled,
      })
    : [];
  const sessionCalls = toolList.reduce((n, t) => {
    const c = callsOf(callCounts, t.name);
    return n + c.main + c.sub;
  }, 0);
  const allCounts = toolStats?.counts;
  const allCalls = allCounts ? toolList.reduce((n, t) => n + totalCallsOf(allCounts, t.name), 0) : null;
  const offCount = toolList.filter((t) => !t.enabled).length;
  const changedTools = toolsManaged && toolDraft?.dirty ? toolDraft.changedTools : undefined;
  const pendingTools = new Set(changedTools ?? []);

  return (
    <FoldGroupContext.Provider value={folds}>
    <div className={`cz-ctx${loading ? ' is-loading' : ''}${waking ? ' is-waking' : ''}${stale ? ' is-stale' : ''}`} aria-busy={stale || undefined}>
      <div className="cz-ctx__body">
        {(usage.profileStale || subagents?.state.sessionStale) && (
          <div className="cz-ctx__stale-banner" role="status">
            <span className="cz-ctx__stale-text">本会话仍使用修改前的设置</span>
            {toolDraft?.onApplySession && (
              <button
                type="button"
                className="cz-ctx__confirm-btn is-accent"
                disabled={toolDraft.busy}
                onClick={toolDraft.onApplySession}
              >
                应用到本会话
              </button>
            )}
          </div>
        )}
        {/* 上下文与缓存：标题 + 刷新/收起、ContextTrend（当前上下文大数字 + 可展开占比条 + 缓存命中折线 + 上下文堆叠柱） */}
        <section
          ref={overviewRef}
          className={`cz-ctx__section cz-ctx__section--first cz-ctx__overview-sec${overviewFlash ? ' is-flash' : ''}`}
          aria-label="上下文与缓存"
        >
          <div className="cz-ctx__sec-top">
            <h3 className="cz-ctx__sub">上下文与缓存</h3>
            <div className="cz-ctx__head-actions">
              {refreshBtn}
              {collapseBtn}
            </div>
          </div>

          <ContextTrend
            used={usage.usedTokens}
            window={usage.totalTokens}
            percent={usage.percent}
            points={cache}
            turns={deferredTurns}
            compactions={compactions}
            intro={waking}
            bar={showClaudeControls ? breakdownBar : null}
          />
        </section>

        {/* 用量与花费：总花费与总处理量、每轮花费柱状图与主会话 / 子代理层级 */}
        <UsageSection
          snapshot={sessionUsage}
          points={cache}
          turns={deferredTurns}
          compactions={compactions}
          subs={subCosts}
          table={pricing}
          fallbackModel={model}
          cliCost={cliCost}
          billing={billing}
          subagents={subagents?.state.config}
          subagentAccounts={subagents?.state.accounts}
          accounts={accounts}
          intro={waking}
          onJumpTurn={onJumpTurn}
          onOpenSubagent={onOpenSubagent}
          onFocusMainTrend={focusMainTrend}
        />

        {accountTrail}

        {/* 本会话：Skills / 工具 / MCP */}
        <div className="cz-ctx__fgroup cz-ctx__fgroup--session" role="group" aria-label="本会话">
          <div className="cz-ctx__session-label">
            <p className="cz-ctx__fgroup-label" aria-hidden="true">本会话</p>
            {capabilityButton}
          </div>
          {enginePanel}
          {/* 可展开：Skills（只展示；按来源分组，组内 开 → 手动 → 关；点芯片或标题栏魔棒跳到自我优化 · Skill 页） */}
          <Fold
            title="Skills"
            icon="tool-skill"
            count={skills.length}
            empty="无"
            extra={skillsOpen ? undefined : skillStats.summary}
            meter={skillStats.parts}
            action={onJumpSkill ? (
              <button
                type="button"
                className="cz-ctx__icon-btn cz-ctx__foldbar-jump"
                title="在自我优化中管理 Skills"
                aria-label="在自我优化中管理 Skills"
                onClick={() => onJumpSkill()}
              >
                <Icon name="wand" size={14} />
              </button>
            ) : undefined}
            open={skillsOpen}
            onToggle={() => folds.toggle('skills')}
            className="cz-ctx__section--skills"
          >
            <SkillStats
              stats={skillStats}
              session={skillSession}
              all={skillAll}
              sessions={toolStats?.sessions ?? 0}
            />
            <div className="cz-ctx__tgroups cz-ctx__sgroups">
              {skillGroups.map((g) => (
                <SkillGroupSection key={g.key} groupKey={g.key} label={g.label} skills={g.items}>
                  {g.items.map((s) => (
                    <SkillChip
                      key={s.name}
                      skill={s}
                      calls={skillCallsOf(skillCounts, s.name)}
                      total={totalSkillCallsOf(toolStats?.skills, s.name)}
                      onJump={onJumpSkill}
                      onOpen={onOpenSkill}
                    />
                  ))}
                </SkillGroupSection>
              ))}
            </div>
          </Fold>

          {/* 可展开：内置工具（头部大数字 + 占比条；按常驻 / 懒加载 / 无标签分组的芯片流；停用名单全局保存） */}
          <Fold
            title={resources ? '工具与 Skill' : '工具'}
            icon="tool-bash"
            count={resources ? toolList.length || undefined : toolList.length}
            empty={toolsManaged ? undefined : "该引擎不支持工具管理"}
            extra={pendingTools.size > 0 ? `${pendingTools.size} 项未生效` : !toolsOpen && offCount > 0 ? `${offCount} 已停用` : undefined}
            tone={pendingTools.size > 0 ? 'warn' : undefined}
            meter={[{ n: toolList.length - offCount, w: 0 }, { n: offCount, w: 2 }]}
            open={toolsOpen}
            onToggle={() => folds.toggle('tools')}
            className="cz-ctx__section--tools"
          >
            {resources}
            {!toolsManaged && !resources && (
              <>
                <div className="cz-ctx__thero-top">
                  <span className="cz-ctx__thero-num">{toolList.length}</span>
                  <span className="cz-ctx__thero-sub">个工具</span>
                </div>
                <div className="cz-ctx__tchips cz-ctx__tchips--flat">
                  {toolList.map(t => <ReadOnlyTool key={t.name} name={t.name} />)}
                </div>
              </>
            )}
            {toolsManaged && <ToolStats
              total={toolList.length}
              off={offCount}
              tokens={toolTok}
              tokensKnown={tokensKnown}
              session={sessionCalls}
              all={allCalls}
              sessions={toolStats?.sessions ?? 0}
            />}
            {toolsManaged && usage.toolGateAlert && (
              <p className="cz-ctx__note cz-ctx__note--alert" role="alert">{usage.toolGateAlert}</p>
            )}
            {toolsManaged && usage.resetPending && (
              <p className="cz-ctx__note cz-ctx__note--pending" role="status">部分修改将在下次压缩后重建会话时生效</p>
            )}
            {toolsManaged && (toolGroups ? (
              <div className="cz-ctx__tgroups">
                {toolGroups.map((g) => (
                  <ToolGroupSection
                    key={g.load}
                    group={g}
                    toolLoad={usage.toolLoad}
                    toolCatalog={usage.toolCatalog}
                    toolTokOf={toolTokOf}
                    tokensKnown={tokensKnown}
                    liveDisabledSet={liveDisabledSet}
                    bootToolSet={bootToolSet}
                    runningToolSet={runningToolSet}
                    cosyeeDefs={cosyeeDefs}
                    delegateAux={delegateAux}
                    callCounts={callCounts}
                    allCounts={allCounts}
                    pendingTools={pendingTools}
                    onToggle={onToolToggle}
                    onOpen={onOpenTool}
                  />
                ))}
              </div>
            ) : (
              <div className="cz-ctx__tchips cz-ctx__tchips--flat">
                {toolList.map((t) => (
                  <ToolItem
                    key={t.name}
                    tool={t}
                    calls={callsOf(callCounts, t.name)}
                    total={allCounts ? totalCallsOf(allCounts, t.name) : null}
                    tokens={toolTokOf.get(t.name)}
                    tokensKnown={tokensKnown}
                    loadEntry={usage.toolLoad?.[t.name]}
                    catalogEntry={usage.toolCatalog?.[t.name]}
                    liveBlocked={liveDisabledSet.has(t.name)}
                    bootLoaded={bootToolSet ? bootToolSet.has(t.name) : undefined}
                    running={runningToolSet.has(t.name)}
                    def={cosyeeDefs.get(t.name)}
                    auxTools={t.name === DELEGATE_TOOL ? delegateAux : undefined}
                    pending={pendingTools.has(t.name)}
                    onToggle={onToolToggle}
                    onOpen={onOpenTool}
                  />
                ))}
              </div>
            ))}
          </Fold>

          {/* 可展开：MCP（按服务器开关，点名字展开工具） */}
          {(showClaudeControls || servers.length > 0) && <Collapsible
            title="MCP"
            icon="tool-mcp"
            count={servers.length}
            empty="未配置"
            tone={
              servers.some((s) => s.status === 'failed' || s.status === 'needs-auth')
                ? 'warn'
                : servers.some((s) => s.status === 'connected')
                  ? 'on'
                  : 'off'
            }
            extra={`${servers.filter((s) => s.status === 'connected').length} 已连接`}
            open={mcpOpen}
            onToggle={() => folds.toggle('mcp')}
          >
            {servers.map((s) => (
              <McpRow key={s.name} server={s} busy={mcpBusy} onToggle={showClaudeControls ? onMcpToggle : undefined} />
            ))}
          </Collapsible>}

        </div>

        {/* 全局设置：对所有会话生效 */}
        <div className="cz-ctx__fgroup cz-ctx__fgroup--global" role="group" aria-label="全局设置">
          <p className="cz-ctx__fgroup-label" aria-hidden="true" title="对所有会话生效；派发子代理时点名的模型优先">全局设置</p>
          <div className="cz-ctx__prefs">
            {subagents && <Subagents {...subagents} fallbackDisabledAgents={subagents.fallbackDisabledAgents ?? usage.disabledAgents} />}

            {/* 可展开：选中翻译的专用子代理（全局，不随会话变） */}
            {subagents && <TranslateSection sub={subagents} />}

            {/* 可展开：语音服务、朗读与识别设置（全局，不随会话变） */}
            <SpeechSection />

            {/* 工具返回太长时截短（全局，不随会话变） */}
            <ToolResultsRow />

            {/* 可展开：内置能力自我优化（全局，不随会话变） */}
            <EvolveSection
              summary={evolve?.summary ?? null}
              onOpen={evolve?.onOpen}
              onToggle={evolve?.onToggle}
            />
            {featureSection}
            {networkSection}
          </div>
        </div>

        {/* 待生效的工具 / 子代理修改：浮起的警示卡片，粘在滚动区可视底边，盖在列表上方 */}
        {toolDraft?.dirty && (
          <div className="cz-ctx__draft" role="region" aria-label="待生效的工具与子代理设置">
            <p className="cz-ctx__draft-title" aria-live="polite">
              <Icon name="alert" size={14} className="cz-ctx__draft-icon" />
              <span>
                {toolDraft.count ? <><b className="cz-ctx__draft-n">{toolDraft.count}</b> 项修改未生效</> : "修改未生效"}
              </span>
            </p>
            <p className="cz-ctx__draft-hint">
              仅新会话：已开的会话不变。仅本会话 / 所有会话：马上拦截调用，下次压缩后释放占用。
              {toolDraft.hasEnable && "重新启用的工具，要等会话下次压缩重建后才生效。"}
            </p>
            <div className="cz-ctx__draft-acts">
              <GhostButton
                className="cz-ctx__draft-btn"
                disabled={toolDraft.busy}
                title="只对之后新开的会话生效，已开的会话保持原设置"
                onClick={() => toolDraft.onCommit("new")}
              >
                仅新会话
              </GhostButton>
              {sessionId && (
                <GhostButton
                  className="cz-ctx__draft-btn"
                  disabled={toolDraft.busy}
                  title="只对当前会话立即生效，其他已开的会话保持不变"
                  onClick={() => toolDraft.onCommit("session")}
                >
                  仅本会话
                </GhostButton>
              )}
              <GhostButton
                className="cz-ctx__draft-btn is-primary"
                disabled={toolDraft.busy}
                title="所有会话立即拦截调用，下次压缩后释放占用"
                onClick={() => toolDraft.onCommit("live")}
              >
                所有会话立即生效
              </GhostButton>
              <GhostButton
                className="cz-ctx__draft-btn is-quiet"
                disabled={toolDraft.busy}
                onClick={toolDraft.onCancel}
              >
                放弃修改
              </GhostButton>
            </div>
          </div>
        )}
      </div>

      {/* 底部：自动压缩 */}
      <div className="cz-ctx__foot">
        {showClaudeControls && <IdleCompactRow
          value={usage.idleCompact ?? IDLE_COMPACT_DEFAULT}
          onChange={onIdleCompact}
        />}
        {showClaudeControls && <CompactWindowRow
          until={usage.untilAutocompact}
          value={usage.compactWindow ?? null}
          threshold={usage.autoCompactThreshold}
          onChange={onCompactWindow}
        />}
        <GhostButton className="cz-ctx__btn cz-ctx__btn--block" onClick={onCompact} disabled={compactDisabled}>
          <Icon name="compact" size={14} />
          <span>压缩会话</span>
        </GhostButton>
      </div>
    </div>
    </FoldGroupContext.Provider>
  );
}, (prev, next) => (prev.hidden && next.hidden ? true : shallowEqualProps(prev, next)));

/** 分段条的分母：通常是总量；若分类合计超过总量（数据不一致）就按合计，避免条溢出 */
export function usageDenom(usage: ContextUsage): number {
  const catSum = usage.categories.reduce((s, c) => s + Math.max(0, c.tokens), 0);
  return Math.max(usage.totalTokens, catSum, 1);
}

/** 上下文占用的分段条（上下文栏、收起后的图表浮层与子代理统计区共用）：hot 是被指着的那一类，条上只亮这一段 */
export function UsageBar(props:
  | { usage: ContextUsage; denom: number; hot: string | null; onHot: (name: string | null) => void; segments?: undefined; ariaLabel?: undefined }
  | { segments: readonly { key: string; label: string; tokens: number; color: string }[]; denom: number; hot: string | null; onHot: (name: string | null) => void; ariaLabel: string; usage?: undefined },
) {
  const { denom, hot, onHot } = props;
  const items = props.usage
    ? props.usage.categories.filter((c) => c.tokens > 0).map((c) => ({ key: c.name, label: c.name, tokens: c.tokens, color: categoryColor(c.name) }))
    : props.segments.filter((s) => s.tokens > 0);
  const label = props.usage ? `已用 ${formatPercent(props.usage.percent)}` : props.ariaLabel;
  return (
    <MeterBar
      segments={items.map((c) => ({
        key: c.key,
        pct: (c.tokens / denom) * 100,
        color: c.color,
        title: `${c.label}：${formatTokens(c.tokens)}`,
      }))}
      hot={hot}
      onHot={onHot}
      ariaLabel={label}
    />
  );
}

type BreakdownItem =
  | { kind: 'cat'; cat: ContextUsage['categories'][number] }
  | { kind: 'deferred'; name: string; tokens: number };

const isTailCategory = (name: string) => {
  const k = name.trim().toLowerCase();
  return k.includes('autocompact') || k.includes('buffer') || k.includes('free');
};

/**
 * 将延迟加载项并入分类列表：
 * - 名字形如「X (deferred)」且存在对应「X」行时，紧跟在「X」正下方；
 * - 找不到对应行的，放在 Autocompact buffer / Free space 之前。
 */
function mergeDeferredCategories(
  categories: readonly ContextUsage['categories'][number][],
  deferred: readonly ContextUsage['deferred'][number][],
): BreakdownItem[] {
  if (deferred.length === 0) return categories.map((cat) => ({ kind: 'cat', cat }));
  const catKeys = new Set(categories.map((c) => c.name.trim().toLowerCase()));
  const attached = new Map<string, ContextUsage['deferred'][number][]>();
  const unmatched: ContextUsage['deferred'][number][] = [];

  for (const d of deferred) {
    const m = /^(.+?)\s*\(deferred\)\s*$/i.exec(d.name.trim());
    const base = m?.[1]?.trim().toLowerCase();
    if (base && catKeys.has(base)) {
      const list = attached.get(base);
      if (list) list.push(d);
      else attached.set(base, [d]);
    } else {
      unmatched.push(d);
    }
  }

  const out: BreakdownItem[] = [];
  let insertedUnmatched = false;
  for (const cat of categories) {
    if (!insertedUnmatched && unmatched.length > 0 && isTailCategory(cat.name)) {
      for (const d of unmatched) out.push({ kind: 'deferred', name: d.name, tokens: d.tokens });
      insertedUnmatched = true;
    }
    out.push({ kind: 'cat', cat });
    const followers = attached.get(cat.name.trim().toLowerCase());
    if (followers) {
      for (const d of followers) out.push({ kind: 'deferred', name: d.name, tokens: d.tokens });
    }
  }
  if (!insertedUnmatched && unmatched.length > 0) {
    for (const d of unmatched) out.push({ kind: 'deferred', name: d.name, tokens: d.tokens });
  }
  return out;
}

/** 分段条 + 分类明细（含延迟加载项）：指着某一类时，条上只亮这一段（反过来也一样） */
const BREAKDOWN_KEY = 'cz-ctx-breakdown';

/** 构成列表默认收起；展开状态记在本机 */
function readBreakdownOpen(): boolean {
  try {
    return localStorage.getItem(BREAKDOWN_KEY) === 'open';
  } catch {
    return false;
  }
}

function writeBreakdownOpen(open: boolean) {
  try {
    localStorage.setItem(BREAKDOWN_KEY, open ? 'open' : 'closed');
  } catch {
    // 存储不可用时只是不记住展开状态
  }
}

function Breakdown({ usage, denom }: { usage: ContextUsage; denom: number }) {
  const [hot, setHot] = useState<string | null>(null);
  const items = useMemo(
    () => mergeDeferredCategories(usage.categories, usage.deferred),
    [usage.categories, usage.deferred],
  );
  const [open, setOpen] = useState(readBreakdownOpen);
  const listId = useId();
  const toggle = () => {
    setOpen((v) => {
      writeBreakdownOpen(!v);
      return !v;
    });
  };
  return (
    <>
      <button
        type="button"
        className="cz-ctx__bar-toggle"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={open ? '收起上下文构成' : '展开上下文构成'}
        onClick={toggle}
      >
        <UsageBar usage={usage} denom={denom} hot={hot} onHot={setHot} />
      </button>
      <Reveal open={open} id={listId}>
      <ul className="cz-ctx__list cz-ctx__list--cats">
        {items.map((it) =>
          it.kind === 'cat' ? (
            <CategoryRow key={it.cat.name} cat={it.cat} denom={denom} hot={it.cat.name === hot} onHot={setHot} />
          ) : (
            <CategoryRow key={`def:${it.name}`} cat={{ name: it.name, tokens: it.tokens, percent: null }} denom={denom} hot={false} deferred />
          ),
        )}
      </ul>
      </Reveal>
    </>
  );
}

/** 与服务端 COMPACT_WINDOW_MIN / MAX 一致（单位 k token） */
const WINDOW_MIN_K = 50;
const WINDOW_MAX_K = 1000;

/** 输入框内容 → token 数：空 = 恢复默认（null）；接受「150」「150k」「1m」；不合法返回 undefined */
export function parseCompactWindow(text: string): number | null | undefined {
  const t = text.trim().toLowerCase().replace(/,/g, '');
  if (!t) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/.exec(t);
  if (!m) return undefined;
  const k = Number(m[1]) * (m[2] === 'm' ? 1000 : 1);
  if (!Number.isFinite(k) || k < WINDOW_MIN_K || k > WINDOW_MAX_K) return undefined;
  return Math.round(k * 1000);
}

/** 底部一行：距自动压缩还剩多少 + 自动压缩窗口（点开就地编辑，单位 k token） */
function CompactWindowRow({
  until, value, threshold, onChange,
}: {
  until: number | null;
  /** Cosyee 设置的窗口；null = 不覆盖 */
  value: number | null;
  /** CLI 报告的触发点 */
  threshold?: number;
  onChange?: (window: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const finish = (w: number | null) => {
    setEditing(false);
    if (w !== value) onChange?.(w);
  };
  const commit = () => {
    const w = parseCompactWindow(text);
    if (w === undefined) setInvalid(true);
    else finish(w);
  };

  if (editing) {
    return (
      <div className="cz-ctx__cw-edit">
        <div className="cz-ctx__cw-line">
          <span className="cz-ctx__cw-field">
            <label className="cz-ctx__cw-label" htmlFor="cz-ctx-cw">压缩窗口</label>
            <input
              id="cz-ctx-cw"
              ref={inputRef}
              className={`cz-ctx__cw-input${invalid ? ' is-invalid' : ''}`}
              inputMode="numeric"
              placeholder="默认"
              value={text}
              aria-invalid={invalid || undefined}
              onChange={(e) => {
                setText(e.target.value);
                setInvalid(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditing(false);
                }
              }}
            />
            <span className="cz-ctx__cw-unit">k</span>
          </span>
          <span className="cz-ctx__cw-acts">
            <GhostButton className="cz-ctx__link" onClick={() => finish(null)} disabled={value === null} title="不覆盖，窗口与自动压缩开关都沿用 ~/.claude/settings.json 或 CLI 默认">
              默认
            </GhostButton>
            <GhostButton className="cz-ctx__link" onClick={() => setEditing(false)}>取消</GhostButton>
            <GhostButton className="cz-ctx__link is-primary" onClick={commit}>保存</GhostButton>
          </span>
        </div>
        <p className={`cz-ctx__note${invalid ? ' is-error' : ''}`}>
          {invalid
            ? `需在 ${WINDOW_MIN_K}–${WINDOW_MAX_K}k 之间（留空 = 默认）`
            : '保存后自动开启自动压缩，上下文达到「窗口 − 约 33k」时触发。对所有会话生效，运行中的会话立即生效。'}
        </p>
      </div>
    );
  }

  const tip = [
    '自动压缩窗口：上下文达到「窗口 − 约 33k」时自动压缩',
    threshold !== undefined && `当前触发点 ${formatTokens(threshold)}`,
    value === null && '未覆盖，沿用 ~/.claude/settings.json 或 CLI 默认',
    value === null && until === null && '设置窗口会同时开启自动压缩',
    onChange && '点击修改（对所有会话生效）',
  ].filter(Boolean).join('\n');
  return (
    <SettingRow
      className="cz-ctx__cw-row"
      labelClassName="cz-ctx__autocompact"
      label={until !== null ? `距自动压缩还剩 ${formatTokens(until)}` : '自动压缩未开启'}
    >
      <GhostButton
        className="cz-ctx__link cz-ctx__cw-chip"
        title={tip}
        disabled={!onChange}
        onClick={() => {
          setText(value ? String(Math.round(value / 1000)) : '');
          setInvalid(false);
          setEditing(true);
        }}
      >
        <span>窗口 {value ? formatTokens(value) : '默认'}</span>
        {onChange && <Icon name="pencil" size={12} />}
      </GhostButton>
    </SettingRow>
  );
}

/** 与 shared 的 IDLE_COMPACT_MIN_TOKENS_MIN / MAX 一致（单位 k token） */
const IDLE_MIN_K = IDLE_COMPACT_MIN_TOKENS_MIN / 1000;
const IDLE_MAX_K = IDLE_COMPACT_MIN_TOKENS_MAX / 1000;

/** 输入框内容 → token 数：接受「50」「50k」「1m」；空或不合法返回 undefined */
export function parseIdleCompactTokens(text: string): number | undefined {
  const t = text.trim().toLowerCase().replace(/,/g, '');
  const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/.exec(t);
  if (!m) return undefined;
  const k = Number(m[1]) * (m[2] === 'm' ? 1000 : 1);
  if (!Number.isFinite(k) || k < IDLE_MIN_K || k > IDLE_MAX_K) return undefined;
  return Math.round(k * 1000);
}

const IDLE_COMPACT_TIP =
  '会话停下约 50 分钟、提示缓存即将过期时，若上下文超过阈值，请模型判断原任务是否还会继续；会继续就整理要点（必要时写入文件）后压缩，之后再回复不必为整段上下文重付无缓存费用。仅对 1 小时缓存的会话生效，对所有会话生效。';

/** 底部一行：闲置预压缩（阈值芯片点开就地编辑，单位 k token）+ 开关 */
function IdleCompactRow({
  value, onChange,
}: {
  value: { enabled: boolean; minTokens: number };
  onChange?: (change: { enabled?: boolean; minTokens?: number }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    const n = parseIdleCompactTokens(text);
    if (n === undefined) {
      setInvalid(true);
      return;
    }
    setEditing(false);
    if (n !== value.minTokens) onChange?.({ minTokens: n });
  };

  return (
    <div className="cz-ctx__idle">
      <SettingRow className="cz-ctx__cw-row" labelClassName="cz-ctx__autocompact" label={<span title={IDLE_COMPACT_TIP}>闲置预压缩</span>}>
        <span className="cz-ctx__idle-ctl">
          {editing ? (
            <span className="cz-ctx__cw-field">
              <span className="cz-ctx__cw-unit">≥</span>
              <input
                ref={inputRef}
                className={`cz-ctx__cw-input${invalid ? ' is-invalid' : ''}`}
                aria-label="闲置预压缩阈值"
                inputMode="numeric"
                value={text}
                aria-invalid={invalid || undefined}
                onChange={(e) => {
                  setText(e.target.value);
                  setInvalid(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditing(false);
                    setInvalid(false);
                  }
                }}
              />
              <span className="cz-ctx__cw-unit">k</span>
            </span>
          ) : (
            <GhostButton
              className="cz-ctx__link cz-ctx__idle-chip"
              title={IDLE_COMPACT_TIP}
              disabled={!onChange || !value.enabled}
              onClick={() => {
                setText(String(Math.round(value.minTokens / 1000)));
                setInvalid(false);
                setEditing(true);
              }}
            >
              <span>≥ {Math.round(value.minTokens / 1000)}k</span>
              {onChange && value.enabled && <Icon name="pencil" size={12} />}
            </GhostButton>
          )}
          <Switch
            on={value.enabled}
            label="闲置预压缩"
            title={IDLE_COMPACT_TIP}
            disabled={!onChange}
            onChange={() => onChange?.({ enabled: !value.enabled })}
          />
        </span>
      </SettingRow>
      {editing && invalid && <p className="cz-ctx__note is-error">{`需在 ${IDLE_MIN_K}–${IDLE_MAX_K}k 之间`}</p>}
    </div>
  );
}

function summarizeSkills(skills: readonly ContextSkill[]) {
  const counts = new Map<SkillDisplayMode, number>();
  let tok = 0;
  let unknown = 0;
  for (const skill of skills) {
    const mode = skillDisplayMode(skill);
    counts.set(mode, (counts.get(mode) ?? 0) + 1);
    if (skill.tokens == null) unknown++;
    else tok += skill.tokens;
  }
  const parts = (Object.keys(MODE_INFO) as SkillDisplayMode[])
    .filter((mode) => counts.has(mode))
    .map((mode) => ({ mode, n: counts.get(mode)!, ...MODE_INFO[mode] }));
  const summary = parts.filter(({ mode }) => mode !== 'off').map(({ n, label }) => `${n} ${label}`).join(' · ');
  const meterLabel = parts.map(({ n, label }) => `${label} ${n} 个`).join('，');
  const headline = parts[0] && parts[0].mode !== 'off' ? `${parts[0].n} 个${parts[0].label}` : '全部关闭';
  return { total: skills.length, parts, summary: summary || '全部关闭', meterLabel, headline, tok, unknown };
}

function SkillStats({
  stats, session, all, sessions,
}: {
  stats: ReturnType<typeof summarizeSkills>;
  session: number;
  /** 所有会话累计；取不到为 null */
  all: number | null;
  sessions: number;
}) {
  const { total, parts, headline, meterLabel, tok, unknown } = stats;
  const groups: ReactNode[][] = [[], []];
  if (total > 0) {
    groups[0].push(
      <span key="t" title="Skill 清单中已观测的 Token 合计，未知项不计入。观测值可能来自策略变更前。">
        {unknown === total ? '上下文占用未知' : <>已观测 <b>{formatTokens(tok)}</b> token{unknown > 0 && ` · ${unknown} 项未知`}</>}
      </span>,
    );
  }
  groups[1].push(
    <span key="s" title="本会话（含历史与子智能体）加载 skill 的总次数">
      本会话 <b>{session}</b> 次
    </span>,
  );
  if (all !== null) {
    groups[1].push(
      <span key="a" title={`所有会话（${sessions} 个，含子智能体）加载 skill 的总次数；已删除的会话不计`}>
        累计 <b>{formatCount(all)}</b> 次
      </span>,
    );
  }
  return (
    <div className="cz-ctx__thero cz-ctx__shero">
      <div className="cz-ctx__thero-top">
        <span className="cz-ctx__thero-num">{total}</span>
        <span className="cz-ctx__thero-sub">
          个 Skill{total > 0 && <> · <em>{headline}</em></>}
        </span>
      </div>
      {total > 0 && (
        <div
          className="cz-ctx__tmeter cz-ctx__smeter"
          role="img"
          aria-label={meterLabel}
          title={meterLabel}
        >
          {parts.map(({ mode, n, w }) => (
            <span key={mode} className={`cz-ctx__tmeter-seg${w === 1 ? ' is-lazy' : w === 2 ? ' is-off' : ''}`} style={{ flexGrow: n }} />
          ))}
        </div>
      )}
      <p className="cz-ctx__tool-stats">
        {groups.map((grp, g) => grp.length > 0 && (
          <span key={g} className="cz-ctx__tool-stats-grp">
            {grp.map((p, i) => (
              <Fragment key={i}>
                {i > 0 && <span className="cz-ctx__tool-stats-sep" aria-hidden="true">·</span>}
                {p}
              </Fragment>
            ))}
          </span>
        ))}
      </p>
    </div>
  );
}

/** Skills 的来源分组（内置 / 各插件 / 项目 / 自装）：一行小号标签 + 芯片流 */
function SkillGroupSection({ groupKey, label, skills, children }: { groupKey: string; label: string; skills: readonly ContextSkill[]; children: ReactNode }) {
  return (
    <div className="cz-ctx__tgrp is-open" data-skill-group={groupKey}>
      <div className="cz-ctx__tgrp-head">
        <span className="cz-ctx__tgrp-title">{label}</span>
        <span className="cz-ctx__tgrp-sep" aria-hidden="true">·</span>
        <span className="cz-ctx__tgrp-tok">{skills.length}</span>
      </div>
      <div className="cz-ctx__tchips">{children}</div>
    </div>
  );
}

/**
 * Skill 芯片（只展示）：开 = 薄玻璃 + 绿点，手动 = 薄玻璃 + 琥珀空心圈，关 = 虚线淡字。
 * 点击跳到自我优化 · Skill 页并选中；右键或触屏长按打开详情预览。
 */
function SkillChip({
  skill, calls, total, onJump, onOpen,
}: {
  skill: ContextSkill;
  /** 本会话的加载次数 */
  calls: SkillCalls;
  /** 所有会话累计；取不到为 null */
  total: number | null;
  onJump?: (name: string) => void;
  onOpen?: (name: string, el: HTMLElement | null) => void;
}) {
  // 只显示去掉前缀的短名（cosyee:browser → browser）；来源由所在分组的组名表明
  const label = skillLabel(skill.name);
  const cur = MODE_INFO[skillDisplayMode(skill)];
  const tip = useSkillTip<HTMLButtonElement>(skill, label, calls, total);
  const press = useLongPress((el) => {
    tip.hide();
    onOpen?.(skill.name, el);
  }, !!onOpen);
  const modeClass = cur.tone === 'on' ? 'is-on' : cur.tone === 'off' ? 'is-off' : 'is-on is-manual';

  const name = (
    <span className="cz-ctx__tchip-name cz-ctx__row-label">
      {label}
    </span>
  );
  const dot = cur.tone !== 'off' && <span className="cz-ctx__tchip-dot" aria-hidden="true" />;
  const fresh = skill.isNew && (
    <span className="cz-ctx__schip-new" title="新出现的 skill；设置一次后不再标记">
      新
    </span>
  );

  return (
    <>
      <button
        ref={tip.ref}
        type="button"
        data-skill={skill.name}
        className={`cz-ctx__tchip cz-ctx__skill cz-ctx__schip cz-spot ${modeClass}`}
        aria-label={`${label}：当前「${cur.label}」${onJump ? '，点击在自我优化中打开' : ''}`}
        disabled={!onJump && !onOpen}
        onClick={() => {
          if (press.consumeClick()) return;
          tip.hide();
          onJump?.(skill.name);
        }}
        onContextMenu={(e) => {
          if (!onOpen) return;
          e.preventDefault();
          if (press.onContextMenu(e.currentTarget)) return;
          tip.hide();
          onOpen(skill.name, e.currentTarget);
        }}
        {...press.handlers}
        {...tip.handlers}
      >
        {dot}
        {name}
        {fresh}
      </button>
      {tip.node}
    </>
  );
}

/** MCP 状态的中文说明（悬浮提示） */
const MCP_STATUS_HINT: Record<string, string> = {
  connected: '已连接，工具可用。',
  disabled: '已停用：工具不会发给模型。',
  pending: '正在连接，稍后会自动刷新。',
  failed: '连接失败：检查服务器命令 / 地址，或在终端运行 /mcp 查看原因。',
  'needs-auth': '需要登录授权：在终端运行 /mcp 完成登录后才能使用。',
  unknown: '读不到 MCP 状态，刷新后再试。',
};

function McpRow({
  server,
  busy,
  onToggle,
}: {
  server: ContextMcpServer;
  busy: string | null;
  onToggle?: (server: string, enabled: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const enabled = server.status !== 'disabled';
  const switching = busy === server.name;
  const badge = switching ? '切换中' : MCP_STATUS[server.status];
  const canToggle = !!onToggle && server.status !== 'unknown' && busy === null;
  const hasTools = server.tools.length > 0;
  const tip = useRowTip<HTMLDivElement>(() => (
    <>
      <div className='cz-ctx__tip-name'>
        {server.name}
        <span className='cz-ctx__tip-full'>MCP 服务器</span>
      </div>
      <div className='cz-ctx__tip-purpose'>
        {hasTools ? `提供 ${server.tools.length} 个工具，定义合计占 ${formatTokens(server.tokens)} token。` : '目前没有报告任何工具。'}
      </div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>状态</span>
        <span className='cz-ctx__tip-why'>{MCP_STATUS_HINT[server.status] ?? `CLI 报告的状态：${server.status}`}</span>
      </div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>开关</span>
        <span className='cz-ctx__tip-why'>按项目记在 ~/.claude.json，与终端 /mcp 相同。</span>
      </div>
      {hasTools && <div className='cz-ctx__tip-hint'>点击名字展开工具列表</div>}
    </>
  ));
  return (
    <li className="cz-ctx__mcp">
      <div ref={tip.ref} className={`cz-ctx__item${enabled ? '' : ' is-off'}`} {...tip.handlers}>
        <button
          type="button"
          className="cz-ctx__mcp-name"
          onClick={() => {
            tip.hide();
            setOpen((v) => !v);
          }}
          disabled={!hasTools}
          aria-expanded={hasTools ? open : undefined}
        >
          <Chevron open={open && hasTools} size={11} />
          <span className="cz-ctx__mcp-label">{server.name}</span>
          {badge && <CountBadge className={`cz-ctx__badge is-${switching ? 'pending' : server.status}`}>{badge}</CountBadge>}
        </button>
        <span className="cz-ctx__item-tokens">{hasTools ? formatTokens(server.tokens) : '—'}</span>
        <Switch
          on={enabled}
          label={`${enabled ? '停用' : '启用'} ${server.name}`}
          disabled={!canToggle}
          onChange={() => {
            tip.hide();
            onToggle?.(server.name, !enabled);
          }}
        />
        {tip.node}
      </div>
      <Reveal open={open && hasTools}>
        <ul className="cz-ctx__list cz-ctx__list--plain cz-ctx__mcp-tools">
          {server.tools.map((t) => (
            <McpToolItem key={t.name} server={server.name} tool={t} enabled={enabled} />
          ))}
        </ul>
      </Reveal>
    </li>
  );
}

function McpToolItem({
  server, tool, enabled,
}: {
  server: string;
  tool: ContextMcpServer['tools'][number];
  enabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const tip = useRowTip(() => (
    <>
      <div className='cz-ctx__tip-name'>
        {tool.name}
        <span className='cz-ctx__tip-full'>MCP 服务器「{server}」的工具</span>
      </div>
      <div className='cz-ctx__tip-purpose cz-ctx__tip-clamp'>{tool.description ?? `由「${server}」提供；CLI 没有报告它的描述。`}</div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>占用</span>
        <span className='cz-ctx__tip-tok'>{tool.tokens === null ? 'CLI 没有单独报告' : `${tool.tokens.toLocaleString()} token`}</span>
      </div>
      <div className='cz-ctx__tip-hint'>点击名字展开它在上下文里的定义</div>
    </>
  ));
  return (
    <li ref={tip.ref} className="cz-ctx__item cz-ctx__mcp-tool" {...tip.handlers}>
      <RowName label={tool.name} open={open} controls={detailId} onToggle={() => { tip.hide(); setOpen((v) => !v); }} />
      <span className="cz-ctx__item-tokens">{tool.tokens === null ? '—' : formatTokens(tool.tokens)}</span>
      {tip.node}
      <Reveal open={open} id={detailId}>
        <PromptDetail
          where={`工具定义 · MCP「${server}」`}
          tokens={enabled ? tool.tokens : null}
          tokenNote={enabled ? undefined : '服务器已停用，不在上下文里'}
          text={tool.description}
          empty="CLI 没有报告这个工具的描述原文。"
          note="工具定义 = 名字 + 描述 + 参数 schema；token 数含参数 schema。"
        />
      </Reveal>
    </li>
  );
}

function Collapsible({
  title, icon, tone, empty, meter, count, extra, open, onToggle, toolbar, listClass, listRef, children,
}: {
  icon?: IconName;
  tone?: FoldTone;
  empty?: string;
  meter?: readonly FoldPart[];
  /** 列表额外的类名（按列表单独调整布局） */
  listClass?: string;
  title: string;
  count: number;
  extra?: string;
  open: boolean;
  onToggle: () => void;
  /** 展开后显示在列表上方的操作条 */
  toolbar?: ReactNode;
  /** 列表容器 ref（用于 FLIP 行重排动画） */
  listRef?: RefObject<HTMLUListElement>;
  children: ReactNode;
}) {
  return (
    <Fold title={title} icon={icon} tone={tone} empty={empty} meter={meter} count={count} extra={extra} open={open} onToggle={onToggle}>
      {toolbar}
      <ul ref={listRef} className={`cz-ctx__list cz-ctx__list--plain${listClass ? ` ${listClass}` : ''}`}>
        {children}
      </ul>
    </Fold>
  );
}

function ReadOnlyTool({ name }: { name: string }) {
  const label = toolLabel(name);
  const purpose = toolInfo(name)?.purpose ?? '当前引擎未提供该工具的用途说明。';
  const tip = useRowTip<HTMLSpanElement>(() => (
    <>
      <div className="cz-ctx__tip-name">{label}</div>
      <div className="cz-ctx__tip-purpose">{purpose}</div>
    </>
  ));
  return (
    <span ref={tip.ref} className="cz-ctx__tchip" tabIndex={0} aria-description={purpose} {...tip.handlers}>
      {label}
      {tip.node}
    </span>
  );
}

/** Skill 行的悬浮提示：中文用途 + 当前状态 + 推荐 + 调用次数 */
function useSkillTip<T extends HTMLElement>(skill: ContextSkill, label: string, calls: SkillCalls, total: number | null) {
  const here = calls.model + calls.user + calls.sub;
  const parts = [
    calls.model > 0 && `模型 ${calls.model}`,
    calls.user > 0 && `手动 ${calls.user}`,
    calls.sub > 0 && `子智能体 ${calls.sub}`,
  ].filter(Boolean);
  const info = skillInfo(skill.name);
  const rec = info ? MODE_INFO[info.mode] : null;
  const cur = MODE_INFO[skillDisplayMode(skill)];
  const fullMeta = [label !== skill.name && skill.name, skill.source].filter(Boolean).join(' · ');
  return useRowTip<T>(() => (
    <>
      <div className='cz-ctx__tip-name'>
        {label}
        {fullMeta && <span className='cz-ctx__tip-full'>{fullMeta}</span>}
      </div>
      <div className='cz-ctx__tip-purpose'>{info?.purpose ?? '暂无中文说明（未收录的 skill）。'}</div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>当前</span>
        <span className={`cz-ctx__tip-mode is-${cur.tone}`}>
          <Icon name={cur.icon} size={13} />
          {cur.label}
        </span>
        <span className='cz-ctx__tip-tok'>
          {skill.tokens == null ? '上下文占用未知'
            : `${skill.skillPolicy || skill.mode !== 'on' ? '已观测 ' : '占 '}${formatTokens(skill.tokens)} token`}
        </span>
      </div>
      {info && rec && (
        <div className='cz-ctx__tip-row'>
          <span className='cz-ctx__tip-k'>建议</span>
          <span className={`cz-ctx__tip-mode is-${info.mode}`}>
            <Icon name={rec.icon} size={13} />
            {rec.label}
          </span>
          <span className='cz-ctx__tip-why'>
            {info.reason.includes('不占上下文') ? '建议不代表实际上下文占用。' : info.reason}
          </span>
        </div>
      )}
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>调用</span>
        <span className='cz-ctx__tip-why'>
          {here === 0 ? '本会话还没有调用过' : `本会话 ${here} 次（${parts.join('，')}）`}
          {total !== null && <><br />{total === 0 ? '所有会话里都没有调用过' : `所有会话累计 ${total} 次`}</>}
        </span>
      </div>
    </>
  ));
}

/** 工具定义的 token 合计：分类里的「System tools」与延迟加载里的「System tools (deferred)」；没有该项为 null */
function toolTokenSummary(usage: ContextUsage): { resident: number | null; deferred: number | null } {
  const isSys = (n: string) => n.trim().toLowerCase().startsWith('system tools');
  const isDef = (n: string) => n.toLowerCase().includes('deferred');
  const resident = usage.categories.find((c) => isSys(c.name) && !isDef(c.name));
  const deferred = usage.deferred.find((d) => isSys(d.name)) ?? usage.categories.find((c) => isSys(c.name) && isDef(c.name));
  return { resident: resident ? resident.tokens : null, deferred: deferred ? deferred.tokens : null };
}

/**
 * 工具区头部：大号总数 +「个工具 · N 已停用」，下面一条常驻 / 懒加载定义占用的占比条，
 * 条下一行淡色摘要（常驻 · 懒加载 · 本会话 · 累计）。
 */
function ToolStats({
  total, off, tokens, tokensKnown = true, session, all, sessions,
}: {
  total: number;
  off: number;
  /** 常驻 / 懒加载的定义占用（CLI 精确合计）；取不到的为 null */
  tokens: { resident: number | null; deferred: number | null };
  /** 当前引擎是否提供工具定义的 token 明细 */
  tokensKnown?: boolean;
  session: number;
  /** 所有会话累计；取不到为 null */
  all: number | null;
  sessions: number;
}) {
  // 两组：定义占用（常驻 · 懒加载 / 占用未知）与调用次数（本会话 · 累计）。组内整组不换行，
  // 组间只留空隙不放分隔点，换行时行首行尾都不会挂着孤立的「·」
  const tokParts: ReactNode[] = [];
  const callParts: ReactNode[] = [];
  if (tokens.resident != null) {
    tokParts.push(
      <span key="r" title="每次请求都随提示词发送的内置工具定义（CLI 精确合计）">
        常驻 <b>{formatTokens(tokens.resident)}</b>
      </span>,
    );
  }
  if (tokens.deferred != null) {
    tokParts.push(
      <span key="d" title="平时只列名字（几乎不占上下文），模型用 ToolSearch 加载后才放入完整定义（CLI 精确合计）">
        懒加载 <b>{formatTokens(tokens.deferred)}</b>
      </span>,
    );
  }
  if (tokParts.length === 0 && !tokensKnown) {
    tokParts.push(
      <span key="u" title="当前 CLI 协议不报告单个工具定义的精确 token 占用">
        定义占用未知
      </span>,
    );
  }
  callParts.push(
    <span key="s" title="本会话（含历史与子智能体）调用内置工具的总次数">
      本会话 <b>{session}</b> 次
    </span>,
  );
  if (all !== null) {
    callParts.push(
      <span key="a" title={`所有会话（${sessions} 个，含子智能体）调用内置工具的总次数；已删除的会话不计`}>
        累计 <b>{formatCount(all)}</b> 次
      </span>,
    );
  }
  const res = tokens.resident ?? 0;
  const def = tokens.deferred ?? 0;
  const sum = res + def;
  return (
    <div className="cz-ctx__thero">
      <div className="cz-ctx__thero-top">
        <span className="cz-ctx__thero-num">{total}</span>
        <span className="cz-ctx__thero-sub">
          个工具{off > 0 && <> · <em>{off} 已停用</em></>}
        </span>
      </div>
      {sum > 0 && (
        <div
          className="cz-ctx__tmeter"
          role="img"
          aria-label={`工具定义占用：常驻 ${formatTokens(res)}，懒加载 ${formatTokens(def)}`}
        >
          {res > 0 && <span className="cz-ctx__tmeter-seg" style={{ flexGrow: res / sum }} />}
          {def > 0 && <span className="cz-ctx__tmeter-seg is-lazy" style={{ flexGrow: def / sum }} />}
        </div>
      )}
      <p className="cz-ctx__tool-stats">
        {[tokParts, callParts].map((grp, g) => grp.length > 0 && (
          <span key={g} className="cz-ctx__tool-stats-grp">
            {grp.map((p, i) => (
              <Fragment key={i}>
                {i > 0 && <span className="cz-ctx__tool-stats-sep" aria-hidden="true">·</span>}
                {p}
              </Fragment>
            ))}
          </span>
        ))}
      </p>
    </div>
  );
}

const TOOL_GROUP_META: Record<ToolLoadClass, { title: string; tip: string }> = {
  resident: {
    title: '常驻',
    tip: '每次请求都随提示词发送完整定义。',
  },
  deferred: {
    title: '懒加载',
    tip: '模型通过 ToolSearch、工具搜索或按需调用访问。仅在引擎确认后显示已加载数量。',
  },
  unknown: {
    title: '', tip: '',
  },
};

function ToolGroupSection({
  group, toolLoad, toolCatalog, toolTokOf, tokensKnown, liveDisabledSet, bootToolSet, runningToolSet, cosyeeDefs, delegateAux, callCounts, allCounts, pendingTools, onToggle, onOpen,
}: {
  group: ToolGroup;
  /** 草稿里改过、尚未生效的工具名 */
  pendingTools?: ReadonlySet<string>;
  toolLoad: Readonly<Record<string, ToolLoadEntry>> | undefined;
  toolCatalog?: Readonly<Record<string, ToolCatalogEntry>>;
  toolTokOf: ReadonlyMap<string, ToolTokenEntry>;
  tokensKnown?: boolean;
  liveDisabledSet?: ReadonlySet<string>;
  bootToolSet?: ReadonlySet<string> | null;
  runningToolSet?: ReadonlySet<string>;
  cosyeeDefs: ReadonlyMap<string, ContextMcpServer['tools'][number]>;
  delegateAux: readonly DelegateAuxItem[];
  callCounts: ReadonlyMap<string, ToolCalls>;
  allCounts: Readonly<Record<string, number>> | undefined;
  onToggle?: (name: string, enabled: boolean) => void;
  onOpen?: (name: string, el: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  const meta = TOOL_GROUP_META[group.load];
  const auxInGroup = delegateAux.filter((a) => a.load === group.load);

  let tokenSum = 0;
  let hasAnyTok = false;
  let anyEstimated = false;
  let loadedCount = 0;
  for (const r of group.rows) {
    const info = toolLoad?.[r.name];
    const t = toolTokOf.get(r.name);
    if (group.load === 'deferred' && r.enabled && (info?.loaded || t?.loaded)) loadedCount++;
    if (!r.enabled) continue;
    const tok = t?.tokens ?? cosyeeDefs.get(r.name)?.tokens ?? null;
    if (tok !== null) {
      tokenSum += tok;
      hasAnyTok = true;
      if (t?.estimated) anyEstimated = true;
    }
  }
  // 委派辅助工具按自身加载方式并入所在分组的 token 合计（delegate 停用时 a.tokens 为 null，不计入）
  for (const a of auxInGroup) {
    if (a.tokens !== null) {
      tokenSum += a.tokens;
      hasAnyTok = true;
    }
  }

  const tokenLabel = hasAnyTok ? `${anyEstimated ? '~' : ''}${formatTokens(tokenSum)}` : null;

  const tip = useRowTip<HTMLButtonElement>(() => (
    <>
      <div className="cz-ctx__tip-name">{meta.title}</div>
      <div className="cz-ctx__tip-purpose">{meta.tip}</div>
      <div className="cz-ctx__tip-row">
        <span className="cz-ctx__tip-k">工具</span>
        <span className="cz-ctx__tip-why">
          共 {group.rows.length} 个（启用 {group.rows.filter((r) => r.enabled).length} 个
          {group.load === 'deferred' ? `，已加载 ${loadedCount} 个` : ''}）
          {auxInGroup.length > 0 && (
            <>
              <br />
              含委派辅助工具 {auxInGroup.length} 个（在 delegate 详情页里）
            </>
          )}
        </span>
      </div>
      {hasAnyTok && (
        <div className="cz-ctx__tip-row">
          <span className="cz-ctx__tip-k">启用合计</span>
          <span className="cz-ctx__tip-tok">
            {anyEstimated ? `约 ${tokenSum.toLocaleString()} token` : `${tokenSum.toLocaleString()} token`}
          </span>
        </div>
      )}
    </>
  ));

  return (
    <div className={`cz-ctx__tgrp${open ? ' is-open' : ''}`} data-tool-group={group.load}>
      {group.load !== 'unknown' && <button
        ref={tip.ref}
        type="button"
        className="cz-ctx__tgrp-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          tip.hide();
          setOpen((v) => !v);
        }}
        {...tip.handlers}
      >
        <span className="cz-ctx__tgrp-title">{meta.title}</span>
        {tokenLabel && (
          <>
            <span className="cz-ctx__tgrp-sep" aria-hidden="true">·</span>
            <span className="cz-ctx__tgrp-tok" title={anyEstimated ? '按定义长度权重从 CLI 合计中分摊估算' : undefined}>
              {tokenLabel}
            </span>
          </>
        )}
        {group.load === 'deferred' && loadedCount > 0 && (
          <>
            <span className="cz-ctx__tgrp-sep" aria-hidden="true">·</span>
            <span className="cz-ctx__tgrp-loaded">已加载 {loadedCount}</span>
          </>
        )}
        <Chevron open={open} size={11} />
      </button>}
      {tip.node}
      <Reveal open={open} id={bodyId}>
        <div className="cz-ctx__tchips">
          {group.rows.map((t) => (
            <ToolItem
              key={t.name}
              tool={t}
              calls={callsOf(callCounts, t.name)}
              total={allCounts ? totalCallsOf(allCounts, t.name) : null}
              tokens={toolTokOf.get(t.name)}
              tokensKnown={tokensKnown}
              loadEntry={toolLoad?.[t.name]}
              catalogEntry={toolCatalog?.[t.name]}
              liveBlocked={liveDisabledSet?.has(t.name)}
              bootLoaded={bootToolSet ? bootToolSet.has(t.name) : undefined}
              running={runningToolSet?.has(t.name)}
              def={cosyeeDefs.get(t.name)}
              auxTools={t.name === DELEGATE_TOOL ? delegateAux : undefined}
              pending={pendingTools?.has(t.name)}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </div>
      </Reveal>
    </div>
  );
}

/** 调用次数：一万以下写全数，以上用 k / m 缩写 */
function formatCount(n: number): string {
  return n < 10_000 ? String(n) : formatTokens(n);
}

function toolSourceLabel(name: string, source?: string): string | null {
  if (source === 'native') return 'CLI 原生';
  if (source === 'builtin') return 'CLI 固定内置';
  if (source === 'hosted') return 'Cosyee 宿主';
  if (source === 'mcp:cosyee' || isCosyeeTool(name)) return 'Cosyee 宿主桥';
  if (source?.startsWith('mcp:')) return `MCP · ${source.slice(4)}`;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return `MCP · ${m[1]}`;
  return null;
}

function toolRuntimeLabel(runtime: ToolCatalogEntry['runtime'], enabled: boolean, deferred: boolean, loaded: boolean, sessionDisabled?: boolean) {
  if (!enabled && runtime?.enabled) return '全局已停用，本会话仍允许';
  if (sessionDisabled === true && enabled) return '全局已启用，本会话已停用';
  if (sessionDisabled === false && !enabled && !runtime) return '全局已停用，本会话配置仍启用';
  if (!runtime) return null;
  if (!enabled) return runtime.visible ? '已停用，定义仍可见' : '已停用';
  if (runtime.withheld) return '未注册，缺少按需加载能力';
  if (runtime.blockedByPlan) return '计划模式禁止写入';
  if (!runtime.enabled) return '当前会话已拦截';
  if (runtime.registered === false) return '尚未注册';
  if (runtime.registered && runtime.visible === false) return deferred ? '已注册，按需激活' : '已注册，未激活';
  if (runtime.visible === null && !loaded) return '已允许，可见性未知';
  return null;
}

function ToolItem({
  tool, calls, total, tokens, tokensKnown = true, loadEntry, catalogEntry, liveBlocked = false, bootLoaded, running = false, def, auxTools, pending, onToggle, onOpen,
}: {
  tool: ToolRow;
  /** 草稿里改过、尚未生效：加黄色描边与角点 */
  pending?: boolean;
  /** 本会话的调用次数 */
  calls: ToolCalls;
  /** 所有会话累计；取不到为 null */
  total: number | null;
  tokens?: ToolTokenEntry;
  tokensKnown?: boolean;
  loadEntry?: ToolLoadEntry;
  catalogEntry?: ToolCatalogEntry;
  /** 当前进程启动时已声明该工具，但运行期被实时停用拦截 */
  liveBlocked?: boolean;
  /** 当前存活进程启动时是否加载了该工具定义（无存活进程时为 undefined） */
  bootLoaded?: boolean;
  /** 当前是否有正在执行中的该工具调用 */
  running?: boolean;
  /** Cosyee 自带工具：cosyee MCP 服务器报告的定义原文与 token */
  def?: { tokens: number | null; description?: string };
  /** 仅 mcp__cosyee__delegate：随它一起启停的配套辅助工具 */
  auxTools?: readonly DelegateAuxItem[];
  onToggle?: (name: string, enabled: boolean) => void;
  onOpen?: (name: string, el: HTMLElement | null) => void;
}) {
  const here = calls.main + calls.sub;
  const info = toolInfo(tool.name);
  const label = toolLabel(tool.name);
  const hasAux = tool.name === DELEGATE_TOOL && !!auxTools && auxTools.length > 0;
  const hostBlocked = catalogEntry?.lockedReason === 'host_blocked' || isHostBlockedTool(tool.name);
  const fixedBuiltin = !hostBlocked && (catalogEntry?.lockedReason === 'fixed_builtin' || isFixedBuiltinTool(tool.name));
  const runtime = !pending && !hostBlocked ? catalogEntry?.runtime : undefined;
  const sessionDisabled = !pending && !hostBlocked ? catalogEntry?.sessionDisabled : undefined;
  const profileDiffers = sessionDisabled !== undefined || (!tool.enabled && runtime?.enabled === true);
  const inferState = !hostBlocked && !runtime && !profileDiffers;
  const isInactive = inferState && (tokens?.inactive === true || (!tool.enabled && (liveBlocked || bootLoaded === true)));
  const isReleased = inferState && !tool.enabled && !isInactive && bootLoaded === false;
  const isAwaitBoot = inferState && tool.enabled && bootLoaded === false;
  const isRegisteredIdle = inferState && tool.enabled && !isAwaitBoot && catalogEntry?.active === false;
  const tok = tool.enabled || isInactive ? (tokens?.tokens ?? def?.tokens ?? null) : null;
  const isDeferred = loadEntry ? loadEntry.load === 'deferred' : !!tokens?.deferred;
  const isLoaded = tool.enabled && isDeferred && runtime?.enabled !== false && runtime?.visible !== false &&
    (loadEntry?.loaded === true || (!runtime && tokens?.loaded === true));
  const restricted = tool.enabled && (runtime?.enabled === false || sessionDisabled === true);
  const current = toolRuntimeLabel(runtime, tool.enabled, isDeferred, isLoaded, sessionDisabled);
  const isEstimated = tokens?.estimated === true;
  // 锁定的必需工具 / CLI 固定内置 / 宿主接管：不能切换（万一必需工具在旧配置里是停用状态，仍允许点击重新启用）
  const locked = hostBlocked || ((catalogEntry?.lockedReason === 'essential' || fixedBuiltin || isLockedTool(tool.name)) && tool.enabled);
  const canToggle = !!onToggle && !locked && !hostBlocked;
  const sourceLabel = toolSourceLabel(tool.name, catalogEntry?.source);
  const tipTokText =
    tok === null
      ? (!tokensKnown && (tool.enabled || isInactive) && !isAwaitBoot ? '占用未知' : null)
      : isDeferred
        ? runtime
          ? `按需工具，定义${isEstimated ? '约' : ''} ${formatTokens(tok)} token`
          : isEstimated
            ? `懒加载，定义约 ${tok.toLocaleString()} token（未加载时只占名字）`
            : `懒加载，定义 ${formatTokens(tok)} token（未加载时只占名字）`
        : isEstimated
          ? `约 ${tok.toLocaleString()} token（按定义长度从 CLI 合计中分摊的估算）`
          : `占 ${formatTokens(tok)} token`;
  const lockLabel = hostBlocked ? '宿主已接管' : fixedBuiltin ? 'CLI 固定内置' : '已锁定';
  const baseState = current ?? (hostBlocked
    ? '宿主已接管（禁用）'
    : tool.enabled
      ? isAwaitBoot
        ? '待启用，压缩重建后加载'
        : `${isLoaded ? '启用，本会话已加载' : isRegisteredIdle ? '已注册，按需激活' : '启用'}${locked ? `，${lockLabel}` : ''}`
      : isInactive
        ? '已停用，压缩后释放'
        : isReleased
          ? '已停用，定义已释放'
          : '已停用');
  const stateWithRun = running ? `${baseState}，调用执行中` : baseState;
  const state = pending ? `${stateWithRun}，修改未生效` : stateWithRun;
  const hint = [canToggle && `点击${tool.enabled ? '停用' : '启用'}`, onOpen && '右键或长按查看详情与调用记录'].filter(Boolean).join('，');
  const press = useLongPress((el) => {
    tip.hide();
    onOpen?.(tool.name, el);
  }, !!onOpen);
  const tip = useRowTip<HTMLButtonElement>(() => (
    <>
      <div className='cz-ctx__tip-name'>{label}</div>
      <div className='cz-ctx__tip-purpose'>{catalogEntry?.description ?? info?.purpose ?? def?.description ?? genericToolPurpose(tool.name, catalogEntry?.source)}</div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>当前</span>
        <span className={`cz-ctx__tip-mode is-${!hostBlocked && !restricted && tool.enabled ? 'on' : 'off'}`}>
          {current ?? (hostBlocked ? '禁用' : tool.enabled ? (isAwaitBoot ? '待启用' : isRegisteredIdle ? '已注册' : '可调用') : '已停用')}
        </span>
        {locked && <span className='cz-ctx__tool-tag is-locked'>{lockLabel}</span>}
        {isInactive && <span className='cz-ctx__tool-tag is-inactive'>已停用，压缩后释放</span>}
        {isReleased && <span className='cz-ctx__tool-tag'>定义已释放</span>}
        {isAwaitBoot && <span className='cz-ctx__tool-tag is-inactive'>压缩重建后加载</span>}
        {running && <span className='cz-ctx__tool-tag is-running'>调用执行中</span>}
        {!isInactive && isLoaded && <span className='cz-ctx__tool-tag'>已加载</span>}
        {tipTokText && <span className='cz-ctx__tip-tok'>{tipTokText}</span>}
      </div>
      {sourceLabel && (
        <div className='cz-ctx__tip-row'>
          <span className='cz-ctx__tip-k'>来源</span>
          <span className='cz-ctx__tip-why'>{sourceLabel}</span>
        </div>
      )}
      {hasAux && (
        <div className='cz-ctx__tip-row'>
          <span className='cz-ctx__tip-k'>整套</span>
          <span className='cz-ctx__tip-why'>
            此开关代表整套 {1 + auxTools!.length} 个委派工具（含 {auxTools!.map((a) => toolLabel(a.name)).join(' / ')}），同开同关。
          </span>
        </div>
      )}
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>调用</span>
        <span className='cz-ctx__tip-why'>
          {here === 0 ? '本会话还没有调用过' : `本会话 ${here} 次${calls.sub > 0 ? `（其中子智能体 ${calls.sub} 次）` : ''}`}
          {running && <>（当前有调用正在执行{runtime?.enabled === false || (!tool.enabled && !profileDiffers) ? '，新调用已拦截' : ''}）</>}
          {total !== null && <><br />{total === 0 ? '所有会话里都没有调用过' : `所有会话累计 ${total} 次`}</>}
        </span>
      </div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>{hostBlocked || profileDiffers ? '说明' : '停用'}</span>
        <span className='cz-ctx__tip-why'>
          {hostBlocked
            ? '与 Cosyee 委派或计划体系冲突，已由宿主永久拦截接管。'
            : fixedBuiltin
              ? 'CLI 固定内置工具，无法从模型请求中卸载，已锁定开关。'
              : locked
                ? '必需工具，已锁定：少了它模型就干不了活，不能停用。'
                : profileDiffers ? '开关显示全局设置。本会话沿用之前的配置，应用到本会话后才会同步。'
                  : runtime ? '停用后会拦截新调用。已经发送的定义可能保留在历史中。'
                  : info?.core ? '核心工具，停用后模型多数任务都做不了，不建议停用。' : (info?.note ?? '停用后当前会话立即拦截调用，压缩重建后释放定义。')}
        </span>
      </div>
      {hint && <div className='cz-ctx__tip-hint'>{hint}</div>}
    </>
  ));
  const chipOn = !hostBlocked && tool.enabled;
  return (
    <>
      <button
        ref={tip.ref}
        type="button"
        className={`cz-ctx__tchip cz-spot${chipOn ? ' is-on' : ' is-off'}${isLoaded || running ? ' is-loaded' : ''}${isInactive || isAwaitBoot || restricted ? ' is-inactive' : ''}${running ? ' is-running' : ''}${locked ? ' is-locked' : ''}${pending ? ' is-pending' : ''}`}
        data-tool={tool.name}
        aria-pressed={chipOn}
        aria-label={`${label}，${state}`}
        aria-disabled={canToggle ? undefined : true}
        onClick={() => {
          if (press.consumeClick()) return;
          if (!canToggle) return;
          tip.hide();
          onToggle!(tool.name, !tool.enabled);
        }}
        onContextMenu={(e) => {
          if (!onOpen) return;
          e.preventDefault();
          if (press.onContextMenu(e.currentTarget)) return;
          tip.hide();
          onOpen(tool.name, e.currentTarget);
        }}
        {...press.handlers}
        {...tip.handlers}
      >
        {(chipOn || isInactive) && <span className="cz-ctx__tchip-dot" aria-hidden="true" />}
        <span className="cz-ctx__tchip-name">{label}</span>
        {locked && <Icon name="lock" size={11} className="cz-ctx__tchip-lock" />}
      </button>
      {tip.node}
    </>
  );
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 8;

/**
 * 触屏 / 触控笔长按：按住 500ms 触发 onLong，手指移动超过 8px 取消。
 * 触发后吞掉随后的那次 click（不再切换），也吞掉系统长按带出的 contextmenu（不重复打开）。
 * 鼠标不参与，右键仍走 onContextMenu。
 */
function useLongPress(onLong: (el: HTMLElement) => void, enabled: boolean) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number; el: HTMLElement } | null>(null);
  const fired = useRef(false);
  const onLongRef = useRef(onLong);
  onLongRef.current = onLong;
  const clear = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  const fire = (el: HTMLElement) => {
    clear();
    start.current = null;
    fired.current = true;
    onLongRef.current(el);
  };
  useEffect(() => clear, []);
  return {
    handlers: {
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        fired.current = false;
        if (!enabled || e.pointerType === 'mouse' || !e.isPrimary) return;
        clear();
        const el = e.currentTarget;
        start.current = { x: e.clientX, y: e.clientY, el };
        timer.current = window.setTimeout(() => fire(el), LONG_PRESS_MS);
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const s = start.current;
        if (!s || timer.current === null) return;
        if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > LONG_PRESS_SLOP) {
          clear();
          start.current = null;
        }
      },
      onPointerUp: () => { clear(); start.current = null; },
      onPointerCancel: () => { clear(); start.current = null; },
      onKeyDown: () => { fired.current = false; },
    },
    /** 长按已触发时返回 true 并复位：调用方跳过这次 click */
    consumeClick: () => {
      if (!fired.current) return false;
      fired.current = false;
      return true;
    },
    /** 触屏按住期间系统带出的 contextmenu：提前触发（若还没触发）并返回 true，调用方不再重复打开 */
    onContextMenu: (el: HTMLElement) => {
      if (fired.current) return true;
      if (start.current && timer.current !== null) {
        fire(el);
        return true;
      }
      return false;
    },
  };
}

/** 没收录的工具：按名字给一句能用的说明 */
function genericToolPurpose(name: string, source?: string): string {
  if (isCosyeeTool(name) || source === 'mcp:cosyee') return `Cosyee 自带的工具 ${toolLabel(name)}。`;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return `MCP 服务器「${m[1]}」提供的工具 ${m[2]}。`;
  if (source?.startsWith('mcp:')) return `MCP 服务器「${source.slice(4)}」提供的工具 ${name}。`;
  if (source === 'native' || source === 'builtin') return `CLI 内置工具 ${name}。`;
  return `内置工具 ${name}（尚未收录中文说明）。停用后模型不能再调用它。`;
}

/** 可展开行的名字：箭头 + 名字（单行省略），点击展开 / 收起下方详情 */
function RowName({
  label, badge, open, controls, onToggle, className = '',
}: {
  label: string;
  badge?: ReactNode;
  open: boolean;
  controls: string;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`cz-ctx__item-name cz-ctx__row-name ${className}`}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      <Chevron open={open} size={11} />
      <span className="cz-ctx__row-label">{label}</span>
      {badge}
    </button>
  );
}

/** 展开后的详情：放进系统提示词 / 工具定义里的原文 + 占用的 token */
function PromptDetail({
  where, tokens, tokenNote, text, empty, note,
}: {
  /** 这段内容在上下文里的位置 */
  where: string;
  tokens: number | null;
  /** 没有 token 数时显示在右上角的说明 */
  tokenNote?: string;
  text?: string;
  /** 没有原文时的说明 */
  empty: string;
  note?: string;
}) {
  return (
    <div className="cz-ctx__prompt">
      <div className="cz-ctx__prompt-head">
        <span className="cz-ctx__prompt-where">{where}</span>
        {tokens !== null ? (
          <span className="cz-ctx__prompt-tok">{tokens.toLocaleString()} token</span>
        ) : (
          tokenNote && <span className="cz-ctx__prompt-tok is-muted">{tokenNote}</span>
        )}
      </div>
      {text ? (
        <pre className="cz-ctx__prompt-text" tabIndex={0}>{text}</pre>
      ) : (
        <p className="cz-ctx__prompt-empty">{empty}</p>
      )}
      {note && <p className="cz-ctx__prompt-note">{note}</p>}
    </div>
  );
}

/** 上下文分类（CLI 英文原名）的中文说明 */
function categoryInfo(name: string): string {
  const k = name.trim().toLowerCase();
  const deferred = k.includes('deferred');
  if (k.includes('free')) return '剩余可用空间。';
  if (k.includes('autocompact') || k.includes('buffer')) return '为自动压缩预留的空间：上下文涨到这里之前就会压缩会话，这部分不能用来放内容。';
  if (k.includes('mcp') && k.includes('instruction')) return 'MCP 服务器附带的使用说明，随系统提示词发送。';
  if (k.includes('mcp')) {
    return deferred
      ? '延迟加载的 MCP 工具：平时只列名字（几乎不占上下文），模型用 ToolSearch 加载后才放入完整定义。这里是全部加载时的大小。'
      : 'MCP 服务器提供的工具定义（名字、描述、参数 schema），每次请求都随工具列表发送。';
  }
  if (k.includes('system tools')) {
    return deferred
      ? '延迟加载的内置工具：平时只列名字，模型用 ToolSearch 加载后才放入完整定义。这里是全部加载时的大小。'
      : 'Claude Code 内置工具的定义（名字、描述、参数 schema），每次请求都随工具列表发送。';
  }
  if (k.includes('system prompt')) return 'Claude Code 的基础系统提示词：行为规范、环境信息（目录、平台、git 状态等）。';
  if (k.includes('memory')) return '记忆文件：CLAUDE.md 与自动记忆（MEMORY.md）等，随系统提示词加载。';
  if (k.includes('skill')) return 'Skill 清单中名字与描述的 Token 统计，不代表当前策略或可见性。';
  if (k.includes('agent')) return '自定义智能体清单：每个一行「名字: 描述」，列在 Agent 工具里供模型派发。';
  if (k.includes('slash') || k.includes('command')) return '模型可以调用的斜杠命令清单。';
  if (k.includes('message')) return '对话内容：你的消息、模型回复、工具调用与结果、附件等。会话越长占用越多，压缩会话可以减少。';
  return `CLI 报告的上下文分类「${name}」。`;
}

function CategoryRow({
  cat, denom, hot, onHot, deferred = false,
}: {
  cat: ContextUsage['categories'][number];
  denom: number;
  hot: boolean;
  onHot?: (name: string | null) => void;
  deferred?: boolean;
}) {
  const pct = deferred ? null : (cat.percent ?? (cat.tokens / denom) * 100);
  const tip = useRowTip(() => (
    <>
      <div className='cz-ctx__tip-name'>{cat.name}</div>
      <div className='cz-ctx__tip-purpose'>{categoryInfo(cat.name)}</div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>{deferred ? '全部加载' : '占用'}</span>
        <span className='cz-ctx__tip-tok'>
          {deferred
            ? `${cat.tokens.toLocaleString()} token（不计入上面的已用）`
            : `${cat.tokens.toLocaleString()} token · ${formatPercent(pct!)}`}
        </span>
      </div>
    </>
  ));
  return (
    <li
      ref={tip.ref}
      className={`cz-ctx__item${deferred ? ' is-deferred' : isFree(cat.name) ? ' is-free' : ''}${hot ? ' is-hot' : ''}`}
      onMouseEnter={() => {
        onHot?.(cat.name);
        tip.handlers.onMouseEnter();
      }}
      onMouseLeave={() => {
        onHot?.(null);
        tip.handlers.onMouseLeave();
      }}
      onFocus={() => {
        onHot?.(cat.name);
        tip.handlers.onFocus();
      }}
      onBlur={() => {
        onHot?.(null);
        tip.handlers.onBlur();
      }}
      tabIndex={0}
    >
      <span
        className="cz-ctx__swatch"
        style={deferred ? { color: categoryColor(cat.name) } : { background: categoryColor(cat.name) }}
      />
      <span className="cz-ctx__item-name" title={cat.name}>{cat.name}</span>
      <span className="cz-ctx__item-tokens">{formatTokens(cat.tokens)}</span>
      <span className="cz-ctx__item-pct" aria-hidden={deferred || undefined}>
        {deferred ? '' : formatPercent(pct!)}
      </span>
      {tip.node}
    </li>
  );
}
