import { type ReactNode, useEffect, useRef, useState } from 'react';
import { invalidateCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type PublishCredentialReview, reviewFieldNames } from '../../lib/credential-review.js';
import {
  errorToast,
  isDraftChangedError,
  isForbiddenError,
  isVersionChangedError,
} from '../../lib/errors.js';
import type { ProcedureRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { procedureTemplateProblemText } from '../../lib/procedure-template.js';
import type { ProposerOnlyAction } from '../../lib/publish-authority.js';
import {
  type StepReferenceRefusal,
  stepReferenceReasonText,
  stepReferenceRefusalOf,
  stepReferenceText,
} from '../../lib/step-reference.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import type { KeyValueItem } from '../kit/key-value.js';
import { List } from '../kit/list-row.js';
import { MasterDetail, nothingToPick } from '../kit/master-detail.js';
import { RefChip } from '../kit/ref-chip.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not `kit/toast`'s
// own, separate context), so `kit/toast`'s hook would make this page's publish/deprecate/discard
// toasts a silent no-op (same reason `ApprovalQueuePage.tsx`/`TasksPage.tsx` keep it).
import { useToast } from '../ui/Toast.js';
import {
  CATALOG_LIST,
  CatalogDetailHead,
  CatalogRow,
  CatalogSection,
  CatalogWrittenBy,
} from './CatalogLayout.js';
import { DraftExpiryNote, type EditorState } from './CatalogShared.js';
import {
  type CatalogTabProps,
  DegradedList,
  DeprecateConfirm,
  DiscardDraftConfirm,
  DraftToolbar,
  FamilyVersionNote,
  NEW_ITEM_ID,
  ProposerOnlyHint,
  PublishableStepper,
  RejectDraftConfirm,
  SelectionPlaceholder,
  catalogSectionTab,
  familyVersionLine,
  isOwnDraftOrUnknown,
  listedCount,
  listedKey,
  offersReject,
  proposerItem,
  proposerOnlyFor,
  useCatalogTabFocusFallback,
  useCloseRetiredFamily,
  useReportCount,
} from './CatalogTabParts.js';
import { AgentDraftMark, draftOriginItem } from './DraftOrigin.js';
import { ProcedureEditorHost } from './ProcedureEditorHost.js';
import { ProcedureTemplateView } from './ProcedureTemplateView.js';
import { ProcedureUsageSection } from './ProcedureUsage.js';
import {
  PublishCredentialSlot,
  definitionVersionKey,
  procedurePublishParams,
  useDefinitionPublishReview,
} from './PublishConfirm.js';
import { RejectedDrafts } from './RejectedDrafts.js';
import { forgetEditorDraft, useEditorReopen } from './useEditorReopen.js';

/** UX acceptance of #722 (P2-1): the problems the kernel refused publishing a Procedure for, as a
 *  template (`publish_procedure`'s 400 `invalid_params`, `details.problems`), or `null` for any
 *  other failure. */
function procedureTemplateProblemsOf(err: unknown): readonly string[] | null {
  if (!(err instanceof HttpError) || err.code !== 'invalid_params') return null;
  const problems = err.details?.problems;
  if (!Array.isArray(problems) || problems.length === 0) return null;
  return problems.filter((problem): problem is string => typeof problem === 'string');
}

/** UX acceptance of #722 (P2-1): why publishing this draft was refused — the plan it makes does not
 *  pass — next to Publish, where the person is, focused when it appears; each problem as
 *  `lib/procedure-template` words it. The fix is a new draft (a draft's content never changes):
 *  from the family's version in use, or, when it has none, a copy — the ways out this page has. */
function PublishTemplateProblems({
  problems,
  inUseVersion,
}: {
  readonly problems: readonly string[];
  readonly inUseVersion: number | undefined;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus again on each new refusal.
  useEffect(() => {
    ref.current?.focus();
  }, [problems]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      className="field-error stack-s"
      data-testid="procedure-publish-problems"
    >
      <strong>
        {t(
          '这个流程生成不了目标的计划，所以没有发布。',
          'This Procedure does not make a goal plan that passes, so it was not published.',
        )}
      </strong>
      <span>
        {inUseVersion !== undefined
          ? t(
              `请丢弃这份草稿，再在已发布的 v${inUseVersion} 上用「编辑（新版本草稿）」，改好下面这些位置后发布：`,
              `Discard this draft, then use “Edit as new draft version” on published v${inUseVersion}, fix these places and publish it:`,
            )
          : t(
              '请「另存为新的流程」，改好下面这些位置后发布，再丢弃这份草稿：',
              'Use “Save as a new Procedure”, fix these places and publish it, then discard this draft:',
            )}
      </span>
      <ul className="stack-s">
        {problems.map((problem) => (
          <li key={problem}>{procedureTemplateProblemText(problem, t)}</li>
        ))}
      </ul>
    </div>
  );
}

/** Legacy 493: why publishing this draft was refused — a step whose Operation or Worker does not
 *  resolve — next to Publish, focused when it appears: the step by number, what it refers to (the
 *  Worker by name), and why. */
function PublishStepReferenceProblem({
  http,
  refusal,
  step,
}: {
  readonly http: CapabilityCaller;
  readonly refusal: StepReferenceRefusal;
  readonly step: unknown;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus again on each new refusal.
  useEffect(() => {
    ref.current?.focus();
  }, [refusal]);
  const workerId =
    step !== null &&
    typeof step === 'object' &&
    (step as { kind?: unknown }).kind === 'worker' &&
    typeof (step as { definitionId?: unknown }).definitionId === 'string'
      ? (step as { definitionId: string }).definitionId
      : undefined;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      className="field-error stack-s"
      data-testid="procedure-publish-step-reference"
    >
      <strong>
        {t(
          '这个流程有一步现在用不了，所以没有发布。',
          'A step of this Procedure cannot run now, so it was not published.',
        )}
      </strong>
      {workerId !== undefined && refusal.stepIndex !== null ? (
        <span className="row-wrap">
          <span>{t(`第 ${refusal.stepIndex + 1} 步：`, `Step ${refusal.stepIndex + 1}:`)}</span>
          <RefChip kind="workerDefinition" id={workerId} http={http} size="s" />
          <span>{stepReferenceReasonText(refusal, t)}</span>
        </span>
      ) : (
        <span>{stepReferenceText(refusal, t)}</span>
      )}
    </div>
  );
}

function ProcedureDetailView({
  http,
  row,
  canPropose,
  canPublish,
  canDeprecate,
  proposerOnly,
  canDiscard,
  canReject,
  busy,
  credentialReview,
  publishProblems,
  publishStepReference,
  versionNote,
  inUseVersion,
  focusTitle,
  onTitleFocused,
  onEditAsNewVersion,
  onSaveAsNew,
  onPublish,
  onDeprecate,
  onDiscard,
  onReject,
}: {
  readonly http: CapabilityCaller;
  readonly row: Omit<ProcedureRow, 'inUse'>;
  readonly canPropose: boolean;
  readonly canPublish: boolean;
  readonly canDeprecate: boolean;
  /** D-24: as `OperationDetailView`'s. */
  readonly proposerOnly: ProposerOnlyAction | null;
  readonly canDiscard: boolean;
  readonly busy: boolean;
  readonly credentialReview: PublishCredentialReview;
  /** Why the kernel refused the last publish of this version, as a template (UX acceptance of
   *  #722), or `null`. */
  readonly publishProblems: readonly string[] | null;
  /** Legacy 493: the step the kernel refused the last publish of this version for, or `null`. */
  readonly publishStepReference: StepReferenceRefusal | null;
  /** As `SkillDetailView`'s. */
  readonly versionNote: ReactNode;
  /** On a draft, the family's version in use (UX acceptance of #764, P3-2: a template problem is
   *  fixed on it, not by copying the draft into a new Procedure). */
  readonly inUseVersion: number | undefined;
  readonly focusTitle: boolean;
  readonly onTitleFocused: () => void;
  /** 「编辑（新版本草稿）」: the next version of this Procedure (published rows only). */
  readonly onEditAsNewVersion: () => void;
  /** 「另存为新的流程」: a copy proposed as a new Procedure. */
  readonly onSaveAsNew: () => void;
  readonly onPublish: () => Promise<void>;
  readonly onDeprecate: () => Promise<void>;
  readonly onDiscard: (reason: string | undefined) => Promise<void>;
  /** As `SkillDetailView`'s. */
  readonly canReject: boolean;
  readonly onReject: (reason: string) => Promise<void>;
}) {
  const t = useT();
  const titleRef = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request moves focus.
  useEffect(() => {
    if (!focusTitle) return;
    titleRef.current?.focus();
    onTitleFocused();
  }, [focusTitle]);
  return (
    <div className="catalog-detail" data-testid="procedure-detail" data-procedure-id={row.id}>
      <CatalogDetailHead
        version={row.version}
        status={row.status}
        // S11 W1a E2-0: as the Skill detail's — same id, next version; a draft only copies.
        tools={
          <>
            {' '}
            {canPropose && row.status === 'published' ? (
              <Button
                variant="secondary"
                size="s"
                onClick={onEditAsNewVersion}
                data-testid="catalog-edit-as-draft"
              >
                {t('编辑（新版本草稿）', 'Edit as new draft version')}
              </Button>
            ) : null}
            {canPropose && row.status !== 'draft' ? (
              <Button
                variant="ghost"
                size="s"
                onClick={onSaveAsNew}
                data-testid="catalog-save-as-new"
              >
                {t('另存为新的流程', 'Save as a new Procedure')}
              </Button>
            ) : null}
            {canDeprecate && row.status === 'published' ? (
              <DeprecateConfirm
                busy={busy}
                target={row.name}
                onConfirm={onDeprecate}
                testId={`procedure-deprecate-confirm-${row.id}`}
              />
            ) : null}
          </>
        }
        title={
          <h2 ref={titleRef} tabIndex={-1} className="catalog-detail-title wrap-anywhere">
            {row.name}
          </h2>
        }
        line={row.steps ? t(`${row.steps.length} 步`, `${row.steps.length} steps`) : undefined}
      />
      {row.status === 'draft' ? (
        <PublishableStepper status={row.status} testId="procedure-detail-stepper" />
      ) : null}

      {versionNote}

      <CatalogSection title={t('做什么', 'What it does')}>
        <p className="catalog-detail-text">{row.description}</p>
      </CatalogSection>

      <CatalogWrittenBy
        status={row.status}
        items={[
          ...(row.proposedBy
            ? [proposerItem(http, row.proposedBy, t, 'procedure-detail-proposer')]
            : []),
          ...[draftOriginItem(row.origin, row.status, t, 'procedure-detail-origin')].filter(
            (item): item is KeyValueItem => item !== null,
          ),
        ]}
        testId="procedure-detail-written"
      />

      {/* S11 GO5d-2: the steps as the goal plan made from them reads them; JSON one click away. */}
      <ProcedureTemplateView
        http={http}
        status={row.status}
        steps={row.steps ?? []}
        parameters={row.parameters}
        operations={row.operations}
        inUseVersion={inUseVersion}
      />

      {/* S11 W1a E2-2: the family's statistics — builders and up only (the section decides). */}
      <ProcedureUsageSection http={http} procedureId={row.id} />

      {canPublish && row.status === 'draft' ? (
        <PublishCredentialSlot
          review={credentialReview}
          busy={busy}
          fieldNames={reviewFieldNames('procedure', t)}
        />
      ) : null}
      {publishProblems && row.status === 'draft' ? (
        <PublishTemplateProblems problems={publishProblems} inUseVersion={inUseVersion} />
      ) : null}
      {publishStepReference && row.status === 'draft' ? (
        <PublishStepReferenceProblem
          http={http}
          refusal={publishStepReference}
          step={
            publishStepReference.stepIndex === null
              ? undefined
              : row.steps?.[publishStepReference.stepIndex]
          }
        />
      ) : null}
      <div className="row-wrap">
        {canPublish && row.status === 'draft' ? (
          <Button
            variant="primary"
            size="s"
            disabled={busy || credentialReview.blocked}
            aria-busy={busy || undefined}
            onClick={() => void onPublish()}
          >
            {t('发布', 'Publish')}
          </Button>
        ) : proposerOnly !== null ? (
          <ProposerOnlyHint action={proposerOnly} />
        ) : null}
        {canPropose && row.status === 'draft' ? (
          <Button variant="ghost" size="s" onClick={onSaveAsNew} data-testid="catalog-save-as-new">
            {t('另存为新的流程', 'Save as a new Procedure')}
          </Button>
        ) : null}
        {canDiscard && row.status === 'draft' ? (
          <DiscardDraftConfirm
            busy={busy}
            target={row.name}
            onConfirm={onDiscard}
            testId={`procedure-discard-confirm-${row.id}`}
          />
        ) : null}
        {canReject && row.status === 'draft' ? (
          <RejectDraftConfirm
            kind="procedure"
            busy={busy}
            target={`${row.name} v${row.version}`}
            inUseVersion={inUseVersion}
            onConfirm={onReject}
            testId={`procedure-reject-confirm-${row.id}`}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ProceduresTab({ http, itemId, onSelectItem, onCount }: CatalogTabProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const procedures = useCapabilityList<ProcedureRow>(http, 'list_procedures');
  const { role, principalId } = useWorkspaceIdentity(http);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState<ProcedureRow>>(null);
  // UX acceptance of #764 (P2-1, P3-1): as the Skills tab's.
  const [inUseOf, setInUseOf] = useState<string | null>(null);
  const [focusFamily, setFocusFamily] = useState<string | null>(null);
  // Legacy 491: as the Skills tab's.
  const [rejectionsRead, setRejectionsRead] = useState(0);
  // UX acceptance of #722 (P2-1): the last publish refusal as a template, by `id@version`.
  // Legacy 493: or a step whose Operation or Worker does not resolve (`invalid_step_reference`).
  const [publishRefusal, setPublishRefusal] = useState<{
    readonly version: string;
    readonly problems: readonly string[];
    readonly stepReference?: StepReferenceRefusal;
  } | null>(null);

  const rows = procedures.state.status === 'ready' ? procedures.state.data.items : [];
  useReportCount(onCount, listedCount(procedures.state));
  useCatalogTabFocusFallback(
    procedures.state.status === 'ready'
      ? listedKey(itemId, rows, (row: ProcedureRow) => row.id)
      : null,
  );
  const selected = itemId ? rows.find((row) => row.id === itemId) : undefined;
  const shown = selected?.inUse && inUseOf === selected.id ? selected.inUse : selected;
  const selectedVersion = definitionVersionKey(selected);
  const credentialReview = useDefinitionPublishReview(selected);
  const refusalShown =
    publishRefusal !== null && publishRefusal.version === selectedVersion ? publishRefusal : null;
  const publishProblems =
    refusalShown !== null && refusalShown.problems.length > 0 ? refusalShown.problems : null;
  const publishStepReference = refusalShown?.stepReference ?? null;
  const showEditor = editor !== null && itemId === NEW_ITEM_ID;
  // Legacy 662: the editor open when a session expired under it opens again after sign-in.
  useEditorReopen({
    principalId,
    tab: 'procedures',
    editorAddressed: itemId === NEW_ITEM_ID,
    editor,
    setEditor,
    rows: procedures.state.status === 'ready' ? rows : null,
    canPropose: can('propose_procedure'),
  });

  function refresh(): void {
    invalidateCapability(http, 'list_procedures');
    void procedures.reload();
    setRejectionsRead((n) => n + 1);
  }

  function openEditor(next: EditorState<ProcedureRow>): void {
    setEditor(next);
    onSelectItem(NEW_ITEM_ID);
  }

  function selectRow(id: string | null): void {
    setEditor(null);
    setInUseOf(null);
    onSelectItem(id);
  }

  const closeIfRetired = useCloseRetiredFamily(
    itemId,
    procedures.state.status === 'ready' && !procedures.state.refreshing,
    (id) => rows.some((row) => row.id === id),
    () => selectRow(null),
  );

  function closeEditor(): void {
    forgetEditorDraft(principalId, 'procedure', editor);
    setEditor(null);
    onSelectItem(null);
  }

  /** S11 W1a E2-0: a next version was refused because the family's latest version is still a
   *  draft (409 draft_pending) — reload the list (that draft may be newer than it) and show the
   *  family, whose row is now that draft, with focus on its title (UX acceptance of #764, P3-1). */
  function showFamily(id: string): void {
    setFocusFamily(id);
    selectRow(id);
    refresh();
  }

  /** UX acceptance of #764 (P2-1): between a pending draft and the version in use beside it. */
  function showInUse(id: string, inUse: boolean): void {
    setFocusFamily(id);
    setInUseOf(inUse ? id : null);
  }

  async function act(row: ProcedureRow, action: 'publish_procedure' | 'deprecate_procedure') {
    setBusy(row.id);
    try {
      await http.call(action, {
        procedureId: row.id,
        // Legacy 300 / review #493 on #764 (F1): the version and content this detail shows.
        ...(action === 'publish_procedure' ? procedurePublishParams(row, credentialReview) : {}),
      });
      toast.push({
        tone: 'ok',
        title: `${row.name} ${action === 'publish_procedure' ? t('已发布', 'published') : t('已弃用', 'deprecated')}`,
      });
      if (action === 'deprecate_procedure') closeIfRetired(row.id);
      setPublishRefusal(null);
      refresh();
    } catch (err) {
      // The kernel's credential question — answered next to Publish, not as a failure toast.
      if (action === 'publish_procedure' && credentialReview.capture(err)) return;
      // The plan it makes does not pass: listed next to Publish too (UX acceptance of #722).
      const problems = action === 'publish_procedure' ? procedureTemplateProblemsOf(err) : null;
      if (problems && problems.length > 0) {
        setPublishRefusal({ version: `${row.id}@${row.version}`, problems });
        return;
      }
      // Legacy 493: a step whose Operation or Worker does not resolve — said next to Publish, the
      // step and why, not as one sentence for every case.
      const stepReference = action === 'publish_procedure' ? stepReferenceRefusalOf(err) : null;
      if (stepReference !== null && stepReference.reason !== 'unresolved') {
        setPublishRefusal({ version: `${row.id}@${row.version}`, problems: [], stepReference });
        return;
      }
      if (isForbiddenError(err)) permissions.markDenied(action);
      // The toast says it was reloaded: show what is there now.
      if (isVersionChangedError(err) || isDraftChangedError(err)) refresh();
      // C14: carry the kernel's own text — the generic title alone dropped the actual reason.
      toast.push({
        tone: 'danger',
        // UX acceptance of #592 (P3-1): say which action failed.
        title:
          action === 'publish_procedure'
            ? t(`无法发布 ${row.name}`, `Could not publish ${row.name}`)
            : t(`无法弃用 ${row.name}`, `Could not deprecate ${row.name}`),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  // S8 W3 K2 (leftover 82): `discard_draft{kind, id, version}` — a different params shape from
  // `act` above (`{procedureId}` alone), so it is its own function rather than a third `action`.
  async function discardProcedureDraft(row: ProcedureRow, reason?: string): Promise<void> {
    setBusy(row.id);
    try {
      await http.call('discard_draft', {
        kind: 'procedure',
        id: row.id,
        version: row.version,
        ...(reason !== undefined ? { reason } : {}),
      });
      toast.push({ tone: 'ok', title: `${row.name} ${t('已丢弃', 'discarded')}` });
      selectRow(null);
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

  // E2-0b: as the Skills tab's `rejectSkillDraft`.
  async function rejectProcedureDraft(row: ProcedureRow, reason: string): Promise<void> {
    setBusy(row.id);
    try {
      await http.call('reject_draft', {
        kind: 'procedure',
        id: row.id,
        version: row.version,
        draftDigest: row.draftDigest,
        reason,
      });
      toast.push({
        tone: 'ok',
        title: t(`已拒绝 ${row.name} v${row.version}`, `Rejected ${row.name} v${row.version}`),
      });
      if (row.inUse === undefined) selectRow(null);
      refresh();
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('reject_draft');
      if (!isDraftChangedError(err)) throw err;
      refresh();
      toast.push({
        tone: 'danger',
        title: t(`无法拒绝 ${row.name}`, `Could not reject ${row.name}`),
        ...errorToast(err, t),
      });
    } finally {
      setBusy(null);
    }
  }

  const canPropose = can('propose_procedure') !== false;
  const canPublish = can('publish_procedure') !== false;
  const canDeprecate = can('deprecate_procedure') !== false;
  const canDiscard = can('discard_draft') !== false;
  const canReject = can('reject_draft') !== false;
  // D-24: Publish / Deprecate on a row another principal proposed is the owner's.
  const selectedProposerOnly = selected
    ? proposerOnlyFor(selected, role, principalId, {
        publish: canPublish,
        deprecate: canDeprecate,
      })
    : null;

  const editorPane = editor ? (
    <div className="stack">
      <h2 className="catalog-detail-title">
        {editor.kind === 'version'
          ? t('提议新版本', 'Propose a new version')
          : editor.kind === 'copy'
            ? t('另存为新的流程', 'Save as a new Procedure')
            : t('新建流程草稿', 'New Procedure draft')}
      </h2>
      <p className="text-3 text-small">
        {t('名称、描述与有序步骤', 'name, description and ordered steps')}
      </p>
      <ProcedureEditorHost
        key={editor.kind === 'new' ? 'new' : `${editor.kind}:${editor.row.id}`}
        http={http}
        copyOf={editor.kind === 'copy' ? editor.row : undefined}
        nextVersionOf={editor.kind === 'version' ? editor.row : undefined}
        onShowPendingDraft={editor.kind === 'version' ? () => showFamily(editor.row.id) : undefined}
        onProposed={() => void procedures.reload()}
        onDone={() => {
          closeEditor();
          refresh();
        }}
        onPublished={refresh}
      />
    </div>
  ) : null;

  const toolbar =
    procedures.state.status === 'ready' ? (
      <DraftToolbar
        canPropose={canPropose}
        onNewDraft={() => openEditor({ kind: 'new' })}
        onRefresh={refresh}
        refreshing={procedures.state.refreshing}
        testId="procedures-new-draft"
        nothingYet={rows.length === 0 && itemId === undefined}
      />
    ) : null;

  const list =
    procedures.state.status !== 'ready' ? (
      <DegradedList
        status={procedures.state.status === 'loading' ? 'loading' : 'error'}
        error={procedures.state.status === 'error' ? procedures.state.error : undefined}
        reload={() => void procedures.reload()}
        what={t('流程', 'Procedures')}
      />
    ) : (
      <div className="stack-s">
        <DraftExpiryNote testId="procedures-draft-expiry-note" />
        {rows.length === 0 ? (
          <EmptyState
            title={t('还没有流程', 'No Procedures yet')}
            body={t(
              '用「新建草稿」写第一条有序步骤，或让 Worker 从成功的任务里蒸馏。',
              'Write the first one with New draft, or let a Worker distil one from a successful task.',
            )}
            testId="catalog-empty"
          />
        ) : (
          <List ariaLabel="Procedures" testId="catalog-list" className={CATALOG_LIST}>
            {rows.map((row) => (
              <CatalogRow
                key={row.id}
                testId="catalog-row"
                selected={row.id === itemId}
                onSelect={() => selectRow(row.id)}
                name={row.name}
                status={row.status}
                mark={<AgentDraftMark origin={row.origin} status={row.status} />}
                line={
                  <span>
                    {familyVersionLine(row, t)}
                    {row.steps
                      ? t(` · ${row.steps.length} 步`, ` · ${row.steps.length} steps`)
                      : null}
                    {' · '}
                    {row.description}
                  </span>
                }
              />
            ))}
          </List>
        )}
        {procedures.state.data.nextCursor !== undefined ? (
          <div className="row" style={{ justifyContent: 'center' }}>
            <Button
              variant="secondary"
              aria-busy={procedures.loadingMore || undefined}
              disabled={procedures.loadingMore}
              onClick={() => void procedures.loadMore()}
            >
              {t('加载更多', 'Load more')}
            </Button>
          </div>
        ) : null}
        {procedures.state.data.truncated === true ? (
          <p className="text-3 text-small" data-testid="procedures-truncated">
            {t(
              '已达到单次读取上限，继续点“加载更多”查看其余流程。',
              'Reached the per-page limit — keep loading more to see the rest.',
            )}
          </p>
        ) : null}
        {procedures.loadMoreError !== null ? (
          <ErrorBanner
            error={procedures.loadMoreError}
            title={t('无法加载更多流程', 'Could not load more procedures')}
            testId="procedures-load-more-error"
          />
        ) : null}
        <RejectedDrafts http={http} kind="procedure" reloadKey={rejectionsRead} />
      </div>
    );

  const detailContent = showEditor ? (
    editorPane
  ) : selected && shown && shown !== selected ? (
    // UX acceptance of #764 (P2-1): as the Skills tab's — the version in use, read-only.
    <ProcedureDetailView
      key={`${shown.id}@${shown.version}`}
      http={http}
      row={shown}
      canPropose={false}
      canPublish={false}
      canDeprecate={false}
      proposerOnly={null}
      canDiscard={false}
      canReject={false}
      busy={false}
      credentialReview={credentialReview}
      publishProblems={null}
      publishStepReference={null}
      versionNote={
        <FamilyVersionNote
          kind="procedure"
          draftVersion={selected.version}
          inUseVersion={shown.version}
          showing="inUse"
          onOpen={() => showInUse(selected.id, false)}
        />
      }
      inUseVersion={undefined}
      focusTitle={focusFamily === selected.id}
      onTitleFocused={() => setFocusFamily(null)}
      onEditAsNewVersion={() => undefined}
      onSaveAsNew={() => undefined}
      onPublish={async () => undefined}
      onDeprecate={async () => undefined}
      onDiscard={async () => undefined}
      onReject={async () => undefined}
    />
  ) : selected ? (
    <ProcedureDetailView
      key={`${selected.id}@${selected.version}`}
      http={http}
      row={selected}
      canPropose={canPropose}
      canPublish={canPublish && selectedProposerOnly === null}
      canDeprecate={canDeprecate && selectedProposerOnly === null}
      proposerOnly={selectedProposerOnly}
      canDiscard={canDiscard && isOwnDraftOrUnknown(selected, principalId)}
      canReject={canReject && offersReject(selected, role, principalId)}
      busy={busy === selected.id}
      credentialReview={credentialReview}
      publishProblems={publishProblems}
      publishStepReference={publishStepReference}
      versionNote={
        selected.inUse ? (
          <FamilyVersionNote
            kind="procedure"
            draftVersion={selected.version}
            inUseVersion={selected.inUse.version}
            showing="draft"
            onOpen={() => showInUse(selected.id, true)}
          />
        ) : null
      }
      inUseVersion={selected.inUse?.version}
      focusTitle={focusFamily === selected.id}
      onTitleFocused={() => setFocusFamily(null)}
      onEditAsNewVersion={() => openEditor({ kind: 'version', row: selected })}
      onSaveAsNew={() => openEditor({ kind: 'copy', row: selected })}
      onPublish={() => act(selected, 'publish_procedure')}
      onDeprecate={() => act(selected, 'deprecate_procedure')}
      onDiscard={(reason) => discardProcedureDraft(selected, reason)}
      onReject={(reason) => rejectProcedureDraft(selected, reason)}
    />
  ) : (
    <SelectionPlaceholder
      itemId={itemId}
      ready={procedures.state.status === 'ready'}
      emptyTitle={t(
        '选择左侧一个流程，查看步骤',
        'Select a Procedure on the left to see its steps',
      )}
    />
  );

  return (
    <MasterDetail
      filters={toolbar}
      list={list}
      autoSelect={{ firstId: rows[0]?.id, selectedId: itemId, select: onSelectItem }}
      detail={
        !showEditor && nothingToPick(procedures.state.status, rows.length, itemId)
          ? null
          : detailContent
      }
      open={itemId !== undefined}
      onClose={closeEditor}
      sheetTitle={t('流程详情', 'Procedure detail')}
      detailTestId={showEditor ? 'procedure-editor-drawer' : 'catalog-detail'}
      closeFocusFallback={catalogSectionTab}
    />
  );
}

// -------------------------------------------------------------------------------------------
// Workers
// -------------------------------------------------------------------------------------------
