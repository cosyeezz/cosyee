// 上下文栏的折叠小节：整行标题可点（图标色块 + 名字 / 数量 + 占比细条 + 状态胶囊 + 悬停才出现的箭头），内容展开 / 收起；退场播完才卸载。
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Icon, type IconName } from '../icons/Icon';
import { motionOK } from '../motion/reduced';
import { leavingProps, usePresence } from '../motion/usePresence';
import { CountBadge } from '../panel';

/** 折叠头右侧状态胶囊的语气：on 薄玻璃、无点；warn 琥珀点；due 强调色呼吸点；off 虚线淡字、无点 */
export type FoldTone = 'on' | 'warn' | 'due' | 'off';

/** 收起时标题下方占比细条的一段：w 0 实色、1 半透明、2 轨道色 */
export interface FoldPart {
  n: number;
  w: 0 | 1 | 2;
}

const REVEAL_MS = 220;

/** 同组折叠小节同一时间最多展开一个：展开一个时其余自动收起 */
export interface FoldGroupState {
  isOpen: (key: string) => boolean;
  setOpen: (key: string, open: boolean) => void;
  toggle: (key: string) => void;
}

export const FoldGroupContext = createContext<FoldGroupState | null>(null);

export function useFoldGroupState(initial: string | null = null): FoldGroupState {
  const [openKey, setOpenKey] = useState<string | null>(initial);
  const setOpen = useCallback((key: string, open: boolean) => {
    setOpenKey((cur) => (open ? key : cur === key ? null : cur));
  }, []);
  const toggle = useCallback((key: string) => setOpenKey((cur) => (cur === key ? null : key)), []);
  return useMemo(() => ({ isOpen: (key: string) => openKey === key, setOpen, toggle }), [openKey, setOpen, toggle]);
}

/** 小节的展开状态：在 FoldGroupContext 里与同组互斥，不在组里时各自独立 */
export function useFoldOpen(key: string, initial = false): [boolean, () => void] {
  const group = useContext(FoldGroupContext);
  const [local, setLocal] = useState(initial);
  const groupSetOpen = group?.setOpen;
  useEffect(() => {
    if (initial) groupSetOpen?.(key, true);
    // 只在挂载时按初始值展开一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleLocal = useCallback(() => setLocal((v) => !v), []);
  const toggleGroup = useCallback(() => group?.toggle(key), [group, key]);
  return group ? [group.isOpen(key), toggleGroup] : [local, toggleLocal];
}

/**
 * 展开后把内容滚进上下文栏的可视区：只纵向滚最近的滚动容器，不用 scrollIntoView——
 * 它会连带滚动所有祖先（包括 overflow 不可见的外壳），窄屏收起的抽屉停在屏幕右侧外，
 * 一滚就把整个界面横向卷走。栏不可见（收起 / 抽屉关着）时不滚。
 */
export function revealInPanel(el: HTMLElement | null, smooth: boolean) {
  if (!el?.isConnected) return;
  if (el.checkVisibility?.({ visibilityProperty: true }) === false) return;
  let box = el.parentElement;
  while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  if (!box) return;
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  // 同 block: 'nearest'：下面露不全就往上滚，比可视区高的保持顶部在上
  let d = 0;
  if (r.bottom > b.bottom) d = Math.min(r.bottom - b.bottom, r.top - b.top);
  else if (r.top < b.top) d = r.top - b.top;
  if (d) box.scrollBy({ top: d, behavior: smooth ? 'smooth' : 'auto' });
}

/** 展开 / 收起一块内容（样式见 ContextPanel.css 的 .cz-ctx__reveal）；用 transition，中途反向会从当前高度接着走 */
export function Reveal({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = usePresence(open, ref, REVEAL_MS);
  if (!mounted) return null;
  return (
    <div ref={ref} id={id} className={`cz-ctx__reveal${leaving ? ' is-leaving' : ''}`} {...leavingProps(leaving)}>
      <div className="cz-ctx__reveal-in">{children}</div>
    </div>
  );
}

/** 旋转箭头：收起朝右，展开朝下 */
export function Chevron({ open, size = 14 }: { open: boolean; size?: number }) {
  return (
    <span className={`cz-ctx__chev${open ? ' is-open' : ''}`} aria-hidden="true">
      <Icon name="chevron-right" size={size} />
    </span>
  );
}

export function Fold({
  title, icon, iconSize = 14, tone, dot, count, empty = '无', extra, meter, action, open, onToggle, className, children,
}: {
  title: string;
  /** 行首图标（放在圆角中性色块里） */
  icon?: IconName;
  /** 行首图标尺寸 */
  iconSize?: number;
  /** 右侧状态胶囊的语气，默认 on；dot 为真时默认 due */
  tone?: FoldTone;
  /** 有需要处理的事（如自我优化有对象达到阈值）：胶囊里的点换成强调色并缓慢呼吸 */
  dot?: boolean;
  /** 条目数；0 时不可展开。不传则不显示数字、总能展开 */
  count?: number;
  /** count 为 0 时胶囊里的文字 */
  empty?: string;
  /** 标题右侧的摘要（如「3 开」），做成状态胶囊，放不下时省略 */
  extra?: string;
  /** 收起时标题下方的占比细条 */
  meter?: readonly FoldPart[];
  /** 标题栏右侧图标动作（放在箭头左边；展开常驻，收起时悬停 / 聚焦显示，触屏常驻） */
  action?: ReactNode;
  open: boolean;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const shown = open && count !== 0;
  const was = useRef(shown);
  // 靠近底部的小节展开后内容在可视区外：展开完滚进来（比可视区高的则保持标题在上）
  useEffect(() => {
    const opened = shown && !was.current;
    was.current = shown;
    if (!opened) return;
    const smooth = motionOK();
    const t = window.setTimeout(
      () => revealInPanel(ref.current, smooth),
      smooth ? REVEAL_MS : 0,
    );
    return () => window.clearTimeout(t);
  }, [shown]);

  // 标题有没有真的吸在顶上：吸住时比滚动区上沿高 1px，恰好露不全
  const headerRef = useRef<HTMLElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const el = headerRef.current;
    const root = el?.closest('.cz-ctx__body');
    if (!shown || !el || !root || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (es) => {
        const e = es[es.length - 1];
        setStuck(!!e && e.isIntersecting && e.intersectionRatio < 1 && !!e.rootBounds && e.boundingClientRect.top < e.rootBounds.top);
      },
      { root, threshold: [0, 1] },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      setStuck(false);
    };
  }, [shown]);

  const isEmpty = count === 0;
  const chipTone: FoldTone = isEmpty ? 'off' : (tone ?? (dot ? 'due' : 'on'));
  const chipText = isEmpty ? empty : extra;
  const showMeter = !!meter && !shown && !isEmpty && meter.some((p) => p.n > 0);

  const labelContent = (
    <>
      {icon && (
        <span className="cz-ctx__fold-ico" aria-hidden="true">
          <Icon name={icon} size={iconSize} />
        </span>
      )}
      <span className="cz-ctx__fold-label">
        <span className="cz-ctx__fold-line">
          <span className="cz-ctx__fold-title">{title}</span>
          {count !== undefined && !isEmpty && <CountBadge>{count}</CountBadge>}
        </span>
        {showMeter && (
          <span className="cz-ctx__fold-meter" aria-hidden="true">
            {meter.map((p, i) => (
              <i key={i} className={`is-w${p.w}`} style={{ flexGrow: p.n }} />
            ))}
          </span>
        )}
      </span>
      {chipText && (
        <span className={`cz-ctx__fold-extra is-${chipTone}`} title={chipText}>
          {chipTone === 'warn' && <span className="cz-ctx__fold-pip" aria-hidden="true" />}
          {chipTone === 'due' && <span className="cz-ctx__fold-dot" aria-hidden="true" />}
          <span className="cz-ctx__fold-text">{chipText}</span>
        </span>
      )}
    </>
  );

  return (
    <section ref={ref} className={`cz-ctx__section cz-ctx__section--fold${shown ? ' is-open' : ''}${className ? ` ${className}` : ''}`}>
      {action ? (
        <div ref={headerRef as RefObject<HTMLDivElement>} className={`cz-ctx__foldbar${stuck ? ' is-stuck' : ''}${isEmpty ? ' is-disabled' : ''}`}>
          <button
            type="button"
            className="cz-ctx__fold cz-spot cz-ctx__foldbar-btn"
            onClick={onToggle}
            aria-expanded={shown}
            aria-controls={shown ? id : undefined}
            disabled={isEmpty}
          >
            {labelContent}
          </button>
          <span className="cz-ctx__foldbar-act">{action}</span>
          {!isEmpty && (
            <span className="cz-ctx__foldbar-chev" aria-hidden="true" onClick={onToggle}>
              <Chevron open={shown} size={12} />
            </span>
          )}
        </div>
      ) : (
        <button
          ref={headerRef as RefObject<HTMLButtonElement>}
          type="button"
          className={`cz-ctx__fold cz-spot${stuck ? ' is-stuck' : ''}`}
          onClick={onToggle}
          aria-expanded={shown}
          aria-controls={shown ? id : undefined}
          disabled={isEmpty}
        >
          {labelContent}
          <Chevron open={shown} size={12} />
        </button>
      )}
      <Reveal open={shown} id={id}>{children}</Reveal>
    </section>
  );
}
