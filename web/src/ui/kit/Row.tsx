import {
  Children,
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type MutableRefObject,
} from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from './IconButton';
import { Popover, PopoverContent, PopoverTrigger } from './Popover';
import type { SpaceStep } from './Stack';

export type RowAlign = 'start' | 'center' | 'end' | 'baseline';
export type RowJustify = 'start' | 'center' | 'end' | 'between';
export type RowCollapse = 'compact' | 'never';
export type RowOverflow = 'none' | 'more';

export interface RowProps extends HTMLAttributes<HTMLDivElement> {
  gap?: SpaceStep;
  align?: RowAlign;
  justify?: RowJustify;
  wrap?: boolean;
  collapse?: RowCollapse;
  overflow?: RowOverflow;
}

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const Row = forwardRef<HTMLDivElement, RowProps>(function Row(
  {
    gap,
    align,
    justify,
    wrap = true,
    collapse = 'never',
    overflow = 'none',
    className,
    style,
    children,
    ...rest
  },
  forwardedRef,
) {
  const innerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const childArray = overflow === 'more' ? Children.toArray(children) : [];
  const childCount = childArray.length;
  const [visibleCount, setVisibleCount] = useState<number>(childCount);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) (forwardedRef as MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [forwardedRef],
  );

  const measure = useCallback(() => {
    if (overflow !== 'more') return;
    const container = innerRef.current;
    if (!container) return;
    const available = container.clientWidth;
    if (available <= 0) {
      setVisibleCount(childCount);
      return;
    }

    const cs = window.getComputedStyle(container);
    const gapPx = parseFloat(cs.columnGap || cs.gap) || 0;
    const widths: number[] = [];
    for (let i = 0; i < childCount; i++) {
      const el = itemRefs.current[i];
      widths.push(el ? el.offsetWidth : 0);
    }

    const totalAll = widths.reduce((sum, w, i) => sum + w + (i > 0 ? gapPx : 0), 0);
    if (totalAll <= available + 1) {
      setVisibleCount(childCount);
      return;
    }

    // Reserve space for the "更多" IconButton (~32px + gap)
    const moreReserve = 34 + gapPx;
    let used = 0;
    let fit = 0;
    for (let i = 0; i < childCount; i++) {
      const next = used + (i > 0 ? gapPx : 0) + widths[i];
      if (next + moreReserve <= available + 1) {
        used = next;
        fit = i + 1;
      } else {
        break;
      }
    }
    setVisibleCount(fit);
  }, [overflow, childCount]);

  useIsoLayoutEffect(() => {
    if (overflow !== 'more') return;
    setVisibleCount(childCount);
  }, [overflow, childCount]);

  useIsoLayoutEffect(() => {
    if (overflow !== 'more') return;
    measure();
    const container = innerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    return () => ro.disconnect();
  }, [overflow, gap, children, measure]);

  const effectiveNowrap = overflow === 'more' || !wrap;
  const classes = [
    'ui-row',
    effectiveNowrap ? 'ui-row--nowrap' : '',
    collapse === 'compact' ? 'ui-row--collapse' : '',
    align ? `ui-row--align-${align}` : '',
    justify ? `ui-row--justify-${justify}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const mergedStyle: CSSProperties | undefined = gap
    ? { ...style, gap: `var(--sp-${gap})` }
    : style;

  if (overflow !== 'more') {
    return (
      <div ref={setRef} className={classes} style={mergedStyle} {...rest}>
        {children}
      </div>
    );
  }

  const hiddenChildren = childArray.slice(visibleCount);

  return (
    <div ref={setRef} className={classes} style={mergedStyle} {...rest}>
      {childArray.map((child, idx) => (
        <span
          key={idx}
          ref={(el) => {
            itemRefs.current[idx] = el;
          }}
          className={idx >= visibleCount ? 'ui-row__item ui-row__item--hidden' : 'ui-row__item'}
          aria-hidden={idx >= visibleCount || undefined}
        >
          {child}
        </span>
      ))}
      {hiddenChildren.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <IconButton size="md" variant="neutral" aria-label="更多">
              <Icon name="more" size={14} />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent align="end">
            <div className="ui-row__more-list">
              {hiddenChildren.map((child, idx) => (
                <div key={idx}>{child}</div>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
});
