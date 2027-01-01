/**
 * components/catalog/SkillsTab (console redesign batch 4a): 能力目录 · Skill — the list and the
 * detail. Split out of `CatalogPage.tsx` unchanged.
 */
import type { PublishEvaluationReview, SkillDetailWire } from '@nexttime/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  invalidateCapability,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type PublishCredentialReview, reviewFieldNames } from '../../lib/credential-review.js';
import {
  errorToast,
  isDraftChangedError,
  isEvidenceMovedError,
  isForbiddenError,
  isVersionChangedError,
} from '../../lib/errors.js';
import type { SkillRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import type { ProposerOnlyAction } from '../../lib/publish-authority.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import type { KeyValueItem } from '../kit/key-value.js';
import { List } from '../kit/list-row.js';
import { MasterDetail, nothingToPick } from '../kit/master-detail.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StillNeeded } from '../kit/still-needed.js';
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
import { MarkdownPreview } from './MarkdownPreview.js';
import { PackOrigin } from './PackOrigin.js';
import {
  PublishCredentialSlot,
  skillPublishParams,
  useDefinitionPublishReview,
} from './PublishConfirm.js';
import { RejectedDrafts } from './RejectedDrafts.js';
import { SkillDraftEvaluations } from './SkillDraftEvaluations.js';
import { SkillEditor } from './SkillEditor.js';
import { SkillPublishRecord } from './SkillPublishRecord.js';
import {
  PublishAcknowledgeSheet,
  type PublishOptions,
  SkillPublishReview,
  evaluationReviewOf,
  useSkillPublishEvidence,
} from './SkillPublishReview.js';
import { SkillUsageSection } from './SkillUsage.js';
import { forgetEditorDraft, useEditorReopen } from './useEditorReopen.js';

function SkillDetailView({
  http,
  row,
  canPropose,
  canPublish,
  canDeprecate,
  proposerOnly,
  canDiscard,
  canReject,
  inUseVersion,
  busy,
  credentialReview,
  versionNote,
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
  readonly row: Omit<SkillRow, 'inUse'>;
  readonly canPropose: boolean;
  readonly canPublish: boolean;
  readonly canDeprecate: boolean;
  /** D-24: as `OperationDetailView`'s. */
  readonly proposerOnly: ProposerOnlyAction | null;
  readonly canDiscard: boolean;
  readonly busy: boolean;
  readonly credentialReview: PublishCredentialReview;
  /** UX acceptance of #764 (P2-1): `FamilyVersionNote`, or nothing. */
  readonly versionNote: ReactNode;
  /** UX acceptance of #764 (P3-1): the detail opened from 「查看那份草稿」 or a version note takes
   *  focus on its title; `onTitleFocused` clears the request. */
  readonly focusTitle: boolean;
  readonly onTitleFocused: () => void;
  /** 「编辑（新版本草稿）」: the next version of this Skill (published rows only). */
  readonly onEditAsNewVersion: () => void;
  /** 「另存为新的 Skill」: a copy proposed as a new Skill. */
  readonly onSaveAsNew: () => void;
  /** S10 E3-3a: publishes this draft naming the evidence reviewed (`review`; none read for a
   *  row without a draft digest); `true` once published. `inSheet`: from the acknowledgement
   *  sheet, which says itself that the evidence moved on (#842 UX P3-2). */
  readonly onPublish: (
    review: PublishEvaluationReview | undefined,
    options?: PublishOptions,
  ) => Promise<boolean>;
  readonly onDeprecate: () => Promise<void>;
  readonly onDiscard: (reason: string | undefined) => Promise<void>;
  /** E2-0b: 「拒绝」 on this pending draft (`offersReject`). */
  readonly canReject: boolean;
  /** On a draft, the family's version in use (`undefined`: none) — what rejecting leaves in use. */
  readonly inUseVersion: number | undefined;
  readonly onReject: (reason: string) => Promise<void>;
}) {
  const t = useT();
  // S10 E3-2b (#833 UX P3-1): a draft under evaluation is neither discarded nor rejected.
  const [evaluating, setEvaluating] = useState(false);
  const heldReason = evaluating
    ? t(
        '评测进行中：结束或取消之前不能丢弃或拒绝',
        'Being evaluated: it cannot be discarded or rejected until the evaluation ends or is cancelled',
      )
    : undefined;
  // S10 E3-3a: whoever may publish the draft sees what its evaluations say first (发布审阅), and
  // the publish names that evidence; a failure of a regressed / worse evaluation is acknowledged
  // with a reason first. Read again when an evaluation of it starts or ends, and after a refused
  // publish (the evidence may have moved on).
  const roleCan = useRoleCan(http);
  const reviewing =
    canPublish &&
    row.status === 'draft' &&
    row.draftDigest !== undefined &&
    roleCan('get_skill_publish_evidence') !== false;
  const evidence = useSkillPublishEvidence(
    http,
    reviewing && row.draftDigest !== undefined
      ? { skillId: row.id, version: row.version, draftDigest: row.draftDigest }
      : null,
  );
  const reloadEvidence = evidence.reload;
  const evaluatingSeen = useRef(evaluating);
  useEffect(() => {
    if (evaluatingSeen.current === evaluating) return;
    evaluatingSeen.current = evaluating;
    if (reviewing) void reloadEvidence();
  }, [evaluating, reviewing, reloadEvidence]);
  const [acknowledging, setAcknowledging] = useState(false);
  // #842 UX P3-1: a refused publish reads 「评测」 again too, so both sections say the same.
  const [evaluationsKey, setEvaluationsKey] = useState(0);
  const evidenceData = evidence.state.status === 'ready' ? evidence.state.data : undefined;
  const beingEvaluated =
    evaluating || (evidenceData !== undefined && evidenceData.runningEvaluationId !== null);
  const publishHeld = beingEvaluated
    ? t(
        '评测进行中：结束或取消之前不能发布',
        'Being evaluated: it cannot be published until the evaluation ends or is cancelled',
      )
    : reviewing && evidenceData === undefined
      ? evidence.state.status === 'error'
        ? t(
            '评测证据没有读到：重新读取后再发布',
            'The evaluation evidence could not be read: read it again, then publish',
          )
        : t('正在读取评测证据', 'Loading the evaluation evidence')
      : undefined;

  async function publish(
    review: PublishEvaluationReview | undefined,
    options?: PublishOptions,
  ): Promise<boolean> {
    const published = await onPublish(review, options);
    if (!published && reviewing) {
      void reloadEvidence();
      setEvaluationsKey((key) => key + 1);
    }
    return published;
  }

  function startPublish(): void {
    if (!reviewing) {
      void publish(undefined);
      return;
    }
    if (evidenceData === undefined) return;
    if (evidenceData.acknowledge.length > 0) setAcknowledging(true);
    else void publish(evaluationReviewOf(evidenceData));
  }
  // Best-effort read of the current version's full body — degrades to "—" on error/while loading
  // rather than blocking the rest of the detail (same convention `get_operation_stats` uses on the
  // Operations tab above). `get_skill` already exists and is already called from this same file
  // for the copy-prefill flow (`SkillEditor.tsx`); this is a second, read-only call site of it.
  // UX acceptance of #764 (P2-1): the version this detail shows — the published one in use, opened
  // beside a pending draft, is not the latest.
  const skillDetail = useCapability<SkillDetailWire | null>(http, 'get_skill', {
    skillId: row.id,
    version: row.version,
  });
  const titleRef = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request moves focus.
  useEffect(() => {
    if (!focusTitle) return;
    titleRef.current?.focus();
    onTitleFocused();
  }, [focusTitle]);
  const written: KeyValueItem[] = [];
  if (row.proposedBy) {
    written.push(proposerItem(http, row.proposedBy, t, 'skill-detail-proposer'));
  }
  const skillOrigin = draftOriginItem(row.origin, row.status, t, 'skill-detail-origin');
  if (skillOrigin !== null) written.push(skillOrigin);
  const applies: KeyValueItem[] = [];
  const gateKinds = row.applicable?.gateKinds as readonly string[] | undefined;
  const objectTypes = row.applicable?.objectTypes as readonly string[] | undefined;
  if (gateKinds && gateKinds.length > 0) {
    applies.push({
      key: 'gateKinds',
      label: t('适用的门类型', 'Kinds of gate'),
      value: gateKinds.join(', '),
      mono: true,
    });
  }
  if (objectTypes && objectTypes.length > 0) {
    applies.push({
      key: 'objectTypes',
      label: t('适用的对象类型', 'Object types'),
      value: objectTypes.join(', '),
      mono: true,
    });
  }

  return (
    <div className="catalog-detail" data-testid="skill-detail" data-skill-id={row.id}>
      <CatalogDetailHead
        version={row.version}
        status={row.status}
        // S11 W1a E2-0: a published Skill's next version keeps its id and name; a draft is
        // published or discarded first (409 draft_pending), so only the copy is offered on one.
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
                {t('另存为新的 Skill', 'Save as a new Skill')}
              </Button>
            ) : null}
            {canDeprecate && row.status === 'published' ? (
              <DeprecateConfirm
                busy={busy}
                target={row.name}
                onConfirm={onDeprecate}
                testId={`skill-deprecate-confirm-${row.id}`}
              />
            ) : null}
          </>
        }
        title={
          <h2 ref={titleRef} tabIndex={-1} className="catalog-detail-title wrap-anywhere">
            {row.name}
          </h2>
        }
        line={
          row.status === 'published' ? (
            <PackOrigin
              http={http}
              target={{ kind: 'skill', skillId: row.id }}
              testId="skill-detail-pack-origin"
            />
          ) : undefined
        }
      />
      {row.status === 'draft' ? (
        <PublishableStepper status={row.status} testId="skill-detail-stepper" />
      ) : null}

      {versionNote}

      <CatalogSection title={t('做什么', 'What it does')}>
        <p className="catalog-detail-text">{row.description}</p>
        {applies.length > 0 ? <CatalogFacts items={applies} /> : null}
      </CatalogSection>

      <CatalogWrittenBy status={row.status} items={written} testId="skill-detail-written" />

      <CatalogSection title={t('正文', 'SKILL.md body')}>
        {skillDetail.state.status === 'loading' ? (
          <SkeletonRows count={2} label="Loading body" testId="skill-detail-body-loading" />
        ) : skillDetail.state.status === 'ready' && skillDetail.state.data ? (
          <MarkdownPreview markdown={skillDetail.state.data.markdown} testId="skill-detail-body" />
        ) : (
          <span className="text-3">—</span>
        )}
      </CatalogSection>

      {/* S11 W1a E2-1: the family's statistics — builders and up only (the section decides). */}
      <SkillUsageSection http={http} skillId={row.id} />

      {/* S10 E3-2b: this version's draft evaluations, and 「评测」 on a draft. */}
      <SkillDraftEvaluations
        http={http}
        skill={row}
        inUseVersion={inUseVersion}
        onEvaluatingChange={setEvaluating}
        refreshKey={evaluationsKey}
      />

      {reviewing ? <SkillPublishReview evidence={evidence} /> : null}

      {/* Legacy 539: what a published version was published on, as its publish recorded it. */}
      {(row.status === 'published' || row.status === 'deprecated') &&
      skillDetail.state.status === 'ready' &&
      skillDetail.state.data &&
      skillDetail.state.data.publishEvidence !== undefined ? (
        <SkillPublishRecord http={http} record={skillDetail.state.data.publishEvidence} />
      ) : null}

      {/* While the acknowledgement sheet is open the credential question shows inside it. */}
      {canPublish && row.status === 'draft' && !acknowledging ? (
        <PublishCredentialSlot
          review={credentialReview}
          busy={busy}
          fieldNames={reviewFieldNames('skill', t)}
        />
      ) : null}
      <div className="row-wrap">
        {canPublish && row.status === 'draft' ? (
          // ux-lint-allow-disabled: the line at the end of this row says why (`skill-actions-held`).
          <Button
            variant="primary"
            size="s"
            disabled={busy || credentialReview.blocked || publishHeld !== undefined}
            aria-busy={busy || undefined}
            onClick={startPublish}
            data-testid="skill-publish"
          >
            {t('发布', 'Publish')}
          </Button>
        ) : proposerOnly !== null ? (
          <ProposerOnlyHint action={proposerOnly} />
        ) : null}
        {canPropose && row.status === 'draft' ? (
          <Button variant="ghost" size="s" onClick={onSaveAsNew} data-testid="catalog-save-as-new">
            {t('另存为新的 Skill', 'Save as a new Skill')}
          </Button>
        ) : null}
        {canDiscard && row.status === 'draft' ? (
          <DiscardDraftConfirm
            busy={busy}
            held={heldReason !== undefined}
            target={row.name}
            onConfirm={onDiscard}
            testId={`skill-discard-confirm-${row.id}`}
          />
        ) : null}
        {canReject && row.status === 'draft' ? (
          <RejectDraftConfirm
            kind="skill"
            busy={busy}
            held={heldReason !== undefined}
            target={`${row.name} v${row.version}`}
            inUseVersion={inUseVersion}
            onConfirm={onReject}
            testId={`skill-reject-confirm-${row.id}`}
          />
        ) : null}
        {/* Not while the evidence is only being read: that is a moment. */}
        {row.status === 'draft' && (beingEvaluated || evidence.state.status === 'error') ? (
          <StillNeeded reason={heldReason ?? publishHeld} testId="skill-actions-held" />
        ) : null}
      </div>
      {reviewing && evidenceData !== undefined ? (
        <PublishAcknowledgeSheet
          open={acknowledging}
          onOpenChange={setAcknowledging}
          target={`${row.name} v${row.version}`}
          evidence={evidenceData}
          busy={busy}
          evaluating={beingEvaluated}
          credentialSlot={
            <PublishCredentialSlot
              review={credentialReview}
              busy={busy}
              fieldNames={reviewFieldNames('skill', t)}
            />
          }
          credentialBlocked={credentialReview.blocked}
          onConfirm={(review) => publish(review, { inSheet: true })}
        />
      ) : null}
    </div>
  );
}

export function SkillsTab({ http, itemId, onSelectItem, onCount }: CatalogTabProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const skills = useCapabilityList<SkillRow>(http, 'list_skills');
  const { role, principalId } = useWorkspaceIdentity(http);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState<SkillRow>>(null);
  // UX acceptance of #764 (P2-1): the family whose version in use is open instead of its draft.
  const [inUseOf, setInUseOf] = useState<string | null>(null);
  // UX acceptance of #764 (P3-1): the family whose detail title takes focus when it shows.
  const [focusFamily, setFocusFamily] = useState<string | null>(null);
  // Legacy 491: the list's refresh reads 「被拒绝的草稿」 again too.
  const [rejectionsRead, setRejectionsRead] = useState(0);

  const rows = skills.state.status === 'ready' ? skills.state.data.items : [];
  useReportCount(onCount, listedCount(skills.state));
  useCatalogTabFocusFallback(
    skills.state.status === 'ready' ? listedKey(itemId, rows, (row: SkillRow) => row.id) : null,
  );
  const selected = itemId ? rows.find((row) => row.id === itemId) : undefined;
  const shown = selected?.inUse && inUseOf === selected.id ? selected.inUse : selected;
  const credentialReview = useDefinitionPublishReview(selected);
  // The editor only ever shows while `itemId` is the `NEW_ITEM_ID` sentinel — a stale `editor`
  // left over from a previous open (e.g. the reader picked a different, real row instead of
  // finishing it) never flashes back in; see `CatalogPage`'s own doc comment.
  const showEditor = editor !== null && itemId === NEW_ITEM_ID;
  // Legacy 662: the editor open when a session expired under it opens again after sign-in.
  useEditorReopen({
    principalId,
    tab: 'skills',
    editorAddressed: itemId === NEW_ITEM_ID,
    editor,
    setEditor,
    rows: skills.state.status === 'ready' ? rows : null,
    canPropose: can('propose_skill'),
  });

  function refresh(): void {
    invalidateCapability(http, 'list_skills');
    void skills.reload();
    setRejectionsRead((n) => n + 1);
  }

  function openEditor(next: EditorState<SkillRow>): void {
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
    skills.state.status === 'ready' && !skills.state.refreshing,
    (id) => rows.some((row) => row.id === id),
    () => selectRow(null),
  );

  function closeEditor(): void {
    forgetEditorDraft(principalId, 'skill', editor);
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

  /** `true` once it took effect. `review` (S10 E3-3a): the evaluation evidence a publish names. */
  async function act(
    row: SkillRow,
    action: 'publish_skill' | 'deprecate_skill',
    review?: PublishEvaluationReview,
    options?: PublishOptions,
  ): Promise<boolean> {
    setBusy(row.id);
    try {
      await http.call(action, {
        skillId: row.id,
        // Legacy 300 / review #493 on #764 (F1): the version and content this detail shows.
        ...(action === 'publish_skill' ? skillPublishParams(row, credentialReview, review) : {}),
      });
      toast.push({
        tone: 'ok',
        title: `${row.name} ${action === 'publish_skill' ? t('已发布', 'published') : t('已弃用', 'deprecated')}`,
      });
      if (action === 'deprecate_skill') closeIfRetired(row.id);
      refresh();
      return true;
    } catch (err) {
      // The kernel's credential question — answered next to Publish, not as a failure toast.
      if (action === 'publish_skill' && credentialReview.capture(err)) return false;
      if (isForbiddenError(err)) permissions.markDenied(action);
      // #842 UX P3-2: the acknowledgement sheet says in place what changed in the evidence — no
      // toast over its button.
      if (options?.inSheet === true && isEvidenceMovedError(err)) return false;
      // The toast says it was reloaded: show what is there now.
      if (isVersionChangedError(err) || isDraftChangedError(err)) refresh();
      // C14: carry the kernel's own text — the generic title alone dropped the actual reason.
      toast.push({
        tone: 'danger',
        // UX acceptance of #592 (P3-1): say which action failed.
        title:
          action === 'publish_skill'
            ? t(`无法发布 ${row.name}`, `Could not publish ${row.name}`)
            : t(`无法弃用 ${row.name}`, `Could not deprecate ${row.name}`),
        ...errorToast(err, t),
      });
      return false;
    } finally {
      setBusy(null);
    }
  }

  // S8 W3 K2 (leftover 82): `discard_draft{kind, id, version}` — a different params shape from
  // `act` above (`{skillId}` alone), so it is its own function rather than a third `action` value.
  async function discardSkillDraft(row: SkillRow, reason?: string): Promise<void> {
    setBusy(row.id);
    try {
      await http.call('discard_draft', {
        kind: 'skill',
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

  // E2-0b (review #493 on #764, F2): `reject_draft{kind, id, version, draftDigest, reason}` — the
  // reviewer's transition. A refusal is thrown, so `RejectDraftConfirm` shows it in place with the
  // reason kept; a draft swapped since it was read (`draft_changed`) is read again instead (the
  // detail is another one then, and the confirm closes with it).
  async function rejectSkillDraft(row: SkillRow, reason: string): Promise<void> {
    setBusy(row.id);
    try {
      await http.call('reject_draft', {
        kind: 'skill',
        id: row.id,
        version: row.version,
        draftDigest: row.draftDigest,
        reason,
      });
      toast.push({
        tone: 'ok',
        title: t(`已拒绝 ${row.name} v${row.version}`, `Rejected ${row.name} v${row.version}`),
      });
      // With a version in use the family's row is that version now; without one it is gone.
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

  const canPropose = can('propose_skill') !== false;
  const canPublish = can('publish_skill') !== false;
  const canDeprecate = can('deprecate_skill') !== false;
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
            ? t('另存为新的 Skill', 'Save as a new Skill')
            : t('新建 Skill 草稿', 'New Skill draft')}
      </h2>
      <p className="text-3 text-small">
        {t('SKILL.md：frontmatter 字段 + Markdown 正文', 'frontmatter fields + Markdown body')}
      </p>
      <SkillEditor
        key={editor.kind === 'new' ? 'new' : `${editor.kind}:${editor.row.id}`}
        http={http}
        copyOf={editor.kind === 'copy' ? editor.row : undefined}
        nextVersionOf={editor.kind === 'version' ? editor.row : undefined}
        onShowPendingDraft={editor.kind === 'version' ? () => showFamily(editor.row.id) : undefined}
        onProposed={() => void skills.reload()}
        onDone={() => {
          closeEditor();
          refresh();
        }}
        onPublished={refresh}
      />
    </div>
  ) : null;

  const toolbar =
    skills.state.status === 'ready' ? (
      <DraftToolbar
        canPropose={canPropose}
        onNewDraft={() => openEditor({ kind: 'new' })}
        onRefresh={refresh}
        refreshing={skills.state.refreshing}
        testId="skills-new-draft"
        nothingYet={rows.length === 0 && itemId === undefined}
      />
    ) : null;

  const list =
    skills.state.status !== 'ready' ? (
      <DegradedList
        status={skills.state.status === 'loading' ? 'loading' : 'error'}
        error={skills.state.status === 'error' ? skills.state.error : undefined}
        reload={() => void skills.reload()}
        what={t('Skill', 'Skills')}
      />
    ) : (
      <div className="stack-s">
        <DraftExpiryNote testId="skills-draft-expiry-note" />
        {rows.length === 0 ? (
          <EmptyState
            title={t('还没有 Skill', 'No Skills yet')}
            body={t(
              '用「新建草稿」写第一个 SKILL.md，或让 Worker 在结果里提议。',
              'Write the first SKILL.md with New draft, or let a Worker propose one in its result.',
            )}
            testId="catalog-empty"
          />
        ) : (
          <List ariaLabel="Skills" testId="catalog-list" className={CATALOG_LIST}>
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
                    {familyVersionLine(row, t)} · {row.description}
                  </span>
                }
              />
            ))}
          </List>
        )}
        {skills.state.data.nextCursor !== undefined ? (
          <div className="row" style={{ justifyContent: 'center' }}>
            <Button
              variant="secondary"
              aria-busy={skills.loadingMore || undefined}
              disabled={skills.loadingMore}
              onClick={() => void skills.loadMore()}
            >
              {t('加载更多', 'Load more')}
            </Button>
          </div>
        ) : null}
        {skills.state.data.truncated === true ? (
          <p className="text-3 text-small" data-testid="skills-truncated">
            {t(
              '已达到单次读取上限，继续点“加载更多”查看其余 Skill。',
              'Reached the per-page limit — keep loading more to see the rest.',
            )}
          </p>
        ) : null}
        {skills.loadMoreError !== null ? (
          <ErrorBanner
            error={skills.loadMoreError}
            title={t('无法加载更多 Skill', 'Could not load more skills')}
            testId="skills-load-more-error"
          />
        ) : null}
        <RejectedDrafts http={http} kind="skill" reloadKey={rejectionsRead} />
      </div>
    );

  const detailContent = showEditor ? (
    editorPane
  ) : selected && shown && shown !== selected ? (
    // UX acceptance of #764 (P2-1): the version in use, opened from its family's draft — read-only;
    // the draft is what is acted on.
    <SkillDetailView
      key={`${shown.id}@${shown.version}`}
      http={http}
      row={shown}
      canPropose={false}
      canPublish={false}
      canDeprecate={false}
      proposerOnly={null}
      canDiscard={false}
      canReject={false}
      inUseVersion={undefined}
      busy={false}
      credentialReview={credentialReview}
      versionNote={
        <FamilyVersionNote
          kind="skill"
          draftVersion={selected.version}
          inUseVersion={shown.version}
          showing="inUse"
          onOpen={() => showInUse(selected.id, false)}
        />
      }
      focusTitle={focusFamily === selected.id}
      onTitleFocused={() => setFocusFamily(null)}
      onEditAsNewVersion={() => undefined}
      onSaveAsNew={() => undefined}
      onPublish={async () => false}
      onDeprecate={async () => undefined}
      onDiscard={async () => undefined}
      onReject={async () => undefined}
    />
  ) : selected ? (
    <SkillDetailView
      // Review #493 on #764 (F1): another draft under the same version is another detail — its
      // body (`get_skill`) is read again however the list was reloaded, so Publish binds the
      // content shown.
      key={`${selected.id}@${selected.version}:${selected.draftDigest ?? ''}`}
      http={http}
      row={selected}
      canPropose={canPropose}
      canPublish={canPublish && selectedProposerOnly === null}
      canDeprecate={canDeprecate && selectedProposerOnly === null}
      proposerOnly={selectedProposerOnly}
      canDiscard={canDiscard && isOwnDraftOrUnknown(selected, principalId)}
      canReject={canReject && offersReject(selected, role, principalId)}
      inUseVersion={selected.inUse?.version}
      busy={busy === selected.id}
      credentialReview={credentialReview}
      versionNote={
        selected.inUse ? (
          <FamilyVersionNote
            kind="skill"
            draftVersion={selected.version}
            inUseVersion={selected.inUse.version}
            showing="draft"
            onOpen={() => showInUse(selected.id, true)}
          />
        ) : null
      }
      focusTitle={focusFamily === selected.id}
      onTitleFocused={() => setFocusFamily(null)}
      onEditAsNewVersion={() => openEditor({ kind: 'version', row: selected })}
      onSaveAsNew={() => openEditor({ kind: 'copy', row: selected })}
      onPublish={(review, options) => act(selected, 'publish_skill', review, options)}
      onDeprecate={async () => {
        await act(selected, 'deprecate_skill');
      }}
      onDiscard={(reason) => discardSkillDraft(selected, reason)}
      onReject={(reason) => rejectSkillDraft(selected, reason)}
    />
  ) : (
    <SelectionPlaceholder
      itemId={itemId}
      ready={skills.state.status === 'ready'}
      emptyTitle={t(
        '选择左侧一个 Skill，查看与编辑它的 SKILL.md 正文',
        'Select a Skill on the left to view and edit its SKILL.md',
      )}
    />
  );

  return (
    <MasterDetail
      filters={toolbar}
      list={list}
      autoSelect={{ firstId: rows[0]?.id, selectedId: itemId, select: onSelectItem }}
      detail={
        !showEditor && nothingToPick(skills.state.status, rows.length, itemId)
          ? null
          : detailContent
      }
      open={itemId !== undefined}
      onClose={closeEditor}
      sheetTitle={t('Skill 详情', 'Skill detail')}
      detailTestId={showEditor ? 'skill-editor-drawer' : 'catalog-detail'}
      closeFocusFallback={catalogSectionTab}
    />
  );
}

// -------------------------------------------------------------------------------------------
// Procedures
// -------------------------------------------------------------------------------------------
