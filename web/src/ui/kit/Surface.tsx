import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';
import type { SpaceStep } from './Stack';

export type SurfaceVariant = 'plain' | 'raised' | 'glass';

export interface SurfaceProps extends HTMLAttributes<HTMLDivElement> {
  variant?: SurfaceVariant;
  pad?: SpaceStep;
}

export const Surface = forwardRef<HTMLDivElement, SurfaceProps>(function Surface(
  { variant = 'plain', pad, className, style, ...rest },
  ref,
) {
  const classes = [
    'ui-surface',
    variant !== 'plain' ? `ui-surface--${variant}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const mergedStyle = pad
    ? ({ ...style, '--ui-surface-pad': `var(--sp-${pad})` } as CSSProperties)
    : style;

  return <div ref={ref} className={classes} style={mergedStyle} {...rest} />;
});
