import { forwardRef, type ForwardedRef, type HTMLAttributes, type ReactNode } from 'react';
import { ToggleGroup as RadixToggleGroup } from 'radix-ui';

export type SegmentedControlSize = 'sm' | 'md';

export interface SegmentedItem<T extends string = string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string>
  extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange' | 'defaultValue' | 'dir'> {
  items: readonly SegmentedItem<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: SegmentedControlSize;
  disabled?: boolean;
}

function SegmentedControlInner<T extends string = string>(
  { items, value, onChange, size = 'md', disabled = false, className, ...rest }: SegmentedControlProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const classes = ['ui-seg', size === 'sm' ? 'ui-seg--sm' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <RadixToggleGroup.Root
      ref={ref}
      type="single"
      className={classes}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next) onChange(next as T);
      }}
      {...rest}
    >
      {items.map((item) => (
        <RadixToggleGroup.Item
          key={item.value}
          value={item.value}
          disabled={disabled || item.disabled}
          className="ui-seg__item"
        >
          {item.label}
        </RadixToggleGroup.Item>
      ))}
    </RadixToggleGroup.Root>
  );
}

export const SegmentedControl = forwardRef(SegmentedControlInner) as <T extends string = string>(
  props: SegmentedControlProps<T> & { ref?: ForwardedRef<HTMLDivElement> },
) => ReturnType<typeof SegmentedControlInner>;
