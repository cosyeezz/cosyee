// 子代理列表：每行一个子代理（状态图标 + 后端图标 + 标题 + 模型 + 类型胶囊 + 后台标 + 运行中委派的停止按钮），点击打开子代理浮层。
import { memo } from 'react';
import type { SubagentConfig, SubagentRun } from '@cosyee/shared';
import { inferRunSource, type SubagentCostSource } from '../context/cost';
import { BrandIcon, type BrandKind } from '../icons/BrandIcon';
import { Icon, type IconName } from '../icons/Icon';
import { useDelegateActions } from './delegateContext';
import { useFlowMeta } from './flowContext';
import { prettyModel, runParams } from './format';
import type { ActivityRun } from './sessionActivity';
import { BACKEND_LABEL } from './SubagentStatsDock';

const SUBAGENT_ICON: Record<SubagentRun['status'], IconName> = {
  running: 'agent-running',
  done: 'done',
  error: 'error',
};

// 子代理标题文字特效：执行中流光（同状态行）；出错标红；完成保持正文色（图标已表示完成）
export const SUBAGENT_TITLE_CLASS: Record<SubagentRun['status'], string> = {
  running: 'cz-st-tool',
  done: '',
  error: 'cz-st-error',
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
  const source = inferRunSource(run, cfg);
  const brand = sourceBrand(source);
  const backendLabel = source === 'native' ? BACKEND_LABEL.claude : BACKEND_LABEL[source];
  const model = prettyModel(runParams(run, cfg).model);
  const agentType = run.subagentType || (run.delegate !== true ? 'general-purpose' : '');
  const meta = [backendLabel, model, agentType].filter(Boolean).join(' · ');
  const tip = `${run.title}${meta ? `｜${meta}` : ''}（点击查看子代理会话）`;

  return (
    <li className="cz-flow__agent-item">
      <button
        type="button"
        className="cz-flow__agent-row"
        title={tip}
        onClick={() => onOpenSubagent?.(turnId, run.toolUseId)}
      >
        <Icon name={SUBAGENT_ICON[run.status]} size={14} />
        <BrandIcon kind={brand} size={14} />
        <span className="cz-flow__agent-title">
          <span className={SUBAGENT_TITLE_CLASS[run.status]}>{run.title}</span>
        </span>
        {model && <span className="cz-flow__agent-model">{model}</span>}
        {agentType && <span className="cz-flow__ptag cz-flow__agent-type">{agentType}</span>}
        {run.background && run.status === 'running' && <span className="cz-flow__ptag cz-flow__agent-bg">后台</span>}
      </button>
      {/* 执行中的委派：行尾停止按钮（与整行的按钮并列，不嵌套） */}
      {onStop && run.delegate === true && run.status === 'running' && (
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
