import { decisionReasonText } from '../../lib/decision-reason.js';
import { useT } from '../../lib/i18n.js';

/** Why a request was approved or rejected, cut to one line in a list row (the whole of it on
 *  hover): a person's own words in quotation marks, what the platform recorded without. */
export function DecisionReasonCut({
  reason,
  testId,
}: {
  readonly reason: string;
  readonly testId?: string;
}) {
  const { text, quoted } = decisionReasonText(reason, useT());
  return (
    <span className="truncate" title={text} data-testid={testId}>
      {quoted ? `“${text}”` : text}
    </span>
  );
}
