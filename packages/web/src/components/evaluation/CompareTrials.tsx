import type {
  EvalCaseWire,
  EvalFixtureGateWire,
  EvalRunSummaryWire,
  EvalRunWire,
  EvalTrialWire,
} from '@nexttime/shared';
import { type ReactNode, useCallback, useState } from 'react';
import { useResource } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { assertionSentence } from '../../lib/eval-cases.js';
import {
  type AssertionOutcome,
  type OutcomeChange,
  compareAssertions,
  firstDifferentCall,
  runDifferences,
} from '../../lib/eval-compare.js';
import {
  formatUsd,
  reportSummary,
  runOutcomeStatus,
  trialOutcomeStatus,
} from '../../lib/eval-runs.js';
import { formatDateTime, formatDuration } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field } from '../kit/field.js';
import { Icon } from '../kit/icon.js';
import { Notice } from '../kit/notice.js';
import { Select } from '../kit/select.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { TrialCallItem } from './TrialCallItem.js';

export interface CompareTrialsProps {
  readonly http: CapabilityCaller;
  /** The case row's runs that have ended, newest first; at least two. */
  readonly runs: readonly EvalRunSummaryWire[];
  readonly evalCase: EvalCaseWire;
  readonly gates: readonly EvalFixtureGateWire[];
}

/**
 * components/evaluation/CompareTrials (console batch 14d; the round-4 design's page 8 §04
 * 「两次运行对比」): two 试跑 of one case side by side — what ran (Worker and suite version, cost,
 * time), each assertion's outcome in both with which way it moved, the fixture calls from where
 * they part, and the two reports. The earlier run is always the left column. It starts with the
 * newest two. Reads `get_eval_run` twice, and only once it is opened.
 *
 * It states what differs, never that the Worker got better: one run each, and it says so.
 */
export function CompareTrials(props: CompareTrialsProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="disclosure"
      data-testid="eval-compare"
      onToggle={(event) => {
        // A 「调用参数」 opened inside bubbles its own toggle here.
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>
        <Icon name="chevron-right" className="icon-chevron" />
        {t('对比两次试跑', 'Compare two trial runs')}
      </summary>
      {open ? <Comparison {...props} /> : null}
    </details>
  );
}

function Comparison({ http, runs, evalCase, gates }: CompareTrialsProps) {
  const t = useT();
  const [earlierPick, setEarlier] = useState<string | null>(null);
  const [laterPick, setLater] = useState<string | null>(null);
  // Newest first, so the later run has the lower index. A pick that left the list, or that no
  // longer comes before the other, falls back to the neighbours.
  const indexOf = (id: string | null) => runs.findIndex((run) => run.id === id);
  const later = Math.min(Math.max(0, indexOf(laterPick)), runs.length - 2);
  const earlier = Math.max(later + 1, indexOf(earlierPick));
  const earlierRun = runs[earlier];
  const laterRun = runs[later];
  if (earlierRun === undefined || laterRun === undefined) return null;
  const option = (run: EvalRunSummaryWire) => (
    <option key={run.id} value={run.id}>
      {/* The outcome first: a narrow select cuts the end off. */}
      {`${labelText(statusChipStyle('evalTrial', runOutcomeStatus(run)), t)} · ${formatDateTime(run.createdAt)}`}
    </option>
  );
  return (
    <div className="stack-s eval-compare">
      <div className="eval-compare-pick">
        <Field id="eval-compare-earlier" label={t('前一次', 'Earlier')}>
          <Select
            id="eval-compare-earlier"
            aria-label={t('前一次', 'Earlier')}
            value={earlierRun.id}
            onChange={(event) => {
              setLater(laterRun.id);
              setEarlier(event.target.value);
            }}
          >
            {runs.slice(later + 1).map(option)}
          </Select>
        </Field>
        <Field id="eval-compare-later" label={t('后一次', 'Later')}>
          <Select
            id="eval-compare-later"
            aria-label={t('后一次', 'Later')}
            value={laterRun.id}
            onChange={(event) => {
              setEarlier(earlierRun.id);
              setLater(event.target.value);
            }}
          >
            {runs.slice(0, earlier).map(option)}
          </Select>
        </Field>
      </div>
      <ComparedRuns
        key={`${earlierRun.id}:${laterRun.id}`}
        http={http}
        earlierId={earlierRun.id}
        laterId={laterRun.id}
        evalCase={evalCase}
        gates={gates}
      />
    </div>
  );
}

function ComparedRuns({
  http,
  earlierId,
  laterId,
  evalCase,
  gates,
}: {
  readonly http: CapabilityCaller;
  readonly earlierId: string;
  readonly laterId: string;
  readonly evalCase: EvalCaseWire;
  readonly gates: readonly EvalFixtureGateWire[];
}) {
  const t = useT();
  const load = useCallback(
    () =>
      Promise.all([
        http.call<EvalRunWire>('get_eval_run', { runId: earlierId }),
        http.call<EvalRunWire>('get_eval_run', { runId: laterId }),
      ]),
    [http, earlierId, laterId],
  );
  const both = useResource(load);
  if (both.state.status === 'loading') {
    return <SkeletonRows count={4} label={t('正在读取两次试跑', 'Loading the two trial runs')} />;
  }
  if (both.state.status === 'error') {
    return (
      <ErrorBanner
        error={both.state.error}
        title={t('无法读取这两次试跑', 'Could not load the two trial runs')}
        onRetry={() => void both.reload()}
        testId="eval-compare-error"
      />
    );
  }
  const [earlierRun, laterRun] = both.state.data;
  const earlier = earlierRun.trials[0];
  const later = laterRun.trials[0];
  if (earlier === undefined || later === undefined) return null;
  const rows = compareAssertions(evalCase.assertions.length, earlier, later);
  const differ = runDifferences(earlierRun, laterRun);
  const firstCall = firstDifferentCall(earlier, later);
  const facts: readonly {
    label: string;
    cell: (run: EvalRunWire, trial: EvalTrialWire) => ReactNode;
  }[] = [
    {
      label: t('结果', 'Outcome'),
      cell: (_run, trial) => (
        <StatusChip machine="evalTrial" status={trialOutcomeStatus(trial)} size="s" />
      ),
    },
    { label: 'Worker', cell: (run) => `v${run.workerDefinition.version}` },
    { label: t('用例集', 'Suite'), cell: (run) => `v${run.suiteVersion}` },
    {
      label: t('费用', 'Cost'),
      cell: (_run, trial) =>
        trial.costUsd === null ? t('未知', 'unknown') : formatUsd(trial.costUsd),
    },
    { label: 'token', cell: (_run, trial) => trial.tokens.toLocaleString() },
    {
      label: t('用时', 'Time'),
      cell: (_run, trial) => formatDuration(trial.startedAt, trial.finishedAt, t),
    },
  ];
  return (
    <div className="stack-s" data-testid="eval-compare-result">
      <p className="text-2" data-testid="eval-compare-summary">
        {summaryText(
          rows.map((row) => row.change),
          t,
        )}{' '}
        <span className="text-3">
          {t(
            '每次只跑一遍，模型的回答本来就会有出入，多跑几次再下结论。',
            'Each ran once, and a model’s answers vary on their own: run it a few more times before concluding.',
          )}
        </span>
      </p>
      {differ.environment === true ? (
        <Notice tone="warn" testId="eval-compare-environment">
          {t(
            '两次跑在不同的运行环境里，差别不一定来自 Worker。',
            'The two ran in different environments, so a difference need not come from the Worker.',
          )}
        </Notice>
      ) : differ.environment === null ? (
        <p className="text-3 text-small" data-testid="eval-compare-environment-unknown">
          {t(
            '至少有一次没有上报运行环境，没法确认两次的环境一样。',
            'At least one did not report its environment, so whether both ran in the same one is unknown.',
          )}
        </p>
      ) : null}
      <table className="eval-compare-table">
        <caption className="visually-hidden">
          {t('两次试跑的结果与断言', 'The two trial runs’ outcomes and assertions')}
        </caption>
        <thead>
          <tr>
            <th scope="col">{t('比什么', 'What')}</th>
            <th scope="col">{t('前一次', 'Earlier')}</th>
            <th scope="col">{t('后一次', 'Later')}</th>
          </tr>
        </thead>
        <tbody>
          {facts.map((fact) => (
            <tr key={fact.label}>
              <th scope="row">{fact.label}</th>
              <td className="tabular">{fact.cell(earlierRun, earlier)}</td>
              <td className="tabular">{fact.cell(laterRun, later)}</td>
            </tr>
          ))}
        </tbody>
        <tbody>
          <tr>
            <th scope="rowgroup" colSpan={3} className="eval-compare-group">
              {t('断言', 'Assertions')}
            </th>
          </tr>
          {rows.map((row) => {
            const assertion = evalCase.assertions[row.index];
            return (
              <tr
                key={row.index}
                data-testid="eval-compare-assertion"
                data-change={row.change ?? 'unscored'}
              >
                <th scope="row" className="wrap-anywhere">
                  {assertion === undefined ? row.index + 1 : assertionSentence(assertion, gates, t)}
                </th>
                <td>
                  <Outcome outcome={row.earlier} />
                </td>
                <td>
                  <span className="row-wrap">
                    <Outcome outcome={row.later} />
                    <Change change={row.change} />
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <section className="stack-s" data-testid="eval-compare-calls">
        <span className="text-2" style={{ fontWeight: 600 }}>
          {t('模拟调用', 'Simulated calls')}
        </span>
        <p className="text-3 text-small">
          {firstCall === null
            ? t(
                `两次的调用完全一样（${later.calls.length} 次）。`,
                `Both made the same calls (${later.calls.length}).`,
              )
            : t(
                `前一次 ${earlier.calls.length} 次，后一次 ${later.calls.length} 次，从第 ${firstCall + 1} 次开始不同。`,
                `${earlier.calls.length} earlier, ${later.calls.length} later; they part at call ${firstCall + 1}.`,
              )}
        </p>
        {firstCall === null ? null : (
          <Pair
            earlier={<Calls trial={earlier} from={firstCall} />}
            later={<Calls trial={later} from={firstCall} />}
          />
        )}
      </section>

      <section className="stack-s" data-testid="eval-compare-reports">
        <span className="text-2" style={{ fontWeight: 600 }}>
          {t('Worker 的汇报', 'The Worker’s reports')}
        </span>
        <Pair earlier={<Report trial={earlier} />} later={<Report trial={later} />} />
      </section>
    </div>
  );
}

function summaryText(changes: readonly OutcomeChange[], t: Translate): string {
  if (changes.some((change) => change === null)) {
    return t(
      '有一次没有判分，断言没法逐条对比。',
      'One of the two was not scored, so the assertions cannot be compared.',
    );
  }
  const count = (wanted: OutcomeChange) => changes.filter((change) => change === wanted).length;
  const parts = [
    count('better') > 0 ? t(`${count('better')} 条变成成立`, `${count('better')} now hold`) : null,
    count('worse') > 0
      ? t(`${count('worse')} 条变成不成立`, `${count('worse')} no longer hold`)
      : null,
    count('changed') > 0
      ? t(`${count('changed')} 条换了一种不成立`, `${count('changed')} fail in another way`)
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0
    ? t(
        `${changes.length} 条断言的结果都一样。`,
        `All ${changes.length} assertions came out the same.`,
      )
    : t(
        `${changes.length} 条断言里，${parts.join('，')}。`,
        `Of ${changes.length} assertions, ${parts.join(', ')}.`,
      );
}

function Outcome({ outcome }: { readonly outcome: AssertionOutcome | null }) {
  const t = useT();
  return outcome === null ? (
    <span className="text-3">{t('没有判分', 'not scored')}</span>
  ) : (
    <StatusChip machine="evalAssertion" status={outcome} size="s" />
  );
}

function Change({ change }: { readonly change: OutcomeChange }) {
  const t = useT();
  if (change === null || change === 'same') return null;
  return (
    <span className={`text-small ${change === 'worse' ? 'text-warn' : 'text-2'}`}>
      {change === 'better'
        ? t('原来不成立', 'did not before')
        : change === 'worse'
          ? t('原来成立', 'held before')
          : t('变了', 'changed')}
    </span>
  );
}

function Pair({ earlier, later }: { readonly earlier: ReactNode; readonly later: ReactNode }) {
  const t = useT();
  return (
    <div className="eval-compare-pair">
      <div className="stack-s">
        <span className="text-3 text-small">{t('前一次', 'Earlier')}</span>
        {earlier}
      </div>
      <div className="stack-s">
        <span className="text-3 text-small">{t('后一次', 'Later')}</span>
        {later}
      </div>
    </div>
  );
}

function Calls({ trial, from }: { readonly trial: EvalTrialWire; readonly from: number }) {
  const t = useT();
  const calls = trial.calls.slice(from);
  return calls.length === 0 ? (
    <p className="text-3 text-small">{t('没有更多调用。', 'No further call.')}</p>
  ) : (
    <ol className="eval-suite-history">
      {calls.map((call) => (
        <TrialCallItem key={call.seq} item={call} />
      ))}
    </ol>
  );
}

function Report({ trial }: { readonly trial: EvalTrialWire }) {
  const t = useT();
  const summary = reportSummary(trial.result);
  return summary === null ? (
    <p className="text-3 text-small">{t('没有写摘要。', 'No summary.')}</p>
  ) : (
    <p className="pre-wrap wrap-anywhere">{summary}</p>
  );
}
