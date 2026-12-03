import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';

export type ToastVariant = 'neutral' | 'ok' | 'warn' | 'danger';

export interface ToastProps extends HTMLAttributes<HTMLDivElement> {
  variant?: ToastVariant;
  action?: ReactNode;
  onAction?: () => void;
}

export const Toast = forwardRef<HTMLDivElement, ToastProps>(function Toast(
  { variant = 'neutral', action, onAction, className, children, role = 'status', ...rest },
  ref,
) {
  const classes = [
    'ui-toast',
    variant !== 'neutral' ? `ui-toast--${variant}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={ref} className={classes} role={role} {...rest}>
      <span className="ui-toast__dot" aria-hidden="true" />
      <span className="ui-toast__text">{children}</span>
      {action !== undefined && (
        <button type="button" className="ui-toast__action" onClick={onAction}>
          {action}
        </button>
      )}
    </div>
  );
});
