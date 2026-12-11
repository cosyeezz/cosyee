import type { KeyboardEvent } from 'react';
import { Icon } from '../icons/Icon';
import './MethodList.css';

export interface MethodItem<T extends string = string> {
  value: T;
  label: string;
  desc: string;
  /** 禁用状态；传字符串时在说明位置显示禁用原因 */
  disabled?: boolean | string;
}

export interface MethodListProps<T extends string = string> {
  items: readonly MethodItem<T>[];
  value: T;
  onChange: (value: T) => void;
  'aria-label'?: string;
  className?: string;
}

/** 登录方式：无框紧凑列表，只有选中的一项有底色 */
export function MethodList<T extends string = string>({
  items,
  value,
  onChange,
  'aria-label': ariaLabel = '登录方式',
  className,
}: MethodListProps<T>) {
  const enabled = items.filter((m) => !m.disabled);
  const tabTarget = enabled.some((m) => m.value === value) ? value : enabled[0]?.value;

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir || enabled.length < 2) return;
    e.preventDefault();
    const cur = enabled.findIndex((m) => m.value === (e.currentTarget.dataset.method as T | undefined));
    const base = cur >= 0 ? cur : enabled.findIndex((m) => m.value === value);
    const next = enabled[((base >= 0 ? base : 0) + dir + enabled.length) % enabled.length]!;
    const group = e.currentTarget.parentElement;
    if (group) {
      for (const btn of Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'))) {
        if (btn.dataset.method === next.value) {
          btn.focus();
          break;
        }
      }
    }
    onChange(next.value);
  };

  return (
    <div className={className ? `cz-methods ${className}` : 'cz-methods'} role="radiogroup" aria-label={ariaLabel}>
      {items.map((m) => {
        const disabled = Boolean(m.disabled);
        const reason = typeof m.disabled === 'string' && m.disabled ? m.disabled : undefined;
        const on = m.value === value;
        return (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled}
            title={reason}
            tabIndex={!disabled && m.value === tabTarget ? 0 : -1}
            data-method={m.value}
            className={`cz-method${on ? ' is-on' : ''}`}
            onClick={() => !disabled && onChange(m.value)}
            onKeyDown={onKeyDown}
          >
            <span className="cz-method__label">{m.label}</span>
            <span className="cz-method__desc">{reason ?? m.desc}</span>
            <span className="cz-method__check">{on && <Icon name="check" size={14} />}</span>
          </button>
        );
      })}
    </div>
  );
}
