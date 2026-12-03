import { forwardRef, type HTMLAttributes } from 'react';

export type SpacerProps = HTMLAttributes<HTMLDivElement>;

export const Spacer = forwardRef<HTMLDivElement, SpacerProps>(function Spacer(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-spacer', className ?? ''].filter(Boolean).join(' ');
  return <div ref={ref} className={classes} aria-hidden="true" {...rest} />;
});
