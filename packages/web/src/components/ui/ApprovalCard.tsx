import type { BlastRadius, OperationMode } from '@nexttime/shared';
import { type ReactNode, useId, useRef, useState } from 'react';
import { DECISION_REASON_MAX_LENGTH, decisionReasonCountText } from '../../lib/decision-reason.js';
import { actionKindRaw, actionKindTagText } from '../../lib/format.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { Button } from './Button.js';
import { Field, Textarea } from './Field.js';
import { RefChip } from './RefChip.js';
import { StatusChip } from './StatusChip.js';

export interface ApprovalCardRef {
  readonly id: string;
  readonly name?: string | null;
  readonly href?: string;
}

export interface ApprovalCardProps {
  readonly actionRequestId: string;
  /** The capability / Operation the Worker proposed (`docker.container_stop`, `http.delete`). */
  readonly actionKind: string;
  readonly mode?: OperationMode;
  readonly blastRadius: BlastRadius;
  /** `ActionRequest.status` — rendered as the shared `actionRequest` StatusChip. */
  readonly status?: string;
  /** What the action touches — a resource name, a path, a container id. */
  readonly target: ReactNode;
  readonly gatekeeper?: ApprovalCardRef;
  /** The human the Worker acts for (`ActionRequest.onBehalfOfPrincipal`). */
  readonly onBehalfOf?: ApprovalCardRef;
  /** The policy line that put this request in the queue ("require_approval: execute on prod"). */
  readonly policySummary?: ReactNode;
  /** Parameters block (the caller's redaction-aware `<pre>`), or any extra body. */
  readonly children?: ReactNode;
  /** Defaults to `blastRadius === 'high'` (§5.8 / §12 item 6: reason mandatory for high impact). */
  readonly reasonRequired?: boolean;
  /** "在审批页打开" — the queue page's deep link; omitted when already there. */
  readonly approvalsHref?: string;
  /** The kernel's suspected credential count for the params (decision 2026-10-09 "二次确认").
   *  Above 0 the card offers no Approve / Always allow: approving needs the params in view and an
   *  explicit confirmation, which the approvals page gives — the card says so and links there.
   *  Reject stays. */
  readonly suspectedSecretValues?: number;
  /** Why approving has to wait (what is approved is not on the card yet): Approve and Always allow
   *  are off and say this. Reject stays. */
  readonly approveBlocked?: string | null;
  readonly onApprove?: (reason: string | undefined) => void | Promise<void>;
  readonly onReject?: (reason: string | undefined) => void | Promise<void>;
  /** "总是允许 Always allow this kind" — operator+ only; omit to hide. */
  /** "总是允许": approve this request AND auto-approve its action kind from now on. Receives the
   *  typed reason (if any) so a reason given before choosing this button is not dropped. */
  readonly onAlwaysAllow?: (reason: string | undefined) => void | Promise<void>;
  /** Decided / not actionable: no buttons, status only. */
  readonly readOnly?: boolean;
  readonly testId?: string;
}

/**
 * components/ui/ApprovalCard (S6-A0, §5.9 "ApprovalCard"): the one card the chat thread and the
 * approvals page share — capability, target, on-behalf-of (a `RefChip`), policy summary, blast
 * radius chip, and the four decisions (批准 / 拒绝 / 总是允许 / 在审批页打开). Pure presentation:
 * the callbacks do the calling. The reason textarea is always offered; it is validated as
 * mandatory for approval when `reasonRequired` (default: high blast radius — the kernel enforces
 * the same rule, C25 / §12 item 6, so this is the friendly copy in front of a 400, never the
 * gate).
 */
export function ApprovalCard({
  actionRequestId,
  actionKind,
  mode,
  blastRadius,
  status,
  target,
  gatekeeper,
  onBehalfOf,
  policySummary,
  children,
  reasonRequired,
  approvalsHref,
  suspectedSecretValues = 0,
  approveBlocked = null,
  onApprove,
  onReject,
  onAlwaysAllow,
  readOnly = false,
  testId,
}: ApprovalCardProps) {
  const t = useT();
  const required = reasonRequired ?? blastRadius === 'high';
  const [reason, setReason] = useState('');
  const reasonCount = decisionReasonCountText(reason.length, t);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'approve' | 'reject' | 'always' | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();
  const titleId = useId();
  const blockedId = useId();

  async function decide(kind: 'approve' | 'reject' | 'always'): Promise<void> {
    const trimmed = reason.trim();
    if (kind === 'approve' && required && trimmed === '') {
      setReasonError(
        t('高影响动作必须填写批准理由', 'A reason is required for a high-impact action'),
      );
      reasonRef.current?.focus();
      return;
    }
    setReasonError(null);
    setBusy(kind);
    try {
      if (kind === 'approve') await onApprove?.(trimmed === '' ? undefined : trimmed);
      else if (kind === 'reject') await onReject?.(trimmed === '' ? undefined : trimmed);
      else await onAlwaysAllow?.(trimmed === '' ? undefined : trimmed);
    } finally {
      setBusy(null);
    }
  }

  const needsReview = suspectedSecretValues > 0;
  const approveHere = needsReview ? undefined : onApprove;
  const alwaysAllowHere = needsReview ? undefined : onAlwaysAllow;
  // Said only beside a button it turns off.
  const blocked = approveHere || alwaysAllowHere ? approveBlocked : null;
  const showActions = !readOnly && (onApprove || onReject || onAlwaysAllow);
  return (
    <article
      className={`approval-card approval-card-${blastRadius}`}
      aria-labelledby={titleId}
      data-testid={testId}
      data-action-request-id={actionRequestId}
      data-blast-radius={blastRadius}
    >
      <header className="approval-card-header">
        <div className="approval-card-heading">
          <span className="section-title">{t('审批', 'Approval')}</span>
          <h3 className="approval-card-title mono" id={titleId} title={actionKindRaw(actionKind)}>
            {actionKindTagText(actionKind)}
          </h3>
        </div>
        <div className="row-wrap">
          {mode !== undefined ? (
            <StatusChip machine="operationMode" status={mode} size="s" />
          ) : null}
          <StatusChip
            machine="blastRadius"
            status={blastRadius}
            size="s"
            testId="approval-blast-radius"
          />
          {status !== undefined ? (
            <StatusChip machine="actionRequest" status={status} size="s" testId="approval-status" />
          ) : null}
        </div>
      </header>

      <dl className="definition-list">
        <dt>{t('审批范围', 'Approval scope')}</dt>
        <dd data-testid="approval-target">{target}</dd>
        {gatekeeper ? (
          <>
            <dt>{t('门', 'Gatekeeper')}</dt>
            <dd>
              <RefChip
                kind="gatekeeper"
                id={gatekeeper.id}
                name={gatekeeper.name}
                href={gatekeeper.href}
                size="s"
              />
            </dd>
          </>
        ) : null}
        {onBehalfOf ? (
          <>
            <dt>{t('代表', 'On behalf of')}</dt>
            <dd>
              <RefChip
                kind="principal"
                id={onBehalfOf.id}
                name={onBehalfOf.name}
                href={onBehalfOf.href}
                size="s"
                testId="approval-on-behalf-of"
              />
            </dd>
          </>
        ) : null}
        {policySummary !== undefined ? (
          <>
            <dt>{t('策略', 'Policy')}</dt>
            <dd data-testid="approval-policy">{policySummary}</dd>
          </>
        ) : null}
        <dt>{t('请求', 'Request')}</dt>
        <dd>
          <RefChip
            kind="actionRequest"
            id={actionRequestId}
            name={t('本请求', 'This request')}
            size="s"
          />
        </dd>
      </dl>

      {children}

      {showActions ? (
        <>
          <Field
            id={reasonId}
            label={t('理由', 'Reason')}
            required={required}
            hint={
              required
                ? t(
                    '高影响操作：批准时必须说明理由，理由会记入审计。',
                    'High-impact action: approving requires a reason, and it is recorded in the audit log.',
                  )
                : t('可选；拒绝或批准时一并记入审计。', 'Optional; recorded with the decision.')
            }
            error={reasonError}
          >
            <Textarea
              id={reasonId}
              ref={reasonRef}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (reasonError) setReasonError(null);
              }}
              rows={2}
              invalid={reasonError !== null}
              aria-required={required || undefined}
              aria-describedby={reasonError ? `${reasonId}-error` : `${reasonId}-hint`}
              maxLength={DECISION_REASON_MAX_LENGTH}
              data-testid="approval-reason"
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
          {needsReview ? (
            <p className="notice notice-warn m-0" data-testid="approval-credential-review">
              {/* One child: the notice lays its children out side by side. */}
              <span className="grow">
                <strong>
                  {t(
                    `含 ${suspectedSecretValues} 处疑似凭据。`,
                    `${suspectedSecretValues} suspected credential value(s).`,
                  )}
                </strong>
                {sentenceGap(t)}
                {t(
                  '批准前要看清参数并确认，这一步只能在审批页做。',
                  'Approving needs the parameters in view and an explicit confirmation — only on the approvals page.',
                )}
                {sentenceGap(t)}
                {approvalsHref !== undefined ? (
                  <a
                    className="link-inline"
                    href={approvalsHref}
                    data-testid="approval-review-on-page"
                  >
                    {t('去审批页核对', 'Review on the approvals page')}
                  </a>
                ) : null}
              </span>
            </p>
          ) : null}
          <div className="approval-card-actions">
            {approveHere ? (
              <Button
                variant="primary"
                loading={busy === 'approve'}
                disabled={blocked !== null || (busy !== null && busy !== 'approve')}
                aria-describedby={blocked !== null ? blockedId : undefined}
                onClick={() => void decide('approve')}
                data-testid="approval-approve"
              >
                {t('批准', 'Approve')}
              </Button>
            ) : null}
            {onReject ? (
              <Button
                variant="danger"
                loading={busy === 'reject'}
                disabled={busy !== null && busy !== 'reject'}
                onClick={() => void decide('reject')}
                data-testid="approval-reject"
              >
                {t('拒绝', 'Reject')}
              </Button>
            ) : null}
            {alwaysAllowHere ? (
              <Button
                variant="secondary"
                loading={busy === 'always'}
                disabled={blocked !== null || (busy !== null && busy !== 'always')}
                aria-describedby={blocked !== null ? blockedId : undefined}
                onClick={() => void decide('always')}
                data-testid="approval-always-allow"
              >
                {t('总是允许', 'Always allow')}
              </Button>
            ) : null}
            {approvalsHref !== undefined && !needsReview ? (
              <a
                className="approval-card-link"
                href={approvalsHref}
                data-testid="approval-open-page"
              >
                {t('在审批页打开', 'Open in approvals')}
              </a>
            ) : null}
          </div>
          {blocked !== null ? (
            <p id={blockedId} className="field-hint" data-testid="approval-approve-blocked">
              {blocked}
            </p>
          ) : null}
        </>
      ) : approvalsHref !== undefined ? (
        <a className="approval-card-link" href={approvalsHref} data-testid="approval-open-page">
          {t('在审批页打开', 'Open in approvals')}
        </a>
      ) : null}
    </article>
  );
}
