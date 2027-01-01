/**
 * components/catalog/OperationsTab (console redesign batch 4a): 能力目录 · Operation — the list,
 * its filters and the detail. Split out of `CatalogPage.tsx` unchanged.
 */
import type { GateOwnedParamWire, OperationDeprecateResultWire } from '@nexttime/shared';
import { visibleText } from '@nexttime/shared';
import { useId, useRef, useState } from 'react';
import { invalidateCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type PublishCredentialReview, reviewFieldNames } from '../../lib/credential-review.js';
import {
  errorToast,
  errorToastText,
  isDraftChangedError,
  isForbiddenError,
  isVersionChangedError,
} from '../../lib/errors.js';
import {
  actionKindLabel,
  actionKindRaw,
  actionKindTagText,
  actionKindTagToastText,
  shortId,
} from '../../lib/format.js';
import {
  type OperationCatalogRow,
  type OperationStatsRow,
  absentAnswersChangeText,
  absentAnswersText,
  operationKey,
  operationStatsKey,
  revisionDraftKey,
} from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { operationFieldLabel } from '../../lib/labels.js';
import type { ProposerOnlyAction } from '../../lib/publish-authority.js';
import { operationQueueScopeText } from '../../lib/queue-scope.js';
import { type WorkspaceRole, isProvenMember } from '../../lib/role.js';
import { hrefs } from '../../lib/router.js';
import { withSameNameId } from '../../lib/same-name.js';
import { nameOf, useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { gateOwnedParamsText } from '../connect/GateOwnedParams.js';
import { governanceFieldChanges } from '../connect/GovernanceChange.js';
import { Button } from '../kit/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../kit/dialog.js';
import { GuardedCancelButton } from '../kit/discard-guard.js';
import { EmptyState } from '../kit/empty-state.js';
import { Field, describedBy } from '../kit/field.js';
import type { KeyValueItem } from '../kit/key-value.js';
import { List } from '../kit/list-row.js';
import { MasterDetail, nothingToPick } from '../kit/master-detail.js';
import { Notice } from '../kit/notice.js';
import { RedactedNote, showsRedaction } from '../kit/redacted-note.js';
import { RouteLink } from '../kit/route-link.js';
import { SameNameId } from '../kit/same-name-id.js';
import { StatusChip } from '../kit/status-chip.js';
import { Textarea } from '../kit/textarea.js';
import { announceReadinessChange } from '../readiness/useExecutionReadiness.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not `kit/toast`'s
// own, separate context), so `kit/toast`'s hook would make this page's publish/deprecate/discard
// toasts a silent no-op (same reason `ApprovalQueuePage.tsx`/`TasksPage.tsx` keep it).
import { useToast } from '../ui/Toast.js';
import {
  AbsentAnswersReviewSlot,
  type AbsentAnswersReviewState,
  AbsentAnswersReviewedLine,
  useAbsentAnswersReview,
} from './AbsentAnswersReview.js';
import {
  CATALOG_LIST,
  CatalogDetailHead,
  CatalogFacts,
  CatalogFold,
  CatalogRow,
  CatalogSection,
} from './CatalogLayout.js';
import {
  type CatalogTabProps,
  DegradedList,
  DeprecateConfirm,
  DiscardDraftConfirm,
  ProposerOnlyHint,
  SelectionPlaceholder,
  catalogSectionTab,
  isOwnDraftOrUnknown,
  listedCount,
  listedKey,
  proposerItem,
  proposerOnlyFor,
  useCatalogTabFocusFallback,
  useReportCount,
} from './CatalogTabParts.js';
import { AgentDraftMark, operationOriginItem } from './DraftOrigin.js';
import { GateOwnedParamsNotice } from './GateOwnedParamsNotice.js';
import {
  OperationParams,
  OperationUsage,
  type SystemWorker,
  approvalText,
} from './OperationFacts.js';
import {
  ANY_OPERATION,
  OPERATION_PAGE,
  type OperationFilter,
  OperationFilterBar,
  ShowMoreRows,
  matchesOperation,
} from './OperationFilters.js';
import {
  PublishCredentialSlot,
  PublishFirstVersionConfirm,
  PublishGovernanceConfirm,
  governanceFieldsOf,
  operationDraftKey,
  operationPublishConfirm,
  operationPublishParams,
  useOperationPublishReview,
} from './PublishConfirm.js';

/** A catalog row's selection key: `operationKey`, except a draft that revises a published version
 *  (it carries `governanceChange`) — both rows share the identity, and the draft must stay
 *  selectable on its own to be published from here (R-19) — and a retired (`deprecated`) version,
 *  which shares it with the version that replaced it (UX acceptance of #538: the two rows had one
 *  React key), so it is keyed by its version. */
/** UX acceptance of #571 P3-2: the identities listed more than once (a published version beside
 *  the deprecated ones it replaced, a revision draft beside its published version) — their rows
 *  say the version, which is what tells them apart. */
function identitiesListedTwice(rows: readonly OperationCatalogRow[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const identity = operationKey(row);
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([identity]) => identity));
}

function catalogOperationKey(row: OperationCatalogRow): string {
  if (row.status === 'draft' && row.governanceChange) return revisionDraftKey(row);
  if (row.status === 'deprecated' && row.version !== undefined) {
    return `${operationKey(row)}@v${row.version}`;
  }
  return operationKey(row);
}

/** UX acceptance of #776: an item key no row has any more — its status changed since the link was
 *  made (a version deprecated, a revision draft published, possibly by someone else) — still opens
 *  that Operation: the version in effect, else its draft, else its newest deprecated version. */
function sameOperationAs(
  rows: readonly OperationCatalogRow[],
  itemId: string,
): OperationCatalogRow | undefined {
  const identity = itemId.replace(/@(draft|v\d+)$/, '');
  const same = rows.filter((row) => operationKey(row) === identity);
  return (
    same.find((row) => row.status === 'published') ??
    same.find((row) => row.status === 'draft') ??
    [...same].sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0]
  );
}

/** One param of a revision, as `+warehouse（query，可选）` reads it. Where it goes is named only
 *  when the definition says (`x-in`): without it the gate's kind decides (query for an HTTP GET,
 *  the body otherwise), which this row cannot tell. */
function paramLine(
  sign: string,
  param: { readonly name: string; readonly in?: string; readonly required: boolean },
  t: Translate,
): string {
  // Review of #593: a param name is the gate's (or a proposer's) own text — shown visibly.
  const where = param.in !== undefined ? visibleText(param.in) : undefined;
  const zh = [where, param.required ? '必填' : '可选'].filter(Boolean).join('，');
  const en = [where, param.required ? 'required' : 'optional'].filter(Boolean).join(', ');
  const name = visibleText(param.name);
  return t(`参数：${sign}${name}（${zh}）`, `Param: ${sign}${name} (${en})`);
}

/**
 * Legacy K (UX acceptance of #538): what publishing this revision draft changes against the version
 * in effect — governance fields (`governanceChange`) and the definition the gate runs
 * (`definitionChange`: changed fields, params added / removed / changed). Publishing approves a new
 * definition, so it is shown before the button, never only after.
 */
function RevisionDiff({
  row,
  published,
}: {
  readonly row: OperationCatalogRow;
  /** Legacy 614: the same Operation's published version from the list, when it is there — the
   *  kernel's diff leaves the description out, so it is compared here. */
  readonly published: OperationCatalogRow | undefined;
}) {
  const t = useT();
  const lines: string[] = [];
  if (row.governanceChange) {
    const fields = governanceFieldChanges(
      row.governanceChange.before,
      row.governanceChange.after,
      t,
    );
    for (const field of fields) {
      lines.push(
        t(
          `${field.label}：${field.before} → ${field.after}`,
          `${field.label}: ${field.before} → ${field.after}`,
        ),
      );
    }
  }
  // Governance fields the gate also runs are already on a line of their own above.
  const governanceListed = new Set<string>();
  if (row.governanceChange) {
    const { before, after } = row.governanceChange;
    if (before.mode !== after.mode) governanceListed.add('mode');
    if (before.blastRadius !== after.blastRadius) governanceListed.add('blast_radius');
  }
  const change = row.definitionChange;
  if (change) {
    for (const param of change.paramsAdded) lines.push(paramLine('+', param, t));
    for (const param of change.paramsRemoved) lines.push(paramLine('−', param, t));
    for (const param of change.paramsChanged) lines.push(paramLine('~', param, t));
    for (const field of change.changedFields) {
      // Param changes are listed one by one above; the field itself only when none of them is.
      if (
        field === 'params_schema' &&
        change.paramsAdded.length + change.paramsRemoved.length + change.paramsChanged.length > 0
      ) {
        continue;
      }
      if (governanceListed.has(field)) continue;
      lines.push(
        t(`${operationFieldLabel(field, t)}变了`, `${operationFieldLabel(field, t)} changed`),
      );
      // Legacy 475: what it reads as "does not exist" is part of the call target, so a revision
      // that changes it says so before and after — compared with the published version listed
      // here (without it, the call-target line stands alone).
      if (field === 'binding' && published !== undefined) {
        const absent = absentAnswersChangeText(
          published.absentAnswers ?? null,
          row.absentAnswers ?? null,
          t,
        );
        if (absent !== null) lines.push(absent.charAt(0).toUpperCase() + absent.slice(1));
      }
    }
  } else {
    // Legacy 848 (#501's review of #1459): `definitionChange` is absent when either side does not
    // parse — after an unreadable published version, the corrected revision. A line of its own
    // (UX P2-1 of #1459), so a revision that also changes its description or governance fields
    // does not read as one whose definition is unchanged.
    lines.push(
      t(
        '读不出这一版或已发布版本的定义，没法比较执行定义。',
        'This version’s or the published version’s definition could not be read, so the definitions cannot be compared.',
      ),
    );
  }
  // Legacy 614: a draft that only rewrites its description read 「没有差异」.
  const descriptionChanged =
    published !== undefined && (row.description ?? '') !== (published.description ?? '');
  if (descriptionChanged) lines.push(t('说明变了', 'Description changed'));
  // #1432 UX P3-1: what it said before, so a reviewer sees what the draft rewrote (the draft's own
  // description is on this page already).
  const publishedDescription = descriptionChanged ? (published?.description ?? '') : null;
  return (
    <div className="stack-s" data-testid="operation-revision-diff">
      <span className="field-label">
        {t('和已发布版本相比', 'Compared with the published version')}
      </span>
      {lines.length === 0 ? (
        <span className="text-3">
          {/* Legacy 614: say what was compared, not that nothing differs at all. */}
          {published !== undefined
            ? t(
                '治理字段、执行定义和说明都和已发布版本相同。',
                'Governance fields, the definition the gate runs and the description all match the published version.',
              )
            : t(
                '治理字段和执行定义都和已发布版本相同。',
                'Governance fields and the definition the gate runs match the published version.',
              )}
        </span>
      ) : (
        <ul className="stack-s" style={{ margin: 0, paddingLeft: '1.2em' }}>
          {lines.map((line) => (
            <li key={line} className="text-13" data-testid="operation-revision-diff-line">
              {line}
            </li>
          ))}
          {publishedDescription !== null ? (
            <li
              className="text-small text-3"
              style={{ listStyle: 'none', overflowWrap: 'anywhere' }}
              data-testid="operation-revision-diff-published-description"
            >
              {publishedDescription === ''
                ? t('已发布版本没有说明。', 'The published version has no description.')
                : t(
                    `已发布版本的说明：${publishedDescription}`,
                    `Published description: ${publishedDescription}`,
                  )}
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

function OperationDetailView({
  http,
  row,
  usage,
  statsStatus,
  workers,
  gatekeeperNames,
  gateSame,
  canPublish,
  canDeprecate,
  proposerOnly,
  canDiscard,
  canEditDescription,
  busy,
  credentialReview,
  absentReview,
  onPublish,
  onDeprecate,
  onDiscard,
  onEditDescription,
  onRewritten,
  rewrittenFrom,
  liveVersion,
  publishedVersion,
}: {
  readonly http: CapabilityCaller;
  readonly row: OperationCatalogRow;
  readonly usage: OperationStatsRow | undefined;
  readonly statsStatus: 'loading' | 'ready' | 'error';
  /** The published Workers that may act on this action's system; `null` while not read. */
  readonly workers: readonly SystemWorker[] | null;
  readonly gatekeeperNames: ReadonlyMap<string, string>;
  /** Gates whose name another one also has. */
  readonly gateSame: ReadonlySet<string>;
  readonly canPublish: boolean;
  readonly canDeprecate: boolean;
  /** D-24: Publish / Deprecate withheld on this row because the caller is proven not its proposer
   *  (nor the owner) — the reason shown in their place. */
  readonly proposerOnly: ProposerOnlyAction | null;
  /** Legacy 278: this caller may discard this draft (`discard_operation_draft` — its proposer or
   *  the owner, `mayActOnOwnOperation`). */
  readonly canDiscard: boolean;
  readonly canEditDescription: boolean;
  readonly busy: boolean;
  readonly credentialReview: PublishCredentialReview;
  /** S11 「门确认不存在」 B-a: the confirmation a draft declaring answers that mean "does not
   *  exist" needs before it is published. */
  readonly absentReview: AbsentAnswersReviewState;
  readonly onPublish: () => Promise<void>;
  readonly onDeprecate: () => Promise<void>;
  readonly onDiscard: (reason: string | undefined) => Promise<void>;
  readonly onEditDescription: () => void;
  /** Console G4: the held draft was rewritten from the gate's latest manifest — reload the list. */
  readonly onRewritten: () => void;
  /** UX acceptance of #567 P3: this draft was just rewritten here — the params it dropped, said
   *  until another row is opened (the draft is not a revision, so no diff block shows it). */
  readonly rewrittenFrom: readonly GateOwnedParamWire[] | null;
  /** Legacy 749: on a deprecated version, another version of the same Operation that is still
   *  published or a draft — the note says it is unaffected; without one, the name takes no new
   *  version. */
  readonly liveVersion?: OperationCatalogRow;
  /** Legacy 614: on a draft, the same Operation's published version, for its revision diff. */
  readonly publishedVersion?: OperationCatalogRow;
}) {
  const t = useT();
  const key = catalogOperationKey(row);
  const firstPublishFields = governanceFieldsOf(row);
  // Which confirm Publish asks for is `PublishConfirm`'s call (the credentials seat reviews it).
  const publishConfirm = operationPublishConfirm(row);
  // Console G4 (legacy 219): publishing a definition with a gate-owned param is refused by the
  // kernel (400 gate_owned_params), so the button is not offered as if it would work.
  const gateOwned = row.gateOwnedParams ?? [];
  const heldBack = row.status === 'draft' && gateOwned.length > 0;
  // Legacy 278: the exact version is what the kernel discards, so a row without one (an older
  // kernel) is not offered it.
  const offersDiscard =
    canDiscard &&
    row.status === 'draft' &&
    row.version !== undefined &&
    row.draftDigest !== undefined;
  // Publish waits on both questions: suspected credentials, and the answers meaning "not there".
  const publishBlocked = credentialReview.blocked || absentReview.blocked;
  const observe = row.mode === 'observe';
  const governed: KeyValueItem[] = [
    {
      key: 'approval',
      label: t('审批', 'Approval'),
      value: <span data-testid="catalog-detail-approval">{approvalText(row, t)}</span>,
    },
  ];
  // S11 GO12: what an execute call queues with — the same instance, or every call of the system —
  // so a reviewer sees whether publishing it lets calls on other instances run past each other.
  if (row.mode === 'execute') {
    governed.push({
      key: 'queueScope',
      label: t('排队', 'Queue'),
      value: (
        <span data-testid="catalog-detail-queue-scope">
          {operationQueueScopeText(row.target, t)}
        </span>
      ),
    });
  }
  // S11 「门确认不存在」 A: which of the target's answers mean "not there" — the gate then
  // answers the observation as absent, so a reviewer sees it before publishing.
  if (row.absentAnswers) {
    governed.push({
      key: 'absentAnswers',
      label: t('查不到时', 'When not there'),
      value: (
        <span className="stack-s">
          <span data-testid="catalog-detail-absent-answers">
            {absentAnswersText(row.absentAnswers, t)}
          </span>
          {/* S11 「门确认不存在」 B-a: who confirmed it when this version was published. */}
          <AbsentAnswersReviewedLine http={http} row={row} />
        </span>
      ),
    });
  }
  // Legacy 597: for a proposal whose it is, then who wrote this version — the gate's own manifest
  // is nobody's draft, so it names no proposer.
  const written: KeyValueItem[] = [];
  if (row.proposedBy !== undefined && row.origin !== undefined && row.origin !== 'import') {
    written.push(proposerItem(http, row.proposedBy, t, 'operation-detail-proposer'));
  }
  const originItem = operationOriginItem(row.origin, row.status, t);
  if (originItem !== null) written.push(originItem);
  const isDraft = row.status === 'draft';

  return (
    <div className="catalog-detail" data-testid="operation-detail" data-operation-key={key}>
      <CatalogDetailHead
        marks={
          <>
            {row.mode ? <StatusChip machine="operationMode" status={row.mode} size="s" /> : null}
            {row.blastRadius ? (
              <StatusChip machine="blastRadius" status={row.blastRadius} size="s" />
            ) : null}
          </>
        }
        // Legacy 750: which version this is — after a refused deprecate (`version_changed`) the
        // detail shows the newer one, and its head says so.
        version={row.version}
        status={row.status}
        versionTestId="operation-detail-version"
        tools={
          <>
            {canEditDescription ? (
              <Button
                variant="secondary"
                size="s"
                onClick={onEditDescription}
                data-testid={`operation-edit-description-${key}`}
              >
                {t('编辑描述', 'Edit description')}
              </Button>
            ) : null}
            {canDeprecate && row.status === 'published' ? (
              <DeprecateConfirm
                busy={busy}
                target={actionKindTagText(row.name)}
                impact={
                  usage
                    ? [
                        t(`${usage.calls} 次调用`, `${usage.calls} calls in the trailing window`),
                        t(`${usage.approved} 次批准`, `${usage.approved} approved`),
                      ]
                    : undefined
                }
                // Legacy 749: a fully deprecated Operation takes no new version — proposing or
                // importing the same name is refused (manifest.ts `proposeOperation` / `importManifest`).
                description={t(
                  '弃用后 Agent 不能再调用它；已发生的调用与审计不受影响。弃用不能撤销：除非它已有一份待发布的草稿，弃用后同名的提议和导入都会被拒绝，不能再开新版本。',
                  'Once deprecated, agents can no longer call it; past calls and the audit trail are unaffected. It cannot be undone: unless a draft of it is waiting to be published, proposing or importing the same name is refused afterwards, so no new version can be opened.',
                )}
                onConfirm={onDeprecate}
                testId={`operation-deprecate-confirm-${key}`}
              />
            ) : null}
          </>
        }
        title={
          <h2
            tabIndex={-1}
            className="catalog-detail-title wrap-anywhere"
            title={actionKindRaw(row.name)}
          >
            {actionKindLabel(row.name)}
          </h2>
        }
        line={
          <>
            <span className="mono">{actionKindTagText(row.name)}</span>
            {' · '}
            <RouteLink
              href={hrefs.gatekeeper(row.gatekeeperId)}
              className="link-inline"
              testId="operation-detail-system"
            >
              {nameOf(gatekeeperNames, row.gatekeeperId) ?? shortId(row.gatekeeperId)}
            </RouteLink>
            <SameNameId id={row.gatekeeperId} same={gateSame} />
          </>
        }
      />
      {row.status === 'deprecated' ? (
        // Legacy 501: no button brings a deprecated version back — the detail says what does.
        // Legacy 749: what is true of the name — another version still live, or none, and then a
        // proposal or import of the same name is refused (manifest.ts `proposeOperation` /
        // `importManifest`), so it does not come back as a new version. Legacy 753: the live
        // version is a link to its detail.
        <Notice testId="operation-deprecated-note">
          {liveVersion ? (
            liveVersion.version !== undefined ? (
              <>
                {t(
                  '这个版本已弃用，Agent 不能再调用它；弃用不能撤销。这个 Operation 的 ',
                  "This version is deprecated: agents can no longer call it, and it cannot be undone. This Operation's ",
                )}
                <a
                  href={hrefs.catalog('operations', catalogOperationKey(liveVersion))}
                  className="link-inline"
                  data-testid="operation-deprecated-live-link"
                >
                  v{liveVersion.version}
                </a>
                {liveVersion.status === 'draft'
                  ? t('（草稿）不受影响。', ' (a draft) is not affected.')
                  : t('（已发布）不受影响。', ' (published) is not affected.')}
              </>
            ) : (
              t(
                '这个版本已弃用，Agent 不能再调用它；弃用不能撤销。这个 Operation 还有未弃用的版本，不受影响。',
                'This version is deprecated: agents can no longer call it, and it cannot be undone. This Operation has a version that is not deprecated, which is not affected.',
              )
            )
          ) : (
            t(
              '这个版本已弃用，Agent 不能再调用它；弃用不能撤销。这个 Operation 的版本都已弃用，同名的提议和导入都会被拒绝，不能再开新版本。',
              'This version is deprecated: agents can no longer call it, and it cannot be undone. Every version of this Operation is deprecated, and proposing or importing the same name is refused, so no new version can be opened.',
            )
          )}
        </Notice>
      ) : null}
      {row.status === 'draft' && row.governanceChange ? (
        <RevisionDiff row={row} published={publishedVersion} />
      ) : null}
      <CatalogSection title={t('做什么', 'What it does')}>
        {row.description && row.description.trim().length > 0 ? (
          <>
            <p className="catalog-detail-text" data-testid="operation-detail-description">
              {row.description}
            </p>
            <RedactedNote value={row.description} testId="catalog-detail-description-redacted" />
          </>
        ) : (
          <p className="catalog-detail-text text-3" data-testid="operation-detail-description">
            {t('未填写描述', 'No description yet')}
          </p>
        )}
      </CatalogSection>
      <CatalogSection title={t('怎么管', 'How it is governed')}>
        {/* Who wrote a draft is part of what whoever publishes it weighs; for a version past that
            it is a technical detail. */}
        <CatalogFacts items={isDraft ? [...governed, ...written] : governed} />
      </CatalogSection>
      {row.params !== undefined ? (
        <CatalogSection title={t('参数', 'Parameters')}>
          <OperationParams params={row.params} />
        </CatalogSection>
      ) : null}
      <CatalogSection title={t('谁在用', 'Who uses it')}>
        <OperationUsage
          observe={observe}
          workers={row.status === 'published' ? workers : null}
          usage={usage}
          statsStatus={statsStatus}
        />
      </CatalogSection>
      {!isDraft && written.length > 0 ? (
        <CatalogFold
          title={t('技术细节：谁写的这一版', 'Technical details: who wrote this version')}
          testId="operation-detail-technical"
        >
          <CatalogFacts items={written} />
        </CatalogFold>
      ) : null}
      {rewrittenFrom !== null && gateOwned.length === 0 ? (
        <Notice testId="operation-rewritten">
          {t(
            `已按门的最新清单重写这份草稿：去掉了只能由门自己设置的参数 ${gateOwnedParamsText(rewrittenFrom, t)}。核对后可以发布。`,
            `Rewritten from the gate’s latest manifest: the params only the gate sets are gone (${gateOwnedParamsText(rewrittenFrom, t)}). Check it, then publish.`,
          )}
        </Notice>
      ) : null}
      {gateOwned.length > 0 && row.status !== 'deprecated' ? (
        <GateOwnedParamsNotice
          http={http}
          gatekeeperId={row.gatekeeperId}
          name={row.name}
          status={row.status}
          params={gateOwned}
          origin={row.origin}
          canDiscard={offersDiscard}
          gateDisplayName={nameOf(gatekeeperNames, row.gatekeeperId) ?? row.gatekeeperId}
          onRewritten={onRewritten}
        />
      ) : null}
      {canPublish && row.status === 'draft' && !heldBack ? (
        <>
          <PublishCredentialSlot
            review={credentialReview}
            busy={busy}
            fieldNames={reviewFieldNames('operation', t)}
          />
          <AbsentAnswersReviewSlot review={absentReview} busy={busy} />
        </>
      ) : null}
      <div className="row-wrap">
        {heldBack ? null : canPublish &&
          row.status === 'draft' &&
          row.governanceChange !== undefined &&
          publishConfirm === 'governance' ? (
          <PublishGovernanceConfirm
            row={row}
            change={row.governanceChange}
            busy={busy}
            blocked={publishBlocked}
            onConfirm={onPublish}
            testId={`operation-publish-confirm-${key}`}
          />
        ) : canPublish &&
          row.status === 'draft' &&
          firstPublishFields !== null &&
          publishConfirm === 'first' ? (
          <PublishFirstVersionConfirm
            row={row}
            fields={firstPublishFields}
            busy={busy}
            blocked={publishBlocked}
            onConfirm={onPublish}
            testId={`operation-publish-first-confirm-${key}`}
          />
        ) : canPublish && row.status === 'draft' ? (
          <Button
            variant="primary"
            size="s"
            disabled={busy || credentialReview.blocked || absentReview.blocked}
            aria-busy={busy || undefined}
            onClick={() => void onPublish()}
          >
            {t('发布', 'Publish')}
          </Button>
        ) : proposerOnly !== null && !heldBack ? (
          <ProposerOnlyHint action={proposerOnly} />
        ) : null}
        {offersDiscard ? (
          <DiscardDraftConfirm
            busy={busy}
            target={
              row.version !== undefined
                ? `${actionKindTagText(row.name)} v${row.version}`
                : actionKindTagText(row.name)
            }
            description={t(
              '这份草稿会移出能力目录，不会被调用。它不会被删除：谁提议的、谁丢弃的、为什么，都留在审计里。之后再导入或提议这个 Operation，会作为新版本出现。',
              'This draft leaves the catalog and is never called. It is not deleted: who proposed it, who discarded it and why stay in the audit log. If this Operation is imported or proposed again, it comes back as a new version.',
            )}
            onConfirm={onDiscard}
            testId={`operation-discard-confirm-${key}`}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * STATUS leftover 123 (D-24): `update_operation_description` is `minRole: 'builder'`, and only the
 * Operation's proposer or the owner may edit it — its description reaches every agent's tool list.
 * Legacy 278: `discard_operation_draft` takes the same rule on the draft, so it shares this check.
 * Offered only where it can succeed: the owner; a builder on a row they proposed. A caller proven
 * below the builder floor (a known member / operator / auditor, or an inferred member) is never
 * offered it. Unknown either side (role or proposer not loaded, an older kernel) keeps the action,
 * as `isOwnDraftOrUnknown` does — the kernel refuses it anyway.
 */
function mayActOnOwnOperation(
  row: Pick<OperationCatalogRow, 'proposedBy'>,
  role: WorkspaceRole,
  callerPrincipalId: string | null,
): boolean {
  if (role.kind === 'inferred') return !isProvenMember(role);
  if (role.role === 'owner') return true;
  if (role.role !== 'builder') return false;
  return isOwnDraftOrUnknown(row, callerPrincipalId);
}

/** S8 W3-K1 (leftover 81): the bound `update_operation_description`'s own `paramsSchema` enforces
 *  (`packages/shared/src/capabilities.ts`) — mirrored here only so the textarea can stop the owner
 *  before a doomed round trip, not as the source of truth. */
const OPERATION_DESCRIPTION_MAX_LENGTH = 2000;

/**
 * components/CatalogPage OperationsTab: Operations have no console "propose" flow (they arrive
 * from a connected system's published manifest or the onboarding wizard, `CatalogPage`'s own doc
 * comment) — no editor, no `NEW_ITEM_ID` state, `itemId` only ever names an existing row
 * (`operationKey`). Selecting one shows a read-only detail (`OperationDetailView`) with the same
 * Publish / Deprecate / Edit description actions the row used to carry inline.
 */
export function OperationsTab({
  http,
  itemId,
  onSelectItem,
  onCount,
  workersOn,
}: CatalogTabProps & {
  /** The published Workers that may act on a system, from what the page read; `null` before that. */
  readonly workersOn?: (gatekeeperId: string) => readonly SystemWorker[] | null;
}) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const operations = useCapabilityList<OperationCatalogRow>(http, 'list_operations');
  // Own capability call, own degrade path — a `get_operation_stats` failure (not deployed yet, a
  // transient error, whatever) never blocks the Operations list itself; a row simply renders "—"
  // for its usage columns when no matching stats entry comes back (see `statsFor` below).
  const stats = useCapabilityList<OperationStatsRow>(http, 'get_operation_stats');
  // Review #501 on #571 ②: two gates of one connector can carry the same display name too, so the
  // list's gate label takes #561's same-name short id (the directory's own `same`).
  const gatekeeperDirectory = useGatekeeperDirectory(http);
  const gatekeeperNames = gatekeeperDirectory.names;
  const gateSame = gatekeeperDirectory.same;
  const [rewritten, setRewritten] = useState<{
    readonly key: string;
    readonly params: readonly GateOwnedParamWire[];
  } | null>(null);
  const { role, principalId } = useWorkspaceIdentity(http);
  const [busy, setBusy] = useState<string | null>(null);
  // S8 W3-K1 (leftover 81): the "编辑描述" dialog — one instance shared across rows, controlled by
  // which row (if any) is being edited, same "single shared surface, not one-per-row" convention
  // `GrantGateDrawer`/`Confirm` already use elsewhere in this codebase. Not tied to the URL (an
  // inline overlay on top of whichever row is selected, not a selection of its own).
  const [editingRow, setEditingRow] = useState<OperationCatalogRow | null>(null);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [savingDescription, setSavingDescription] = useState(false);
  const [descriptionError, setDescriptionError] = useState<unknown | null>(null);
  const descriptionFieldId = useId();
  const descriptionBoxRef = useRef<HTMLTextAreaElement>(null);

  const rows = operations.state.status === 'ready' ? operations.state.data.items : [];
  useReportCount(onCount, listedCount(operations.state));
  useCatalogTabFocusFallback(
    operations.state.status === 'ready' ? listedKey(itemId, rows, catalogOperationKey) : null,
  );
  const versioned = identitiesListedTwice(rows);

  const selected = itemId
    ? (rows.find((row) => catalogOperationKey(row) === itemId) ?? sameOperationAs(rows, itemId))
    : undefined;
  // Design review P2-16: narrow a long list on the rows already read, and show it a page at a
  // time. A row opened from a link past the page still shows: the page grows to reach it.
  const [filter, setFilterState] = useState<OperationFilter>(ANY_OPERATION);
  const [pageSize, setPageSize] = useState(OPERATION_PAGE);
  const setFilter = (next: OperationFilter) => {
    setFilterState(next);
    setPageSize(OPERATION_PAGE);
  };
  const matched = rows.filter((row) => matchesOperation(row, filter, actionKindTagText));
  const selectedAt = selected === undefined ? -1 : matched.indexOf(selected);
  const shownCount = Math.max(pageSize, selectedAt + 1);
  const shown = matched.slice(0, shownCount);
  // Legacy 174: the question is about one draft's content (catalog/PublishConfirm).
  const credentialReview = useOperationPublishReview(itemId, selected);
  // S11 「门确认不存在」 B-a: same keying — a confirmation is for the draft content shown.
  const absentReview = useAbsentAnswersReview(operationDraftKey(itemId, selected), selected);

  function refresh(): void {
    invalidateCapability(http, 'list_operations');
    void operations.reload();
    announceReadinessChange(http);
  }

  function statsFor(row: OperationCatalogRow): OperationStatsRow | undefined {
    if (stats.state.status !== 'ready') return undefined;
    const key = operationStatsKey({ gatekeeperId: row.gatekeeperId, operationName: row.name });
    return stats.state.data.items.find((item) => operationStatsKey(item) === key);
  }

  async function act(
    row: OperationCatalogRow,
    action: 'publish_operation' | 'deprecate_operation',
  ) {
    const key = catalogOperationKey(row);
    setBusy(key);
    try {
      const result = await http.call<Partial<OperationDeprecateResultWire> | undefined>(action, {
        gatekeeperId: row.gatekeeperId,
        name: row.name,
        // The credential confirmation and (review #493 on #583) the draft this detail shows.
        ...(action === 'publish_operation' ? operationPublishParams(row, credentialReview) : {}),
        ...(action === 'publish_operation' ? absentReview.params() : {}),
        // Legacy 423 (review #493 on #1223): the version this detail shows — when another one was
        // published since, the kernel refuses `version_changed` and deprecates nothing.
        ...(action === 'deprecate_operation' && row.version !== undefined
          ? { version: row.version }
          : {}),
      });
      // Legacy 423: the result names the version the kernel deprecated.
      const deprecatedVersion =
        action === 'deprecate_operation' ? (result?.version ?? row.version) : undefined;
      const shown = actionKindTagToastText(row.name);
      const deprecatedTitle =
        deprecatedVersion === undefined
          ? t(`${shown} 已弃用`, `${shown} deprecated`)
          : t(`${shown} 已弃用 v${deprecatedVersion}`, `${shown} v${deprecatedVersion} deprecated`);
      toast.push({
        tone: 'ok',
        title:
          action === 'publish_operation'
            ? row.version !== undefined
              ? t(`${shown} 已发布 v${row.version}`, `${shown} v${row.version} published`)
              : t(`${shown} 已发布`, `${shown} published`)
            : deprecatedTitle,
      });
      // A published revision draft is no longer `@draft` (UX acceptance of #538: the detail read
      // 「未找到」 after publishing) — follow it to the version now in effect.
      if (action === 'publish_operation' && key !== operationKey(row) && itemId === key) {
        onSelectItem(operationKey(row));
      }
      // Likewise a deprecated version is keyed by its version from now on (UX acceptance of #776:
      // the detail read 「未找到」 after deprecating) — follow it there.
      if (action === 'deprecate_operation' && itemId === key && deprecatedVersion !== undefined) {
        onSelectItem(`${operationKey(row)}@v${deprecatedVersion}`);
      }
      refresh();
    } catch (err) {
      // The kernel's credential question — answered next to Publish, not as a failure toast.
      if (action === 'publish_operation' && credentialReview.capture(err)) return;
      // S11 「门确认不存在」 B-a: the kernel's question about declared "not there" answers, likewise.
      if (action === 'publish_operation' && absentReview.capture(err)) return;
      if (isForbiddenError(err)) permissions.markDenied(action);
      // The toast says it was reloaded: show what is there now — for a deprecate refused
      // `version_changed`, the version published since (legacy 423).
      if (isDraftChangedError(err) || isVersionChangedError(err)) refresh();
      // C14: carry the kernel's own text — the generic title alone dropped the actual reason.
      toast.push({
        tone: 'danger',
        // UX acceptance of #592 (P3-1): say which action failed.
        title:
          action === 'publish_operation'
            ? t(
                `无法发布 ${actionKindTagToastText(row.name)}`,
                `Could not publish ${actionKindTagToastText(row.name)}`,
              )
            : t(
                `无法弃用 ${actionKindTagToastText(row.name)}`,
                `Could not deprecate ${actionKindTagToastText(row.name)}`,
              ),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  // Legacy 278: `discard_operation_draft{gatekeeperId, name, version, draftDigest}` — the version
  // and content shown. A draft revised in place since (same version) is refused `draft_changed`
  // (review #493 on #583); the catalog then reloads it.
  async function discardOperation(row: OperationCatalogRow, reason?: string): Promise<void> {
    if (row.version === undefined || row.draftDigest === undefined) return;
    setBusy(catalogOperationKey(row));
    try {
      await http.call('discard_operation_draft', {
        gatekeeperId: row.gatekeeperId,
        name: row.name,
        version: row.version,
        draftDigest: row.draftDigest,
        ...(reason !== undefined ? { reason } : {}),
      });
      toast.push({
        tone: 'ok',
        title: t(
          `${actionKindTagToastText(row.name)} v${row.version} 已丢弃`,
          `${actionKindTagToastText(row.name)} v${row.version} discarded`,
        ),
      });
      onSelectItem(null);
      refresh();
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('discard_operation_draft');
      if (isDraftChangedError(err)) refresh();
      toast.push({
        tone: 'danger',
        title: t('无法丢弃该草稿', 'Could not discard this draft'),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  function openDescriptionEditor(row: OperationCatalogRow): void {
    setEditingRow(row);
    setDescriptionDraft(row.description ?? '');
    setDescriptionError(null);
  }

  function closeDescriptionEditor(): void {
    setEditingRow(null);
    setDescriptionError(null);
  }

  async function saveDescription(): Promise<void> {
    if (!editingRow) return;
    setSavingDescription(true);
    setDescriptionError(null);
    try {
      await http.call('update_operation_description', {
        gatekeeperId: editingRow.gatekeeperId,
        name: editingRow.name,
        description: descriptionDraft,
      });
      toast.push({
        tone: 'ok',
        title: t('描述已更新', 'Description updated'),
        description: actionKindTagToastText(editingRow.name),
      });
      setEditingRow(null);
      refresh();
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('update_operation_description');
      setDescriptionError(err);
      // The Save button was disabled while it ran, which dropped focus to the page: put it back on
      // the box the error is about.
      descriptionBoxRef.current?.focus();
    } finally {
      setSavingDescription(false);
    }
  }

  const filterBar =
    rows.length > 0 ? (
      <OperationFilterBar
        rows={rows}
        value={filter}
        onChange={setFilter}
        gateLabel={(id) => {
          // Legacy 1023 (#1669): as the rows below name a gate — the short id while the name is
          // not read, and the short id beside a name two gates share.
          const name = nameOf(gatekeeperNames, id);
          return name === null ? shortId(id) : withSameNameId(name, id, gateSame);
        }}
        matched={matched.length}
      />
    ) : null;

  const list =
    operations.state.status !== 'ready' ? (
      <DegradedList
        status={operations.state.status === 'loading' ? 'loading' : 'error'}
        error={operations.state.status === 'error' ? operations.state.error : undefined}
        reload={() => void operations.reload()}
        what={t('动作', 'actions')}
      />
    ) : rows.length === 0 ? (
      <EmptyState
        title={t('还没有动作', 'No actions yet')}
        body={t(
          '动作来自已接入系统发布的清单，或接入向导的提议。',
          "Actions come from a connected system's published manifest, or the onboarding wizard's proposals.",
        )}
        testId="catalog-empty"
      />
    ) : (
      <>
        {matched.length === 0 ? (
          <EmptyState
            title={t('没有符合筛选的动作', 'No actions match these filters')}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setFilter(ANY_OPERATION);
                  // The button goes away with the filters it cleared: back to the search box, as
                  // the bar's own 「重置」 does.
                  document
                    .querySelector<HTMLElement>('[data-testid="operation-filter-search"]')
                    ?.focus();
                }}
              >
                {t('重置', 'Reset')}
              </Button>
            }
            testId="catalog-filter-empty"
          />
        ) : (
          <List ariaLabel="Operations" testId="catalog-list" className={CATALOG_LIST}>
            {shown.map((row) => {
              const key = catalogOperationKey(row);
              return (
                <CatalogRow
                  key={key}
                  testId="catalog-row"
                  selected={row === selected}
                  onSelect={() => onSelectItem(key)}
                  name={<span title={actionKindRaw(row.name)}>{actionKindLabel(row.name)}</span>}
                  status={row.status}
                  mark={
                    <>
                      <AgentDraftMark origin={row.origin} status={row.status} />
                      {row.mode ? (
                        <StatusChip machine="operationMode" status={row.mode} size="s" />
                      ) : null}
                    </>
                  }
                  line={
                    <>
                      <span className="mono">{actionKindTagText(row.name)}</span>
                      {/* UX acceptance of #571 P3-2: two versions of one action read alike. */}
                      {versioned.has(operationKey(row)) && row.version !== undefined ? (
                        <span className="catalog-row-where">
                          {' · '}
                          <span data-testid={`catalog-row-version-${key}`}>v{row.version}</span>
                        </span>
                      ) : null}
                      <span className="catalog-row-where">
                        {' · '}
                        <span data-testid={`catalog-row-gate-${key}`}>
                          {nameOf(gatekeeperNames, row.gatekeeperId) ?? shortId(row.gatekeeperId)}
                          <SameNameId id={row.gatekeeperId} same={gateSame} />
                        </span>
                      </span>
                    </>
                  }
                />
              );
            })}
          </List>
        )}
        <ShowMoreRows
          shown={shown.length}
          total={matched.length}
          onMore={() => setPageSize(shown.length + OPERATION_PAGE)}
        />
      </>
    );

  // D-24: a revision draft's publish also deprecates the version in effect — that row's
  // proposer counts too.
  const selectedLive =
    selected?.status === 'draft'
      ? rows.find(
          (row) => row.status === 'published' && operationKey(row) === operationKey(selected),
        )
      : undefined;
  // Legacy 749: on a deprecated version, the same Operation's version still published (or else a
  // draft of it) — the note says it is unaffected.
  const selectedStillLive =
    selected?.status === 'deprecated'
      ? (rows.find(
          (row) => row.status === 'published' && operationKey(row) === operationKey(selected),
        ) ??
        rows.find((row) => row.status === 'draft' && operationKey(row) === operationKey(selected)))
      : undefined;
  // Legacy 614: a draft's published version, for what its revision diff compares by itself.
  const selectedPublished =
    selected?.status === 'draft'
      ? rows.find(
          (row) => row.status === 'published' && operationKey(row) === operationKey(selected),
        )
      : undefined;
  const proposerOnly = selected
    ? proposerOnlyFor(
        selected,
        role,
        principalId,
        {
          publish: can('publish_operation') !== false,
          deprecate: can('deprecate_operation') !== false,
        },
        selectedLive,
      )
    : null;

  const detailContent = selected ? (
    <OperationDetailView
      http={http}
      row={selected}
      usage={statsFor(selected)}
      statsStatus={stats.state.status}
      workers={workersOn?.(selected.gatekeeperId) ?? null}
      gatekeeperNames={gatekeeperNames}
      gateSame={gateSame}
      canPublish={can('publish_operation') !== false && proposerOnly === null}
      canDeprecate={can('deprecate_operation') !== false && proposerOnly === null}
      proposerOnly={proposerOnly}
      canEditDescription={
        can('update_operation_description') !== false &&
        mayActOnOwnOperation(selected, role, principalId)
      }
      canDiscard={
        can('discard_operation_draft') !== false &&
        mayActOnOwnOperation(selected, role, principalId)
      }
      busy={busy === catalogOperationKey(selected)}
      credentialReview={credentialReview}
      absentReview={absentReview}
      onPublish={() => act(selected, 'publish_operation')}
      onDeprecate={() => act(selected, 'deprecate_operation')}
      onDiscard={(reason) => discardOperation(selected, reason)}
      onEditDescription={() => openDescriptionEditor(selected)}
      onRewritten={() => {
        setRewritten({
          key: catalogOperationKey(selected),
          params: selected.gateOwnedParams ?? [],
        });
        void operations.reload();
      }}
      rewrittenFrom={
        rewritten !== null && rewritten.key === catalogOperationKey(selected)
          ? rewritten.params
          : null
      }
      liveVersion={selectedStillLive}
      publishedVersion={selectedPublished}
    />
  ) : (
    <SelectionPlaceholder
      itemId={itemId}
      ready={operations.state.status === 'ready'}
      emptyTitle={t('选择左侧一个动作，查看详情', 'Select an action on the left to see its detail')}
    />
  );

  return (
    <>
      <MasterDetail
        filters={filterBar}
        autoSelect={{
          firstId: shown[0] ? catalogOperationKey(shown[0]) : undefined,
          selectedId: itemId,
          select: onSelectItem,
          filter: { key: JSON.stringify(filter), answered: true },
        }}
        list={list}
        detail={
          nothingToPick(operations.state.status, matched.length, itemId) ? null : detailContent
        }
        open={itemId !== undefined}
        onClose={() => onSelectItem(null)}
        sheetTitle={t('动作详情', 'Action detail')}
        detailTestId="catalog-detail"
        closeFocusFallback={catalogSectionTab}
      />
      <Dialog
        open={editingRow !== null}
        onOpenChange={(open) => {
          if (!open) closeDescriptionEditor();
        }}
      >
        <DialogContent data-testid="operation-description-dialog">
          <DialogHeader>
            <DialogTitle>{t('编辑描述', 'Edit description')}</DialogTitle>
            <DialogDescription className="mono">
              {editingRow ? actionKindTagText(editingRow.name) : null}
            </DialogDescription>
          </DialogHeader>
          {/* Legacy 420: the box opens on the description as every read shows it, so a masked
              value is never filled back in. */}
          {showsRedaction(editingRow?.description) ? (
            <Notice tone="warn" testId="operation-description-redacted">
              {t(
                '当前描述里的 [redacted] 遮住了看起来像密码、令牌或密钥的内容，原文不会填回来。保存前请把这一段重新写成不带凭据的说明；还留着 [redacted] 的描述保存不了。',
                'Each [redacted] in the current description hides something that looked like a password, token or key, and the original is not filled back in. Write that part again without the credential before saving; a description that still holds [redacted] cannot be saved.',
              )}
            </Notice>
          ) : null}
          <Field
            id={descriptionFieldId}
            label={t('描述', 'Description')}
            hint={t(
              '说明这个 Operation 做什么——会用于自然语言检索与在目录 / 审批卡片里展示。',
              "What this Operation does — used for natural-language search and shown wherever it's listed.",
            )}
            error={
              descriptionError !== null
                ? errorToastText(descriptionError, t, {
                    // Legacy 420: said in the field's own terms — every agent reads it.
                    credentials_in_text: t(
                      '描述里看起来带了凭据（token、key 或密码的值，或 Bearer、Authorization、name=value 这类写法），已拒绝，什么也没保存。描述只写这个 Operation 做什么，每个能用它的 agent 都会读到；凭据交给门保管。',
                      'The description looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so it was refused and nothing was saved. Say what this Operation does: every agent that can use it reads this. The credential belongs to the gate.',
                    ),
                    redacted_text_submitted: t(
                      '没有保存：描述里还留着 [redacted]。把这一段重新写成不带凭据的说明再保存。',
                      'Not saved: the description still holds [redacted]. Write that part again without the credential, then save.',
                    ),
                  })
                : undefined
            }
          >
            <Textarea
              ref={descriptionBoxRef}
              id={descriptionFieldId}
              aria-label={t('描述', 'Description')}
              value={descriptionDraft}
              onChange={(event) => setDescriptionDraft(event.target.value)}
              minRows={4}
              maxLength={OPERATION_DESCRIPTION_MAX_LENGTH}
              invalid={descriptionError !== null}
              aria-describedby={describedBy(descriptionFieldId, true, descriptionError !== null)}
              data-testid="operation-description-textarea"
              // One field, no <form>: still unsaved work the dialog asks about (legacy 497 rule).
              data-discard-guard
            />
          </Field>
          <DialogFooter>
            {/* ux-lint-allow-disabled: one field — the description box is empty. */}
            <Button
              variant="primary"
              size="s"
              disabled={savingDescription || descriptionDraft.trim().length === 0}
              aria-busy={savingDescription || undefined}
              onClick={() => void saveDescription()}
              data-testid="operation-description-save"
            >
              {t('保存', 'Save')}
            </Button>
            <GuardedCancelButton
              variant="ghost"
              size="s"
              disabled={savingDescription}
              onCancel={closeDescriptionEditor}
            >
              {t('取消', 'Cancel')}
            </GuardedCancelButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// -------------------------------------------------------------------------------------------
// Skills
// -------------------------------------------------------------------------------------------
