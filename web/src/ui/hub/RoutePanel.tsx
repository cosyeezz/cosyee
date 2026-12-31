import { Button } from '../kit';
import { PanelFrame } from './PanelFrame';
import { routeChoices, type HubAction, type HubItem, type RouteEntry, type Workspace } from './types';

interface RoutePanelProps {
  entry: RouteEntry;
  items: readonly HubItem[];
  workspaces: readonly Workspace[];
  onAction?: (action: HubAction) => void;
}

export function RoutePanel({ entry, items, workspaces, onAction }: RoutePanelProps) {
  const choices = routeChoices(entry, items, workspaces);
  const selected = choices.find(c => c.selected);
  const unavailable = !selected && (entry.selected || entry.frozen || !choices.length);
  const label = entry.signal === 'new' ? '新建任务？' : '补充已有任务？';
  return (
    <PanelFrame label={label} waiting footer={entry.selected && (
      <Button size="sm" variant="primary" disabled={!selected || !onAction}
        onClick={() => onAction?.({ type: 'route', key: entry.key, op: 'confirm' })}>
        {entry.frozen ? '重试确认' : entry.selected.kind === 'new' ? '确认新建' : '确认补充'}
      </Button>
    )}>
      <p className="cz-hub-result__concl">{entry.text}</p>
      {unavailable && <p role="status">目标不可用</p>}
      {selected && <p className="cz-hub-result__concl">{entry.frozen ? '仅可重试' : '已选'}：{selected.label}</p>}
      {!entry.frozen && <div className="cz-hub-choices">
        {choices.map(({ target, label, selected }) => selected ? null : (
          <button type="button" className="cz-hub-choice" disabled={!onAction}
            key={target.kind === 'new' ? `new:${target.workspaceId}` : `task:${target.itemId}`}
            onClick={() => onAction?.({ type: 'route', key: entry.key, op: 'pick', target })}>
            <span className="cz-hub-choice__name">{label}</span>
          </button>
        ))}
      </div>}
    </PanelFrame>
  );
}
