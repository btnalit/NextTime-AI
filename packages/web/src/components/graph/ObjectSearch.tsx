import type { ObjectWire, OntologyObjectTypeWire } from '@nexttime/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CapabilityListResult } from '../../hooks/useCapability.js';
import { useT } from '../../lib/i18n.js';
import { CATALOG_LIST } from '../catalog/CatalogLayout.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterBar, FilterSearch } from '../kit/filter-bar.js';
import { List } from '../kit/list-row.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { ObjectRow } from './ObjectCard.js';
import { TypeFilter } from './TypeFilter.js';

export interface ObjectSearchProps {
  /** `search`, read by the page: the page opens its first row. */
  readonly results: CapabilityListResult<ObjectWire>;
  /** The applied filter (from the hash) — the fields follow it. */
  readonly q: string;
  readonly type: string;
  readonly onFilter: (q: string, type: string) => void;
  readonly onOpen: (objectId: string) => void;
  readonly selectedId?: string;
  /** `undefined` while loading. */
  readonly types: readonly OntologyObjectTypeWire[] | undefined;
  readonly typesFailed: boolean;
  readonly identityKeys: ReadonlyMap<string, readonly string[]>;
  readonly asOf: number;
}

/** Page size for `search` (kernel default 50, max 200 — a shorter page keeps the list scannable;
 *  「加载更多」 follows `nextCursor`). */
export const SEARCH_PAGE_SIZE = 25;

/** How long typing rests before it is searched. */
const TYPING_MS = 300;

/**
 * components/graph/ObjectSearch (docs/console/modules-design-2026-12-24.md 11.6 图谱): the search
 * row and the list under it. What is typed is searched once typing rests, a type as soon as it is
 * picked; an empty search is the workspace's most recently updated Objects, so the list is never
 * blank without a reason.
 */
export function ObjectSearch({
  results,
  q,
  type,
  onFilter,
  onOpen,
  selectedId,
  types,
  typesFailed,
  identityKeys,
  asOf,
}: ObjectSearchProps) {
  const t = useT();
  const [draft, setDraft] = useState({ q, type });
  // What this row last asked for. An address that says something else (Back, a link) moves the
  // fields; the answer to its own request must not take back letters typed since.
  const asked = useRef({ q, type });
  const timer = useRef<number | undefined>(undefined);
  const row = useRef<HTMLDivElement>(null);
  const filter = useRef(onFilter);
  filter.current = onFilter;
  useEffect(() => {
    if (asked.current.q === q && asked.current.type === type) return;
    window.clearTimeout(timer.current);
    asked.current = { q, type };
    setDraft({ q, type });
  }, [q, type]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const apply = useCallback((next: { readonly q: string; readonly type: string }): void => {
    window.clearTimeout(timer.current);
    const wanted = { q: next.q.trim(), type: next.type.trim() };
    if (asked.current.q === wanted.q && asked.current.type === wanted.type) return;
    asked.current = wanted;
    filter.current(wanted.q, wanted.type);
  }, []);
  const typed = (next: { readonly q: string; readonly type: string }): void => {
    setDraft(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => apply(next), TYPING_MS);
  };
  const picked = (next: { readonly q: string; readonly type: string }): void => {
    setDraft(next);
    apply(next);
  };

  const browsing = q === '' && type === '';
  const { state } = results;

  return (
    <div className="graph-search" data-testid="graph-search" ref={row}>
      <FilterBar testId="graph-search-form" onSubmit={() => apply(draft)}>
        <FilterSearch
          id="graph-q"
          label={t('搜索对象', 'Search Objects')}
          placeholder={t('名字、地址或摘要值', 'Name, address or digest')}
          value={draft.q}
          onChange={(value) => typed({ ...draft, q: value })}
          data-testid="graph-q"
        />
        <TypeFilter
          id="graph-type"
          value={draft.type}
          onChange={(value) => (typesFailed ? typed : picked)({ ...draft, type: value })}
          types={types}
          failed={typesFailed}
        />
      </FilterBar>

      <div className="graph-list-head">
        <h2 className="graph-list-title">
          {browsing ? t('最近更新', 'Recently updated') : t('结果', 'Results')}
        </h2>
        {browsing ? null : (
          <Button
            variant="ghost"
            size="s"
            onClick={() => {
              picked({ q: '', type: '' });
              // The button goes away with the filter it clears.
              row.current?.querySelector<HTMLElement>('input')?.focus();
            }}
            data-testid="graph-search-clear"
          >
            {t('清除筛选', 'Clear filters')}
          </Button>
        )}
        <span className="graph-list-count" aria-live="polite" data-testid="graph-result-count">
          {state.status === 'ready'
            ? t(
                `${state.data.items.length}${state.data.nextCursor !== undefined ? '+' : ''} 个`,
                `${state.data.items.length}${state.data.nextCursor !== undefined ? '+' : ''}`,
              )
            : null}
        </span>
      </div>

      {state.status === 'loading' ? (
        <SkeletonRows
          count={5}
          label={t('正在读取对象', 'Loading Objects')}
          testId="graph-results-loading"
        />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法搜索对象', 'Could not search Objects')}
          onRetry={() => void results.reload()}
          testId="graph-results-error"
        />
      ) : state.data.items.length === 0 ? (
        <EmptyState
          title={
            browsing
              ? t('还没有对象', 'No Objects yet')
              : t('没有匹配的对象', 'No matching Objects')
          }
          body={
            browsing
              ? t(
                  '采集器或 Worker 写入后，对象会出现在这里。',
                  'A collector run or a Worker result creates them.',
                )
              : t('换一个关键字或类型。', 'Try another query or type.')
          }
          testId="graph-results-empty"
        />
      ) : (
        <>
          {state.refreshError !== null ? (
            <ErrorBanner
              error={state.refreshError}
              title={t('刷新失败', 'Refresh failed')}
              onRetry={() => void results.reload()}
            />
          ) : null}
          <List
            ariaLabel={t('对象', 'Objects')}
            testId="graph-results"
            className={`${CATALOG_LIST} graph-results`}
          >
            {state.data.items.map((object) => (
              <ObjectRow
                key={object.id}
                object={object}
                identityKeys={identityKeys.get(object.objectType)}
                asOf={asOf}
                onOpen={onOpen}
                selected={object.id === selectedId}
                testId="graph-result-row"
              />
            ))}
          </List>
          {results.loadMoreError !== null ? (
            <ErrorBanner
              error={results.loadMoreError}
              title={t('无法加载更多', 'Could not load more')}
            />
          ) : null}
          {state.data.nextCursor !== undefined ? (
            <div className="row">
              <Button
                variant="secondary"
                size="s"
                aria-busy={results.loadingMore || undefined}
                onClick={() => {
                  if (!results.loadingMore) void results.loadMore();
                }}
                data-testid="graph-load-more"
              >
                {results.loadingMore ? t('正在加载…', 'Loading…') : t('加载更多', 'Load more')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
