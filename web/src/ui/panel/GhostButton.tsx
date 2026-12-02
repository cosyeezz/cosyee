import { forwardRef, type ButtonHTMLAttributes } from 'react';

export type GhostButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

export const GhostButton = forwardRef<HTMLButtonElement, GhostButtonProps>(function GhostButton(
  { type = 'button', className = 'cz-ctx__link', ...rest },
  ref,
) {
  return <button ref={ref} type={type} className={className} {...rest} />;
});
