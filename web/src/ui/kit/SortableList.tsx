// 可排序的折叠卡片列表：每项折叠时是一条长块（前面拖动把手 + 摘要 + 后面删除），点摘要展开编辑内容。
// 拖把手改顺序（鼠标、触屏都直接拖；键盘聚焦把手后用 ↑ / ↓ 移动），顺序即优先级，由调用方落盘。
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from './IconButton';

export interface SortableListItem {
  /** 稳定 id：重排、展开状态都按它记 */
  id: string;
  /** 折叠时整条显示的内容（单行，超长省略） */
  summary: ReactNode;
  /** 展开后的编辑内容；不传则这一项不能展开 */
  content?: ReactNode;
  /** 能否删除（默认可删） */
  removable?: boolean;
  /** 删除按钮的可访问名称 */
  removeLabel?: string;
}

export interface SortableListProps {
  items: readonly SortableListItem[];
  /** 列表的可访问名称，也用于把手的说明 */
  label: string;
  /** 拖完 / 键盘移动后的新顺序（id 列表） */
  onReorder: (ids: string[]) => void;
  onRemove?: (id: string) => void;
  /** 初始展开的项（之后由组件自己管；新出现的 id 在这里时也会展开） */
  defaultOpenIds?: readonly string[];
  /** 列表下方的内容（如「+ 添加」按钮） */
  footer?: ReactNode;
  /** 禁用拖动和键盘重排 */
  disabled?: boolean;
  className?: string;
}

interface DragState {
  id: string;
  from: number;
  to: number;
  dy: number;
  /** 被拖项的高度 + 行间距：其它项让位时移动的距离 */
  step: number;
}

/** 按下后移动超过这么多像素才算开始拖（鼠标）；把手禁用了触屏滚动，触屏同样按这个阈值 */
const DRAG_THRESHOLD = 4;

export function SortableList({ items, label, onReorder, onRemove, defaultOpenIds, footer, disabled, className }: SortableListProps) {
  const baseId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(defaultOpenIds ?? []));
  const [drag, setDrag] = useState<DragState | null>(null);
  /** 落下的那一帧关掉让位动画，避免各项从让位位置再滑回来 */
  const [settling, setSettling] = useState(false);
  const focusAfter = useRef<string | null>(null);
  const seen = useRef<ReadonlySet<string>>(new Set(items.map((i) => i.id)));

  // 新出现且在 defaultOpenIds 里的项（如刚添加的）自动展开
  useEffect(() => {
    const prev = seen.current;
    const added = items.filter((i) => !prev.has(i.id) && defaultOpenIds?.includes(i.id)).map((i) => i.id);
    seen.current = new Set(items.map((i) => i.id));
    if (added.length) setOpen((s) => new Set([...s, ...added]));
  }, [items, defaultOpenIds]);

  useLayoutEffect(() => {
    if (!settling) return;
    const r = requestAnimationFrame(() => setSettling(false));
    return () => cancelAnimationFrame(r);
  }, [settling]);

  // 键盘移动后把焦点还给同一项的把手
  useLayoutEffect(() => {
    const id = focusAfter.current;
    if (!id) return;
    focusAfter.current = null;
    const handles = listRef.current?.querySelectorAll<HTMLElement>('[data-sortable-handle]') ?? [];
    [...handles].find((h) => h.dataset.sortableHandle === id)?.focus();
  });

  const ids = items.map((i) => i.id);
  const move = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || to >= ids.length) return;
    const next = ids.slice();
    const [m] = next.splice(from, 1);
    next.splice(to, 0, m!);
    onReorder(next);
  };

  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const onHandleDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (disabled || e.button !== 0 || items.length < 2) return;
    const list = listRef.current;
    if (!list) return;
    const els = Array.from(list.querySelectorAll<HTMLElement>(':scope > .ui-sortable__item'));
    const from = ids.indexOf(id);
    const self = els[from];
    if (!self) return;
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    // offsetTop 不受 transform 影响：让位动画进行中也按原位置判断
    const mids = els.map((el) => el.offsetTop + el.offsetHeight / 2);
    const top = self.offsetTop;
    const h = self.offsetHeight;
    const step = h + gap;
    const sy = e.clientY;
    let state: DragState | null = null;
    const pointerId = e.pointerId;
    const handle = e.currentTarget;

    const targetIndex = (dy: number) => {
      const center = top + dy + h / 2;
      let to = 0;
      mids.forEach((m, i) => {
        if (i !== from && m < center) to++;
      });
      return to;
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dy = ev.clientY - sy;
      if (!state) {
        if (Math.abs(dy) < DRAG_THRESHOLD) return;
        try { handle.setPointerCapture(pointerId); } catch { /* 已松开 */ }
      }
      ev.preventDefault();
      // 不拖出列表上下沿太远
      const min = -top - h / 2;
      const max = (els[els.length - 1]!.offsetTop + els[els.length - 1]!.offsetHeight) - top - h / 2;
      const cy = Math.max(min, Math.min(max, dy));
      state = { id, from, to: targetIndex(cy), dy: cy, step };
      setDrag(state);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (!state) return;
      const s = state;
      state = null;
      setSettling(true);
      setDrag(null);
      if (commit) move(s.from, s.to);
    };
    const onUp = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(true); };
    const onCancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(false); };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const onHandleKey = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    const to = e.key === 'ArrowUp' ? index - 1 : e.key === 'ArrowDown' ? index + 1 : -1;
    if (to < 0 || to >= items.length) return;
    e.preventDefault();
    focusAfter.current = ids[index]!;
    move(index, to);
  };

  const shiftOf = (i: number): number => {
    if (!drag) return 0;
    if (i === drag.from) return drag.dy;
    if (drag.from < drag.to && i > drag.from && i <= drag.to) return -drag.step;
    if (drag.to < drag.from && i >= drag.to && i < drag.from) return drag.step;
    return 0;
  };

  const classes = ['ui-sortable', drag ? 'is-sorting' : '', settling ? 'is-settling' : '', className ?? ''].filter(Boolean).join(' ');

  return (
    <div className={classes}>
      <ul ref={listRef} className="ui-sortable__list" aria-label={label}>
        {items.map((item, i) => {
          const isOpen = !!item.content && open.has(item.id);
          const panelId = `${baseId}-${i}`;
          const dragging = drag?.id === item.id;
          const shift = shiftOf(i);
          return (
            <li
              key={item.id}
              className={`ui-sortable__item${isOpen ? ' is-open' : ''}${dragging ? ' is-dragging' : ''}`}
              style={shift ? { transform: `translateY(${shift}px)` } : undefined}
            >
              <div className="ui-sortable__head">
                <button
                  type="button"
                  className="ui-sortable__handle"
                  data-sortable-handle={item.id}
                  aria-label={`拖动调整顺序：${label}第 ${i + 1} 项，共 ${items.length} 项（↑ ↓ 移动）`}
                  title="拖动调整顺序"
                  disabled={disabled || items.length < 2}
                  onPointerDown={(e) => onHandleDown(e, item.id)}
                  onKeyDown={(e) => onHandleKey(e, i)}
                >
                  <Icon name="grip" size={14} />
                </button>
                {item.content ? (
                  <button
                    type="button"
                    className="ui-sortable__summary"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => toggle(item.id)}
                  >
                    {item.summary}
                  </button>
                ) : (
                  <div className="ui-sortable__summary">{item.summary}</div>
                )}
                {onRemove && item.removable !== false && (
                  <IconButton
                    size="sm"
                    className="ui-sortable__remove"
                    aria-label={item.removeLabel ?? `删除${label}第 ${i + 1} 项`}
                    onClick={() => onRemove(item.id)}
                  >
                    <Icon name="trash" size={13} />
                  </IconButton>
                )}
              </div>
              {item.content && (
                <div
                  id={panelId}
                  className="ui-sortable__panel"
                  {...(isOpen ? {} : { inert: '' as unknown as boolean, 'aria-hidden': true })}
                >
                  <div className="ui-sortable__panel-in"><div className="ui-sortable__body">{item.content}</div></div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}
