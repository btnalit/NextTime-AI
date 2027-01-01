import { useRef } from 'react';
import { useT } from '../../lib/i18n.js';
import { Button } from './button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './dropdown-menu.js';
import { Icon } from './icon.js';

export interface RowMenuItem {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  /** A second line under the label: why it is disabled, or what will happen. In the menu itself,
   *  since a hover title never reaches a keyboard or a finger. */
  readonly note?: string;
  readonly danger?: boolean;
  readonly testId?: string;
}

export interface RowMenuProps {
  /** The row's own name, so a screen reader hears which row's actions these are. */
  readonly rowName: string;
  readonly items: readonly RowMenuItem[];
  /** One of the row's actions is running. */
  readonly busy?: boolean;
  readonly testId?: string;
}

/**
 * components/kit/row-menu (console redesign batch 8a): a table row's 「⋯」, for a row with two or
 * more actions (`DataTable`'s `rowActions`). A row with one action keeps it as a text button.
 *
 * An item runs once the menu has closed and focus is back on 「⋯」. Run any earlier, a
 * `kit/confirm` anchored here would open first and lose its focus to the closing menu, which counts
 * as leaving it and closes it again; a drawer would remember the vanished item as its opener.
 */
export function RowMenu({ rowName, items, busy = false, testId }: RowMenuProps) {
  const t = useT();
  const chosen = useRef<(() => void) | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="s"
          className="w-7 px-0 text-text-2 aria-expanded:bg-surface-3 aria-expanded:text-text"
          aria-label={t(`${rowName} 的操作`, `Actions for ${rowName}`)}
          aria-busy={busy || undefined}
          data-testid={testId}
        >
          {busy ? (
            <Icon name="refresh" className="animate-spin" />
          ) : (
            // Three dots in the icons' usual stroke are a hairline: drawn to be seen.
            <Icon name="more" strokeWidth={3} />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="max-w-72"
        onCloseAutoFocus={(event) => {
          const run = chosen.current;
          if (run === null) return;
          chosen.current = null;
          event.preventDefault();
          trigger.current?.focus();
          run();
        }}
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.id}
            disabled={item.disabled}
            className={
              item.danger
                ? 'text-danger'
                : // Not faded: the note is why it cannot be picked, so it has to be readable.
                  item.disabled && item.note !== undefined
                  ? 'text-text-3 data-[disabled]:opacity-100'
                  : undefined
            }
            onSelect={() => {
              chosen.current = item.onSelect;
            }}
            data-testid={item.testId}
          >
            <span className="flex min-w-0 flex-col">
              <span>{item.label}</span>
              {item.note !== undefined ? (
                <span className="whitespace-normal text-12 text-text-2">{item.note}</span>
              ) : null}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
