import type { WorkerPlanStep } from '@nexttime/shared';
import { useWorkerSpecBase } from '../../hooks/useWorkerSpecBase.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { Translate } from '../../lib/i18n.js';
import { type WorkerSpecBase, stepWritesFacts } from '../../lib/worker-spec-detail.js';

/**
 * components/goals/StepFactsLine (legacy 1186): a step whose capabilities leave out 断言事实 writes
 * no facts, so whoever confirms the goal knows before it runs that what the step reports stays out
 * of the graph. One sentence on a line of its own, whoever's list it is: the step's or its Worker
 * definition's (UX on #2042). A definition that cannot be read says that, never that the step
 * writes them; a step that does says nothing.
 */
export function StepFactsLine({
  own,
  base,
  t,
}: {
  /** The step's own list; absent, the step goes by its definition's. */
  readonly own: readonly string[] | null | undefined;
  readonly base: WorkerSpecBase | null | undefined;
  readonly t: Translate;
}) {
  const writes = stepWritesFacts(own, base);
  if (writes === undefined || writes === true) return null;
  return (
    <span
      className="text-small"
      data-testid="goal-step-facts"
      data-facts={writes === null ? 'unknown' : 'none'}
    >
      {writes === null
        ? t(
            '看不出这一步写不写事实：它沿用 Worker 定义的能力，而这个版本的定义读不到。',
            'Whether this step writes facts is not known: it keeps its Worker definition’s capabilities, and that version cannot be read.',
          )
        : t(
            '这一步不写事实：它的能力里没有「断言事实」，报告的事实不会进图谱。',
            'This step writes no facts: its capabilities leave out “Assert fact”, so those it reports do not go into the graph.',
          )}
    </span>
  );
}

/** The line for a step that sets nothing for its Worker: its definition alone says. */
export function WorkerFactsLine({
  worker,
  http,
  t,
}: {
  readonly worker: WorkerPlanStep['worker'];
  readonly http: CapabilityCaller;
  readonly t: Translate;
}) {
  return <StepFactsLine own={undefined} base={useWorkerSpecBase(http, worker)} t={t} />;
}
