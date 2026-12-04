// 右侧上下文面板：已用占比 / 分段条 / 分类明细 / deferred / Skills（三态）/ MCP（按服务器开关）/ 子代理 / 压缩。
// 约定：ContextUsage.percent 与 categories[].percent 均按 0–100 解释（22.6 表示 22.6%）。
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  BUILTIN_PRICES, compareSkills, isCosyeeSkill,
  type AccountEntry, type CachePoint, type CliModelCost, type CompactMark, type ContextMcpServer, type ContextSkill, type ContextUsage, type EvolveSummary, type PriceTable,
  type SessionUsage, type SkillMode, type SubagentCost, type ToolLoadClass, type ToolLoadEntry, type ToolProfileApply, type ToolStats as ToolStatsData, type ToolTokenEntry, type Turn,
} from '@cosyee/shared';
import { Icon, type IconName } from '../icons/Icon';
import { viewportBounds } from '../layout/viewport';
import { Menu, type MenuEntry } from '../menus/Menu';
import { useWake } from '../motion/useWake';
import { useHeld } from '../motion/useHeld';
import { reducedMotion } from '../motion/reduced';
import { Subagents, type SubagentsProps } from './Subagents';
import { TranslateSection } from './TranslateSection';
import { ContextTrend } from './ContextTrend';
import { UsageSection, type Billing } from './UsageSection';
import { Chevron, Fold, FoldGroupContext, Reveal, useFoldGroupState, type FoldPart, type FoldTone } from './Fold';
import { CountBadge, GhostButton, MeterBar, SettingRow, Switch } from '../panel';
import { EvolveSection } from '../evolve/EvolveSection';
import { VideoSection } from '../video/VideoSection';
import { SpeechSection } from '../speech/SpeechSection';
import { toolInfo } from './toolCatalog';
import { IDLE_COMPACT_DEFAULT, IDLE_COMPACT_MIN_TOKENS_MAX, IDLE_COMPACT_MIN_TOKENS_MIN, isLockedTool } from '@cosyee/shared';
import { COSYEE_TOOL_PREFIX, isCosyeeTool } from '../../core/reducer/util';
import { useActivitySummary } from '../../core/activitySummary';
import {
  callsOf, COSYEE_MCP_SERVER, DELEGATE_TOOL, delegateAuxItems, groupToolRows, sessionSkillCallCounts, sessionToolCallCounts, skillCallsOf, toolLabel, toolRows, totalCallsOf, totalSkillCallsOf,
  type DelegateAuxItem, type SkillCalls, type ToolCalls, type ToolGroup, type ToolRow,
} from './tools';
import { formatPercent, formatTokens } from './formatTokens';
import { skillBaseName, skillInfo } from './skillCatalog';
import './ContextPanel.css';

export interface ContextPanelProps {
  usage: ContextUsage | null;
  /** 「账号轨迹」小节（这个会话先后由哪些账号执行）；放在用量与花费后面，没有切换过不传 */
  accountTrail?: ReactNode;
  loading: boolean;
  onRefresh: () => void;
  onCompact: () => void;
  /** 设置 skill 状态；不传则只读 */
  onSkillMode?: (name: string, mode: SkillMode) => void;
  /** 批量设置 skill 状态（勾选批量操作 / 撤销）；不传则批量操作不可用 */
  onSkillModes?: (modes: Record<string, SkillMode>) => void;
  /** 移除用户级 / 项目级 skill（目录移到备份，不直接删除） */
  onSkillRemove?: (name: string) => void;
  /** 在文件管理器中打开 skill 的位置；远程连接不传，不显示该菜单项 */
  onSkillReveal?: (name: string) => void;
  /** 点击 skill 名称打开详情预览浮窗 */
  onOpenSkill?: (name: string, el: HTMLElement | null) => void;
  /** 开关 MCP 服务器；不传则只读 */
  onMcpToggle?: (server: string, enabled: boolean) => void;
  /** 正在切换的 MCP 服务器名（切换期间所有 MCP 开关禁用） */
  mcpBusy?: string | null;
  /** 本会话 init 报告的工具名（SessionMeta.tools）；为空时退回 usage.tools。MCP 工具（mcp__ 开头）不在这里列出 */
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
}

export interface ToolDraftProps {
  /** 面板上有未提交的工具 / 子代理修改 */
  dirty: boolean;
  /** 正在提交 */
  busy?: boolean;
  /** 本次修改包含「放开」方向（重新启用工具 / 智能体或切换子代理模式） */
  hasEnable?: boolean;
  /** 点击「新会话生效」或「实时生效」 */
  onCommit: (apply: ToolProfileApply) => void;
  /** 点击「取消」放弃未提交修改 */
  onCancel: () => void;
  /** 点击横幅「应用到本会话」 */
  onApplySession?: () => void;
}

const SKILL_MODES: { mode: SkillMode; label: string; hint: string; icon: IconName }[] = [
  { mode: 'on', label: '开', hint: '模型能看到，会按需自动调用', icon: 'skill-on' },
  { mode: 'user-invocable-only', label: '手动', hint: '模型看不到，只能输入 /名字 手动调用（不占上下文）', icon: 'skill-manual' },
  { mode: 'off', label: '关', hint: '模型和 / 菜单都看不到', icon: 'skill-off' },
];
const MODE_INFO = Object.fromEntries(SKILL_MODES.map((m) => [m.mode, m])) as Record<SkillMode, (typeof SKILL_MODES)[number]>;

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

export function ContextPanel({
  usage: liveUsage, loading, onRefresh, onCompact, onSkillMode, onSkillModes, onSkillRemove, onSkillReveal, onOpenSkill, onMcpToggle, mcpBusy = null, tools: liveTools, onToolToggle, onOpenTool, cache: liveCache, turns: liveTurns, toolStats = null, compactDisabled = false, onCompactWindow, onIdleCompact, onCollapse,
  compactions: liveCompactions, pricing = BUILTIN_PRICES, subCosts: liveSubCosts = null, sessionUsage: liveSessionUsage = null, cliCost: liveCliCost, model: liveModel, billing = 'api', onJumpTurn, onOpenSubagent, accounts, subagents, toolDraft, evolve, accountTrail,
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
  // 批量设置之前的状态，用于撤销；手动改任何一个 skill 或移除后失效
  const [undo, setUndo] = useState<Record<string, SkillMode> | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!onSkillModes) {
      setSelecting(false);
      setSelected(new Set());
    }
  }, [onSkillModes]);
  const validSelected = useMemo(() => {
    if (!selecting || selected.size === 0) return new Set<string>();
    const names = new Set((usage?.skills ?? []).map((s) => s.name));
    const out = new Set<string>();
    for (const n of selected) if (names.has(n)) out.add(n);
    return out;
  }, [selecting, selected, usage?.skills]);
  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setSelected(new Set());
  }, []);
  const toggleSelect = useCallback((name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);
  // Skills 被别的小节挤收起时也退出批量选择
  useEffect(() => {
    if (!skillsOpen && selecting) exitSelecting();
  }, [skillsOpen, selecting, exitSelecting]);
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
  // 每个工具在本会话里的调用次数：以服务端汇总为准（历史懒加载，已加载轮次不全），叠加进行中轮次的本地增量
  const activitySummary = useActivitySummary();
  const callCounts = useMemo(() => sessionToolCallCounts(turns, activitySummary), [turns, activitySummary]);
  const skillCounts = useMemo(() => sessionSkillCallCounts(turns, activitySummary), [turns, activitySummary]);
  // 按组与状态排序：乐观更新改了 mode 后立刻重排，不等服务端推送
  const skills = useMemo(() => [...(usage?.skills ?? [])].sort(compareSkills), [usage?.skills]);
  const skillListRef = useRef<HTMLDivElement>(null);
  const skillOrderKey = useMemo(() => skills.map((s) => `${s.mode}:${s.name}`).join('\0'), [skills]);
  const captureSkillPositions = useSkillFlip(skillListRef, skillOrderKey, skillsOpen);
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
  // 去掉插件前缀后撞名的 skill 集合：撞名项改用完整名显示以消歧
  const dupSkillBases = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of skills) {
      const b = skillLabel(s.name);
      counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    const dup = new Set<string>();
    for (const [b, n] of counts) if (n > 1) dup.add(b);
    return dup;
  }, [skills]);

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
        </div>
      </div>
    );
  }

  const denom = usageDenom(usage);
  // Cosyee 自带的 MCP 服务器不在这里列：它的工具（delegate 等）归到「工具」一节，按工具开关
  const servers = (usage.mcpServers ?? []).filter((s) => s.name !== COSYEE_MCP_SERVER);
  // 本会话收到过 init 就用它；没收到（探测进程不发消息 / 页面重开错过了 init）用服务端记下的
  const activeInitTools = tools?.length ? tools : usage.tools;
  const toolList = toolRows(activeInitTools, usage.disabledTools);
  const toolTok = toolTokenSummary(usage);
  const toolTokOf = new Map((usage.toolTokens ?? []).map((t) => [t.name, t]));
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
            turns={turns}
            compactions={compactions}
            intro={waking}
            bar={<Breakdown usage={usage} denom={denom} />}
          />
        </section>

        {/* 用量与花费：总花费与总处理量、每轮花费柱状图与主会话 / 子代理层级 */}
        <UsageSection
          snapshot={sessionUsage}
          points={cache}
          turns={turns}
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
        <div className="cz-ctx__fgroup" role="group" aria-label="本会话">
          <p className="cz-ctx__fgroup-label" aria-hidden="true">本会话</p>
          {/* 可展开：Skills（头部大数字 + 三态占比条；按 开 / 手动 / 关 分组的芯片流，与工具区同款） */}
          <Fold
            title="Skills"
            icon="tool-skill"
            count={skills.length}
            empty="无"
            extra={skillsOpen ? undefined : skillSummary(skills)}
            meter={skillMeter(skills)}
            open={skillsOpen}
            onToggle={() => folds.toggle('skills')}
            className="cz-ctx__section--skills"
          >
            <SkillStats
              skills={skills}
              session={skillSession}
              all={skillAll}
              sessions={toolStats?.sessions ?? 0}
              actions={
                !selecting && (
                  <>
                    {undo && (
                      <GhostButton
                        className="cz-ctx__undo"
                        onClick={() => {
                          captureSkillPositions();
                          onSkillModes?.(undo);
                          setUndo(null);
                        }}
                        disabled={!onSkillModes}
                        title="恢复到批量设置之前的状态"
                      >
                        <Icon name="undo" size={13} />
                        <span>撤销</span>
                      </GhostButton>
                    )}
                    <GhostButton
                      className="cz-ctx__batch-btn"
                      disabled={!onSkillModes || skills.length === 0}
                      onClick={() => setSelecting(true)}
                    >
                      批量操作
                    </GhostButton>
                  </>
                )
              }
            />
            {selecting && (
              <SkillToolbar
                skills={skills}
                selected={validSelected}
                undo={undo}
                enabled={!!onSkillModes}
                onExit={exitSelecting}
                onToggleAll={() => {
                  if (skills.length > 0 && validSelected.size === skills.length) setSelected(new Set());
                  else setSelected(new Set(skills.map((s) => s.name)));
                }}
                onApplyMode={(mode) => {
                  const changes: Record<string, SkillMode> = {};
                  const prev: Record<string, SkillMode> = {};
                  for (const s of skills) {
                    if (!validSelected.has(s.name) || s.mode === mode) continue;
                    changes[s.name] = mode;
                    prev[s.name] = s.mode;
                  }
                  if (Object.keys(changes).length === 0) return;
                  captureSkillPositions();
                  setUndo(prev);
                  onSkillModes?.(changes);
                  setSelected(new Set());
                }}
                onUndo={() => {
                  if (undo) {
                    captureSkillPositions();
                    onSkillModes?.(undo);
                  }
                  setUndo(null);
                }}
              />
            )}
            <div ref={skillListRef} className={`cz-ctx__tgroups cz-ctx__sgroups${selecting ? ' is-selecting' : ''}`}>
              {SKILL_MODES.map((m) => {
                const rows = skills.filter((s) => s.mode === m.mode);
                if (rows.length === 0) return null;
                return (
                  <SkillGroupSection key={m.mode} mode={m.mode} skills={rows}>
                    {rows.map((s) => (
                      <SkillChip
                        key={s.name}
                        skill={s}
                        ambiguous={dupSkillBases.has(skillLabel(s.name))}
                        calls={skillCallsOf(skillCounts, s.name)}
                        total={totalSkillCallsOf(toolStats?.skills, s.name)}
                        selecting={selecting}
                        checked={validSelected.has(s.name)}
                        onToggleSelect={toggleSelect}
                        onRemove={
                          onSkillRemove &&
                          ((name) => {
                            captureSkillPositions();
                            setUndo(null);
                            onSkillRemove(name);
                          })
                        }
                        onReveal={onSkillReveal}
                        onOpen={onOpenSkill}
                        onMode={
                          onSkillMode &&
                          ((name, mode) => {
                            captureSkillPositions();
                            setUndo(null);
                            onSkillMode(name, mode);
                          })
                        }
                      />
                    ))}
                  </SkillGroupSection>
                );
              })}
            </div>
          </Fold>

          {/* 可展开：内置工具（头部大数字 + 占比条；按常驻 / 懒加载 / 未确定分组的芯片流；停用名单全局保存） */}
          <Fold
            title="工具"
            icon="tool-bash"
            count={toolList.length}
            extra={!toolsOpen && offCount > 0 ? `${offCount} 已停用` : undefined}
            meter={[{ n: toolList.length - offCount, w: 0 }, { n: offCount, w: 2 }]}
            open={toolsOpen}
            onToggle={() => folds.toggle('tools')}
            className="cz-ctx__section--tools"
          >
            <ToolStats
              total={toolList.length}
              off={offCount}
              tokens={toolTok}
              session={sessionCalls}
              all={allCalls}
              sessions={toolStats?.sessions ?? 0}
            />
            {usage.resetPending && (
              <p className="cz-ctx__note cz-ctx__note--pending" role="status">部分修改将在下次压缩后重建会话时生效</p>
            )}
            {toolGroups ? (
              <div className="cz-ctx__tgroups">
                {toolGroups.map((g) => (
                  <ToolGroupSection
                    key={g.load}
                    group={g}
                    toolLoad={usage.toolLoad}
                    toolTokOf={toolTokOf}
                    cosyeeDefs={cosyeeDefs}
                    delegateAux={delegateAux}
                    callCounts={callCounts}
                    allCounts={allCounts}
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
                    loadEntry={usage.toolLoad?.[t.name]}
                    def={cosyeeDefs.get(t.name)}
                    auxTools={t.name === DELEGATE_TOOL ? delegateAux : undefined}
                    onToggle={onToolToggle}
                    onOpen={onOpenTool}
                  />
                ))}
              </div>
            )}
          </Fold>

          {/* 可展开：MCP（按服务器开关，点名字展开工具） */}
          <Collapsible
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
              <McpRow key={s.name} server={s} busy={mcpBusy} onToggle={onMcpToggle} />
            ))}
          </Collapsible>

        </div>

        {/* 全局设置：对所有会话生效 */}
        <div className="cz-ctx__fgroup" role="group" aria-label="全局设置">
          <p className="cz-ctx__fgroup-label" aria-hidden="true" title="对所有会话生效；派发子代理时点名的模型优先">全局设置</p>
          {subagents && <Subagents {...subagents} fallbackDisabledAgents={subagents.fallbackDisabledAgents ?? usage.disabledAgents} />}

          {/* 可展开：选中翻译的专用子代理（全局，不随会话变） */}
          {subagents && <TranslateSection sub={subagents} />}

          {/* 可展开：视频理解设置（全局，不随会话变） */}
          <VideoSection />

          {/* 可展开：语音服务、朗读与识别设置（全局，不随会话变） */}
          <SpeechSection />

          {/* 可展开：内置能力自我优化（全局，不随会话变） */}
          <EvolveSection
            summary={evolve?.summary ?? null}
            onOpen={evolve?.onOpen}
            onToggle={evolve?.onToggle}
          />
        </div>
      </div>

      {/* 待生效的工具 / 子代理修改操作条（粘在底部，滚动时不滚走） */}
      {toolDraft?.dirty && (
        <div className="cz-ctx__draft" role="region" aria-label="待生效的工具与子代理设置">
          <p className="cz-ctx__draft-hint">
            新会话生效：已有会话保持原设置；实时生效：立即拦截调用，下次压缩后释放占用。
            {toolDraft.hasEnable && '切换子代理模式 / 重新启用的工具，在会话下次压缩重建后才生效。'}
          </p>
          <div className="cz-ctx__draft-acts">
            <GhostButton
              className="cz-ctx__confirm-btn"
              disabled={toolDraft.busy}
              onClick={() => toolDraft.onCommit('new')}
            >
              新会话生效
            </GhostButton>
            <GhostButton
              className="cz-ctx__confirm-btn is-accent"
              disabled={toolDraft.busy}
              title="实时生效立即拦截调用，下次压缩后释放占用"
              onClick={() => toolDraft.onCommit('live')}
            >
              实时生效
            </GhostButton>
            <GhostButton
              className="cz-ctx__confirm-btn"
              disabled={toolDraft.busy}
              onClick={toolDraft.onCancel}
            >
              取消
            </GhostButton>
          </div>
        </div>
      )}

      {/* 底部：自动压缩 */}
      <div className="cz-ctx__foot">
        <IdleCompactRow
          value={usage.idleCompact ?? IDLE_COMPACT_DEFAULT}
          onChange={onIdleCompact}
        />
        <CompactWindowRow
          until={usage.untilAutocompact}
          value={usage.compactWindow ?? null}
          threshold={usage.autoCompactThreshold}
          onChange={onCompactWindow}
        />
        <GhostButton className="cz-ctx__btn cz-ctx__btn--block" onClick={onCompact} disabled={compactDisabled}>
          <Icon name="compact" size={14} />
          <span>压缩会话</span>
        </GhostButton>
      </div>
    </div>
    </FoldGroupContext.Provider>
  );
}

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

/** Skills 占比细条：开（实色）/ 手动（半透明）/ 关（轨道色） */
function skillMeter(skills: readonly ContextSkill[]): FoldPart[] {
  const n = (m: SkillMode) => skills.filter((s) => s.mode === m).length;
  return [{ n: n('on'), w: 0 }, { n: n('user-invocable-only'), w: 1 }, { n: n('off'), w: 2 }];
}

function skillSummary(skills: readonly ContextSkill[]): string {
  const n = (m: SkillMode) => skills.filter((s) => s.mode === m).length;
  const parts: string[] = [];
  const on = n('on');
  const manual = n('user-invocable-only');
  if (on > 0) parts.push(`${on} 开`);
  if (manual > 0) parts.push(`${manual} 手动`);
  return parts.length > 0 ? parts.join(' · ') : '全部关闭';
}

/** Skills 列表上方：批量操作 + 撤销；进入勾选模式后显示全选、计数、状态按钮与完成 */
/**
 * Skills 区头部：大号总数 +「个 Skill · N 个模型可见」，右侧批量操作；
 * 下面一条 开 / 手动 / 关 的个数占比条，条下一行淡色摘要（清单占用 · 本会话 · 累计）。
 */
function SkillStats({
  skills, session, all, sessions, actions,
}: {
  skills: readonly ContextSkill[];
  session: number;
  /** 所有会话累计；取不到为 null */
  all: number | null;
  sessions: number;
  /** 头部右侧的操作（批量操作 / 撤销） */
  actions?: ReactNode;
}) {
  const n = (m: SkillMode) => skills.filter((s) => s.mode === m).length;
  const on = n('on');
  const manual = n('user-invocable-only');
  const off = n('off');
  const total = skills.length;
  let tok = 0;
  let hasTok = false;
  for (const s of skills) {
    if (s.mode === 'on' && s.tokens !== null) {
      tok += s.tokens;
      hasTok = true;
    }
  }
  const groups: ReactNode[][] = [[], []];
  if (hasTok) {
    groups[0].push(
      <span key="t" title="模型能看到的 skill 名字与描述合计，每次请求都随系统提示词发送">
        清单 <b>{formatTokens(tok)}</b>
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
          个 Skill{on < total && <> · <em>{on} 个模型可见</em></>}
        </span>
        {actions && <span className="cz-ctx__shero-acts">{actions}</span>}
      </div>
      {total > 0 && (
        <div
          className="cz-ctx__tmeter cz-ctx__smeter"
          role="img"
          aria-label={`开 ${on} 个，手动 ${manual} 个，关 ${off} 个`}
        >
          {on > 0 && <span className="cz-ctx__tmeter-seg" style={{ flexGrow: on }} />}
          {manual > 0 && <span className="cz-ctx__tmeter-seg is-lazy" style={{ flexGrow: manual }} />}
          {off > 0 && <span className="cz-ctx__tmeter-seg is-off" style={{ flexGrow: off }} />}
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

/** Skills 的一组（开 / 手动 / 关）：一行小号标签（点击折叠该组）+ 芯片流 */
function SkillGroupSection({ mode, skills, children }: { mode: SkillMode; skills: readonly ContextSkill[]; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  const meta = MODE_INFO[mode];
  let tok = 0;
  let hasTok = false;
  for (const s of skills) {
    if (s.tokens !== null) {
      tok += s.tokens;
      hasTok = true;
    }
  }
  const tip = useRowTip<HTMLButtonElement>(() => (
    <>
      <div className="cz-ctx__tip-name">{meta.label}</div>
      <div className="cz-ctx__tip-purpose">{meta.hint}</div>
      <div className="cz-ctx__tip-row">
        <span className="cz-ctx__tip-k">Skill</span>
        <span className="cz-ctx__tip-why">共 {skills.length} 个</span>
        {hasTok && <span className="cz-ctx__tip-tok">合计 {tok.toLocaleString()} token</span>}
      </div>
    </>
  ));
  return (
    <div className={`cz-ctx__tgrp${open ? ' is-open' : ''}`} data-skill-group={mode}>
      <button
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
        <span className="cz-ctx__tgrp-title">{meta.label}</span>
        <span className="cz-ctx__tgrp-sep" aria-hidden="true">·</span>
        <span className="cz-ctx__tgrp-tok">{hasTok ? formatTokens(tok) : skills.length}</span>
        <Chevron open={open} size={11} />
      </button>
      {tip.node}
      <Reveal open={open} id={bodyId}>
        <div className="cz-ctx__tchips">{children}</div>
      </Reveal>
    </div>
  );
}

/** 批量勾选模式的操作条：全选 / 计数 / 完成，下面一排「设为 开 / 手动 / 关」+ 撤销 */
function SkillToolbar({
  skills, selected, undo, enabled, onExit, onToggleAll, onApplyMode, onUndo,
}: {
  skills: readonly ContextSkill[];
  selected: ReadonlySet<string>;
  undo: Record<string, SkillMode> | null;
  enabled: boolean;
  onExit: () => void;
  onToggleAll: () => void;
  onApplyMode: (mode: SkillMode) => void;
  onUndo: () => void;
}) {
  const allRef = useRef<HTMLInputElement>(null);
  const count = selected.size;
  const total = skills.length;
  const allSelected = total > 0 && count === total;
  const someSelected = count > 0 && count < total;
  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = someSelected;
  }, [someSelected]);

  return (
    <div className="cz-ctx__skill-bar is-selecting">
      <div className="cz-ctx__batch-head">
        <label className="cz-ctx__select-all">
          <input
            ref={allRef}
            type="checkbox"
            className="cz-ctx__check"
            checked={allSelected}
            disabled={total === 0}
            onChange={onToggleAll}
          />
          <span>全选</span>
        </label>
        <span className="cz-ctx__select-count" aria-live="polite">已选 {count} 项</span>
        <GhostButton className="cz-ctx__batch-done" onClick={onExit}>完成</GhostButton>
      </div>
      <div className="cz-ctx__batch-acts">
        <div className="cz-ctx__batch-modes" role="group" aria-label="把所选 skill 设为">
          {SKILL_MODES.map((m) => {
            const none = count === 0;
            const same = !none && skills.every((s) => !selected.has(s.name) || s.mode === m.mode);
            return (
              <button
                key={m.mode}
                type="button"
                className={`cz-ctx__batch-mode is-${m.mode}`}
                disabled={!enabled || none || same}
                title={same ? '所选已全部是此状态' : `将所选 skill 设为「${m.label}」`}
                onClick={() => onApplyMode(m.mode)}
              >
                <Icon name={m.icon} size={14} />
                <span>{m.label}</span>
              </button>
            );
          })}
        </div>
        {undo && (
          <GhostButton className="cz-ctx__undo" onClick={onUndo} disabled={!enabled} title="恢复到批量设置之前的状态">
            <Icon name="undo" size={13} />
            <span>撤销</span>
          </GhostButton>
        )}
      </div>
    </div>
  );
}

/**
 * Skill 芯片（与工具芯片同款）：开 = 薄玻璃 + 绿点，手动 = 薄玻璃 + 琥珀空心圈，关 = 虚线淡字。
 * 点击弹出状态菜单（开 / 手动 / 关 / 查看详情 / 打开文件位置 / 移除）；右键或触屏长按直接打开详情。
 * 批量勾选模式下芯片前换成圆形勾选，点击只切勾选。
 */
function SkillChip({
  skill, ambiguous, calls, total, selecting = false, checked = false, onToggleSelect, onMode, onRemove, onReveal, onOpen,
}: {
  skill: ContextSkill;
  /** 与列表中其他 skill 去掉前缀后同名：显示完整名消歧 */
  ambiguous: boolean;
  /** 本会话的加载次数 */
  calls: SkillCalls;
  /** 所有会话累计；取不到为 null */
  total: number | null;
  selecting?: boolean;
  checked?: boolean;
  onToggleSelect?: (name: string) => void;
  onMode?: (name: string, mode: SkillMode) => void;
  onRemove?: (name: string) => void;
  onReveal?: (name: string) => void;
  onOpen?: (name: string, el: HTMLElement | null) => void;
}) {
  // 内置的显示完整名（cosyee:browser），一眼看出是自带的；前缀用淡色
  const builtin = isCosyeeSkill(skill.name);
  const full = ambiguous || builtin;
  const label = full ? skill.name : skillLabel(skill.name);
  const base = skillLabel(skill.name);
  const prefix = full && label.length > base.length ? label.slice(0, label.length - base.length) : '';
  const info = skillInfo(skill.name);
  const [menuAt, setMenuAt] = useState<HTMLElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const cur = MODE_INFO[skill.mode];
  const tip = useSkillTip<HTMLButtonElement>(skill, label, calls, total);
  const press = useLongPress((el) => {
    tip.hide();
    onOpen?.(skill.name, el);
  }, !!onOpen && !selecting);
  const modeClass = skill.mode === 'on' ? 'is-on' : skill.mode === 'off' ? 'is-off' : 'is-on is-manual';
  const canMenu = !!(onMode || onOpen || onReveal || onRemove);

  const items: MenuEntry[] = [
    { kind: 'text', key: 'hd', text: `${label} 的状态` },
    ...SKILL_MODES.map((m): MenuEntry => ({
      key: m.mode,
      label: (
        <span className={`cz-ctx__mode-label is-${m.mode}`}>
          <Icon name={m.icon} size={15} />
          {m.label}
        </span>
      ),
      note: m.hint,
      checked: skill.mode === m.mode,
      disabled: !onMode,
      badge: info?.mode === m.mode ? '推荐' : undefined,
      onSelect: () => {
        if (skill.mode !== m.mode) onMode?.(skill.name, m.mode);
      },
    })),
    { kind: 'sep', key: 'sep-acts' },
    ...(onOpen
      ? [{
          key: 'open',
          label: (
            <span className="cz-ctx__mode-label">
              <Icon name="chevron-right" size={15} />
              查看详情
            </span>
          ),
          note: '用途、调用记录与 SKILL.md 全文（右键或长按芯片也能打开）',
          onSelect: () => onOpen(skill.name, menuAt),
        }]
      : []),
    ...(onReveal
      ? [{
          key: 'reveal',
          label: (
            <span className="cz-ctx__mode-label">
              <Icon name="folder-reveal" size={15} />
              打开文件位置
            </span>
          ),
          note: skill.onDisk ? '在文件管理器中选中 SKILL.md' : '磁盘上没有找到这个 skill 的文件（可能是内置的）',
          disabled: !skill.onDisk,
          onSelect: () => onReveal(skill.name),
        }]
      : []),
    {
      key: 'remove',
      label: (
        <span className="cz-ctx__mode-label is-remove">
          <Icon name="trash" size={15} />
          移除
        </span>
      ),
      note: skill.removable ? '移到备份目录，可手动放回恢复' : '插件 / 内置 skill 不能单独移除，请用「关」',
      disabled: !skill.removable || !onRemove,
      onSelect: () => setConfirming(true),
    },
  ];

  const name = (
    <span className="cz-ctx__tchip-name cz-ctx__row-label">
      {prefix && <span className="cz-ctx__schip-prefix">{prefix}</span>}
      {label.slice(prefix.length)}
    </span>
  );
  const dot = skill.mode !== 'off' && <span className="cz-ctx__tchip-dot" aria-hidden="true" />;
  const fresh = skill.isNew && (
    <span className="cz-ctx__schip-new" title="新出现的 skill，默认手动；设置一次后不再标记">
      新
    </span>
  );

  return (
    <>
      {selecting ? (
        <label
          ref={tip.ref as unknown as RefObject<HTMLLabelElement>}
          data-skill={skill.name}
          className={`cz-ctx__tchip cz-ctx__skill cz-ctx__schip ${modeClass} is-selecting${checked ? ' is-checked' : ''}`}
          {...tip.handlers}
        >
          <input
            type="checkbox"
            className="cz-ctx__check"
            aria-label={`选择 ${label}`}
            checked={checked}
            onChange={() => {
              tip.hide();
              onToggleSelect?.(skill.name);
            }}
          />
          {name}
          {fresh}
        </label>
      ) : (
        <button
          ref={tip.ref}
          type="button"
          data-skill={skill.name}
          className={`cz-ctx__tchip cz-ctx__skill cz-ctx__schip cz-spot ${modeClass}${menuAt ? ' is-open' : ''}`}
          aria-haspopup="menu"
          aria-expanded={!!menuAt}
          aria-label={`${label}：当前「${cur.label}」，点击更改`}
          disabled={!canMenu}
          onClick={(e) => {
            if (press.consumeClick()) return;
            tip.hide();
            const el = e.currentTarget;
            setMenuAt((v) => (v ? null : el));
          }}
          onContextMenu={(e) => {
            if (!onOpen) return;
            e.preventDefault();
            if (press.onContextMenu(e.currentTarget)) return;
            tip.hide();
            setMenuAt(null);
            onOpen(skill.name, e.currentTarget);
          }}
          {...press.handlers}
          {...tip.handlers}
        >
          {dot}
          {name}
          {fresh}
        </button>
      )}
      {menuAt && <Menu anchor={menuAt} items={items} onClose={() => setMenuAt(null)} placement="bottom" align="start" minWidth={230} />}
      {!menuAt && !confirming && tip.node}
      {confirming && (
        <div className="cz-ctx__confirm" role="alertdialog" aria-label={`移除 ${label}`} data-skill-confirm={skill.name}>
          <span className="cz-ctx__confirm-text">移除「{label}」？目录会移到备份，新会话起不再加载</span>
          <GhostButton className="cz-ctx__confirm-btn" onClick={() => setConfirming(false)}>取消</GhostButton>
          <GhostButton
            className="cz-ctx__confirm-btn is-danger"
            onClick={() => {
              setConfirming(false);
              onRemove?.(skill.name);
            }}
          >
            移除
          </GhostButton>
        </div>
      )}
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

const FLIP_MS = 280;

/** 元素当前的 translate（过渡中途的实时值） */
function readTranslate(el: HTMLElement): { x: number; y: number } {
  const t = getComputedStyle(el).transform;
  if (!t || t === 'none') return { x: 0, y: 0 };
  const m3 = t.match(/^matrix3d\((.+)\)$/);
  if (m3) {
    const v = m3[1].split(',');
    return { x: Number(v[12]) || 0, y: Number(v[13]) || 0 };
  }
  const m2 = t.match(/^matrix\((.+)\)$/);
  if (m2) {
    const v = m2[1].split(',');
    return { x: Number(v[4]) || 0, y: Number(v[5]) || 0 };
  }
  return { x: 0, y: 0 };
}

type Pt = { x: number; y: number };

/**
 * Skills 芯片重排 FLIP 过渡：改状态后芯片从原位置飞到新分组（横纵两向），只动 transform；
 * 快速连续切换从当前视觉位置接续，不随系统减少动态效果关闭。
 * 返回 capture 供修改状态前主动采样（覆盖展开 / 收起分组后的最新位置）。
 */
function useSkillFlip(listRef: RefObject<HTMLElement>, orderKey: string, open: boolean): () => void {
  const prevPos = useRef<Map<string, Pt>>(new Map());
  const capturedPos = useRef<Map<string, Pt> | null>(null);
  const prevOrder = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const measure = useCallback((list: HTMLElement) => {
    const box = list.getBoundingClientRect();
    const map = new Map<string, Pt>();
    for (const el of list.querySelectorAll<HTMLElement>('[data-skill]')) {
      const name = el.dataset.skill;
      if (!name) continue;
      const r = el.getBoundingClientRect();
      map.set(name, { x: r.left - box.left, y: r.top - box.top });
    }
    return map;
  }, []);

  const capture = useCallback(() => {
    const list = listRef.current;
    if (!list || !open) return;
    capturedPos.current = measure(list);
  }, [listRef, open, measure]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!open) {
      prevPos.current.clear();
      capturedPos.current = null;
      prevOrder.current = null;
      window.clearTimeout(timer.current);
      return;
    }
    const list = listRef.current;
    if (!list) return;
    const items = [...list.querySelectorAll<HTMLElement>('[data-skill]')];
    if (prevOrder.current === null) {
      prevPos.current = measure(list);
      prevOrder.current = orderKey;
      return;
    }
    if (prevOrder.current === orderKey) return;
    prevOrder.current = orderKey;

    const captured = capturedPos.current;
    capturedPos.current = null;

    // 1. 先读取每个芯片当前视觉位置（若正在过渡则叠加实时 translate，保证打断无缝接续）
    const oldVisual = new Map<string, Pt>();
    for (const el of items) {
      const name = el.dataset.skill;
      if (!name) continue;
      if (captured?.has(name)) oldVisual.set(name, captured.get(name)!);
      else if (prevPos.current.has(name)) {
        const p = prevPos.current.get(name)!;
        const t = readTranslate(el);
        oldVisual.set(name, { x: p.x + t.x, y: p.y + t.y });
      }
    }

    // 2. 清掉旧过渡，量新布局位置
    for (const el of items) {
      el.classList.remove('is-flipping', 'is-flipping-lead');
      el.style.transition = 'none';
      el.style.transform = '';
    }
    const next = measure(list);
    const moved: { el: HTMLElement; dx: number; dy: number; d: number }[] = [];
    for (const el of items) {
      const name = el.dataset.skill;
      if (!name) continue;
      const now = next.get(name);
      const old = oldVisual.get(name);
      if (!now || !old) continue;
      const dx = old.x - now.x;
      const dy = old.y - now.y;
      if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) moved.push({ el, dx, dy, d: Math.hypot(dx, dy) });
    }
    prevPos.current = next;

    if (moved.length === 0) {
      for (const el of items) el.style.transition = '';
      return;
    }

    // 3. Invert：把移动的芯片放回原视觉位置，合并一次 reflow 后再释放过渡
    const maxD = Math.max(...moved.map((m) => m.d));
    const movedSet = new Set(moved.map((m) => m.el));
    for (const { el, dx, dy } of moved) el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    for (const el of items) if (!movedSet.has(el)) el.style.transition = '';
    void list.offsetHeight;

    // 4. Play：跨组跃迁的主角芯片抬高层级，从让位的芯片上方飞过
    for (const { el, d } of moved) {
      el.classList.add('is-flipping');
      if (maxD > 36 && d === maxD) el.classList.add('is-flipping-lead');
      el.style.transition = '';
      el.style.transform = '';
    }

    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      for (const { el } of moved) el.classList.remove('is-flipping', 'is-flipping-lead');
    }, FLIP_MS + 40);
  }, [listRef, orderKey, open, measure]);

  return capture;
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

/**
 * 行的悬浮提示。面板主体是滚动容器，提示用 portal + fixed 定位，
 * 优先显示在面板左侧；键盘聚焦到行内按钮时同样显示。
 * 返回要挂到 <li> 上的 ref / 事件，以及要渲染的提示节点（content 只在显示时调用）。
 */
function useRowTip<T extends HTMLElement = HTMLLIElement>(content: () => ReactNode) {
  const [shown, setShown] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<T>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const show = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setShown(true), 280);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    setShown(false);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // 量完再定位：面板左侧放得下就放左侧；放不下（手机抽屉）放在行的下方 / 上方，四边都不出可视区
  useLayoutEffect(() => {
    const el = ref.current;
    const tip = tipRef.current;
    if (!shown || !el || !tip) return;
    const m = 8;
    const vb = viewportBounds();
    const r = el.getBoundingClientRect();
    const panel = (el.closest('.cz-ctx') ?? el).getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const beside = panel.left - m - w >= vb.left + m;
    const left = beside ? panel.left - m - w : Math.max(vb.left + m, Math.min(panel.left + m, vb.right - m - w));
    let top = beside ? r.top : r.bottom + 4;
    if (!beside && top + h > vb.bottom - m) top = r.top - 4 - h;
    top = Math.max(vb.top + m, Math.min(top, vb.bottom - m - h));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  });
  // 滚动后行已经不在原处
  useEffect(() => {
    if (!shown) return;
    document.addEventListener('scroll', hide, true);
    return () => document.removeEventListener('scroll', hide, true);
  }, [shown, hide]);

  const node = shown
    ? createPortal(
        <div ref={tipRef} className='cz-ctx__tip' role='tooltip'>
          {content()}
        </div>,
        document.body,
      )
    : null;
  return { ref, node, hide, handlers: { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide } };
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
  const cur = MODE_INFO[skill.mode];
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
        <span className={`cz-ctx__tip-mode is-${skill.mode}`}>
          <Icon name={cur.icon} size={13} />
          {cur.label}
        </span>
        <span className='cz-ctx__tip-tok'>{skill.tokens === null ? '不占上下文' : `占 ${formatTokens(skill.tokens)} token`}</span>
      </div>
      {info && rec && (
        <div className='cz-ctx__tip-row'>
          <span className='cz-ctx__tip-k'>建议</span>
          <span className={`cz-ctx__tip-mode is-${info.mode}`}>
            <Icon name={rec.icon} size={13} />
            {rec.label}
          </span>
          <span className='cz-ctx__tip-why'>{info.reason}</span>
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
  total, off, tokens, session, all, sessions,
}: {
  total: number;
  off: number;
  /** 常驻 / 懒加载的定义占用（CLI 精确合计）；取不到的为 null */
  tokens: { resident: number | null; deferred: number | null };
  session: number;
  /** 所有会话累计；取不到为 null */
  all: number | null;
  sessions: number;
}) {
  // 两组：定义占用（常驻 · 懒加载）与调用次数（本会话 · 累计）。组内整组不换行，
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
    tip: '平时只列名字，模型用 ToolSearch 加载后才放入完整定义；个数后面标出本会话已加载几个。',
  },
  unknown: {
    title: '未确定',
    tip: '本会话尚未观测到这些工具的加载方式，且不在 CLI 静态默认表中。',
  },
};

function ToolGroupSection({
  group, toolLoad, toolTokOf, cosyeeDefs, delegateAux, callCounts, allCounts, onToggle, onOpen,
}: {
  group: ToolGroup;
  toolLoad: Readonly<Record<string, ToolLoadEntry>> | undefined;
  toolTokOf: ReadonlyMap<string, ToolTokenEntry>;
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
      <button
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
      </button>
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
              loadEntry={toolLoad?.[t.name]}
              def={cosyeeDefs.get(t.name)}
              auxTools={t.name === DELEGATE_TOOL ? delegateAux : undefined}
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

function ToolItem({
  tool, calls, total, tokens, loadEntry, def, auxTools, onToggle, onOpen,
}: {
  tool: ToolRow;
  /** 本会话的调用次数 */
  calls: ToolCalls;
  /** 所有会话累计；取不到为 null */
  total: number | null;
  tokens?: ToolTokenEntry;
  loadEntry?: ToolLoadEntry;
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
  const isInactive = tokens?.inactive === true;
  const tok = tool.enabled || isInactive ? (tokens?.tokens ?? def?.tokens ?? null) : null;
  const isDeferred = loadEntry ? loadEntry.load === 'deferred' : !!tokens?.deferred;
  const isLoaded = tool.enabled && isDeferred && (loadEntry?.loaded === true || tokens?.loaded === true);
  const isEstimated = tokens?.estimated === true;
  // 锁定的必需工具：不能停用（万一旧配置里是停用状态，仍允许点击重新启用）
  const locked = isLockedTool(tool.name) && tool.enabled;
  const canToggle = !!onToggle && !locked;
  const tipTokText =
    tok === null
      ? null
      : isDeferred
        ? isEstimated
          ? `懒加载，定义约 ${tok.toLocaleString()} token（未加载时只占名字）`
          : `懒加载，定义 ${formatTokens(tok)} token（未加载时只占名字）`
        : isEstimated
          ? `约 ${tok.toLocaleString()} token（按定义长度从 CLI 合计中分摊的估算）`
          : `占 ${formatTokens(tok)} token`;
  const state = tool.enabled
    ? `${isLoaded ? '启用，本会话已加载' : '启用'}${locked ? '，已锁定' : ''}`
    : isInactive ? '已停用，压缩后释放' : '已停用';
  const hint = [canToggle && `点击${tool.enabled ? '停用' : '启用'}`, onOpen && '右键或长按查看详情与调用记录'].filter(Boolean).join('，');
  const press = useLongPress((el) => {
    tip.hide();
    onOpen?.(tool.name, el);
  }, !!onOpen);
  const tip = useRowTip<HTMLButtonElement>(() => (
    <>
      <div className='cz-ctx__tip-name'>{label}</div>
      <div className='cz-ctx__tip-purpose'>{info?.purpose ?? genericToolPurpose(tool.name)}</div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>当前</span>
        <span className={`cz-ctx__tip-mode is-${tool.enabled ? 'on' : 'off'}`}>{tool.enabled ? '启用' : '已停用'}</span>
        {locked && <span className='cz-ctx__tool-tag is-locked'>已锁定</span>}
        {isInactive && <span className='cz-ctx__tool-tag is-inactive'>已停用，压缩后释放</span>}
        {!isInactive && isLoaded && <span className='cz-ctx__tool-tag'>已加载</span>}
        {tipTokText && <span className='cz-ctx__tip-tok'>{tipTokText}</span>}
      </div>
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
          {total !== null && <><br />{total === 0 ? '所有会话里都没有调用过' : `所有会话累计 ${total} 次`}</>}
        </span>
      </div>
      <div className='cz-ctx__tip-row'>
        <span className='cz-ctx__tip-k'>停用</span>
        <span className='cz-ctx__tip-why'>
          {locked
            ? '必需工具，已锁定：少了它模型就干不了活，不能停用。'
            : info?.core ? '核心工具，停用后模型多数任务都做不了，不建议停用。' : (info?.note ?? '停用后当前会话立即拦截调用，新会话里模型看不到它。')}
        </span>
      </div>
      {hint && <div className='cz-ctx__tip-hint'>{hint}</div>}
    </>
  ));
  return (
    <>
      <button
        ref={tip.ref}
        type="button"
        className={`cz-ctx__tchip cz-spot${tool.enabled ? ' is-on' : ' is-off'}${isLoaded ? ' is-loaded' : ''}${isInactive ? ' is-inactive' : ''}${locked ? ' is-locked' : ''}`}
        data-tool={tool.name}
        aria-pressed={tool.enabled}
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
        {(tool.enabled || isInactive) && <span className="cz-ctx__tchip-dot" aria-hidden="true" />}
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
function genericToolPurpose(name: string): string {
  if (isCosyeeTool(name)) return `Cosyee 自带的工具 ${toolLabel(name)}。`;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return `MCP 服务器「${m[1]}」提供的工具 ${m[2]}。`;
  return `Claude Code 内置工具 ${name}（Cosyee 尚未收录中文说明）。停用后模型不能再调用它。`;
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
  if (k.includes('skill')) return '已开启的 skill 清单：每个 skill 一行「名字: 描述」，模型据此决定何时调用。';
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
