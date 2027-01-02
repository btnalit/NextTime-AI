import {
  type AuditRecordWire,
  type CancelGoalResultWire,
  GOAL_PLANNER_NO_PROGRESS_LIMIT,
  type GoalDetailWire,
  type GoalOperationResultWire,
  type GoalPlannerMode,
  type GoalRefutationResultWire,
  MAX_GOAL_NOTE_CHARS,
  type PlanHint,
  type PlanRevisionWire,
  type ResumeGoalResultWire,
  isWorkerPlanStep,
} from '@nexttime/shared';
import { type ReactNode, useCallback, useId, useState } from 'react';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { unexpectedBaselines } from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ErrorOverrides } from '../../lib/errors.js';
import { actionKindTagText } from '../../lib/format.js';
import { actionRan } from '../../lib/goal-action-draft.js';
import {
  type GoalViewer,
  type OverriddenCheck,
  checksOverriddenByEnding,
  goalOperations,
  holdPlacedAt,
  retryableStepKeys,
  revisionsSince,
  verificationRoundOnResume,
} from '../../lib/goal-actions.js';
import { deliverableName } from '../../lib/goal-deliverable.js';
import { liveRuns } from '../../lib/goal-plan-draft.js';
import {
  mayDecidePlannerProposal,
  pendingPlannerProposal,
  plannerWorkDropped,
  runningPlanningRound,
} from '../../lib/goal-planner.js';
import {
  bindingPauseStep,
  confirmCheckOrigin,
  confirmRefusedText,
  filesFromSentence,
  goalBudgetRows,
  goalPlanSource,
  planActionsSentence,
  planHintLines,
  planHintText,
  planSourceParameterText,
  planSourceParameters,
  stepFilesPauseStep,
  stepHintTone,
} from '../../lib/goals.js';
import { HttpError } from '../../lib/http-client.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { canBeAskedAgain, planCheckpointSentence } from '../../lib/step-approvals.js';
import { Button } from '../kit/button.js';
import { Confirm, type ImpactLine } from '../kit/confirm.js';
import { Field } from '../kit/field.js';
import { Notice } from '../kit/notice.js';
import { Select } from '../kit/select.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Textarea } from '../kit/textarea.js';
import { AbsenceChecksBasis } from './AbsenceBasis.js';
import { IntentChecksBasis } from './CheckBaseline.js';
import { RefuteConfirm } from './RefuteConfirm.js';
import type { AbsenceOperations } from './useAbsenceOperations.js';
import { useProcedureParameterDescriptions } from './useProcedureParameterDescriptions.js';

export interface GoalOperationsBarProps {
  readonly goal: GoalDetailWire;
  readonly viewer: GoalViewer;
  readonly http: CapabilityCaller;
  /** Gatekeeper names, for the checks an ending overrides. */
  readonly gateNames: ReadonlyMap<string, string>;
  /** Legacy 470: the Objects the checks name by id, 「名字 · 类型」 (`useObjectLabels`). */
  readonly objectNames?: ReadonlyMap<string, string>;
  /** S11 「门确认不存在」 B: what the plan's absence checks rest on (`useAbsenceOperations`) —
   *  listed on the confirm card. */
  readonly absenceOperations?: AbsenceOperations;
  /** Opens the plan editor (`revise_goal`); the button shows only when given. */
  readonly onRevise?: () => void;
  /** After an operation — or a refusal because the goal had already moved on — for the page to
   *  say what happened and re-read the goal (and its unresolved actions). */
  readonly onDone: (outcome: GoalOperationOutcome) => void;
  /** Reads the goal again under an open confirm: a plan refused for what changed since the page
   *  read it, which its hints then name (UX on #2066). */
  readonly onReread: () => Promise<void>;
  /** A dialog closed whose button is no longer offered, so there is nothing to give focus back to. */
  readonly onButtonGone?: () => void;
}

/** How long a refusal waits for the page to be read again: after that it is said all the same. */
const REREAD_WAIT_MS = 5_000;

type OpenOp =
  | 'confirm'
  | 'reject'
  | 'pause'
  | 'hold'
  | 'resume'
  | 'cancel'
  | 'release'
  | 'end'
  | 'confirmAcceptance'
  | 'refute'
  | null;

/** The goal as an operation found it — to tell, once re-read, whether a 409 meant it had moved on. */
export interface GoalMark {
  readonly status: string;
  readonly updatedAt: string;
}

/** One thing an operation's result says to watch for, and how much it asks for attention. */
export interface OutcomeNote {
  readonly text: string;
  readonly tone: 'info' | 'warn';
}

/** A hint of a revision just made, as such a note: as loud as on the steps card. */
export function hintNote(
  hint: PlanHint,
  t: Translate,
  gateNames: ReadonlyMap<string, string>,
): OutcomeNote {
  return { text: planHintText(hint, t, gateNames, 'revision'), tone: stepHintTone(hint) };
}

/** GO19b: what the actions `revision` would start come to, once the goal goes on with it, and each
 *  that nobody is asked about again — standing out, as on the card that confirms a goal. None when
 *  it starts no action. */
export function revisionActionLines(
  { plan, hints, checkedStepKeys }: PlanRevisionWire,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): readonly ImpactLine[] {
  const actions = planActionsSentence(plan, hints, t, checkedStepKeys);
  if (actions === null) return [];
  return [
    actions.unasked ? { text: actions.text, tone: 'warn' } : actions.text,
    ...planHintLines(hints, t, gateNames, 'paused')
      .filter((line) => line.code === 'step_action_unasked')
      .map((line): ImpactLine => ({ text: line.text, tone: 'warn' })),
  ];
}

/** What the page says after an operation: what it did, or that it was refused for the state of
 *  things (a 409 `illegal_transition`) and the goal was read again — with the goal as the
 *  operation found it, so the page can say whether the goal itself had moved on or something of it
 *  (a step, a Task, an action) was not yet where the operation needs it. */
export type GoalOperationOutcome =
  | {
      readonly kind: 'done';
      readonly message: string;
      /** What the result says to watch for (a revision's hints), each shown under the message. */
      readonly notes?: readonly OutcomeNote[];
      /** The control that was pressed goes away with what it did (a mark made or taken back), so
       *  once the goal is read again the page moves focus to the message. */
      readonly takesFocus?: boolean;
      /** It set the goal going, from the goal as given: once the goal is read paused again, the
       *  message no longer says where it stands. */
      readonly wentOnFrom?: GoalMark;
    }
  | {
      readonly kind: 'stale';
      readonly before: GoalMark;
      /** What the refusal was about, when that is neither the goal's status nor its steps. */
      readonly message?: string;
    };

/** The copy an operation's refusal gets in place of the generic one (`kit/confirm`'s inline error;
 *  the kernel's own text stays under 技术细节). */
export function goalOperationErrors(t: Translate): ErrorOverrides {
  return {
    illegal_transition: t(
      '这个操作此刻不能执行，什么也没改。页面已经刷新，原因写在页面的操作按钮下方，关掉这个框就能看到。',
      'This cannot be done right now, and nothing changed. The page has been refreshed; the reason is under the page’s buttons — close this to see it.',
    ),
    credentials_in_text: t(
      '备注里有像凭据的写法（token、key、密码的值，或 Bearer、Authorization、名称=值 这样的写法），已拒绝，什么也没保存。把它改成描述发生了什么，比如「token 过期了」「密码不对」，或者清空备注再提交。',
      'The note looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so it was refused and nothing was saved. Describe what happened instead — "the token expired", "the password is wrong" — or clear the note and submit again.',
    ),
  };
}

/**
 * components/goals/GoalOperationsBar (S11 GO6, operations): the buttons for what the reader may do
 * to this goal now (`lib/goal-actions.ts` `goalOperations`), each behind a confirm sized to what it
 * does (`kit/confirm`): confirming a proposal (the confirm card), rejecting it, pausing — for an
 * owner on someone else's goal, a hold — resuming with the failed steps to retry, cancelling,
 * lifting a hold (showing whether the plan changed while it was held), ending on the requester's
 * word and confirming the acceptance. Each re-reads the goal on the same page afterwards.
 * Revising the plan opens the plan editor in place of the page (`GoalPlanEditor`, via `onRevise`).
 */
export function GoalOperationsBar({
  goal,
  viewer,
  http,
  gateNames,
  objectNames,
  absenceOperations,
  onRevise,
  onDone,
  onReread,
  onButtonGone,
}: GoalOperationsBarProps) {
  const t = useT();
  const can = useRoleCan(http);
  // Legacy 474: the start parameters by what the Procedure says they are.
  const parameterDescriptions = useProcedureParameterDescriptions(
    http,
    goalPlanSource(goal.revisions),
  );
  const ops = goalOperations(goal, viewer, t);
  const [open, setOpen] = useState<OpenOp>(null);
  // S11 GO9a: let the goal planner propose a revision when a step fails — on by default here (an
  // API caller that omits it gets none); given once, with the confirmation. GO9b: or let the
  // platform apply its minor revisions for the requester while the goal keeps running.
  const [chosenPlanner, setPlanner] = useState<PlannerChoiceValue>('propose');
  // UX P3-3 on #870: a goal that allows no revision runs no planner — "no planner" is the only
  // choice there, whatever was picked before.
  const planner: PlannerChoiceValue = goal.budget.maxRevisions === 0 ? 'off' : chosenPlanner;
  const errors = goalOperationErrors(t);
  const goalRunId = goal.id;
  const run = useOperationDone(onDone, goal);

  // What the plan is refused for may have changed since the page read the goal: read again before
  // the refusal is said, its hints name the step and why, here and on the page below.
  const confirmGoal = async (params: Record<string, unknown>) => {
    try {
      return await http.call<GoalOperationResultWire>('confirm_goal', params);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'invalid_params') {
        const waited = new Promise<void>((done) => setTimeout(done, REREAD_WAIT_MS));
        await Promise.race([onReread(), waited]);
      }
      throw error;
    }
  };

  const buttons: ReactNode[] = [];
  const waits: { op: string; reason: string }[] = [];
  const confirmFor = (
    op: Exclude<OpenOp, null>,
    label: string,
    variant: 'primary' | 'secondary' | 'danger',
    disabledReason: string | null,
    body: (anchor: ReactNode) => ReactNode,
  ) => {
    const anchor = (
      <Button
        variant={variant}
        size="s"
        disabled={disabledReason !== null}
        aria-describedby={disabledReason !== null ? `goal-op-${op}-wait` : undefined}
        onClick={() => setOpen(op)}
        data-testid={`goal-op-${op}`}
      >
        {label}
      </Button>
    );
    buttons.push(<span key={op}>{body(anchor)}</span>);
    if (disabledReason !== null) waits.push({ op, reason: `${label}：${disabledReason}` });
  };
  const openProps = (op: Exclude<OpenOp, null>) => ({
    open: open === op,
    onOpenChange: (next: boolean) => setOpen(next ? op : null),
    errorOverrides: errors,
    testId: `goal-op-${op}-confirm`,
  });

  if (ops.confirm && can('confirm_goal') !== false) {
    const budget = goalBudgetRows(goal, t);
    const checkpoints = goal.planRevision.plan.steps.flatMap((step) =>
      step.kind === 'approval' ? [step] : [],
    );
    const actions = planActionsSentence(goal.planRevision.plan, goal.planRevision.hints, t);
    const hintLines = planHintLines(goal.planRevision.hints, t, gateNames, 'proposed', true);
    const note = (text: string) => `${t('注意：', 'Note: ')}${text}`;
    // Legacy 454: a plan made from a Procedure — what it was started with, and which acceptance
    // check will come back to the requester and why.
    const source = goalPlanSource(goal.revisions);
    const parameters = planSourceParameters(source, parameterDescriptions);
    const confirmOrigin = source?.confirmCheck
      ? confirmCheckOrigin(source, source.confirmCheck.key, t)
      : null;
    // Say what is confirmed in the check's own words; its key alone tells the requester nothing.
    const confirmPrompt = (() => {
      const key = source?.confirmCheck?.key;
      const check = (goal.planRevision.plan.acceptance ?? []).find((item) => item.key === key);
      return check?.kind === 'requester_confirm' && check.prompt.trim() !== ''
        ? check.prompt
        : null;
    })();
    confirmFor(
      'confirm',
      t('确认并开始', 'Confirm and start'),
      'primary',
      ops.confirm.disabledReason,
      (anchor) => (
        <Confirm
          tier="medium"
          {...openProps('confirm')}
          onOpenChange={(next) => {
            // A choice the requester discarded is not the one the next opening starts from.
            if (!next) setPlanner('propose');
            setOpen(next ? 'confirm' : null);
          }}
          anchor={anchor}
          title={t('确认这个目标', 'Confirm this goal')}
          description={t(
            '确认后目标按下面的计划开始执行，以你的授权花费预算、发起动作；需要审批的动作仍然逐个审批。',
            'Once confirmed, the goal runs the plan below, spending its budget and acting with your authority; actions that need approval are still approved one by one.',
          )}
          impact={[
            t(
              `按计划第 ${goal.planRevision.revision} 版执行 ${goal.planRevision.plan.steps.length} 个步骤`,
              `Runs the ${goal.planRevision.plan.steps.length} steps of plan v${goal.planRevision.revision}`,
            ),
            // GO19b: how many actions the plan takes itself and whom it still asks, then each that
            // nobody is asked about once this is confirmed: on a phone they have to be on the first
            // screen, where the confirm button is too (UX on #2066).
            ...(actions === null
              ? []
              : [actions.unasked ? { text: actions.text, tone: 'warn' as const } : actions.text]),
            ...hintLines
              .filter((line) => line.code === 'step_action_unasked')
              .map((line) => ({ text: note(line.text), tone: 'warn' as const })),
            t(
              `预算上限：${budget.map((row) => `${row.label} ${row.maxText}`).join('，')}`,
              `Budget: ${budget.map((row) => `${row.label} ${row.maxText}`).join(', ')}`,
            ),
            ...(goal.planRevision.plan.deliverable
              ? [
                  t(
                    `最后交给你读的：${deliverableName(goal.planRevision.plan.deliverable, t)}`,
                    `What you get to read: ${deliverableName(goal.planRevision.plan.deliverable, t)}`,
                  ),
                ]
              : []),
            // GO19a-2: where the goal stops for a person, each with who and for how long.
            ...checkpoints.map((step) => planCheckpointSentence(step, gateNames, t)),
            ...(checkpoints.length > 0
              ? [
                  t(
                    '检查点没有人同意，等它的步骤就不开始，目标暂停；它不批准任何动作',
                    'Without a yes at a checkpoint, the steps that wait for it do not start and the goal pauses; it approves no action',
                  ),
                ]
              : []),
            // S11 GO14 (UX P3-2 on #884): one Worker's output handed to another to read.
            ...goal.planRevision.plan.steps
              .filter(isWorkerPlanStep)
              .filter((step) => (step.filesFrom ?? []).length > 0)
              .map((step) =>
                t(
                  `步骤 ${step.key} ${filesFromSentence(step.filesFrom ?? [], t)}（只读）`,
                  `Step ${step.key} ${filesFromSentence(step.filesFrom ?? [], (_zh, en) => en).replace(/^R/, 'r')} (read-only)`,
                ),
              ),
            ...(source && parameters.length > 0
              ? [
                  t(
                    `从流程 ${source.name} v${source.version} 生成，启动参数如下`,
                    `Made from the Procedure ${source.name} v${source.version}, with these start parameters`,
                  ),
                  ...parameters.map((row) => {
                    const text = planSourceParameterText(row, t);
                    return t(`启动参数：${text}`, `Start parameter: ${text}`);
                  }),
                ]
              : []),
            ...(source?.confirmCheck && confirmOrigin
              ? [
                  confirmPrompt
                    ? t(
                        `所有步骤完成后，要你亲自确认「${confirmPrompt}」（验收检查 ${source.confirmCheck.key}），${confirmOrigin}`,
                        `Once every step is done, you confirm “${confirmPrompt}” (acceptance check ${source.confirmCheck.key}), ${confirmOrigin}`,
                      )
                    : t(
                        `所有步骤完成后，验收检查 ${source.confirmCheck.key} 要你亲自确认，${confirmOrigin}`,
                        `Once every step is done, acceptance check ${source.confirmCheck.key} asks you to confirm: ${confirmOrigin}`,
                      ),
                ]
              : []),
            // S11 GO5c: what the plan's checks leave to your word, and any step your authority
            // would not start now (the kernel works it out on every read of a proposal) — marked, so
            // they do not read like the lines above. An action somebody is asked about is no
            // warning (GO19b).
            ...hintLines
              .filter((line) => line.code !== 'step_action_unasked')
              .map((line) =>
                line.code === 'step_action_needs_approval' ? line.text : note(line.text),
              ),
          ]}
          confirmLabel={t('确认并开始', 'Confirm and start')}
          errorOverrides={{
            ...errors,
            // S11 GO8a: a model the catalog dropped since the proposal can be offered again, and the
            // proposal confirmed then — not "cannot be confirmed any more" (UX on #853).
            invalid_params:
              confirmRefusedText(goal.planRevision.hints, t) ??
              t(
                '计划复查没通过（比如用到的 Worker 已经停用），具体问题见技术细节。这个提议不能再确认了，请在对话里让智能体重新提一个目标。',
                'The plan no longer passes its checks (a Worker it uses was deprecated, for example); the problems are under technical details. This proposal cannot be confirmed any more: ask the agent in a chat for a new goal.',
              ),
          }}
          onConfirm={() =>
            run(
              confirmGoal({
                goalRunId,
                revision: goal.planRevision.revision,
                ...(planner !== 'off' ? { planner } : {}),
              }),
              () =>
                planner === 'propose'
                  ? t(
                      '目标已确认，开始执行。步骤失败、需要你决定，或验收没通过时，目标规划器会先提一个修订给你看。',
                      'Goal confirmed: it is starting. When a step fails and the goal waits for you, or its acceptance does not pass, the goal planner proposes a revision for you to look at first.',
                    )
                  : planner === 'apply_minor'
                    ? t(
                        '目标已确认，开始执行。步骤失败时，目标规划器会先换一条路；小修订由平台按你的授权采用，其余的修订等你决定。',
                        'Goal confirmed: it is starting. When a step fails, the goal planner looks for another way first; minor revisions are adopted by the platform on your leave, any other waits for your decision.',
                      )
                    : t('目标已确认，开始执行', 'Goal confirmed: it is starting'),
              undefined,
              { goesOn: () => true },
            )
          }
        >
          <PlannerChoice
            value={planner}
            onChange={setPlanner}
            maxRounds={goal.budget.maxRevisions}
          />
          <IntentChecksBasis
            plan={goal.planRevision.plan}
            gateNames={gateNames}
            objectNames={objectNames}
          />
          {absenceOperations ? (
            <AbsenceChecksBasis
              http={http}
              plan={goal.planRevision.plan}
              gateNames={gateNames}
              absenceOperations={absenceOperations}
            />
          ) : null}
        </Confirm>
      ),
    );
  }

  if (ops.reject && can('reject_goal') !== false) {
    confirmFor('reject', t('驳回', 'Reject'), 'secondary', null, (anchor) => (
      <Confirm
        tier="medium"
        danger
        {...openProps('reject')}
        anchor={anchor}
        title={t('驳回这个目标', 'Reject this goal')}
        impact={[
          t(
            '提议被驳回，目标取消；它没有执行过，什么也不会发生',
            'The proposal is rejected and the goal cancelled; it never ran and nothing happens',
          ),
          t(
            '想换个做法，在对话里让智能体重新提一个目标',
            'For another approach, ask the agent in a chat for a new goal',
          ),
        ]}
        confirmLabel={t('驳回', 'Reject')}
        onConfirm={() =>
          run(
            http.call<GoalOperationResultWire>('reject_goal', {
              goalRunId,
              revision: goal.planRevision.revision,
            }),
            () => t('目标已驳回', 'Goal rejected'),
          )
        }
      />
    ));
  }

  if (ops.confirmAcceptance && can('confirm_goal_acceptance') !== false) {
    const check = ops.confirmAcceptance.check;
    confirmFor(
      'confirmAcceptance',
      t('确认达成', 'Confirm achieved'),
      'primary',
      ops.confirmAcceptance.disabledReason,
      (anchor) => (
        <NoteConfirm
          {...openProps('confirmAcceptance')}
          anchor={anchor}
          title={t('确认目标达成', 'Confirm the goal is achieved')}
          description={
            check.prompt ??
            t(
              '平台的检查都通过了，最后由你确认。',
              'The platform’s checks passed; you confirm last.',
            )
          }
          impact={[
            t(
              '记为你的判定：目标达成；目标随后结束',
              'Recorded as your decision — achieved; the goal then ends',
            ),
          ]}
          confirmLabel={t('确认达成', 'Confirm achieved')}
          onConfirm={(note) =>
            run(
              http.call<GoalOperationResultWire>('confirm_goal_acceptance', {
                goalRunId,
                checkKey: check.checkKey,
                ...note,
              }),
              () => t('已确认目标达成', 'Confirmed achieved'),
            )
          }
        />
      ),
    );
  }

  // Design review P2-1 (one primary per page): while the planner's proposal waits for this reader,
  // its 「接受并继续」 is the page's primary, so 继续 here steps back.
  const plannerDecides =
    pendingPlannerProposal(goal) !== null &&
    mayDecidePlannerProposal(goal, viewer) &&
    can('decide_plan_revision') !== false;
  if (ops.resume && can('resume_goal') !== false) {
    const resumeVariant = plannerDecides ? 'secondary' : 'primary';
    confirmFor(
      'resume',
      t('继续', 'Resume'),
      resumeVariant,
      ops.resume.disabledReason,
      (anchor) => (
        <ResumeConfirm
          {...openProps('resume')}
          anchor={anchor}
          goal={goal}
          gateNames={gateNames}
          onResume={(retrySteps) =>
            run(
              http.call<ResumeGoalResultWire>('resume_goal', {
                goalRunId,
                ...(retrySteps.length > 0 ? { retrySteps } : {}),
              }),
              (result) =>
                result.retriedStepRunIds.length > 0
                  ? t(
                      `目标已继续，重试 ${result.retriedStepRunIds.length} 个步骤`,
                      `Goal resumed, retrying ${result.retriedStepRunIds.length} steps`,
                    )
                  : t('目标已继续', 'Goal resumed'),
              undefined,
              { goesOn: () => true },
            )
          }
        />
      ),
    );
  }

  if (ops.revise && onRevise && can('revise_goal') !== false) {
    const { disabledReason } = ops.revise;
    const label = t('修订计划…', 'Revise plan…');
    buttons.push(
      <Button
        key="revise"
        variant="secondary"
        size="s"
        disabled={disabledReason !== null}
        aria-describedby={disabledReason !== null ? 'goal-op-revise-wait' : undefined}
        onClick={onRevise}
        data-testid="goal-op-revise"
      >
        {label}
      </Button>,
    );
    if (disabledReason !== null)
      waits.push({ op: 'revise', reason: `${label}：${disabledReason}` });
  }

  if (ops.pause && can('pause_goal') !== false) {
    const holds = ops.pause.holds;
    confirmFor(
      'pause',
      holds ? t('暂停并锁定', 'Pause and hold') : t('暂停', 'Pause'),
      'secondary',
      null,
      (anchor) => (
        <Confirm
          tier="medium"
          {...openProps('pause')}
          anchor={anchor}
          title={
            holds
              ? t('暂停并锁定这个目标', 'Pause and hold this goal')
              : t('暂停这个目标', 'Pause this goal')
          }
          impact={[
            t(
              '不再开始新的步骤尝试；正在运行的会跑完并记录，它们发起的动作照常审批和执行',
              'No new step attempt starts; running ones finish and are recorded, their actions still approved and run',
            ),
            // UX P2-3 on #866: pausing drops the planner's round under way, as resuming does.
            ...plannerWorkDropped(goal, t),
            ...(holds
              ? [
                  t(
                    '这是别人的目标，你的暂停是锁定：请求人不能自己继续，要等工作区所有者解除',
                    'This is someone else’s goal, so your pause is a hold: its requester cannot resume it until a workspace owner lifts the hold',
                  ),
                ]
              : []),
            t('要立刻停下所有动作，用「取消」', 'To stop everything now, cancel instead'),
          ]}
          confirmLabel={holds ? t('暂停并锁定', 'Pause and hold') : t('暂停', 'Pause')}
          onConfirm={() =>
            run(http.call<GoalOperationResultWire>('pause_goal', { goalRunId }), () =>
              holds
                ? t('目标已暂停并锁定', 'Goal paused and held')
                : t('目标已暂停', 'Goal paused'),
            )
          }
        />
      ),
    );
  }

  if (ops.hold && can('pause_goal') !== false) {
    confirmFor('hold', t('锁定', 'Hold'), 'secondary', null, (anchor) => (
      <Confirm
        tier="medium"
        {...openProps('hold')}
        anchor={anchor}
        title={t('锁定这个目标', 'Hold this goal')}
        impact={[
          t(
            '目标已经暂停；锁定后请求人不能自己继续，要等工作区所有者解除',
            'The goal is already paused; once held, its requester cannot resume it until a workspace owner lifts the hold',
          ),
          t('请求人仍可改计划、结束或取消', 'Its requester can still revise, end or cancel it'),
          // UX P2-3 on #866: a hold drops the planner's round under way too (its proposal, once
          // made, the requester may still accept).
          ...(runningPlanningRound(goal)
            ? [
                t(
                  '正在进行的这一轮规划会作废，它的规划任务会停下',
                  'The planning round under way is dropped, and its planning task stopped',
                ),
              ]
            : []),
        ]}
        confirmLabel={t('锁定', 'Hold')}
        onConfirm={() =>
          run(http.call<GoalOperationResultWire>('pause_goal', { goalRunId }), () =>
            t('目标已锁定', 'Goal held'),
          )
        }
      />
    ));
  }

  if (ops.release && can('release_goal_hold') !== false) {
    confirmFor('release', t('解除锁定', 'Lift hold'), 'secondary', null, (anchor) => (
      <Confirm
        tier="medium"
        {...openProps('release')}
        anchor={anchor}
        title={t('解除锁定', 'Lift the hold')}
        impact={[
          t(
            '目标仍然暂停：由请求人决定继续、改计划、结束或取消，解除本身不会让任何东西运行',
            'The goal stays paused: its requester decides to resume, revise, end or cancel it; lifting the hold runs nothing',
          ),
        ]}
        confirmLabel={t('解除锁定', 'Lift hold')}
        onConfirm={() =>
          run(http.call<GoalOperationResultWire>('release_goal_hold', { goalRunId }), () =>
            t('锁定已解除', 'Hold lifted'),
          )
        }
      >
        {open === 'release' ? <HoldPlanChanges goal={goal} http={http} /> : null}
      </Confirm>
    ));
  }

  if (ops.end && can('end_goal') !== false) {
    const endOp = ops.end;
    confirmFor('end', t('结束目标…', 'End goal…'), 'secondary', endOp.disabledReason, (anchor) => (
      <EndConfirm
        {...openProps('end')}
        anchor={anchor}
        achievedAllowed={endOp.achieved}
        nothingStarted={endOp.nothingStarted}
        overridden={checksOverriddenByEnding(goal, gateNames, t, objectNames)}
        plannerDropped={plannerWorkDropped(goal, t)}
        onEnd={(outcome, note) =>
          run(
            http.call<GoalOperationResultWire>('end_goal', { goalRunId, outcome, ...note }),
            () =>
              outcome === 'achieved'
                ? t('目标已结束：达成', 'Goal ended: achieved')
                : t('目标已结束：未达成', 'Goal ended: not achieved'),
          )
        }
      />
    ));
  }

  if (ops.cancel && can('cancel_goal') !== false) {
    const notEnded = goal.steps.filter(
      (step) =>
        step.supersededInRevision === null &&
        !['succeeded', 'superseded', 'cancelled', 'skipped'].includes(step.status),
    ).length;
    confirmFor('cancel', t('取消目标', 'Cancel goal'), 'danger', null, (anchor) => (
      <Confirm
        tier="irreversible"
        {...openProps('cancel')}
        anchor={anchor}
        title={t('取消这个目标', 'Cancel this goal')}
        impact={[
          t(`${notEnded} 个没结束的步骤会被取消`, `${notEnded} steps not yet ended are cancelled`),
          t(
            '还没开始执行的动作会被撤回；正在执行的动作停不下来，会自己结束，结束前目标显示「取消中」',
            'Actions not yet started are withdrawn; ones already executing cannot be stopped and end on their own — until then the goal reads Cancelling',
          ),
          t(
            '取消后不能恢复；需要时重新提一个目标',
            'Cannot be undone — propose a new goal if needed',
          ),
          ...plannerWorkDropped(goal, t),
        ]}
        confirmLabel={t('取消目标', 'Cancel goal')}
        onConfirm={() =>
          run(http.call<CancelGoalResultWire>('cancel_goal', { goalRunId }), (result) =>
            t(
              `目标已取消：${result.cancelledStepRunIds.length} 个步骤取消，${result.withdrawnActionRequestIds.length} 个动作撤回`,
              `Goal cancelled: ${result.cancelledStepRunIds.length} steps cancelled, ${result.withdrawnActionRequestIds.length} actions withdrawn`,
            ),
          )
        }
      />
    ));
  }

  // RS3. Kept while its dialog is open: a refusal because the goal was marked meanwhile re-reads the
  // goal, and what the requester had written must still be there to copy.
  if ((ops.refute || open === 'refute') && can('refute_goal') !== false) {
    confirmFor(
      'refute',
      t('标为没达成…', 'Mark as not achieved…'),
      'secondary',
      ops.refute?.disabledReason ?? null,
      (anchor) => (
        <RefuteConfirm
          {...openProps('refute')}
          onOpenChange={(next) => {
            setOpen(next ? 'refute' : null);
            if (!next && !ops.refute) onButtonGone?.();
          }}
          anchor={anchor}
          onRefute={(cause, reason) =>
            run(
              http.call<GoalRefutationResultWire>('refute_goal', { goalRunId, cause, reason }),
              () =>
                t(
                  '已标为没达成。原来的结论不变，这个目标不再算作成功的先例；标错了可以撤回。',
                  'Marked as not achieved. The recorded outcome stays, and the goal no longer counts as a success to learn from; withdraw the mark if it was a mistake.',
                ),
              undefined,
              {
                takesFocus: true,
                staleMessage: t(
                  '这个目标刚刚已经标过没达成，原因或理由不一样，刚才填的没有保存。要换一种说法，先撤回下面这条，再重新标。',
                  'This goal had just been marked as not achieved with another cause or reason, so yours was not saved. To change it, withdraw the mark below, then mark the goal again.',
                ),
              },
            )
          }
        />
      ),
    );
  }

  if (buttons.length === 0) return null;
  return (
    <div className="stack-s" data-testid="goal-operations">
      <div className="row-wrap">{buttons}</div>
      {waits.map((wait) => (
        <p
          key={wait.op}
          id={`goal-op-${wait.op}-wait`}
          className="text-small text-3"
          data-testid="goal-op-wait"
        >
          {wait.reason}
        </p>
      ))}
    </div>
  );
}

/** Awaits an operation's call and tells the page what it did — or that nothing changed, the
 *  operation having already been so (`changed: false`). A refusal throws on into `kit/confirm`,
 *  which shows it inline and stays open; one because the goal had moved on (409
 *  `illegal_transition`) also has the page read it again and say where it stands, since the button
 *  that was pressed may not be there any more. */
export function useOperationDone(onDone: (outcome: GoalOperationOutcome) => void, goal: GoalMark) {
  const t = useT();
  const { status, updatedAt } = goal;
  return useCallback(
    async <R extends { readonly changed: boolean }>(
      call: Promise<R>,
      done: (result: R) => string,
      notes?: (result: R) => readonly OutcomeNote[],
      {
        takesFocus = false,
        goesOn,
        staleMessage,
      }: {
        readonly takesFocus?: boolean;
        /** Whether what it did set the goal going (`wentOnFrom`). */
        readonly goesOn?: (result: R) => boolean;
        readonly staleMessage?: string;
      } = {},
    ): Promise<void> => {
      let result: R;
      try {
        result = await call;
      } catch (error) {
        if (error instanceof HttpError && error.code === 'illegal_transition') {
          onDone({ kind: 'stale', before: { status, updatedAt }, message: staleMessage });
        }
        throw error;
      }
      onDone(
        result.changed
          ? {
              kind: 'done',
              message: done(result),
              notes: notes?.(result) ?? [],
              takesFocus,
              ...(goesOn?.(result) ? { wentOnFrom: { status, updatedAt } } : {}),
            }
          : {
              kind: 'done',
              message: t('它已经是这样了，没有变化', 'Already so: nothing changed'),
              takesFocus,
            },
      );
    },
    [onDone, t, status, updatedAt],
  );
}

interface OpenControl {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly errorOverrides: ErrorOverrides;
  readonly testId: string;
  readonly anchor: ReactNode;
}

/** The optional note a decision keeps, and its field. A dialog stays mounted while closed, so it
 *  calls `clear` as it closes: a note the person chose to discard must not come back. */
export function useNote(): {
  readonly value: string;
  readonly clear: () => void;
  readonly params: { note?: string };
  readonly field: ReactNode;
  readonly tooLong: boolean;
} {
  const t = useT();
  const id = useId();
  const [value, setValue] = useState('');
  const trimmed = value.trim();
  const tooLong = trimmed.length > MAX_GOAL_NOTE_CHARS;
  return {
    value,
    clear: () => setValue(''),
    params: trimmed === '' ? {} : { note: trimmed },
    tooLong,
    field: (
      <Field
        id={id}
        label={t('备注（可选）', 'Note (optional)')}
        hint={t(
          `和你的判定一起记下，最多 ${MAX_GOAL_NOTE_CHARS} 字。写发生了什么，不要写凭据的值。`,
          `Kept with your decision, at most ${MAX_GOAL_NOTE_CHARS} characters. Say what happened, never a credential’s value.`,
        )}
        error={
          tooLong
            ? t(
                `超出 ${trimmed.length - MAX_GOAL_NOTE_CHARS} 字`,
                `${trimmed.length - MAX_GOAL_NOTE_CHARS} characters too long`,
              )
            : undefined
        }
      >
        <Textarea
          id={id}
          aria-label={t('备注', 'Note')}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          minRows={2}
          maxRows={5}
          invalid={tooLong}
          data-testid="goal-op-note"
        />
      </Field>
    ),
  };
}

function NoteConfirm({
  title,
  description,
  impact,
  confirmLabel,
  onConfirm,
  ...control
}: OpenControl & {
  readonly title: string;
  readonly description: string;
  readonly impact: readonly string[];
  readonly confirmLabel: string;
  readonly onConfirm: (note: { note?: string }) => Promise<void>;
}) {
  const note = useNote();
  return (
    <Confirm
      tier="medium"
      {...control}
      onOpenChange={(next) => {
        if (!next) note.clear();
        control.onOpenChange(next);
      }}
      title={title}
      description={description}
      impact={impact}
      confirmLabel={confirmLabel}
      confirmDisabled={note.tooLong}
      onConfirm={() => onConfirm(note.params)}
    >
      {note.field}
    </Confirm>
  );
}

type PlannerChoiceValue = 'off' | GoalPlannerMode;

/** S11 GO9a: the confirm card's goal planner choice — what saying yes lets it do, and what not.
 *  GO9b: three ways — no planner, its proposals for the requester to decide, or minor revisions
 *  the platform adopts for them (`@nexttime/shared` `GOAL_PLANNER_MODE_VALUES`). */
function PlannerChoice({
  value,
  onChange,
  maxRounds,
}: {
  readonly value: PlannerChoiceValue;
  readonly onChange: (value: PlannerChoiceValue) => void;
  /** S11 GO10: the plan's revision limit, which also bounds the planner's rounds. */
  readonly maxRounds: number;
}) {
  const t = useT();
  const name = useId();
  const hintId = useId();
  // S11 GO10: every round the planner runs counts against the revision limit, whatever it came to.
  // UX P3-1 on #870: the same limit as the plan revisions, counted apart from them.
  const none = maxRounds === 0;
  const rounds = t(
    `规划器最多跑 ${maxRounds} 轮，上限和计划修订次数相同，两者各自计数；被拒或没提出修订的轮也算一轮。`,
    `The planner runs at most ${maxRounds} ${maxRounds === 1 ? 'round' : 'rounds'}: the same limit as plan revisions, counted apart from them; a round that is rejected or proposes nothing counts too.`,
  );
  const options: readonly { value: PlannerChoiceValue; label: string }[] = [
    {
      value: 'off',
      label: t(
        '不用目标规划器：步骤失败或验收没通过时由我自己处理',
        'No goal planner: I handle a failed step or a failed acceptance myself',
      ),
    },
    {
      value: 'propose',
      label: t(
        '步骤失败、需要我决定，或验收没通过时，让目标规划器提一个修订，由我决定',
        'When a step fails and the goal waits for me, or its acceptance does not pass, let the goal planner propose a revision for me to decide',
      ),
    },
    {
      value: 'apply_minor',
      label: t(
        '步骤失败时让目标规划器换一条路，小修订由平台替我采用、目标不停',
        'When a step fails, let the goal planner find another way, and the platform adopt minor revisions for me without stopping the goal',
      ),
    },
  ];
  return (
    <fieldset
      className="stack-s fieldset-box"
      data-testid="goal-op-confirm-planner"
      aria-describedby={hintId}
    >
      <legend className="text-small">{t('目标规划器', 'Goal planner')}</legend>
      {/* UX P3-6 on #864: each choice on one line with its control at phone width, wrapping. */}
      {options.map((option) => (
        <label key={option.value} className="radio-option text-small">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={none && option.value !== 'off'}
            onChange={() => onChange(option.value)}
            data-testid={`goal-op-confirm-planner-${option.value}`}
          />
          <span>{option.label}</span>
        </label>
      ))}
      {none ? (
        <span id={hintId} className="text-small text-3">
          {t(
            '这个目标的计划修订上限是 0，规划器不会运行，所以只能选「不用目标规划器」。步骤失败、需要人决定时，目标暂停，由你自己重试、修订或取消；所有步骤都成功但目标的验收没通过时也暂停，由你继续以再验收一次、修订或结束目标。',
            'This goal allows no plan revision, so the planner will not run and “No goal planner” is the only choice. When a step fails and a person must decide, the goal pauses for you to retry, revise or cancel it yourself; when every step succeeds but the goal’s verification does not pass, it pauses too, for you to resume to verify again, revise or end it.',
          )}
        </span>
      ) : value === 'apply_minor' ? (
        // UX P3-2 on #870: one rule a line.
        <ul
          id={hintId}
          className="text-small text-3 stack-s"
          data-testid="goal-op-confirm-planner-rules"
        >
          <li>
            {t(
              '小修订只换 Worker、输入、顺序或重试次数，做的事只读、思考和汇报，验收不变：平台替你采用，目标不停。',
              'A minor revision only changes the Worker, input, order or retry limit of work that reads, thinks and reports, on unchanged checks: the platform adopts it for you and the goal goes on.',
            )}
          </li>
          <li>
            {t(
              '其余修订暂停目标，等你决定：改验收、新增能执行动作的步骤、让步骤用到原来没有的门（哪怕只是读取）、需要有人批准才能开始、或会停下还在跑的工作。',
              'Any other revision pauses the goal for your decision: one that changes acceptance, adds a step that can act, gives a step a gate it did not reach (even only to read), needs a person to start, or would stop work still running.',
            )}
          </li>
          <li>
            {t(
              '所有步骤都成功但目标的验收没通过时，规划器只提议，修订由你决定。',
              'When every step succeeded and the goal’s acceptance did not pass, the planner only proposes; you decide the revision.',
            )}
          </li>
          <li>
            {t(
              '同一步的工作平台最多替你改两次，换了步骤名也算同一步。',
              'The platform changes the work of one step at most twice for you, under a new step key too.',
            )}
          </li>
          <li>
            {t(
              `连续 ${GOAL_PLANNER_NO_PROGRESS_LIMIT} 轮换路都没让任何一步成功时，目标暂停，等你决定。`,
              `When ${GOAL_PLANNER_NO_PROGRESS_LIMIT} rounds in a row make no step succeed, the goal pauses for your decision.`,
            )}
          </li>
          <li>{rounds}</li>
          <li>
            {t(
              '规划器看不到外部系统，也不能发起动作；它用掉的 token 计入这个目标的预算。',
              'The planner sees no outside system and cannot act; the tokens it uses count against this goal’s budget.',
            )}
          </li>
          <li>
            {t('确认后不能再改这个选择。', 'This choice cannot be changed after confirming.')}
          </li>
        </ul>
      ) : (
        <span id={hintId} className="text-small text-3">
          {value === 'propose'
            ? t(
                `规划器只提议、不执行：它看不到外部系统，也不能发起动作；它提的修订要你接受才生效。${rounds}它用掉的 token 计入这个目标的预算。确认后不能再改这个选择。`,
                `The planner only proposes and runs nothing: it sees no outside system and cannot act; what it proposes takes effect only once you accept it. ${rounds} The tokens it uses count against this goal’s budget. This choice cannot be changed after confirming.`,
              )
            : t(
                '步骤失败、需要人决定时，目标暂停，由你自己重试、修订或取消；所有步骤都成功但目标的验收没通过时也暂停，由你继续以再验收一次、修订或结束目标。确认后不能再改这个选择。',
                'When a step fails and a person must decide, the goal pauses for you to retry, revise or cancel it yourself; when every step succeeds but the goal’s verification does not pass, it pauses too, for you to resume to verify again, revise or end it. This choice cannot be changed after confirming.',
              )}
        </span>
      )}
    </fieldset>
  );
}

function ResumeConfirm({
  goal,
  gateNames,
  onResume,
  ...control
}: OpenControl & {
  readonly goal: GoalDetailWire;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly onResume: (retrySteps: string[]) => Promise<void>;
}) {
  const t = useT();
  const failed = retryableStepKeys(goal);
  const checkpoints = new Set(goal.steps.filter(canBeAskedAgain).map((step) => step.stepKey));
  // UX P2-1 on #864: resuming drops what the planner is doing for this pause.
  // UX P3-4 on #870: after a no-progress pause, what the planner does next once resumed.
  const left = Math.max(goal.budget.maxRevisions - goal.usage.plannerRounds, 0);
  // UX P2-1 on #872: after the goal's verification did not pass, what resuming does.
  const verification = verificationRoundOnResume(goal);
  const filesStep = stepFilesPauseStep(goal);
  const bindingStep = bindingPauseStep(goal);
  const starts = revisionActionLines(goal.planRevision, gateNames, t);
  const runs = liveRuns(goal);
  const asked = [...runs.values()].filter(
    (step) =>
      step.kind === 'operation' &&
      step.actions.some((action) => action.status === 'pending_approval'),
  ).length;
  const impact: ImpactLine[] = [
    // GO19b: pressing this is what sets the plan's actions going.
    ...starts,
    // One asked for before the pause is not among those: resuming changes nothing of it.
    ...(asked > 0
      ? [
          t(
            `${starts.length > 0 ? '另有' : '有'} ${asked} 个动作已经发起，还在等审批`,
            `${asked} ${starts.length > 0 ? 'more ' : ''}${asked === 1 ? 'action has' : 'actions have'} been asked for and still ${asked === 1 ? 'waits' : 'wait'} for approval`,
          ),
        ]
      : []),
    ...(verification !== null
      ? [
          t(
            `所有步骤都已完成：继续后平台重新验收目标（第 ${verification} 轮），不会重跑步骤`,
            `Every step is done: once resumed, the platform verifies the goal again (round ${verification}) and runs no step again`,
          ),
        ]
      : []),
    ...plannerWorkDropped(goal, t),
    // RS2: resuming is how the platform looks again.
    ...(unexpectedBaselines(goal).length > 0
      ? [
          t(
            '平台先重新看一次没对上的验收检查；还是对不上的话，目标会再次暂停，不开始新的步骤',
            'The platform first looks again at the acceptance checks that were not as the plan says; if they still are not, the goal pauses again and starts no step',
          ),
        ]
      : []),
    // Legacy 1216: nor does it change what an earlier step handed back.
    ...(bindingStep !== null
      ? [
          t(
            `步骤「${bindingStep}」要用的输入仍然取不到，目标会在这一步再次暂停`,
            `What step “${bindingStep}” takes into its input still cannot be had, so the goal pauses at that step again`,
          ),
        ]
      : []),
    // S11 GO14 (UX P3-3 on #884): resuming does not make the files there.
    ...(filesStep !== null && filesStep !== bindingStep
      ? [
          t(
            `步骤「${filesStep}」要读的文件仍然交不出去时，会在这一步再次暂停；要换一份文件，用「修订计划…」`,
            `If the files step “${filesStep}” reads still cannot be handed on, the goal pauses at that step again; for other files, use “Revise plan…”`,
          ),
        ]
      : []),
    ...(goal.pauseReason === 'no_progress'
      ? [
          left > 0
            ? t(
                `继续后重新计数：步骤再失败时，规划器还会换路，还能跑 ${left} 轮`,
                `The count starts again: when a step fails again the planner looks for another way, for ${left} more ${left === 1 ? 'round' : 'rounds'} at most`,
              )
            : t(
                `规划器轮数已用完（${goal.usage.plannerRounds}/${goal.budget.maxRevisions}）：继续后步骤再失败时，规划器不再运行，目标暂停等你决定`,
                `The planner rounds are used up (${goal.usage.plannerRounds}/${goal.budget.maxRevisions}): when a step fails again no planner runs, and the goal pauses for your decision`,
              ),
        ]
      : []),
  ];
  // GO19b: what trying a step again comes to when it is an action. One that ran is only looked at
  // again (the kernel's `startOperation`).
  const retriedAction = (key: string): string | null => {
    const step = goal.planRevision.plan.steps.find((entry) => entry.key === key);
    if (step?.kind !== 'operation') return null;
    const name = actionKindTagText(step.operation.name);
    return actionRan(runs.get(key)) === 'ran'
      ? t(
          `动作 ${name} 已经执行过：只重新核对，不再执行`,
          `its action ${name} ran already: only checked again, not run again`,
        )
      : t(
          `会再次提出动作 ${name}，要不要人审批按门上的规则`,
          `asks for its action ${name} again; the gate’s rules decide whether somebody has to approve it`,
        );
  };
  // What the person ticked or unticked. Where only checkpoints did not pass, resuming without asking
  // again stops at them at once, so they start ticked (UX seat on #1970).
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const askAgain = failed.every((key) => checkpoints.has(key));
  const retried = (key: string) => chosen.get(key) ?? askAgain;
  return (
    <Confirm
      tier="medium"
      {...control}
      onOpenChange={(next) => {
        if (!next) setChosen(new Map());
        control.onOpenChange(next);
      }}
      title={t('继续这个目标', 'Resume this goal')}
      description={t(
        '目标马上继续推进，以你的授权花费预算、发起动作；继续前会再检查一遍预算和计划。',
        'The goal moves on at once, spending its budget and acting with your authority; its budget and plan are checked again first.',
      )}
      {...(impact.length > 0 ? { impact } : {})}
      confirmLabel={t('继续', 'Resume')}
      onConfirm={() => onResume(failed.filter(retried))}
    >
      {failed.length > 0 ? (
        <fieldset className="stack-s fieldset-box" data-testid="goal-op-resume-retry">
          <legend className="text-small">
            {t(
              '同时重试这些失败的步骤（不选的保持失败）',
              'Also retry these failed steps (unticked ones stay failed)',
            )}
          </legend>
          {failed.map((key) => (
            <label key={key} className="row-wrap text-small">
              <input
                type="checkbox"
                checked={retried(key)}
                onChange={(event) => setChosen(new Map(chosen).set(key, event.target.checked))}
              />
              <span className="mono">{key}</span>
              {checkpoints.has(key) ? (
                <span className="text-3">{t('检查点，再问一次', 'checkpoint: ask again')}</span>
              ) : null}
              {retriedAction(key) !== null ? (
                <span className="text-3">{retriedAction(key)}</span>
              ) : null}
            </label>
          ))}
        </fieldset>
      ) : null}
    </Confirm>
  );
}

type EndOutcome = 'not_achieved' | 'achieved';

function EndConfirm({
  achievedAllowed,
  nothingStarted,
  overridden,
  plannerDropped,
  onEnd,
  ...control
}: OpenControl & {
  readonly achievedAllowed: boolean;
  /** RS2 (I-BL4): no step that does work has started, so ending as achieved is not offered. */
  readonly nothingStarted: boolean;
  /** The acceptance checks that ending as achieved records as the requester's decision. */
  readonly overridden: readonly OverriddenCheck[];
  /** UX P2-5 on #864: what ending does to the planner's work for this pause. */
  readonly plannerDropped: readonly string[];
  readonly onEnd: (outcome: EndOutcome, note: { note?: string }) => Promise<void>;
}) {
  const t = useT();
  const id = useId();
  const [outcome, setOutcome] = useState<EndOutcome>('not_achieved');
  const note = useNote();
  return (
    <Confirm
      tier="medium"
      {...control}
      onOpenChange={(next) => {
        if (!next) {
          setOutcome('not_achieved');
          note.clear();
        }
        control.onOpenChange(next);
      }}
      title={t('按你的判定结束目标', 'End the goal on your word')}
      impact={[
        t(
          '还没开始的步骤会被跳过；目标结束后不能再继续',
          'Steps not started are skipped; the goal cannot go on afterwards',
        ),
        ...(outcome === 'achieved'
          ? [
              overridden.length > 0
                ? t(
                    `这些验收检查没通过或还没做，会记为「请求人判定通过」并写进审计：${overridden.map((check) => `${check.key}（${check.sentence}）`).join('；')}`,
                    `These acceptance checks did not pass or have not run, and are recorded as passed on the requester’s decision, in the audit trail: ${overridden.map((check) => `${check.key} (${check.sentence})`).join('; ')}`,
                  )
                : t('验收检查都已通过', 'Every acceptance check has passed'),
            ]
          : []),
        ...plannerDropped,
      ]}
      confirmLabel={t('结束目标', 'End goal')}
      confirmDisabled={note.tooLong}
      onConfirm={() => onEnd(outcome, note.params)}
    >
      <Field
        id={id}
        label={t('结果', 'Outcome')}
        hint={
          nothingStarted
            ? t(
                '还没有步骤做过事，不能记为达成。',
                'No step has done any work yet, so it cannot be recorded as achieved.',
              )
            : undefined
        }
      >
        <Select
          id={id}
          aria-label={t('结果', 'Outcome')}
          className="select-fit"
          value={outcome}
          onChange={(event) => setOutcome(event.target.value as EndOutcome)}
          data-testid="goal-op-end-outcome"
        >
          <option value="not_achieved">{t('未达成', 'Not achieved')}</option>
          {achievedAllowed ? <option value="achieved">{t('达成', 'Achieved')}</option> : null}
        </Select>
      </Field>
      {note.field}
    </Confirm>
  );
}

/** Inside the 解除锁定 confirm: whether the requester changed the plan while the goal was held
 *  (review #493 on #685) — the hold's time from the goal's audit trail, then the revisions
 *  accepted since. */
function HoldPlanChanges({
  goal,
  http,
}: { readonly goal: GoalDetailWire; readonly http: CapabilityCaller }) {
  const t = useT();
  const can = useRoleCan(http);
  const mayReadAudit = can('audit_query') === true;
  const load = useCallback(async () => {
    if (!mayReadAudit) return null;
    // By action, not the goal's whole trail: every read of the goal writes an audit row too, so a
    // page of the trail can hold none of the hold (review #501 on #697).
    const query = (action: string, limit: number) =>
      http.call<{ items: readonly AuditRecordWire[] }>('audit_query', {
        filter: { resourceType: 'goal_run', resourceId: goal.id, action },
        limit,
      });
    const [holds, pauses] = await Promise.all([
      query('goal_run.hold', 1),
      query('goal_run.pause', 50),
    ]);
    return holdPlacedAt([...holds.items, ...pauses.items]);
  }, [http, goal.id, mayReadAudit]);
  const heldAt = useResource(load);
  if (can('audit_query') === null || heldAt.state.status === 'loading') {
    return <SkeletonRows count={1} label={t('读取锁定时间', 'Reading when it was held')} />;
  }
  const since = heldAt.state.status === 'ready' ? heldAt.state.data : null;
  if (since === null) {
    return (
      <Notice tone="info" testId="goal-hold-plan">
        {t(
          `没查到锁定的时间；当前生效的是计划第 ${goal.currentRevision ?? 1} 版，下面的「计划版本」列出了每一版的时间。`,
          `Could not find when it was held; plan v${goal.currentRevision ?? 1} is in force; Plan revisions below lists when each version came.`,
        )}
      </Notice>
    );
  }
  const changed = revisionsSince(goal.revisions, since);
  if (changed.length === 0) {
    return (
      <Notice tone="info" testId="goal-hold-plan">
        {t('锁定后计划没有改过。', 'The plan has not changed since the hold.')}
      </Notice>
    );
  }
  return (
    <Notice tone="warn" testId="goal-hold-plan">
      {t(
        `锁定后请求人改过计划：${changed.map((revision) => `第 ${revision.revision} 版`).join('、')}。解除前先在下面的「计划版本」里看看改了什么。`,
        `Its requester revised the plan while it was held: ${changed.map((revision) => `v${revision.revision}`).join(', ')}. Look at what changed under Plan revisions below before lifting the hold.`,
      )}
    </Notice>
  );
}
