import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { type ComponentPropsWithoutRef, type ElementRef, forwardRef } from 'react';
import { cn } from '../../lib/cn.js';

/**
 * components/kit/dropdown-menu (S8 W1-A3, docs/development-tasks.md §5e decision F3, audit C3): an
 * overflow-actions menu on Radix Dropdown Menu — positioning, roving focus, Escape and
 * outside-click all come from the primitive. First (and so far only) consumer: `chat/ChatHeader`'s
 * 改名 / 归档 overflow menu — row 1 of the two-row chat top bar has no room left for two more
 * buttons at 1280/768 once the title, status badge and Stop are laid out (audit C3).
 */
export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

export const DropdownMenuContent = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(function DropdownMenuContent({ className, sideOffset = 6, ...rest }, ref) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        className={cn(
          'z-50 min-w-36 rounded-m border border-border bg-surface-1 p-1 shadow-1',
          className,
        )}
        {...rest}
      />
    </DropdownMenuPrimitive.Portal>
  );
});

export const DropdownMenuItem = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Item>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>
>(function DropdownMenuItem({ className, ...rest }, ref) {
  return (
    <DropdownMenuPrimitive.Item
      ref={ref}
      className={cn(
        'flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-s px-2 py-1.5 text-13 text-text outline-none data-[highlighted]:bg-surface-2 data-[disabled]:pointer-events-none data-[disabled]:opacity-55',
        className,
      )}
      {...rest}
    />
  );
});

export const DropdownMenuSeparator = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(function DropdownMenuSeparator({ className, ...rest }, ref) {
  return (
    <DropdownMenuPrimitive.Separator
      ref={ref}
      className={cn('my-1 h-px bg-border', className)}
      {...rest}
    />
  );
});

/** A one-of-several choice inside a menu (`role="menuitemradio"`, `aria-checked`): the user menu's
 *  界面语言 is the first. The check mark is the only visual difference from a plain item. */
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

export const DropdownMenuRadioItem = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.RadioItem>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(function DropdownMenuRadioItem({ className, children, ...rest }, ref) {
  return (
    <DropdownMenuPrimitive.RadioItem
      ref={ref}
      className={cn(
        'flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-s px-2 py-1.5 text-13 text-text outline-none data-[highlighted]:bg-surface-2',
        className,
      )}
      {...rest}
    >
      <span className="inline-flex w-4 shrink-0 justify-center" aria-hidden="true">
        <DropdownMenuPrimitive.ItemIndicator>
          <svg viewBox="0 0 24 24" width="14" height="14" focusable="false" aria-hidden="true">
            <path
              d="M5 12.5 9.5 17 19 7.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  );
});

/** A small caption above a group of items (the user menu's 「界面语言」). Not focusable. */
export const DropdownMenuLabel = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Label>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label>
>(function DropdownMenuLabel({ className, ...rest }, ref) {
  return (
    <DropdownMenuPrimitive.Label
      ref={ref}
      className={cn('px-2 pt-1.5 pb-1 text-12 text-text-3', className)}
      {...rest}
    />
  );
});
