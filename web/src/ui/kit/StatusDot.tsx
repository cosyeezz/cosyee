import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';

export type StatusDotTone = 'accent' | 'ok' | 'warn' | 'danger' | 'muted';

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: StatusDotTone;
  color?: string;
}

export const StatusDot = forwardRef<HTMLSpanElement, StatusDotProps>(function StatusDot(
  { tone = 'accent', color, className, style, ...rest },
  ref,
) {
  const classes = [
    'ui-status-dot',
    tone !== 'accent' ? `ui-status-dot--${tone}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const mergedStyle = color
    ? ({ ...style, '--dot-bg': color } as CSSProperties)
    : style;

  return <span ref={ref} className={classes} style={mergedStyle} aria-hidden="true" {...rest} />;
});
