import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';

export interface SettingRowProps extends HTMLAttributes<HTMLDivElement> {
  label: ReactNode;
  children: ReactNode;
  labelClassName?: string;
}

export const SettingRow = forwardRef<HTMLDivElement, SettingRowProps>(function SettingRow(
  { label, children, className, labelClassName, ...rest },
  ref,
) {
  const rootClasses = ['ui-setting-row', className ?? ''].filter(Boolean).join(' ');
  const lblClasses = ['ui-setting-row__label', labelClassName ?? ''].filter(Boolean).join(' ');
  return (
    <div ref={ref} className={rootClasses} {...rest}>
      <span className={lblClasses}>{label}</span>
      {children}
    </div>
  );
});
