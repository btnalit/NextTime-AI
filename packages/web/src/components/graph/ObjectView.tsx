import type { ConflictWire, FactWire, ObjectWire } from '@nexttime/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import type { ResourceState } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, shortId } from '../../lib/format.js';
import { groupFacts } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { RowMenu } from '../kit/row-menu.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Tabs } from '../kit/tabs.js';
import { useToast } from '../kit/toast.js';
import { AsOfPicker } from './AsOfPicker.js';
import { ConflictList, ConflictsRead } from './ConflictsPanel.js';
import { useGraphObjects, useResolvedObjects } from './GraphObjectsContext.js';
import { NeighbourList } from './NeighbourList.js';
import { NeighbourhoodView } from './NeighbourhoodView.js';
import { ObjectCard } from './ObjectCard.js';
import { ObjectProperties } from './ObjectProperties.js';

export interface ObjectViewProps {
  readonly http: CapabilityCaller;
  readonly objectId: string;
  /** The frozen `state_at{at}` instant (ISO) — the page's session instant, or `?at=`. */
  readonly at: string;
  /** `true` when `at` is an instant the reader picked rather than the session clock. */
  readonly timeTravel: boolean;
  readonly identityKeys: ReadonlyMap<string, readonly string[]>;
  readonly conflicts: ReadonlyMap<string, readonly ConflictWire[]>;
  /** How the read behind `conflicts` stands: unread, they are not zero. */
  readonly conflictsState: ResourceState<unknown>;
  /** The focus trail (Object ids, oldest first, the current one last) — breadcrumb chips. */
  readonly trail: readonly string[];
  /** Whether there is a way back to show: to the Object walked from, to the relationship's Facts,
   *  or, where the list is not beside this pane, to the search. */
  readonly showTrail: boolean;
  readonly onFocus: (objectId: string) => void;
  readonly onBack: () => void;
  /** Legacy 147: the relationship type this Object was opened from (`?relation=`) — the first
   *  Back returns to that list rather than to the search. */
  readonly backToRelation?: string;
  readonly onProvenance: (fact: FactWire) => void;
  readonly onRefresh: () => void;
  readonly onAsOfChange: (atIso: string | undefined) => void;
  /** Reads the open Conflicts again: one was resolved here, or the last read failed. */
  readonly onReloadConflicts: () => void;
}

type ObjectTab = 'facts' | 'properties' | 'conflicts';

interface StateAtResult {
  readonly object: ObjectWire | null;
  readonly facts: readonly FactWire[];
}

/** What was read, and of which Object, at now or at an instant the reader picked. */
interface Shown extends StateAtResult {
  readonly objectId: string;
  readonly live: boolean;
}

/** Where the focus goes when a write takes the row it stood on: that row if it is still there, else
 *  the one after it, else the one before. `[data-fact-id]`, `[data-conflict-id]`. */
function rowsFrom(view: HTMLElement | null, attribute: string, id: string): readonly string[] {
  const ids = [...(view?.querySelectorAll(`li[${attribute}]`) ?? [])].map(
    (row) => row.getAttribute(attribute) ?? '',
  );
  const index = ids.indexOf(id);
  return [...ids.slice(index), ...ids.slice(0, Math.max(index, 0)).reverse()];
}

/**
 * components/graph/ObjectView (plan §5.7 "Object view"): the focused Object — its head,
 * and on three tabs its Facts (the list, and the neighbourhood picture beside it), its properties
 * and its open Conflicts (docs/console/modules-design-2026-12-24.md 11.6 图谱) — from one
 * `state_at{objectId, at}` call. Why `state_at` and not `get_object` + `traverse`: `traverse`'s
 * wire result is ids only (`{nodes, edges:{linkId, linkType, source, target, depth}}`, no
 * `epistemicStatus` / `confidence` / validity / `lastObservedAt`, and no `direction` param on the
 * wire) — the Fact row the plan asks for cannot be rendered from it; `state_at` returns the Object
 * (same query as `get_object`) plus every Fact touching it as full `FactWire` rows, which at
 * `at = now` is exactly `traverse` depth 1's active set. The same call with a different `at` is
 * the 「看某个时刻」 time travel (§5.7 item 5), so that comes for free. `at` is frozen by the page
 * (`useCapability` keys its cache on the serialized params — a per-render `new Date()` would
 * reload forever), so going back along the trail renders from cache at once and only revalidates
 * in the background. Read again at a later now (after a write, 「刷新」), the Object stays on show until
 * the answer is there, so an open group, the scroll position and the row in hand stay put.
 */
export function ObjectView({
  http,
  objectId,
  at,
  timeTravel,
  identityKeys,
  conflicts,
  conflictsState,
  trail,
  showTrail,
  onFocus,
  onBack,
  backToRelation,
  onProvenance,
  onRefresh,
  onAsOfChange,
  onReloadConflicts,
}: ObjectViewProps) {
  const t = useT();
  const toast = useToast();
  const state = useCapability<Shown>(
    http,
    'state_at',
    { objectId, at },
    {
      load: async () => ({
        ...(await http.call<StateAtResult>('state_at', { objectId, at })),
        objectId,
        live: !timeTravel,
      }),
    },
  );
  const { prime, nameOf } = useGraphObjects();
  const asOf = useMemo(() => Date.parse(at), [at]);
  const [showPicture, setShowPicture] = useState(true);
  const [tab, setTab] = useState<ObjectTab>('facts');

  // The page reads at the instant it was opened, when a Fact just replaced or retired still stood as
  // it was: after a write it reads at now, or the reader sees no change.
  const readAgain = () => (timeTravel ? void state.reload() : onRefresh());

  const read = state.state.status === 'ready' ? state.state.data : undefined;
  const lastLive = useRef<Shown | undefined>(undefined);
  if (read?.live && read.object?.id === read.objectId) lastLive.current = read;
  const data =
    read ?? (!timeTravel && lastLive.current?.objectId === objectId ? lastLive.current : undefined);
  const refreshing = state.state.status === 'ready' ? state.state.refreshing : data !== undefined;
  const refreshError =
    state.state.status === 'ready'
      ? state.state.refreshError
      : state.state.status === 'error'
        ? state.state.error
        : null;

  const view = useRef<HTMLDivElement>(null);
  const written = useRef<{ readonly attribute: string; readonly ids: readonly string[] } | null>(
    null,
  );
  const afterWrite = (attribute: 'data-fact-id' | 'data-conflict-id', id: string): void => {
    written.current = { attribute, ids: rowsFrom(view.current, attribute, id) };
    readAgain();
  };
  useEffect(() => {
    if (data?.object) prime([data.object]);
  }, [data, prime]);
  // Earlier crumbs need names; the current Object is primed from `state_at` above, so it is
  // excluded here rather than fetched a second time on a deep link.
  const previousCrumbs = useMemo(() => trail.slice(0, -1), [trail]);
  useResolvedObjects(previousCrumbs);

  const groups = useMemo(() => (data ? groupFacts(data.facts, objectId) : []), [data, objectId]);

  // Each open Conflict one of this Object's Facts is a side of, once.
  const ownConflicts = useMemo(() => {
    const byId = new Map<string, ConflictWire>();
    for (const fact of data?.facts ?? [])
      for (const conflict of conflicts.get(fact.id) ?? []) byId.set(conflict.id, conflict);
    return [...byId.values()];
  }, [data, conflicts]);

  // What a write changed is on show: the button that made it may be gone, and the focus with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when what is on show changes.
  useEffect(() => {
    const from = written.current;
    if (from === null || state.state.status === 'loading') return;
    const row = from.ids
      .map((id) => view.current?.querySelector<HTMLElement>(`li[${from.attribute}="${id}"]`))
      .find((element) => element != null);
    // A resolved Conflict goes with its own read, which may come after the Object's.
    if (from.attribute === 'data-conflict-id' && row?.getAttribute(from.attribute) === from.ids[0])
      return;
    written.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    if (row) row.tabIndex = -1;
    (row ?? view.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus({
      preventScroll: row !== undefined,
    });
  }, [data, ownConflicts]);

  // The banner that says a refresh failed stands above the Facts, out of sight of a row far down a
  // long list, whose 「已验证」 would be the last word read.
  const warnedOf = useRef<unknown>(null);
  useEffect(() => {
    if (refreshError === null || written.current === null || warnedOf.current === refreshError)
      return;
    warnedOf.current = refreshError;
    toast.push({
      tone: 'warn',
      title: t('改动已保存，但页面没有刷新成功', 'Saved, but the page could not be refreshed'),
      description: t(
        '现在看到的还是改动前的内容。点对象上方的刷新再读一次。',
        'What you see is from before the change. Use Refresh above the Object to read it again.',
      ),
    });
  }, [refreshError, toast, t]);

  const objectName = data?.object ? nameOf(data.object.id) : undefined;

  async function copyId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(objectId);
      toast.push({ tone: 'ok', title: t('已复制对象 ID', 'Object id copied') });
    } catch {
      toast.push({
        tone: 'danger',
        title: t('没有复制成功', 'Could not copy'),
        description: objectId,
      });
    }
  }

  return (
    <div
      ref={view}
      className="stack graph-object-view"
      data-testid="graph-object-view"
      data-object-id={objectId}
    >
      {showTrail ? (
        <nav
          className="graph-trail"
          aria-label={t('走过的对象', 'Objects walked through')}
          data-testid="graph-trail"
        >
          <Button variant="ghost" size="s" onClick={onBack} data-testid="graph-back">
            <Icon name="arrow-left" />
            {trail.length > 1
              ? t('返回', 'Back')
              : backToRelation !== undefined
                ? t(`返回关系 ${backToRelation}`, `Back to ${backToRelation}`)
                : t('返回搜索', 'Back to search')}
          </Button>
          {trail.length > 1 ? (
            <ol className="graph-trail-list">
              {trail.map((id, index) => {
                const name = nameOf(id) ?? <span className="mono">{shortId(id)}</span>;
                return (
                  <li key={id} className="graph-trail-item">
                    {index === trail.length - 1 ? (
                      <span aria-current="page" data-testid="graph-trail-current">
                        {name}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="graph-trail-link"
                        onClick={() => onFocus(id)}
                        data-testid="graph-trail-link"
                      >
                        {name}
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : null}
        </nav>
      ) : null}

      {timeTravel ? (
        <Notice tone="warn" testId="graph-as-of-notice">
          <div className="graph-as-of-notice">
            <span>
              {t(
                `你在看 ${formatDateTime(at)} 的样子：列出的是当时有效的事实。`,
                `You are viewing ${formatDateTime(at)}: the Facts listed are the ones valid then.`,
              )}
            </span>
            <Button
              size="s"
              variant="secondary"
              onClick={() => onAsOfChange(undefined)}
              data-testid="graph-as-of-now"
            >
              {t('回到现在', 'Back to now')}
            </Button>
          </div>
        </Notice>
      ) : null}

      {data === undefined && state.state.status !== 'error' ? (
        <SkeletonRows
          count={6}
          label={t('正在读取对象', 'Loading the Object')}
          testId="graph-object-loading"
        />
      ) : data === undefined ? (
        <ErrorBanner
          error={refreshError}
          title={t('无法读取对象', 'Could not load this Object')}
          onRetry={() => void state.reload()}
          testId="graph-object-error"
        />
      ) : data.object === null ? (
        <EmptyState
          title={t('对象不存在或不可见', 'Object not found or not visible')}
          body={
            <span className="row-wrap">
              <RefChip kind="object" id={objectId} size="s" />
              <span>
                {t(
                  '可能已被清除，或属于你看不到的私有来源。',
                  'It may have been purged, or belong to a private Source you cannot see.',
                )}
              </span>
            </span>
          }
          action={
            <Button variant="secondary" size="s" onClick={onBack}>
              {t('返回', 'Back')}
            </Button>
          }
          testId="graph-object-missing"
        />
      ) : (
        <>
          <ObjectCard
            object={data.object}
            identityKeys={identityKeys.get(data.object.objectType)}
            asOf={asOf}
            testId="graph-object-card"
            actions={
              <>
                <AsOfPicker at={at} since={data.object.createdAt} onPick={onAsOfChange} />
                <Button
                  size="s"
                  variant="ghost"
                  className="w-7 px-0"
                  onClick={readAgain}
                  aria-label={t('刷新', 'Refresh')}
                  title={t('刷新', 'Refresh')}
                  aria-busy={refreshing || undefined}
                  data-testid="graph-refresh"
                >
                  <Icon name="refresh" className={refreshing ? 'animate-spin' : undefined} />
                </Button>
                <RowMenu
                  rowName={objectName ?? shortId(objectId)}
                  testId="graph-object-menu"
                  items={[
                    {
                      id: 'copy',
                      label: t('复制对象 ID', 'Copy the Object id'),
                      onSelect: () => void copyId(),
                      testId: 'graph-copy-id',
                    },
                    {
                      id: 'picture',
                      label: showPicture
                        ? t('隐藏邻居图', 'Hide the picture')
                        : t('显示邻居图', 'Show the picture'),
                      onSelect: () => setShowPicture((value) => !value),
                      testId: 'graph-toggle-picture',
                    },
                  ]}
                />
              </>
            }
          />

          {refreshError !== null ? (
            <ErrorBanner
              error={refreshError}
              title={t(
                '刷新失败，下面是上一次读到的内容',
                'Refresh failed; below is what was last read',
              )}
              onRetry={() => void state.reload()}
              testId="graph-refresh-error"
            />
          ) : null}

          <Tabs<ObjectTab>
            variant="page"
            ariaLabel={t('对象的内容', 'What the Object holds')}
            value={tab}
            onChange={setTab}
            options={[
              {
                value: 'facts',
                label: t('邻居与事实', 'Neighbours & Facts'),
                count: data.facts.length,
                testId: 'graph-tab-facts',
              },
              {
                value: 'properties',
                label: t('属性', 'Properties'),
                count: Object.keys(data.object.properties).length,
                testId: 'graph-tab-properties',
              },
              {
                value: 'conflicts',
                label: t('冲突', 'Conflicts'),
                count: conflictsState.status === 'ready' ? ownConflicts.length : undefined,
                testId: 'graph-tab-conflicts',
              },
            ]}
          />
          <section
            aria-label={
              tab === 'facts'
                ? t('邻居与事实', 'Neighbours & Facts')
                : tab === 'properties'
                  ? t('属性', 'Properties')
                  : t('冲突', 'Conflicts')
            }
          >
            {tab === 'properties' ? (
              <ObjectProperties properties={data.object.properties} />
            ) : tab === 'conflicts' ? (
              <ConflictsRead state={conflictsState} onRetry={onReloadConflicts}>
                {ownConflicts.length === 0 ? (
                  <EmptyState
                    title={t('没有未解决的冲突', 'No open Conflicts')}
                    body={t(
                      '两个来源对同一条关系说法不一时，会在这里对比和解决。',
                      'When two sources disagree on one relation, it is compared and resolved here.',
                    )}
                    testId="graph-object-conflicts-empty"
                  />
                ) : (
                  <ConflictList
                    http={http}
                    conflicts={ownConflicts}
                    onResolved={(conflictId) => {
                      onReloadConflicts();
                      afterWrite('data-conflict-id', conflictId);
                    }}
                  />
                )}
              </ConflictsRead>
            ) : data.facts.length === 0 ? (
              <EmptyState
                title={t('没有关联事实', 'No Facts touch this Object')}
                body={
                  timeTravel
                    ? t('在该时刻没有有效的事实。', 'Nothing was valid at that instant.')
                    : t(
                        '采集器或 Worker 写入的关系会出现在这里。',
                        'Relations a collector or Worker writes appear here.',
                      )
                }
                testId="graph-facts-empty"
              />
            ) : (
              <div className="graph-facts" data-picture={showPicture}>
                {showPicture ? (
                  <NeighbourhoodView
                    objectId={objectId}
                    objectName={objectName}
                    facts={data.facts}
                    asOf={asOf}
                    conflicts={conflicts}
                    onFocus={onFocus}
                  />
                ) : null}
                <NeighbourList
                  key={objectId}
                  groups={groups}
                  objectId={objectId}
                  asOf={asOf}
                  conflicts={conflicts}
                  onExpand={onFocus}
                  onProvenance={onProvenance}
                  http={http}
                  onFactChanged={(factId) => afterWrite('data-fact-id', factId)}
                />
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
