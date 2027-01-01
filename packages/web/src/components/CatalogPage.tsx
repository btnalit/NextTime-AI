import { useState } from 'react';
import { type ListEnvelope, useCapabilityList } from '../hooks/useCapability.js';
import type { ResourceState } from '../hooks/useResource.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { type Translate, useT } from '../lib/i18n.js';
import { breadcrumbFor } from '../lib/nav.js';
import { DEFINITION_TABS, type DefinitionTab, type NavigateOptions } from '../lib/router.js';
import { listedCount } from './catalog/CatalogTabParts.js';
import type { SystemWorker } from './catalog/OperationFacts.js';
import { OperationsTab } from './catalog/OperationsTab.js';
import { ProceduresTab } from './catalog/ProceduresTab.js';
import { SkillsTab } from './catalog/SkillsTab.js';
import { type CatalogWorkerRow, WorkersTab, workerLabel } from './catalog/WorkersTab.js';
import { PageHeader } from './kit/page-header.js';
import { Tabs } from './kit/tabs.js';

export interface CatalogPageProps {
  readonly http: CapabilityCaller;
  readonly tab: DefinitionTab;
  readonly onTabChange: (tab: DefinitionTab) => void;
  /** The item selected within the active tab (`#/govern/catalog/<tab>/<itemId>`) — an existing
   *  row's own stable key (`operationKey`/`id`/`id@version`), or the sentinel `'new'` while an
   *  editor (new draft / copy-as-new-draft / template / new version) is open in the pane. No item
   *  route exists for Operations (drafts arrive from a connected system's manifest, never a
   *  console "propose"). */
  readonly itemId?: string;
  readonly onSelectItem: (itemId: string | null, options?: NavigateOptions) => void;
}

/** S8 W1-A10 (i18n remainder): `Skill`/`Worker` stay English proper nouns even in zh copy;
 *  `Operation` reads 动作, the word 系统与授权 and the audit pages use (batch 14b); `Procedure` reads 流程, the zh term the
 *  rest of the console uses (legacy 355: capability names, audit resource types, task detail,
 *  purge counts; `lib/nav.ts`'s catalog nav group). Batch 4b: the four kinds of definition, in the
 *  order the refactor plan (§4.2) lists them — what runs, what delegates, how, in what steps. */
const TAB_LABEL: Readonly<Record<DefinitionTab, { readonly zh: string; readonly en: string }>> = {
  operations: { zh: '动作', en: 'Actions' },
  workers: { zh: 'Worker', en: 'Workers' },
  skills: { zh: 'Skill', en: 'Skills' },
  procedures: { zh: '流程', en: 'Procedures' },
};

/**
 * components/CatalogPage: 能力目录 Catalog (`/govern/catalog`, S3.11 "目录" group — `minRole:
 * 'member'`, open to everyone). Four tabs, one per kind of definition: Operations
 * (`list_operations`), Workers (`list_worker_definitions`), Skills and Procedures
 * (`list_skills`/`list_procedures`), each in its own file under `catalog/` (batch 4a). Console
 * redesign batch 4b (refactor plan §4.2): 能力包 and 安装历史 are their own page
 * (`catalog/PacksPage`), 管理员提案 is 审批中心's; their `#/govern/catalog/<tab>` addresses still
 * open (`routes.tsx`). Publish/deprecate stay the two-step `propose → publish` capabilities already in the
 * registry (docs/wire-contract-conventions.md: "UI 不得提供'直接改分类'的捷径") — never a shortcut,
 * each write still `channel: 'human'`-gated on its own (no fixed `minRole`, so a 403 denies only
 * that one capability — `hooks/usePermissions.tsx`).
 *
 * Console redesign P3-5 (V2/V7/V8/V9, following P3-4's own `kit/master-detail`): Operations,
 * Skills, Procedures and Workers are each a list pane (`kit/list-row`, plain text — no nested
 * interactive element) plus a detail pane/`kit/sheet`, selection driven only by the URL
 * (`#/govern/catalog/<tab>/<itemId>`, `lib/router.ts`) — no auto-select, and an empty list with
 * nothing selected collapses to the single list pane (`MasterDetail`'s own `detail === null`
 * rule). A row's own actions (Publish / Deprecate / Edit description / Edit as new draft /
 * Discard) move from the row itself into the detail pane — the row shows only its name and a
 * short meta line now, same capability calls and confirm tiers as before, just relocated. Opening
 * an editor (新建草稿 / 编辑为新草稿 / 从模板创建 / 编辑新版本) selects the `NEW_ITEM_ID` sentinel so
 * it, too, shows in the pane/sheet rather than a `ui/Drawer`; the editor's own payload (which row
 * it copies, if any) cannot live in the URL, so it stays local `useState` exactly as before — the
 * URL only ever needs to know "an editor is open", never which one.
 */
export function CatalogPage({ http, tab, onTabChange, itemId, onSelectItem }: CatalogPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  // How many each kind has (batch 14b): the open tab says it from its own list, the others are read
  // here. A list with pages left unread, or one the reader may not read, has no number.
  const [reported, setReported] = useState<Partial<Record<DefinitionTab, number>>>({});
  const reads = (value: DefinitionTab, allowed: boolean | null) => ({
    enabled: value !== tab && allowed !== false,
  });
  const operations = useCapabilityList(
    http,
    'list_operations',
    undefined,
    reads('operations', can('list_operations')),
  );
  const skills = useCapabilityList(
    http,
    'list_skills',
    undefined,
    reads('skills', can('list_skills')),
  );
  const procedures = useCapabilityList(
    http,
    'list_procedures',
    undefined,
    reads('procedures', can('list_procedures')),
  );
  // The Workers tab lists versions, the reader's own drafts among them; a Worker counts once. The
  // same read says which Workers may act on a system.
  const workers = useCapabilityList<CatalogWorkerRow>(
    http,
    'list_worker_definitions',
    { includeOwnDrafts: true },
    { autoLoadAll: true, ...reads('workers', can('list_worker_definitions')) },
  );
  const workerRows =
    workers.state.status === 'ready' && workers.state.data.nextCursor === undefined
      ? workers.state.data.items
      : null;
  // The open tab's own list is the newer one; a closed one keeps its last number while it is read.
  const countOf = (value: DefinitionTab, state: ResourceState<ListEnvelope<unknown>>) =>
    value === tab ? reported[value] : (listedCount(state) ?? reported[value]);
  const counts: Readonly<Record<DefinitionTab, number | undefined>> = {
    operations: countOf('operations', operations.state),
    workers:
      tab === 'workers' || workerRows === null
        ? reported.workers
        : new Set(workerRows.map((row) => row.id)).size,
    skills: countOf('skills', skills.state),
    procedures: countOf('procedures', procedures.state),
  };
  const tabProps = {
    http,
    itemId,
    onSelectItem,
    onCount: (count: number | undefined) =>
      setReported((known) => (known[tab] === count ? known : { ...known, [tab]: count })),
  };
  const workersOn = (gatekeeperId: string): readonly SystemWorker[] | null =>
    workerRows === null ? null : workersOnSystem(workerRows, gatekeeperId, t);

  return (
    <div className="page catalog-page">
      <PageHeader
        breadcrumb={breadcrumbFor('catalog', t)}
        title={t('能力目录', 'Catalog')}
        description={t(
          '智能体能用的动作、Worker、Skill 和流程，以及你自己的草稿。',
          'The actions, Workers, Skills and Procedures agents can use, plus your own drafts.',
        )}
        more={t(
          '工作区里已发布的 Operation、Worker、Skill 与流程定义，以及你自己的草稿。',
          'Published Operations, Worker definitions, Skills and Procedures across the workspace, plus your own drafts.',
        )}
      />
      <div className="page-toolbar">
        <Tabs<DefinitionTab>
          variant="page"
          ariaLabel="Catalog section"
          value={tab}
          onChange={onTabChange}
          options={DEFINITION_TABS.map((value) => ({
            value,
            label: t(TAB_LABEL[value].zh, TAB_LABEL[value].en),
            count: counts[value],
          }))}
        />
      </div>
      {tab === 'operations' ? (
        <OperationsTab {...tabProps} workersOn={workersOn} />
      ) : tab === 'skills' ? (
        <SkillsTab {...tabProps} />
      ) : tab === 'procedures' ? (
        <ProceduresTab {...tabProps} />
      ) : (
        <WorkersTab {...tabProps} />
      )}
    </div>
  );
}

/** The published Workers declared for a system (`definition.gates`), each at its newest published
 *  version: an older one stays invocable, but a reader means the Worker. */
function workersOnSystem(
  rows: readonly CatalogWorkerRow[],
  gatekeeperId: string,
  t: Translate,
): readonly SystemWorker[] {
  const heads = new Map<string, CatalogWorkerRow>();
  for (const row of rows) {
    if (row.kind !== 'worker' || row.status !== 'published') continue;
    const head = heads.get(row.id);
    if (head === undefined || row.version > head.version) heads.set(row.id, row);
  }
  return [...heads.values()]
    .filter(
      (row) => Array.isArray(row.definition.gates) && row.definition.gates.includes(gatekeeperId),
    )
    .map((row) => ({ id: row.id, version: row.version, name: workerLabel(row, t) }));
}
