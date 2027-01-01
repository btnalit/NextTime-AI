import {
  type HTMLAttributes,
  type TdHTMLAttributes,
  type ThHTMLAttributes,
  forwardRef,
} from 'react';
import { cn } from '../../lib/cn.js';

/**
 * components/kit/table (S8 W1-A0, docs/development-tasks.md §5e decision F3): a styled table
 * shell only — plain semantic `<table>` markup on the §5.9 tokens, no data-grid behaviour.
 * `components/kit/data-table.tsx` (S8 W1-A4, audit S3) wires TanStack Table's sort-state engine
 * on top of this shell and adds the responsive card/sticky-column behaviour — reach for that
 * unless a page genuinely needs only the bare shell with hand-written `<thead>`/`<tbody>` markup.
 */
export interface TableProps extends HTMLAttributes<HTMLTableElement> {
  /** For a table that scrolls sideways and holds nothing to focus: names its scroller and gives it
   *  a tab stop, so the arrow keys can reach the columns past the edge (WCAG 2.1.1). */
  readonly scrollerLabel?: string | undefined;
}

export const Table = forwardRef<HTMLTableElement, TableProps>(function Table(
  { className, scrollerLabel, ...rest },
  ref,
) {
  const table = (
    <table ref={ref} className={cn('w-full border-collapse text-13', className)} {...rest} />
  );
  const scroller = 'relative w-full overflow-x-auto';
  return scrollerLabel === undefined ? (
    <div className={scroller}>{table}</div>
  ) : (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the scroller is what the arrow keys move.
    <section className={scroller} aria-label={scrollerLabel} tabIndex={0}>
      {table}
    </section>
  );
});

export const TableHeader = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(function TableHeader({ className, ...rest }, ref) {
  return <thead ref={ref} className={cn('border-b border-border', className)} {...rest} />;
});

export const TableBody = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(function TableBody({ className, ...rest }, ref) {
  return <tbody ref={ref} className={className} {...rest} />;
});

export const TableFooter = forwardRef<
  HTMLTableSectionElement,
  HTMLAttributes<HTMLTableSectionElement>
>(function TableFooter({ className, ...rest }, ref) {
  return (
    <tfoot
      ref={ref}
      className={cn('border-t border-border bg-surface-2 text-text-2', className)}
      {...rest}
    />
  );
});

export const TableRow = forwardRef<HTMLTableRowElement, HTMLAttributes<HTMLTableRowElement>>(
  function TableRow({ className, ...rest }, ref) {
    return (
      <tr
        ref={ref}
        className={cn('border-b border-border last:border-b-0 hover:bg-surface-2', className)}
        {...rest}
      />
    );
  },
);

export const TableHead = forwardRef<HTMLTableCellElement, ThHTMLAttributes<HTMLTableCellElement>>(
  function TableHead({ className, ...rest }, ref) {
    return (
      <th
        ref={ref}
        className={cn('px-2.5 py-(--cell-y) text-left text-12 font-medium text-text-3', className)}
        {...rest}
      />
    );
  },
);

export const TableCell = forwardRef<HTMLTableCellElement, TdHTMLAttributes<HTMLTableCellElement>>(
  function TableCell({ className, ...rest }, ref) {
    return <td ref={ref} className={cn('px-2.5 py-(--cell-y) text-text', className)} {...rest} />;
  },
);

export const TableCaption = forwardRef<
  HTMLTableCaptionElement,
  HTMLAttributes<HTMLTableCaptionElement>
>(function TableCaption({ className, ...rest }, ref) {
  return <caption ref={ref} className={cn('mt-2 text-12 text-text-3', className)} {...rest} />;
});
