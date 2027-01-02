import { visibleLines } from '@nexttime/shared';
import { useId, useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useFocusWhenKeyLost, useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { isDecidable } from '../../lib/action-card.js';
import {
  alwaysAllowOffer,
  alwaysAllowStaleRequestText,
  alwaysAllowUnpublishedText,
  requestDefinitionText,
} from '../../lib/always-allow.js';
import { decisionHolds } from '../../lib/approval-lists.js';
import { auditHref } from '../../lib/audit.js';
import { credentialReviewCount, credentialReviewPaths } from '../../lib/credential-review.js';
import {
  DECISION_REASON_MAX_LENGTH,
  decisionReasonCountText,
  decisionReasonText,
} from '../../lib/decision-reason.js';
import { waitedText } from '../../lib/decisions.js';
import {
  actionKindLabel,
  actionKindRaw,
  actionKindTagText,
  formatDateTime,
  formatRelative,
  shortId,
} from '../../lib/format.js';
import type { ActionRequestRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { actorRuntimeLabel, policyDecisionLabel } from '../../lib/labels.js';
import { approvalNudgeText, approvalPageUrl } from '../../lib/nudge.js';
import { plannedActionText } from '../../lib/planned-action.js';
import {
  actionTargetHoldsText,
  actionTargetOrSystemText,
  actionTargetText,
} from '../../lib/queue-scope.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { useCopy } from '../kit/copy-text-button.js';
import { CredentialReview } from '../kit/credential-review.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field, describedBy } from '../kit/field.js';
import { Icon } from '../kit/icon.js';
import { InfoTip, WithInfoTip } from '../kit/info-tip.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RefChip } from '../kit/ref-chip.js';
import { RowMenu } from '../kit/row-menu.js';
import { SameNameId } from '../kit/same-name-id.js';
import { StatusChip } from '../kit/status-chip.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Textarea } from '../kit/textarea.js';
import { ActionFailureNotice, FailureReasonText, FailureReasonWhere } from './ActionFailure.js';
import { ActionWaitingNotice } from './ActionWaiting.js';
import { ApprovalParams } from './ApprovalParams.js';
import { NudgeButton } from './NudgeButton.js';
import { RequestOrigin } from './RequestOrigin.js';
import { RequesterAccountNotice } from './RequesterAccountNotice.js';
import { nameOf, resourceScopeLabel } from './useDirectoryNames.js';
import type { OperationDescription } from './useOperationDescription.js';

export interface ApprovalDecisionInput {
  readonly actionRequestId: string;
  readonly reason: string | undefined;
  /** "总是允许 Always allow this kind" — approve, then `set_auto_approved_action_kind` (the
   *  pre-S6-A semantics of the same checkbox, kept: the two are one gesture). */
  readonly alwaysAllow: boolean;
  /** The reader ticked 「已核对凭据」 (decision 2026-10-09 "二次确认"); absent means `false`. */
  readonly credentialsReviewed?: boolean;
}

export interface ApprovalDetailProps {
  readonly row: ActionRequestRow;
  readonly principalNames?: ReadonlyMap<string, string>;
  readonly gatekeeperNames?: ReadonlyMap<string, string>;
  /** Ids whose name another gate or member also has: the system's name then carries its short id. */
  readonly sameNames?: ReadonlySet<string>;
  /** What the published definition this request was made under says the action does
   *  (`useOperationDescription`). */
  readonly operation?: OperationDescription | null;
  /** `false` hides "总是允许" — `set_auto_approved_action_kind` is operator+, and the session has
   *  already been told 403 for it (hooks/usePermissions). */
  readonly canAlwaysAllow: boolean;
  /** The reader's own principal (`hooks/useWorkspaceIdentity`), when known — a request made on
   *  their behalf that may not be self-approved gets no decision controls (kernel decide.ts
   *  `SelfApprovalNotAllowedError`, which refuses reject as well as approve). */
  readonly callerPrincipalId?: string | null;
  /** The reader is the workspace owner (`hooks/useWorkspaceIdentity`): with the requester, the one
   *  who may open the goal a step's request came from (`RequestOrigin`, D-21). */
  readonly callerIsOwner?: boolean;
  /** The confirmed decision — throws so the confirm stays open with the kernel's error (awaited
   *  so the direct low/medium Approve's own button shows busy while it is in flight). */
  readonly onApprove: (input: ApprovalDecisionInput) => Promise<void>;
  readonly onReject: (input: Omit<ApprovalDecisionInput, 'alwaysAllow'>) => Promise<void>;
  /** The most recent error from a *direct* (no-confirm, low/medium blast radius) decision on this
   *  request — a confirm-gated decision's own error renders inline in the confirm instead. */
  readonly error: unknown | null;
  /** The confirm's own state, owned by the page (`ApprovalQueuePage`) rather than this component:
   *  an optimistic decision (`moveToDecided`) can, for one render, leave the row findable in
   *  neither the page's `pendingRows` nor its `decided` map — during which the page falls back to
   *  a skeleton instead of mounting this component. Keeping `pending` here would lose it (and the
   *  open popover) across that remount; lifted to the page, it survives. */
  readonly pending: PendingConfirm | null;
  readonly onPendingChange: (pending: PendingConfirm | null) => void;
}

export type PendingConfirm =
  | {
      readonly kind: 'approve';
      readonly reason: string | undefined;
      readonly alwaysAllow: boolean;
      readonly credentialsReviewed: boolean;
    }
  | { readonly kind: 'reject'; readonly reason: string | undefined };

/**
 * components/approvals/ApprovalDetail (console redesign P3-4 V6 "审批中心"; S6-A B2 / C25, S8
 * W1-A7 — docs/console-completion-plan.md §5.8 "确认态"; audit S13): one ActionRequest's detail.
 * Rendered as the wide layout's detail pane content and, unchanged, as the narrow layout's
 * `kit/sheet` content (`ApprovalQueuePage` decides which).
 *
 * Batch 11a (docs/console/modules-design-2026-12-24.md 11.6), from top to bottom: how far it
 * reaches and how long it waits; what waits on it, or how it ended; 「会发生什么」, from the request
 * and its published definition only, never the agent's own words; 「谁在请求」; the technical
 * details, folded; and the decision, pinned to the bottom of the panel.
 *
 * Decision semantics are unchanged from the pre-redesign card (§5.9 principle 4): low/medium
 * Approve calls `onApprove` directly; a high-blast-radius Approve and every Reject set `pending`
 * via `onPendingChange` and go through `kit/confirm` (`medium` tier, never `irreversible` — that
 * tier is an open maintainer decision, not part of this slice) anchored to the decision footer.
 * `approve{reason?}` / `reject{reason?}` payloads are unchanged. The reason is mandatory (and
 * validated in place, mirroring the kernel's own 400 `reason_required`) only for a high-impact
 * Approve — Reject and low/medium Approve both accept an empty reason.
 */
export function ApprovalDetail({
  row,
  principalNames,
  gatekeeperNames,
  sameNames = NONE,
  operation = null,
  canAlwaysAllow,
  callerPrincipalId,
  callerIsOwner = false,
  onApprove,
  onReject,
  error,
  pending,
  onPendingChange,
}: ApprovalDetailProps) {
  // Legacy 500: the decision buttons are disabled while it runs, so a refusal left focus on <body>
  // — focus goes to the banner that says why.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(error);
  const t = useT();
  const [reason, setReason] = useState('');
  const reasonCount = decisionReasonCountText(reason.length, t);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [credentialsReviewed, setCredentialsReviewed] = useState(false);
  const { outcome: copyOutcome, copy } = useCopy();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();

  const decidable = isDecidable(row.status);
  // Deciding takes the buttons away: focus goes to what was decided, once a confirm has closed —
  // and, when the kernel refuses and the request waits again, to the banner that says why.
  const decisionRef = useRef<HTMLHeadingElement>(null);
  useFocusWhenKeyLost(pending !== null ? null : decidable ? 'waiting' : 'over', (before) =>
    before === 'waiting' ? decisionRef.current : submitErrorRef.current,
  );
  const blocking = row.awaitDecision && decidable;
  // GO19b: an action of the goal's plan, asked for by the platform: no Worker waits for the answer.
  const planned = row.fromGoalStep?.planned !== undefined;
  // Dead-end sweep of #592: the kernel refuses both decisions from the requester themselves when
  // the policy says requesters may not approve (`requesterCanApprove === false`; a high blast
  // radius by default) — the owner is not exempt. Say whose decision it is instead of offering
  // buttons that can only fail.
  const ownRequestLocked =
    decidable &&
    row.requesterCanApprove === false &&
    callerPrincipalId !== undefined &&
    callerPrincipalId !== null &&
    row.onBehalfOf === callerPrincipalId;
  const decided = row.decidedBy !== undefined && row.decidedBy !== null;
  const decisionReason = row.decisionReason ?? null;
  const reasonRequired = row.blastRadius === 'high';
  // R-20 / D-15: a `high` blast radius is never auto-approved (kernel I8 refuses the rule too), so
  // there is no rule to offer — the chat card already hid it.
  // Legacy 218 (UX acceptance of #592): "总是允许" allows the definition this request was made
  // against, and only while it is the one published (`lib/always-allow`). A request made under an
  // earlier one, or on an Operation with no published version, gets no offer (the kernel would
  // write no rule: 409 / 404), and the page says why — never an option refused after it is clicked.
  const alwaysAllowPossible = canAlwaysAllow && row.blastRadius !== 'high';
  const { offer, block, coveredVersion } = alwaysAllowOffer(row.publishedDefinition);
  const offerAlwaysAllow = alwaysAllowPossible && offer;
  const alwaysAllowBlock = alwaysAllowPossible ? block : null;
  const publishedVersion = row.publishedDefinition?.version ?? null;
  const alwaysAllowChosen = offerAlwaysAllow && alwaysAllow;
  const gateName = nameOf(gatekeeperNames, row.gatekeeperId) ?? row.gatekeeperId;
  // The kernel's count (the wire row's, else its 400 on a first attempt) — never the console's own.
  const suspectedSecretValues = row.suspectedSecretValues ?? credentialReviewCount(error) ?? 0;
  const suspectedSecretPaths = row.suspectedSecretPaths ?? credentialReviewPaths(error);
  const reviewed = suspectedSecretValues > 0 && credentialsReviewed;
  const approveBlocked = suspectedSecretValues > 0 && !credentialsReviewed;
  // #541 review N2: an operator works this page but cannot read the audit log.
  const canOpen = useCanOpen();
  const provenance = auditHref({
    actionRequestId: row.id,
    ...(row.approvalDecisionId ? { nodeId: row.approvalDecisionId } : {}),
  });

  /** low / medium → straight to the call (§5.9 principle 4 "中 · 可逆 → 一键批准"); high, or any
   *  approval that also writes the "总是允许" rule (R-20: it outlives this request and covers every
   *  requester, so it is never one click) → the confirm first. Resolves immediately either way
   *  (never awaits the real call) so `decide`'s own busy flag never sits spinning for however long
   *  the confirm stays open — the page-owned `error` prop is the one channel for a direct call's
   *  rejection; a confirmed call instead lets `runConfirm` re-throw into `Confirm`, which shows
   *  the error inline and keeps the popover open. */
  function requestApprove(reasonValue: string | undefined): void {
    if (row.blastRadius === 'high' || alwaysAllowChosen) {
      onPendingChange({
        kind: 'approve',
        reason: reasonValue,
        alwaysAllow: alwaysAllowChosen,
        credentialsReviewed: reviewed,
      });
      return;
    }
    onApprove({
      actionRequestId: row.id,
      reason: reasonValue,
      alwaysAllow: false,
      credentialsReviewed: reviewed,
    }).catch(() => {});
  }

  function requestReject(reasonValue: string | undefined): void {
    onPendingChange({ kind: 'reject', reason: reasonValue });
  }

  async function decide(kind: 'approve' | 'reject'): Promise<void> {
    const trimmed = reason.trim();
    if (kind === 'approve' && reasonRequired && trimmed === '') {
      setReasonError(
        t('高影响动作必须填写批准理由', 'A reason is required for a high-impact action'),
      );
      reasonRef.current?.focus();
      return;
    }
    setReasonError(null);
    setBusy(kind);
    try {
      if (kind === 'approve') await requestApprove(trimmed === '' ? undefined : trimmed);
      else await requestReject(trimmed === '' ? undefined : trimmed);
    } finally {
      setBusy(null);
    }
  }

  async function runConfirm(): Promise<void> {
    if (!pending) return;
    if (pending.kind === 'approve') {
      await onApprove({
        actionRequestId: row.id,
        reason: pending.reason,
        alwaysAllow: pending.alwaysAllow,
        credentialsReviewed: pending.credentialsReviewed,
      });
    } else {
      await onReject({ actionRequestId: row.id, reason: pending.reason });
    }
  }

  // L8a-10: a gate-scoped request (the kernel's only writer stores the gate's id as the scope) reads
  // as "the whole gate", never as the gate's raw id posing as the action's target. S11 GO12: this
  // row is the request's approval scope (what auto-approval and always-allow match on), labelled so
  // — 「目标」 is the instance the queue scope row below names.
  const scopeLabel = resourceScopeLabel(row, gatekeeperNames);
  const systemName = nameOf(gatekeeperNames, row.gatekeeperId);
  const system = (
    <span>
      {systemName ?? shortId(row.gatekeeperId)}
      <SameNameId id={row.gatekeeperId} same={sameNames} />
    </span>
  );
  const requester = row.onBehalfOf !== undefined ? nameOf(principalNames, row.onBehalfOf) : null;
  // What the sentence names as acted on: the instance the request recorded, else its approval
  // scope — or nothing, when it names neither.
  const object = row.target ? actionTargetText(row.target, t) : scopeLabel;
  // Legacy 216 ①: the definition the request was made under, for every approver — unless the
  // sentence on why always-allow is not offered already says it (a stale or unpublished one).
  // One that is not the definition published now is part of what is being approved, so it stands
  // with the action; the ordinary case is a technical detail.
  const blockSaid = decidable && !ownRequestLocked ? alwaysAllowBlock : null;
  const definitionText =
    blockSaid === 'stale' || blockSaid === 'unpublished'
      ? null
      : requestDefinitionText(row.publishedDefinition, t);
  const definition =
    definitionText !== null ? (
      <span data-testid="approval-definition">{definitionText}</span>
    ) : null;
  const definitionIsCurrent = row.publishedDefinition?.requestIsCurrent === true;

  const plannedText = plannedActionText(
    row,
    callerPrincipalId != null && row.onBehalfOf === callerPrincipalId,
    t,
  );
  const actingTip = infoTip('approvalOnBehalfOf', t);
  const requestItems: KeyValueItem[] = [
    {
      key: 'requester',
      label: (
        <WithInfoTip topic={actingTip.topic} tip={actingTip.text}>
          <span>{t('请求人', 'Requester')}</span>
        </WithInfoTip>
      ),
      value: (
        <span className="stack-s">
          <span className="row-wrap">
            {row.onBehalfOf !== undefined ? (
              <RefChip
                kind="principal"
                id={row.onBehalfOf}
                name={requester}
                size="s"
                testId="approval-on-behalf-of"
              />
            ) : null}
            <span className="text-3">
              {t('由', 'Proposed by')}{' '}
              {row.actorRuntime ? (
                <span className="tag tag-wrap">{actorRuntimeLabel(row.actorRuntime, t)}</span>
              ) : (
                t('未知来源', 'an unknown source')
              )}
              {t(' 提出', '')}
            </span>
          </span>
          {/* Legacy 1052: the goal step (and scheduled task) behind it, for an approver who cannot
           *  open the goal or its Task. */}
          <RequestOrigin
            {...(row.fromGoalStep ? { fromGoalStep: row.fromGoalStep } : {})}
            {...(row.fromTrigger ? { fromTrigger: row.fromTrigger } : {})}
            opensGoal={
              callerIsOwner ||
              (callerPrincipalId != null &&
                row.onBehalfOf !== undefined &&
                row.onBehalfOf === callerPrincipalId)
            }
          />
          {plannedText !== null ? (
            <span className="text-2" data-testid="approval-planned">
              {plannedText}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: 'identity',
      label: t('执行身份', 'Runs as'),
      // Which of the two a gate uses is known only when it answered for a pending request
      // (`onBehalfOfAccount`); otherwise the row says what holds for both.
      value:
        row.onBehalfOfAccount !== undefined ? (
          <span className="row-wrap" data-testid="approval-identity">
            <span>
              {requester !== null
                ? t(
                    `${requester}在这个系统上自己的账户`,
                    `${requester}’s own account on this system`,
                  )
                : t('请求人在这个系统上自己的账户', 'The requester’s own account on this system')}
            </span>
            {row.onBehalfOfAccount === 'connected' ? (
              <span className="chip chip-ok chip-s">{t('已连接', 'Connected')}</span>
            ) : (
              <span className="chip chip-warn chip-s">{t('未连接', 'Not connected')}</span>
            )}
          </span>
        ) : (
          <span data-testid="approval-identity">
            {t(
              '由门用它那边的凭证执行，智能体拿不到。',
              'The gate runs it with a credential held on its side; the agent never gets it.',
            )}
          </span>
        ),
    },
    ...(row.policyDecision
      ? [
          {
            key: 'policy',
            label:
              decidable && !ownRequestLocked
                ? t('为什么要你批', 'Why it needs you')
                : t('策略', 'Policy'),
            value: (
              <span>
                {/* Legacy sweep (console batch, 2026-10-16): no raw-value tooltip. */}
                <span data-testid="approval-policy">
                  {policyDecisionLabel(row.policyDecision, t)}
                </span>
                {row.requesterCanApprove === false
                  ? t('，请求人不能自己批。', '; the requester may not approve it.')
                  : null}
              </span>
            ),
          },
        ]
      : []),
    // S11 GO12: while it has not finished, which later requests wait for it: an approver can tell
    // whether deciding it lets the requests behind it go.
    ...(row.target !== undefined && UNFINISHED_STATUSES.has(row.status)
      ? [
          {
            key: 'queue',
            label: t('排队', 'Queue'),
            value: (
              <span data-testid="approval-queue-holds">{actionTargetHoldsText(row.target, t)}</span>
            ),
          },
        ]
      : []),
    {
      key: 'requestedAt',
      label: t('请求于', 'Requested'),
      value: (
        <>
          <time title={formatDateTime(row.requestedAt)}>{formatRelative(row.requestedAt, t)}</time>
          <span className="text-3">
            {' · '}
            <time>{formatDateTime(row.requestedAt)}</time>
          </span>
        </>
      ),
    },
  ];

  const technicalItems: KeyValueItem[] = [
    {
      key: 'request',
      label: t('请求编号', 'Request'),
      // Audit P1-13: this request's own reference, named as such — `name={null}` read as
      // 「未知 / 已删除」 about the very request on screen.
      value: (
        <RefChip kind="actionRequest" id={row.id} name={t('本请求', 'This request')} size="s" />
      ),
    },
    ...(definition !== null && definitionIsCurrent
      ? [{ key: 'definition', label: t('依据定义', 'Definition'), value: definition }]
      : []),
    {
      key: 'kind',
      label: t('能力', 'Capability'),
      value: actionKindRaw(row.actionKindTag),
      mono: true,
    },
    {
      key: 'gatekeeper',
      label: t('门', 'Gate'),
      value: <RefChip kind="gatekeeper" id={row.gatekeeperId} name={systemName} size="s" />,
    },
    {
      key: 'target',
      label: t('审批范围', 'Approval scope'),
      value: scopeLabel ? (
        <span className="mono" data-testid="approval-target" data-volatile="">
          {scopeLabel}
        </span>
      ) : row.resourceScope ? (
        <span data-testid="approval-target">{t('整个门', 'The whole gate')}</span>
      ) : (
        <span className="text-3" data-testid="approval-target">
          {t('未限定资源', 'No resource scope')}
        </span>
      ),
    },
    // S11 GO12: what the gate's queue orders it against — one instance, or the whole system. Its
    // own row: the approval scope above is a different thing (what auto-approval and always-allow
    // match on).
    ...(row.target !== undefined
      ? [
          {
            key: 'queueScope',
            label: t('排队范围', 'Queue scope'),
            value: (
              <span data-testid="approval-queue-target">
                {actionTargetOrSystemText(row.target, t)}
              </span>
            ),
          },
        ]
      : []),
    ...(row.parentWorkerRunId
      ? [
          {
            key: 'workerRun',
            label: t('Worker 运行', 'Worker run'),
            // Legacy 314 sweep: a WorkerRun is no graph Object `resolve_refs` can name.
            value: (
              <RefChip
                kind="object"
                id={row.parentWorkerRunId}
                name={t('发起本请求的运行', 'The run that made this request')}
                size="s"
              />
            ),
          },
        ]
      : []),
  ];

  const blastTip = infoTip('approvalBlastRadius', t);
  const hasParams = row.params !== undefined && Object.keys(row.params).length > 0;
  // What the footer says is missing before 「批准」 goes through.
  const wantsReason = decidable && reasonRequired && reason.trim() === '';
  const stillNeeded = [
    ...(approveBlocked ? [t('核对疑似凭据并勾选', 'tick “Credentials reviewed”')] : []),
    ...(wantsReason ? [t('填写理由', 'a reason')] : []),
  ];
  return (
    <div className="approval-detail" data-testid="approval-detail" data-action-request-id={row.id}>
      <header className="stack-s">
        <div className="approval-detail-top">
          <StatusChip
            machine="blastRadius"
            status={row.blastRadius}
            size="s"
            testId="approval-blast-radius"
          />
          <InfoTip topic={blastTip.topic} className="field-info">
            {blastTip.text}
          </InfoTip>
          {decidable ? (
            // A pending request's state is that it waits: how long says it.
            <time
              className="text-3 text-small whitespace-nowrap"
              title={formatDateTime(row.requestedAt)}
              data-testid="approval-status"
              data-status={row.status}
            >
              {waitedText(row.requestedAt ?? '', t)}
            </time>
          ) : (
            <StatusChip
              machine="actionRequest"
              status={row.status}
              size="s"
              testId="approval-status"
            />
          )}
          <span className="approval-detail-tools">
            {copyOutcome !== null ? (
              <output className="text-3 text-small">
                {copyOutcome === 'copied'
                  ? t('已复制', 'Copied')
                  : t('浏览器不允许复制', 'The browser refused to copy')}
              </output>
            ) : null}
            {canOpen(provenance) !== false ? (
              <Button variant="ghost" size="s" asChild>
                <a href={provenance} data-testid="approval-provenance-link">
                  <Icon name="history" size="s" />
                  {t('查看溯源', 'View provenance')}
                </a>
              </Button>
            ) : null}
            <RowMenu
              rowName={t('这条请求', 'this request')}
              items={[
                {
                  id: 'copy-link',
                  label: t('复制链接', 'Copy link'),
                  onSelect: () => void copy(approvalPageUrl(row.id)),
                },
                {
                  id: 'copy-id',
                  label: t('复制请求编号', 'Copy request id'),
                  onSelect: () => void copy(row.id),
                },
              ]}
              testId="approval-menu"
            />
          </span>
        </div>
        <h2 className="approval-detail-title">
          {actionKindLabel(row.actionKindTag)}
          {scopeLabel ? <span className="approval-detail-scope"> {scopeLabel}</span> : null}
        </h2>
        <p className="approval-detail-code">
          <span className="mono">{actionKindRaw(row.actionKindTag)}</span>
          {' · '}
          {system}
        </p>
      </header>

      <ActionWaitingNotice row={row} testId="approval-waiting" />
      {row.status === 'pending_approval' && row.onBehalfOfAccount === 'not_connected' ? (
        <RequesterAccountNotice
          own={callerPrincipalId != null && row.onBehalfOf === callerPrincipalId}
          gatekeeperId={row.gatekeeperId}
          testId="approval-requester-account"
        />
      ) : null}
      <ActionFailureNotice
        row={row}
        check={{
          system: nameOf(gatekeeperNames, row.gatekeeperId),
          // The Operation's own name, not its humanized label (UX acceptance of #601, P2-3):
          // `stock.adjust` and `stock_adjust` read alike, and this is what a person checks for.
          action: scopeLabel
            ? t(
                `${actionKindTagText(row.actionKindTag)}（${scopeLabel}）`,
                `${actionKindTagText(row.actionKindTag)} (${scopeLabel})`,
              )
            : actionKindTagText(row.actionKindTag),
        }}
        reasonWhere={<FailureReasonWhere actionRequestId={row.id} />}
        testId="approval-failure"
      />

      {blocking && !ownRequestLocked ? (
        <Notice tone="warn" icon={<Icon name="clock" size="s" />} testId="approval-blocking">
          {planned
            ? t(
                '目标停在这一步，等待你的决定。批准后由门直接执行，不经过智能体，也没有谁拿到系统的凭证。',
                'The goal is stopped at this step until you decide. Once approved the gate runs it directly, not through an agent, and nobody gets the system’s credential.',
              )
            : t(
                'Worker 已暂停，等待你的决定。批准后由门执行，智能体拿不到系统的凭证。',
                'The Worker is blocked until you decide. Once approved the gate runs it; the agent never gets the system’s credential.',
              )}
        </Notice>
      ) : null}

      {!decidable ? (
        <section className="approval-section">
          <h3 ref={decisionRef} tabIndex={-1} className="approval-section-title">
            {t('决定与结果', 'Decision and result')}
          </h3>
          <div className="stack-s" data-testid="approval-decision">
            {decided ? (
              <span className="row-wrap">
                <RefChip
                  kind="principal"
                  id={row.decidedBy as string}
                  name={nameOf(principalNames, row.decidedBy as string)}
                  size="s"
                  testId="approval-decided-by"
                />
                {row.decidedAt ? (
                  <time className="text-3" title={formatDateTime(row.decidedAt)}>
                    {formatRelative(row.decidedAt, t)}
                  </time>
                ) : null}
              </span>
            ) : (
              <span className="text-3">{noPersonDecided(row, t)}</span>
            )}
            {decisionReason ? (
              <span className="pre-wrap" data-testid="approval-decision-reason">
                {decisionReasonText(decisionReason, t).text}
              </span>
            ) : null}
            <RedactedNote value={decisionReason} testId="approval-decision-reason-redacted" />
          </div>
          {row.executedAt || row.failedAt ? (
            <KeyValue
              className="approval-facts"
              items={[
                ...(row.executedAt
                  ? [
                      {
                        key: 'executedAt',
                        label: t('执行于', 'Executed'),
                        value: formatDateTime(row.executedAt),
                      },
                    ]
                  : []),
                ...(row.failedAt
                  ? [
                      {
                        key: 'failedAt',
                        label: <span className="text-danger">{t('失败于', 'Failed')}</span>,
                        value: <span className="text-danger">{formatDateTime(row.failedAt)}</span>,
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </section>
      ) : null}

      <section className="approval-section">
        <h3 className="approval-section-title">
          {decisionHolds('undecided', row.status)
            ? t('会发生什么', 'What happens')
            : t('请求做什么', 'What was requested')}
        </h3>
        <p className="approval-sentence" data-testid="approval-sentence">
          {object
            ? t(
                <>
                  {'在 '}
                  <strong>{system}</strong>
                  {` 上执行「${actionKindLabel(row.actionKindTag)}」，对象是 `}
                  <strong>{object}</strong>。
                </>,
                <>
                  {`Runs “${actionKindLabel(row.actionKindTag)}” on `}
                  <strong>{system}</strong>
                  {', acting on '}
                  <strong>{object}</strong>.
                </>,
              )
            : t(
                <>
                  {'在 '}
                  <strong>{system}</strong>
                  {` 上执行「${actionKindLabel(row.actionKindTag)}」。`}
                </>,
                <>
                  {`Runs “${actionKindLabel(row.actionKindTag)}” on `}
                  <strong>{system}</strong>.
                </>,
              )}
        </p>
        {definition !== null && !definitionIsCurrent ? (
          <p className="text-small text-2 m-0">{definition}</p>
        ) : null}
        {blockSaid === 'stale' &&
        publishedVersion !== null &&
        row.publishedDefinition !== undefined ? (
          <p className="field-hint" data-testid="approval-always-allow-stale">
            {alwaysAllowStaleRequestText(t, {
              ...row.publishedDefinition,
              version: publishedVersion,
            })}
          </p>
        ) : null}
        {blockSaid === 'unpublished' ? (
          <p className="field-hint" data-testid="approval-always-allow-unpublished">
            {alwaysAllowUnpublishedText(t, row.actionKindTag, gateName)}
          </p>
        ) : null}
        {operation !== null ? (
          <div className="text-small text-2" data-testid="approval-operation-description">
            <FailureReasonText
              reason={visibleLines(operation.text)}
              truncated={false}
              where={null}
              label={t(
                `已发布的 v${operation.version} 定义这样说明：`,
                `The published v${operation.version} definition says: `,
              )}
            />
          </div>
        ) : null}
        {hasParams ? (
          <ApprovalParams params={row.params} planned={row.fromGoalStep?.planned} />
        ) : (
          <p className="text-small text-3 m-0">{t('没有参数。', 'No parameters.')}</p>
        )}
        {decidable && !ownRequestLocked ? (
          <CredentialReview
            count={suspectedSecretValues}
            paths={suspectedSecretPaths}
            subject="approve"
            checked={credentialsReviewed}
            onChange={setCredentialsReviewed}
            disabled={busy !== null}
          />
        ) : null}
      </section>

      <section className="approval-section">
        <h3 className="approval-section-title">{t('谁在请求', 'Who is asking')}</h3>
        <KeyValue items={requestItems} className="approval-facts" />
      </section>

      <details className="approval-technical" data-testid="approval-technical">
        <summary>
          <Icon name="chevron-right" size="s" className="icon-chevron" />
          {t(
            '技术细节：请求编号、定义版本、能力名',
            'Technical details: request id, definition version, capability name',
          )}
        </summary>
        <KeyValue items={technicalItems} className="approval-facts" />
      </details>

      {decidable && !ownRequestLocked ? (
        <div className="stack-s">
          {offerAlwaysAllow ? (
            <label className="checkbox" data-testid="approval-always-allow-option">
              <input
                type="checkbox"
                checked={alwaysAllow}
                onChange={(event) => setAlwaysAllow(event.target.checked)}
              />
              <span>
                {t(
                  `总是允许门「${gateName}」上的 ${actionKindTagText(row.actionKindTag)}：今后任何人发起都自动批准，不只是这次请求。`,
                  `Always allow ${actionKindTagText(row.actionKindTag)} on gate “${gateName}”: from now on it is auto-approved for every requester, not only this request.`,
                )}
                {coveredVersion !== null
                  ? t(
                      `只对现在发布的 v${coveredVersion} 有效；以后发布新版本，请求会重新走审批。`,
                      ` It covers the v${coveredVersion} published now; once a new version is published, requests go back through approval.`,
                    )
                  : null}
              </span>
            </label>
          ) : null}
          <p className="text-3 text-small m-0">
            {t(
              '批准即写入审计：操作者、代表者、目标、参数与理由。',
              'Approving writes to the audit log: the actor, on-behalf-of principal, target, parameters and reason.',
            )}
          </p>
        </div>
      ) : null}

      {/* Always mounted — unlike the read-only "决定" section above, this is never wrapped in
          `{decidable ? ... : null}`: the optimistic decision (`moveToDecided` in
          `useApprovalQueue`) flips `row.status` (and so `decidable`) to a decided value the
          instant the confirmed call starts, *before* it settles — an approve/reject already in
          flight through this very `Confirm`. Unmounting `Confirm` at that moment would discard its
          own in-flight `busy`/`error` state (`kit/confirm`'s `useConfirmRun`) a render before the
          kernel's rejection ever reaches it, silently dropping the inline error and reopening the
          popover empty. Only `anchor`'s content (the footer) is conditional on `decidable`; the
          popover itself, and whichever `pending` decision opened it, are unaffected by that flip.
          The box around it is always there too, for the same reason. */}
      <div className={decidable ? 'approval-footer' : undefined}>
        {/* A 400 credentials_review_required is answered by the confirmation it opened above. */}
        {error !== null && error !== undefined && credentialReviewCount(error) === null ? (
          <div ref={submitErrorRef} tabIndex={-1}>
            <ErrorBanner error={error} testId="approval-decision-error" />
          </div>
        ) : null}
        {decidable && !ownRequestLocked ? (
          <div className="approval-reason">
            <Field
              id={reasonId}
              label={t('理由', 'Reason')}
              required={reasonRequired}
              hint={
                reasonError
                  ? undefined
                  : reasonRequired
                    ? t(
                        '高影响必填，会写进审计',
                        'Required to approve a high-impact action; it is audited',
                      )
                    : t('可选，会写进审计', 'Optional; it is audited')
              }
              error={reasonError}
            >
              <Textarea
                id={reasonId}
                ref={reasonRef}
                maxRows={5}
                placeholder={
                  reasonRequired
                    ? t(
                        '写下你为什么批准，例如：已在演练环境验证，现在是低峰',
                        'Why you approve it, e.g. rehearsed already, and it is off-peak now',
                      )
                    : undefined
                }
                aria-label={t('理由', 'Reason')}
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value);
                  if (reasonError) setReasonError(null);
                }}
                invalid={reasonError !== null}
                aria-describedby={describedBy(reasonId, !reasonError, reasonError !== null)}
                maxLength={DECISION_REASON_MAX_LENGTH}
                data-testid="approval-reason"
                data-discard-guard
              />
            </Field>
            {reasonCount !== null ? (
              <p
                className="text-3 text-small m-0"
                aria-live="polite"
                data-testid="approval-reason-count"
              >
                {reasonCount}
              </p>
            ) : null}
          </div>
        ) : null}
        <Confirm
          tier="medium"
          open={pending !== null}
          onOpenChange={(open) => {
            if (!open) onPendingChange(null);
          }}
          anchor={
            decidable && ownRequestLocked ? (
              <Notice testId="approval-own-request">
                {t(
                  '这条请求是代表你发起的，策略不允许发起人自己批准或拒绝（高影响的动作默认如此），所以这里没有决定按钮：要由另一位有审批权的人决定。',
                  'This request was made on your behalf, and the policy does not let the requester approve or reject it (the default for high-impact actions), so there are no decision buttons here: someone else with approval rights decides.',
                )}
                {/* Design review P1-9: send whoever decides a one-line reminder with this link. */}
                <div className="action-card-nudge">
                  <NudgeButton
                    text={approvalNudgeText(
                      {
                        kindText: actionKindTagText(row.actionKindTag),
                        // L8a-10: the scope is the gate's own id unless it says more; name the gate.
                        target: scopeLabel ?? nameOf(gatekeeperNames, row.gatekeeperId),
                        url: approvalPageUrl(row.id),
                      },
                      t,
                    )}
                    testId="approval-nudge"
                  />
                </div>
              </Notice>
            ) : decidable ? (
              <div className="approval-footer-bar">
                {stillNeeded.length > 0 ? (
                  <span className="approval-still-needed">
                    <Icon name="info" size="s" />
                    <StillNeeded
                      items={stillNeeded}
                      hidden={busy !== null}
                      testId="approval-still-needed"
                    />
                  </span>
                ) : null}
                <Button
                  variant="secondary"
                  className="text-danger"
                  aria-busy={busy === 'reject'}
                  disabled={busy !== null}
                  onClick={() => void decide('reject')}
                  data-testid="approval-reject"
                >
                  {t('拒绝…', 'Reject…')}
                </Button>
                {/* Without the reason a high-impact approval needs it stays pressable: pressing it
                  puts the reader in the reason box and says so there. */}
                <Button
                  variant="primary"
                  aria-busy={busy === 'approve'}
                  aria-disabled={wantsReason || undefined}
                  disabled={approveBlocked || busy !== null}
                  onClick={() => void decide('approve')}
                  data-testid="approval-approve"
                >
                  {t('批准', 'Approve')}
                </Button>
              </div>
            ) : null
          }
          title={
            pending?.kind === 'reject'
              ? t(
                  `拒绝 ${actionKindLabel(row.actionKindTag)}`,
                  `Reject: ${actionKindLabel(row.actionKindTag)}`,
                )
              : pending?.alwaysAllow
                ? t(
                    `批准并总是允许 ${actionKindLabel(row.actionKindTag)}`,
                    `Approve and always allow: ${actionKindLabel(row.actionKindTag)}`,
                  )
                : t(
                    `批准高影响动作 ${actionKindLabel(row.actionKindTag)}`,
                    `Approve a high-impact action: ${actionKindLabel(row.actionKindTag)}`,
                  )
          }
          description={
            pending?.kind === 'reject'
              ? planned
                ? t(
                    '拒绝后这个动作不会执行，目标停在这一步，由请求人决定怎么继续；请求进入历史，理由写入审计。',
                    'The action will not run, and the goal stops at this step for its requester to decide how to go on; the request moves to History and the reason is audited.',
                  )
                : t(
                    '拒绝后 Worker 不会执行该动作；请求进入历史，理由写入审计。',
                    'The Worker will not run this action; the request moves to History and the reason is audited.',
                  )
              : pending?.alwaysAllow
                ? t(
                    `批准后门立即执行这次请求，并写入一条自动批准规则：今后门「${gateName}」上的 ${actionKindTagText(row.actionKindTag)} 不论谁发起都直接执行，不再进入审批队列。规则只对这次请求所依据的定义${coveredVersion !== null ? `（v${coveredVersion}）` : ''}有效，以后发布新版本会重新走审批；其他门上的同名动作不受影响。规则可在「模型与配额 → 审批策略」中关闭。`,
                    `The gate executes this request now, and an auto-approval rule is written: from now on ${actionKindTagText(row.actionKindTag)} on gate “${gateName}” runs without approval for every requester. The rule covers only the definition this request was made under${coveredVersion !== null ? ` (v${coveredVersion})` : ''} — a later version goes back through approval — and the same name on other gates is not affected. Turn the rule off under Models & Quotas → Approval rules.`,
                  )
                : t(
                    '批准后门立即执行该动作，无法撤回；理由写入审计。',
                    'The gate executes this immediately after approval; it cannot be recalled. The reason is audited.',
                  )
          }
          target={
            scopeLabel ??
            nameOf(gatekeeperNames, row.gatekeeperId) ??
            actionKindTagText(row.actionKindTag)
          }
          impact={
            pending ? confirmImpact(pending, row, principalNames, gatekeeperNames, t) : undefined
          }
          confirmLabel={
            pending?.kind === 'reject'
              ? t('确认拒绝', 'Reject')
              : pending?.alwaysAllow
                ? t('批准并总是允许', 'Approve and always allow')
                : t('确认批准', 'Approve')
          }
          danger={
            pending?.kind === 'reject' ||
            row.blastRadius === 'high' ||
            (pending?.kind === 'approve' && pending.alwaysAllow)
          }
          onConfirm={runConfirm}
          testId="approval-confirm"
        >
          {pending?.kind === 'reject' ? (
            <QuickReasons
              reason={pending.reason}
              onChange={(next) => onPendingChange({ kind: 'reject', reason: next })}
            />
          ) : null}
          {pending ? (
            <KeyValue
              items={[
                {
                  key: 'request',
                  label: t('请求', 'Request'),
                  // Legacy 314: named as the request on screen — `name={null}` with nothing to
                  // resolve it read 「未知 / 已删除」 about a request that exists.
                  value: (
                    <RefChip
                      kind="actionRequest"
                      id={row.id}
                      name={t('本请求', 'This request')}
                      size="s"
                    />
                  ),
                },
                {
                  key: 'reason',
                  label: t('理由', 'Reason'),
                  value: (
                    <span className="pre-wrap" data-testid="approval-confirm-reason">
                      {pending.reason ?? <span className="text-3">{t('（无）', '(none)')}</span>}
                    </span>
                  ),
                },
                ...(pending.kind === 'approve' && pending.alwaysAllow
                  ? [
                      {
                        key: 'alwaysAllow',
                        label: t('总是允许', 'Always allow'),
                        value: (
                          <span data-testid="approval-confirm-always-allow-scope">
                            {t(`门「${gateName}」上的 `, `On gate “${gateName}”, `)}
                            <code title={actionKindRaw(row.actionKindTag)}>
                              {actionKindTagText(row.actionKindTag)}
                            </code>{' '}
                            {coveredVersion !== null
                              ? t(
                                  `今后对所有发起人自动批准（只对 v${coveredVersion}）`,
                                  `will be auto-approved for every requester (v${coveredVersion} only)`,
                                )
                              : t(
                                  '今后对所有发起人自动批准（只对这次请求的定义）',
                                  'will be auto-approved for every requester (this request’s definition only)',
                                )}
                          </span>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </Confirm>
      </div>
    </div>
  );
}

const NONE: ReadonlySet<string> = new Set();

/** The three reasons people give most for a refusal (docs/console/design-gap-2026-12-23.md 9.6),
 *  one press each, in the confirm that already shows the reason going out. Not offered over a
 *  reason the person typed. Pressed again, it is taken back. */
function QuickReasons({
  reason,
  onChange,
}: {
  readonly reason: string | undefined;
  readonly onChange: (reason: string | undefined) => void;
}) {
  const t = useT();
  const reasons = [
    t('范围太大，先缩小', 'Too broad; narrow it first'),
    t('换个时间再做', 'Do it at another time'),
    t('先在演练环境试', 'Try it in a rehearsal environment first'),
  ];
  if (reason !== undefined && !reasons.includes(reason)) return null;
  return (
    <>
      <fieldset
        className="approval-quick-reasons"
        aria-label={t('常用理由', 'Common reasons')}
        data-testid="approval-quick-reasons"
      >
        {reasons.map((text) => (
          <Button
            key={text}
            size="s"
            aria-pressed={reason === text}
            onClick={() => onChange(reason === text ? undefined : text)}
          >
            {reason === text ? <Icon name="check" size="s" /> : null}
            {text}
          </Button>
        ))}
      </fieldset>
      <p className="text-3 text-small m-0">
        {t(
          '想自己写理由，先取消，写在「理由」里再拒绝。',
          'To give your own reason, cancel, write it under “Reason”, then reject.',
        )}
      </p>
    </>
  );
}

/** Why no person is named as having decided `row`. */
function noPersonDecided(row: ActionRequestRow, t: Translate): string {
  switch (row.status) {
    case 'denied':
      return t('无人工决定：被策略否决', 'No human decision: denied by policy');
    case 'expired':
      return t('无人工决定：过期了', 'No human decision: it expired');
    case 'withdrawn':
      return t('无人工决定：已撤回', 'No human decision: it was withdrawn');
    default:
      return row.status === 'auto_approved' || row.policyDecision === 'allow'
        ? t('无人工决定：按策略自动批准', 'No human decision: auto-approved by policy')
        : t('没有人工决定的记录', 'No human decision on record');
  }
}

/** S11 GO12: the statuses in which a request still holds back the requests behind it. */
const UNFINISHED_STATUSES: ReadonlySet<string> = new Set([
  'pending_approval',
  'approved',
  'auto_approved',
  'executing',
]);

/** The confirm's impact lines (§5.8 "Approve 高影响时确认文案列出目标资源"). A pure helper, not a
 *  component — takes `t` from its caller. */
function confirmImpact(
  pending: PendingConfirm,
  row: ActionRequestRow,
  principalNames: ReadonlyMap<string, string> | undefined,
  gatekeeperNames: ReadonlyMap<string, string> | undefined,
  t: Translate,
): readonly string[] {
  const lines: string[] = [
    `${t('动作', 'Action')}: ${actionKindTagText(row.actionKindTag)}`,
    `${t('审批范围', 'Approval scope')}: ${
      resourceScopeLabel(row, gatekeeperNames) ??
      (row.resourceScope ? t('整个门', 'the whole gate') : t('未限定', 'no resource scope'))
    }`,
    `${t('门', 'Gate')}: ${gatekeeperNames?.get(row.gatekeeperId) ?? row.gatekeeperId}`,
    `${t('影响级别', 'Impact')}: ${labelText(statusChipStyle('blastRadius', row.blastRadius), t)}`,
  ];
  if (row.onBehalfOf) {
    lines.push(
      `${t('代表', 'On behalf of')}: ${principalNames?.get(row.onBehalfOf) ?? row.onBehalfOf}`,
    );
  }
  if (row.awaitDecision) {
    const approved = pending.kind === 'approve';
    lines.push(
      row.fromGoalStep?.planned !== undefined
        ? approved
          ? t('执行完，目标接着往下走', 'Once it has run, the goal goes on')
          : t('目标停在这一步', 'The goal stops at this step')
        : approved
          ? t('被阻塞的 Worker 将继续运行', 'The blocked Worker resumes')
          : t('被阻塞的 Worker 将收到拒绝', 'The blocked Worker is told no'),
    );
  }
  return lines;
}
