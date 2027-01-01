/**
 * components/catalog/WorkersTab (console redesign batch 4a): 能力目录 · Worker 定义 — the list and
 * the detail. Split out of `CatalogPage.tsx` unchanged.
 */
import type {
  DraftOrigin,
  EntryTemplateStatusWire,
  WorkerDefinitionDerivationWire,
} from '@nexttime/shared';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { invalidateCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { actionLabel } from '../../lib/capability-labels.js';
import {
  cappedTokenBudget,
  declaredBudgetCapOf,
  opsRunnerTemplateForm,
  workerContractOf,
  workerItemId,
} from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PublishCredentialReview } from '../../lib/credential-review.js';
import {
  type DefinitionReferenceRefusal,
  definitionReferenceRefusalOf,
} from '../../lib/definition-reference.js';
import { entryCapabilitiesOf, entryPromptOf } from '../../lib/entry-template.js';
import { errorToast, isDraftSupersededError, isForbiddenError } from '../../lib/errors.js';
import { prettyJsonVisible, shortId } from '../../lib/format.js';
import type { CapabilityNameRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { executionReadinessMissingCodeLabel, workerDefinitionKindLabel } from '../../lib/labels.js';
import { type ProposerOnlyAction, provenNotProposer } from '../../lib/publish-authority.js';
import { hrefs } from '../../lib/router.js';
import {
  type WorkerDefinitionSummary,
  definitionName,
  inUseEntryVersion,
  latestPublishedVersion,
  publishedFamilyHeads,
  sameNameDefinitionIds,
  unnamedDefinitionLabel,
} from '../../lib/tasks.js';
import { nameOf, useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { OutputContractFields } from '../goals/OutputContract.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import type { KeyValueItem } from '../kit/key-value.js';
import { List } from '../kit/list-row.js';
import { MasterDetail } from '../kit/master-detail.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { StillNeeded } from '../kit/still-needed.js';
import {
  announceReadinessChange,
  useExecutionReadiness,
} from '../readiness/useExecutionReadiness.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not `kit/toast`'s
// own, separate context), so `kit/toast`'s hook would make this page's publish/deprecate/discard
// toasts a silent no-op (same reason `ApprovalQueuePage.tsx`/`TasksPage.tsx` keep it).
import { useToast } from '../ui/Toast.js';
import {
  CATALOG_LIST,
  CatalogDetailHead,
  CatalogFacts,
  CatalogRow,
  CatalogSection,
  CatalogWrittenBy,
} from './CatalogLayout.js';
import { DraftExpiryNote } from './CatalogShared.js';
import {
  type CatalogTabProps,
  DegradedList,
  DeprecateConfirm,
  DiscardDraftConfirm,
  DraftToolbar,
  NEW_ITEM_ID,
  ProposerOnlyHint,
  PublishableStepper,
  SelectionPlaceholder,
  catalogSectionTab,
  listedKey,
  proposerItem,
  proposerOnlyFor,
  useCatalogTabFocusFallback,
  useCloseRetiredFamily,
  useReportCount,
} from './CatalogTabParts.js';
import { CombinationCandidatesSection, DerivedFromNote } from './CombinationCandidates.js';
import { AgentDraftMark, draftOriginItem } from './DraftOrigin.js';
import {
  EntryDraftChanges,
  EntryTemplateNotice,
  EntryTemplateSummary,
} from './EntryTemplateNotice.js';
import { PackOrigin } from './PackOrigin.js';
import {
  PublishCredentialSlot,
  useWorkerPublishReview,
  workerPublishParams,
} from './PublishConfirm.js';
import { PublishReferenceProblem } from './PublishReferenceProblem.js';
import { WorkerDefinitionUsageSection } from './WorkerDefinitionUsage.js';
import { WorkerEditorHost } from './WorkerEditorHost.js';
import { WorkerGateGapsNotice, useWorkerGateGaps } from './WorkerGateGaps.js';

/** Workers has no dedicated id column of its own family/version pair — same `${id}@${version}`
 *  shape already used as this tab's React `key` before this lane, now doubling as the item's URL
 *  segment. */
function workerKey(row: Pick<WorkerDefinitionSummary, 'id' | 'version'>): string {
  return workerItemId(row);
}

/** A Worker definition's display name: its own name, else what its kind calls an unnamed one
 *  (legacy 472: an entry definition is 「入口 agent」, not 「未命名 · <short id>」). Two unnamed of
 *  one kind are told apart by the short id the list shows beside them (`sameNameDefinitionIds`).
 *  Never a raw UUID in a title — the copy guard rejects one. */
export function workerLabel(row: WorkerDefinitionSummary, t: Translate): string {
  // UX P3-1 on #864: the platform's goal planner reads by what it is, in the reader's language.
  if (row.goalPlanner === true) return t('目标规划器', 'Goal planner');
  if (row.goalReviewer === true) return t('目标评审器', 'Goal reviewer');
  return definitionName([row], row.id, row.version) ?? unnamedDefinitionLabel(row.kind, t);
}

/** Workers tab local editor state — a superset of the shared `EditorState<Row>` used by the
 *  Skills/Procedures tabs above: adds `'template'` for J7/CW1 "从模板创建（ops-runner）", which
 *  prefills a brand-new draft rather than starting blank or copying a published row. */
/** A `list_worker_definitions` row as the catalog reads it: `proposedBy` (required on the wire,
 *  `WorkerDefinitionWireSchema`) decides who may publish / deprecate it (D-24). Optional only so
 *  older fixtures still type-check. */
export type CatalogWorkerRow = WorkerDefinitionSummary & {
  readonly proposedBy?: string;
  /** Legacy 597: who wrote this version (`WorkerDefinitionWire.origin`); absent on a version
   *  written before it was recorded. */
  readonly origin?: DraftOrigin;
  /** S11 GO16b: where the family came from, when a person kept it from a combination. */
  readonly derivedFrom?: WorkerDefinitionDerivationWire;
};

/** A Worker family's name and its latest version the reader can see, as a detail link. */
type WorkerFamilyRef = { readonly name: string; readonly href: string };

type WorkerEditorState =
  | { readonly kind: 'new' }
  | {
      readonly kind: 'copy';
      readonly row: WorkerDefinitionSummary;
      /** Legacy 302: opened from a refused publish — the fields it named start marked. */
      readonly unresolved?: DefinitionReferenceRefusal;
    }
  | { readonly kind: 'template' }
  | null;

/**
 * Legacy 472: what a definition says, field by field, above its JSON — the system prompt (folded),
 * the model, what an entry agent may do and the hosts it may not reach — so a draft (one made from
 * the entry template above all) reads without the JSON.
 */
/** `budgetCap`: the workspace's cap on a declared budget (`declaredBudgetCapOf`), legacy 1123. */
function definitionItems(
  row: WorkerDefinitionSummary,
  t: Translate,
  budgetCap: number | null | undefined,
): KeyValueItem[] {
  const items: KeyValueItem[] = [];
  const prompt = entryPromptOf(row.definition);
  const lines = prompt === '' ? 0 : prompt.split('\n').length;
  items.push({
    key: 'systemPrompt',
    label: t('系统提示词', 'System prompt'),
    value:
      prompt === '' ? (
        <span className="text-3">{t('没有', 'None')}</span>
      ) : (
        <details className="disclosure" data-testid="worker-detail-prompt">
          <summary>{t(`${lines} 行，点开查看`, `${lines} line(s), open to read`)}</summary>
          <pre className="code-block pre-wrap disclosure-body">{prompt}</pre>
        </details>
      ),
  });
  const model = row.definition.model;
  items.push({
    key: 'model',
    label: t('模型', 'Model'),
    value:
      typeof model === 'string' && model !== '' ? (
        <span className="mono">{model}</span>
      ) : (
        <span className="text-3" data-testid="worker-detail-model-default">
          {t('没有指定，使用工作区默认模型', 'Not set: the workspace default model')}
        </span>
      ),
  });
  if (row.kind === 'worker') {
    // Legacy 967 stage 4: the budget its Tasks start with, read as the kernel reads it
    // (`readDefinitionContent`): only a whole number above zero is a declaration.
    const budget = row.definition.tokenBudget;
    // Legacy 1123 (#1809 UX): above the workspace's cap, the cap is what a Task gets.
    const capped = cappedTokenBudget(typeof budget === 'number' ? budget : undefined, budgetCap);
    items.push({
      key: 'tokenBudget',
      label: t('Token 预算', 'Token budget'),
      value:
        typeof budget === 'number' && Number.isInteger(budget) && budget > 0 ? (
          <span>
            <span className="tabular" data-testid="worker-detail-token-budget">
              {`${budget.toLocaleString('en-US')} tokens`}
            </span>
            {capped !== null ? (
              <span className="text-warn" data-testid="worker-detail-token-budget-capped">
                {/* Legacy 1142 (#1834 UX P3-2): the editor's and the quotas page's word, the
                    number once. */}
                {t(
                  `（超过本工作区的声明预算上限，实际按 ${capped.toLocaleString('en-US')}）`,
                  ` (above this workspace’s cap on declared budgets, so tasks get ${capped.toLocaleString('en-US')})`,
                )}
              </span>
            ) : null}
          </span>
        ) : (
          <span className="text-3" data-testid="worker-detail-token-budget-default">
            {t('没有声明，按工作区的每 Task 预算', 'Not declared: the workspace’s per-Task budget')}
          </span>
        ),
    });
  }
  if (row.kind === 'entry') {
    const capabilities = entryCapabilitiesOf(row.definition);
    items.push({
      key: 'capabilities',
      label: t(`能做的事（${capabilities.length}）`, `What it may do (${capabilities.length})`),
      value:
        capabilities.length === 0 ? (
          <span className="text-3">{t('什么都不能做', 'Nothing')}</span>
        ) : (
          <ul className="stack-s" data-testid="worker-detail-capabilities">
            {capabilities.map((name) => {
              const label = actionLabel(name, t);
              return (
                <li key={name} data-capability={name} className="wrap-anywhere">
                  {label}
                  {label !== name ? (
                    <>
                      {' '}
                      <span className="mono text-3 text-small">{name}</span>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ),
    });
  }
  if (row.kind === 'worker') {
    // S11 GO13: the contract the Worker declares — what it takes and what it reports. Declared
    // only: a plan step's output is checked by the step's own output contract.
    const contract = workerContractOf(row.definition);
    const declared = (key: 'inputSchema' | 'outputSchema') => {
      const schema = contract[key];
      return schema === undefined ? (
        <span className="text-3">{t('没有声明', 'Not declared')}</span>
      ) : (
        <OutputContractFields
          schema={schema}
          t={t}
          explain={false}
          testId={`worker-detail-${key}`}
        />
      );
    };
    items.push(
      {
        key: 'inputSchema',
        label: t('输入约定', 'Input contract'),
        value: declared('inputSchema'),
      },
      {
        key: 'outputSchema',
        label: t('输出约定', 'Output contract'),
        value: (
          <div className="stack-s">
            {declared('outputSchema')}
            {contract.outputSchema !== undefined ? (
              <span className="text-small text-3">
                {t(
                  '只是声明：计划里的步骤要按它检查输出、让后面的步骤绑定，要在步骤上沿用这份约定。',
                  'Declared only: for a plan step’s output to be checked against it and bound by later steps, the step adopts this contract.',
                )}
              </span>
            ) : null}
          </div>
        ),
      },
    );
  }
  const egress = Array.isArray(row.definition.egressDeny)
    ? row.definition.egressDeny.filter((host): host is string => typeof host === 'string')
    : [];
  items.push({
    key: 'egressDeny',
    label: t('出网拒绝', 'Egress denied'),
    value:
      egress.length === 0 ? (
        <span className="text-3">
          {t('没有额外拒绝的主机', 'No host denied beyond the platform’s own')}
        </span>
      ) : (
        <span className="row-wrap" data-testid="worker-detail-egress">
          {egress.map((host) => (
            <span key={host} className="mono">
              {host}
            </span>
          ))}
        </span>
      ),
  });
  return items;
}

/** Legacy 541: a superseded draft can never be published again (legacy 742), so its 「我的草稿」
 *  row offers 「丢弃」 itself — still behind the same confirmation as the detail's, never on its
 *  own. Nothing for a draft that is not superseded: discarding a live draft stays in its detail. */
function SupersededDraftDiscard({
  row,
  head,
  busy,
  onDiscard,
}: {
  readonly row: WorkerDefinitionSummary;
  /** The family's newest published version, above this draft. */
  readonly head: number;
  readonly busy: boolean;
  readonly onDiscard: (reason: string | undefined) => Promise<void>;
}) {
  const t = useT();
  return (
    <DiscardDraftConfirm
      busy={busy}
      target={`${workerLabel(row, t)} v${row.version}`}
      description={t(
        `这个定义已经发布了更新的 v${head}，这份草稿 v${row.version} 不能再发布。丢弃后草稿会被删除，无法恢复；已发布的版本不受影响。`,
        `This definition already has a newer published version, v${head}, so this draft (v${row.version}) can no longer be published. Discarding deletes the draft permanently; the published versions are not affected.`,
      )}
      onConfirm={onDiscard}
      testId={`workers-my-draft-discard-${workerKey(row)}`}
    />
  );
}

/**
 * Legacy 481: every published version of a definition stays `published`, so the status chip alone
 * does not say which one matters. On an entry version: whether the entry agent runs with it (the
 * most recently published entry version), and which one it runs with when not. On an earlier
 * version of a Worker with a newer published one: that it is earlier — still invocable by its
 * version — and which one is newest.
 */
/** Legacy 746: on a 「我的草稿」 row, a draft below its family's newest published version — it is
 *  not published any more (legacy 742); the detail's note says what to do with it. */
function SupersededDraftMark({ head }: { readonly head: number | undefined }) {
  const t = useT();
  if (head === undefined) return null;
  return (
    <span
      className="chip chip-warn chip-s"
      data-testid="workers-my-draft-superseded"
      title={t(
        `这个定义已经发布了更新的 v${head}，这份草稿不能再发布。打开它看怎么处理。`,
        `This definition already has a newer published version, v${head}, so this draft can no longer be published. Open it to see what to do.`,
      )}
    >
      {t(`已有更新的 v${head}`, `Newer v${head} published`)}
    </span>
  );
}

function WorkerVersionNote({
  row,
  inUseEntry,
  familyHead,
  supersededBy,
  canPropose,
  onOpen,
}: {
  readonly row: WorkerDefinitionSummary;
  readonly inUseEntry: { readonly definitionId: string; readonly version: number } | null;
  readonly familyHead: number | undefined;
  /** Legacy 742: on a draft, the family's newest published version when it is above the draft —
   *  the draft is not published any more. */
  readonly supersededBy?: number;
  /** Whether the reader may edit the draft — saved, it becomes the family's next version. */
  readonly canPropose?: boolean;
  readonly onOpen: (ref: { readonly id: string; readonly version: number }) => void;
}) {
  const t = useT();
  if (row.status === 'draft' && supersededBy !== undefined) {
    return (
      <Notice tone="warn" testId="worker-detail-superseded">
        <p>
          {t(
            `这个定义已经发布了更新的 v${supersededBy}，这份草稿 v${row.version} 不能再发布：发布后旧内容会排到新版本后面。`,
            `This definition already has a newer published version, v${supersededBy}, so this draft (v${row.version}) can no longer be published: the older content would come after it.`,
          )}
          {canPropose
            ? t(
                '要用这份内容，点「修改这份草稿」保存，它会成为下一版；不需要就丢弃它。',
                ' To use this content, choose Edit this draft and save — it becomes the next version; otherwise discard it.',
              )
            : t(
                '要用这份内容，请它的提议者修改后另存为下一版；不需要就丢弃它。',
                ' To use this content, its proposer edits it and saves it as the next version; otherwise discard it.',
              )}
        </p>
        <Button
          variant="ghost"
          size="s"
          onClick={() => onOpen({ id: row.id, version: supersededBy })}
          data-testid="worker-detail-open-superseding"
        >
          {t(`查看已发布的 v${supersededBy}`, `See v${supersededBy}, the published one`)}
        </Button>
      </Notice>
    );
  }
  if (row.status !== 'published') return null;
  if (row.kind === 'entry') {
    if (inUseEntry === null) return null;
    if (inUseEntry.definitionId === row.id && inUseEntry.version === row.version) {
      return (
        <p className="text-small" data-testid="worker-detail-in-use">
          {t(
            '入口 agent 正在用这一版：它是最近发布的入口定义的最新一版。',
            'The entry agent runs with this version: the latest version of the most recently published entry definition.',
          )}
        </p>
      );
    }
    return (
      <Notice testId="worker-detail-not-in-use">
        <p>
          {t(
            `这一版已发布，但没有生效：入口 agent 用的是 v${inUseEntry.version}。`,
            `This version is published but not in use: the entry agent runs with v${inUseEntry.version}.`,
          )}
        </p>
        <Button
          variant="ghost"
          size="s"
          onClick={() => onOpen({ id: inUseEntry.definitionId, version: inUseEntry.version })}
          data-testid="worker-detail-open-in-use"
        >
          {t(`查看生效中的 v${inUseEntry.version}`, `See v${inUseEntry.version}, the one in use`)}
        </Button>
      </Notice>
    );
  }
  if (familyHead === undefined || familyHead === row.version) return null;
  return (
    <Notice testId="worker-detail-earlier-version">
      <p>
        {t(
          `这个 Worker 有更新的已发布版本 v${familyHead}；这一版仍可按版本号调用。`,
          `This Worker has a newer published version, v${familyHead}; this one can still be invoked by its version.`,
        )}
      </p>
      <Button
        variant="ghost"
        size="s"
        onClick={() => onOpen({ id: row.id, version: familyHead })}
        data-testid="worker-detail-open-latest"
      >
        {t(`查看最新的 v${familyHead}`, `See v${familyHead}, the latest`)}
      </Button>
    </Notice>
  );
}

function WorkerDetailView({
  http,
  row,
  isMyDraft,
  canPropose,
  canPublish,
  canDeprecate,
  proposerOnly,
  canDiscard,
  busy,
  credentialReview,
  publishReferences,
  entryNotice,
  versionNote,
  focusTitle,
  onTitleFocused,
  onEditAsNewVersion,
  ownDraft,
  onOpenOwnDraft,
  onFixReferences,
  onPublish,
  onDeprecate,
  onDiscard,
  familyOf,
  onKeptAsDefinition,
  budgetCap,
}: {
  readonly http: CapabilityCaller;
  readonly row: CatalogWorkerRow;
  readonly isMyDraft: boolean;
  readonly canPropose: boolean;
  readonly canPublish: boolean;
  readonly canDeprecate: boolean;
  /** D-24: as `OperationDetailView`'s. */
  readonly proposerOnly: ProposerOnlyAction | null;
  readonly canDiscard: boolean;
  readonly busy: boolean;
  readonly credentialReview: PublishCredentialReview;
  /** Legacy 302: what the kernel said the last publish of this version names that is not there,
   *  or `null`. */
  readonly publishReferences: DefinitionReferenceRefusal | null;
  /** Legacy 145: on the entry version in use, how it stands against the platform's template; on
   *  an entry draft, what publishing it changes against the version in use. */
  readonly entryNotice: ReactNode;
  /** Legacy 481: on a published version, whether it is the entry version in use, or an earlier
   *  version of a Worker that has a newer one. */
  readonly versionNote: ReactNode;
  /** UX acceptance of #747 (P3-1): the draft just proposed from the entry template opens with focus
   *  on its title, not left on the page; `onTitleFocused` clears the request. */
  readonly focusTitle: boolean;
  readonly onTitleFocused: () => void;
  /** The editor on this version: on a published one, its next version; on the reader's own draft,
   *  a version that replaces it (legacy 680, 「修改这份草稿」). */
  readonly onEditAsNewVersion: () => void;
  /** Legacy 680 (UX acceptance of #1218, P2): on a version that is not a draft, the reader's own
   *  pending draft of the family, if any — a family holds one of theirs at a time, so instead of an
   *  editor whose save is refused, the detail offers that draft (`onOpenOwnDraft`). */
  readonly ownDraft?: { readonly version: number };
  readonly onOpenOwnDraft?: () => void;
  /** Legacy 302: the editor on a version that replaces this draft, the refused fields marked;
   *  absent when the reader cannot propose. */
  readonly onFixReferences?: () => void;
  readonly onPublish: () => Promise<void>;
  readonly onDeprecate: () => Promise<void>;
  readonly onDiscard: (reason: string | undefined) => Promise<void>;
  /** S11 GO16b: a Worker family by id, from the rows the page has read. */
  readonly familyOf: (id: string) => WorkerFamilyRef | null;
  /** S11 GO16b: a combination of this family was just kept as a new Worker's draft. */
  readonly onKeptAsDefinition: (draft: CatalogWorkerRow) => void;
  /** Legacy 1141: the workspace's cap on a declared budget, from the list (`declaredBudgetCapOf`). */
  readonly budgetCap: number | null | undefined;
}) {
  const t = useT();
  const name = workerLabel(row, t);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request moves focus.
  useEffect(() => {
    if (!focusTitle) return;
    titleRef.current?.focus();
    onTitleFocused();
  }, [focusTitle]);
  // Legacy 441: the gates a Worker may act on, by name and linked to the gate — not only as ids in
  // the definition below.
  const gatekeeperNames = useGatekeeperDirectory(http).names;
  const gates = Array.isArray(row.definition.gates)
    ? row.definition.gates.filter((id): id is string => typeof id === 'string')
    : [];
  // Legacy 633: on a published Worker, the declared gates the reader's entry agent cannot hand it —
  // tagged on the chips below, said with their fixes under the details. A Worker with no gate has
  // none to tag, and is not read for.
  const gateGaps = useWorkerGateGaps(
    http,
    row.kind === 'worker' && row.status === 'published' && gates.length > 0
      ? { definitionId: row.id, version: row.version, gates }
      : null,
  );
  const written: KeyValueItem[] = [];
  // Legacy 597: whose version this is and who wrote it — the platform's own entry or planner
  // template, a person, or an agent drafting for one.
  if (row.proposedBy !== undefined) {
    written.push(proposerItem(http, row.proposedBy, t, 'worker-detail-proposer'));
  }
  const workerOrigin = draftOriginItem(
    row.origin,
    row.status,
    t,
    'worker-detail-origin',
    row.goalPlanner === true || row.goalReviewer === true,
  );
  if (workerOrigin !== null) written.push(workerOrigin);
  const items: KeyValueItem[] = [];
  // S11 GO16b: a Worker kept from a combination says which version and adjustments it came from,
  // on every version — the draft a reviewer publishes included.
  if (row.derivedFrom) {
    items.push({
      key: 'derived-from',
      label: t('来历', 'Kept from'),
      value: (
        <DerivedFromNote
          derivedFrom={row.derivedFrom}
          base={familyOf(row.derivedFrom.definitionId)}
          t={t}
        />
      ),
    });
  }
  if (row.kind === 'worker') {
    items.push({
      key: 'gates',
      label: t('可作用的门', 'Gates it acts on'),
      value:
        gates.length === 0 ? (
          <span data-testid="worker-detail-gates-none">
            {t('无：它不能对任何系统动手', 'None: it cannot act on any system')}
          </span>
        ) : (
          <span className="row-wrap" data-testid="worker-detail-gates">
            {gates.map((id) => {
              const gap = gateGaps?.gates.get(id);
              return (
                // UX acceptance of #1523 P2-2: on a narrow panel the tag drops under its chip instead
                // of squeezing the gate name or running past the panel's edge.
                <span key={id} className="row-wrap" style={{ maxWidth: '100%' }} data-gate-id={id}>
                  <RefChip
                    kind="gatekeeper"
                    id={id}
                    name={nameOf(gatekeeperNames, id)}
                    href={hrefs.gatekeeper(id)}
                    size="s"
                  />
                  {gap !== undefined ? (
                    <span className="tag text-warn" data-testid="worker-detail-gate-gap-tag">
                      {executionReadinessMissingCodeLabel(gap, t)}
                    </span>
                  ) : null}
                </span>
              );
            })}
          </span>
        ),
    });
  }
  items.push(...definitionItems(row, t, budgetCap));
  return (
    <div className="catalog-detail" data-testid="worker-detail" data-worker-key={workerKey(row)}>
      <CatalogDetailHead
        marks={<span className="tag">{workerDefinitionKindLabel(row.kind, t)}</span>}
        version={row.version}
        status={row.status}
        tools={
          isMyDraft ? undefined : (
            <>
              {' '}
              {canPropose && ownDraft && onOpenOwnDraft ? (
                <Button
                  variant="secondary"
                  size="s"
                  onClick={onOpenOwnDraft}
                  aria-describedby="worker-own-draft-note"
                  data-testid="worker-open-own-draft"
                >
                  {t(`打开草稿 v${ownDraft.version}`, `Open draft v${ownDraft.version}`)}
                </Button>
              ) : canPropose ? (
                <Button
                  variant="secondary"
                  size="s"
                  onClick={onEditAsNewVersion}
                  data-testid="catalog-edit-as-draft"
                >
                  {t('编辑（新版本草稿）', 'Edit as new draft version')}
                </Button>
              ) : null}
              {row.kind !== 'entry' && canDeprecate && row.status === 'published' ? (
                <DeprecateConfirm
                  busy={busy}
                  target={name}
                  onConfirm={onDeprecate}
                  testId={`worker-deprecate-confirm-${workerKey(row)}`}
                />
              ) : null}
            </>
          )
        }
        title={
          <h2 ref={titleRef} tabIndex={-1} className="catalog-detail-title wrap-anywhere">
            {name}
          </h2>
        }
        line={
          row.status === 'published' ? (
            <PackOrigin
              http={http}
              target={{ kind: 'worker', definitionId: row.id, version: row.version }}
              testId="worker-detail-pack-origin"
            />
          ) : undefined
        }
      />
      {row.status === 'draft' ? (
        <PublishableStepper status={row.status} testId="worker-detail-stepper" />
      ) : null}

      {!isMyDraft && canPropose && ownDraft && onOpenOwnDraft ? (
        <p
          id="worker-own-draft-note"
          className="text-3 text-small"
          data-testid="worker-own-draft-note"
        >
          {t(
            `你在这个定义下已有草稿 v${ownDraft.version}，还没有发布或丢弃：打开它继续修改，或丢弃后再从这一版起草。`,
            `You already have a draft (v${ownDraft.version}) of this definition, neither published nor discarded: open it to keep editing, or discard it and start again from this version.`,
          )}
        </p>
      ) : null}

      {versionNote}

      {entryNotice}

      {typeof row.definition.description === 'string' ? (
        <CatalogSection title={t('做什么', 'What it does')}>
          <p className="catalog-detail-text">{row.definition.description}</p>
        </CatalogSection>
      ) : null}

      <CatalogSection title={t('怎么设定', 'How it is set up')}>
        <CatalogFacts items={items} />
      </CatalogSection>

      {gateGaps !== null ? <WorkerGateGapsNotice http={http} gaps={gateGaps} /> : null}

      <CatalogWrittenBy status={row.status} items={written} testId="worker-detail-written" />

      {/* The raw text, for whoever decides on a draft open at once: the rest of this page says what
          it means. */}
      <details className="disclosure" open={row.status === 'draft'}>
        <summary>{t('定义原文', 'Definition as written')}</summary>
        <pre className="code-block disclosure-body" data-testid="worker-detail-definition">
          {prettyJsonVisible(row.definition)}
        </pre>
      </details>

      {/* S11 GO16a (legacy 569): the family's statistics — a Worker's published or deprecated
          version (a draft never runs), builders and up only (the section decides). An entry
          definition takes no Tasks. */}
      {row.kind === 'worker' && row.status !== 'draft' ? (
        <WorkerDefinitionUsageSection http={http} definitionId={row.id} />
      ) : null}

      {/* S11 GO16b: the family's combinations that kept working, on its published version — a
          person may keep one as a new Worker's draft (builders and up; the section decides). */}
      {row.kind === 'worker' && row.status === 'published' ? (
        <CombinationCandidatesSection
          http={http}
          definitionId={row.id}
          baseName={name}
          familyOf={familyOf}
          onProposed={onKeptAsDefinition}
        />
      ) : null}

      {isMyDraft && canPublish ? (
        <PublishCredentialSlot review={credentialReview} busy={busy} />
      ) : null}
      {isMyDraft && publishReferences ? (
        <PublishReferenceProblem refusal={publishReferences} onFix={onFixReferences} />
      ) : null}
      <div className="row-wrap">
        {isMyDraft ? (
          <>
            {canPublish ? (
              <Button
                variant="primary"
                size="s"
                disabled={busy || credentialReview.blocked}
                aria-busy={busy || undefined}
                onClick={() => void onPublish()}
                data-testid="worker-draft-publish"
              >
                {t('发布', 'Publish')}
              </Button>
            ) : proposerOnly !== null ? (
              <ProposerOnlyHint action={proposerOnly} />
            ) : null}
            {canPropose ? (
              <Button
                variant="ghost"
                size="s"
                disabled={busy}
                onClick={onEditAsNewVersion}
                data-testid="worker-draft-edit"
              >
                {t('修改这份草稿', 'Edit this draft')}
              </Button>
            ) : null}
            {canDiscard ? (
              <DiscardDraftConfirm
                busy={busy}
                target={name}
                onConfirm={onDiscard}
                testId={`worker-draft-discard-${workerKey(row)}`}
              />
            ) : null}
          </>
        ) : row.kind !== 'entry' && proposerOnly !== null ? (
          <ProposerOnlyHint action={proposerOnly} />
        ) : null}
      </div>
    </div>
  );
}

export function WorkersTab({ http, itemId, onSelectItem, onCount }: CatalogTabProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const { role, principalId } = useWorkspaceIdentity(http);
  // Legacy 145: the platform's entry template against the entry version in use — read only for
  // those who may propose the upgrade draft (builder and up); nobody else is asked.
  const readsEntryTemplate = can('get_entry_template_status') === true;
  const loadEntryTemplate = useCallback(
    () =>
      readsEntryTemplate
        ? http.call<EntryTemplateStatusWire>('get_entry_template_status', {})
        : Promise.resolve(null),
    [http, readsEntryTemplate],
  );
  const entryTemplate = useResource(loadEntryTemplate);
  // `itemId` is the row's `id@version` (`workerKey`), so a new version asks afresh.
  const credentialReview = useWorkerPublishReview(itemId);
  const workers = useCapabilityList<CatalogWorkerRow>(http, 'list_worker_definitions', {});
  // Legacy 1141 (#1834 UX): the cap on a declared budget comes with the definitions, for the
  // detail and the editor — `list_quotas` stays the operator's and owner's.
  const budgetCap =
    workers.state.status === 'ready' ? declaredBudgetCapOf(workers.state.data) : undefined;
  // S8 W2-U2b (audit R6): a dedicated own-drafts read — `includeOwnDrafts` is additive (published
  // rows come back too, S8 W2-U2b) — only the caller's own draft rows are this section's concern.
  const myDrafts = useCapabilityList<CatalogWorkerRow>(
    http,
    'list_worker_definitions',
    { includeOwnDrafts: true },
    { autoLoadAll: true },
  );
  // A Worker counts once, whatever versions of it are listed.
  const listedRows = [workers.state, myDrafts.state].map((state) =>
    state.status === 'ready' && state.data.nextCursor === undefined ? state.data.items : null,
  );
  useReportCount(
    onCount,
    listedRows.includes(null)
      ? undefined
      : new Set(listedRows.flatMap((rows) => rows ?? []).map((row) => row.id)).size,
  );
  // S8 W3 K2 (leftover 84): lifted up from `WorkerEditorHost` below — the "从模板创建（ops-runner）"
  // button needs this loaded *before* the editor drawer even opens (it must stay disabled until
  // then, so an incomplete list is never submitted as the template's `capabilities`); passed down
  // into `WorkerEditorHost` as a prop instead of that component loading its own second copy.
  const capabilityNames = useCapabilityList<CapabilityNameRow>(http, 'list_capability_names');
  // Audit P1-7: the same readiness read the card above the tabs makes (one cached call) — the
  // gates granted to the reader start ticked in the ops-runner template. Held until the role is
  // known (an auditor never reads it).
  const readiness = useExecutionReadiness(http, {
    enabled: can('execution_readiness') === true,
  });
  const grantedGateIds =
    readiness.state.status === 'ready'
      ? readiness.state.data.gates.filter((gate) => gate.granted).map((gate) => gate.gateId)
      : [];
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<WorkerEditorState>(null);
  // UX acceptance of #1225 (P3): the draft the open editor proposed. Legacy 747's 「用这次的内容
  // 新建一个定义」 proposes a new definition from a draft's editor — the title then says so.
  const [proposedFrom, setProposedFrom] = useState<{
    readonly editor: WorkerEditorState;
    readonly id: string;
  } | null>(null);
  // Legacy 302: the last publish refused for naming what is not there, by `workerKey`.
  const [publishRefusal, setPublishRefusal] = useState<{
    readonly key: string;
    readonly refusal: DefinitionReferenceRefusal;
  } | null>(null);
  // UX acceptance of #747 (P3-1): the row whose detail title takes focus when it shows.
  const [focusKey, setFocusKey] = useState<string | null>(null);

  function refresh(): void {
    invalidateCapability(http, 'list_worker_definitions');
    void workers.reload();
    void myDrafts.reload();
    announceReadinessChange(http);
  }

  // Legacy 245: the lists hold published versions and the reader's own drafts, so a version just
  // deprecated leaves them and its detail read 「未找到」 — closed once both lists are read again,
  // as a Skill's or a Procedure's (legacy 494); the toast already said it was deprecated.
  const closeIfRetired = useCloseRetiredFamily(
    itemId,
    workers.state.status === 'ready' &&
      !workers.state.refreshing &&
      myDrafts.state.status === 'ready' &&
      !myDrafts.state.refreshing,
    (key) =>
      [
        ...(workers.state.status === 'ready' ? workers.state.data.items : []),
        ...(myDrafts.state.status === 'ready' ? myDrafts.state.data.items : []),
      ].some((row) => workerKey(row) === key),
    () => selectRow(null),
  );

  function openEditor(next: WorkerEditorState): void {
    setEditor(next);
    onSelectItem(NEW_ITEM_ID);
  }

  function selectRow(id: string | null): void {
    setEditor(null);
    onSelectItem(id);
  }

  function closeEditor(): void {
    setEditor(null);
    onSelectItem(null);
  }

  async function publishDraft(row: WorkerDefinitionSummary): Promise<void> {
    setBusy(workerKey(row));
    try {
      await http.call('publish_worker_definition', workerPublishParams(row, credentialReview));
      setPublishRefusal(null);
      toast.push({
        tone: 'ok',
        title: `${workerLabel(row, t)} ${t('已发布', 'published')}`,
      });
      refresh();
      if (row.kind === 'entry') void entryTemplate.reload();
    } catch (err) {
      // The kernel's credential question — answered next to Publish, not as a failure toast.
      if (credentialReview.capture(err)) return;
      // Legacy 302: what it names that is not there — said next to Publish, field by field.
      const refusal = definitionReferenceRefusalOf(err);
      if (refusal !== null) {
        setPublishRefusal({ key: workerKey(row), refusal });
        return;
      }
      if (isForbiddenError(err)) permissions.markDenied('publish_worker_definition');
      // Legacy 742: a newer version of the family was published since the page read it — reload,
      // and the draft says it is not published any more.
      if (isDraftSupersededError(err)) refresh();
      toast.push({
        tone: 'danger',
        title: t('无法发布该草稿', 'Could not publish this draft'),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  async function deprecate(row: WorkerDefinitionSummary): Promise<void> {
    setBusy(workerKey(row));
    try {
      await http.call('deprecate_worker_definition', {
        definitionId: row.id,
        version: row.version,
      });
      toast.push({
        tone: 'ok',
        title: t(`${workerLabel(row, t)} 已弃用`, `${workerLabel(row, t)} deprecated`),
      });
      closeIfRetired(workerKey(row));
      refresh();
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('deprecate_worker_definition');
      toast.push({
        tone: 'danger',
        title: t('无法弃用该定义', 'Could not deprecate this definition'),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  // S8 W3 K2 (leftover 82): discards one of the caller's own draft WorkerDefinition versions —
  // same catch-and-toast convention every other write in this tab already uses (never re-throws
  // into `Confirm`'s own inline error state, matching `deprecate`/`publishDraft` above).
  async function discardWorkerDraft(row: WorkerDefinitionSummary, reason?: string): Promise<void> {
    setBusy(workerKey(row));
    try {
      await http.call('discard_draft', {
        kind: 'worker_definition',
        id: row.id,
        version: row.version,
        ...(reason !== undefined ? { reason } : {}),
      });
      toast.push({
        tone: 'ok',
        // UX on #1508: the version too — another draft of the same name may be open.
        title: `${workerLabel(row, t)} v${row.version} ${t('已丢弃', 'discarded')}`,
      });
      // Legacy 541: a 「我的草稿」 row discards its draft without opening it — the detail open
      // beside it (another row) stays.
      if (itemId === workerKey(row)) selectRow(null);
      refresh();
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('discard_draft');
      toast.push({
        tone: 'danger',
        title: t('无法丢弃该草稿', 'Could not discard this draft'),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  const canPropose = can('propose_worker_definition') !== false;
  const canPublish = can('publish_worker_definition') !== false;
  const canDiscard = can('discard_draft') !== false;
  const canDeprecate = can('deprecate_worker_definition') !== false;

  const showEditor = editor !== null && itemId === NEW_ITEM_ID;
  // Legacy 668: `…/new` opened from a link, a bookmark or a new tab, with no editor open — a new
  // draft for one who may propose (nothing else is kept to bring back: `useEditorReopen` covers the
  // Skill and Procedure editors only); for one who may not, nothing selected
  // (`SelectionPlaceholder`).
  const mayPropose = can('propose_worker_definition');
  const newAddressChecked = useRef(false);
  useEffect(() => {
    if (newAddressChecked.current || itemId !== NEW_ITEM_ID || editor !== null) return;
    if (workers.state.status !== 'ready' || mayPropose === null) return;
    newAddressChecked.current = true;
    if (mayPropose) setEditor({ kind: 'new' });
  }, [workers.state.status, mayPropose, itemId, editor]);

  const editorPane = editor ? (
    <div className="stack">
      <h2 className="catalog-detail-title">
        {editor.kind === 'copy' &&
        proposedFrom?.editor === editor &&
        proposedFrom.id !== editor.row.id
          ? t('新建的 Worker 定义', 'A new Worker definition')
          : editor.kind === 'copy' && editor.row.status === 'draft'
            ? t(`修改草稿 v${editor.row.version}`, `Edit draft v${editor.row.version}`)
            : editor.kind === 'copy'
              ? t('提议新版本', 'Propose a new version')
              : editor.kind === 'template'
                ? t('从模板创建（ops-runner）', 'Create from template (ops-runner)')
                : t('新建 Worker 定义草稿', 'New Worker definition draft')}
      </h2>
      <p className="text-3 text-small">
        {t(
          '类型、提示词、模型和它能用的能力',
          'Kind, prompt, model and the capabilities it may use',
        )}
      </p>
      <WorkerEditorHost
        key={editor.kind === 'copy' ? `${editor.row.id}@${editor.row.version}` : editor.kind}
        http={http}
        newVersionOf={editor.kind === 'copy' ? editor.row : undefined}
        unresolved={editor.kind === 'copy' ? editor.unresolved : undefined}
        budgetCap={budgetCap}
        onShowPendingDraft={
          editor.kind === 'copy'
            ? (draft) => {
                // Legacy 680: the caller's own pending draft of this family — reload (it may be
                // newer than the list) and show it, focus on its title.
                refresh();
                setFocusKey(workerKey(draft));
                selectRow(workerKey(draft));
              }
            : undefined
        }
        initialForm={
          editor.kind === 'template' && capabilityNames.state.status === 'ready'
            ? opsRunnerTemplateForm(capabilityNames.state.data.items, grantedGateIds)
            : undefined
        }
        capabilityNames={
          capabilityNames.state.status === 'ready' ? capabilityNames.state.data.items : undefined
        }
        onProposed={(draft) => {
          setProposedFrom({ editor, id: draft.id });
          void workers.reload();
          void myDrafts.reload();
          announceReadinessChange(http);
        }}
        onDone={() => {
          closeEditor();
          refresh();
        }}
        onPublished={refresh}
        onFixReferences={
          canPropose
            ? (draft, refusal) => {
                // Legacy 542: the success screen's publish was refused for naming what is not
                // there — the editor opens again on that draft, the named fields marked, as the
                // draft's detail does (legacy 302). Not in the lists yet: its detail, the refusal
                // said there, with the same way to fix it.
                const row = allRows.find(
                  (candidate) => candidate.id === draft.id && candidate.version === draft.version,
                );
                if (row !== undefined) {
                  // A proposal is always a new id@version (a replaced draft goes, legacy 680), so
                  // the editor's key changes and it starts over on that draft.
                  openEditor({ kind: 'copy', row, unresolved: refusal });
                  return;
                }
                setPublishRefusal({ key: workerKey(draft), refusal });
                refresh();
                setFocusKey(workerKey(draft));
                selectRow(workerKey(draft));
              }
            : undefined
        }
      />
    </div>
  ) : null;

  useCatalogTabFocusFallback(
    workers.state.status === 'ready' && myDrafts.state.status === 'ready'
      ? listedKey(itemId, [...workers.state.data.items, ...myDrafts.state.data.items], workerKey)
      : null,
  );
  if (workers.state.status !== 'ready') {
    return (
      <MasterDetail
        list={
          <DegradedList
            status={workers.state.status === 'loading' ? 'loading' : 'error'}
            error={workers.state.status === 'error' ? workers.state.error : undefined}
            reload={() => void workers.reload()}
            what={t('Worker 定义', 'Worker definitions')}
          />
        }
        detail={showEditor ? editorPane : null}
        open={itemId !== undefined}
        onClose={closeEditor}
        sheetTitle={t('Worker 详情', 'Worker detail')}
        detailTestId={showEditor ? 'worker-editor-drawer' : 'catalog-detail'}
      />
    );
  }

  const rows = workers.state.data.items;
  const entryRows = rows.filter((row) => row.kind === 'entry');
  const workerRows = rows.filter((row) => row.kind !== 'entry');
  // R6: additive on top of `workers` above (published rows come back from this call too, S8
  // W2-U2b) — only the caller's own draft rows are this section's concern.
  const myDraftRows =
    myDrafts.state.status === 'ready'
      ? myDrafts.state.data.items.filter((row) => row.status === 'draft')
      : [];
  const allRows = [...myDraftRows, ...entryRows, ...workerRows];
  // Same-name definitions (a template instantiated twice) differ only by id: show it on those.
  const sameName = sameNameDefinitionIds(allRows);
  const selected = itemId ? allRows.find((row) => workerKey(row) === itemId) : undefined;
  // Legacy 680: the reader's own pending draft of the selected version's family (the latest one,
  // which a refusal would name), when that version is not itself a draft.
  const selectedOwnDraft =
    selected && selected.status !== 'draft'
      ? myDraftRows
          .filter((row) => row.id === selected.id)
          .reduce<CatalogWorkerRow | undefined>(
            (latest, row) => (latest === undefined || row.version > latest.version ? row : latest),
            undefined,
          )
      : undefined;
  // UX acceptance of #747 (P2-1): the entry version the entry agent runs with — the one
  // `get_entry_template_status` names — which an entry draft is compared against. Looked up in the
  // rows already read (the own-drafts read brings every published row too); unknown otherwise.
  // Legacy 481: for a reader `get_entry_template_status` is not asked for, the kernel's own rule
  // over the published rows read (the own-drafts read brings every published row, all pages).
  const everyRow = [
    ...rows,
    ...(myDrafts.state.status === 'ready' ? myDrafts.state.data.items : []),
  ];
  const inUseEntryRef =
    entryTemplate.state.status === 'ready' && entryTemplate.state.data !== null
      ? entryTemplate.state.data.current
      : inUseEntryVersion(everyRow);
  const inUseEntry = inUseEntryRef
    ? everyRow.find(
        (row) => row.id === inUseEntryRef.definitionId && row.version === inUseEntryRef.version,
      )
    : undefined;
  const inUseEntryKey = inUseEntryRef
    ? workerKey({ id: inUseEntryRef.definitionId, version: inUseEntryRef.version })
    : null;
  // Legacy 481: Workers with several published versions — each stays invocable by its version.
  const familyHeads = publishedFamilyHeads(everyRow);
  // Legacy 742: a draft below its family's newest published version is not published any more —
  // the kernel refuses it (409 draft_superseded); the detail says so instead of offering Publish.
  // Legacy 746: the 「我的草稿」 row says so too.
  function supersededByOf(row: WorkerDefinitionSummary | undefined): number | undefined {
    if (row?.status !== 'draft') return undefined;
    const head = latestPublishedVersion(everyRow, row.id);
    return head !== undefined && head > row.version ? head : undefined;
  }
  const selectedSupersededBy = supersededByOf(selected);
  // S11 GO16b: a family by id — its newest version the reader has read (published first, then
  // their own draft), as a name and a detail link.
  function familyOf(id: string): WorkerFamilyRef | null {
    const versions = everyRow
      .filter((row) => row.id === id)
      .sort(
        (a, b) =>
          Number(b.status !== 'draft') - Number(a.status !== 'draft') || b.version - a.version,
      );
    const head = versions[0];
    return head
      ? { name: workerLabel(head, t), href: hrefs.catalog('workers', workerKey(head)) }
      : null;
  }
  // D-24: Publish / Deprecate on a definition another principal proposed is the owner's — and
  // publishing a new version of a family supersedes its published version, so that version's
  // proposer counts too (legacy 315; kernel `assertFamilyPublishAuthority`: any published version
  // of the same id that someone else proposed).
  const selectedLive =
    selected?.status === 'draft'
      ? allRows.find(
          (row) =>
            row.id === selected.id &&
            row.status === 'published' &&
            provenNotProposer(row, role, principalId),
        )
      : undefined;
  const selectedProposerOnly = selected
    ? proposerOnlyFor(
        selected,
        role,
        principalId,
        {
          publish: canPublish,
          deprecate: canDeprecate && selected.kind !== 'entry',
        },
        selectedLive,
      )
    : null;

  const toolbar = (
    <DraftToolbar
      canPropose={canPropose}
      onNewDraft={() => openEditor({ kind: 'new' })}
      onRefresh={refresh}
      refreshing={workers.state.refreshing}
      testId="workers-new-draft"
      nothingYet={allRows.length === 0 && itemId === undefined}
      extra={
        canPropose ? (
          <>
            <Button
              variant="secondary"
              onClick={() => openEditor({ kind: 'template' })}
              disabled={capabilityNames.state.status !== 'ready'}
              data-testid="workers-template-button"
            >
              {t('从模板创建（ops-runner）', 'Create from template (ops-runner)')}
            </Button>
            {/* Not while it loads: that is a moment, and the line would only flash. */}
            <StillNeeded
              reason={
                capabilityNames.state.status === 'error'
                  ? t('能力清单没有读到，刷新后再试', 'The capability list did not load; refresh')
                  : null
              }
              testId="workers-template-missing"
            />
          </>
        ) : null
      }
    />
  );

  const list = (
    <div className="stack-s">
      {myDraftRows.length > 0 ? (
        <div className="stack-s" data-testid="workers-my-drafts-section">
          <span className="section-title">{t('我的草稿', 'My drafts')}</span>
          <DraftExpiryNote testId="workers-my-drafts-expiry-note" />
          <List ariaLabel="My drafts" testId="workers-my-drafts-list" className={CATALOG_LIST}>
            {myDraftRows.map((row) => {
              const supersededBy = supersededByOf(row);
              return (
                <CatalogRow
                  key={workerKey(row)}
                  testId="workers-my-draft-row"
                  selected={workerKey(row) === itemId}
                  onSelect={() => selectRow(workerKey(row))}
                  trailing={
                    canDiscard && supersededBy !== undefined ? (
                      <SupersededDraftDiscard
                        row={row}
                        head={supersededBy}
                        busy={busy === workerKey(row)}
                        onDiscard={(reason) => discardWorkerDraft(row, reason)}
                      />
                    ) : undefined
                  }
                  name={workerLabel(row, t)}
                  status={row.status}
                  mark={
                    <>
                      <AgentDraftMark origin={row.origin} status={row.status} />
                      <SupersededDraftMark head={supersededBy} />
                    </>
                  }
                  line={
                    <span>
                      {`v${row.version} · ${workerDefinitionKindLabel(row.kind, t)}`}
                      {sameName.has(row.id) ? (
                        <>
                          {' · '}
                          <span className="mono" title={row.id} data-volatile="">
                            {shortId(row.id)}
                          </span>
                        </>
                      ) : null}
                    </span>
                  }
                />
              );
            })}
          </List>
        </div>
      ) : null}

      <div className="stack-s" data-testid="workers-entry-section">
        <span className="section-title">{t('入口定义', 'Entry definition')}</span>
        {entryRows.length === 0 ? (
          <p className="text-3 text-small">
            {t(
              '本工作区还没有已发布的入口定义。',
              'No published entry definition in this workspace yet.',
            )}
          </p>
        ) : (
          <List ariaLabel="Entry definition" testId="workers-entry-list" className={CATALOG_LIST}>
            {entryRows.map((row) => (
              <CatalogRow
                key={workerKey(row)}
                testId="catalog-row"
                selected={workerKey(row) === itemId}
                onSelect={() => selectRow(workerKey(row))}
                name={workerLabel(row, t)}
                status={row.status}
                mark={
                  workerKey(row) === inUseEntryKey ? (
                    <span className="chip chip-ok chip-s" data-testid="worker-in-use">
                      {t('生效中', 'In use')}
                    </span>
                  ) : (
                    <AgentDraftMark origin={row.origin} status={row.status} />
                  )
                }
                line={
                  <span>
                    {`v${row.version} · ${workerDefinitionKindLabel(row.kind, t)}`}
                    {inUseEntryKey !== null &&
                    row.status === 'published' &&
                    workerKey(row) !== inUseEntryKey ? (
                      <span data-testid="worker-not-in-use">{t(' · 未生效', ' · not in use')}</span>
                    ) : null}
                    {sameName.has(row.id) ? (
                      <>
                        {' · '}
                        <span className="mono" title={row.id} data-volatile="">
                          {shortId(row.id)}
                        </span>
                      </>
                    ) : null}
                  </span>
                }
              />
            ))}
          </List>
        )}
        <EntryTemplateSummary status={entryTemplate} onOpen={(ref) => selectRow(workerKey(ref))} />
      </div>

      <div className="stack-s" data-testid="workers-worker-section">
        <span className="section-title">{t('Worker 定义', 'Worker definitions')}</span>
        {workerRows.length === 0 ? (
          <EmptyState
            title={t('还没有 Worker', 'No Workers yet')}
            body={t(
              '入口 agent 委派任务时找不到可用的 Worker——发布至少一个 Worker 定义，委派才能成功。可以用上面的「从模板创建（ops-runner）」快速开始。',
              'The entry agent has nothing to delegate to — publish at least one Worker definition so delegation can succeed. Use “Create from template (ops-runner)” above to get started quickly.',
            )}
            testId="catalog-empty"
          />
        ) : (
          <List ariaLabel="Worker definitions" testId="catalog-list" className={CATALOG_LIST}>
            {workerRows.map((row) => (
              <CatalogRow
                key={workerKey(row)}
                testId="catalog-row"
                selected={workerKey(row) === itemId}
                onSelect={() => selectRow(workerKey(row))}
                name={workerLabel(row, t)}
                status={row.status}
                mark={<AgentDraftMark origin={row.origin} status={row.status} />}
                line={
                  <span>
                    {`v${row.version}`}
                    {row.status === 'published' && familyHeads.has(row.id) ? (
                      <span data-testid="worker-family-version">
                        {familyHeads.get(row.id) === row.version
                          ? t(' · 最新版', ' · latest')
                          : t(' · 较早版本', ' · earlier version')}
                      </span>
                    ) : null}
                    {row.goalPlanner === true ? (
                      <>
                        {' · '}
                        <span data-testid="worker-goal-planner">
                          {t(
                            '平台的目标规划器（不用于步骤）',
                            'The platform’s goal planner (not for steps)',
                          )}
                        </span>
                      </>
                    ) : null}
                    {row.goalReviewer === true ? (
                      <>
                        {' · '}
                        <span data-testid="worker-goal-reviewer">
                          {t(
                            '平台的目标评审器（不用于步骤）',
                            'The platform’s goal reviewer (not for steps)',
                          )}
                        </span>
                      </>
                    ) : null}
                    {sameName.has(row.id) ? (
                      <>
                        {' · '}
                        <span className="mono" title={row.id} data-volatile="">
                          {shortId(row.id)}
                        </span>
                      </>
                    ) : null}
                  </span>
                }
              />
            ))}
          </List>
        )}
        {canPropose &&
        workers.state.data.nextCursor === undefined &&
        workerRows.length > 0 &&
        workerRows.length <= 2 ? (
          // S8 W4 (audit L11 "Workers 只有 1-2 行时，下方空白像没做完"): the row's own remedy
          // example — point back at the toolbar's "新建 Worker 定义草稿" / "从模板创建" above,
          // instead of leaving bare canvas below a short list.
          <Notice testId="workers-short-list-hint">
            {t(
              '还可以新建 Worker 定义草稿，或从模板创建（ops-runner）快速开始。',
              'You can start another Worker definition draft, or create one from the ops-runner template.',
            )}
          </Notice>
        ) : null}
      </div>
      {workers.state.data.nextCursor !== undefined ? (
        <div className="row" style={{ justifyContent: 'center' }}>
          <Button
            variant="secondary"
            aria-busy={workers.loadingMore || undefined}
            disabled={workers.loadingMore}
            onClick={() => void workers.loadMore()}
          >
            {t('加载更多', 'Load more')}
          </Button>
        </div>
      ) : null}
      {workers.state.data.truncated === true ? (
        <p className="text-3 text-small" data-testid="workers-truncated">
          {t(
            '已达到单次读取上限，继续点“加载更多”查看其余 Worker 定义。',
            'Reached the per-page limit — keep loading more to see the rest.',
          )}
        </p>
      ) : null}
      {workers.loadMoreError !== null ? (
        <ErrorBanner
          error={workers.loadMoreError}
          title={t('无法加载更多 Worker 定义', 'Could not load more worker definitions')}
          testId="workers-load-more-error"
        />
      ) : null}
    </div>
  );

  const detailContent = showEditor ? (
    editorPane
  ) : selected ? (
    <WorkerDetailView
      http={http}
      row={selected}
      isMyDraft={selected.status === 'draft'}
      canPropose={canPropose}
      canPublish={canPublish && selectedProposerOnly === null && selectedSupersededBy === undefined}
      canDeprecate={canDeprecate && selectedProposerOnly === null}
      proposerOnly={selectedSupersededBy === undefined ? selectedProposerOnly : null}
      canDiscard={canDiscard}
      busy={busy === workerKey(selected)}
      credentialReview={credentialReview}
      publishReferences={
        publishRefusal !== null && publishRefusal.key === workerKey(selected)
          ? publishRefusal.refusal
          : null
      }
      focusTitle={focusKey === workerKey(selected)}
      onTitleFocused={() => setFocusKey(null)}
      versionNote={
        <WorkerVersionNote
          row={selected}
          inUseEntry={inUseEntryRef}
          familyHead={familyHeads.get(selected.id)}
          supersededBy={selectedSupersededBy}
          canPropose={canPropose}
          onOpen={(ref) => {
            // UX acceptance of #763 (P2-1): the button goes away with the detail it is on; focus
            // moves to the title of the version it opens.
            setFocusKey(workerKey(ref));
            selectRow(workerKey(ref));
          }}
        />
      }
      entryNotice={
        selected.kind === 'entry' && selected.status === 'draft' && inUseEntry ? (
          <EntryDraftChanges draft={selected} inUse={inUseEntry} />
        ) : selected.kind === 'entry' && selected.status === 'published' ? (
          <EntryTemplateNotice
            http={http}
            status={entryTemplate}
            row={selected}
            onProposed={(upgrade) => {
              const version = upgrade.draft.version;
              let title = t(
                `已生成草稿 v${version}，由所有者发布后生效`,
                `Draft v${version} proposed; it takes effect once the owner publishes it`,
              );
              if (!upgrade.created) {
                title = t(
                  `你已经有这份草稿（第 ${version} 版）`,
                  `You already have this draft, v${version}`,
                );
              }
              toast.push({ tone: 'ok', title });
              refresh();
              setFocusKey(workerKey(upgrade.draft));
              selectRow(workerKey(upgrade.draft));
            }}
            onShowDraft={(draft) => {
              refresh();
              setFocusKey(workerKey(draft));
              selectRow(workerKey(draft));
            }}
          />
        ) : null
      }
      onEditAsNewVersion={() => openEditor({ kind: 'copy', row: selected })}
      ownDraft={selectedOwnDraft}
      onOpenOwnDraft={
        selectedOwnDraft
          ? () => {
              setFocusKey(workerKey(selectedOwnDraft));
              selectRow(workerKey(selectedOwnDraft));
            }
          : undefined
      }
      onFixReferences={
        canPropose && publishRefusal !== null && publishRefusal.key === workerKey(selected)
          ? () => openEditor({ kind: 'copy', row: selected, unresolved: publishRefusal.refusal })
          : undefined
      }
      onPublish={() => publishDraft(selected)}
      onDeprecate={() => deprecate(selected)}
      onDiscard={(reason) => discardWorkerDraft(selected, reason)}
      familyOf={familyOf}
      onKeptAsDefinition={(draft) => {
        toast.push({
          tone: 'ok',
          title: t(
            `已写成草稿：${workerLabel(draft, t)}。审核后由你发布`,
            `Draft written: ${workerLabel(draft, t)}. Review it, then publish`,
          ),
        });
        refresh();
        setFocusKey(workerKey(draft));
        selectRow(workerKey(draft));
      }}
      budgetCap={budgetCap}
    />
  ) : (
    <SelectionPlaceholder
      itemId={itemId}
      ready={workers.state.status === 'ready'}
      emptyTitle={t(
        '选择左侧一个 Worker，查看定义',
        'Select a Worker on the left to see its definition',
      )}
    />
  );

  return (
    <MasterDetail
      filters={toolbar}
      list={list}
      autoSelect={{
        // The reader's drafts come from a second read and stand above the rest: wait for it, or the
        // row that opens is not the first one.
        firstId:
          myDrafts.state.status !== 'loading' && allRows[0] ? workerKey(allRows[0]) : undefined,
        selectedId: itemId,
        select: onSelectItem,
      }}
      detail={allRows.length === 0 && itemId === undefined ? null : detailContent}
      open={itemId !== undefined}
      onClose={closeEditor}
      sheetTitle={t('Worker 详情', 'Worker detail')}
      detailTestId={showEditor ? 'worker-editor-drawer' : 'catalog-detail'}
      closeFocusFallback={catalogSectionTab}
    />
  );
}
