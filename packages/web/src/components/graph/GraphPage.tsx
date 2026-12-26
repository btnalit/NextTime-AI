import type { ConflictWire, FactWire, OntologyTypeWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  conflictsByFactId,
  identityKeysByType,
  isValidInstant,
  objectTypeOptions,
} from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { Button } from '../kit/button.js';
import { PageHeader } from '../kit/page-header.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ConflictsPanel } from './ConflictsPanel.js';
import { ExplorerLink } from './ExplorerLink.js';
import { FreshnessLegend } from './FreshnessLegend.js';
import { GraphFreshnessNotice } from './GraphFreshnessNotice.js';
import { GraphObjectsProvider } from './GraphObjectsContext.js';
import { ObjectSearch } from './ObjectSearch.js';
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

/**
 * components/graph/GraphPage: 图谱 Graph (`#/work/graph`, S6-D — docs/console-completion-plan.md
 * §5.7 / §12 item 1): the native object browser replacing the third-party Explorer bundle (which
 * stays as a transition behind the sidebar's secondary link). Search & browse on the left
 * (`ObjectSearch`: `list_types` + `search`), the focused Object on the right (`ObjectView`:
 * `state_at`, neighbours grouped by link type, "展开" walks to a neighbour with a breadcrumb trail,
 * "溯源" opens `ProvenanceDrawer`: `explain`), freshness colouring by `last_observed_at` everywhere
 * (`lib/graph-freshness.ts`, legend at the bottom of the search pane). Navigational state lives in
 * the hash query (`lib/graph-route.ts`): `?objectId=` is the deep link every object `RefChip` in
 * the console can point at; `?q=&type=` is the submitted search; `?at=` is time travel.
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

  // The focus trail: grows on "展开" / a result click, truncates when a crumb (or Back) is
  // chosen, and is cleared when the reader leaves the object pane. Derived from the hash's
  // `objectId` so a browser Back also walks it.
  const [trail, setTrail] = useState<readonly string[]>([]);
  const objectId = query.objectId;
  useEffect(() => {
    setTrail((prev) => {
      if (objectId === undefined) return prev.length === 0 ? prev : [];
      const index = prev.indexOf(objectId);
      if (index !== -1 && index === prev.length - 1) return prev;
      return index === -1 ? [...prev, objectId] : prev.slice(0, index + 1);
    });
  }, [objectId]);

  const [provenanceFact, setProvenanceFact] = useState<FactWire | null>(null);
  // UX #1455 M1: opening an Object or a relationship type — from far down the search pane's list,
  // from a relationship row or a neighbour deep in the pane, or above the pane on a narrow screen —
  // brings the object pane's top into view and moves focus there, so the result never opens
  // off-screen and focus never drops to the page body with the unmounted row. Not on first load.
  const objectPaneRef = useRef<HTMLElement>(null);
  const shownPane = `${objectId ?? ''}|${relation ?? ''}`;
  const lastShownPane = useRef(shownPane);
  useEffect(() => {
    if (lastShownPane.current === shownPane) return;
    lastShownPane.current = shownPane;
    const pane = objectPaneRef.current;
    if (pane === null) return;
    const { top } = pane.getBoundingClientRect();
    if (top < 0 || top > window.innerHeight * 0.5) pane.scrollIntoView?.({ block: 'start' });
    pane.focus({ preventScroll: true });
  }, [shownPane]);
  const closeProvenance = useCallback(() => setProvenanceFact(null), []);

  const focus = useCallback(
    (id: string) => setQuery({ ...query, objectId: id }),
    [query, setQuery],
  );
  const back = useCallback(() => {
    const previous = trail.length > 1 ? trail[trail.length - 2] : undefined;
    setQuery({ ...query, objectId: previous });
  }, [query, setQuery, trail]);

  return (
    <div className="page graph-page">
      <PageHeader
        breadcrumb={breadcrumbFor('graph', t)}
        title={t('图谱', 'Graph')}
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
              {t('类型', 'Types')}
            </Button>
          </>
        }
      />
      <GraphFreshnessNotice http={http} />
      <GraphObjectsProvider http={http} identityKeys={identityKeys} baseQuery={query}>
        <div
          className="graph-layout"
          data-object-open={objectId !== undefined || relation !== undefined}
        >
          <aside className="graph-search-pane" aria-label="Search">
            <ObjectSearch
              http={http}
              q={query.q ?? ''}
              type={query.type ?? ''}
              onSubmit={(q, type) =>
                setQuery({ ...query, q: q || undefined, type: type || undefined })
              }
              onOpen={focus}
              selectedId={objectId}
              types={typeOptions}
              identityKeys={identityKeys}
              asOf={asOf}
            />
            <RelationTypes
              overview={overview}
              selected={relation}
              onSelect={(linkType) =>
                setQuery({ ...query, relation: linkType, objectId: undefined })
              }
            />
            <ConflictsPanel
              http={http}
              conflicts={conflictRows ?? []}
              loading={conflicts.state.status === 'loading'}
              onResolved={() => void conflicts.reload()}
            />
            <FreshnessLegend />
          </aside>
          <section
            className="graph-object-pane"
            aria-label={t('对象', 'Object')}
            ref={objectPaneRef}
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
              <EmptyState
                icon="link"
                title={t('选择一个对象', 'Pick an Object')}
                body={t(
                  '左侧搜索或浏览，点击一行查看它的邻居与事实。',
                  'Search or browse on the left; open a row to see its neighbours and Facts.',
                )}
                testId="graph-no-object"
              />
            ) : (
              <ObjectView
                http={http}
                objectId={objectId}
                at={at}
                timeTravel={timeTravel}
                identityKeys={identityKeys}
                conflicts={conflictsByFact}
                trail={trail}
                onFocus={focus}
                onBack={back}
                backToRelation={relation}
                onProvenance={setProvenanceFact}
                onRefresh={() => setSessionAt(new Date().toISOString())}
                onAsOfChange={(iso) => setQuery({ ...query, at: iso })}
              />
            )}
          </section>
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
