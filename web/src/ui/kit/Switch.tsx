import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import { Switch as RadixSwitch } from 'radix-ui';

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps extends ComponentPropsWithoutRef<typeof RadixSwitch.Root> {
  size?: SwitchSize;
  /** 开启态底色：默认 accent；ok = 成功绿 */
  tone?: 'accent' | 'ok';
}

export const Switch = forwardRef<ElementRef<typeof RadixSwitch.Root>, SwitchProps>(function Switch(
  { size = 'md', tone = 'accent', className, ...rest },
  ref,
) {
  const classes = ['ui-switch', size === 'sm' ? 'ui-switch--sm' : '', tone === 'ok' ? 'ui-switch--ok' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <RadixSwitch.Root ref={ref} className={classes} {...rest}>
      <RadixSwitch.Thumb className="ui-switch__thumb" />
    </RadixSwitch.Root>
  );
});
