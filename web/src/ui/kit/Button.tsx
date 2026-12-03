import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Slot } from 'radix-ui';

export type ButtonVariant = 'neutral' | 'ghost' | 'primary' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  asChild?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'neutral',
    size = 'md',
    loading = false,
    asChild = false,
    disabled,
    type,
    className,
    children,
    ...rest
  },
  ref,
) {
  const classes = [
    'ui-btn',
    variant !== 'neutral' ? `ui-btn--${variant}` : '',
    size === 'sm' ? 'ui-btn--sm' : '',
    loading ? 'is-loading' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const isDisabled = Boolean(disabled || loading);

  if (asChild) {
    return (
      <Slot.Root
        ref={ref}
        className={classes}
        aria-busy={loading || undefined}
        aria-disabled={isDisabled || undefined}
        {...rest}
      >
        {children}
      </Slot.Root>
    );
  }

  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={classes}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      {...rest}
    >
      {children}
    </button>
  );
});
