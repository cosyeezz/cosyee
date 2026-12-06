// 下拉选择：代替浏览器原生 <select>（手机上不弹系统样式的选择器）。
// 触发按钮沿用 .ui-select 外观，弹层沿用 .ui-menu / .ui-menu__item（选中项带勾）。
// 弹层挂在 body 上（层级高于对话框遮罩）；在对话框里按 Esc 只关下拉，对话框的 Esc 处理需忽略 defaultPrevented 的事件。
import type { ReactNode } from 'react';
import { Select as RadixSelect } from 'radix-ui';

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  disabled?: boolean;
}

export type SelectSize = 'sm' | 'md';

export interface SelectProps<V extends string = string> {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly SelectOption<V>[];
  size?: SelectSize;
  disabled?: boolean;
  id?: string;
  className?: string;
  /** 弹层附加类名 */
  contentClassName?: string;
  'aria-label'?: string;
  placeholder?: string;
  /** 弹层里一项的内容（默认是 label）；读屏和键盘搜索仍按 label */
  renderOption?: (o: SelectOption<V>) => ReactNode;
  /** 触发按钮里显示的内容（默认是选中项的 label） */
  renderValue?: (o: SelectOption<V> | undefined) => ReactNode;
}

export function Select<V extends string = string>({
  value,
  onValueChange,
  options,
  size = 'md',
  disabled,
  id,
  className,
  contentClassName,
  'aria-label': ariaLabel,
  placeholder,
  renderOption,
  renderValue,
}: SelectProps<V>) {
  const cur = options.find((o) => o.value === value);
  const trigger = ['ui-select', 'ui-select-btn', size === 'sm' ? 'ui-select--sm' : '', className ?? ''].filter(Boolean).join(' ');
  const content = ['ui-menu', 'ui-select-menu', contentClassName ?? ''].filter(Boolean).join(' ');
  return (
    <RadixSelect.Root value={cur ? value : ''} onValueChange={(v) => onValueChange(v as V)} disabled={disabled}>
      <RadixSelect.Trigger id={id} className={trigger} aria-label={ariaLabel} data-value={cur ? value : ''}>
        <span className="ui-select-btn__value">
          {renderValue ? renderValue(cur) : <RadixSelect.Value placeholder={placeholder}>{cur?.label}</RadixSelect.Value>}
        </span>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content position="popper" sideOffset={4} collisionPadding={8} className={content}>
          <RadixSelect.Viewport className="ui-select-menu__viewport">
            {options.map((o) => (
              <RadixSelect.Item key={o.value} value={o.value} disabled={o.disabled} textValue={o.label} data-value={o.value} className="ui-menu__item ui-select-menu__item">
                {renderOption ? (
                  <span className="ui-select-menu__rich">{renderOption(o)}</span>
                ) : (
                  <RadixSelect.ItemText><span className="ui-menu__label">{o.label}</span></RadixSelect.ItemText>
                )}
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}
