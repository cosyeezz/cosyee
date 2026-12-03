import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import { Switch as RadixSwitch } from 'radix-ui';

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps extends ComponentPropsWithoutRef<typeof RadixSwitch.Root> {
  size?: SwitchSize;
}

export const Switch = forwardRef<ElementRef<typeof RadixSwitch.Root>, SwitchProps>(function Switch(
  { size = 'md', className, ...rest },
  ref,
) {
  const classes = ['ui-switch', size === 'sm' ? 'ui-switch--sm' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <RadixSwitch.Root ref={ref} className={classes} {...rest}>
      <RadixSwitch.Thumb className="ui-switch__thumb" />
    </RadixSwitch.Root>
  );
});
