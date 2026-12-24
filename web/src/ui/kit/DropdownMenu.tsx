import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import { DropdownMenu as RadixDropdownMenu } from 'radix-ui';
import { RadixLayer } from '../sidebar/useDismiss';

export const DropdownMenu = RadixDropdownMenu.Root;
export type DropdownMenuProps = ComponentPropsWithoutRef<typeof RadixDropdownMenu.Root>;

export const DropdownMenuTrigger = RadixDropdownMenu.Trigger;
export type DropdownMenuTriggerProps = ComponentPropsWithoutRef<typeof RadixDropdownMenu.Trigger>;

export interface DropdownMenuContentProps
  extends ComponentPropsWithoutRef<typeof RadixDropdownMenu.Content> {
  container?: HTMLElement | null;
}

export const DropdownMenuContent = forwardRef<
  ElementRef<typeof RadixDropdownMenu.Content>,
  DropdownMenuContentProps
>(function DropdownMenuContent(
  { sideOffset = 6, collisionPadding = 8, align = 'start', container, className, children, ...rest },
  ref,
) {
  const classes = ['ui-menu', className ?? ''].filter(Boolean).join(' ');
  return (
    <RadixDropdownMenu.Portal container={container}>
      <RadixDropdownMenu.Content
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        align={align}
        className={classes}
        {...rest}
      >
        <RadixLayer />
        {children}
      </RadixDropdownMenu.Content>
    </RadixDropdownMenu.Portal>
  );
});

export type DropdownMenuItemProps = ComponentPropsWithoutRef<typeof RadixDropdownMenu.Item>;

export const DropdownMenuItem = forwardRef<
  ElementRef<typeof RadixDropdownMenu.Item>,
  DropdownMenuItemProps
>(function DropdownMenuItem({ className, ...rest }, ref) {
  const classes = ['ui-menu__item', className ?? ''].filter(Boolean).join(' ');
  return <RadixDropdownMenu.Item ref={ref} className={classes} {...rest} />;
});

export type DropdownMenuCheckboxItemProps = ComponentPropsWithoutRef<
  typeof RadixDropdownMenu.CheckboxItem
>;

export const DropdownMenuCheckboxItem = forwardRef<
  ElementRef<typeof RadixDropdownMenu.CheckboxItem>,
  DropdownMenuCheckboxItemProps
>(function DropdownMenuCheckboxItem({ className, ...rest }, ref) {
  const classes = ['ui-menu__item', className ?? ''].filter(Boolean).join(' ');
  return <RadixDropdownMenu.CheckboxItem ref={ref} className={classes} {...rest} />;
});

export type DropdownMenuSeparatorProps = ComponentPropsWithoutRef<
  typeof RadixDropdownMenu.Separator
>;

export const DropdownMenuSeparator = forwardRef<
  ElementRef<typeof RadixDropdownMenu.Separator>,
  DropdownMenuSeparatorProps
>(function DropdownMenuSeparator({ className, ...rest }, ref) {
  const classes = ['ui-menu__sep', className ?? ''].filter(Boolean).join(' ');
  return <RadixDropdownMenu.Separator ref={ref} className={classes} {...rest} />;
});

export const DropdownMenuSub = RadixDropdownMenu.Sub;
export type DropdownMenuSubProps = ComponentPropsWithoutRef<typeof RadixDropdownMenu.Sub>;

export type DropdownMenuSubTriggerProps = ComponentPropsWithoutRef<
  typeof RadixDropdownMenu.SubTrigger
>;

export const DropdownMenuSubTrigger = forwardRef<
  ElementRef<typeof RadixDropdownMenu.SubTrigger>,
  DropdownMenuSubTriggerProps
>(function DropdownMenuSubTrigger({ className, ...rest }, ref) {
  const classes = ['ui-menu__item', className ?? ''].filter(Boolean).join(' ');
  return <RadixDropdownMenu.SubTrigger ref={ref} className={classes} {...rest} />;
});

export interface DropdownMenuSubContentProps
  extends ComponentPropsWithoutRef<typeof RadixDropdownMenu.SubContent> {
  container?: HTMLElement | null;
}

export const DropdownMenuSubContent = forwardRef<
  ElementRef<typeof RadixDropdownMenu.SubContent>,
  DropdownMenuSubContentProps
>(function DropdownMenuSubContent(
  { sideOffset = 4, collisionPadding = 8, container, className, ...rest },
  ref,
) {
  const classes = ['ui-menu', className ?? ''].filter(Boolean).join(' ');
  return (
    <RadixDropdownMenu.Portal container={container}>
      <RadixDropdownMenu.SubContent
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={classes}
        {...rest}
      />
    </RadixDropdownMenu.Portal>
  );
});
