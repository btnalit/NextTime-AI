import type { ProcedureStep, ProcedureSummaryWire, TriggerActionWire } from '@nexttime/shared';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionKindTagText } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import {
  parsedProcedureSteps,
  procedureActionSentence,
  procedureActions,
  procedurePlanPlaces,
  procedureUnheldSteps,
  unheldStepsText,
} from '../../lib/procedure-template.js';
import { actionText, startParameterTexts } from '../../lib/triggers.js';
import { useGatekeeperNames } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import type { ImpactLine } from '../kit/confirm.js';
import { Notice } from '../kit/notice.js';

/**
 * components/triggers/ProcedureRuns (GO19b): what each run of a scheduled task does by itself when the
 * Procedure it runs has actions or checkpoints. Nobody looks at the plan of each run before it
 * starts, so whoever makes or confirms the task is told once: every action with what it is called
 * with, that a person's approval is for the rules to ask for when the run gets there, the steps that
 * start whatever a checkpoint is answered, and that a run that waits keeps the next one from
 * starting. Nothing for a Procedure that only runs Workers.
 */
export function ProcedureRuns({
  http,
  steps,
  own = true,
  testId,
}: {
  readonly http: CapabilityCaller;
  /** As `parsedProcedureSteps` gives them. */
  readonly steps: readonly (ProcedureStep | null)[];
  /** Whether the reader is the person the task runs for. */
  readonly own?: boolean;
  readonly testId: string;
}) {
  const t = useT();
  const gateNames = useGatekeeperNames(http);
  const actions = procedureActions(steps);
  const checkpoints = steps.filter((step) => step?.kind === 'approval').length;
  if (actions.length === 0 && checkpoints === 0) return null;
  const places = procedurePlanPlaces(steps);
  const unheld = procedureUnheldSteps(steps, places);
  return (
    <div className="stack-s" data-testid={testId}>
      {actions.length > 0 ? (
        <>
          <span className="text-small">
            {own
              ? t(
                  '每次运行都会由平台以你的名义执行这些动作，计划不再逐次让你确认；要不要人审批，按轮到它时门上的规则决定：',
                  'In each run the platform takes these actions in your name, and you do not confirm the plan each time; the gate’s rules when its turn comes decide whether somebody has to approve it:',
                )
              : t(
                  '每次运行都会由平台以创建人的名义执行这些动作，计划不再逐次让人确认；要不要人审批，按轮到它时门上的规则决定：',
                  'In each run the platform takes these actions in its creator’s name, and nobody confirms the plan each time; the gate’s rules when its turn comes decide whether somebody has to approve it:',
                )}
          </span>
          <ul className="stack-s text-small" data-testid={`${testId}-actions`}>
            {actions.map(({ index, step }) => (
              <li key={index} className="wrap-anywhere">
                <Foldable
                  text={(whole) =>
                    procedureActionSentence(stepKey(places, index), step, gateNames, t, whole)
                  }
                  testId={`${testId}-action-${index}`}
                />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unheld.length > 0 ? (
        <Notice tone="warn" testId={`${testId}-unheld`}>
          <div className="stack-s">
            {unheld.map((found) => (
              <span key={found.checkpoint}>{unheldStepsText(found, t)}</span>
            ))}
          </div>
        </Notice>
      ) : null}
      <span className="text-small text-3" data-testid={`${testId}-waits`}>
        {checkpoints > 0
          ? t(
              `它有 ${checkpoints} 个检查点要等人回答。等人的时候这次运行没有结束，下一次到点会跳过。`,
              `${checkpoints} ${checkpoints === 1 ? 'checkpoint waits' : 'checkpoints wait'} for a person’s answer. While it waits the run has not ended, so its next time is skipped.`,
            )
          : t(
              '有动作要等人审批时，这次运行没有结束，下一次到点会跳过。',
              'While an action waits for approval the run has not ended, so its next time is skipped.',
            )}
      </span>
    </div>
  );
}

/** A line whose params may be long: then its middle is left out, which is said, and shown on asking —
 *  whoever confirms what runs without them has to be able to read all of it. */
function Foldable({
  text,
  testId,
}: {
  readonly text: (whole: boolean) => string;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const short = text(false);
  const whole = text(true);
  if (short === whole) return <>{whole}</>;
  return (
    <>
      <span>{open ? whole : short}</span>{' '}
      {open ? null : (
        <span className="text-warn" data-testid={`${testId}-cut`}>
          {t('（太长，中间省了一段）', '(too long: the middle is left out)')}
        </span>
      )}
      <Button
        variant="ghost"
        size="s"
        aria-expanded={open}
        data-testid={`${testId}-whole`}
        onClick={() => setOpen(!open)}
      >
        {open ? t('收起', 'Show less') : t('显示全部', 'Show all')}
      </Button>
    </>
  );
}

function stepKey(places: ReturnType<typeof procedurePlanPlaces>, index: number): string {
  return places.get(index)?.key ?? `step-${index + 1}`;
}

/** What the console can read of the Procedure version a scheduled task runs. Only the latest version
 *  of a Procedure is listed: an earlier one is `unseen`. */
export type SeenProcedure =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly retry: () => void }
  | { readonly status: 'unseen' }
  | { readonly status: 'seen'; readonly steps: readonly (ProcedureStep | null)[] };

/** What one page or card shows of the Procedure versions its actions name. */
export interface SeenProcedures {
  /** `null` for a task that hands on a sentence. */
  readonly of: (action: TriggerActionWire) => SeenProcedure | null;
  readonly reload: () => void;
}

/** One reading for a whole page or card: what it shows and what its confirm says come from the same
 *  answer, also after 「重试」. Nothing is read when none of `actions` runs a Procedure. */
export function useSeenProcedures(
  http: CapabilityCaller,
  actions: readonly TriggerActionWire[],
): SeenProcedures {
  const list = useCapabilityList<ProcedureSummaryWire>(
    http,
    'list_procedures',
    {},
    { enabled: actions.some((action) => action.kind === 'procedure'), autoLoadAll: true },
  );
  const { state, loadMoreError, loadMore, reload: reloadList } = list;
  const reload = useCallback(() => {
    // A page that failed stops the walk; only asking for that page again goes on with it.
    void (loadMoreError === null ? reloadList() : loadMore());
  }, [loadMoreError, loadMore, reloadList]);
  // A version named after the list was read — a proposal that came while the page was open — may be
  // newer than the list: it is read again. The first one named starts the reading by itself.
  const named = actions
    .flatMap((action) =>
      action.kind === 'procedure' ? [`${action.procedureId}@${action.version}`] : [],
    )
    .join(' ');
  const readFor = useRef(named);
  useLayoutEffect(() => {
    const before = readFor.current;
    readFor.current = named;
    if (before !== named && before !== '' && named !== '') void reloadList();
  }, [named, reloadList]);
  const of = (action: TriggerActionWire): SeenProcedure | null => {
    if (action.kind !== 'procedure') return null;
    if (state.status === 'error') return { status: 'error', retry: reload };
    if (state.status !== 'ready') return { status: 'loading' };
    const { items, nextCursor } = state.data;
    const row = items.find((item) => item.id === action.procedureId);
    const named = [row, row?.inUse].find((item) => item?.version === action.version);
    if (named !== undefined) return { status: 'seen', steps: parsedProcedureSteps(named.steps) };
    // It may be on a page still to come.
    if (row === undefined && nextCursor !== undefined) {
      return loadMoreError === null ? { status: 'loading' } : { status: 'error', retry: reload };
    }
    // Only the answer of a reading that ended says a version is not listed any more.
    if (state.refreshing) return { status: 'loading' };
    return state.refreshError === null ? { status: 'unseen' } : { status: 'error', retry: reload };
  };
  return { of, reload };
}

/** What each run of a scheduled task does: the Procedure it runs with what it starts with, and what
 *  that version does by itself — or that this is being read, could not be read, or cannot be shown:
 *  never nothing, which reads as "no action". */
export function EachRun({
  http,
  action,
  seen,
  own,
  advice = false,
  onlyStart = false,
  testId,
}: {
  readonly http: CapabilityCaller;
  readonly action: TriggerActionWire;
  /** What its page or card read of it (`useSeenProcedures`). */
  readonly seen: SeenProcedure | null;
  /** Whether the reader is the person the task runs for. */
  readonly own: boolean;
  /** Said of a proposal still to be decided: what to do when what it does cannot be shown. */
  readonly advice?: boolean;
  /** Beside another action of the same Procedure version, which said already what that does. */
  readonly onlyStart?: boolean;
  readonly testId: string;
}) {
  const t = useT();
  const box = useRef<HTMLSpanElement>(null);
  const given = startParameterTexts(action, t);
  return (
    <span className="stack-s" ref={box} tabIndex={-1}>
      <span data-testid={testId}>{actionText(action, t)}</span>
      {given.length > 0 ? (
        <span className="stack-s text-small" data-testid={`${testId}-parameters`}>
          {t('启动参数：', 'Start parameters:')}
          <ul className="stack-s">
            {given.map((text, index) => (
              <li key={text} className="wrap-anywhere">
                <Foldable
                  text={(whole) => startParameterTexts(action, t, whole)[index] ?? ''}
                  testId={`${testId}-parameters-${index}`}
                />
              </li>
            ))}
          </ul>
        </span>
      ) : null}
      {seen === null || action.kind !== 'procedure' || onlyStart ? null : seen.status === 'seen' ? (
        <ProcedureRuns http={http} steps={seen.steps} own={own} testId={`${testId}-runs`} />
      ) : seen.status === 'loading' ? (
        <span className="text-small text-3" data-testid={`${testId}-reading`}>
          {t(
            '正在读这个流程每次运行会执行哪些动作…',
            'Reading which actions this Procedure takes in each run…',
          )}
        </span>
      ) : seen.status === 'error' ? (
        <span className="row-wrap text-small text-warn" data-testid={`${testId}-unread`}>
          {t(
            '读不到这个流程，它每次运行会不会执行动作，现在看不到。',
            'This Procedure could not be read, so whether it takes actions in each run cannot be shown now.',
          )}
          <Button
            variant="secondary"
            size="s"
            onClick={() => {
              // The button goes while it is read again: the keyboard stays where the answer comes.
              box.current?.focus();
              seen.retry();
            }}
          >
            {t('重试', 'Retry')}
          </Button>
        </span>
      ) : (
        <span className="text-small text-warn" data-testid={`${testId}-unseen`}>
          {t(
            `v${action.version} 已经不是这个流程最新发布的版本，它会做什么在这里看不到。`,
            `v${action.version} is no longer the Procedure’s latest published version, so what it does cannot be shown here.`,
          )}
          {advice
            ? t(
                '拿不准就拒绝，请智能体按最新的版本重新提。',
                ' When in doubt, turn it down and ask the agent to propose it again with the latest.',
              )
            : null}
        </span>
      )}
    </span>
  );
}

/** The same for the confirm of a proposal, in lines of what confirming it does. */
export function runsImpact(
  seen: SeenProcedure | null,
  action: TriggerActionWire,
  t: Translate,
): readonly ImpactLine[] {
  if (seen === null || action.kind !== 'procedure') return [];
  const whole = startParameterTexts(action, t, true);
  // One line each, as the proposal lists them.
  const given = startParameterTexts(action, t).map((text, index) => {
    const cut = text !== whole[index];
    return t(
      `每次运行的启动参数：${text}${cut ? '（太长，中间省了一段，全文在提议里）' : ''}`,
      `Each run starts with: ${text}${cut ? ' (too long: the middle is left out; the proposal has all of it)' : ''}`,
    );
  });
  switch (seen.status) {
    case 'loading':
      return [
        t('正在读它每次运行会执行哪些动作…', 'Reading which actions it takes in each run…'),
        ...given,
      ];
    case 'error':
      return [
        {
          text: t(
            '读不到这个流程，它每次运行会不会执行动作，现在看不到',
            'The Procedure could not be read, so whether it takes actions in each run cannot be shown now',
          ),
          tone: 'warn',
        },
        ...given,
      ];
    case 'unseen':
      return [
        {
          text: t(
            `它用的 v${action.version} 已经不是最新发布的版本，每次运行会不会执行动作，在这里看不到`,
            `It runs v${action.version}, no longer the latest published version, so whether it takes actions in each run cannot be shown here`,
          ),
          tone: 'warn',
        },
        ...given,
      ];
    case 'seen': {
      const places = procedurePlanPlaces(seen.steps);
      const actions = procedureActions(seen.steps).map(({ index, step }) => ({
        key: stepKey(places, index),
        name: actionKindTagText(step.operationName),
      }));
      return [
        ...(actions.length > 0
          ? [
              {
                text: t(
                  `每次运行由平台以你的名义执行 ${actions.length} 个动作：${actions.map(({ key, name }) => `${name}（步骤 ${key}）`).join('、')}；要不要人审批，按轮到它时门上的规则决定`,
                  `In each run the platform takes ${actions.length} ${actions.length === 1 ? 'action' : 'actions'} in your name: ${actions.map(({ key, name }) => `${name} (step ${key})`).join(', ')}; the gate’s rules when its turn comes decide whether somebody has to approve it`,
                ),
                tone: 'warn' as const,
              },
            ]
          : []),
        ...procedureUnheldSteps(seen.steps, places).map((found) => ({
          text: unheldStepsText(found, t),
          tone: 'warn' as const,
        })),
        ...given,
      ];
    }
  }
}
