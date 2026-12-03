import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';

export type CardVariant = 'default' | 'plain' | 'raised' | 'glass';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  variant?: CardVariant;
  header?: ReactNode;
  footer?: ReactNode;
}

export const Card = forwardRef<HTMLDivElement, CardProps>(function Card(
  { variant = 'default', header, footer, className, children, ...rest },
  ref,
) {
  const classes = [
    'ui-card',
    variant !== 'default' && variant !== 'plain' ? `ui-card--${variant}` : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={ref} className={classes} {...rest}>
      {header !== undefined && <div className="ui-card__header">{header}</div>}
      {children}
      {footer !== undefined && <div className="ui-card__footer">{footer}</div>}
    </div>
  );
});
