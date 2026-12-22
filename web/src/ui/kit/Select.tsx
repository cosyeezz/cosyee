// 下拉选择：代替浏览器原生 <select>（手机上不弹系统样式的选择器）。
// 触发按钮沿用 .ui-select 外观，弹层沿用 .ui-menu / .ui-menu__item（选中项带勾）。
// 弹层挂在 body 上（层级高于对话框遮罩）；在对话框里按 Esc 只关下拉，对话框的 Esc 处理需忽略 defaultPrevented 的事件。
// 弹层是 modal 的（开着时 body 为 pointer-events:none），所以自己登记成一层 useDismiss：外层面板才不会把选选项的点击当成面板外点击而一起关掉。
import { useRef, useState, type ReactNode } from 'react';
import { Select as RadixSelect } from 'radix-ui';
import { useDismiss } from '../sidebar/useDismiss';

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  disabled?: boolean;
  /** 悬停提示（title）；禁用时也允许命中查看，选择仍由 disabled 拦截 */
  title?: string;
}

export type SelectSize = 'sm' | 'md';

export interface SelectProps<V extends string = string> {
  value: V;
  onValueChange: (value: V) => void;
  onOpenChange?: (open: boolean) => void;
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
  onOpenChange,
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
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // 弹层开着时 body 为 pointer-events:none，点选项的目标是挂在 body 上的选项元素，不在外层对话框里；
  // 登记成 modal 层后，外层 useDismiss 不会把这次点击当成对话框外的点击。
  useDismiss(open, contentRef, () => setOpen(false), { modal: true });
  return (
    <RadixSelect.Root
      value={cur ? value : ''}
      onValueChange={(v) => onValueChange(v as V)}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.(next);
      }}
      disabled={disabled}
    >
      <RadixSelect.Trigger id={id} className={trigger} aria-label={ariaLabel} data-value={cur ? value : ''}>
        <span className="ui-select-btn__value">
          {renderValue ? renderValue(cur) : <RadixSelect.Value placeholder={placeholder}>{cur?.label}</RadixSelect.Value>}
        </span>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content ref={contentRef} position="popper" sideOffset={4} collisionPadding={8} className={content}>
          <RadixSelect.Viewport className="ui-select-menu__viewport">
            {options.map((o) => (
              <RadixSelect.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                textValue={o.label}
                title={o.title}
                data-value={o.value}
                className={`ui-menu__item ui-select-menu__item${o.title ? ' has-tooltip' : ''}`}
              >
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
