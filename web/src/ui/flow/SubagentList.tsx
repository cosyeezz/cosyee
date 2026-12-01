// 子代理列表：每行一个子代理（状态图标 + 后端图标 + 标题 + 模型 + 类型胶囊 + 后台标 + 运行中委派的停止按钮），点击打开子代理浮层。
import { memo } from 'react';
import type { DelegateJobState, SubagentConfig, SubagentRun } from '@cosyee/shared';
import { DELEGATE_STATE_LABEL, isDelegateUnfinished, resolveDelegateState } from '../../core/delegateState';
import { inferRunSource, type SubagentCostSource } from '../context/cost';
import { BrandIcon, type BrandKind } from '../icons/BrandIcon';
import { Icon, type IconName } from '../icons/Icon';
import { useDelegateActions } from './delegateContext';
import { useFlowMeta } from './flowContext';
import { prettyModel, runParams } from './format';
import type { ActivityRun } from './sessionActivity';
import { BACKEND_LABEL } from './SubagentStatsDock';

// 子代理标题文字特效：执行中流光（同状态行）；出错标红；完成保持正文色（图标已表示完成）
export const SUBAGENT_TITLE_CLASS: Record<SubagentRun['status'], string> = {
  running: 'cz-st-tool',
  done: '',
  error: 'cz-st-error',
};

export const DELEGATE_ICON: Record<DelegateJobState, IconName> = {
  running: 'agent-running',
  resuming: 'refresh',
  paused: 'pause',
  done: 'done',
  error: 'error',
  stopped: 'stopped',
};

export const DELEGATE_ICON_CLASS: Partial<Record<DelegateJobState, string>> = {
  resuming: 'cz-agent-icon--resuming',
  paused: 'cz-agent-icon--paused',
};

export const DELEGATE_TITLE_CLASS: Record<DelegateJobState, string> = {
  running: 'cz-st-tool',
  resuming: 'cz-st-waiting',
  paused: 'cz-st-paused',
  done: '',
  error: 'cz-st-error',
  stopped: 'cz-st-stopped',
};

/** 需要在行内显式展示状态胶囊的细化状态 */
export const DELEGATE_BADGE_STATE: Partial<Record<DelegateJobState, string>> = {
  resuming: DELEGATE_STATE_LABEL.resuming,
  paused: DELEGATE_STATE_LABEL.paused,
  stopped: DELEGATE_STATE_LABEL.stopped,
};

function sourceBrand(source: SubagentCostSource): BrandKind {
  if (source === 'native' || source === 'claude') return 'claude';
  if (source === 'kirocli') return 'kiro';
  return source;
}

const SubagentRow = memo(function SubagentRow({
  turnId,
  run,
  cfg,
  onOpenSubagent,
  onStop,
}: {
  turnId: string;
  run: SubagentRun;
  cfg?: SubagentConfig | null;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
  onStop?: (toolUseId: string) => void;
}) {
  const state = resolveDelegateState(run);
  const unfinished = isDelegateUnfinished(state);
  const stateBadge = DELEGATE_BADGE_STATE[state];
  const source = inferRunSource(run, cfg);
  const brand = sourceBrand(source);
  const backendLabel = source === 'native' ? BACKEND_LABEL.claude : BACKEND_LABEL[source];
  const model = prettyModel(runParams(run, cfg).model);
  const agentType = run.subagentType || (run.delegate !== true ? 'general-purpose' : '');
  const meta = [stateBadge, backendLabel, model, agentType].filter(Boolean).join(' · ');
  const tip = `${run.title}${meta ? `｜${meta}` : ''}（点击查看子代理会话）`;

  return (
    <li className="cz-flow__agent-item" data-delegate-state={state}>
      <button
        type="button"
        className="cz-flow__agent-row"
        title={tip}
        onClick={() => onOpenSubagent?.(turnId, run.toolUseId)}
      >
        <Icon name={DELEGATE_ICON[state]} size={14} className={DELEGATE_ICON_CLASS[state]} />
        <BrandIcon kind={brand} size={14} />
        <span className="cz-flow__agent-title">
          <span className={DELEGATE_TITLE_CLASS[state]}>{run.title}</span>
        </span>
        {stateBadge && (
          <span className={`cz-flow__ptag cz-flow__agent-state cz-flow__agent-state--${state}`}>
            {stateBadge}
          </span>
        )}
        {model && <span className="cz-flow__agent-model">{model}</span>}
        {agentType && <span className="cz-flow__ptag cz-flow__agent-type">{agentType}</span>}
        {run.background && unfinished && <span className="cz-flow__ptag cz-flow__agent-bg">后台</span>}
      </button>
      {/* 未结束的委派（running / resuming / paused）：行尾停止按钮（与整行的按钮并列，不嵌套） */}
      {onStop && run.delegate === true && unfinished && (
        <button
          type="button"
          className="cz-flow__icon-btn cz-flow__agent-stop"
          aria-label="停止委派任务"
          title="停止"
          onClick={() => onStop(run.toolUseId)}
        >
          <Icon name="stop" size={12} />
        </button>
      )}
    </li>
  );
});

export const SubagentList = memo(function SubagentList({
  runs,
  onOpenSubagent,
}: {
  runs: readonly ActivityRun[];
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}) {
  const delegate = useDelegateActions();
  const { subagentConfig } = useFlowMeta();
  return (
    <ul className="cz-flow__agents-list">
      {runs.map(({ turnId, run }) => (
        <SubagentRow
          key={run.toolUseId}
          turnId={turnId}
          run={run}
          cfg={subagentConfig}
          onOpenSubagent={onOpenSubagent}
          onStop={delegate?.stop}
        />
      ))}
    </ul>
  );
});
