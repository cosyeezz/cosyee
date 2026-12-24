import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import { Popover as RadixPopover } from 'radix-ui';
import { RadixLayer } from '../sidebar/useDismiss';

export const Popover = RadixPopover.Root;
export type PopoverProps = ComponentPropsWithoutRef<typeof RadixPopover.Root>;

export const PopoverTrigger = RadixPopover.Trigger;
export type PopoverTriggerProps = ComponentPropsWithoutRef<typeof RadixPopover.Trigger>;

export const PopoverAnchor = RadixPopover.Anchor;
export type PopoverAnchorProps = ComponentPropsWithoutRef<typeof RadixPopover.Anchor>;

export const PopoverClose = RadixPopover.Close;
export type PopoverCloseProps = ComponentPropsWithoutRef<typeof RadixPopover.Close>;

export interface PopoverContentProps
  extends ComponentPropsWithoutRef<typeof RadixPopover.Content> {
  container?: HTMLElement | null;
}

export const PopoverContent = forwardRef<
  ElementRef<typeof RadixPopover.Content>,
  PopoverContentProps
>(function PopoverContent(
  { sideOffset = 6, collisionPadding = 8, container, className, children, ...rest },
  ref,
) {
  const classes = ['ui-popover', className ?? ''].filter(Boolean).join(' ');
  return (
    <RadixPopover.Portal container={container}>
      <RadixPopover.Content
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={classes}
        {...rest}
      >
        <RadixLayer />
        {children}
      </RadixPopover.Content>
    </RadixPopover.Portal>
  );
});
