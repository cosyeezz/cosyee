// 可搜索下拉：输入框里既能手输任意地名，也能从候选里挑（地址面板的「地区」「城市」用）。
// 候选随输入过滤；↑↓ 移动、Enter 选中、Esc 收起。弹层登记成 useDismiss 的一层，点击外部收起时不会把外层对话框一起关掉。
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons/Icon';
import { useDismiss } from '../sidebar/useDismiss';

export interface PlaceComboOption {
  /** 传给脚本的地名 */
  value: string;
  /** 展示用（与 value 不同时右侧补一行说明） */
  label?: string;
  /** 额外说明，如「免税」「全称」 */
  note?: string;
}

export interface PlaceComboProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly PlaceComboOption[];
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  /** 没在候选里手输的值要保留时的提示（如「不在列表，按手输处理」） */
  hint?: string;
  /** 候选为空时的说明 */
  emptyText?: string;
  /** 弹层顶部附加内容（美国免税州开关） */
  toolbar?: React.ReactNode;
}

/** 弹层大约占的高度：最多 8 项 + 内边距，往上弹时用来判断空间 */
const DROP_H = 280;
const MAX_ITEMS = 200;
/** 弹层与输入框的横向留白（菜单自身 1px 描边）+ 上下间距 */
const DROP_PAD = 1;

const norm = (s: string) => s.trim().toLowerCase();

/** 模糊匹配：连续子串优先；否则要求输入里的每个词都能在候选中按顺序命中。
 *  去掉变音符号后再比（Munchen 也能搜到 München，Sao Paulo 搜到 São Paulo）。 */
const strip = (s: string) => s.normalize('NFD').replace(/\p{M}+/gu, '');

function score(text: string, q: string): number | null {
  const t = norm(strip(text));
  const s = norm(strip(q));
  if (!s) return 0;
  const i = t.indexOf(s);
  if (i >= 0) return i;
  let from = 0;
  for (const part of s.split(/\s+/)) {
    const j = t.indexOf(part, from);
    if (j < 0) return null;
    from = j + part.length;
  }
  return 1000 + from;
}

export function PlaceCombo({
  id,
  value,
  onChange,
  options,
  placeholder,
  ariaLabel,
  disabled,
  hint,
  emptyText = '没有匹配的地名',
  toolbar,
}: PlaceComboProps) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [up, setUp] = useState(false);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const optId = (i: number) => `${listId}-${i}`;

  // 弹层 portal 在 body 上，要和输入框一起算进「里面」，点候选或开关才不会当成点在外面
  useDismiss(open, [wrapRef, dropRef], () => setOpen(false), { modal: true });

  const hits = useMemo(() => {
    const scored: { o: PlaceComboOption; s: number; i: number }[] = [];
    options.forEach((o, i) => {
      const s = score(`${o.value} ${o.label ?? ''} ${o.note ?? ''}`, q);
      if (s !== null) scored.push({ o, s, i });
    });
    scored.sort((a, b) => a.s - b.s || a.i - b.i);
    return scored.slice(0, MAX_ITEMS).map((x) => x.o);
  }, [options, q]);

  // 打开时量输入框位置：弹层贴住它、同宽；下方放不下且上方更宽裕就往上弹
  const place = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    setUp(window.innerHeight - r.bottom < DROP_H && r.top > window.innerHeight - r.bottom);
    setRect({ left: r.left - DROP_PAD, top: r.bottom + 4, width: r.width + DROP_PAD * 2 });
  };

  useLayoutEffect(() => {
    if (open) place();
  }, [open]);

  // 滚动或改窗口尺寸时跟着动；输入框滚出视口就收起
  useEffect(() => {
    if (!open) return;
    const onScroll = () => {
      const drop = dropRef.current;
      const r = wrapRef.current?.getBoundingClientRect();
      if (!drop || !r) return;
      const top = up ? r.top - 4 - drop.offsetHeight : r.bottom + 4;
      setRect({ left: r.left - DROP_PAD, top, width: r.width + DROP_PAD * 2 });
      if (r.bottom < 0 || r.top > window.innerHeight) setOpen(false);
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    };
  }, [open, up]);

  useEffect(() => {
    if (open) setActive(0);
  }, [q, open]);

  useEffect(() => {
    if (!open) return;
    const el = dropRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open]);

  const close = () => {
    setOpen(false);
    setQ('');
  };

  const pick = (v: string) => {
    onChange(v);
    close();
    inputRef.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (open) {
        e.stopPropagation();
        close();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!open) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }
      e.preventDefault();
      if (!hits.length) return;
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + dir + hits.length) % hits.length);
      return;
    }
    if (e.key === 'Enter' && open && hits.length) {
      e.preventDefault();
      pick(hits[Math.min(active, hits.length - 1)]!.value);
      return;
    }
    if (e.key === 'Tab') close();
  };

  const typed = value.trim();
  const known = options.some((o) => norm(o.value) === norm(value));

  return (
    <div ref={wrapRef} className="cz-addr-combo">
      <div className="cz-addr-combo__box">
        <input
          ref={inputRef}
          id={id}
          className="ui-input cz-addr-combo__input"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && hits.length ? optId(active) : undefined}
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            onChange(e.target.value);
            setQ(e.target.value);
            setOpen(true);
          }}
          onKeyDown={onKey}
        />
        <button
          type="button"
          className="cz-addr-combo__caret"
          tabIndex={-1}
          disabled={disabled}
          aria-label={open ? `收起${ariaLabel}候选` : `展开${ariaLabel}候选`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (open ? close() : (setOpen(true), inputRef.current?.focus()))}
        >
          <Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} />
        </button>
      </div>
      {typed && !known && !open && hint && <div className="cz-addr-combo__hint">{hint}</div>}
      {open && (() => {
        const style = rect
          ? up
            ? { left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top }
            : { left: rect.left, width: rect.width, top: rect.top }
          : { left: -9999, top: -9999, width: 0 };
        return createPortal(
          <div
            ref={dropRef}
            className={`ui-menu cz-addr-combo__drop${up ? ' is-up' : ''}`}
            style={style}
            data-state="open"
            role="listbox"
            id={listId}
            aria-label={`${ariaLabel}候选`}
          >
            {toolbar && <div className="cz-addr-combo__toolbar" onMouseDown={(e) => e.preventDefault()}>{toolbar}</div>}
            <div className="cz-addr-combo__list">
              {hits.length === 0 && <div className="cz-addr-combo__empty">{emptyText}</div>}
              {hits.map((o, i) => (
                <button
                  key={o.value}
                  type="button"
                  role="option"
                  aria-selected={norm(o.value) === norm(value)}
                  data-active={i === active}
                  className={`ui-menu__item cz-addr-combo__item${i === active ? ' is-active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o.value)}
                >
                  <span className="ui-menu__label">{o.label ?? o.value}</span>
                  {o.note && <span className="cz-addr-combo__note">{o.note}</span>}
                </button>
              ))}
            </div>
          </div>,
          document.body,
        );
      })()}
    </div>
  );
}
