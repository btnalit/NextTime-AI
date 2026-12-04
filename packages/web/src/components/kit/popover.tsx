import * as PopoverPrimitive from '@radix-ui/react-popover';
import { type ComponentPropsWithoutRef, type ElementRef, forwardRef } from 'react';
import { cn } from '../../lib/cn.js';

/**
 * components/kit/popover: a non-modal panel anchored to its trigger, on Radix Popover —
 * positioning, Escape, outside click and focus return come from the primitive. For a short list
 * the reader glances at and leaves (the shell's 「等你决定」 bell, console redesign batch 1b); a
 * choice between actions is a `DropdownMenu`, a question that needs an answer is a `Confirm`.
 */
export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverClose = PopoverPrimitive.Close;

export const PopoverContent = forwardRef<
  ElementRef<typeof PopoverPrimitive.Content>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(function PopoverContent({ className, sideOffset = 8, collisionPadding = 12, ...rest }, ref) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-50 rounded-l border border-border bg-surface-1 shadow-1 outline-none',
          'max-h-[var(--radix-popover-content-available-height)] overflow-y-auto',
          className,
        )}
        {...rest}
      />
    </PopoverPrimitive.Portal>
  );
});
