// 26×15 迷你开关（S-A 单色反白风格，无光晕无阴影，160ms var(--ease-out)）。
import './MiniSwitch.css';

export interface MiniSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}

export function MiniSwitch({ checked, onChange, label, disabled = false, className }: MiniSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`cz-msw${checked ? ' is-on' : ''}${className ? ` ${className}` : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.stopPropagation();
        }
      }}
    >
      <span className="cz-msw__thumb" aria-hidden="true" />
    </button>
  );
}
