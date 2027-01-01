import type { EvalTrialCallWire } from '@nexttime/shared';
import { callAnswerText, callTargetText } from '../../lib/eval-runs.js';
import { prettyJsonVisible } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';

/** One fixture call of a trial, in an ordered list: what was called, which rule answered it, and
 *  its parameters behind a disclosure (`CaseTrials`, `CompareTrials`). */
export function TrialCallItem({ item }: { readonly item: EvalTrialCallWire }) {
  const t = useT();
  return (
    <li data-testid="eval-case-trial-call" data-answer={item.answer}>
      <span className="row-wrap">
        <span className="tag tabular">{item.seq}</span>
        <span className="mono wrap-anywhere">{callTargetText(item)}</span>
      </span>
      <span className={`text-small${item.answer === 'unanswered' ? ' text-warn' : ' text-2'}`}>
        {callAnswerText(item, t)}
      </span>
      {Object.keys(item.params).length > 0 ? (
        <details className="disclosure">
          <summary>{t('调用参数', 'Parameters')}</summary>
          <pre className="code-block">{prettyJsonVisible(item.params)}</pre>
        </details>
      ) : null}
    </li>
  );
}
