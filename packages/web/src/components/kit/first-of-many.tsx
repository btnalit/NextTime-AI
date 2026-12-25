import type { ReactNode } from 'react';
import { useT } from '../../lib/i18n.js';

export interface FirstOfManyProps<T> {
  readonly items: readonly T[];
  readonly render: (item: T) => ReactNode;
  /** An item as plain text: 「+N」 says the rest by name to a screen reader. */
  readonly text: (item: T) => string;
  readonly moreTestId?: string;
}

/**
 * components/kit/first-of-many (console redesign batch 8a): a table cell that holds several values
 * shows the first and 「+N」, on one line, so a row is one line high and no value is cut at the
 * table's edge. The row's own panel lists them all.
 */
export function FirstOfMany<T>({ items, render, text, moreTestId }: FirstOfManyProps<T>) {
  const t = useT();
  const [first, ...rest] = items;
  if (first === undefined) return <span className="text-3">—</span>;
  const names = rest.map(text);
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap">
      <span className="min-w-0 max-w-44 truncate">{render(first)}</span>
      {rest.length > 0 ? (
        <span className="text-12 text-text-3" title={names.join('\n')} data-testid={moreTestId}>
          <span aria-hidden="true">+{rest.length}</span>
          <span className="visually-hidden">
            {t(`另有 ${names.join('、')}`, `and ${names.join(', ')}`)}
          </span>
        </span>
      ) : null}
    </span>
  );
}
