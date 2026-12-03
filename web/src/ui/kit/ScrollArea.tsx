import { forwardRef, type HTMLAttributes } from 'react';

export type ScrollAreaAxis = 'y' | 'x' | 'both';

export interface ScrollAreaProps extends HTMLAttributes<HTMLDivElement> {
  axis?: ScrollAreaAxis;
}

export const ScrollArea = forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea(
  { axis = 'y', className, ...rest },
  ref,
) {
  const classes = [
    'ui-scroll',
    axis !== 'y' ? `ui-scroll--${axis}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return <div ref={ref} className={classes} {...rest} />;
});
