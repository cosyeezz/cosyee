import { forwardRef, type ButtonHTMLAttributes } from 'react';

export type IconButtonVariant = 'ghost' | 'neutral';
export type IconButtonSize = 'sm' | 'md';

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  'aria-label': string;
  variant?: IconButtonVariant;
  size?: IconButtonSize;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { variant = 'ghost', size = 'md', type, title, 'aria-label': ariaLabel, className, ...rest },
  ref,
) {
  const classes = [
    'ui-icon-btn',
    variant === 'neutral' ? 'ui-icon-btn--neutral' : '',
    size === 'sm' ? 'ui-icon-btn--sm' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={classes}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      {...rest}
    />
  );
});
