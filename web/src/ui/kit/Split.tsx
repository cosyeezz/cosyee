import { forwardRef, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';

export type SplitSide = 'start' | 'end';
export type SplitCollapse = 'compact' | 'medium';

export interface SplitProps extends HTMLAttributes<HTMLDivElement> {
  side?: SplitSide;
  sideWidth?: number;
  collapse?: SplitCollapse;
  aside?: ReactNode;
}

export const Split = forwardRef<HTMLDivElement, SplitProps>(function Split(
  { side = 'start', sideWidth, collapse = 'compact', aside, className, style, children, ...rest },
  ref,
) {
  const classes = [
    'ui-split',
    side === 'end' ? 'ui-split--end' : '',
    collapse === 'medium' ? 'ui-split--collapse-medium' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const mergedStyle =
    typeof sideWidth === 'number' && sideWidth > 0
      ? ({ ...style, '--ui-split-side': `${sideWidth}px` } as CSSProperties)
      : style;

  return (
    <div ref={ref} className={classes} style={mergedStyle} {...rest}>
      <aside className="ui-split__side">{aside}</aside>
      <div className="ui-split__main">{children}</div>
    </div>
  );
});
