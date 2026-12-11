import type { ReactNode } from 'react';
import './Field.css';

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function Field({ label, hint, className, children }: FieldProps) {
  return (
    <label className={className ? `cz-field ${className}` : 'cz-field'}>
      <span className="cz-field__label">{label}</span>
      {children}
      {hint && <span className="cz-field__hint">{hint}</span>}
    </label>
  );
}
