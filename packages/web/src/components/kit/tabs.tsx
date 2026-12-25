import { useRef } from 'react';
import { cn } from '../../lib/cn.js';

export interface TabOption<V extends string> {
  readonly value: V;
  readonly label: string;
  readonly count?: number;
  readonly testId?: string;
}

export interface TabsProps<V extends string> {
  readonly ariaLabel: string;
  readonly value: V;
  readonly options: readonly TabOption<V>[];
  readonly onChange: (value: V) => void;
  readonly className?: string;
  /** `'segmented'` (default): a view or filter inside one section — 待处理 / 历史, 全部 / 进行中.
   *  `'page'`: the sections of a page — 审批中心's three queues, 能力目录's tabs — an underlined
   *  row across the page's width, so a section switch never looks like the filter beneath it. */
  readonly variant?: 'segmented' | 'page';
}

/**
 * components/kit/tabs (console redesign P3-1, DesignSystem.dc.html): a segmented control — options
 * side by side in one outline, the selected one on the neutral selected fill (round-4 design). Same tablist contract as the legacy
 * `components/ui/Tabs` (`role="tablist"`/`role="tab"`, roving `tabIndex`, arrow keys move
 * selection) plus Home/End and DOM focus following the selection, so a page can adopt this look
 * without changing how it drives the component. Radix has no bare tablist/toggle-group primitive
 * in this project's dependency set (only dialog/dropdown-menu/popover/tooltip/alert-dialog/slot),
 * so this is hand-rolled — same trade-off `components/ui/Tabs` already made.
 */
export function Tabs<V extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  className,
  variant = 'segmented',
}: TabsProps<V>) {
  const page = variant === 'page';
  const buttonRefs = useRef<Partial<Record<V, HTMLButtonElement | null>>>({});

  function moveTo(index: number): void {
    const next = options[(index + options.length) % options.length];
    if (!next) return;
    onChange(next.value);
    buttonRefs.current[next.value]?.focus();
  }

  return (
    <div
      className={cn(
        // `max-w-full flex-wrap`: never wider than its container — on a narrow screen the options
        // wrap to a second row instead of stretching the page sideways (UX acceptance of #663 P2-1).
        page
          ? 'flex w-full flex-wrap gap-x-6 border-border border-b'
          : 'inline-flex max-w-full flex-wrap self-start overflow-hidden rounded-m border border-control-border bg-surface-1',
        className,
      )}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[option.value] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              switch (event.key) {
                case 'ArrowRight':
                case 'ArrowDown':
                  event.preventDefault();
                  moveTo(index + 1);
                  break;
                case 'ArrowLeft':
                case 'ArrowUp':
                  event.preventDefault();
                  moveTo(index - 1);
                  break;
                case 'Home':
                  event.preventDefault();
                  moveTo(0);
                  break;
                case 'End':
                  event.preventDefault();
                  moveTo(options.length - 1);
                  break;
                default:
                  break;
              }
            }}
            className={cn(
              page
                ? // The selected section's 2px accent rule sits on the row's own 1px line (-mb-px).
                  '-mb-px inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap border-b-2 px-0.5 text-14 font-medium transition-colors'
                : // `-ml-px`: the line between two options, which a wrapped row's first option tucks under the
                  // outline. The focus ring sits inside, since the outline clips.
                  '-ml-px inline-flex min-h-[calc(var(--button-h)-2px)] items-center gap-1.5 whitespace-nowrap border-l border-border-strong px-3 text-13 transition-colors focus-visible:-outline-offset-2',
              page
                ? selected
                  ? 'border-accent text-text'
                  : 'border-transparent text-text-2 hover:border-border-strong hover:text-text'
                : selected
                  ? 'bg-surface-4 font-medium text-text'
                  : 'bg-transparent text-text-2 hover:bg-surface-2 hover:text-text',
            )}
            data-value={option.value}
            data-testid={option.testId}
          >
            {option.label}
            {option.count !== undefined ? (
              <span
                className={cn(
                  'tabular-nums',
                  // A neutral counter; the accent stays the selected section's rule alone.
                  page && 'min-w-5 rounded-full px-1.5 text-center text-12 leading-5',
                  page && (selected ? 'bg-border-strong text-text' : 'bg-border text-text-2'),
                )}
              >
                {option.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
