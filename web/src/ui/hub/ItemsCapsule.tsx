// 右上「事项胶囊」：待处理 / 进行中计数，点开右侧事项抽屉
import { StatusDot } from '../kit';
import { itemCounts, type HubItem } from './types';

export function ItemsCapsule({ items, open, onClick }: { items: readonly HubItem[]; open: boolean; onClick: () => void }) {
  const c = itemCounts(items);
  const waiting = c.attention + c.failed;
  return (
    <button type="button" className={`cz-hub-capsule${open ? ' is-open' : ''}`} onClick={onClick} aria-expanded={open} aria-label="事项">
      <span className="cz-hub-capsule__part">
        <StatusDot {...(waiting ? { color: 'var(--dot-attention)' } : { tone: 'muted' as const })} className={waiting ? 'cz-hub-breath' : ''} />
        待处理 <b>{waiting}</b>
      </span>
      <span className="cz-hub-capsule__sep" />
      <span className="cz-hub-capsule__part">
        <StatusDot tone={c.running ? 'ok' : 'muted'} />
        进行中 <b>{c.running}</b>
      </span>
    </button>
  );
}
