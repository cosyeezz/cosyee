import { forwardRef } from 'react';
import { Button, type ButtonProps } from './Button';

export type GhostButtonProps = Omit<ButtonProps, 'variant'>;

export const GhostButton = forwardRef<HTMLButtonElement, GhostButtonProps>(function GhostButton(
  { size = 'sm', ...rest },
  ref,
) {
  return <Button ref={ref} variant="ghost" size={size} {...rest} />;
});
