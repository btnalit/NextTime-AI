import { auditFailedAfterCommit } from '../../lib/audit.js';
import { useT } from '../../lib/i18n.js';

/**
 * components/audit/AuditFailedAfterCommitChip (legacy 1089): 「提交后失败」 right after an audit
 * row's action when the row is the second one of a call that failed after its commit
 * (`payload.afterCommit: true`, `lib/audit` `auditFailedAfterCommit`). Without it the row reads
 * exactly like the call's own row just before it. Not 「被拦下」: that says a call took no effect,
 * and this call's commit stands. The code its caller was told follows, as the text an auditor
 * searches by. `detailsBelow={false}` where the row has no payload details (the recent-audit
 * lists), as for 「被拦下」. Renders nothing for any other row.
 */
export function AuditFailedAfterCommitChip({
  payload,
  detailsBelow = true,
}: {
  readonly payload: Readonly<Record<string, unknown>> | null | undefined;
  readonly detailsBelow?: boolean;
}) {
  const t = useT();
  const failure = auditFailedAfterCommit(payload);
  if (failure === null) return null;
  return (
    <span className="audit-refused">
      <span
        className="chip chip-s chip-warn"
        data-testid="audit-failed-after-commit"
        title={
          detailsBelow
            ? t(
                '这次调用已经提交，之后的一步没有完成，调用方收到了错误；已经提交的改动保留。这次调用本身是上一条记录，错误码在下面的「负载」里。',
                'This call was committed, but the step after it did not finish and its caller got an error; what it committed stays. The call itself is the row before this one; the error code is in “Payload” below.',
              )
            : t(
                '这次调用已经提交，之后的一步没有完成，调用方收到了错误；已经提交的改动保留。错误码在「查看全部」里这一条的详情中。',
                'This call was committed, but the step after it did not finish and its caller got an error; what it committed stays. The error code is in this row’s details under “View all”.',
              )
        }
      >
        {t('提交后失败', 'Failed after commit')}
      </span>
      {failure.code !== null ? (
        <span
          className="mono text-3 text-small audit-refused-code"
          data-testid="audit-failed-after-commit-code"
        >
          {failure.code}
        </span>
      ) : null}
    </span>
  );
}
