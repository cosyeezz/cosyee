// 右上「事项胶囊」：待处理 / 进行中计数，点开右侧事项抽屉
import { StatusDot } from '../kit';
import { itemCounts } from './demoData';

export function ItemsCapsule({ open, onClick }: { open: boolean; onClick: () => void }) {
  const c = itemCounts();
  return (
    <button type="button" className={`cz-hub-capsule${open ? ' is-open' : ''}`} onClick={onClick} aria-expanded={open} aria-label="事项">
      <span className="cz-hub-capsule__part">
        <StatusDot color="var(--dot-attention)" className="cz-hub-breath" />
        待处理 <b>{c.attention + c.failed}</b>
      </span>
      <span className="cz-hub-capsule__sep" />
      <span className="cz-hub-capsule__part">
        <StatusDot tone="ok" />
        进行中 <b>{c.running}</b>
      </span>
    </button>
  );
}
