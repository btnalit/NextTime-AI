import type { ReactNode } from 'react';
import { useT } from '../../lib/i18n.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { Icon } from '../kit/icon.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { ListRow } from '../kit/list-row.js';
import { StatusChip } from '../kit/status-chip.js';

/**
 * components/catalog/CatalogLayout (docs/console/modules-design-2026-12-24.md 11.5 rules 2 and 3,
 * batch 14b): how 能力目录 and 能力包 draw a row of a list and the page of what is open. The list
 * stands on the page, the open row a card with an outline; the detail is the card beside it, read
 * in sections from what it is to who uses it.
 */
export const CATALOG_LIST = 'catalog-list [&>li]:border-b-0';

export interface CatalogRowProps {
  /** What a person calls it. */
  readonly name: ReactNode;
  /** What tells it apart: its code name, its version, the system it is on. */
  readonly line: ReactNode;
  /** A definition's status, said only when it is out of the ordinary: published is the ordinary
   *  case. Not given for what is not a definition (a pack, an install record). */
  readonly status?: string;
  /** The row's one coloured mark, after the status. */
  readonly mark?: ReactNode;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly trailing?: ReactNode;
  readonly testId: string;
}

export function CatalogRow({
  name,
  line,
  status,
  mark,
  selected,
  onSelect,
  trailing,
  testId,
}: CatalogRowProps) {
  return (
    <ListRow
      testId={testId}
      selected={selected}
      onSelect={onSelect}
      trailing={trailing}
      data={status !== undefined ? { 'data-row-status': status } : undefined}
      className={`rounded-m border border-l px-3 ${
        selected ? 'border-text border-l-text bg-surface-1 shadow-raised' : 'border-transparent'
      }`}
    >
      <span className="catalog-row">
        <span className="catalog-row-line">
          <span className="catalog-row-name">{name}</span>
          {status !== undefined ? <UnusualStatus status={status} /> : null}
          {mark}
        </span>
        <span className="catalog-row-facts">{line}</span>
      </span>
    </ListRow>
  );
}

/** A definition's status in a list: nothing for a published one, a grey mark for the others. */
export function UnusualStatus({ status }: { readonly status: string }) {
  const t = useT();
  if (status === 'published') return null;
  return (
    <span className="chip chip-neutral chip-s" data-status={status}>
      {labelText(statusChipStyle('publishable', status), t)}
    </span>
  );
}

/** The top of a detail: its marks and version, what can be done to it at the right end, its title,
 *  and the line under the title. `title` is the page's own element, since it may take focus. */
export function CatalogDetailHead({
  marks,
  version,
  status,
  versionTestId,
  tools,
  title,
  line,
}: {
  readonly marks?: ReactNode;
  readonly version: number | undefined;
  readonly status: string;
  readonly versionTestId?: string;
  readonly tools?: ReactNode;
  readonly title: ReactNode;
  readonly line?: ReactNode;
}) {
  const t = useT();
  return (
    <header className="catalog-detail-head">
      <div className="catalog-detail-top">
        {marks}
        {status === 'published' ? null : (
          <StatusChip machine="publishable" status={status} size="s" />
        )}
        <span className="text-3 text-small">
          {version !== undefined ? <span data-testid={versionTestId}>v{version}</span> : null}
          {status === 'published' ? (
            <span data-status={status}>
              {version !== undefined ? ' · ' : null}
              {labelText(statusChipStyle('publishable', status), t)}
            </span>
          ) : null}
        </span>
        {tools ? <span className="catalog-detail-tools">{tools}</span> : null}
      </div>
      {title}
      {line ? <div className="catalog-detail-line">{line}</div> : null}
    </header>
  );
}

/** One part of a detail, under a small heading of its own. */
export function CatalogSection({
  title,
  children,
  testId,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  return (
    <section className="catalog-section" data-testid={testId}>
      <h3 className="catalog-section-title">{title}</h3>
      {children}
    </section>
  );
}

/** What few readers need: one line until it is opened. */
export function CatalogFold({
  title,
  children,
  testId,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  return (
    <details className="catalog-fold" data-testid={testId}>
      <summary>
        <Icon name="chevron-right" className="icon-chevron" />
        {title}
      </summary>
      <div className="catalog-fold-body">{children}</div>
    </details>
  );
}

/** Whose version this is and who wrote it: a part of a draft's page, since whoever publishes it
 *  weighs it, and a folded detail of a version past that. */
export function CatalogWrittenBy({
  status,
  items,
  testId,
}: {
  readonly status: string;
  readonly items: readonly KeyValueItem[];
  readonly testId: string;
}) {
  const t = useT();
  if (items.length === 0) return null;
  return status === 'draft' ? (
    <CatalogSection title={t('谁写的', 'Who wrote it')} testId={testId}>
      <CatalogFacts items={items} />
    </CatalogSection>
  ) : (
    <CatalogFold
      title={t('技术细节：谁写的这一版', 'Technical details: who wrote this version')}
      testId={testId}
    >
      <CatalogFacts items={items} />
    </CatalogFold>
  );
}

export function CatalogFacts({ items }: { readonly items: readonly KeyValueItem[] }) {
  return <KeyValue className="catalog-facts" items={items} />;
}
