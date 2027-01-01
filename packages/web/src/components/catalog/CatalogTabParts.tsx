import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { ListEnvelope } from '../../hooks/useCapability.js';
import { useFocusWhenKeyLost } from '../../hooks/useFocusWhenLost.js';
import type { ResourceState } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type Translate, useT } from '../../lib/i18n.js';
import {
  type ProposerOnlyAction,
  proposerOnlyText,
  provenNotDraftReviewer,
  provenNotProposer,
} from '../../lib/publish-authority.js';
import type { WorkspaceRole } from '../../lib/role.js';
import type { NavigateOptions } from '../../lib/router.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field, describedBy } from '../kit/field.js';
import type { KeyValueItem } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Textarea } from '../kit/textarea.js';
import { DiscardReasonField } from './DiscardReasonField.js';

/** The sentinel item segment while any editor (new / copy / template / new version) is open in
 *  the detail pane — see the module doc comment on `CatalogPageProps.itemId`. Not a real id: no
 *  row is ever selected while it is current. */
export const NEW_ITEM_ID = 'new';

/** Legacy 488: what a tab lists changed (a draft published, deprecated or discarded, a revision
 *  followed to the version now in effect) and took the focused control with it — Publish once
 *  published, a closed detail's own buttons. Focus goes to the open detail's title, or to this
 *  section's tab when no detail is open, never to <body>. `key` is the open item and the rows
 *  listed, each with its status and version. A detail that opens over none, as the first one does
 *  by itself (`MasterDetail`'s `autoSelect`), took nothing away and gets no focus. */
export function useCatalogTabFocusFallback(key: string | null): void {
  useFocusWhenKeyLost(key, (before) =>
    openItemOf(before) === '' && openItemOf(key ?? '') !== ''
      ? null
      : (document.querySelector<HTMLElement>(
          '[data-testid="catalog-detail"] .catalog-detail-title[tabindex="-1"]',
        ) ?? catalogSectionTab()),
  );
}

/** This section's tab — where focus goes when a narrow detail sheet closes after its row left
 *  the list (`MasterDetail`'s `closeFocusFallback`, UX acceptance of #782 R-1). */
export function catalogSectionTab(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[role="tablist"][aria-label="Catalog section"] [role="tab"][aria-selected="true"]',
  );
}

/** Legacy 494 (UX acceptance of #782, P2-1): the Skills and Procedures lists show a family's
 *  published and draft versions only, so a family whose last published version was just deprecated
 *  leaves the list — unless an earlier published version still stands in for it — and its detail
 *  read 「未找到」. Once the list has been read again (`settled` false, then true) without the
 *  family still open, the detail closes as after a discard; `useCatalogTabFocusFallback` hands
 *  focus to the tab, and the toast already said it was deprecated. Returns what `act` calls. */
export function useCloseRetiredFamily(
  itemId: string | undefined,
  settled: boolean,
  listed: (id: string) => boolean,
  close: () => void,
): (id: string) => void {
  const [retired, setRetired] = useState<{ readonly id: string; readonly reread: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (retired === null) return;
    if (!settled) {
      if (!retired.reread) setRetired({ id: retired.id, reread: true });
      return;
    }
    if (!retired.reread) return;
    setRetired(null);
    if (itemId === retired.id && !listed(retired.id)) close();
  });
  return useCallback((id: string) => setRetired({ id, reread: false }), []);
}

/** The `useCatalogTabFocusFallback` key: the open item, and each row with its status and version. */
export function listedKey<R extends { readonly status?: string; readonly version?: number }>(
  itemId: string | undefined,
  rows: readonly R[],
  rowKey: (row: R) => string,
): string {
  return [itemId ?? '', ...rows.map((row) => `${rowKey(row)}:${row.status}@${row.version}`)].join(
    '|',
  );
}

/** The open item a `listedKey` starts with, `''` for none. */
const openItemOf = (key: string): string => key.split('|', 1)[0] ?? '';

export interface CatalogTabProps {
  readonly http: CapabilityCaller;
  readonly itemId: string | undefined;
  readonly onSelectItem: (itemId: string | null, options?: NavigateOptions) => void;
  /** How many the tab lists, for its label; `undefined` while that is not known. */
  readonly onCount?: (count: number | undefined) => void;
}

/** Tells the page what a tab lists once its list is read; a list with pages left unread has no
 *  number to give. */
export function useReportCount(
  onCount: ((count: number | undefined) => void) | undefined,
  count: number | undefined,
): void {
  const report = useRef(onCount);
  report.current = onCount;
  useEffect(() => report.current?.(count), [count]);
}

/** What a tab says it lists: its rows, once every page of them is read. */
export function listedCount(state: ResourceState<ListEnvelope<unknown>>): number | undefined {
  return state.status === 'ready' && state.data.nextCursor === undefined
    ? state.data.items.length
    : undefined;
}

/** A Latin word keeps a space before it in Chinese. */
const spaced = (word: string): string => (/^[A-Za-z]/.test(word) ? ` ${word}` : word);

export function DegradedList({
  status,
  error,
  reload,
  what,
}: {
  readonly status: 'loading' | 'error';
  readonly error?: unknown;
  readonly reload: () => void;
  /** What the list holds, in the words of its tab. */
  readonly what: string;
}) {
  const t = useT();
  if (status === 'loading') {
    return <SkeletonRows count={4} label={t(`正在加载${spaced(what)}`, `Loading ${what}`)} />;
  }
  return (
    <ErrorBanner
      error={error}
      title={t(`无法加载${spaced(what)}`, `Could not load ${what}`)}
      onRetry={reload}
      testId="catalog-error"
    />
  );
}

/** The per-tab toolbar: "新建草稿" plus
 *  the refresh — hidden entirely when the session has learned it may not propose. */
export function DraftToolbar({
  canPropose,
  onNewDraft,
  onRefresh,
  refreshing,
  testId,
  extra,
  nothingYet,
}: {
  readonly canPropose: boolean;
  readonly onNewDraft: () => void;
  readonly onRefresh: () => void;
  readonly refreshing: boolean;
  readonly testId: string;
  /** An extra action grouped right after "New draft" — the Workers tab's own "从模板创建
   *  （ops-runner）" (J7/CW1). `undefined` for every other tab, unchanged layout. */
  readonly extra?: ReactNode;
  /** The tab lists nothing and no editor is open: writing the first one is the page's primary
   *  action. Beside an open draft or editor that is its own 发布 / 保存, and there is one primary
   *  button on a page (§5.9 principle 1). */
  readonly nothingYet: boolean;
}) {
  const t = useT();
  return (
    <div className="page-toolbar">
      {canPropose || extra ? (
        <div className="row-wrap">
          {canPropose ? (
            <Button
              variant={nothingYet ? 'primary' : 'secondary'}
              onClick={onNewDraft}
              data-testid={testId}
            >
              {t('新建草稿', 'New draft')}
            </Button>
          ) : null}
          {extra}
        </div>
      ) : null}
      <Button
        variant="ghost"
        aria-busy={refreshing || undefined}
        disabled={refreshing}
        onClick={onRefresh}
      >
        {t('刷新', 'Refresh')}
      </Button>
    </div>
  );
}

/** S8 W1-A7 (audit S13 "目录「弃用」是普通文字按钮" — no confirm at all): the one 弃用 Deprecate
 *  button every tab below shares — a `kit/confirm` `medium` popover anchored to the button itself
 *  (deprecating a published Operation/Skill/Procedure/Worker stops agents from reaching it, at
 *  least medium per the dispatch). `target`/`impact` are the one piece of data each tab already
 *  has about what deprecating this row affects; a tab with nothing more specific than "this row"
 *  passes `impact` as `undefined` rather than inventing a count it does not have. */
export function DeprecateConfirm({
  busy,
  target,
  impact,
  description,
  onConfirm,
  testId,
}: {
  readonly busy: boolean;
  readonly target: string;
  /** What brings the row back afterwards, when it is not 「重新提议并发布」 (legacy 749: an
   *  Operation, whose deprecated identity takes no new version). */
  readonly description?: string;
  readonly impact?: readonly string[];
  readonly onConfirm: () => Promise<void>;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      anchor={
        <Button
          variant="ghost"
          size="s"
          disabled={busy}
          onClick={() => setOpen(true)}
          data-testid={`${testId}-trigger`}
        >
          {t('弃用', 'Deprecate')}
        </Button>
      }
      title={t(`弃用 ${target}`, `Deprecate ${target}`)}
      // Legacy 501: the kernel has no way back from `deprecated` (PUBLISHABLE_EDGES: published →
      // deprecated is the last edge) — say so, and what does bring it back.
      description={
        description ??
        t(
          '弃用后 Agent 不能再使用它；已发生的调用与审计不受影响。弃用不能撤销：以后要再用，需要重新提议并发布。',
          'Once deprecated, agents can no longer reach it; past calls and the audit trail are unaffected. It cannot be undone: to use it again, propose it again and publish it.',
        )
      }
      target={target}
      impact={impact}
      confirmLabel={t('弃用', 'Deprecate')}
      danger
      onConfirm={onConfirm}
      testId={testId}
    />
  );
}

/** S8 W3 K2 (leftover 82): the caller's own private draft's "丢弃" action — a `kit/confirm`
 *  `medium` popover, same tier as `DeprecateConfirm` above (the dispatch's own wording: "kit/confirm
 *  tier medium, consequence '草稿将被删除，无法恢复'"). Unlike Deprecate, this is destructive and
 *  irreversible for the row itself (a hard delete, not a status change) — `danger` styling, but
 *  still `medium` (not `irreversible`/retyped-name) per the dispatch's own call, since a draft is
 *  private to the caller alone and easy to recreate. */
export function DiscardDraftConfirm({
  busy,
  held = false,
  target,
  description,
  onConfirm,
  testId,
}: {
  readonly busy: boolean;
  /** It cannot be discarded now (a draft under evaluation, #833 UX P3-1); the caller says why
   *  beside the button (`kit/still-needed`). */
  readonly held?: boolean;
  readonly target: string;
  /** What discarding does to this kind of draft — deleted outright by default (`discard_draft`);
   *  an Operation draft is kept and marked instead (legacy 278, `discard_operation_draft`). */
  readonly description?: string;
  /** `reason` is the discarder's optional why (S10 E1 结果归因) — kept with the call's own
   *  AuditRecord, `undefined` when left blank. */
  readonly onConfirm: (reason: string | undefined) => Promise<void>;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const reasonId = `${testId}-reason`;
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setReason('');
      }}
      anchor={
        // ux-lint-allow-disabled: the caller writes why it is held beside it.
        <Button
          variant="ghost"
          size="s"
          disabled={busy || held}
          onClick={() => setOpen(true)}
          data-testid={`${testId}-trigger`}
        >
          {t('丢弃', 'Discard')}
        </Button>
      }
      title={t(`丢弃 ${target}`, `Discard ${target}`)}
      description={
        description ??
        t(
          '草稿将被删除，无法恢复。',
          'This draft will be permanently deleted and cannot be recovered.',
        )
      }
      target={target}
      confirmLabel={t('丢弃', 'Discard')}
      danger
      onConfirm={() => onConfirm(reason.trim() === '' ? undefined : reason.trim())}
      testId={testId}
    >
      <DiscardReasonField id={reasonId} value={reason} onChange={setReason} />
    </Confirm>
  );
}

/** E2-0b (review #493 on #764, F2): a reviewer's 「拒绝」 on someone else's pending Skill /
 *  Procedure draft (`reject_draft`) — the workspace owner, or the proposer of the family's version
 *  in use, which the draft would supersede. The draft's own proposer discards it instead. Same
 *  `medium` popover and `danger` styling as `DiscardDraftConfirm` (the row is deleted), but the
 *  reason is required: it is what the audit keeps of why the draft was turned down. A refusal
 *  shows in place (`onConfirm` throws), so the reason typed is not lost. */
export function RejectDraftConfirm({
  kind,
  busy,
  held = false,
  target,
  inUseVersion,
  onConfirm,
  testId,
}: {
  readonly kind: 'skill' | 'procedure';
  readonly busy: boolean;
  /** As `DiscardDraftConfirm`'s. */
  readonly held?: boolean;
  readonly target: string;
  /** The family's version in use, which stays in use; `undefined`: none. */
  readonly inUseVersion: number | undefined;
  readonly onConfirm: (reason: string) => Promise<void>;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const reasonId = `${testId}-reason`;
  const trimmed = reason.trim();
  // UX acceptance of #772 (P3-1): 「这个 Skill 提议」 — a Latin noun keeps its spaces in Chinese.
  const noun = kind === 'skill' ? { zh: ' Skill ', en: 'Skill' } : { zh: '流程', en: 'Procedure' };
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setReason('');
      }}
      anchor={
        // ux-lint-allow-disabled: the caller writes why it is held beside it.
        <Button
          variant="ghost"
          size="s"
          disabled={busy || held}
          onClick={() => setOpen(true)}
          data-testid={`${testId}-trigger`}
        >
          {t('拒绝', 'Reject')}
        </Button>
      }
      title={t(`拒绝 ${target}`, `Reject ${target}`)}
      description={t(
        '这份草稿将被删除，无法恢复；拒绝原因记入审计。',
        'This draft will be deleted and cannot be recovered; the reason is kept in the audit trail.',
      )}
      target={target}
      impact={
        inUseVersion !== undefined
          ? [
              t(
                `已发布的 v${inUseVersion} 照常在用，不受影响`,
                `Published v${inUseVersion} stays in use, unchanged`,
              ),
              t(
                `之后可以再为这个${noun.zh}提议下一版本`,
                `The next version of this ${noun.en} can be proposed again afterwards`,
              ),
            ]
          : [
              t(
                `这个${noun.zh}还没有发布过的版本，拒绝后它会从目录里消失`,
                `This ${noun.en} has no published version, so it leaves the catalog`,
              ),
            ]
      }
      confirmLabel={t('拒绝', 'Reject')}
      danger
      confirmDisabled={trimmed === ''}
      onConfirm={() => onConfirm(trimmed)}
      errorOverrides={{
        not_proposer: t(
          '只有工作区所有者或在用版本的提议人能拒绝这份草稿；没有在用版本时只有所有者能拒绝。请他们来操作，或请草稿的提议人自己丢弃它。',
          'Only the workspace owner or the proposer of the version in use can reject this draft (with no version in use, only the owner). Ask them, or ask the draft’s proposer to discard it.',
        ),
      }}
      testId={testId}
    >
      <Field
        id={reasonId}
        label={t('拒绝原因', 'Reason')}
        hint={t(
          '必填，记入审计：为什么不采用这份草稿',
          'Required — kept in the audit trail: why this draft is not taken',
        )}
        required
      >
        <Textarea
          id={reasonId}
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
          aria-label={t('拒绝原因', 'Reject reason')}
          aria-required
          aria-describedby={describedBy(reasonId, true, false)}
          data-testid={reasonId}
        />
      </Field>
    </Confirm>
  );
}

/** The compact 草稿→已发布→已弃用 lifecycle line (Skill / Procedure / Worker detail headers, spec
 *  V2/V4 "compact lifecycle stepper"). Three stages, not the artboard's literal four ("草稿→提案→
 *  发布→被替代"): `propose_*` inserts a `draft` row directly (I16, verified against
 *  `application/gateway/skill-procedure-handlers.ts` / `application/worker/definitions.ts`) — this
 *  domain has no distinct "proposed" wire status to visualize, and inventing one here would draw a
 *  state the kernel does not have. Built from the existing `publishable` machine
 *  (`lib/status-tone.ts`), not a new one. */
export const PUBLISHABLE_STAGES = ['draft', 'published', 'deprecated'] as const;

export function PublishableStepper({
  status,
  testId,
}: {
  readonly status: string;
  readonly testId?: string;
}) {
  const t = useT();
  const index = PUBLISHABLE_STAGES.indexOf(status as (typeof PUBLISHABLE_STAGES)[number]);
  return (
    <div className="row-wrap text-3" data-testid={testId} aria-label={t('生命周期', 'Lifecycle')}>
      {PUBLISHABLE_STAGES.map((stage, i) => (
        <span key={stage} className="row-wrap">
          {i > 0 ? <span aria-hidden="true">→</span> : null}
          {i === index ? (
            <strong aria-current="step">
              {labelText(statusChipStyle('publishable', stage), t)}
            </strong>
          ) : (
            <span>{labelText(statusChipStyle('publishable', stage), t)}</span>
          )}
        </span>
      ))}
    </div>
  );
}

/** The detail pane's "nothing usable to show" branches, shared by every tab below: nothing
 *  selected (names the object, V9), a selected id still loading, or a selected id the current
 *  (ready) rows no longer contain (discarded, filtered out, a stale link). */
export function SelectionPlaceholder({
  itemId,
  ready,
  emptyTitle,
  emptyBody,
}: {
  readonly itemId: string | undefined;
  readonly ready: boolean;
  readonly emptyTitle: string;
  readonly emptyBody?: string;
}) {
  const t = useT();
  // Legacy 668: the editor's address with no editor open (one who may not propose here followed a
  // link to it) is not a row that went missing.
  if (itemId === undefined || itemId === NEW_ITEM_ID) {
    return <EmptyState title={emptyTitle} body={emptyBody} testId="catalog-detail-empty" />;
  }
  if (!ready) {
    return <SkeletonRows count={2} label="Loading" testId="catalog-detail-loading" />;
  }
  return (
    <EmptyState
      title={t('未找到', 'Not found')}
      body={t(
        '它可能已经被丢弃、重新发布成了新的草稿，或不在当前筛选范围内。',
        'It may have been discarded, re-proposed as a new draft, or fall outside the current filter.',
      )}
      testId="catalog-detail-missing"
    />
  );
}

// -------------------------------------------------------------------------------------------
// Operations
// -------------------------------------------------------------------------------------------

/** "Proposed by" on a Skill / Procedure detail. The owner and builders see every draft (D-26 rule,
 *  kernel application/worker/draft-visibility.ts) — a member's Worker-proposed Skill is reviewed
 *  here — so the detail names whose draft it is; the chip resolves the name itself. */
export function proposerItem(
  http: CapabilityCaller,
  proposedBy: string,
  t: Translate,
  testId: string,
): KeyValueItem {
  return {
    key: 'proposedBy',
    label: t('提议者', 'Proposed by'),
    value: <RefChip kind="principal" id={proposedBy} http={http} size="s" testId={testId} />,
  };
}

/** `discard_draft` stays the proposer's own act, so a reviewer looking at someone else's draft is
 *  not offered it. Unknown either side (an older kernel, `get_workspace` not loaded) keeps the
 *  action, as before. */
export function isOwnDraftOrUnknown(
  row: { readonly proposedBy?: string },
  callerPrincipalId: string | null,
): boolean {
  return (
    row.proposedBy === undefined ||
    callerPrincipalId === null ||
    row.proposedBy === callerPrincipalId
  );
}

/** E2-0b (review #493 on #764, F2): 「拒绝」 is offered on a pending Skill / Procedure draft
 *  someone else proposed — its own proposer discards it — unless the caller is proven not to be
 *  one of its reviewers (`provenNotDraftReviewer`: the owner, or the proposer of the version in
 *  use). The role floor is `can('reject_draft')`'s. */
export function offersReject(
  row: {
    readonly status: string;
    readonly proposedBy?: string;
    readonly inUse?: { readonly proposedBy?: string };
  },
  role: WorkspaceRole,
  callerPrincipalId: string | null,
): boolean {
  if (row.status !== 'draft') return false;
  if (callerPrincipalId !== null && row.proposedBy === callerPrincipalId) return false;
  return !provenNotDraftReviewer(row, role, callerPrincipalId);
}

/**
 * D-24 (kernel `publish-authority.ts`): which of Publish / Deprecate this row withholds because
 * the caller is proven neither its proposer nor the owner (`provenNotProposer`) — the kernel
 * refuses those with 403 `not_proposer`. Only an action the role could otherwise take is
 * withheld (the role floor is `useRoleCan`'s own). `live`: an Operation revision draft's
 * published version, which publishing it also deprecates — the caller needs authority over it too.
 */
export function proposerOnlyFor(
  row: { readonly status: string; readonly proposedBy?: string },
  role: WorkspaceRole,
  callerPrincipalId: string | null,
  roleCan: { readonly publish: boolean; readonly deprecate: boolean },
  live?: { readonly proposedBy?: string },
): ProposerOnlyAction | null {
  if (row.status === 'draft' && roleCan.publish) {
    if (provenNotProposer(row, role, callerPrincipalId)) return 'publish';
    if (live !== undefined && provenNotProposer(live, role, callerPrincipalId)) return 'replace';
  }
  if (
    row.status === 'published' &&
    roleCan.deprecate &&
    provenNotProposer(row, role, callerPrincipalId)
  ) {
    return 'deprecate';
  }
  return null;
}

/** Said where Publish / Deprecate would have been (D-24), so the action is not just missing. */
export function ProposerOnlyHint({ action }: { readonly action: ProposerOnlyAction }) {
  const t = useT();
  return (
    <span className="text-3 text-small" data-testid="catalog-proposer-only">
      {proposerOnlyText(action, t)}
    </span>
  );
}

/**
 * UX acceptance of #764 (P2-1): a family with a pending draft lists as that draft (the latest
 * version the owner and builders see), so the published version still in use is named beside it:
 * on the draft, which version stays in use until it is published, with a way to open it; on that
 * version (opened from the draft, read-only), the draft waiting beside it, with the way back.
 */
export function FamilyVersionNote({
  kind,
  draftVersion,
  inUseVersion,
  showing,
  onOpen,
}: {
  readonly kind: 'skill' | 'procedure';
  readonly draftVersion: number;
  readonly inUseVersion: number;
  /** Which of the two this detail shows. */
  readonly showing: 'draft' | 'inUse';
  readonly onOpen: () => void;
}) {
  const t = useT();
  if (showing === 'draft') {
    return (
      <Notice testId={`${kind}-detail-in-use-note`}>
        <p>
          {kind === 'skill'
            ? t(
                `已发布的 v${inUseVersion} 仍在用：Worker 挂载的是它，这份草稿 v${draftVersion} 发布后才改用新版本。`,
                `Published v${inUseVersion} is still in use: Workers mount it until this draft, v${draftVersion}, is published.`,
              )
            : t(
                `已发布的 v${inUseVersion} 仍在用：从这个流程发起的目标用的是它，这份草稿 v${draftVersion} 发布后才改用新版本。`,
                `Published v${inUseVersion} is still in use: goals made from this Procedure use it until this draft, v${draftVersion}, is published.`,
              )}
        </p>
        <Button
          variant="ghost"
          size="s"
          onClick={onOpen}
          data-testid={`${kind}-detail-open-in-use`}
        >
          {t(`查看在用的 v${inUseVersion}`, `See v${inUseVersion}, the one in use`)}
        </Button>
      </Notice>
    );
  }
  return (
    <Notice testId={`${kind}-detail-pending-draft-note`}>
      <p>
        {kind === 'skill'
          ? t(
              `这是在用的 v${inUseVersion}（只读）。这个 Skill 还有一份待发布的草稿 v${draftVersion}。`,
              `This is v${inUseVersion}, the one in use (read-only). This Skill also has a draft, v${draftVersion}, waiting to be published.`,
            )
          : t(
              `这是在用的 v${inUseVersion}（只读）。这个流程还有一份待发布的草稿 v${draftVersion}。`,
              `This is v${inUseVersion}, the one in use (read-only). This Procedure also has a draft, v${draftVersion}, waiting to be published.`,
            )}
      </p>
      <Button variant="ghost" size="s" onClick={onOpen} data-testid={`${kind}-detail-open-draft`}>
        {t(`回到草稿 v${draftVersion}`, `Back to draft v${draftVersion}`)}
      </Button>
    </Notice>
  );
}

/** UX acceptance of #764 (P2-1): a list row's version line — the draft and the version in use
 *  beside it when there is one. */
export function familyVersionLine(
  row: { readonly version: number; readonly inUse?: { readonly version: number } },
  t: Translate,
): ReactNode {
  if (!row.inUse) return `v${row.version}`;
  return (
    <span data-testid="catalog-row-in-use">
      {t(
        `v${row.inUse.version} 已发布（在用）· v${row.version} 草稿待发布`,
        `v${row.inUse.version} published (in use) · v${row.version} draft pending`,
      )}
    </span>
  );
}
