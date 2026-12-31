// 会话级活动区：放在会话流末尾（随内容滚动），依次以独立面板展示整个会话的会话往来（AgentAppend）、子代理、技能、MCP 与纪要。
// 每个面板各自：进行中展开，交付后收起成标题行（点标题行可再开合）；切换会话（sessionKey 变化）时通过 key 复位。
import { api } from '../../core/api';
import { memo, useCallback, useDeferredValue, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DelegateJobInfo, Turn } from '@cosyee/shared';
import { useActivitySummary } from '../../core/activitySummary';
import { useDecisionArchived, useDecisions } from '../../core/decisions';
import { resolveDelegateState } from '../../core/delegateState';
import { DecisionList, decisionActivity } from './DecisionPanel';
import { useFlowMeta } from './flowContext';
import { isTurnActive, subagentProgress } from './format';
import { McpList } from './McpPanel';
import { collectActivity, mergeActivitySummary } from './sessionActivity';
import { groupSkills, SkillList } from './SkillPanel';
import { AgentIcon, DecisionIcon, McpIcon, SkillIcon, TalkIcon } from './StatusIcons';
import { SubagentList } from './SubagentList';
import { TalkList } from './TalkPanel';
import { collectSessionMsgs, groupTalkThreads, mergeSessionMsgs } from './sessionTalk';
import { useCollapseAnchor } from './useCollapseAnchor';
import './flow.css';
import './status.css';
import './SessionDock.css';

export interface SessionDockProps {
  turns: readonly Turn[];
  sessionKey: string | null;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
  /** 点纪要详情「纠正」时把该条纪要带入输入框引用 */
  onCorrectDecision?: (text: string) => void;
  /** 已加载第一轮在全量里的序号（历史按轮懒加载）；与服务端汇总合并时用来区分已加载 / 未加载 */
  turnOffset?: number;
  /** 委派任务快照：汇总占位行的状态以它为准 */
  delegates?: readonly DelegateJobInfo[];
}

/** 一个面板：标题行 + 列表。默认跟随 live 开合；用户点过就按用户的，live 翻转时回到默认 */
function DockPanel({ className, icon, busy, label, live, children }: {
  className?: string;
  icon: ReactNode;
  /** 标题文字流光 */
  busy: boolean;
  label: string;
  live: boolean;
  children: ReactNode;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [prevLive, setPrevLive] = useState(live);
  if (prevLive !== live) {
    setPrevLive(live);
    setUserOpen(null);
  }
  const open = userOpen ?? live;
  const id = useId();
  const hasBody = children != null;
  const expanded = open && hasBody;
  const headRef = useRef<HTMLButtonElement>(null);
  const captureAnchor = useCollapseAnchor(expanded, headRef);
  return (
    <div className={`cz-flow__agents${className ? ` ${className}` : ''}`}>
      <button
        ref={headRef}
        type="button"
        className={`cz-flow__agents-head cz-dock__head${expanded ? ' is-sticky' : ''}`}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => {
          captureAnchor();
          setUserOpen(!open);
        }}
      >
        {icon}
        <span className={`cz-dock__label${busy ? ' cz-st cz-st-compacting' : ''}`}>{label}</span>
      </button>
      {expanded && <div id={id}>{children}</div>}
    </div>
  );
}

export const SessionDock = memo(function SessionDock({ turns, sessionKey, onOpenSubagent, onCorrectDecision, turnOffset = 0, delegates }: SessionDockProps) {
  const { mcpServers } = useFlowMeta();
  // 以服务端汇总为准（懒加载下已加载轮次不全）：已加载轮的实时数据优先，没加载的用汇总补齐；
  // 流式期间用 deferredTurns 让出主线程，避免每帧重扫全部轮次
  const deferredTurns = useDeferredValue(turns);
  const summary = useActivitySummary(sessionKey);
  const decisions = useDecisions(sessionKey);
  const decisionItems = decisions ?? [];
  const decisionArchived = useDecisionArchived(sessionKey);
  const loadDetail = useCallback(async (n: string) => sessionKey ? (await api.noteDetail(sessionKey, n)).text : null, [sessionKey]);
  const { busy: decisionBusy } = useMemo(() => decisionActivity(deferredTurns), [deferredTurns]);
  const local = useMemo(() => collectActivity(deferredTurns, mcpServers), [deferredTurns, mcpServers]);
  const activity = useMemo(
    () => mergeActivitySummary(local, deferredTurns, summary, { turnOffset, mcpServers, delegates }),
    [local, deferredTurns, summary, turnOffset, mcpServers, delegates],
  );
  const skillGroups = useMemo(() => groupSkills(activity.skills), [activity.skills]);
  const { subProg, running, paused, unconfirmed } = useMemo(() => {
    const subProg = subagentProgress(activity.runs.map((a) => a.run));
    let running = 0, paused = 0, unconfirmed = 0;
    for (const { run } of activity.runs) {
      if (run.status === 'unconfirmed') unconfirmed++;
      if (run.status !== 'running') continue;
      if (resolveDelegateState(run) === 'paused') paused++;
      else running++;
    }
    return { subProg, running, paused, unconfirmed };
  }, [activity.runs]);
  const localTalk = useMemo(() => collectSessionMsgs(deferredTurns, turnOffset), [deferredTurns, turnOffset]);
  const talkMsgs = useMemo(() => mergeSessionMsgs(localTalk, summary, turnOffset), [localTalk, summary, turnOffset]);
  const threads = useMemo(() => groupTalkThreads(talkMsgs), [talkMsgs]);
  // 进行中：有消息正在发送，或进行中的轮里收发过消息
  const talkLive = useMemo(() => {
    if (talkMsgs.some((m) => m.status === 'sending')) return true;
    const activeTurns = new Set<number>();
    deferredTurns.forEach((t, i) => { if (isTurnActive(t)) activeTurns.add(turnOffset + i); });
    return activeTurns.size > 0 && talkMsgs.some((m) => activeTurns.has(m.turn));
  }, [talkMsgs, deferredTurns, turnOffset]);

  const hasTalk = threads.length > 0;
  const hasRuns = activity.runs.length > 0;
  const hasSkills = skillGroups.length > 0;
  const hasMcp = activity.mcp.length > 0;
  const hasDecisions = decisionItems.length > 0 || decisionBusy;
  if (!hasTalk && !hasRuns && !hasSkills && !hasMcp && !hasDecisions) return null;

  const talkSending = threads.some((t) => t.sending);
  const talkSent = talkMsgs.filter((m) => m.dir === 'out').length;
  const skillLoading = hasSkills && skillGroups.some((g) => g.status === 'loading');
  const mcpRunning = hasMcp && activity.mcp.some((g) => g.running);
  const mixedLabel = unconfirmed > 0 ? [
    `${unconfirmed} 个状态未确认`,
    running && `${running} 个执行中`,
    paused && `${paused} 个已暂停`,
    subProg.finished && `${subProg.finished} 个已结束`,
  ].filter(Boolean).join(' · ') : '';

  return (
    <div className="cz-dock" key={sessionKey ?? ''}>
      {hasTalk && (
        <DockPanel
          className="cz-flow__talk"
          icon={<TalkIcon size={18} className={talkSending ? undefined : 'is-still'} />}
          busy={talkSending}
          label={`与 ${threads.length} 个会话往来 · 发出 ${talkSent} 条 · 收到 ${talkMsgs.length - talkSent} 条`}
          live={talkLive}
        >
          <TalkList threads={threads} />
        </DockPanel>
      )}
      {hasRuns && (
        <DockPanel
          icon={<AgentIcon size={18} className={running ? undefined : 'is-still'} />}
          busy={running > 0}
          label={mixedLabel ? `子代理 · ${mixedLabel}` :
            subProg.allDone
              ? `${subProg.total} 个子代理已完成`
              : !running
                ? `${subProg.total} 个子代理已暂停 ${subProg.finished}/${subProg.total}`
                : `${subProg.total} 个子代理执行中 ${subProg.finished}/${subProg.total}`
          }
          live={activity.live.runs}
        >
          <SubagentList runs={activity.runs} delegates={delegates} onOpenSubagent={onOpenSubagent} />
        </DockPanel>
      )}
      {hasSkills && (
        <DockPanel
          className="cz-flow__skills"
          icon={<SkillIcon size={18} className={skillLoading ? undefined : 'is-still'} />}
          busy={skillLoading}
          label={skillLoading ? `正在加载技能 … 共 ${skillGroups.length} 个` : `已加载 ${skillGroups.length} 个技能`}
          live={activity.live.skills}
        >
          <SkillList groups={skillGroups} />
        </DockPanel>
      )}
      {hasMcp && (
        <DockPanel
          className="cz-flow__mcp"
          icon={<McpIcon size={18} className={mcpRunning ? undefined : 'is-still'} />}
          busy={mcpRunning}
          label={`调用了 ${activity.mcp.length} 个 MCP 服务`}
          live={activity.live.mcp}
        >
          <McpList groups={activity.mcp} />
        </DockPanel>
      )}
      {hasDecisions && (
        <DockPanel
          className="cz-flow__decisions"
          icon={<DecisionIcon size={18} className={decisionBusy ? undefined : 'is-still'} />}
          busy={decisionBusy}
          label={
            (decisionBusy
              ? (decisionItems.length > 0 ? `正在记录纪要 … 共 ${decisionItems.length} 条` : '正在记录纪要 …')
              : `已记录 ${decisionItems.length} 条纪要`) + (decisionArchived > 0 ? ` · 已归档 ${decisionArchived} 条` : '')
          }
          live={false}
        >
          {decisionItems.length > 0
            ? <DecisionList items={decisionItems} onCorrect={onCorrectDecision} sessionId={sessionKey} archived={decisionArchived} loadDetail={loadDetail} />
            : null}
        </DockPanel>
      )}
    </div>
  );
});
