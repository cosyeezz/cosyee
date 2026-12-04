// 计划转新会话执行的提醒：放在回合正文里（状态行下方），不随展开区折叠。
import { memo } from 'react';
import type { Turn } from '@cosyee/shared';
import { displayTitle } from '../sidebar/sidebarUtil';
import { useFlowMeta } from './flowContext';

/** 这一轮里已转新会话执行的计划（按 ExitPlanMode 步骤顺序） */
export function turnPlanHandoffs(turn: Turn, handoffs: readonly { toolUseId: string; to: string }[] | undefined) {
  if (!handoffs?.length) return [];
  const out: { toolUseId: string; to: string }[] = [];
  for (const s of turn.steps) {
    if (s.kind !== 'tool' || s.name !== 'ExitPlanMode') continue;
    const h = handoffs.find((x) => x.toolUseId === s.id);
    if (h) out.push(h);
  }
  return out;
}

export const PlanHandoffNote = memo(function PlanHandoffNote({ to }: { to: string }) {
  const { findSession, onJumpSession } = useFlowMeta();
  const target = findSession?.(to);
  const title = target ? displayTitle(target.title) : '执行会话';
  return (
    <div className="cz-flow__plan-handoff">
      <span className="cz-flow__plan-handoff-label">已在新会话执行 →</span>
      {target?.dot && <span className={`cz-flow__plan-dot cz-flow__plan-dot--${target.dot}`} />}
      <span className="cz-flow__plan-handoff-title" title={title}>
        {title}
      </span>
      {onJumpSession && (
        <button type="button" className="ui-link cz-flow__plan-open" onClick={() => onJumpSession(to)}>
          打开
        </button>
      )}
    </div>
  );
});
