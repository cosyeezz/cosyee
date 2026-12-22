// 自我优化面板：左列内置对象（名称 / 次数 / 严重 / 阈值进度 / 字数预算 / 出厂更新），右列该对象的问题行；
// 顶部分段「待处理 / 已解决 / 已忽略 / 运行监控」。已解决页看每次变更的 diff 与修复提交，可回退；运行监控页看调用统计与孤儿进程。
// 待处理页底部两个出口（新开会话并直接发送）：「优化」= /cosyee:evolve（全部对象）；
// 「解决 bug」仅源码模式显示，把所有未处理的源码层问题汇总成 /cosyee:evolve bug，会话开在源码仓库。
//
// 动效（不跟随系统「减少动态效果」，只认应用内 data-motion="reduce"）：
// 1. 打开：useMorph 从入口图标原位放大（FLIP）；找不到来源元素退回 scale .96 + 上移 6px + 淡入 220ms；遮罩在每条关闭路径同步淡出。
// 2. 分段控件 / 对象选中：LiquidCapsule 液态胶囊（对象列表变成横排时改走 liquidFramesX）。
// 3. 进度条 scaleX + @starting-style 从 0 长出 600ms；数据刷新时从当前值过渡，不重播。
// 4. 行展开：Reveal（220ms）；新问题淡入上移 8px，次数 1 → 1.15 → 1；忽略 / 解决的行收起淡出。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { TOPOLOGY_ROUTES } from '@cosyee/shared';
import type { ContextSkill, EvolveChange, EvolveFileInfo, EvolveIssue, EvolveSummary, EvolveTarget, EvolveTargetSummary, IssueLayer, IssueStatus, SkillMode } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { useMorph } from '../motion/morph';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { hasOpenLayer, useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import '../context/ContextPanel.css';
import '../sidebar/Sidebar.css';
import { Chip, CountBadge, SegmentedControl } from '../kit';
import { Bar, charsTone } from './Bar';
import { ChangeCard } from './ChangeCard';
import { GrowthTab } from './GrowthTab';
import { Count, IssueRow } from './IssueRow';
import { MemoryTab } from './MemoryTab';
import { MetricsTab } from './MetricsTab';
import { MonitorTab } from './MonitorTab';
import { NetworkTopology } from './topology/NetworkTopology';
import { NetworkTab } from './NetworkTab';
import { ProxySection } from './ProxySection';
import { PromptTab } from './PromptTab';
import { SkillsTab } from './SkillsTab';
import { bugCommand, bugIssues, byLastAt, changeTargets, EVOLVE_COMMAND, ISSUE_STATUS, ISSUE_STATUS_LABEL, isIssueList, NET_TAB, NET_TAB_LABEL, PROMPT_TAB, PROMPT_TAB_LABEL, promptSection, RUN_TAB, RUN_TAB_LABEL, STATUS_TAB, TAB_LABEL, tabForTarget, targetLabel, type EvolveTab, type IssueListStatus, type NetTab, type PromptTab as PromptSection, type RunTab } from './model';
import { useLeavingList } from './useLeavingList';
import './EvolvePanel.css';

export interface EvolvePanelProps {
  /** 最新的摘要（来自启动读取与推送） */
  summary: EvolveSummary | null;
  /** 当前会话：Prompt 页「主会话」按它的配置拼提示词 */
  sessionId?: string | null;
  /** 服务端每推送一次加一：静默刷新当前页 */
  rev: number;
  /** 打开后定位到这个对象（点轻提示或右侧栏 Skill 芯片进来时） */
  focusTarget?: string | null;
  /** 打开时落在哪个一级 tab（缺省按 focusTarget 所属部分，没有对象时为 Skill） */
  initialTab?: EvolveTab;
  /** 面板已开时再次跳转的递增序号，用于切页签并选中新对象 */
  focusNonce?: number;
  /** 当前会话上下文里的 skills（Skill 页合并展示与模式控制用） */
  contextSkills?: readonly ContextSkill[];
  onSkillMode?: (name: string, mode: SkillMode) => void;
  onSkillModes?: (modes: Record<string, SkillMode>) => void;
  onSkillRemove?: (name: string) => void;
  onSkillReveal?: (name: string) => void;
  /** 最大化：关掉面板，在主界面打开这个阶段会话（target 是「返回自我优化」时要回到的 skill）；不传时不显示入口 */
  onOpenStageSession?: (sessionId: string, cwd: string | null, target?: string | null) => void;
  /** Skill 页右栏要显示的阶段会话（换 skill / 换阶段 / 刚开始阶段时上报；null = 没有）。不传时不显示右栏 */
  onStageDock?: (ref: { sessionId: string; cwd: string | null } | null) => void;
  /** 主界面交过来的整块会话列（会话流 + 输入框及其下方全部能力），只在它是 sessionId 这个会话时渲染进右栏 */
  stageDock?: { sessionId: string; node: ReactNode } | null;
  onClose: () => void;
  /** 跳转到会话；找不到该会话时返回 false（面板给出提示，不关闭） */
  onJumpSession: (sessionId: string) => boolean;
  /**
   * 新建（或沿用空白）会话并直接发送这段文字（MainApp 的 startInNewSession，与「在新会话中探测」同一条路）。
   * 带 cwd 时在该目录开新会话（「解决 bug」开在源码仓库）。
   */
  onStartInNewSession: (text: string, cwd?: string) => void;
}

type ListStatus = IssueListStatus;
/** 当前正在看的具体页（一级 tab 与其子页合并后的键） */
type SubTab = ListStatus | RunTab | 'prompt' | 'skills' | 'growth' | 'memory' | 'network';
const ALL = '__all__';
const EMPTY_TEXT: Record<Exclude<ListStatus, 'resolved'>, [string, string]> = {
  open: ['这个对象没有待处理的问题', '运行中发现的慢调用、卡住、重复重试等会汇总在这里。'],
  verifying: ['没有验证中的问题', '优化或修复后，关联问题会在这里观察一段时间：期内再出现就重新打开，期满没出现就转为已解决。'],
  watching: ['没有观察中的问题', '优化时暂不改动的问题会转入观察，再出现多次或变为严重问题时会自动重新打开。'],
  ignored: ['没有已忽略的问题', '被忽略的问题不再计入提醒，可以随时重新打开。'],
  archived: ['没有已归档的问题', '长时间没再出现、或对象已下线的问题会自动归档，再出现时会重新打开。'],
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Entry {
  key: string;
  target: EvolveTarget | null;
  label: string;
  count: number;
  severe: boolean;
  due: boolean;
  chars?: EvolveTargetSummary['chars'];
  upstream: string[];
}

export function EvolvePanel({
  summary: summaryProp, sessionId, rev, focusTarget, initialTab, focusNonce = 0,
  contextSkills, onSkillMode, onSkillModes, onSkillRemove, onSkillReveal, onOpenStageSession, onStageDock, stageDock,
  onClose, onJumpSession, onStartInNewSession,
}: EvolvePanelProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = useCallback(() => requestClose(onClose), [requestClose, onClose]);
  useFocusTrap(panelRef);
  // 右栏嵌着会话列时，输入框的模型 / 权限 / 「+」菜单、预览等都挂在 body 上，「点面板外面就关」会误关；
  // 这时只在点遮罩空白处时关，Esc 也只在焦点不在对话栏里、没被别的浮层处理时才关
  const docked = !!stageDock;
  useDismiss(!docked, panelRef, close);
  useEffect(() => {
    if (!docked) return;
    const onDown = (e: MouseEvent) => {
      if (e.target === scrimRef.current) close();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || hasOpenLayer()) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('.so-chat') || !panelRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [docked, close]);
  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus({ preventScroll: true });
  }, []);

  const alive = useRef(true);
  // StrictMode 开发期会卸载再挂载一次：挂载时要重新置 true，否则请求结果全被丢掉
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // 一级 tab：Skill / Prompt / 自成长 / 记忆 / 运行 / 网络 / 问题；Prompt 下分主会话 / 子代理 / 用户偏好，「问题」下按状态筛选，「运行」下分指标 / 监控，「网络」下分代理 / Tailscale / 网络拓扑
  const [top, setTop] = useState<EvolveTab>(initialTab ?? tabForTarget(focusTarget));
  const [promptTab, setPromptTab] = useState<PromptSection>((focusTarget && promptSection(focusTarget)) || 'main');
  const [issueStatus, setIssueStatus] = useState<ListStatus>('open'); // focusTarget 打开时落在「问题 / 待处理」
  const [runTab, setRunTab] = useState<RunTab>('metrics');
  const [netTab, setNetTab] = useState<NetTab>('proxy');
  const [hasTopology, setHasTopology] = useState(false);
  useEffect(() => {
    if (top !== 'network') {
      setHasTopology(false);
      setNetTab(tab => tab === 'topology' ? NET_TAB[0] : tab);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    fetch(TOPOLOGY_ROUTES.view, { method: 'GET', signal, cache: 'no-store' })
      .then(response => response.status !== 404, () => true)
      .then(available => { if (!signal.aborted) setHasTopology(available); });
    return () => controller.abort();
  }, [top]);
  const topologyActive = top === 'network' && hasTopology && netTab === 'topology';
  const tab: SubTab = top === 'issues' ? issueStatus : top === 'run' ? runTab : top;
  const [sel, setSel] = useState<string | null>(focusTarget ?? null);
  const lastFocusNonce = useRef(focusNonce);
  useEffect(() => {
    if (focusNonce === lastFocusNonce.current) return;
    lastFocusNonce.current = focusNonce;
    setTop(initialTab ?? tabForTarget(focusTarget));
    const ps = focusTarget ? promptSection(focusTarget) : null;
    if (ps) setPromptTab(ps);
    if (focusTarget !== undefined) setSel(focusTarget ?? null);
  }, [focusNonce, initialTab, focusTarget]);
  const [summary, setSummary] = useState<EvolveSummary | null>(summaryProp);
  useEffect(() => { if (summaryProp) setSummary(summaryProp); }, [summaryProp]);

  const [lists, setLists] = useState<Partial<Record<ListStatus, EvolveIssue[]>>>({});
  const listsRef = useRef(lists);
  listsRef.current = lists;
  const [errs, setErrs] = useState<Partial<Record<ListStatus, string | null>>>({});
  const [loading, setLoading] = useState(false);
  const [changes, setChanges] = useState<EvolveChange[] | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3200);
  }, []);

  const loadIssues = useCallback((status: ListStatus) => {
    if (listsRef.current[status] === undefined) setLoading(true);
    api.evolveIssues(status).then(
      (r) => {
        if (!alive.current) return;
        setLoading(false);
        if (isIssueList(r)) {
          setLists((l) => ({ ...l, [status]: r.issues }));
          setSummary(r.summary);
          setErrs((e) => ({ ...e, [status]: null }));
        } else setErrs((e) => ({ ...e, [status]: '返回的数据格式不对' }));
      },
      (e) => {
        if (!alive.current) return;
        setLoading(false);
        setErrs((x) => ({ ...x, [status]: errText(e) }));
      },
    );
  }, []);

  const loadChanges = useCallback(() => {
    api.evolveChanges().then(
      (r) => { if (alive.current && r && Array.isArray(r.changes)) setChanges(r.changes); },
      () => { if (alive.current) setChanges((c) => c ?? []); },
    );
  }, []);

  // 当前页签的数据：切换时拉一次，服务端推送时静默再拉
  useEffect(() => {
    if (top !== 'issues') return;
    loadIssues(issueStatus);
    if (issueStatus === 'resolved' || changes === null) loadChanges();
  }, [top, issueStatus, rev, loadIssues, loadChanges]); // eslint-disable-line react-hooks/exhaustive-deps

  // 其余页自己拉数据：头部刷新按钮只给当前页一个信号
  const [netKick, setNetKick] = useState(0);
  const [memKick, setMemKick] = useState(0);
  const [metricKick, setMetricKick] = useState(0);
  const [skillKick, setSkillKick] = useState(0);
  const [growthKick, setGrowthKick] = useState(0);
  const [promptKick, setPromptKick] = useState(0);
  const refreshAll = useCallback(() => {
    if (top === 'issues') {
      loadIssues(issueStatus);
      loadChanges();
    } else if (top === 'prompt') setPromptKick((n) => n + 1);
    else if (top === 'skills') setSkillKick((n) => n + 1);
    else if (top === 'growth') setGrowthKick((n) => n + 1);
    else if (top === 'memory') setMemKick((n) => n + 1);
    else if (top === 'network') setNetKick((n) => n + 1);
    else if (runTab === 'metrics') setMetricKick((n) => n + 1);
  }, [top, issueStatus, runTab, loadIssues, loadChanges]);

  const status: ListStatus | null = top === 'issues' ? issueStatus : null;
  const rawIssues = status ? lists[status] ?? null : null;
  const shown = useLeavingList(rawIssues, (i) => i.id, tab);
  const shownIssues = useMemo(() => shown.map((s) => s.item), [shown]);

  // 左列
  const entries: Entry[] = useMemo(() => {
    const out = new Map<string, Entry>();
    const fromIssues = (list: EvolveIssue[]) => {
      for (const i of list) {
        const e = out.get(i.target) ?? { key: i.target, target: i.target, label: targetLabel(summary, i.target), count: 0, severe: false, due: false, upstream: [] };
        e.count += i.count;
        e.severe ||= i.severe;
        out.set(i.target, e);
      }
    };
    if (tab === 'open') {
      for (const t of summary?.targets ?? []) {
        out.set(t.target, { key: t.target, target: t.target, label: t.label || t.target, count: t.count, severe: t.severe, due: t.due, chars: t.chars, upstream: t.upstreamPending ?? [] });
      }
      const extra = shownIssues.filter((i) => !out.has(i.target));
      fromIssues(extra);
    } else if (tab === 'ignored' || tab === 'watching' || tab === 'verifying' || tab === 'archived') {
      fromIssues(shownIssues);
      for (const e of out.values()) {
        const t = summary?.targets.find((x) => x.target === e.target);
        e.chars = t?.chars;
      }
    } else if (tab === 'resolved') {
      fromIssues(shownIssues);
      const all = [...shownIssues, ...(lists.open ?? []), ...(lists.verifying ?? []), ...(lists.watching ?? []), ...(lists.ignored ?? []), ...(lists.archived ?? [])];
      for (const c of changes ?? []) {
        for (const t of changeTargets(c, all)) {
          if (!out.has(t)) out.set(t, { key: t, target: t, label: targetLabel(summary, t), count: 0, severe: false, due: false, upstream: [] });
        }
      }
      for (const e of out.values()) e.count = shownIssues.filter((i) => i.target === e.target).length;
    }
    const list = [...out.values()];
    if (tab === 'open') list.sort((a, b) => Number(b.due) - Number(a.due) || b.count - a.count || a.label.localeCompare(b.label));
    else list.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    if (tab === 'resolved') list.unshift({ key: ALL, target: null, label: '全部改动', count: (changes ?? []).length, severe: false, due: false, upstream: [] });
    return list;
  }, [tab, summary, shownIssues, changes, lists.open, lists.verifying, lists.watching, lists.ignored, lists.archived]);

  const effKey = entries.some((e) => e.key === sel) ? sel : entries[0]?.key ?? null;
  const entry = entries.find((e) => e.key === effKey) ?? null;

  // 对象列表在窄宽度下变成横排（容器查询），液态胶囊随之换成横向流动
  const [horizontal, setHorizontal] = useState(false);
  useLayoutEffect(() => {
    const el = listRef.current;
    const box = panelRef.current;
    if (!el || !box) return;
    const f = () => setHorizontal(getComputedStyle(el).flexDirection === 'row');
    f();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(f);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // 源码模式：选中对象的文件，用来找出被改过的（字数与出厂不同）
  const [files, setFiles] = useState<Record<string, EvolveFileInfo[]>>({});
  const [promoted, setPromoted] = useState<Set<string>>(new Set());
  const sourceMode = !!summary?.sourceMode;
  const selTarget = entry?.target ?? null;
  useEffect(() => {
    if (!sourceMode || tab !== 'open' || !selTarget) return;
    api.evolveList(selTarget).then(
      (r) => { if (alive.current && r && Array.isArray(r.files)) setFiles((f) => ({ ...f, [selTarget]: r.files })); },
      () => {},
    );
  }, [sourceMode, tab, selTarget, rev]);
  const modifiedFiles = useMemo(() => {
    if (!sourceMode || !selTarget) return [] as string[];
    const out = new Set<string>();
    for (const f of files[selTarget] ?? []) if (f.chars !== f.factoryChars) out.add(f.file);
    for (const c of changes ?? []) if (!c.revertedAt) for (const f of c.files) if ((files[selTarget] ?? []).some((x) => x.file === f.file)) out.add(f.file);
    return [...out].filter((f) => !promoted.has(f));
  }, [sourceMode, selTarget, files, changes, promoted]);

  // 操作
  const markBusy = (id: string, on: boolean) => setBusy((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const setStatus = async (issue: EvolveIssue, next: IssueStatus) => {
    markBusy(issue.id, true);
    try {
      await api.evolveUpdateIssue(issue.id, { status: next });
      if (!alive.current) return;
      if (status) setLists((l) => ({ ...l, [status]: (l[status] ?? []).filter((i) => i.id !== issue.id) }));
      setExpanded((s) => { const n = new Set(s); n.delete(issue.id); return n; });
      flash(next === 'ignored' ? '已忽略' : next === 'resolved' ? '已标为已解决' : '已重新打开');
      refreshAll();
    } catch (e) {
      flash(`操作失败：${errText(e)}`);
    } finally {
      markBusy(issue.id, false);
    }
  };
  const setLayer = async (issue: EvolveIssue, layer: IssueLayer) => {
    markBusy(issue.id, true);
    try {
      const r = await api.evolveUpdateIssue(issue.id, { layer });
      if (!alive.current) return;
      const upd = r && typeof r === 'object' && 'id' in r ? r : { ...issue, layer };
      if (status) setLists((l) => ({ ...l, [status]: (l[status] ?? []).map((i) => (i.id === issue.id ? upd : i)) }));
    } catch (e) {
      flash(`操作失败：${errText(e)}`);
    } finally {
      markBusy(issue.id, false);
    }
  };
  const jump = (sessionId: string) => {
    if (onJumpSession(sessionId)) close();
    else flash('找不到这个会话（可能已被删除）');
  };
  const revert = async (id: string) => {
    markBusy(id, true);
    try {
      await api.evolveRevert(id);
      flash('已回退');
      refreshAll();
    } catch (e) {
      flash(`回退失败：${errText(e)}`);
    } finally {
      markBusy(id, false);
    }
  };
  const promote = async (file: string) => {
    markBusy(file, true);
    try {
      await api.evolvePromote(file);
      setPromoted((s) => new Set(s).add(file));
      flash('已回写为出厂版本');
    } catch (e) {
      flash(`回写失败：${errText(e)}`);
    } finally {
      markBusy(file, false);
    }
  };
  // 底部出口：新开会话直接发送并关闭面板
  const sourceRepo = summary?.sourceRepo || null;
  const bugs = useMemo(() => bugIssues(lists.open ?? []), [lists.open]);
  const launchEvolve = () => {
    onStartInNewSession(EVOLVE_COMMAND);
    close();
  };
  const bugTitle = sourceRepo
    ? bugs.length > 0
      ? `在源码仓库 ${sourceRepo} 新建会话并直接发送 ${EVOLVE_COMMAND} bug 与 ${bugs.length} 个源码层问题`
      : `没有待处理的源码层问题（层级为「源码」）；有问题时会在源码仓库 ${sourceRepo} 新建会话`
    : undefined;
  const launchBugs = () => {
    if (!sourceRepo || bugs.length === 0) return;
    onStartInNewSession(bugCommand(bugs, (t) => targetLabel(summary, t)), sourceRepo);
    close();
  };

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = STATUS_TAB.indexOf(top);
    let n = i;
    if (e.key === 'ArrowRight') n = (i + 1) % STATUS_TAB.length;
    else if (e.key === 'ArrowLeft') n = (i - 1 + STATUS_TAB.length) % STATUS_TAB.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = STATUS_TAB.length - 1;
    else return;
    e.preventDefault();
    setTop(STATUS_TAB[n]!);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')[n]?.focus();
  };

  const issueCount = useMemo(() => (summary?.targets ?? []).reduce((n, t) => n + t.count, 0), [summary]);

  // 右列内容
  const visibleRows = shown.filter((s) => !selTarget || s.item.target === selTarget).sort((a, b) => byLastAt(a.item, b.item));
  const error = status ? errs[status] ?? null : null;
  const noData = status !== null && rawIssues === null;
  const allIssuesForChanges = [...shownIssues, ...(lists.open ?? []), ...(lists.watching ?? []), ...(lists.ignored ?? [])];
  const visibleChanges = (changes ?? [])
    .filter((c) => !selTarget || changeTargets(c, allIssuesForChanges).includes(selTarget))
    .sort((a, b) => b.at - a.at);
  const targetSummary = summary?.targets.find((t) => t.target === selTarget);

  return createPortal(
    <div ref={scrimRef} className="cz-evolve__scrim cz-modal-scrim">
      <div ref={panelRef} className="cz-evolve cz-modal" role="dialog" aria-modal="true" aria-label="自我优化" tabIndex={-1}>
        <header className="cz-evolve__head">
          <div className="cz-evolve__title">
            <span className="cz-evolve__title-ico"><Icon name="wand" size={15} /></span>
            <h2>自我优化</h2>
          </div>
          <div className="cz-evolve-seg" role="tablist" aria-label="问题状态" onKeyDown={onTabKey}>
            <LiquidCapsule activeKey={top} selector=".cz-evolve-seg__btn.is-active" axis="x" />
            {STATUS_TAB.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={t === top}
                tabIndex={t === top ? 0 : -1}
                className={`cz-evolve-seg__btn${t === top ? ' is-active' : ''}`}
                onClick={() => setTop(t)}
              >
                {TAB_LABEL[t]}
                {t === 'issues' && issueCount > 0 && <CountBadge className="cz-evolve-seg__n">{issueCount}</CountBadge>}
              </button>
            ))}
          </div>
          <div className="cz-evolve__head-acts">
            {!topologyActive && (
              <button type="button" className="cz-evolve-icon-btn" aria-label="刷新" title="刷新" onClick={refreshAll}>
                <Icon name="refresh" size={14} />
              </button>
            )}
            <button type="button" className="cz-evolve-icon-btn" aria-label="关闭" title="关闭" onClick={close}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>

        {top === 'issues' && (
          <div className="cz-evolve-subbar">
            <div className="cz-evolve-chips" role="radiogroup" aria-label="问题状态">
              {ISSUE_STATUS.map((s) => (
                <Chip
                  key={s}
                  size="sm"
                  role="radio"
                  aria-pressed={undefined}
                  aria-checked={s === issueStatus}
                  selected={s === issueStatus}
                  onClick={() => setIssueStatus(s)}
                >
                  {ISSUE_STATUS_LABEL[s]}
                </Chip>
              ))}
            </div>
          </div>
        )}
        {top === 'prompt' && (
          <div className="cz-evolve-subbar">
            <SegmentedControl
              size="sm"
              aria-label="Prompt 子页"
              value={promptTab}
              onChange={setPromptTab}
              items={PROMPT_TAB.map((t) => ({ value: t, label: PROMPT_TAB_LABEL[t] }))}
            />
          </div>
        )}
        {top === 'run' && (
          <div className="cz-evolve-subbar">
            <SegmentedControl
              size="sm"
              aria-label="运行子页"
              value={runTab}
              onChange={setRunTab}
              items={RUN_TAB.map((t) => ({ value: t, label: RUN_TAB_LABEL[t] }))}
            />
          </div>
        )}
        {top === 'network' && (
          <div className="cz-evolve-subbar">
            <SegmentedControl
              size="sm"
              aria-label="网络子页"
              value={netTab}
              onChange={setNetTab}
              items={NET_TAB.filter(t => t !== 'topology' || hasTopology).map((t) => ({ value: t, label: NET_TAB_LABEL[t] }))}
            />
          </div>
        )}

        <NetworkTopology active={topologyActive} />
        {top === 'prompt' ? (
          <PromptTab
            key={promptTab}
            section={promptTab}
            summary={summary}
            rev={rev}
            kick={promptKick}
            sessionId={sessionId}
            focusTarget={focusTarget}
            focusNonce={focusNonce}
            onNotice={flash}
            onJump={jump}
            onStart={(text) => {
              onStartInNewSession(text);
              close();
            }}
            onSection={setPromptTab}
          />
        ) : top === 'skills' ? (
          <SkillsTab
            kick={skillKick}
            rev={rev}
            initialTarget={focusTarget}
            focusNonce={focusNonce}
            contextSkills={contextSkills}
            onNotice={flash}
            onSkillMode={onSkillMode}
            onSkillModes={onSkillModes}
            onSkillRemove={onSkillRemove}
            onSkillReveal={onSkillReveal}
            onOpenStageSession={onOpenStageSession}
            onStageDock={onStageDock}
            stageDock={stageDock}
            onJump={jump}
          />
        ) : top === 'growth' ? (
          <GrowthTab kick={growthKick} rev={rev} onNotice={flash} />
        ) : top === 'run' && runTab === 'monitor' ? (
          <div className="cz-evolve__scroll">
            <MonitorTab active rev={rev} onJump={jump} onNotice={flash} />
          </div>
        ) : top === 'run' && runTab === 'metrics' ? (
          <div className="cz-evolve__scroll">
            <MetricsTab active kick={metricKick} />
          </div>
        ) : top === 'network' && netTab === 'proxy' ? (
          <div className="cz-evolve__scroll">
            <ProxySection
              active
              kick={netKick}
              onNotice={flash}
              onOptimize={(text) => {
                onStartInNewSession(text);
                close();
              }}
            />
          </div>
        ) : topologyActive ? null : top === 'network' ? (
          <div className="cz-evolve__scroll">
            <NetworkTab
              active
              kick={netKick}
              onNotice={flash}
              onFix={(text) => {
                onStartInNewSession(text);
                close();
              }}
            />
          </div>
        ) : top === 'memory' ? (
          <MemoryTab
            kick={memKick}
            rev={rev}
            onCurate={(wsKey, wsPath) => {
              onStartInNewSession(`${EVOLVE_COMMAND} memory:${wsKey}`, wsPath);
              close();
            }}
          />
        ) : (
          <div className="cz-evolve__body">
            <nav className="cz-evolve__aside" aria-label="内置对象">
              <div ref={listRef} className="cz-evolve__objs">
                <LiquidCapsule activeKey={effKey} selector=".cz-evolve-obj.is-active" axis={horizontal ? 'x' : 'y'} />
                {entries.map((e) => (
                  <div className="cz-evolve-obj-wrap" key={e.key}>
                  <button
                    type="button"
                    className={`cz-evolve-obj${e.key === effKey ? ' is-active' : ''}`}
                    aria-current={e.key === effKey}
                    onClick={() => setSel(e.key)}
                    title={e.target ? `${e.label}（${e.target}）` : e.label}
                  >
                    <span className="cz-evolve-obj__top">
                      <span className="cz-evolve-obj__name">{e.label}</span>
                      {e.severe && <span className="cz-evolve-dot is-severe" title="有严重问题" />}
                      {e.upstream.length > 0 && <span className="cz-evolve-tag is-up" title={`出厂版本有更新：${e.upstream.join('、')}`}>有更新</span>}
                      <Count value={e.count} className={`cz-evolve-obj__count${e.count === 0 ? ' is-zero' : ''}`} />
                    </span>
                    {tab === 'open' && summary && e.target && (
                      <Bar
                        p={e.count / Math.max(1, summary.threshold)}
                        tone={e.severe ? 'danger' : e.due ? 'warn' : 'accent'}
                        title={`${e.count} / ${summary.threshold}${e.due ? '，已达到优化阈值' : ''}`}
                      />
                    )}
                    {e.chars && (
                      <span className="cz-evolve-obj__chars">
                        <Bar
                          p={e.chars.current / Math.max(1, e.chars.limit)}
                          mark={e.chars.factory / Math.max(1, e.chars.limit)}
                          tone={charsTone(e.chars)}
                          title={`字数 ${e.chars.current} / 预算 ${e.chars.limit}（出厂 ${e.chars.factory}）`}
                        />
                        <span className="cz-evolve-obj__chars-t">{e.chars.current}/{e.chars.limit}</span>
                      </span>
                    )}
                  </button>
                  </div>
                ))}
                {entries.length === 0 && <div className="cz-evolve__aside-empty">{noData ? '读取中…' : '没有对象'}</div>}
              </div>
            </nav>

            <section className="cz-evolve__main" aria-live="polite">
              {tab === 'open' && selTarget && (
                <div className="cz-evolve-target">
                  <div className="cz-evolve-target__line">
                    <strong>{entry!.label}</strong>
                    <code>{selTarget}</code>
                  </div>
                  {targetSummary?.chars && (
                    <div className="cz-evolve-target__chars">
                      <span>字数</span>
                      <Bar
                        p={targetSummary.chars.current / Math.max(1, targetSummary.chars.limit)}
                        mark={targetSummary.chars.factory / Math.max(1, targetSummary.chars.limit)}
                        tone={charsTone(targetSummary.chars)}
                      />
                      <span className="cz-evolve-dim">
                        {targetSummary.chars.current} / 预算 {targetSummary.chars.limit}（出厂 {targetSummary.chars.factory}）
                      </span>
                    </div>
                  )}
                  {entry!.upstream.length > 0 && (
                    <div className="cz-evolve-target__note">
                      <Icon name="info" size={12} />
                      出厂版本有更新：{entry!.upstream.join('、')}。合并交给 /evolve 流程处理。
                    </div>
                  )}
                  {sourceMode && modifiedFiles.length > 0 && (
                    <div className="cz-evolve-promote">
                      {modifiedFiles.map((f) => (
                        <div className="cz-evolve-promote__row" key={f}>
                          <span className="cz-evolve-promote__file" title={f}>{f}</span>
                          <ConfirmActionButton
                            icon="undo"
                            text="回写为出厂版本"
                            className="cz-evolve-btn is-small"
                            safe
                            label={`把 ${f} 回写为出厂版本`}
                            confirmText="把你本地的改动回写为出厂版本？"
                            note="会改写仓库里的出厂文件。"
                            confirmLabel="回写"
                            requireConfirm
                            disabled={busy.has(f)}
                            onConfirm={() => void promote(f)}
                          />
                        </div>
                      ))}
                      <div className="cz-evolve-promote__hint">仓库 assets 的改动只对未本地修改的文件立即生效，已改过的需合并。</div>
                    </div>
                  )}
                </div>
              )}

              {error && noData && (
                <div className="cz-evolve-state is-error" role="alert">
                  <Icon name="alert" size={18} />
                  <div className="cz-evolve-state__title">暂时读不到问题清单</div>
                  <div className="cz-evolve-state__desc">{error}</div>
                  <button type="button" className="cz-evolve-btn is-primary" onClick={refreshAll}>重试</button>
                </div>
              )}
              {!error && noData && loading && (
                <div className="cz-evolve-state" aria-busy="true"><div className="cz-evolve-state__desc">读取中…</div></div>
              )}

              {tab === 'resolved' && !noData && (
                <div className="cz-evolve-changes">
                  {visibleChanges.map((c) => <ChangeCard key={c.id} change={c} busy={busy.has(c.id)} onRevert={(id) => void revert(id)} />)}
                  {visibleChanges.length === 0 && visibleRows.length === 0 && (
                    <div className="cz-evolve-state"><div className="cz-evolve-state__title">还没有已解决的改动</div><div className="cz-evolve-state__desc">优化完成后，改动的内容和原因会记在这里，可以随时回退。</div></div>
                  )}
                </div>
              )}

              {!noData && (tab !== 'resolved' || visibleRows.length > 0) && (
                <div className="cz-evolve__issues">
                  {tab === 'resolved' && <h3 className="cz-evolve-sec__title">已解决的问题<em>{visibleRows.length}</em></h3>}
                  {visibleRows.map(({ item, leaving, fresh }) => (
                    <IssueRow
                      key={item.id}
                      issue={item}
                      expanded={expanded.has(item.id) && !leaving}
                      leaving={leaving}
                      fresh={fresh}
                      busy={busy.has(item.id)}
                      onToggle={() => setExpanded((s) => { const n = new Set(s); if (n.has(item.id)) n.delete(item.id); else n.add(item.id); return n; })}
                      onStatus={(s) => void setStatus(item, s)}
                      onLayer={(l) => void setLayer(item, l)}
                      onJump={jump}
                      onNotice={flash}
                    />
                  ))}
                  {visibleRows.length === 0 && tab !== 'resolved' && (
                    <div className="cz-evolve-state">
                      <div className="cz-evolve-state__title">
                        {EMPTY_TEXT[tab as Exclude<ListStatus, 'resolved'>]?.[0]}
                      </div>
                      <div className="cz-evolve-state__desc">
                        {EMPTY_TEXT[tab as Exclude<ListStatus, 'resolved'>]?.[1]}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'open' && (
          <footer className="cz-evolve__foot">
            <span className="cz-evolve__foot-hint">
              {!sourceRepo
                ? <>新建会话并直接发送 <code>{EVOLVE_COMMAND}</code></>
                : bugs.length === 0 && lists.open !== undefined
                ? '没有待处理的源码层问题，「解决 bug」暂不可用'
                : <>点击后新建会话直接发送；「解决 bug」在 <code title={sourceRepo}>{sourceRepo}</code> 开会话</>}
            </span>
            <span className="cz-evolve__foot-acts">
              {sourceRepo && (
                // 窄宽度下底栏说明隐藏，目录写进 title；禁用的按钮在部分浏览器不出提示，外层再挂一份
                <span className="cz-evolve__foot-tip" title={bugs.length === 0 ? bugTitle : undefined}>
                  <button
                    type="button"
                    className="cz-evolve-btn is-bug"
                    disabled={bugs.length === 0}
                    title={bugTitle}
                    onClick={launchBugs}
                  >
                    <Icon name="bug" size={13} />
                    解决 bug
                    {bugs.length > 0 && <span className="cz-evolve-btn__n">{bugs.length}</span>}
                  </button>
                </span>
              )}
              <button
                type="button"
                className="cz-evolve-btn is-primary"
                title={`新建会话并直接发送 ${EVOLVE_COMMAND}：整理全部内置对象、全局注入、项目知识与记忆收件箱`}
                onClick={launchEvolve}
              >
                <Icon name="wand" size={13} />
                优化
              </button>
            </span>
          </footer>
        )}

        {notice && <div className="cz-evolve__notice" role="status" key={notice}>{notice}</div>}
      </div>
    </div>,
    document.body,
  );
}
