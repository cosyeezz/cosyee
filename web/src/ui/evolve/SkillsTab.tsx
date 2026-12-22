// Skill 页（质感 B 方向正式实现）：
// 左列：合并 ContextUsage.skills 与 api.evolveSkills() 的来源分组列表 + 批量模式/移除 + 官方上游版本。
// 中列：头部（名称/模式/token/纳入成长/问题/文件位置）→ 五阶段条 → 阶段结果 → 优化记录 → 上报点 → 详情抽屉。
// 右列：当前阶段的对话，直接渲染主界面交过来的整块会话列（会话流 + 输入框及其下方全部能力）；「最大化」在主界面打开它。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  SKILL_PATTERN_LABEL,
  SKILL_STAGE_LABEL,
  SKILL_STAGES,
  type ContextSkill,
  type EvolveGrowthOverview,
  type EvolvePointStat,
  type EvolveSkillRow,
  type SkillCheck,
  type SkillConflictJob,
  type SkillMode,
  type SkillOptView,
  type SkillStageActionInput,
  type SkillStageKey,
  type SkillStageView,
  type SkillUpstreamInfo,
} from '@cosyee/shared';
import { api } from '../../core/api';
import { Chevron } from '../context/Fold';
import { Icon } from '../icons/Icon';
import { Button, SegmentedControl, Switch } from '../kit';
import { PointStatRow } from './PointStat';
import { ConflictView } from './skillopt/ConflictView';
import { RoundSummary } from './skillopt/RoundSummary';
import { SkillIssues } from './skillopt/SkillIssues';
import { SkillList } from './skillopt/SkillList';
import { StageRail } from './skillopt/StageRail';
import { StageResult } from './skillopt/StageResult';
import { DrawerSessionFlow } from './skillopt/DrawerSessionFlow';
import {
  fmtStageTime,
  fmtTok,
  fromUiMode,
  matchSkillId,
  mergeSkills,
  MODE_TEXT,
  Num,
  skillPolicyText,
  spot,
  STAGE_LIST,
  tokOf,
  toUiMode,
  vars,
  type DrawerState,
  type UiMode,
} from './skillopt/types';
import './SkillOpt.css';
import './EvolveTabs.css';

export interface SkillsTabProps {
  /** 头部刷新按钮的信号 */
  kick: number;
  /** 服务端推送计数：静默刷新 */
  rev: number;
  /** 初始选中的对象（target 或 ContextSkill.name） */
  initialTarget?: string | null;
  /** 面板已开时再次跳转的递增序号 */
  focusNonce?: number;
  /** 当前会话上下文里的 skills（来源、mode、tokens、removable、onDisk） */
  contextSkills?: readonly ContextSkill[];
  onNotice: (msg: string) => void;
  /** 跳到会话（问题行里的「定位」） */
  onJump: (sessionId: string) => void;
  onSkillMode?: (name: string, mode: SkillMode) => void;
  onSkillModes?: (modes: Record<string, SkillMode>) => void;
  onSkillRemove?: (name: string) => void;
  onSkillReveal?: (name: string) => void;
  /** 最大化：关掉面板，在主界面打开这个阶段会话（右栏「最大化」与历史抽屉「展开」同一条路） */
  onOpenStageSession?: (sessionId: string, cwd: string | null, target?: string | null) => void;
  /** 右栏要显示的阶段会话变了时上报（null = 当前 skill / 阶段没有对话，或离开 Skill 页）；不传时不显示右栏 */
  onStageDock?: (ref: { sessionId: string; cwd: string | null } | null) => void;
  /** 主界面交过来的会话列：sessionId 与右栏要显示的一致时才渲染 */
  stageDock?: { sessionId: string; node: ReactNode } | null;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function pickInitialStage(views: Record<SkillStageKey, SkillStageView>): number {
  const runIdx = SKILL_STAGES.findIndex((k) => views[k] === 'run');
  if (runIdx >= 0) return runIdx;
  const issueIdx = SKILL_STAGES.findIndex((k) => views[k] === 'issue');
  if (issueIdx >= 0) return issueIdx;
  const todoIdx = SKILL_STAGES.findIndex((k) => views[k] === 'todo');
  return todoIdx >= 0 ? todoIdx : 0;
}

export function SkillsTab({
  kick,
  rev,
  initialTarget,
  focusNonce = 0,
  contextSkills,
  onNotice,
  onJump,
  onSkillMode,
  onSkillModes,
  onSkillRemove,
  onSkillReveal,
  onOpenStageSession,
  onStageDock,
  stageDock,
}: SkillsTabProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const [rows, setRows] = useState<EvolveSkillRow[] | null>(null);
  const [points, setPoints] = useState<EvolvePointStat[]>([]);
  const [overview, setOverview] = useState<EvolveGrowthOverview | null>(null);
  const [upstream, setUpstream] = useState<SkillUpstreamInfo | null>(null);
  const [upstreamBusy, setUpstreamBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [growthBusy, setGrowthBusy] = useState(false);
  const [stageBusy, setStageBusy] = useState(false);
  /** 窄屏：对话是盖在页面上的一层，点「对话」展开、点返回收起；宽屏常驻右栏，这个状态不起作用 */
  const [chatOpen, setChatOpen] = useState(false);
  const [undoModes, setUndoModes] = useState<Record<string, SkillMode> | null>(null);

  const loadSkills = useCallback(() => {
    api.evolveSkills().then(
      (r) => {
        if (!alive.current) return;
        if (r && Array.isArray(r.skills)) {
          setRows(r.skills);
          setError(null);
        } else {
          setError('返回的数据格式不对');
        }
      },
      (e) => { if (alive.current) setError(errText(e)); },
    );
    api.evolveGrowthOverview().then(
      (r) => {
        if (!alive.current || !r) return;
        setOverview(r);
        setPoints(Array.isArray(r.points) ? r.points : []);
      },
      () => {},
    );
  }, []);

  useEffect(() => { loadSkills(); }, [loadSkills, kick, rev]);

  useEffect(() => {
    api.evolveUpstream().then(
      (u) => { if (alive.current && u && typeof u.commit === 'string') setUpstream(u); },
      () => {},
    );
  }, [kick]);

  const checkUpstream = useCallback(async () => {
    setUpstreamBusy(true);
    try {
      const u = await api.evolveUpstreamCheck();
      if (!alive.current) return;
      if (u && typeof u.commit === 'string') setUpstream(u);
      onNotice(u?.error ? `检查官方版本失败：${u.error}` : '已检查官方 skill-creator 版本');
    } catch (e) {
      if (alive.current) onNotice(`检查官方版本失败：${errText(e)}`);
    } finally {
      if (alive.current) setUpstreamBusy(false);
    }
  }, [onNotice]);

  const skills = useMemo(() => mergeSkills(contextSkills, rows), [contextSkills, rows]);

  // 触发冲突：打开时中列换成冲突视图、释放右栏；检测中每 3 秒轮询
  const [conflictsOn, setConflictsOn] = useState(false);
  const [conflictJob, setConflictJob] = useState<SkillConflictJob | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const loadConflicts = useCallback(() => {
    api.evolveTriggerConflicts().then(
      (j) => { if (alive.current && j && typeof j.status === 'string') setConflictJob(j); },
      () => {},
    );
  }, []);
  useEffect(() => { loadConflicts(); }, [loadConflicts, kick]);
  const conflictRunning = conflictJob?.status === 'running';
  useEffect(() => {
    if (!conflictRunning) return;
    const timer = window.setInterval(loadConflicts, 3000);
    return () => window.clearInterval(timer);
  }, [conflictRunning, loadConflicts]);
  const startConflicts = useCallback(async () => {
    setConflictBusy(true);
    try {
      const j = await api.evolveTriggerConflictsStart();
      if (alive.current && j) setConflictJob(j);
    } catch (e) {
      if (alive.current) onNotice(`发起冲突检测失败：${errText(e)}`);
    } finally {
      if (alive.current) setConflictBusy(false);
    }
  }, [onNotice]);

  // 响应 initialTarget / focusNonce：跳到对应 skill
  const appliedInitial = useRef<string | null>(null);
  useEffect(() => {
    if (!initialTarget || skills.length === 0) return;
    const key = `${focusNonce}:${initialTarget}`;
    if (appliedInitial.current === key) return;
    const matched = matchSkillId(skills, initialTarget);
    if (matched) {
      appliedInitial.current = key;
      setSelId(matched);
      setConflictsOn(false);
    }
  }, [initialTarget, focusNonce, skills]);

  // 同一个 skill 的 id 随列表来源变（合并上下文时是 cosyee:x，只有 evolve 行时是 skill:cosyee:x）：按 id / target / 名称匹配，
  // 免得右栏接上阶段会话、主界面换会话时上下文短暂为空，选中项跳回第一个，再触发右栏退回 → 选回 → 再接上的来回闪烁
  const effectiveId = matchSkillId(skills, selId) ?? skills[0]?.id ?? null;
  const sk = useMemo(
    () => (conflictsOn ? null : skills.find((s) => s.id === effectiveId) ?? null),
    [skills, effectiveId, conflictsOn],
  );

  // 当前 skill 的五阶段视图
  const [optView, setOptView] = useState<SkillOptView | null>(null);
  const [optFailed, setOptFailed] = useState<string | null>(null);
  const optTarget = sk && !sk.isPlugin && !sk.isProject ? sk.target : null;

  const loadOpt = useCallback((target: string) => {
    api.evolveSkillOpt(target).then(
      (v) => {
        if (!alive.current) return;
        if (v && v.target === target) setOptView(v);
        else setOptFailed(target);
      },
      () => alive.current && setOptFailed(target),
    );
  }, []);

  useEffect(() => {
    if (!optTarget) {
      setOptView(null);
      return;
    }
    setOptView((prev) => (prev?.target === optTarget ? prev : null));
    setOptFailed(null);
    loadOpt(optTarget);
  }, [optTarget, kick, rev, loadOpt]);

  // 进行中时每 3 秒轮询 skill-opt
  const anyRunning = useMemo(() => {
    if (!optView || optView.target !== optTarget) return false;
    return SKILL_STAGES.some((k) => optView.view[k] === 'run');
  }, [optView, optTarget]);

  useEffect(() => {
    if (!optTarget || !anyRunning) return;
    const timer = window.setInterval(() => loadOpt(optTarget), 3000);
    return () => window.clearInterval(timer);
  }, [optTarget, anyRunning, loadOpt]);

  // 合成当前展示用的五阶段视图（optView 未返回前先用 row.stages 兜底）
  const stageViews = useMemo<Record<SkillStageKey, SkillStageView>>(() => {
    if (optView && optView.target === optTarget) return optView.view;
    const base = sk?.stages ?? ['todo', 'todo', 'todo', 'todo', 'todo'];
    return {
      struct: base[0] ?? 'todo',
      cases: base[1] ?? 'todo',
      effect: base[2] ?? 'todo',
      improve: base[3] ?? 'todo',
      trigger: base[4] ?? 'todo',
    };
  }, [optView, optTarget, sk]);

  const stageAtMap = useMemo<Record<SkillStageKey, number | null>>(() => {
    if (optView && optView.target === optTarget) {
      return {
        struct: optView.stages.struct.finishedAt ?? null,
        cases: optView.stages.cases.finishedAt ?? null,
        effect: optView.stages.effect.finishedAt ?? null,
        improve: optView.stages.improve.finishedAt ?? null,
        trigger: optView.stages.trigger.finishedAt ?? null,
      };
    }
    const base = sk?.stageAt ?? [null, null, null, null, null];
    return {
      struct: base[0] ?? null,
      cases: base[1] ?? null,
      effect: base[2] ?? null,
      improve: base[3] ?? null,
      trigger: base[4] ?? null,
    };
  }, [optView, optTarget, sk]);

  const locks = optView && optView.target === optTarget ? optView.locks : {};

  // 选中阶段（切换 skill 时自动落到首个 进行中/有问题/未做 阶段）
  const [stage, setStage] = useState(0);
  const prevSkillId = useRef<string | null>(null);
  /** 从冲突视图点进来时直接落到「触发评估」，不按阶段状态挑 */
  const pendingStage = useRef<number | null>(null);
  useEffect(() => {
    if (!sk || prevSkillId.current === sk.id) return;
    prevSkillId.current = sk.id;
    setStage(pendingStage.current ?? pickInitialStage(stageViews));
    pendingStage.current = null;
  }, [sk, stageViews]);

  const prevStage = useRef(stage);
  const dx = stage === prevStage.current ? 0 : stage > prevStage.current ? 1 : -1;
  useEffect(() => { prevStage.current = stage; }, [stage]);

  const [blind, setBlind] = useState(false);
  const [histOpen, setHistOpen] = useState(false);
  const [pointsOpen, setPointsOpen] = useState(false);
  const [issuesNonce, setIssuesNonce] = useState(0);
  const [drawer, setDrawer] = useState<DrawerState>(null);

  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setDrawer(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [drawer]);

  // 纳入成长开关（乐观更新 + 失败回滚）
  const toggleGrowth = async (row: EvolveSkillRow, next: boolean) => {
    setGrowthBusy(true);
    setRows((l) => (l ?? []).map((x) => (x.target === row.target ? { ...x, included: next } : x)));
    try {
      await api.evolveSetGrowth(row.target, next);
      if (!alive.current) return;
      onNotice(next ? '已纳入成长' : '已移出成长');
      loadSkills();
    } catch (e) {
      if (!alive.current) return;
      setRows((l) => (l ?? []).map((x) => (x.target === row.target ? { ...x, included: !next } : x)));
      onNotice(`切换失败：${errText(e)}`);
    } finally {
      if (alive.current) setGrowthBusy(false);
    }
  };

  // 阶段开始 / 重做
  const handleStageStart = useCallback(async (stageKey: SkillStageKey, opts?: { note?: string; blind?: boolean }) => {
    if (!optTarget) return;
    setStageBusy(true);
    try {
      const res = await api.evolveStageStart({
        target: optTarget,
        stage: stageKey,
        ...(opts?.note ? { note: opts.note } : {}),
        ...(opts?.blind !== undefined ? { blind: opts.blind } : {}),
      });
      if (!alive.current) return;
      if (res?.view) setOptView(res.view);
      loadSkills();
      // 阶段会话已建好：res.view 里这个阶段带上了 sessionId，右栏随之切到它（窄屏直接展开对话层）
      if (res?.sessionId) setChatOpen(true);
    } catch (e) {
      if (alive.current) onNotice(`发起${SKILL_STAGE_LABEL[stageKey]}失败：${errText(e)}`);
    } finally {
      if (alive.current) setStageBusy(false);
    }
  }, [optTarget, loadSkills, onNotice]);

  // 阶段操作：跳过 / 重置 / 采用改动 / 放弃改动 / 撤销
  const handleStageAction = useCallback(async (stageKey: SkillStageKey, action: SkillStageActionInput['action']) => {
    if (!optTarget) return;
    setStageBusy(true);
    try {
      const res = await api.evolveStageAction({ target: optTarget, stage: stageKey, action });
      if (!alive.current) return;
      if (res?.view) setOptView(res.view);
      loadSkills();
      if (action === 'revert') {
        onNotice('已撤销');
      } else if (action === 'apply' && stageKey === 'improve') {
        onNotice('已采用正文改动');
      } else if (action === 'apply' && stageKey === 'trigger') {
        onNotice('已采用新的 description');
      } else if (action === 'discard') {
        onNotice('已放弃改动');
      } else if (action === 'skip') {
        onNotice(`已跳过${SKILL_STAGE_LABEL[stageKey]}`);
      }
    } catch (e) {
      if (alive.current) onNotice(`操作失败：${errText(e)}`);
    } finally {
      if (alive.current) setStageBusy(false);
    }
  }, [optTarget, loadSkills, onNotice]);

  // 批量模式（带撤销）
  const handleBatchMode = useCallback((names: string[], mode: SkillMode) => {
    if (!onSkillModes) return;
    const changes: Record<string, SkillMode> = {};
    const prev: Record<string, SkillMode> = {};
    for (const s of skills) {
      if (!names.includes(s.name) || !s.mode || s.mode === mode) continue;
      changes[s.name] = mode;
      prev[s.name] = s.mode;
    }
    if (Object.keys(changes).length === 0) return;
    setUndoModes(prev);
    onSkillModes(changes);
    onNotice(`已将 ${Object.keys(changes).length} 个 skill 的全局模式设为「${MODE_TEXT[toUiMode(mode)]}」`);
  }, [skills, onSkillModes, onNotice]);

  const handleUndoModes = useCallback(() => {
    if (!undoModes || !onSkillModes) return;
    onSkillModes(undoModes);
    setUndoModes(null);
    onNotice('已撤销全局模式的批量修改');
  }, [undoModes, onSkillModes, onNotice]);

  const handleBatchRemove = useCallback((names: string[]) => {
    if (!onSkillRemove) return;
    setUndoModes(null);
    for (const n of names) onSkillRemove(n);
  }, [onSkillRemove]);

  // 结构检查点击查看关联文件
  const handleOpenCheckFile = useCallback(async (check: SkillCheck) => {
    if (!check.file) {
      setDrawer({
        kind: 'text',
        title: check.rule,
        sub: `${check.by === 'program' ? '程序检查' : '模型检查'} · ${check.stale ? '待重新检查' : check.ok === true ? '通过' : check.ok === 'warn' ? '提醒' : '问题'}`,
        body: check.value || '无更多说明',
      });
      return;
    }
    const sub = `${check.rule} · ${check.value || check.file}`;
    if (sk && check.file === 'SKILL.md') {
      // 用 detail 接口读当前 SKILL.md（content 接口只认磁盘上的用户 skill，内置 skill 会 404）；
      // name / description 两项展示当前字段值，其余（含正文行数）展示正文全文
      try {
        const res = await api.getSkillDetail(sk.name);
        if (alive.current && res) {
          const fm = res.frontmatter ?? {};
          if (check.id === 'name_format') {
            const v = fm.name ?? '';
            setDrawer({ kind: 'text', title: 'name', sub, body: v || '（frontmatter 里没有 name）' });
            return;
          }
          if (check.id === 'description_valid') {
            const v = fm.description ?? '';
            setDrawer({ kind: 'text', title: 'description', sub, tok: v ? tokOf(v) : undefined, body: v || '（frontmatter 里没有 description）' });
            return;
          }
          if (res.body) {
            setDrawer({ kind: 'text', title: check.file, sub, tok: tokOf(res.body), body: res.body });
            return;
          }
        }
      } catch { /* 读不到文件时退回展示 value */ }
    }
    setDrawer({
      kind: 'text',
      title: check.file,
      sub,
      body: check.value ? `${check.file}\n\n${check.value}` : check.file,
    });
  }, [sk]);

  const activeStageKey = STAGE_LIST[stage]!.key;
  const activeStageView = stageViews[activeStageKey];
  const activeRecord = optView && optView.target === optTarget ? optView.stages[activeStageKey] : undefined;
  const activeLock = activeStageView === 'todo' ? locks[activeStageKey] ?? null : null;

  // 右栏：当前 skill 当前阶段的对话。上报给主界面，由它把会话列切到这个会话再交回来
  const dockId = optTarget && activeRecord?.sessionId ? activeRecord.sessionId : null;
  const dockCwd = dockId ? activeRecord?.sessionCwd ?? null : null;
  const dockRef = useRef(onStageDock);
  dockRef.current = onStageDock;
  // 换 skill 后阶段视图还没回来时先不报：否则主界面先退回原会话、数据到了再接上，整屏闪一下
  const dockReady = !optTarget || optView?.target === optTarget || optFailed === optTarget;
  useEffect(() => {
    if (!dockReady) return;
    dockRef.current?.(dockId ? { sessionId: dockId, cwd: dockCwd } : null);
  }, [dockId, dockCwd, dockReady]);
  useEffect(() => () => dockRef.current?.(null), []);
  const maximize = () => {
    if (dockId && onOpenStageSession) onOpenStageSession(dockId, dockCwd, optTarget);
  };
  // 会话列按自身高度限制弹出菜单（--center-h）；嵌在右栏里没有顶栏（--top-h: 0），高度量右栏自己的
  const chatBodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    const put = () => el.style.setProperty('--center-h', `${el.clientHeight}px`);
    put();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(put);
    ro.observe(el);
    return () => ro.disconnect();
  }, [optTarget, !!onStageDock]);
  const showChat = !!onStageDock && !!optTarget;

  const myPoints = useMemo(
    () => (sk?.target ? points.filter((p) => p.target === sk.target) : []),
    [points, sk?.target],
  );
  const history = optView && optView.target === optTarget ? optView.history : [];
  const pattern = (optView && optView.target === optTarget ? optView.pattern : undefined) ?? sk?.pattern;
  const patternLabel = pattern ? SKILL_PATTERN_LABEL[pattern] : null;
  const modeVal: UiMode | null = sk?.mode ? toUiMode(sk.mode) : null;

  return (
    <div className="so-page">
      <SkillList
        skills={skills}
        loading={rows === null && !contextSkills?.length && !error}
        selId={effectiveId}
        onSel={(id) => { setSelId(id); setConflictsOn(false); setDrawer(null); }}
        canBatchMode={!!onSkillModes}
        canBatchRemove={!!onSkillRemove}
        onBatchMode={handleBatchMode}
        onBatchRemove={handleBatchRemove}
        undoAvailable={!!undoModes}
        onUndo={handleUndoModes}
        upstream={upstream}
        upstreamBusy={upstreamBusy}
        onCheckUpstream={() => void checkUpstream()}
        conflict={{
          confirmed: conflictJob?.last ? conflictJob.last.pairs.filter((p) => p.confirmed).length : null,
          running: conflictRunning,
          on: conflictsOn,
          onOpen: () => { setConflictsOn(true); setDrawer(null); },
        }}
      />

      <div className="so-main" aria-live="polite">
        {error && skills.length === 0 && (
          <div className="cz-evolve-state is-error" role="alert">
            <Icon name="alert" size={18} />
            <div className="cz-evolve-state__title">暂时读不到 skill 列表</div>
            <div className="cz-evolve-state__desc">{error}</div>
            <Button variant="primary" onClick={loadSkills}>重试</Button>
          </div>
        )}

        {conflictsOn && (
          <ConflictView
            job={conflictJob}
            busy={conflictBusy}
            onStart={() => void startConflicts()}
            onPick={(t) => {
              const id = matchSkillId(skills, t);
              if (!id) {
                onNotice(`列表里没有 ${t}`);
                return;
              }
              const trig = SKILL_STAGES.indexOf('trigger');
              pendingStage.current = id === prevSkillId.current ? null : trig;
              setStage(trig);
              setSelId(id);
              setConflictsOn(false);
            }}
          />
        )}

        {sk && (
          <>
            <header className="so-head">
              <div className="so-head__id">
                <span className="so-head__name">{sk.short}</span>
                <span className="so-head__full">
                  {sk.kind === 'user' ? '自装' : sk.isProject ? '项目' : sk.name}
                  {patternLabel ? ` · ${patternLabel}` : ''}
                </span>
              </div>

              {sk.tokens !== null && (
                <div className="so-head__tok" title={`约 ${sk.tokens.toLocaleString()} tokens`}>
                  <b>
                    {sk.tokens >= 1000 ? (
                      <><Num value={sk.tokens / 1000} digits={1} />k</>
                    ) : (
                      <Num value={sk.tokens} />
                    )}
                  </b>
                  <span>tok</span>
                </div>
              )}

              {modeVal && onSkillMode && (
                <SegmentedControl
                  size="sm"
                  aria-label={sk.ctx?.skillPolicy ? '全局模式' : '模式'}
                  items={[
                    { value: 'on', label: '开' },
                    { value: 'manual', label: '手动' },
                    { value: 'off', label: '关' },
                  ]}
                  value={modeVal}
                  onChange={(m) => {
                    setUndoModes(null);
                    onSkillMode(sk.name, fromUiMode(m as UiMode));
                  }}
                />
              )}

              {sk.row && (
                <label
                  className="so-inline-switch cz-evolve-skill__switch"
                  title={sk.row.candidate ? '纳入成长：每轮汇报带上报点与成长页脚' : '这个对象不能纳入成长（没有可挂上报段的 SKILL.md）'}
                >
                  <Switch
                    size="sm"
                    tone="ok"
                    checked={sk.row.included}
                    disabled={!sk.row.candidate || growthBusy}
                    aria-label="纳入成长"
                    onCheckedChange={(v) => void toggleGrowth(sk.row!, v)}
                  />
                  纳入成长
                </label>
              )}

              <span className="so-head__extra">
                {showChat && (
                  <Button className="so-chat-toggle" size="sm" variant="ghost" onClick={() => setChatOpen(true)} title="展开这个阶段的对话">
                    <Icon name="message" size={12} />
                    对话
                  </Button>
                )}
                {sk.row && sk.row.openIssues > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => setIssuesNonce((n) => n + 1)}>
                    查看问题 {sk.row.openIssues}
                  </Button>
                )}
                {sk.onDisk && onSkillReveal && (
                  <button
                    type="button"
                    className="cz-evolve-icon-btn"
                    title="打开文件位置"
                    aria-label="打开文件位置"
                    onClick={() => onSkillReveal(sk.name)}
                  >
                    <Icon name="folder-reveal" size={14} />
                  </button>
                )}
              </span>
            </header>

            {sk.ctx?.skillPolicy && modeVal && (
              <div className="so-holdout__note">
                全局：{MODE_TEXT[modeVal]}（色点、开关和批量操作） · {skillPolicyText(sk.ctx.skillPolicy)}
              </div>
            )}

            {sk.isPlugin || sk.isProject || !optTarget ? (
              <div className="so-res">
                <div className="so-locked">
                  <span className="so-locked__ic"><Icon name="info" size={16} /></span>
                  <p>{sk.isPlugin ? '插件 skill 不支持优化，仅可在此调整加载模式（开 / 手动 / 关）。' : '项目 skill 暂不支持五阶段优化，仅可调整加载模式。'}</p>
                </div>
              </div>
            ) : (
              <>
                <StageRail
                  skillKey={sk.id}
                  views={stageViews}
                  stageAt={stageAtMap}
                  staleBy={optView && optView.target === optTarget ? optView.staleBy : sk.staleBy}
                  locks={locks}
                  stage={stage}
                  onSelect={setStage}
                />

                {optView && optView.target === optTarget && (optView.view.trigger === 'pass' || optView.view.trigger === 'issue') && (
                  <RoundSummary
                    optView={optView}
                    busy={stageBusy}
                    onSelectStage={setStage}
                    onStartEffect={(note) => void handleStageStart('effect', { note })}
                  />
                )}

                <div className="so-work is-solo">
                  <div key={`res-${sk.id}-${stage}`} className="so-swap" style={vars({ '--so-dx': dx })}>
                    <StageResult
                      optView={optView && optView.target === optTarget ? optView : null}
                      stageIndex={stage}
                      stageView={activeStageView}
                      busy={stageBusy}
                      blind={blind}
                      setBlind={setBlind}
                      onSelectStage={setStage}
                      onStart={(stKey, opts) => void handleStageStart(stKey, opts)}
                      onAction={(stKey, action) => void handleStageAction(stKey, action)}
                      onOpenDrawer={setDrawer}
                      onOpenCheckFile={(c) => void handleOpenCheckFile(c)}
                    />
                  </div>
                </div>

                <section className={`so-hist${histOpen ? ' is-open' : ''}`}>
                  <button type="button" className="so-hist__head" aria-expanded={histOpen} onClick={() => setHistOpen((v) => !v)}>
                    <span className="so-hist__title">优化记录</span>
                    <span className="so-hist__n">{history.length}</span>
                    {history[0] && (
                      <span className="so-hist__last">
                        最近 {fmtStageTime(history[0].at) ?? ''} · {SKILL_STAGE_LABEL[history[0].stage]}
                      </span>
                    )}
                    <Chevron open={histOpen} size={11} />
                  </button>
                  {histOpen && (
                    history.length > 0 ? (
                      <ol className="so-hist__list">
                        {history.map((h, i) => {
                          const atStr = fmtStageTime(h.at) ?? '';
                          const stLabel = SKILL_STAGE_LABEL[h.stage];
                          return (
                            <li key={`${h.at}-${i}`}>
                              <button
                                type="button"
                                className="so-hrow"
                                onPointerMove={spot}
                                onClick={() =>
                                  h.sessionId
                                    ? setDrawer({
                                        kind: 'session',
                                        title: `${stLabel} · ${atStr}`,
                                        sub: h.text,
                                        sessionId: h.sessionId,
                                        sessionCwd: h.sessionCwd,
                                      })
                                    : setDrawer({
                                        kind: 'text',
                                        title: `${stLabel} · ${atStr}`,
                                        sub: h.delta || stLabel,
                                        body: h.text,
                                      })
                                }
                              >
                                <span className="so-hrow__at">{atStr}</span>
                                <span className="so-hrow__st">{stLabel}</span>
                                <span className="so-hrow__t">{h.text}</span>
                                <span className="so-hrow__d">{h.delta ?? ''}</span>
                              </button>
                            </li>
                          );
                        })}
                      </ol>
                    ) : (
                      <p className="so-empty so-hist__empty">还没有优化记录。</p>
                    )
                  )}
                </section>

                {sk.row && (
                  <SkillIssues
                    key={sk.row.target}
                    target={sk.row.target}
                    rev={rev}
                    kick={kick}
                    openNonce={issuesNonce}
                    onJump={onJump}
                    onNotice={onNotice}
                  />
                )}

                {sk.row && (
                  <section className={`so-hist${pointsOpen ? ' is-open' : ''}`}>
                    <button type="button" className="so-hist__head" aria-expanded={pointsOpen} onClick={() => setPointsOpen((v) => !v)}>
                      <span className="so-hist__title">上报点</span>
                      <span className="so-hist__n">{sk.row.included ? myPoints.length : 0}</span>
                      <span className="so-hist__last">
                        {sk.row.included ? `${myPoints.length} 个声明点` : '未纳入成长'}
                      </span>
                      <Chevron open={pointsOpen} size={11} />
                    </button>
                    {pointsOpen && (
                      <div className="so-points">
                        {sk.row.included ? (
                          <div className="cz-evolve-points">
                            {myPoints.map((p) => <PointStatRow key={p.point} stat={p} />)}
                            {myPoints.length === 0 && (
                              <div className="cz-evolve-dim">{overview ? '这个 skill 还没有声明上报点' : '读取中…'}</div>
                            )}
                          </div>
                        ) : (
                          <div className="cz-evolve-dim">纳入成长后，skill 末尾会渲染上报段，并在这里统计命中与使用。</div>
                        )}
                      </div>
                    )}
                  </section>
                )}
              </>
            )}
          </>
        )}
      </div>

      {showChat && (
        <section className={`so-chat${chatOpen ? ' is-open' : ''}`} aria-label="阶段对话">
          <header className="so-chat__head">
            <button type="button" className="cz-evolve-icon-btn so-chat__back" aria-label="收起对话" onClick={() => setChatOpen(false)}>
              <Icon name="chevron-left" size={14} />
            </button>
            <span className="so-chat__title">{SKILL_STAGE_LABEL[activeStageKey]}</span>
            <span className="so-chat__sub">{dockId ? (activeStageView === 'run' ? '进行中' : '阶段对话') : '还没有对话'}</span>
            {dockId && onOpenStageSession && (
              <Button size="sm" variant="ghost" onClick={maximize} title="关掉面板，在主界面打开这个阶段会话">
                <Icon name="maximize" size={12} />
                最大化
              </Button>
            )}
          </header>
          <div className="so-chat__body" ref={chatBodyRef}>
            {dockId && stageDock?.sessionId === dockId ? (
              stageDock.node
            ) : (
              <div className="so-chat__empty">
                <Icon name="message" size={20} />
                <b>{dockId ? '正在打开阶段对话…' : '这个阶段还没有对话'}</b>
                {!dockId && <span>开始「{SKILL_STAGE_LABEL[activeStageKey]}」后，对话会显示在这里，可以直接接着聊。</span>}
              </div>
            )}
          </div>
        </section>
      )}

      <div className={`so-drawer-scrim${drawer ? ' is-on' : ''}`} onClick={() => setDrawer(null)} aria-hidden="true" />
      <aside className={`so-drawer${drawer ? ' is-on' : ''}`} aria-hidden={!drawer} aria-label="详情">
        {drawer && (
          <>
            <div className="so-drawer__head">
              <div className="so-drawer__id">
                <span className="so-drawer__title">{drawer.title}</span>
                <span className="so-drawer__sub">{drawer.sub}</span>
              </div>
              {drawer.kind === 'session' && onOpenStageSession && (
                <Button size="sm" variant="ghost" onClick={() => onOpenStageSession(drawer.sessionId, drawer.sessionCwd ?? null, optTarget)} title="关掉面板，在主界面打开这个阶段会话">
                  <Icon name="pop-out" size={12} />
                  展开
                </Button>
              )}
              {drawer.kind === 'text' && drawer.tok !== undefined && (
                <span className="so-drawer__tok"><b>{fmtTok(drawer.tok)}</b> tok</span>
              )}
              <button type="button" className="cz-evolve-icon-btn" aria-label="关闭" onClick={() => setDrawer(null)}>
                <Icon name="close" size={14} />
              </button>
            </div>
            {drawer.kind === 'session' ? (
              <DrawerSessionFlow sessionId={drawer.sessionId} sessionCwd={drawer.sessionCwd} />
            ) : (
              <pre className="so-drawer__body">{drawer.body}</pre>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
