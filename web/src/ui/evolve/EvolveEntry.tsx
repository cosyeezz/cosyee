// 侧栏底部的自我优化入口：一个图标按钮，有对象达到阈值（due）时右上角亮一个强调色小圆点。
import { Icon } from '../icons/Icon';
import './EvolveEntry.css';

export function EvolveEntry({ due, onOpen }: { due: number; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="cz-sidebar__icon-btn cz-evolve-entry"
      title={due > 0 ? `自我优化：${due} 个对象可以优化了` : '自我优化'}
      aria-label={due > 0 ? `自我优化，${due} 个对象待优化` : '自我优化'}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <Icon name="wand" size={16} />
      {due > 0 && <span className="cz-evolve-entry__dot" aria-hidden="true" />}
    </button>
  );
}
