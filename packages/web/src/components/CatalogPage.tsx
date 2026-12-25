import type { CapabilityCaller } from '../lib/clients.js';
import { useT } from '../lib/i18n.js';
import { breadcrumbFor } from '../lib/nav.js';
import { DEFINITION_TABS, type DefinitionTab, type NavigateOptions, hrefs } from '../lib/router.js';
import { OperationsTab } from './catalog/OperationsTab.js';
import { ProceduresTab } from './catalog/ProceduresTab.js';
import { SkillsTab } from './catalog/SkillsTab.js';
import { WorkersTab } from './catalog/WorkersTab.js';
import { PageHeader } from './kit/page-header.js';
import { Tabs } from './kit/tabs.js';
import { ExecutionReadinessCard } from './readiness/ExecutionReadinessCard.js';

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

/** S8 W1-A10 (i18n remainder): `Operation`/`Skill`/`Worker` stay English proper nouns even in zh
 *  copy (the page's own description above does the same); `Procedure` reads 流程, the zh term the
 *  rest of the console uses (legacy 355: capability names, audit resource types, task detail,
 *  purge counts; `lib/nav.ts`'s catalog nav group). Batch 4b: the four kinds of definition, in the
 *  order the refactor plan (§4.2) lists them — what runs, what delegates, how, in what steps. */
const TAB_LABEL: Readonly<Record<DefinitionTab, { readonly zh: string; readonly en: string }>> = {
  operations: { zh: 'Operation', en: 'Operations' },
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
 *
 * V2 readiness: swaps the old `ExecutionPrerequisiteBar` (a bordered block enumerating every
 * missing prerequisite) for the same `ExecutionReadinessCard` the 对话 page already renders
 * (console redesign P3-3) — one quiet, neutral summary line ("我的智能体能用 n/m 个系统") with the
 * missing-item detail behind a disclosure, instead of a second, differently-shaped readiness
 * block. No new readiness computation: same `useExecutionReadiness` read model, same component.
 */
export function CatalogPage({ http, tab, onTabChange, itemId, onSelectItem }: CatalogPageProps) {
  const t = useT();
  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('catalog', t)}
        title={t('能力目录', 'Catalog')}
        description={t(
          '工作区里已发布的 Operation、Worker、Skill 与流程定义，以及你自己的草稿。',
          'Published Operations, Worker definitions, Skills and Procedures across the workspace, plus your own drafts.',
        )}
      />
      <ExecutionReadinessCard http={http} currentHref={hrefs.catalog(tab)} />
      <div className="page-toolbar">
        <Tabs<DefinitionTab>
          variant="page"
          ariaLabel="Catalog section"
          value={tab}
          onChange={onTabChange}
          options={DEFINITION_TABS.map((value) => ({
            value,
            label: t(TAB_LABEL[value].zh, TAB_LABEL[value].en),
          }))}
        />
      </div>
      {tab === 'operations' ? (
        <OperationsTab http={http} itemId={itemId} onSelectItem={onSelectItem} />
      ) : tab === 'skills' ? (
        <SkillsTab http={http} itemId={itemId} onSelectItem={onSelectItem} />
      ) : tab === 'procedures' ? (
        <ProceduresTab http={http} itemId={itemId} onSelectItem={onSelectItem} />
      ) : (
        <WorkersTab http={http} itemId={itemId} onSelectItem={onSelectItem} />
      )}
    </div>
  );
}
