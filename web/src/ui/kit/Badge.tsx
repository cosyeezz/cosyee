import { forwardRef, type HTMLAttributes } from 'react';

export type BadgeVariant = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
}

export const Badge = forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { variant = 'neutral', className, ...rest },
  ref,
) {
  const classes = [
    'ui-badge',
    variant !== 'neutral' ? `ui-badge--${variant}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return <span ref={ref} className={classes} {...rest} />;
});
