import { forwardRef, type HTMLAttributes } from 'react';

export type CountBadgeProps = HTMLAttributes<HTMLSpanElement>;

export const CountBadge = forwardRef<HTMLSpanElement, CountBadgeProps>(function CountBadge(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-count-badge', className ?? ''].filter(Boolean).join(' ');
  return <span ref={ref} className={classes} {...rest} />;
});
