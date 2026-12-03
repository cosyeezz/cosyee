import { forwardRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

export type ChipVariant = 'neutral' | 'accent';
export type ChipSize = 'sm' | 'md';

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  children?: ReactNode;
  variant?: ChipVariant;
  size?: ChipSize;
  selected?: boolean;
  onRemove?: () => void;
  removeLabel?: string;
}

export const Chip = forwardRef<HTMLElement, ChipProps>(function Chip(
  {
    variant = 'neutral',
    size = 'md',
    selected = false,
    onRemove,
    removeLabel = '移除',
    disabled,
    type,
    className,
    onClick,
    children,
    ...rest
  },
  ref,
) {
  const classes = [
    'ui-chip',
    variant === 'accent' ? 'ui-chip--accent' : '',
    size === 'sm' ? 'ui-chip--sm' : '',
    onRemove ? 'ui-chip--removable' : '',
    selected ? 'is-selected' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (onRemove) {
    const handleRemove = (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onRemove();
    };
    return (
      <span
        ref={ref as React.ForwardedRef<HTMLSpanElement>}
        className={classes}
        data-state={selected ? 'on' : 'off'}
        aria-disabled={disabled || undefined}
        {...(rest as React.HTMLAttributes<HTMLSpanElement>)}
      >
        {onClick ? (
          <button
            type={type ?? 'button'}
            className="ui-chip__body"
            disabled={disabled}
            aria-pressed={selected}
            onClick={onClick}
          >
            <span className="ui-chip__label">{children}</span>
          </button>
        ) : (
          <span className="ui-chip__label">{children}</span>
        )}
        <button
          type="button"
          className="ui-chip__remove"
          aria-label={removeLabel}
          disabled={disabled}
          onClick={handleRemove}
        >
          ×
        </button>
      </span>
    );
  }

  return (
    <button
      ref={ref as React.ForwardedRef<HTMLButtonElement>}
      type={type ?? 'button'}
      className={classes}
      disabled={disabled}
      aria-pressed={selected}
      data-state={selected ? 'on' : 'off'}
      onClick={onClick}
      {...rest}
    >
      <span className="ui-chip__label">{children}</span>
    </button>
  );
});
