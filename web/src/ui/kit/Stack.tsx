import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';

export type SpaceStep = '1' | '2' | '3' | '4' | '5' | '6';
export type StackAlign = 'start' | 'center' | 'end' | 'stretch';

export interface StackProps extends HTMLAttributes<HTMLDivElement> {
  gap?: SpaceStep;
  align?: StackAlign;
}

export const Stack = forwardRef<HTMLDivElement, StackProps>(function Stack(
  { gap, align, className, style, ...rest },
  ref,
) {
  const classes = [
    'ui-stack',
    align ? `ui-stack--${align}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const mergedStyle: CSSProperties | undefined = gap
    ? { ...style, gap: `var(--sp-${gap})` }
    : style;

  return <div ref={ref} className={classes} style={mergedStyle} {...rest} />;
});
