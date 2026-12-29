// 意图卡：做完是什么样、影响什么；倒计时到自动确认，点「改一下」停住倒计时。
import { useState } from 'react';
import { Button, GhostButton } from '../kit';
import { CountNumber, PanelFrame } from './PanelFrame';
import { ReplyBox } from './ReplyBox';
import { useCountdown } from './useCountdown';
import type { HubAction, HubItem, HubSubmission, IntentEntry } from './types';

export interface IntentPanelProps {
  entry: IntentEntry;
  item?: HubItem;
  rate?: number;
  manual?: boolean;
  onAction?: (a: HubAction) => HubSubmission;
}

function Live({ manual, entry, item, rate, onAction }: IntentPanelProps) {
  const [editing, setEditing] = useState(false);
  const confirm = () => onAction?.({ type: 'intent', key: entry.key, op: 'confirm' });
  const left = useCountdown(entry.seconds, { paused: !!manual || editing || !onAction, rate, onDone: confirm });
  return (
    <PanelFrame
      label="我的理解"
      itemId={entry.itemId}
      title={item?.title}
      aside={item?.project}
      footer={
        <>
          {!manual && <><CountNumber left={left} paused={editing} />
            <span className="cz-hub-panel__hint">到时自动开始</span></>}
          <span className="cz-hub-grow" />
          <GhostButton onClick={() => setEditing((v) => !v)} aria-expanded={editing}>改一下</GhostButton>
          <Button size="sm" variant="primary" onClick={confirm} disabled={!onAction || editing}>{manual ? '确认意图' : '没错，开始'}</Button>
        </>
      }
    >
      <p className="cz-hub-result__concl">{entry.goal}</p>
      <ul className="cz-hub-points">
        {entry.effects.map((e) => <li key={e}>{e}</li>)}
      </ul>
      {editing && (
        <ReplyBox label="纠正理解" placeholder="哪里不对，直接说" onSend={onAction && ((text) => onAction({ type: 'intent', key: entry.key, op: 'correct', text }))} />
      )}
    </PanelFrame>
  );
}

export function IntentPanel(p: IntentPanelProps) {
  return p.entry.settled ? <PanelFrame label="我的理解" settled={p.entry.settled} /> : <Live {...p} />;
}
