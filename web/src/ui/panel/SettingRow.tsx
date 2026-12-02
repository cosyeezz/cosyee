import type { ReactNode } from 'react';

export interface SettingRowProps {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  labelClassName?: string;
}

export function SettingRow({
  label,
  children,
  className = 'cz-ctx__cw-row',
  labelClassName = 'cz-ctx__autocompact',
}: SettingRowProps) {
  return (
    <div className={className}>
      <span className={labelClassName}>{label}</span>
      {children}
    </div>
  );
}
