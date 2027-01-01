import type { ConflictWire, FactWire, ObjectWire, OntologyTypeWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAnsweredFilter } from '../../hooks/useAnsweredFilter.js';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  conflictsByFactId,
  identityKeysByType,
  isValidInstant,
  objectTypeOptions,
} from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { Button } from '../kit/button.js';
import { useAutoSelect } from '../kit/master-detail.js';
import { PageHeader } from '../kit/page-header.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { ConflictsPanel } from './ConflictsPanel.js';
import { ExplorerLink } from './ExplorerLink.js';
import { FreshnessLegend } from './FreshnessLegend.js';
import { GraphFreshnessNotice } from './GraphFreshnessNotice.js';
import { GraphObjectsProvider, useGraphObjects } from './GraphObjectsContext.js';
import { ObjectSearch, SEARCH_PAGE_SIZE } from './ObjectSearch.js';
import { ObjectView } from './ObjectView.js';
import { OntologyTypesDrawer } from './OntologyTypesDrawer.js';
import { ProvenanceDrawer } from './ProvenanceDrawer.js';
import { RelationFactsView } from './RelationFactsView.js';
import { type GraphOverview, RelationTypes } from './RelationTypes.js';
import { useGraphQuery } from './useGraphQuery.js';

export interface GraphPageProps {
  readonly http: CapabilityCaller;
}

/** Open Conflicts fetched for the conflict marks — `list_conflicts` has no per-Object filter, so
 *  the page loads one page of open ones and matches by Fact id (a workspace with more open
 *  Conflicts than this shows marks for the first page only; reported as a kernel gap). */
const CONFLICT_PAGE = 200;

/** Where the two panes stand one above the other (styles/graph.css), and the list is the page until
 *  an Object is opened. */
const STACKED_QUERY = '(max-width: 960px)';

/**
 * components/graph/GraphPage: 图谱 Graph (`#/work/graph`, S6-D — docs/console-completion-plan.md
 * §5.7 / §12 item 1): the native object browser replacing the third-party Explorer bundle (which
 * stays as a transition behind the header's secondary link). Search & browse on the left
 * (`ObjectSearch`: `list_types` + `search`), the focused Object on the right (`ObjectView`:
 * `state_at`; a neighbour's name walks to it with a breadcrumb trail, 「溯源」 opens
 * `ProvenanceDrawer`: `explain`), freshness colouring by `last_observed_at` everywhere
 * (`lib/graph-freshness.ts`, legend at the bottom of the search pane). Side by side, the first
 * result is open from the start. Navigational state lives in the hash query
 * (`lib/graph-route.ts`): `?objectId=` is the deep link every object `RefChip` in the console can
 * point at; `?q=&type=` is the search; `?at=` is time travel.
 *
 * The "now" every `state_at` call and every freshness age uses is frozen once per page mount
 * (`sessionAt`) and advanced only by "刷新 Refresh" — so walking the trail back is a cache hit and
 * two rows are never coloured against two different clocks.
 */
export function GraphPage({ http }: GraphPageProps) {
  const t = useT();
  const { query, setQuery } = useGraphQuery();
  const [sessionAt, setSessionAt] = useState(() => new Date().toISOString());
  const timeTravel = query.at !== undefined && isValidInstant(query.at);
  const at = timeTravel && query.at !== undefined ? query.at : sessionAt;
  const asOf = Date.parse(at);

  const types = useCapabilityList<OntologyTypeWire>(http, 'list_types', { kind: 'object' });
  const typesFailed = types.state.status === 'error';
  const typeRows = types.state.status === 'ready' ? types.state.data.items : undefined;
  const typeOptions = useMemo(
    () => (typeRows ? objectTypeOptions(typeRows) : undefined),
    [typeRows],
  );
  const identityKeys = useMemo(() => identityKeysByType(typeRows ?? []), [typeRows]);

  // Closing wave C5b (coverage gap G1 part 2): the Proposals tab's own deep-linked detail
  // selection — an OntologyVersion draft is addressed by (id, version) together, never id alone.
  // An unparseable `?proposalVersion=` (a hand-edited or stale link) degrades to "nothing
  // selected" — the tab's own list view — rather than passing NaN through.
  const parsedProposalVersion =
    query.proposalVersion !== undefined ? Number(query.proposalVersion) : undefined;
  const selectedProposal =
    query.proposalId !== undefined &&
    parsedProposalVersion !== undefined &&
    Number.isInteger(parsedProposalVersion) &&
    parsedProposalVersion > 0
      ? { id: query.proposalId, version: parsedProposalVersion }
      : undefined;

  const conflicts = useCapabilityList<ConflictWire>(http, 'list_conflicts', {
    status: 'open',
    limit: CONFLICT_PAGE,
  });
  const conflictRows = conflicts.state.status === 'ready' ? conflicts.state.data.items : undefined;
  const conflictsByFact = useMemo(() => conflictsByFactId(conflictRows ?? []), [conflictRows]);

  // Legacy 147: browse by relationship type — the counts list in the search pane, one type's Facts
  // in the object pane while no Object is focused.
  const overview = useCapability<GraphOverview>(http, 'graph_overview');
  const relation = query.relation;
  const relationTotal =
    relation !== undefined && overview.state.status === 'ready'
      ? overview.state.data.factCountsByLinkType.find((row) => row.linkType === relation)?.count
      : undefined;

  const q = query.q ?? '';
  const type = query.type ?? '';
  const searchParams = useMemo(
    () => ({ query: q, ...(type !== '' ? { objectType: type } : {}), limit: SEARCH_PAGE_SIZE }),
    [q, type],
  );
  const results = useCapabilityList<ObjectWire>(http, 'search', searchParams);
  const found = results.state.status === 'ready' ? results.state.data.items : undefined;

  const objectId = query.objectId;
  // The focus trail: grows when the reader walks to a neighbour, truncates when a crumb (or Back)
  // is chosen, and starts over with an Object opened any other way. Derived from the hash's
  // `objectId`, so a browser Back also walks it.
  const [trail, setTrail] = useState<readonly string[]>([]);
  const walkingTo = useRef<string | undefined>(undefined);
  useEffect(() => {
    const walked = walkingTo.current === objectId;
    walkingTo.current = undefined;
    setTrail((prev) => {
      if (objectId === undefined) return prev.length === 0 ? prev : [];
      const index = prev.indexOf(objectId);
      if (index !== -1) return index === prev.length - 1 ? prev : prev.slice(0, index + 1);
      return walked ? [...prev, objectId] : [objectId];
    });
  }, [objectId]);

  const [provenanceFact, setProvenanceFact] = useState<FactWire | null>(null);
  const searchPaneRef = useRef<HTMLElement>(null);
  const [objectPane, setObjectPane] = useState<HTMLElement | null>(null);
  const objectPaneRef = useRef<HTMLElement | null>(null);
  const takeObjectPane = useCallback((element: HTMLElement | null) => {
    objectPaneRef.current = element;
    setObjectPane(element);
  }, []);
  const openRow = useRef<HTMLElement | null>(null);
  const lastShown = useRef({ objectId, relation, at: query.at });

  // Side by side, the first result is open from the start, and follows the search until the reader
  // has picked a row or used what is open (`kit/master-detail`).
  const stacked = useMediaQuery(STACKED_QUERY);
  const filterKey = JSON.stringify([q, type]);
  const answered = useAnsweredFilter(filterKey, results.state);
  useAutoSelect(
    {
      firstId: found?.[0]?.id,
      selectedId: objectId ?? (relation !== undefined ? `relation/${relation}` : undefined),
      select: (id, options) => {
        // Nobody asked for it, so it takes neither the focus nor the scroll position.
        lastShown.current = { objectId: id ?? undefined, relation: undefined, at: query.at };
        setQuery({ ...query, objectId: id ?? undefined }, options);
      },
      filter: { key: filterKey, answered },
    },
    stacked,
    stacked,
    searchPaneRef,
    objectPane,
  );

  // UX #1455 M1: opening an Object or a relationship type — from far down the search pane's list,
  // from a relationship row or a neighbour deep in the pane, or above the pane on a narrow screen —
  // brings the object pane's top into view and moves focus there, so the result never opens
  // off-screen and focus never drops to the page body with the unmounted row. Another instant the
  // reader picks reads the pane anew, the button that asked for it included. Back at the list on a narrow screen, where
  // the pane goes, the focus returns to the row that was open. Not on first load.
  useEffect(() => {
    const before = lastShown.current;
    if (before.objectId === objectId && before.relation === relation && before.at === query.at)
      return;
    lastShown.current = { objectId, relation, at: query.at };
    const pane = objectPaneRef.current;
    if (pane === null) {
      const row = openRow.current;
      (row?.isConnected ? row : searchPaneRef.current?.querySelector('input'))?.focus();
      return;
    }
    openRow.current =
      searchPaneRef.current?.querySelector<HTMLElement>('[aria-current="true"]') ?? null;
    const { top } = pane.getBoundingClientRect();
    if (top < 0 || top > window.innerHeight * 0.5) pane.scrollIntoView?.({ block: 'start' });
    pane.focus({ preventScroll: true });
  }, [objectId, relation, query.at]);
  const closeProvenance = useCallback(() => setProvenanceFact(null), []);

  const walk = useCallback(
    (id: string) => {
      walkingTo.current = id;
      setQuery({ ...query, objectId: id });
    },
    [query, setQuery],
  );
  const back = useCallback(() => {
    const previous = trail.length > 1 ? trail[trail.length - 2] : undefined;
    setQuery({ ...query, objectId: previous });
  }, [query, setQuery, trail]);

  // The workspace's Conflicts are listed once there is one, or once they could not be read, and stay
  // listed from then on, so that what the reader just used does not vanish from under them.
  const hadConflicts = useRef(false);
  if (conflicts.state.status === 'error' || (conflictRows?.length ?? 0) > 0)
    hadConflicts.current = true;

  const paneShown =
    objectId !== undefined ||
    relation !== undefined ||
    (!stacked && results.state.status === 'loading');

  return (
    <div className="page graph-page">
      <PageHeader
        breadcrumb={breadcrumbFor('graph', t)}
        title={t('图谱', 'Graph')}
        titleInfo={infoTip('graphFreshness', t)}
        description={t(
          '平台记住的对象、它们之间的关系，和每条事实是从哪来的。',
          'The objects the platform remembers, how they relate, and where each fact came from.',
        )}
        more={t(
          '浏览对象、展开邻居、追溯事实来源；颜色表示新鲜度。',
          'Browse Objects, expand neighbours, trace a Fact’s provenance; colour is freshness.',
        )}
        actions={
          <>
            {/* Batch 5 (refactor plan §4.5): the third-party Explorer, out of the sidebar. */}
            <ExplorerLink />
            <Button
              variant="secondary"
              size="s"
              onClick={() => setQuery({ ...query, types: '1' })}
              data-testid="graph-open-types"
            >
              {t('对象类型', 'Object types')}
            </Button>
          </>
        }
      />
      <GraphFreshnessNotice http={http} />
      <GraphObjectsProvider http={http} identityKeys={identityKeys} baseQuery={query}>
        <PrimeNames rows={found} />
        <div
          className="graph-layout"
          data-object-open={objectId !== undefined || relation !== undefined}
          data-pane={paneShown ? 'shown' : 'none'}
        >
          <aside
            className="graph-search-pane"
            aria-label={t('搜索与浏览', 'Search and browse')}
            ref={searchPaneRef}
          >
            <ObjectSearch
              results={results}
              q={q}
              type={type}
              onFilter={(nextQ, nextType) =>
                setQuery(
                  { ...query, q: nextQ || undefined, type: nextType || undefined },
                  { replace: true },
                )
              }
              onOpen={(id) => setQuery({ ...query, relation: undefined, objectId: id })}
              selectedId={objectId}
              types={typeOptions}
              typesFailed={typesFailed}
              identityKeys={identityKeys}
              // The search reads the graph as it is now, whatever instant the Object is viewed at.
              asOf={Date.parse(sessionAt)}
            />
            <RelationTypes
              overview={overview}
              selected={relation}
              onSelect={(linkType) =>
                setQuery({ ...query, relation: linkType, objectId: undefined })
              }
            />
            {hadConflicts.current ? (
              <ConflictsPanel
                http={http}
                conflicts={conflictRows ?? []}
                state={conflicts.state}
                onReload={() => void conflicts.reload()}
              />
            ) : null}
            <FreshnessLegend />
          </aside>
          {paneShown ? (
            <section
              className="graph-object-pane"
              aria-label={t('对象', 'Object')}
              ref={takeObjectPane}
              tabIndex={-1}
              data-testid="graph-object-pane"
            >
              {objectId === undefined && relation !== undefined ? (
                <RelationFactsView
                  http={http}
                  linkType={relation}
                  total={relationTotal}
                  asOf={asOf}
                  onClose={() => setQuery({ ...query, relation: undefined })}
                  onProvenance={setProvenanceFact}
                />
              ) : objectId === undefined ? (
                <SkeletonRows count={6} label={t('正在读取对象', 'Loading Objects')} />
              ) : (
                <ObjectView
                  http={http}
                  objectId={objectId}
                  at={at}
                  timeTravel={timeTravel}
                  identityKeys={identityKeys}
                  conflicts={conflictsByFact}
                  conflictsState={conflicts.state}
                  trail={trail}
                  showTrail={stacked || trail.length > 1 || relation !== undefined}
                  onFocus={walk}
                  onBack={back}
                  backToRelation={relation}
                  onProvenance={setProvenanceFact}
                  onRefresh={() => setSessionAt(new Date().toISOString())}
                  onAsOfChange={(iso) => setQuery({ ...query, at: iso })}
                  onReloadConflicts={() => void conflicts.reload()}
                />
              )}
            </section>
          ) : null}
        </div>
        <ProvenanceDrawer
          http={http}
          fact={provenanceFact}
          asOf={asOf}
          conflicts={provenanceFact ? conflictsByFact.get(provenanceFact.id) : undefined}
          onClose={closeProvenance}
        />
      </GraphObjectsProvider>
      <OntologyTypesDrawer
        http={http}
        open={query.types === '1'}
        activeTab={query.ontologyTab === 'proposals' ? 'proposals' : 'types'}
        selectedTypeName={query.typeName}
        selectedProposal={selectedProposal}
        onOpenChange={(next) =>
          setQuery({
            ...query,
            types: next ? '1' : undefined,
            typeName: next ? query.typeName : undefined,
            ontologyTab: next ? query.ontologyTab : undefined,
            proposalId: next ? query.proposalId : undefined,
            proposalVersion: next ? query.proposalVersion : undefined,
          })
        }
        onTabChange={(tab) =>
          setQuery({
            ...query,
            types: '1',
            ontologyTab: tab === 'types' ? undefined : tab,
            // Switching tabs starts at that tab's own list view — a stale detail selection from
            // the tab just left never leaks into the newly active one.
            typeName: undefined,
            proposalId: undefined,
            proposalVersion: undefined,
          })
        }
        onSelectType={(name) => setQuery({ ...query, types: '1', typeName: name })}
        onSelectProposal={(proposal) =>
          setQuery({
            ...query,
            types: '1',
            ontologyTab: 'proposals',
            proposalId: proposal?.id,
            proposalVersion: proposal !== undefined ? String(proposal.version) : undefined,
          })
        }
      />
    </div>
  );
}

/** Names the page already has: a neighbour that is also a result is not read a second time. */
function PrimeNames({ rows }: { readonly rows: readonly ObjectWire[] | undefined }) {
  const { prime } = useGraphObjects();
  useEffect(() => {
    if (rows) prime(rows);
  }, [rows, prime]);
  return null;
}
