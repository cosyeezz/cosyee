// 会话计划标记：pending=待审批（强调色），approved=已执行（弱色），handoff=已转新会话执行（图标+小箭头），dropped=未执行（更淡）。
import type { PlanStatus } from '@cosyee/shared';
import { Icon } from '../icons/Icon';

export const PLAN_STATUS_TEXT: Record<PlanStatus, string> = {
  pending: '计划：待审批',
  approved: '计划：已执行',
  handoff: '计划：已转新会话执行',
  dropped: '计划：未执行',
};

export function PlanMark({ status, className }: { status: PlanStatus; className?: string }) {
  const label = PLAN_STATUS_TEXT[status];
  const cls = ['cz-plan-mark', `cz-plan-mark--${status}`, className].filter(Boolean).join(' ');
  return (
    <span className={cls} data-plan-status={status} title={label} aria-label={label}>
      <Icon name="plan" size={13} />
      {status === 'handoff' && <Icon name="arrow-right" size={10} className="cz-plan-mark__arrow" />}
    </span>
  );
}
