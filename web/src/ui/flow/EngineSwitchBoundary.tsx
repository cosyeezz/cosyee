import { useId } from 'react';
import { Button } from '../kit';
import './flow.css';
import './EngineSwitchBoundary.css';

export type EngineSwitchBoundaryProps =
  | { kind: 'switch'; from: string; to: string; summary: string; expanded: boolean; onExpandedChange(expanded: boolean): void }
  | { kind: 'missing'; engine: string; reason: string };

export function EngineSwitchBoundary(props: EngineSwitchBoundaryProps) {
  const id = useId();
  if (props.kind === 'missing') return (
    <div className="cz-flow__divider cz-engine-boundary" role="note">
      <span>这一段（{props.engine}）打不开：{props.reason}</span>
    </div>
  );
  if (!props.summary.trim()) return (
    <div className="cz-flow__divider cz-engine-boundary" role="note"><span>缺少整理说明</span></div>
  );
  return (
    <div role="note" aria-label="更换引擎">
      <div className="cz-flow__divider cz-engine-boundary">
        <span>已从{props.from}换到{props.to}</span>
        <Button variant="ghost" size="sm" aria-expanded={props.expanded} aria-controls={id}
          onClick={() => props.onExpandedChange(!props.expanded)}>{props.expanded ? '收起说明' : '查看说明'}</Button>
      </div>
      <div className="cz-engine-boundary__summary" id={id} hidden={!props.expanded}>
        {props.expanded && props.summary}
      </div>
    </div>
  );
}
