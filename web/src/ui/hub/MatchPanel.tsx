// 匹配卡：有把握时倒计时到自动派发；可暂停、重选、立即确定。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { Button, GhostButton } from '../kit';
import { CountNumber, PanelFrame } from './PanelFrame';
import { useCountdown } from './useCountdown';
import { sortItems, type HubAction, type HubItem, type MatchEntry, type Workspace } from './types';

export interface MatchPanelProps {
  entry: MatchEntry;
  items: readonly HubItem[];
  workspaces: readonly Workspace[];
  rate?: number;
  onAction?: (a: HubAction) => void;
}

function Live({ entry, items, workspaces, rate, onAction }: MatchPanelProps) {
  const [paused, setPaused] = useState(false);
  const [picking, setPicking] = useState(false);
  const hold = paused || picking;
  const confirm = () => onAction?.({ type: 'match', key: entry.key, op: 'confirm' });
  const left = useCountdown(entry.seconds, { paused: hold || !onAction, rate, onDone: confirm });
  const target = items.find((i) => i.id === entry.itemId);
  const ws = workspaces.find((w) => w.id === entry.workspaceId);
  const others = sortItems(items).filter((i) => i.id !== entry.itemId).slice(0, 4);
  const pick = (itemId: number | null) => onAction?.({ type: 'match', key: entry.key, op: 'pick', itemId });
  return (
    <PanelFrame
      label="交给谁"
      aside={ws?.name}
      footer={
        <>
          <GhostButton onClick={() => setPicking((v) => !v)} aria-expanded={picking}>重选</GhostButton>
          <span className="cz-hub-grow" />
          <GhostButton onClick={() => setPaused((v) => !v)} disabled={picking}>
            <Icon name={paused ? 'play' : 'pause'} size={13} /> {paused ? '继续' : '暂停'}
          </GhostButton>
          <Button size="sm" variant="primary" onClick={confirm} disabled={!onAction}>立即确定</Button>
        </>
      }
    >
      <div className="cz-hub-match">
        <CountNumber left={left} paused={hold} />
        <div className="cz-hub-match__to">
          <span className="cz-hub-match__title">{target ? `#${target.id} ${target.title}` : '新建任务'}</span>
          <span className="cz-hub-match__sub">{target ? '接着这个任务做' : `在 ${ws?.name ?? '默认工作空间'} 里新建`} · 把握 {entry.confidence}%</span>
        </div>
      </div>
      {picking && (
        <div className="cz-hub-opts">
          {others.map((i) => (
            <button key={i.id} type="button" className="cz-hub-opt" onClick={() => pick(i.id)}>
              <span className="cz-hub-opt__id">#{i.id}</span> {i.title}
            </button>
          ))}
          <button type="button" className="cz-hub-opt cz-hub-opt--ghost" onClick={() => pick(null)}>都不是，新建任务</button>
        </div>
      )}
    </PanelFrame>
  );
}

export function MatchPanel(p: MatchPanelProps) {
  return p.entry.settled ? <PanelFrame label="交给谁" settled={p.entry.settled} /> : <Live {...p} />;
}
