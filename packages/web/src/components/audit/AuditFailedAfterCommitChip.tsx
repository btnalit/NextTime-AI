import { auditFailedAfterCommit } from '../../lib/audit.js';
import { CODE_TITLES, CODE_TITLES_ZH } from '../../lib/errors.js';
import { useT } from '../../lib/i18n.js';
import { ownEntry } from '../../lib/own.js';
import { InfoLabel } from '../kit/info-tip.js';

/**
 * components/audit/AuditFailedAfterCommitChip (legacy 1089): 「提交后失败」 right after an audit
 * row's action when the row is the second one of a call that failed after its commit
 * (`payload.afterCommit: true`, `lib/audit` `auditFailedAfterCommit`). Without it the row reads
 * exactly like the call's own row just before it. Not 「被拦下」: that says a call took no effect,
 * and this call's commit stands. The code its caller was told follows, as the text an auditor
 * searches by, after its title in words when the console has one (`CODE_TITLES`; UX P3-2 on
 * #1782). Not the sentence `lib/platform-errors.ts` says for a code: those were written for a
 * call that wrote nothing. `detailsBelow={false}` where the row has no payload details (the
 * recent-audit lists), as for 「被拦下」. The lists put the newest row first, so the call's own
 * row is the earlier one below this (UX P3-1 on #1782). Renders nothing for any other row.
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
  const zh = failure.code !== null ? ownEntry(CODE_TITLES_ZH, failure.code) : undefined;
  const en = failure.code !== null ? ownEntry(CODE_TITLES, failure.code) : undefined;
  return (
    <span className="audit-refused">
      <InfoLabel
        className="chip chip-s chip-warn"
        testId="audit-failed-after-commit"
        tip={
          detailsBelow
            ? t(
                '这次调用已经提交，之后的一步没有完成，调用方收到了错误；已经提交的改动保留。这次调用本身是下面那条更早的同名记录，错误码在下面的「负载」里。',
                'This call was committed, but the step after it did not finish and its caller got an error; what it committed stays. The call itself is the earlier row of the same action below it; the error code is in “Payload” below.',
              )
            : t(
                '这次调用已经提交，之后的一步没有完成，调用方收到了错误；已经提交的改动保留。',
                'This call was committed, but the step after it did not finish and its caller got an error; what it committed stays.',
              )
        }
      >
        {t('提交后失败', 'Failed after commit')}
      </InfoLabel>
      {zh !== undefined && en !== undefined ? (
        <span
          className="text-small audit-refused-reason"
          data-testid="audit-failed-after-commit-title"
        >
          {t(zh, en)}
        </span>
      ) : null}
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
