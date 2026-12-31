// 子代理列表：每行一个子代理（后端图标 + 标题 + 状态徽章 + 用时 / token / 花费 + 模型 + 类型胶囊 + 后台标 + 状态图标 + 运行中委派的停止按钮），点击打开子代理浮层。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { DelegateJobInfo, PriceTable, SubagentConfig, SubagentRun } from '@cosyee/shared';
import { type DelegateDisplayState, DELEGATE_STATE_LABEL, isDelegateUnfinished, resolveDelegateState } from '../../core/delegateState';
import { formatCredits, formatUsd, inferRunSource, sessionCost, sourceBrand } from '../context/cost';
import { formatTokens } from '../context/formatTokens';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon, type IconName } from '../icons/Icon';
import { useDelegateActions } from './delegateContext';
import { useFlowMeta } from './flowContext';
import { machineLabel, useLocalMachine } from '../../core/localMachine';
import { useRunModel } from './useRunModel';
import { formatDuration, runParams } from './format';
import type { ActivityRun } from './sessionActivity';
import { BACKEND_LABEL } from './subagentLabels';
import { useCollapseAnchor } from './useCollapseAnchor';

// 子代理标题文字特效：执行中流光（同状态行）；出错标红；完成保持正文色（图标已表示完成）
export const SUBAGENT_TITLE_CLASS: Record<SubagentRun['status'], string> = {
  running: 'cz-st-tool',
  unconfirmed: '',
  done: '',
  error: 'cz-st-error',
};

export const DELEGATE_ICON: Record<DelegateDisplayState, IconName> = {
  unconfirmed: 'question',
  running: 'agent-running',
  resuming: 'refresh',
  paused: 'pause',
  done: 'agent-done',
  error: 'agent-error',
  stopped: 'agent-stopped',
};

export const DELEGATE_ICON_CLASS: Partial<Record<DelegateDisplayState, string>> = {
  resuming: 'cz-agent-icon--resuming',
  paused: 'cz-agent-icon--paused',
};

export const DELEGATE_TITLE_CLASS: Record<DelegateDisplayState, string> = {
  unconfirmed: '',
  running: 'cz-st-tool',
  resuming: 'cz-st-waiting',
  paused: 'cz-st-paused',
  done: '',
  error: 'cz-st-error',
  stopped: 'cz-st-stopped',
};

/** 需要在行内显式展示状态胶囊的细化状态 */
export const DELEGATE_BADGE_STATE: Partial<Record<DelegateDisplayState, string>> = {
  unconfirmed: DELEGATE_STATE_LABEL.unconfirmed,
  resuming: DELEGATE_STATE_LABEL.resuming,
  paused: DELEGATE_STATE_LABEL.paused,
  stopped: DELEGATE_STATE_LABEL.stopped,
};

/** 工具编号可跨次复用，只有明确匹配当前任务的快照才允许控制。 */
export function matchingDelegateJob(run: SubagentRun, job?: DelegateJobInfo) {
  return run.delegate && !!run.taskId && job?.toolUseId === run.toolUseId && job.taskId === run.taskId ? job : undefined;
}

export function canStopDelegate(state: DelegateDisplayState, job?: DelegateJobInfo) {
  return isDelegateUnfinished(state) && !!job?.taskId && isDelegateUnfinished(job.state);
}

/** 行内用量：总 token（输入含缓存 + 输出）、花费（按价格表折算；Kiro CLI 只有 credits） */
export function runUsageSummary(run: SubagentRun, pricing: PriceTable | undefined, fallbackModel: string | undefined) {
  const points = run.cache ?? [];
  let tokens = 0;
  for (const p of points) tokens += p.input + p.create + p.read + (p.output ?? 0);
  const cost = pricing && points.length > 0 ? sessionCost({ points, table: pricing, fallbackModel }) : null;
  return { tokens, usd: cost?.total ?? 0, credits: cost?.credits ?? 0 };
}

/** 执行中 / 续跑中每秒刷新一次的当前时间；其他状态静止 */
function useTickingNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);
  return now;
}

const SubagentRow = memo(function SubagentRow({
  turnId,
  run,
  cfg,
  pricing,
  job,
  onOpenSubagent,
  onStop,
}: {
  turnId: string;
  run: SubagentRun;
  cfg?: SubagentConfig | null;
  pricing?: PriceTable;
  job?: DelegateJobInfo;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
  onStop?: (toolUseId: string, taskId: string) => void;
}) {
  const state = resolveDelegateState(run, job);
  const unfinished = isDelegateUnfinished(state);
  const stateBadge = state === 'stopped' && job?.stopEvidence
    ? { pending: '已请求停止', withdrawn: '已撤回', interrupted: '引擎已中断', completed: '停止时引擎已完成',
        failed: '引擎执行失败', unknown: '停止结果未确认' }[job.stopEvidence]
    : state === 'stopped' && job?.state === 'stopped' ? '宿主已停止等待' : DELEGATE_BADGE_STATE[state];
  const source = inferRunSource(run, cfg);
  const brand = sourceBrand(source);
  // 委派还没收到路线事件、也没有模型或用量信息时，不先画 Claude 品牌图标/后端名，用中性图标占位
  const routePending = run.delegate === true && !run.route && !run.model && !(run.cache && run.cache.length > 0);
  // 跨机协同（委派给另一台机器）：图标用跨机交互图标，不用推算出的后端品牌图标
  const remote = run.route?.backend === 'remote';
  const localMachine = useLocalMachine(remote);
  const remoteIsLocal = remote && machineLabel(run.route?.accountId ?? '', localMachine) === '本机';
  const backendLabel = routePending
    ? ''
    : remote ? (remoteIsLocal ? '本机' : BACKEND_LABEL.remote) : source === 'native' ? BACKEND_LABEL.claude : BACKEND_LABEL[source];
  const rawModel = runParams(run, cfg).model;
  const model = useRunModel(run.route, rawModel);
  const agentType = run.subagentType || (run.delegate !== true ? 'general-purpose' : '');

  const now = useTickingNow(state === 'running' || state === 'resuming');
  const startedAt = job?.startedAt ?? (run.turn.startedAt > 0 ? run.turn.startedAt : undefined);
  const endedAt = job?.endedAt ?? run.turn.endedAt;
  const durationMs = state === 'unconfirmed' || startedAt == null
    ? null
    : unfinished ? Math.max(0, now - startedAt) : endedAt != null ? Math.max(0, endedAt - startedAt) : null;
  const usage = useMemo(() => runUsageSummary(run, pricing, rawModel ?? undefined), [run, pricing, rawModel]);
  const durationText = durationMs !== null ? formatDuration(durationMs) : '';
  const tokensText = usage.tokens > 0 ? `${formatTokens(usage.tokens)} tokens` : '';
  const costText = usage.usd > 0 ? formatUsd(usage.usd) : usage.credits > 0 ? formatCredits(usage.credits) : '';
  const stats = [durationText, tokensText, costText].filter(Boolean);

  const meta = [stateBadge, backendLabel, model, agentType, ...stats].filter(Boolean).join(' · ');
  const tip = `${run.title}${meta ? `｜${meta}` : ''}（点击查看子代理会话）`;

  return (
    <li className="cz-flow__agent-item" data-delegate-state={state}>
      <button
        type="button"
        className="cz-flow__agent-row"
        title={tip}
        onClick={() => onOpenSubagent?.(turnId, run.toolUseId)}
      >
        {remote ? <Icon name="collab-pc" size={14} /> : routePending ? <Icon name="tool-agent" size={14} /> : <BrandIcon kind={brand} size={14} />}
        <span className="cz-flow__agent-title">
          <span className={DELEGATE_TITLE_CLASS[state]}>{run.title}</span>
        </span>
        {stateBadge && (
          <span className={`cz-flow__ptag cz-flow__agent-state cz-flow__agent-state--${state}`}>
            {stateBadge}
          </span>
        )}
        {stats.length > 0 && (
          <span className="cz-flow__agent-stats">
            {durationText && <span className="cz-flow__agent-stat cz-flow__agent-time">{durationText}</span>}
            {tokensText && <span className="cz-flow__agent-stat cz-flow__agent-tokens">{tokensText}</span>}
            {costText && <span className="cz-flow__agent-stat cz-flow__agent-cost">{costText}</span>}
          </span>
        )}
        {model && <span className="cz-flow__agent-model" title={rawModel}>{model}</span>}
        {agentType && <span className="cz-flow__ptag cz-flow__agent-type">{agentType}</span>}
        {run.background && unfinished && <span className="cz-flow__ptag cz-flow__agent-bg">后台</span>}
        <Icon name={DELEGATE_ICON[state]} size={14} className={DELEGATE_ICON_CLASS[state]} />
      </button>
      {/* 未结束的委派（running / resuming / paused）：行尾停止按钮（与整行的按钮并列，不嵌套） */}
      {onStop && canStopDelegate(state, job) && (
        <button
          type="button"
          className="cz-flow__icon-btn cz-flow__agent-stop"
          aria-label="停止委派任务"
          title="停止"
          onClick={() => job?.taskId && onStop(run.toolUseId, job.taskId)}
        >
          <Icon name="stop" size={12} />
        </button>
      )}
    </li>
  );
});

export const SubagentList = memo(function SubagentList({
  runs,
  delegates: snapshots,
  onOpenSubagent,
}: {
  runs: readonly ActivityRun[];
  delegates?: readonly DelegateJobInfo[];
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}) {
  const delegate = useDelegateActions();
  const { subagentConfig, pricing, delegates: contextJobs } = useFlowMeta();
  const delegates = snapshots ?? contextJobs;
  const [finishedOpen, setFinishedOpen] = useState(false);
  const foldRef = useRef<HTMLLIElement>(null);
  const captureFoldAnchor = useCollapseAnchor(finishedOpen, foldRef);
  const delegateByTool = useMemo(() => {
    if (!delegates || delegates.length === 0) return null;
    const map = new Map<string, DelegateJobInfo>();
    for (const j of delegates) map.set(j.toolUseId, j);
    return map;
  }, [delegates]);

  // 未结束的（running / resuming / paused）始终在列表上方逐行显示；已结束的保持原顺序，
  // 超过 3 条时在下方合成一行汇总，默认收起；展开状态留在组件 state，切会话时随 SessionDock 的 key 复位
  const visible: Array<{ turnId: string; run: SubagentRun; job?: DelegateJobInfo }> = [];
  const finished: Array<{ turnId: string; run: SubagentRun; job?: DelegateJobInfo }> = [];
  let doneCount = 0;
  let errorCount = 0;
  let stoppedCount = 0;
  for (const { turnId, run } of runs) {
    const job = matchingDelegateJob(run, delegateByTool?.get(run.toolUseId));
    const state = resolveDelegateState(run, job);
    if (state === 'unconfirmed' || isDelegateUnfinished(state)) {
      visible.push({ turnId, run, job });
    } else {
      finished.push({ turnId, run, job });
      if (state === 'error') errorCount += 1;
      else if (state === 'stopped') stoppedCount += 1;
      else doneCount += 1;
    }
  }
  const hasFold = finished.length > 3;
  const showFinished = !hasFold || finishedOpen;
  const renderRow = ({ turnId, run, job }: { turnId: string; run: SubagentRun; job?: DelegateJobInfo }) => (
    <SubagentRow
      key={run.toolUseId}
      turnId={turnId}
      run={run}
      cfg={subagentConfig}
      pricing={pricing}
      job={job}
      onOpenSubagent={onOpenSubagent}
      onStop={delegate?.stop}
    />
  );

  return (
    <ul className="cz-flow__agents-list">
      {visible.map(renderRow)}
      {hasFold && (
        <li
          ref={foldRef}
          className={`cz-flow__agent-item cz-flow__agents-fold-item${finishedOpen ? ' is-sticky' : ''}`}
        >
          <button
            type="button"
            className="cz-flow__agents-fold"
            aria-expanded={finishedOpen}
            title={finishedOpen ? '收起已结束的子代理' : '展开已结束的子代理'}
            onClick={() => {
              captureFoldAnchor();
              setFinishedOpen((open) => !open);
            }}
          >
            <span className="cz-flow__agents-fold-label">已结束 {finished.length}</span>
            <span className="cz-flow__agents-fold-counts">
              {doneCount > 0 && (
                <span className="cz-flow__agents-fold-count" data-delegate-state="done">
                  <Icon name={DELEGATE_ICON.done} size={14} />
                  {doneCount}
                </span>
              )}
              {errorCount > 0 && (
                <span
                  className="cz-flow__agents-fold-count cz-flow__agents-fold-count--error cz-st-error"
                  data-delegate-state="error"
                >
                  <Icon name={DELEGATE_ICON.error} size={14} />
                  {errorCount}
                </span>
              )}
              {stoppedCount > 0 && (
                <span className="cz-flow__agents-fold-count" data-delegate-state="stopped">
                  <Icon name={DELEGATE_ICON.stopped} size={14} />
                  {stoppedCount}
                </span>
              )}
            </span>
            <Icon name="chevron" size={14} open={finishedOpen} className="cz-flow__chev" />
          </button>
        </li>
      )}
      {showFinished && finished.map(renderRow)}
    </ul>
  );
});
