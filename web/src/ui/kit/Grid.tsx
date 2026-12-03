import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';
import type { SpaceStep } from './Stack';

export interface GridProps extends HTMLAttributes<HTMLDivElement> {
  gap?: SpaceStep;
  minItem?: number;
  cols?: number;
}

export const Grid = forwardRef<HTMLDivElement, GridProps>(function Grid(
  { gap, minItem, cols, className, style, ...rest },
  ref,
) {
  const fixed = typeof cols === 'number' && cols > 0;
  const classes = [
    'ui-grid',
    fixed ? 'ui-grid--fixed' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const vars: Record<string, string | number | undefined> = {};
  if (gap) vars.gap = `var(--sp-${gap})`;
  if (typeof minItem === 'number' && minItem > 0) vars['--ui-grid-min'] = `${minItem}px`;
  if (fixed) vars['--ui-grid-cols'] = cols;

  const mergedStyle =
    Object.keys(vars).length > 0 ? ({ ...style, ...vars } as CSSProperties) : style;

  return <div ref={ref} className={classes} style={mergedStyle} {...rest} />;
});
