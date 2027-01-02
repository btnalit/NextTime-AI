import {
  ACCEPTANCE_CHECK_INTENT_VALUES,
  type AcceptanceCheck,
  type AcceptanceCheckIntent,
  type GoalDetailWire,
  MAX_REVISION_REASON_CHARS,
  MAX_STEP_ATTEMPTS,
  type ReviseGoalResultWire,
  SECRET_FIELD_MASK,
  type StepRunWire,
} from '@nexttime/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { byData, firstProblem, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import { useFormDraft } from '../../hooks/useFormDraft.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { workerContractOf } from '../../lib/catalog.js';
import {
  checkIntentLabel,
  checkIntentMeaning,
  holdOnlyProblemText,
  intentChangeLines,
} from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionFate, actionRan, definitionReplacedText } from '../../lib/goal-action-draft.js';
import { deliverableChange } from '../../lib/goal-deliverable.js';
import {
  type CheckDraft,
  DEFAULT_ATTEMPTS,
  type FieldKey,
  type PlanDraft,
  type StepDraft,
  actionCallChanged,
  actionChanged,
  actionOriginal,
  budgetOf,
  canAddReview,
  checkpointWait,
  draftFromDetail,
  draftProblems,
  emptyAction,
  emptyCheckpoint,
  emptyStep,
  endedKeptSteps,
  fieldOfProblem,
  fieldOfRefusal,
  hasRequesterConfirm,
  holdRefusedAt,
  intentDraftOf,
  isConfirmDraft,
  isWorkerDraft,
  liveRuns,
  originalPrompt,
  planContractNotes,
  planOf,
  prettyInput,
  releasableActions,
  removalsOf,
  requesterConfirmDraft,
  reviewCheckDraft,
  reviewDraftOf,
  shownOnly,
  stepEnded,
  supersededAskedActions,
  supersededLiveSteps,
  taskLive,
  wallClockShort,
  withdrawnCheckpoints,
  workerChanged,
  workerOriginal,
} from '../../lib/goal-plan-draft.js';
import { plannerWorkDropped } from '../../lib/goal-planner.js';
import {
  addedActionSentence,
  confirmCheckOrigin,
  goalBudgetRows,
  goalPlanSource,
  isStepAuthorityHint,
  isStepContractHint,
  planCheckSentence,
  planDiff,
  stepHeldLabel,
  stepRemovalText,
  waitPastLeftText,
} from '../../lib/goals.js';
import type { SkillRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { type Translate, useT } from '../../lib/i18n.js';
import type { ParamProblem } from '../../lib/operation-params.js';
import { planStepDiff, stepChangeLine } from '../../lib/plan-step-diff.js';
import { planCheckpointSentence } from '../../lib/step-approvals.js';
import {
  type WorkerDefinitionSummary,
  definitionVersions,
  distinctDefinitionName,
  latestPerDefinition,
  versionOptionText,
  workerDefinitionChoices,
} from '../../lib/tasks.js';
import { Button } from '../kit/button.js';
import { Confirm, type ImpactLine } from '../kit/confirm.js';
import { Field, describedBy } from '../kit/field.js';
import { Notice } from '../kit/notice.js';
import { RestoredDraftNotice } from '../kit/restored-draft-notice.js';
import { DashboardCard } from '../kit/section.js';
import { Select } from '../kit/select.js';
import { StatusChip } from '../kit/status-chip.js';
import { Textarea } from '../kit/textarea.js';
import { ActionChip } from './ActionChip.js';
import { ActionFields } from './ActionFields.js';
import { CheckpointFields } from './CheckpointFields.js';
import { DeliverableField } from './DeliverableField.js';
import {
  type GoalOperationOutcome,
  goalOperationErrors,
  hintNote,
  useOperationDone,
} from './GoalOperationsBar.js';
import { OutputContractFields } from './OutputContract.js';
import { ReviewCheckEditor } from './ReviewCheckEditor.js';
import { StepKindChip } from './StepKindFields.js';
import { type SkillDirectory, StepSpecEditor } from './StepSpecEditor.js';

export interface GoalPlanEditorProps {
  readonly goal: GoalDetailWire;
  readonly http: CapabilityCaller;
  readonly gateNames: ReadonlyMap<string, string>;
  /** Legacy 470: the Objects the checks name by id, 「名字 · 类型」 (`useObjectLabels`). */
  readonly objectNames?: ReadonlyMap<string, string>;
  /** Leaves the editor, nothing sent. */
  readonly onCancel: () => void;
  /** After the revision — or a refusal because the goal had moved on: the page says so, re-reads
   *  the goal and leaves the editor. */
  readonly onDone: (outcome: GoalOperationOutcome) => void;
}

/**
 * components/goals/GoalPlanEditor (S11 GO6, plan editor): the requester revising the plan of a
 * paused goal (`revise_goal`, GO5b) — the plan in force as the page read it, step by step, with
 * what may change chosen where it can be (`lib/goal-plan-draft.ts`): the Worker and its version
 * from the published ones, dependencies from the plan's own steps, attempts within the limit. A
 * step that has ended cannot change (the kernel refuses), so it reads as it is and may only be
 * removed. Checks the platform makes stay as they are (a person adds or changes those through the
 * entry agent); the requester's own confirmation is written here, and so is an independent review
 * (S11 GO18b, `ReviewCheckEditor`): steps ticked, criteria described and weighted, the line and
 * the model picked. A checkpoint (GO19a-2, `CheckpointFields`) and an action the platform takes
 * itself (GO19b, `ActionFields`) are written here as well. The budget
 * is prefilled and sent only when changed; a live step this revision removes or changes is
 * terminated unless the person lets it finish and releases some of its requests.
 *
 * Every problem shows on its field: the editor's own before sending (a text still holding the
 * `[redacted]` mark a read put where a credential stood is one — the original is never shown
 * again, so it must be written anew), and the kernel's after (400 `credentials_in_text` /
 * `redacted_text_submitted` on `details.field`, `invalid_params` with `details.problems`). A 409
 * (another revision since, or the goal moved on) leaves the editor and the page says where things
 * stand.
 */
export function GoalPlanEditor({
  goal: latest,
  http,
  gateNames,
  objectNames,
  onCancel,
  onDone,
}: GoalPlanEditorProps) {
  const t = useT();
  const can = useRoleCan(http);
  // The revision this draft is made against, as the page showed it when the editor opened. A
  // re-read meanwhile (a push, a retry) moves the steps' states, never the base: sending against
  // the newest revision would overwrite one this draft was never made from (I-G3).
  const [base, setBase] = useState(() => latest.planRevision);
  const [baseRevision, setBaseRevision] = useState(
    () => latest.currentRevision ?? latest.planRevision.revision,
  );
  const goal = useMemo(() => ({ ...latest, planRevision: base }), [latest, base]);
  const newer =
    (latest.currentRevision ?? latest.planRevision.revision) !== baseRevision
      ? (latest.currentRevision ?? latest.planRevision.revision)
      : null;
  const [draft, setDraft] = useState<PlanDraft>(() => draftFromDetail(goal));
  // Legacy 662: the revision in progress — with the revision it was made against, so a draft
  // restored after the plan moved on is still checked against its own base (`newer`, below) —
  // kept in this tab once edited, back after a session that expired under it.
  const { principalId } = useWorkspaceIdentity(http);
  const keptRevision = useMemo(() => ({ draft, base, baseRevision }), [draft, base, baseRevision]);
  const revisionEdited = useMemo(() => draftEdited(draft, goal), [draft, goal]);
  const formDraft = useFormDraft<KeptRevision>({
    principalId,
    target: goalRevisionDraftTarget(latest.id),
    value: keptRevision,
    edited: revisionEdited,
    parse: parseKeptRevision,
    restore: (kept) => {
      setBase(kept.base);
      setBaseRevision(kept.baseRevision);
      setDraft(kept.draft);
    },
  });
  const cancel = () => {
    formDraft.forget();
    onCancel();
  };
  // The editor takes the page's place: focus moves to its title so the change is announced.
  const titleRef = useRef<HTMLSpanElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  // UX P3-5 on #738 (the class of #705's P3-1): 移除 turning into 恢复 and back, a new item taken
  // out, 加一条请求人确认 going once there is one — focus moves on, not to <body>.
  const formRef = useRef<HTMLDivElement>(null);
  const stepsRef = useRef<HTMLElement>(null);
  const checksRef = useRef<HTMLElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const within = (root: HTMLElement | null, selector: string) =>
    root?.querySelector<HTMLElement>(selector);
  const item = (root: HTMLElement | null, name: 'stepUid' | 'checkUid', uid: string | undefined) =>
    uid === undefined
      ? undefined
      : byData(root, name === 'stepUid' ? '[data-step-uid]' : '[data-check-uid]', name, uid);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [refused, setRefused] = useState<ReadonlyMap<FieldKey, string>>(new Map());
  /** GO19b: the steps the kernel refused since their action was published in another definition. The
   *  goal was read before that, so its hints do not say so. */
  const [replacedSince, setReplacedSince] = useState<ReadonlySet<string>>(new Set());
  /** GO19b: what an action's param fields cannot send as they are (`OperationParamsField`), by the
   *  step's uid. */
  const [paramProblems, setParamProblems] = useState<
    ReadonlyMap<string, Readonly<Record<string, ParamProblem>>>
  >(new Map());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const definitions = useCapabilityList<WorkerDefinitionSummary>(
    http,
    'list_worker_definitions',
    { kind: 'worker' },
    { autoLoadAll: true },
  );
  // The Skill directory a step's WorkerSpec picks from — read once, when someone first opens a
  // step's adjustments, and shared by every step (UX P2-1 on #889: a Skill it names is checked
  // against it, once it is read in full).
  const [specOpened, setSpecOpened] = useState(false);
  const skillDirectory = useCapabilityList<SkillRow>(
    http,
    'list_skills',
    {},
    { autoLoadAll: true, enabled: specOpened },
  );
  const skills: SkillDirectory = {
    rows: skillDirectory.state.status === 'ready' ? skillDirectory.state.data.items : [],
    complete:
      skillDirectory.state.status === 'ready' && skillDirectory.state.data.nextCursor === undefined,
    loading: specOpened && skillDirectory.state.status === 'loading',
  };
  // RS2: saying 「要求保持」 of every check gets nowhere — the kernel says so only of a plan that acts.
  const planActs = goal.acceptance.checkBaselines.some(
    (baseline) => baseline.holdMayBeDeclared === false,
  );
  // Sent, or refused because the goal moved on: either way the editor closes, and so does its draft.
  const run = useOperationDone((outcome) => {
    formDraft.forget();
    onDone(outcome);
  }, latest);
  const runs = useMemo(() => liveRuns(goal), [goal]);
  if (can('revise_goal') === false) return null;

  const problems = new Map(draftProblems(draft, goal, t, skills.complete ? skills.rows : null));
  /** The steps whose action was published in another definition since the plan was made: as the goal
   *  was read, or as the kernel said of this very revision. */
  const replaced = new Set([
    ...goal.planRevision.hints
      .filter((hint) => hint.code === 'step_operation_changed')
      .map((hint) => hint.stepKey),
    ...replacedSince,
  ]);
  for (const step of draft.steps) {
    if (step.removed || step.action === null || step.original === null) continue;
    if (stepEnded(runs.get(step.original.key)) || !actionChanged(step)) continue;
    const { gatekeeperId, operationName, latest } = step.action;
    const { operation } = actionOriginal(step) ?? {};
    const same = operation?.gatekeeperId === gatekeeperId && operation.name === operationName;
    if (same && !latest && replaced.has(step.original.key)) {
      problems.set(`step:${step.uid}:action.definition`, definitionReplacedText(t));
    }
  }
  // What an action's params cannot be sent as, each said on its field — while the step is not as
  // the plan has it: one left alone goes as it is.
  const unfit = draft.steps.reduce(
    (sum, step) =>
      step.removed || step.action === null || !actionChanged(step)
        ? sum
        : sum + Object.keys(paramProblems.get(step.uid) ?? {}).length,
    0,
  );
  const errorOf = (key: FieldKey): string | null => refused.get(key) ?? problems.get(key) ?? null;
  /** A change to the draft; it clears the kernel's refusals on what it touches (`scope`: a field
   *  key, or a step's / check's key prefix) and the one about the plan as a whole. */
  const change = (scope: string, next: (current: PlanDraft) => PlanDraft) => {
    setDraft(next);
    setRefused((current) => {
      const left = new Map(
        [...current].filter(
          // The plan as a whole, what its checks say together, and which text of it is the
          // deliverable, hang on any of its parts.
          ([key]) =>
            key !== 'plan' &&
            key !== 'acceptance' &&
            key !== 'deliverable' &&
            key !== scope &&
            !key.startsWith(`${scope}:`),
        ),
      );
      return left.size === current.size ? current : left;
    });
  };
  const changeStep = (uid: string, patch: Partial<StepDraft>) =>
    change(`step:${uid}`, (current) => ({
      ...current,
      // S11 GO18b: a renamed new step stays among what a review reviews.
      acceptance: followRename(current, uid, patch.key),
      steps: current.steps.map((step) => {
        if (step.uid === uid) return { ...step, ...patch };
        // A renamed new step: the steps that depended on it (and read its files) follow the new
        // key.
        const renamed = current.steps.find((other) => other.uid === uid);
        if (patch.key !== undefined && renamed && step.dependsOn.includes(renamed.key)) {
          const follow = (dep: string) => (dep === renamed.key ? (patch.key ?? dep) : dep);
          return {
            ...step,
            dependsOn: step.dependsOn.map(follow),
            filesFrom: step.filesFrom.map(follow),
          };
        }
        return step;
      }),
    }));
  const changeCheck = (uid: string, patch: Partial<CheckDraft>) =>
    change(`check:${uid}`, (current) => ({
      ...current,
      acceptance: current.acceptance.map((check) =>
        check.uid === uid ? { ...check, ...patch } : check,
      ),
    }));

  const plan = planOf(draft);
  const diff = plan === null ? null : planDiff(goal.planRevision.plan, plan);
  const budget = budgetOf(draft, goal.budget);
  const live = [...supersededLiveSteps(draft, goal), ...supersededAskedActions(draft, goal)];
  const unchanged =
    diff !== null &&
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.changed.length === 0 &&
    !diff.acceptanceChanged &&
    !diff.deliverableChanged &&
    budget === null;
  const blocking = problems.size + refused.size + unfit;
  const edited = !unchanged || draft.reason.trim() !== '';
  const waitReason =
    newer !== null
      ? t(
          `计划已经有了第 ${newer} 版，这份修订不能再提交。`,
          `The plan is at v${newer} now; this revision can no longer be sent.`,
        )
      : blocking > 0
        ? t(
            `还有 ${blocking} 处要改，见标红的地方。`,
            `${blocking} thing(s) to fix, marked in red.`,
          )
        : unchanged
          ? t('计划和预算都还没有改动。', 'Nothing in the plan or the budget has changed yet.')
          : null;
  const planProblem = errorOf('plan');
  const defs = definitions.state.status === 'ready' ? definitions.state.data.items : undefined;
  // UX P2-4 on #864: the goal planner's Worker plans goals; no step runs it.
  const published = defs?.filter(
    (row) => row.status === 'published' && row.goalPlanner !== true && row.goalReviewer !== true,
  );
  const dropped = plannerWorkDropped(latest, t);

  const submit = async () => {
    if (plan === null) return;
    const removals = removalsOf(draft, goal);
    const reason = draft.reason.trim();
    try {
      await run(
        http.call<ReviseGoalResultWire>('revise_goal', {
          goalRunId: goal.id,
          basedOnRevision: baseRevision,
          plan,
          ...(reason === '' ? {} : { reason }),
          ...(budget === null ? {} : { budget }),
          ...(removals === null ? {} : { removals }),
        }),
        (result) =>
          t(
            `计划已改为第 ${result.revision} 版。目标仍然暂停，接下来怎么做见上面的说明。`,
            `The plan is now v${result.revision}. The goal is still paused; the note above says what to do next.`,
          ),
        // S11 GO5c: a step still to start that the requester's authority would not start pauses
        // the run when it gets there. This result says so for every such step; a read of a run
        // past its proposal says it only while the run is paused (S11 GO8a), in the steps card.
        (result) =>
          result.hints
            .filter((hint) => isStepAuthorityHint(hint) || isStepContractHint(hint))
            .map((hint) => hintNote(hint, t, gateNames)),
      );
    } catch (error) {
      const fields = refusalFields(error, draft, t);
      if (fields === null) throw error;
      setRefused(fields);
      const stale = draft.steps.flatMap((step) =>
        step.original !== null && fields.has(`step:${step.uid}:action.definition`)
          ? [step.original.key]
          : [],
      );
      if (stale.length > 0) setReplacedSince((current) => new Set([...current, ...stale]));
      setConfirmOpen(false);
      // The button that sent it waits now: on to what was refused, however far up the page.
      focusAfterRender(() => firstProblem(formRef.current));
    }
  };

  return (
    <DashboardCard
      title={
        <span ref={titleRef} tabIndex={-1}>
          {t(
            `修订计划（基于第 ${goal.planRevision.revision} 版）`,
            `Revise the plan (from v${goal.planRevision.revision})`,
          )}
        </span>
      }
      data-testid="goal-plan-editor"
    >
      <div className="stack" ref={formRef}>
        {formDraft.restored ? <RestoredDraftNotice discard="discardChanges" /> : null}
        <Notice tone="info">
          {t(
            '改好后提交，计划立即换成新的一版，目标仍然暂停，回到详情页按「继续」才接着执行。没改的步骤沿用原来的进度。',
            'Once sent, the new version is in force at once and the goal stays paused; resume it on the goal page to go on. Steps left as they were keep their progress.',
          )}
        </Notice>
        {dropped.length > 0 ? (
          <Notice tone="warn" testId="goal-plan-planner">
            {t('提交这份修订时：', 'Sending this revision:')}
            <ul>
              {dropped.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {newer !== null ? (
          <Notice tone="warn" testId="goal-plan-newer">
            {t(
              `你在改的是第 ${base.revision} 版，这期间计划已经改成第 ${newer} 版：这份修订提交会被拒绝。放弃修改，回到详情页看看新的一版，再决定要不要重新修订。`,
              `You are editing v${base.revision}, and the plan has become v${newer} meanwhile: this revision would be refused. Discard it and look at the new version on the goal page before revising again.`,
            )}
          </Notice>
        ) : null}
        {refused.size > 0 ? (
          <Notice tone="danger" testId="goal-plan-refused">
            {t(
              '没有提交，什么也没改：下面标红的地方要先改。',
              'Nothing was sent or changed: fix what is marked in red below first.',
            )}
          </Notice>
        ) : null}
        {planProblem ? (
          <Notice tone="danger" testId="goal-plan-problem">
            {planProblem}
          </Notice>
        ) : null}

        <section className="stack-s" aria-label={t('步骤', 'Steps')} ref={stepsRef}>
          <span className="section-title">{t('步骤', 'Steps')}</span>
          {draft.steps.map((step, index) => (
            <StepEditor
              key={step.uid}
              step={step}
              draft={draft}
              run={step.original ? runs.get(step.original.key) : undefined}
              held={step.original ? stepHeldLabel(goal, step.original.key, t) : null}
              definitions={published}
              allDefinitions={defs}
              http={http}
              skills={skills}
              onSpecOpen={() => setSpecOpened(true)}
              replaced={step.original !== null && replaced.has(step.original.key)}
              paramProblems={paramProblems.get(step.uid) ?? NO_PARAM_PROBLEMS}
              onParamProblems={(found) =>
                setParamProblems((current) => new Map(current).set(step.uid, found))
              }
              errorOf={errorOf}
              onChange={(patch) => changeStep(step.uid, patch)}
              onRemove={() => {
                if (step.original === null) {
                  // Gone: the next step, or 加一个步骤 when it was the last.
                  const next = draft.steps[index + 1]?.uid;
                  focusAfterRender(
                    () =>
                      item(stepsRef.current, 'stepUid', next)?.querySelector('button') ??
                      within(stepsRef.current, '[data-testid="goal-plan-add-step"]'),
                  );
                  change(`step:${step.uid}`, (current) => ({
                    ...current,
                    steps: current.steps.filter((item) => item.uid !== step.uid),
                  }));
                } else {
                  focusAfterRender(() =>
                    item(stepsRef.current, 'stepUid', step.uid)?.querySelector(
                      '[data-testid="goal-plan-step-restore"]',
                    ),
                  );
                  changeStep(step.uid, { removed: true });
                }
              }}
              onRestore={() => {
                focusAfterRender(() =>
                  item(stepsRef.current, 'stepUid', step.uid)?.querySelector(
                    '[data-testid="goal-plan-step-remove"]',
                  ),
                );
                changeStep(step.uid, { removed: false });
              }}
            />
          ))}
          <div className="row-wrap">
            <Button
              variant="secondary"
              size="s"
              onClick={() =>
                change('plan', (current) => ({
                  ...current,
                  steps: [...current.steps, emptyStep()],
                }))
              }
              data-testid="goal-plan-add-step"
            >
              {t('加一个步骤', 'Add a step')}
            </Button>
            <Button
              variant="secondary"
              size="s"
              onClick={() => {
                const added = emptyAction(draft);
                // Its key is made up: the first thing to pick is where it acts.
                focusAfterRender(() =>
                  item(stepsRef.current, 'stepUid', added.uid)?.querySelector(
                    'select, input:not([data-testid="goal-plan-step-key"])',
                  ),
                );
                change('plan', (current) => ({ ...current, steps: [...current.steps, added] }));
              }}
              data-testid="goal-plan-add-action"
            >
              {t('加一个动作', 'Add an action')}
            </Button>
            <Button
              variant="secondary"
              size="s"
              onClick={() => {
                const added = emptyCheckpoint(draft);
                // Its key is made up: the first thing to write is what it asks.
                focusAfterRender(() =>
                  item(stepsRef.current, 'stepUid', added.uid)?.querySelector('textarea'),
                );
                change('plan', (current) => ({ ...current, steps: [...current.steps, added] }));
              }}
              data-testid="goal-plan-add-checkpoint"
            >
              {t('加一个检查点', 'Add a checkpoint')}
            </Button>
          </div>
        </section>

        {live.length > 0 ? (
          <RemovalEditor
            keys={live}
            draft={draft}
            runs={runs}
            http={http}
            onChange={(key, removal) =>
              change('plan', (current) => {
                const removals = { ...current.removals };
                if (removal === null) delete removals[key];
                else removals[key] = removal;
                return { ...current, removals };
              })
            }
          />
        ) : null}

        <DeliverableField
          draft={draft}
          error={errorOf('deliverable')}
          onChange={(deliverable) =>
            change('deliverable', ({ deliverable: _was, ...current }) => ({
              ...current,
              ...(deliverable ? { deliverable } : {}),
            }))
          }
        />

        <section className="stack-s" aria-label={t('验收', 'Acceptance')} ref={checksRef}>
          <span className="section-title">{t('验收检查', 'Acceptance checks')}</span>
          {draft.acceptance.length === 0 ? (
            <span className="text-3 text-small">
              {t('计划里没有验收检查。', 'The plan has no acceptance checks.')}
            </span>
          ) : null}
          {draft.acceptance.map((check, index) => (
            <CheckEditor
              key={check.uid}
              check={check}
              steps={draft.steps}
              http={http}
              gateNames={gateNames}
              objectNames={objectNames}
              origin={
                check.original === null
                  ? null
                  : confirmCheckOrigin(goalPlanSource(goal.revisions), check.key, t)
              }
              looked={goal.acceptance.baselinesRequired}
              holdRefused={planActs ? holdRefusedAt(draft.acceptance, check.uid) : null}
              errorOf={errorOf}
              onChange={(patch) => changeCheck(check.uid, patch)}
              onRemove={() => {
                if (check.original === null) {
                  // Gone (a new confirmation: 加一条请求人确认 is back; a new review: 加一条独立评审
                  // is there): that button, or the next check.
                  const next = draft.acceptance[index + 1]?.uid;
                  const back =
                    check.review === null ? 'goal-plan-add-confirm' : 'goal-plan-add-review';
                  focusAfterRender(
                    () =>
                      within(checksRef.current, `[data-testid="${back}"]`) ??
                      item(checksRef.current, 'checkUid', next)?.querySelector('button'),
                  );
                  change(`check:${check.uid}`, (current) => ({
                    ...current,
                    acceptance: current.acceptance.filter((item) => item.uid !== check.uid),
                  }));
                } else {
                  focusAfterRender(() =>
                    item(checksRef.current, 'checkUid', check.uid)?.querySelector(
                      '[data-testid="goal-plan-check-restore"]',
                    ),
                  );
                  changeCheck(check.uid, { removed: true });
                }
              }}
              onRestore={() => {
                focusAfterRender(() =>
                  item(checksRef.current, 'checkUid', check.uid)?.querySelector(
                    '[data-testid="goal-plan-check-remove"]',
                  ),
                );
                changeCheck(check.uid, { removed: false });
              }}
            />
          ))}
          {errorOf('acceptance') ? (
            <Notice tone="danger" testId="goal-plan-acceptance-problem">
              {errorOf('acceptance')}
            </Notice>
          ) : null}
          <span className="text-3 text-small">
            {t(
              '平台观察和图谱事实这两类检查，这里可以改开工前的要求、移除，改不了查什么；要换成别的检查，取消这个目标，在对话里让智能体重新提一个。请求人确认和独立评审可以在这里加、改。',
              'Of the checks the platform observes or judges on the graph you can change here what they ask of the time before the work, or remove them, but not what they look at; for another check, cancel this goal and have the agent propose it again in a chat. The requester’s confirmation and independent reviews are written here.',
            )}
          </span>
          <div className="row-wrap">
            {canAddReview(draft) ? (
              <Button
                variant="secondary"
                size="s"
                onClick={() => {
                  const added = reviewCheckDraft(draft);
                  // The first thing to write: its first criterion.
                  focusAfterRender(() =>
                    item(checksRef.current, 'checkUid', added.uid)?.querySelector('textarea'),
                  );
                  change('plan', (current) => ({
                    ...current,
                    acceptance: [...current.acceptance, added],
                  }));
                }}
                data-testid="goal-plan-add-review"
              >
                {t('加一条独立评审', 'Add an independent review')}
              </Button>
            ) : null}
            {hasRequesterConfirm(draft) ? null : (
              <Button
                variant="secondary"
                size="s"
                onClick={() => {
                  // The button goes once there is one: focus what the requester is asked.
                  focusAfterRender(() => {
                    const checks = checksRef.current?.querySelectorAll<HTMLElement>(
                      '[data-testid="goal-plan-check"]',
                    );
                    return checks?.[checks.length - 1]?.querySelector('textarea');
                  });
                  change('plan', (current) => ({
                    ...current,
                    acceptance: [...current.acceptance, requesterConfirmDraft(current)],
                  }));
                }}
                data-testid="goal-plan-add-confirm"
              >
                {t('加一条请求人确认', 'Add a requester confirmation')}
              </Button>
            )}
          </div>
        </section>

        <BudgetEditor
          goal={goal}
          draft={draft}
          errorOf={errorOf}
          onChange={(patch) =>
            change('budget', (current) => ({ ...current, budget: { ...current.budget, ...patch } }))
          }
        />

        <ReasonField
          value={draft.reason}
          error={errorOf('reason')}
          onChange={(reason) => change('reason', (current) => ({ ...current, reason }))}
        />

        <div className="row-wrap">
          <Confirm
            tier="medium"
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            anchor={
              <Button
                variant="primary"
                size="s"
                disabled={waitReason !== null}
                aria-describedby={waitReason !== null ? 'goal-plan-wait' : undefined}
                onClick={() => setConfirmOpen(true)}
                data-testid="goal-plan-submit"
              >
                {t('提交修订…', 'Send the revision…')}
              </Button>
            }
            title={t('提交这次修订', 'Send this revision')}
            impact={[...impactLines(draft, goal, defs, gateNames, t), ...dropped]}
            confirmLabel={t('提交修订', 'Send revision')}
            errorOverrides={{
              ...goalOperationErrors(t),
              illegal_transition: t(
                '计划在这期间有了新的版本，或者目标的状态变了，这次修订没有提交。页面已经重读，回到详情页看看现在的计划，再决定要不要重新修订。',
                'The plan got a newer version meanwhile, or the goal moved on, so this revision was not sent. The page has been read again: look at the plan now in force before revising again.',
              ),
            }}
            onConfirm={submit}
            testId="goal-plan-confirm"
          />
          <Confirm
            tier="medium"
            open={discardOpen}
            onOpenChange={setDiscardOpen}
            anchor={
              <Button
                variant="ghost"
                size="s"
                onClick={() => (edited ? setDiscardOpen(true) : cancel())}
                data-testid="goal-plan-cancel"
              >
                {t('放弃修改', 'Discard changes')}
              </Button>
            }
            title={t('放弃这份修订？', 'Discard this revision?')}
            impact={[
              t(
                '改动不会保存，计划仍是现在的这一版。',
                'Nothing is saved; the plan stays as it is.',
              ),
            ]}
            confirmLabel={t('放弃修改', 'Discard changes')}
            cancelLabel={t('接着改', 'Keep editing')}
            danger
            onConfirm={cancel}
            testId="goal-plan-discard"
          />
        </div>
        {waitReason !== null ? (
          <p className="text-3 text-small" id="goal-plan-wait" data-testid="goal-plan-wait">
            {waitReason}
          </p>
        ) : null}
      </div>
    </DashboardCard>
  );
}

/** A refusal the editor shows on its fields — `null` for any other error (the confirm shows it).
 *  GO5c names the first place in `details.field` and every place (at most 20) in
 *  `details.suspectedSecretPaths` / `details.paths`; each lands on its field. */
function refusalFields(
  error: unknown,
  draft: PlanDraft,
  t: Translate,
): ReadonlyMap<FieldKey, string> | null {
  if (!(error instanceof HttpError)) return null;
  if (error.code === 'credentials_in_text' || error.code === 'redacted_text_submitted') {
    const credential = error.code === 'credentials_in_text';
    const listed = error.details?.[credential ? 'suspectedSecretPaths' : 'paths'];
    const paths = [
      ...new Set(
        [error.details?.field, ...(Array.isArray(listed) ? listed : [])].filter(
          (path): path is string => typeof path === 'string',
        ),
      ),
    ];
    const fields = new Map<FieldKey, string>();
    for (const path of paths.length > 0 ? paths : [null]) {
      const at = path === null ? 'plan' : fieldOfRefusal(path, draft);
      if (!fields.has(at)) fields.set(at, refusalText(credential, at, path, t));
    }
    return fields;
  }
  if (error.code === 'invalid_params' && Array.isArray(error.details?.problems)) {
    const fields = new Map<FieldKey, string>();
    for (const problem of error.details.problems) {
      if (typeof problem !== 'string') continue;
      const at = fieldOfProblem(problem, draft);
      const text = /:action\.definition$/.test(at)
        ? definitionReplacedText(t)
        : (holdOnlyProblemText(problem, t) ?? problem);
      fields.set(at, fields.has(at) ? `${fields.get(at)}；${text}` : text);
    }
    return fields.size > 0 ? fields : null;
  }
  return null;
}

/** What a credential or masked-text refusal says where it lands: on a text the person writes here,
 *  how to write it instead; on a part of a step or check the editor sends as it is, that it cannot
 *  change here and what can be done. */
function refusalText(credential: boolean, at: FieldKey, path: string | null, t: Translate): string {
  const fixed =
    /^step:[^:]+$/.test(at) || /^check:[^:]+$/.test(at)
      ? at.startsWith('step:')
        ? t(
            '这一处在这一步的动作核对声明或步骤验收检查里，这里改不了：把这一步移除（它的记录仍然保留），或者在对话里让智能体修订。',
            'This is in the step’s reconcile declarations or acceptance checks, which cannot change here: remove the step (its record stays), or ask the agent to revise it in a chat.',
          )
        : t(
            '这一处在这条检查里，这里改不了：移除它，或者在对话里让智能体修订。',
            'This is inside the check, which cannot change here: remove it, or ask the agent to revise it in a chat.',
          )
      : null;
  const where = at === 'plan' && path ? t(`（位置：${path}）`, ` (at ${path})`) : '';
  if (credential) {
    return (
      t(
        '这里有像凭据的写法（token、key、密码的值，或 Bearer、Authorization、名称=值 这样的写法），已拒绝，什么也没改。',
        'This looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so nothing was changed.',
      ) +
      (fixed ??
        t(
          '把它改成描述，比如「用 deploy 账号的令牌」「密码见运维手册」，不要写值本身。',
          ' Describe it instead — "the deploy account’s token", "password per the runbook" — never the value itself.',
        )) +
      where
    );
  }
  return (
    t(
      `此处原文已遮蔽，请重新填写：${SECRET_FIELD_MASK} 是读出时遮住的疑似凭据，原样提交会把原文换成这个标记，所以已拒绝。`,
      `The original here was masked; write it again: ${SECRET_FIELD_MASK} stands for what looked like a credential, and sending it back would replace the original with the mark, so it was refused.`,
    ) +
    (fixed ?? '') +
    where
  );
}

const NO_PARAM_PROBLEMS: Readonly<Record<string, ParamProblem>> = {};

/** For a text shown as read with what only stands for its original (`shownOnly`): left alone, the
 *  original is kept (GO5c takes an entry equal to its stored one as shown as unchanged). */
/** The English sentence of the parts kept as they are starts with a capital (UX P3-4 on #884). */
function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function keptAsRead(shown: 'mask' | 'escape' | null, t: Translate): string | null {
  if (shown === null) return null;
  return shown === 'mask'
    ? t(
        `这里有遮蔽的原文（${SECRET_FIELD_MASK}）：不改这一项，提交时原文原样保留；改了就要整段重写，不能留着 ${SECRET_FIELD_MASK}。`,
        `This holds masked text (${SECRET_FIELD_MASK}): left as it is, the original is kept; once changed, write it whole, without ${SECRET_FIELD_MASK}.`,
      )
    : t(
        '这里有显示成 \\u{…} 的看不见的字符：不改这一项，提交时原文原样保留；改了就要把它们删掉或换成真正的字符。',
        'This holds characters nobody can see, shown as \\u{…}: left as it is, the original is kept; once changed, delete them or type the real character.',
      );
}

/** What sending does, for the confirm — S11 GO15a: a step redefined says what changed in it. */
function impactLines(
  draft: PlanDraft,
  goal: GoalDetailWire,
  definitions: readonly WorkerDefinitionSummary[] | undefined,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): ImpactLine[] {
  const plan = planOf(draft);
  if (plan === null) return [];
  const diff = planDiff(goal.planRevision.plan, plan);
  const stepChanges = new Map(
    planStepDiff(goal.planRevision.plan, plan).map((change) => [change.key, change]),
  );
  const workerNames = new Map(
    (definitions ?? []).flatMap((row) =>
      typeof row.definition.name === 'string' ? [[row.id, row.definition.name] as const] : [],
    ),
  );
  const removals = removalsOf(draft, goal) ?? {};
  const live = new Set(supersededLiveSteps(draft, goal));
  const asked = new Set(supersededAskedActions(draft, goal));
  const runs = liveRuns(goal);
  const withdrawn = new Set(withdrawnCheckpoints(draft, goal));
  const lines: ImpactLine[] = [];
  if (diff.added.length > 0) {
    lines.push(t(`新增步骤：${diff.added.join('、')}`, `Steps added: ${diff.added.join(', ')}`));
  }
  for (const step of plan.steps) {
    if (step.kind === 'approval' && [...diff.added, ...diff.changed].includes(step.key)) {
      lines.push(planCheckpointSentence(step, gateNames, t));
    }
    if (step.kind === 'operation' && diff.added.includes(step.key)) {
      lines.push(addedActionSentence(step, gateNames, t));
    }
  }
  // GO19b: what becomes of a step's action once the step goes or changes.
  const fate = (key: string, step: 'removed' | 'changed') =>
    actionFate(
      { ran: actionRan(runs.get(key)), asked: asked.has(key), removal: removals[key] },
      step,
      t,
    );
  for (const key of diff.removed) {
    const { text } = fate(key, 'removed');
    if (text !== null) {
      lines.push(t(`移除 ${key}：${text}`, `Remove ${key}: ${text}`));
      continue;
    }
    lines.push(
      withdrawn.has(key)
        ? t(
            `移除 ${key}：它在等的决定会撤回`,
            `Remove ${key}: the decision it waits for is withdrawn`,
          )
        : live.has(key)
          ? t(
              `移除 ${key}：${stepRemovalText(removals[key], t)}`,
              `Remove ${key}: ${stepRemovalText(removals[key], t)}`,
            )
          : t(`移除 ${key}`, `Remove ${key}`),
    );
  }
  for (const key of diff.changed) {
    const change = stepChanges.get(key);
    const what = change
      ? `${stepChangeLine(change, { gateNames, workerNames }, t)}${t('；', '; ')}`
      : '';
    if (plan.steps.some((step) => step.key === key && step.kind === 'operation')) {
      const { text, twice } = fate(key, 'changed');
      const line = t(`改动 ${key}：${what}${text}`, `Change ${key}: ${what}${text}`);
      lines.push(twice ? { text: line, tone: 'warn' } : line);
      continue;
    }
    if (plan.steps.some((step) => step.key === key && step.kind === 'approval')) {
      lines.push(
        withdrawn.has(key)
          ? t(
              `改动 ${key}：${what}在等的决定会撤回，再按新的问`,
              `Change ${key}: ${what}the decision it waits for is withdrawn, and it is asked again as changed`,
            )
          : t(`改动 ${key}：${what}按新的问`, `Change ${key}: ${what}asked as changed`),
      );
      continue;
    }
    lines.push(
      live.has(key)
        ? t(
            `改动 ${key}：${what}按新定义重新开始；正在跑的：${stepRemovalText(removals[key], t)}`,
            `Change ${key}: ${what}starts again on its new definition; what runs now: ${stepRemovalText(removals[key], t)}`,
          )
        : t(
            `改动 ${key}：${what}按新定义重新开始`,
            `Change ${key}: ${what}starts again on its new definition`,
          ),
    );
  }
  if (
    plan.steps.some(
      (step) => step.kind === 'operation' && [...diff.added, ...diff.changed].includes(step.key),
    )
  ) {
    lines.push(
      t(
        '提交不等于批准动作：要不要人审批按门上的规则，提交后写在目标页的步骤上',
        'Sending this approves no action: the gate’s rules say whether somebody has to, and the steps on the goal’s page say so once it is sent',
      ),
    );
  }
  if (diff.acceptanceChanged) lines.push(t('验收检查有改动', 'The acceptance checks change'));
  lines.push(...intentChangeLines(goal.planRevision.plan, plan, t));
  const deliverable = deliverableChange(goal.planRevision.plan, plan, t);
  if (deliverable !== null) lines.push(deliverable);
  // S11 GO13 (UX on #880): what the revision does with its Workers' contracts, and the two hints
  // the revised plan will carry — said here, before it is sent.
  // Legacy 571: only the steps still to start — a kept step that ended never starts again.
  const contracts = planContractNotes(draft, plan, definitions, endedKeptSteps(draft, goal));
  if (contracts.adopted.length > 0) {
    lines.push(
      t(
        `沿用 Worker 的输出约定：${contracts.adopted.join('、')}（输出按约定检查，后面的步骤可以绑定它的输出）`,
        `Adopts the Worker’s output contract: ${contracts.adopted.join(', ')} (the output is checked against it, and later steps can bind to it)`,
      ),
    );
  }
  if (contracts.unused.length > 0) {
    lines.push(
      t(
        `提示：${contracts.unused.join('、')} 的 Worker 声明了输出约定，步骤里没有设置，输出不检查；只是提示，照常提交`,
        `Note: the Worker of ${contracts.unused.join(', ')} declares an output contract the step does not set, so its output is not checked; only a note, the revision goes as it is`,
      ),
    );
  }
  if (contracts.inputMismatch.length > 0) {
    lines.push(
      t(
        `提示：${contracts.inputMismatch.join('、')} 的输入和 Worker 声明的输入约定对不上；只是提示，照常提交`,
        `Note: the input of ${contracts.inputMismatch.join(', ')} does not match its Worker’s input contract; only a note, the revision goes as it is`,
      ),
    );
  }
  const budget = budgetOf(draft, goal.budget);
  if (budget !== null) {
    const rows = goalBudgetRows({ ...goal, budget }, t);
    lines.push(
      t(
        `预算改为：${rows.map((row) => `${row.label} ${row.maxText}`).join('，')}`,
        `Budget becomes: ${rows.map((row) => `${row.label} ${row.maxText}`).join(', ')}`,
      ),
    );
  }
  lines.push(
    t(
      `用掉一次计划修订（第 ${goal.usage.revisions + 1} 次）；目标仍然暂停，按「继续」才接着执行`,
      `Uses a plan revision (number ${goal.usage.revisions + 1}); the goal stays paused until resumed`,
    ),
  );
  return lines;
}

function StepEditor({
  step,
  draft,
  run,
  held,
  definitions,
  allDefinitions,
  http,
  skills,
  onSpecOpen,
  replaced,
  paramProblems,
  onParamProblems,
  errorOf,
  onChange,
  onRemove,
  onRestore,
}: {
  readonly step: StepDraft;
  readonly draft: PlanDraft;
  readonly run: StepRunWire | undefined;
  /** Legacy 582: how the step reads when the pause held it back (`stepHeldLabel`), else `null`. */
  readonly held: string | null;
  /** The published Worker definitions (`undefined` until read, or when they could not be). */
  readonly definitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly allDefinitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly http: CapabilityCaller;
  readonly skills: SkillDirectory;
  readonly onSpecOpen: () => void;
  /** GO19b: an action whose definition was replaced since the plan was made. */
  readonly replaced: boolean;
  readonly paramProblems: Readonly<Record<string, ParamProblem>>;
  readonly onParamProblems: (problems: Readonly<Record<string, ParamProblem>>) => void;
  readonly errorOf: (key: FieldKey) => string | null;
  readonly onChange: (patch: Partial<StepDraft>) => void;
  readonly onRemove: () => void;
  readonly onRestore: () => void;
}) {
  const t = useT();
  const id = useId();
  const { checkpoint, action } = step;
  const original = workerOriginal(step);
  const acted = actionOriginal(step);
  const title = step.key === '' ? t('新步骤', 'New step') : step.key;
  if (step.removed) {
    return (
      <div
        className="row-wrap goal-plan-step"
        data-testid="goal-plan-step"
        data-removed=""
        data-step-uid={step.uid}
      >
        <span className="mono text-3">{title}</span>
        <span className="text-3 text-small">{t('已移除', 'Removed')}</span>
        <Button variant="ghost" size="s" onClick={onRestore} data-testid="goal-plan-step-restore">
          {t('恢复', 'Restore')}
        </Button>
      </div>
    );
  }
  const ended = step.original !== null && stepEnded(run);
  const stepError = errorOf(`step:${step.uid}`);
  const workerName =
    distinctDefinitionName(allDefinitions, step.definitionId, Number(step.version)) ??
    step.definitionId;
  const others = draft.steps.filter(
    (other) =>
      other.uid !== step.uid &&
      other.key !== '' &&
      (!other.removed || step.dependsOn.includes(other.key)),
  );
  // S11 GO15b: its WorkerSpec is edited under 「对 Worker 的调整」 — no longer among what stays.
  const kept = [
    original?.reconcile
      ? t(
          `${original.reconcile.length} 条动作核对声明`,
          `${original.reconcile.length} reconcile declaration(s)`,
        )
      : null,
    acted?.reconcile ? t('结果不明时怎么核对', 'how an unknown outcome is checked') : null,
    (original ?? acted)?.acceptance
      ? t(
          `${(original ?? acted)?.acceptance?.length} 条步骤验收检查`,
          `${(original ?? acted)?.acceptance?.length} step acceptance check(s)`,
        )
      : null,
    // S11 GO13: a step's own output contract stays — the editor only adds one to a step without.
    original?.outputSchema ? t('这一步的输出约定', 'the step’s output contract') : null,
  ].filter((part): part is string => part !== null);
  // S11 GO14 (UX P2-1 on #884): the steps whose files it may read are the ones it comes after.
  // A checkpoint leaves none, nor does an action.
  const readable = others.filter(
    (other) => isWorkerDraft(other) && step.dependsOn.includes(other.key),
  );
  const filesError = errorOf(`step:${step.uid}:filesFrom`);
  const inputError = errorOf(`step:${step.uid}:input`);
  const keyField = (
    <Field
      id={`${id}-key`}
      label={t('步骤名', 'Step key')}
      required
      hint={t(
        '字母或数字开头，只含字母、数字、. _ -；其他步骤按这个名字依赖它。',
        'Starts with a letter or digit; letters, digits, . _ - only. Other steps depend on it by this key.',
      )}
      error={errorOf(`step:${step.uid}:key`)}
    >
      <input
        id={`${id}-key`}
        className="input input-mono"
        value={step.key}
        onChange={(event) => onChange({ key: event.target.value })}
        aria-invalid={errorOf(`step:${step.uid}:key`) !== null}
        aria-describedby={describedBy(`${id}-key`, true, errorOf(`step:${step.uid}:key`) !== null)}
        autoComplete="off"
        spellCheck={false}
        data-testid="goal-plan-step-key"
      />
    </Field>
  );
  const dependsField = (
    <fieldset className="stack-s fieldset-box" data-testid="goal-plan-step-depends">
      <legend className="text-small">{t('在这些步骤之后', 'After these steps')}</legend>
      {others.length === 0 ? (
        <span className="text-3 text-small">{t('没有别的步骤可选', 'No other step to pick')}</span>
      ) : (
        <div className="row-wrap">
          {others.map((other) => (
            <label key={other.uid} className="row-wrap text-small">
              <input
                type="checkbox"
                checked={step.dependsOn.includes(other.key)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? { dependsOn: [...step.dependsOn, other.key] }
                      : {
                          dependsOn: step.dependsOn.filter((dep) => dep !== other.key),
                          // A step it no longer comes after: it cannot read its files.
                          filesFrom: step.filesFrom.filter((key) => key !== other.key),
                        },
                  )
                }
              />
              <span className="mono">{other.key}</span>
              {other.removed ? (
                <span className="text-3">{t('（已移除）', ' (removed)')}</span>
              ) : null}
            </label>
          ))}
        </div>
      )}
      {errorOf(`step:${step.uid}:dependsOn`) ? (
        <p className="field-error" role="alert">
          {errorOf(`step:${step.uid}:dependsOn`)}
        </p>
      ) : null}
    </fieldset>
  );
  const attemptsField = (
    <Field id={`${id}-attempts`} label={t('最多尝试次数', 'Attempts at most')}>
      <Select
        id={`${id}-attempts`}
        aria-label={t('最多尝试次数', 'Attempts at most')}
        className="select-fit"
        value={step.maxAttempts}
        onChange={(event) => onChange({ maxAttempts: event.target.value })}
        data-testid="goal-plan-step-attempts"
      >
        <option value="">
          {t(`默认（${DEFAULT_ATTEMPTS} 次）`, `Default (${DEFAULT_ATTEMPTS})`)}
        </option>
        {Array.from({ length: MAX_STEP_ATTEMPTS }, (_, i) => i + 1).map((n) => (
          <option key={n} value={String(n)}>
            {t(`${n} 次`, String(n))}
          </option>
        ))}
      </Select>
    </Field>
  );
  const keptNote =
    kept.length > 0 && actionCallChanged(step) ? (
      <Notice tone="warn" testId="goal-plan-action-old-checks">
        {t(
          `动作改了，${kept.join('、')}没有跟着改，核对的可能还是原来的目标。要改，在对话里让智能体修订。`,
          `The action changed; ${kept.join(', ')} did not, and may still look at the earlier target. To change them, ask the agent in a chat.`,
        )}
      </Notice>
    ) : kept.length > 0 ? (
      <span className="text-3 text-small">
        {t(
          `${kept.join('、')}保持不变（要改，在对话里让智能体修订）。`,
          `${capitalized(kept.join(', '))} stay as they are (to change them, ask the agent in a chat).`,
        )}
      </span>
    ) : null;
  return (
    <div
      className="stack-s goal-plan-step"
      data-testid="goal-plan-step"
      data-step-key={step.key}
      data-step-uid={step.uid}
    >
      <div className="row-wrap">
        {step.original === null ? (
          <span className="text-small">
            {checkpoint !== null
              ? t('新检查点', 'New checkpoint')
              : action !== null
                ? t('新动作', 'New action')
                : t('新步骤', 'New step')}
          </span>
        ) : (
          <span className="mono">{step.key}</span>
        )}
        {step.original !== null && !isWorkerDraft(step) ? (
          <StepKindChip kind={checkpoint !== null ? 'approval' : 'operation'} t={t} />
        ) : null}
        {held ? (
          <span className="chip chip-warn chip-s" data-testid="goal-plan-step-held">
            {held}
          </span>
        ) : run?.approval ? (
          <StatusChip machine="stepApproval" status={run.approval.status} size="s" />
        ) : run ? (
          <StatusChip machine="stepRun" status={run.status} size="s" />
        ) : null}
        <Button variant="ghost" size="s" onClick={onRemove} data-testid="goal-plan-step-remove">
          {t('移除', 'Remove')}
        </Button>
      </div>
      {stepError ? (
        <Notice tone="danger" testId="goal-plan-step-problem">
          {stepError}
        </Notice>
      ) : null}
      {ended ? (
        <>
          <span className="text-3 text-small">
            {checkpoint !== null
              ? t(
                  '这个检查点已经有了结果，不能再改。可以移除它，记录仍然保留；要再问一次，加一个新名字的检查点。',
                  'This checkpoint has its answer, so it cannot change. It can be removed, its record staying; to ask again, add a checkpoint with a new key.',
                )
              : action !== null
                ? t(
                    `这个动作（${action.operationName}）已经做完，不能再改。可以移除它，记录仍然保留，做过的不会撤销；要再做一次，加一个新名字的动作。`,
                    `This action (${action.operationName}) is done, so it cannot change. It can be removed: its record stays, and what it did is not undone. To do it again, add an action with a new key.`,
                  )
                : t(
                    `这一步已结束，定义不能再改（Worker ${workerName} v${step.version}）。可以移除它，记录仍然保留；要重做，加一个新名字的步骤。`,
                    `This step has ended, so it cannot change (Worker ${workerName} v${step.version}). It can be removed, its record staying; to do it again, add a step with a new key.`,
                  )}
          </span>
          {inputError ? (
            <p className="field-error" role="alert" data-testid="goal-plan-step-input-error">
              {inputError}
            </p>
          ) : null}
        </>
      ) : checkpoint !== null ? (
        <>
          {step.original === null ? keyField : null}
          <CheckpointFields
            id={id}
            checkpoint={checkpoint}
            run={run}
            http={http}
            promptError={errorOf(`step:${step.uid}:checkpoint.prompt`)}
            approverError={errorOf(`step:${step.uid}:checkpoint.approver`)}
            onChange={(next) => onChange({ checkpoint: next })}
          />
          {dependsField}
          {draft.steps.some(
            (other) => !other.removed && other.dependsOn.includes(step.key),
          ) ? null : (
            <span className="text-small" data-testid="goal-plan-checkpoint-holds-nothing">
              {t(
                '还没有步骤等它：在后面步骤的「在这些步骤之后」里勾选它，那一步才会等它通过。',
                'No step waits for it yet: tick it under “After these steps” of a later step, and that step starts only once it has passed.',
              )}
            </span>
          )}
        </>
      ) : action !== null ? (
        <>
          {step.original === null ? keyField : null}
          <ActionFields
            id={id}
            action={action}
            isNew={step.original === null}
            changed={actionChanged(step)}
            run={run}
            replaced={replaced}
            http={http}
            paramsNote={keptAsRead(actionChanged(step) ? null : shownOnly(acted?.params), t)}
            errorOf={(field) => errorOf(`step:${step.uid}:action.${field}`)}
            paramProblems={paramProblems}
            onChange={(next) => onChange({ action: next })}
            onParamProblems={onParamProblems}
          />
          {dependsField}
          {attemptsField}
          {keptNote}
        </>
      ) : (
        <>
          {step.original === null ? keyField : null}
          {step.original !== null ? (
            <span className="text-3 text-small" data-testid="goal-plan-step-restart">
              {taskLive(run)
                ? t(
                    '改动这一步的任何一项（包括尝试次数），它都会按新定义从头开始；它正在跑的任务怎么处理，在下面「这些步骤还在跑」里选。',
                    'Changing anything in this step (its attempts too) starts it again on its new definition; what happens to its running task is chosen under “These steps still run” below.',
                  )
                : t(
                    '改动这一步的任何一项（包括尝试次数），它都会按新定义从头开始。',
                    'Changing anything in this step (its attempts too) starts it again on its new definition.',
                  )}
            </span>
          ) : null}
          <WorkerPicker
            id={id}
            step={step}
            definitions={definitions}
            error={errorOf(`step:${step.uid}:worker`)}
            onChange={onChange}
          />
          {original?.outputSchema === undefined ? (
            <AdoptOutputContract step={step} definitions={definitions} onChange={onChange} />
          ) : null}
          <StepSpecEditor
            id={id}
            step={step}
            http={http}
            skills={skills}
            onOpen={onSpecOpen}
            errorOf={errorOf}
            onChange={(spec) => onChange({ spec })}
          />
          {dependsField}
          <fieldset className="stack-s fieldset-box" data-testid="goal-plan-step-files-from">
            <legend className="text-small">
              {t('读取这些步骤留下的文件', 'Read the files left by these steps')}
            </legend>
            <span className="text-3 text-small">
              {t(
                '那一步的 Worker 放在 /workspace/out 的文件，这一步只读看到。只能从上面勾选的步骤里选；已结束的步骤不会再跑，要换一份新文件，就加一步重新生成，再改读那一步的。',
                'What that step’s Worker put in /workspace/out, this step sees read-only. Only the steps ticked above can be picked; an ended step does not run again, so for new files add a step that makes them and read that one’s instead.',
              )}
            </span>
            {readable.length === 0 && step.filesFrom.length === 0 ? (
              <span className="text-3 text-small">
                {t(
                  '先在「在这些步骤之后」里勾选步骤',
                  'Tick a step under “After these steps” first',
                )}
              </span>
            ) : (
              <div className="row-wrap">
                {[
                  ...readable.map((other) => other.key),
                  // One it reads that is no longer among them stays visible, to untick.
                  ...step.filesFrom.filter((key) => !readable.some((other) => other.key === key)),
                ].map((key) => (
                  <label key={key} className="row-wrap text-small">
                    <input
                      type="checkbox"
                      checked={step.filesFrom.includes(key)}
                      onChange={(event) =>
                        onChange({
                          filesFrom: event.target.checked
                            ? [...step.filesFrom, key]
                            : step.filesFrom.filter((from) => from !== key),
                        })
                      }
                      data-testid="goal-plan-step-files-from-option"
                      data-source-step={key}
                    />
                    <span className="mono">{key}</span>
                  </label>
                ))}
              </div>
            )}
            {filesError ? (
              <p className="field-error" role="alert">
                {filesError}
              </p>
            ) : null}
          </fieldset>
          {attemptsField}
          <Field
            id={`${id}-input`}
            label={t('输入（JSON，可空）', 'Input (JSON, optional)')}
            hint={[
              t(
                '交给 Worker 的参数。不要写凭据的值：Worker 用的凭证由平台配置。',
                'What the Worker is given. Never a credential’s value: the credentials Workers use are configured on the platform.',
              ),
              keptAsRead(
                original !== null &&
                  step.inputText === prettyInput(original.input) &&
                  !workerChanged(step)
                  ? shownOnly(original.input)
                  : null,
                t,
              ),
            ]
              .filter((part) => part !== null)
              .join(' ')}
            error={inputError}
          >
            <Textarea
              id={`${id}-input`}
              aria-label={t('输入', 'Input')}
              className="input-mono"
              value={step.inputText}
              onChange={(event) => onChange({ inputText: event.target.value })}
              minRows={3}
              maxRows={12}
              invalid={inputError !== null}
              spellCheck={false}
              data-testid="goal-plan-step-input"
            />
          </Field>
          {keptNote}
        </>
      )}
    </div>
  );
}

function WorkerPicker({
  id,
  step,
  definitions,
  error,
  onChange,
}: {
  readonly id: string;
  readonly step: StepDraft;
  readonly definitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly error: string | null;
  readonly onChange: (patch: Partial<StepDraft>) => void;
}) {
  const t = useT();
  const rows = definitions ?? [];
  const versions = definitionVersions(rows, step.definitionId);
  const listed = rows.some((row) => row.id === step.definitionId);
  return (
    <div className="row-wrap">
      <Field id={`${id}-worker`} label="Worker" required error={error}>
        <Select
          id={`${id}-worker`}
          aria-label="Worker"
          value={step.definitionId}
          onChange={(event) => {
            const newest = definitionVersions(rows, event.target.value)[0];
            // S11 GO13: a contract taken from the Worker was that version's — picking another drops
            // it, and the step says so.
            onChange({
              definitionId: event.target.value,
              version: newest ? String(newest.version) : '',
              ...dropAdoption(step),
            });
          }}
          invalid={error !== null}
          data-testid="goal-plan-step-worker"
        >
          <option value="">
            {definitions === undefined
              ? t('正在读取 Worker…', 'Reading Workers…')
              : t('选一个 Worker…', 'Choose a Worker…')}
          </option>
          {step.definitionId !== '' && !listed ? (
            <option value={step.definitionId}>
              {t(
                '当前的 Worker（已不在已发布列表里）',
                'The current Worker (no longer among the published)',
              )}
            </option>
          ) : null}
          {workerDefinitionChoices(latestPerDefinition(rows), t).map((choice) => (
            <option key={choice.id} value={choice.id}>
              {[choice.label, choice.distinguisher]
                .filter((part) => part !== undefined)
                .join(' · ')}
            </option>
          ))}
        </Select>
      </Field>
      <Field id={`${id}-version`} label={t('版本', 'Version')} required>
        <Select
          id={`${id}-version`}
          aria-label={t('版本', 'Version')}
          value={step.version}
          onChange={(event) => onChange({ version: event.target.value, ...dropAdoption(step) })}
          data-testid="goal-plan-step-version"
        >
          {step.definitionId === '' ? (
            <option value="">{t('先选 Worker', 'Pick a Worker first')}</option>
          ) : null}
          {step.version !== '' && !versions.some((row) => String(row.version) === step.version) ? (
            <option value={step.version}>
              {t(
                `v${step.version}（不在已发布列表里）`,
                `v${step.version} (not among the published)`,
              )}
            </option>
          ) : null}
          {versions.map((row) => (
            <option key={row.version} value={String(row.version)}>
              {versionOptionText(row, versions, t)}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}

/** S11 GO13: what a change of Worker or version does to a contract the step adopted — lets it go,
 *  remembering that it did (UX on #880). */
function dropAdoption(step: StepDraft): Pick<StepDraft, 'adoptedOutputSchema' | 'adoptionDropped'> {
  return {
    adoptedOutputSchema: null,
    adoptionDropped: step.adoptionDropped || step.adoptedOutputSchema !== null,
  };
}

/**
 * S11 GO13 (plan §4.3, fork F1 = A): a Worker's output contract is declared only — a step's output
 * is checked, and bound by later steps, by the step's own. For a step without one whose Worker
 * version declares one, this takes the Worker's onto the step in one press (never typed by hand),
 * shows what it took, and lets it go again.
 */
function AdoptOutputContract({
  step,
  definitions,
  onChange,
}: {
  readonly step: StepDraft;
  readonly definitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly onChange: (patch: Partial<StepDraft>) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const focus = (testId: string) =>
    focusAfterRender(() => ref.current?.querySelector<HTMLElement>(`[data-testid="${testId}"]`));
  if (step.adoptedOutputSchema !== null) {
    return (
      <div className="stack-s" ref={ref} data-testid="goal-plan-step-adopted-output">
        <span className="text-small">
          {t(
            '这一步沿用 Worker 的输出约定：它的输出会按这份约定检查，后面的步骤可以绑定它的输出。',
            'This step adopts its Worker’s output contract: its output is checked against it, and later steps can bind to it.',
          )}
        </span>
        <OutputContractFields schema={step.adoptedOutputSchema} t={t} explain={false} />
        <div>
          <Button
            variant="ghost"
            size="s"
            onClick={() => {
              focus('goal-plan-step-adopt-output');
              onChange({ adoptedOutputSchema: null });
            }}
            data-testid="goal-plan-step-drop-output"
          >
            {t('不沿用', 'Do not adopt')}
          </Button>
        </div>
      </div>
    );
  }
  const row = (definitions ?? []).find(
    (definition) =>
      definition.id === step.definitionId && String(definition.version) === step.version,
  );
  const declared = row ? workerContractOf(row.definition).outputSchema : undefined;
  const dropped = step.adoptionDropped ? (
    <span className="text-small" data-testid="goal-plan-step-adoption-dropped">
      {declared === undefined
        ? t(
            '换了 Worker 或版本，原来沿用的输出约定已去掉（那是原来版本的约定）。现在选的版本没有声明输出约定。',
            'The Worker or version changed, so the output contract adopted before is gone (it was the earlier version’s). The version chosen now declares none.',
          )
        : t(
            '换了 Worker 或版本，原来沿用的输出约定已去掉（那是原来版本的约定）。要用现在这个版本的，再沿用一次。',
            'The Worker or version changed, so the output contract adopted before is gone (it was the earlier version’s). To use this version’s, adopt it again.',
          )}
    </span>
  ) : null;
  if (declared === undefined) return dropped;
  return (
    <div className="stack-s" ref={ref}>
      {dropped}
      <div className="row-wrap">
        <Button
          variant="secondary"
          size="s"
          onClick={() => {
            focus('goal-plan-step-drop-output');
            onChange({ adoptedOutputSchema: declared, adoptionDropped: false });
          }}
          data-testid="goal-plan-step-adopt-output"
        >
          {t('沿用 Worker 的输出约定', 'Adopt the Worker’s output contract')}
        </Button>
        <span className="text-small text-3">
          {t(
            '这个 Worker 声明了输出约定，这一步还没有：不沿用，它的输出不检查，后面的步骤也不能绑定它的输出。',
            'This Worker declares an output contract the step does not have yet: without it, the step’s output is not checked and no later step can bind to it.',
          )}
        </span>
      </div>
    </div>
  );
}

function CheckEditor({
  check,
  steps,
  http,
  gateNames,
  objectNames,
  origin,
  looked,
  holdRefused,
  errorOf,
  onChange,
  onRemove,
  onRestore,
}: {
  readonly check: CheckDraft;
  /** S11 GO18b: the draft's steps, for a review to tick from. */
  readonly steps: readonly StepDraft[];
  readonly http: CapabilityCaller;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly objectNames: ReadonlyMap<string, string> | undefined;
  /** Legacy 454: the Procedure steps a requester's confirmation came from, when it did. */
  readonly origin: string | null;
  /** RS2: whether the platform looks at the goal's checks before the work — not on a goal an earlier
   *  release confirmed, where what a check says of that time changes nothing. */
  readonly looked: boolean;
  /** What saying 「要求保持」 comes to, where the kernel says the plan acts (`holdRefusedAt`). */
  readonly holdRefused: ReturnType<typeof holdRefusedAt>;
  readonly errorOf: (key: FieldKey) => string | null;
  readonly onChange: (patch: Partial<CheckDraft>) => void;
  readonly onRemove: () => void;
  readonly onRestore: () => void;
}) {
  const t = useT();
  const id = useId();
  const isConfirm = isConfirmDraft(check);
  if (check.removed) {
    return (
      <div
        className="row-wrap"
        data-testid="goal-plan-check"
        data-removed=""
        data-check-uid={check.uid}
      >
        <span className="mono text-3">{check.key}</span>
        <span className="text-3 text-small">{t('已移除', 'Removed')}</span>
        <Button variant="ghost" size="s" onClick={onRestore} data-testid="goal-plan-check-restore">
          {t('恢复', 'Restore')}
        </Button>
      </div>
    );
  }
  const promptError = errorOf(`check:${check.uid}:prompt`);
  const checkError = errorOf(`check:${check.uid}`);
  return (
    <div
      className="stack-s"
      data-testid="goal-plan-check"
      data-check-key={check.key}
      data-check-uid={check.uid}
    >
      <div className="row-wrap">
        <span className="mono">{check.key}</span>
        {isConfirm ? (
          <span className="text-3 text-small">
            {t('请求人确认', 'Requester confirms')}
            {origin !== null ? (
              <span data-testid="goal-plan-check-procedure-steps">
                {t(' · ', ' · ')}
                {origin}
              </span>
            ) : null}
          </span>
        ) : check.review !== null ? (
          <span className="text-3 text-small">{t('独立评审', 'Independent review')}</span>
        ) : check.original ? (
          <span className="text-small">
            {planCheckSentence(check.original, gateNames, t, objectNames)}
          </span>
        ) : null}
        <Button variant="ghost" size="s" onClick={onRemove} data-testid="goal-plan-check-remove">
          {t('移除', 'Remove')}
        </Button>
      </div>
      {checkError ? <Notice tone="danger">{checkError}</Notice> : null}
      {check.intent !== null && looked ? (
        <Field
          id={`${id}-intent`}
          label={t('开工前的要求', 'Before the work')}
          hint={[
            t(
              `${checkIntentMeaning(check.intent, t)}。`,
              `It ${checkIntentMeaning(check.intent, t)}.`,
            ),
            holdRefused === 'if_set'
              ? t(
                  '这个计划会动手，没有别的检查期望变化，所以改成「要求保持」会被拒绝。',
                  ' This plan can act and no other check expects a change, so “Must stay so” would be refused.',
                )
              : '',
            holdRefused === 'now'
              ? t(
                  '这个计划会动手，现在没有一条检查期望变化，这样提交会被拒绝。',
                  ' This plan can act and no check expects a change now, so submitting it like this is refused.',
                )
              : '',
          ].join('')}
        >
          <Select
            id={`${id}-intent`}
            aria-label={t(
              `检查 ${check.key} 开工前的要求`,
              `What ${check.key} asks before the work`,
            )}
            className="select-fit"
            value={check.intent}
            onChange={(event) => onChange({ intent: event.target.value as AcceptanceCheckIntent })}
            data-testid="goal-plan-check-intent"
          >
            {ACCEPTANCE_CHECK_INTENT_VALUES.map((intent) => (
              <option key={intent} value={intent}>
                {checkIntentLabel(intent, t)}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {isConfirm ? (
        <Field
          id={`${id}-prompt`}
          label={t('要请求人确认什么', 'What the requester confirms')}
          hint={[
            t(
              '平台检查都通过后，请求人看着这句话确认目标达成。',
              'Once the platform’s checks pass, the requester confirms the goal against this.',
            ),
            keptAsRead(check.prompt === originalPrompt(check) ? shownOnly(check.prompt) : null, t),
          ]
            .filter((part) => part !== null)
            .join(' ')}
          error={promptError}
        >
          <Textarea
            id={`${id}-prompt`}
            aria-label={t('确认提示', 'Prompt')}
            value={check.prompt}
            onChange={(event) => onChange({ prompt: event.target.value })}
            minRows={2}
            maxRows={6}
            invalid={promptError !== null}
            data-testid="goal-plan-check-prompt"
          />
        </Field>
      ) : null}
      {check.review !== null ? (
        <ReviewCheckEditor
          check={check}
          review={check.review}
          steps={steps}
          http={http}
          errorOf={errorOf}
          onChange={(review) => onChange({ review })}
        />
      ) : null}
    </div>
  );
}

/** S11 GO18b: the draft's checks with a new step's rename (`uid` to `key`) carried into the reviews
 *  that review it. */
function followRename(
  draft: PlanDraft,
  uid: string,
  key: string | undefined,
): readonly CheckDraft[] {
  const renamed = draft.steps.find((step) => step.uid === uid);
  if (key === undefined || renamed === undefined || renamed.key === key) return draft.acceptance;
  return draft.acceptance.map((check) =>
    check.review?.subjects.includes(renamed.key)
      ? {
          ...check,
          review: {
            ...check.review,
            subjects: check.review.subjects.map((subject) =>
              subject === renamed.key ? key : subject,
            ),
          },
        }
      : check,
  );
}

function BudgetEditor({
  goal,
  draft,
  errorOf,
  onChange,
}: {
  readonly goal: GoalDetailWire;
  readonly draft: PlanDraft;
  readonly errorOf: (key: FieldKey) => string | null;
  readonly onChange: (patch: Partial<PlanDraft['budget']>) => void;
}) {
  const t = useT();
  const id = useId();
  const rows = goalBudgetRows(goal, t);
  const used = new Map(rows.map((row) => [row.key, row.usedText] as const));
  const fields = [
    { key: 'maxTokens', field: 'maxTokens', label: 'Token', used: used.get('tokens'), step: 1 },
    {
      key: 'maxSteps',
      field: 'maxSteps',
      label: t('步骤尝试', 'Step attempts'),
      used: used.get('steps'),
      step: 1,
    },
    {
      key: 'maxRevisions',
      field: 'maxRevisions',
      label: t('计划修订', 'Plan revisions'),
      used: used.get('revisions'),
      step: 1,
    },
    {
      key: 'maxWallClockMinutes',
      field: 'maxWallClockSeconds',
      label: t('用时（分钟）', 'Wall clock (minutes)'),
      used: used.get('wallClock'),
      step: 'any',
    },
  ] as const;
  // GO19a-2: waiting for a decision counts as time (`approval_outlasts_budget`).
  const wait = checkpointWait(draft, goal);
  const short = wallClockShort(draft, wait, rows.find((row) => row.key === 'wallClock')?.used ?? 0);
  return (
    <section className="stack-s" aria-label={t('预算', 'Budget')}>
      <span className="section-title">{t('预算上限', 'Budget')}</span>
      <div className="row-wrap">
        {fields.map((item) => {
          const error = errorOf(`budget:${item.field}`);
          return (
            <Field
              key={item.key}
              id={`${id}-${item.key}`}
              label={item.label}
              hint={
                // Legacy 967 stage 2: the token limit is held against what the goal counted.
                item.key === 'maxTokens'
                  ? t(
                      `已计入预算 ${item.used ?? '—'}`,
                      `${item.used ?? '—'} counted against the budget`,
                    )
                  : t(`已用 ${item.used ?? '—'}`, `Used ${item.used ?? '—'}`)
              }
              error={error}
            >
              <input
                id={`${id}-${item.key}`}
                className="input"
                type="number"
                min={item.key === 'maxRevisions' ? 0 : 1}
                step={item.step}
                inputMode="numeric"
                value={draft.budget[item.key]}
                onChange={(event) => onChange({ [item.key]: event.target.value })}
                aria-invalid={error !== null}
                aria-describedby={describedBy(`${id}-${item.key}`, true, error !== null)}
                data-testid={`goal-plan-budget-${item.field}`}
              />
            </Field>
          );
        })}
      </div>
      {short === null ? null : (
        <Notice tone="warn" testId="goal-plan-checkpoint-wait-over">
          <div className="row-wrap">
            <span>{waitPastLeftText(wait, short.left, t)}</span>
            <Button
              variant="secondary"
              size="s"
              onClick={() => {
                onChange(short.raised);
                // The button goes away with the notice: the keyboard goes on from the limit.
                document.getElementById(`${id}-maxWallClockMinutes`)?.focus();
              }}
              data-testid="goal-plan-raise-wall-clock"
            >
              {t(
                `把用时上限加到 ${short.raised.maxWallClockMinutes} 分钟`,
                `Raise the limit to ${short.raised.maxWallClockMinutes} minutes`,
              )}
            </Button>
          </div>
        </Notice>
      )}
    </section>
  );
}

function RemovalEditor({
  keys,
  draft,
  runs,
  http,
  onChange,
}: {
  readonly keys: readonly string[];
  readonly draft: PlanDraft;
  readonly runs: ReadonlyMap<string, StepRunWire>;
  readonly http: CapabilityCaller;
  readonly onChange: (key: string, removal: PlanDraft['removals'][string] | null) => void;
}) {
  const t = useT();
  return (
    <section className="stack-s" aria-label={t('正在跑的步骤', 'Steps still running')}>
      <span className="section-title">
        {t('这些步骤还在跑，被移除或改动后怎么处理', 'These steps still run: what happens to them')}
      </span>
      {keys.map((key) => {
        const removal = draft.removals[key];
        const finish = removal?.mode === 'let_finish';
        const run = runs.get(key);
        const releasable = releasableActions(run);
        if (run?.kind === 'operation') {
          return (
            <AskedActionRemoval
              key={key}
              stepKey={key}
              actionRequestIds={releasable}
              kept={draft.steps.some((step) => step.original?.key === key && !step.removed)}
              released={(removal?.release ?? []).length > 0}
              http={http}
              onChange={(release) =>
                onChange(key, release ? { mode: 'let_finish', release: [...releasable] } : null)
              }
            />
          );
        }
        const released = new Set(removal?.release ?? []);
        return (
          <fieldset
            key={key}
            className="stack-s fieldset-box"
            data-testid="goal-plan-removal"
            data-step-key={key}
          >
            <legend className="mono">{key}</legend>
            <label className="goal-plan-choice text-small">
              <input
                type="radio"
                name={`removal-${key}`}
                checked={!finish}
                onChange={() => onChange(key, null)}
              />
              <span>
                {t(
                  '停止它的任务，撤回它还没执行的动作（默认）',
                  'Stop its task and withdraw its actions not yet run (default)',
                )}
              </span>
            </label>
            <label className="goal-plan-choice text-small">
              <input
                type="radio"
                name={`removal-${key}`}
                checked={finish}
                onChange={() => onChange(key, { mode: 'let_finish' })}
                data-testid="goal-plan-removal-finish"
              />
              <span>
                {t(
                  '让它跑完：结果只记录，不再推进后面的步骤',
                  'Let it finish: its result is recorded, and nothing after it moves on',
                )}
              </span>
            </label>
            {finish && releasable.length > 0 ? (
              <div className="stack-s">
                <span className="text-small">
                  {t(
                    '它已提交、还没执行的动作默认撤回；勾选的照常审批和执行：',
                    'Its submitted actions not yet run are withdrawn; the ones ticked are approved and run as usual:',
                  )}
                </span>
                {releasable.map((actionRequestId) => (
                  <label key={actionRequestId} className="row-wrap text-small">
                    <input
                      type="checkbox"
                      checked={released.has(actionRequestId)}
                      onChange={(event) => {
                        const next = new Set(released);
                        if (event.target.checked) next.add(actionRequestId);
                        else next.delete(actionRequestId);
                        onChange(key, {
                          mode: 'let_finish',
                          ...(next.size > 0 ? { release: [...next] } : {}),
                        });
                      }}
                    />
                    <ActionChip actionRequestId={actionRequestId} http={http} />
                  </label>
                ))}
              </div>
            ) : null}
          </fieldset>
        );
      })}
    </section>
  );
}

/** GO19b: an action asked for and not yet run, whose step the draft takes out or changes. It is
 *  withdrawn with its step unless the person lets it go its way. */
function AskedActionRemoval({
  stepKey,
  actionRequestIds,
  kept,
  released,
  http,
  onChange,
}: {
  readonly stepKey: string;
  readonly actionRequestIds: readonly string[];
  /** Whether the draft keeps the step, changed: it asks for its action again. */
  readonly kept: boolean;
  readonly released: boolean;
  readonly http: CapabilityCaller;
  readonly onChange: (release: boolean) => void;
}) {
  const t = useT();
  return (
    <fieldset
      className="stack-s fieldset-box"
      data-testid="goal-plan-action-removal"
      data-step-key={stepKey}
    >
      <legend className="mono">{stepKey}</legend>
      <div className="row-wrap text-small">
        <span>{t('它发起的动作还没执行：', 'Its action, asked for and not yet run:')}</span>
        {actionRequestIds.map((actionRequestId) => (
          <ActionChip key={actionRequestId} actionRequestId={actionRequestId} http={http} />
        ))}
      </div>
      <label className="goal-plan-choice text-small">
        <input
          type="radio"
          name={`removal-${stepKey}`}
          checked={!released}
          onChange={() => onChange(false)}
        />
        <span>{t('撤回它（默认）', 'Withdraw it (default)')}</span>
      </label>
      <label className="goal-plan-choice text-small">
        <input
          type="radio"
          name={`removal-${stepKey}`}
          checked={released}
          onChange={() => onChange(true)}
          data-testid="goal-plan-action-release"
        />
        <span>
          {t(
            '让它照常审批和执行：结果只记录，不再推进后面的步骤',
            'Let it be approved and run as usual: its result is recorded, and nothing after it moves on',
          )}
        </span>
      </label>
      {released && kept ? (
        <Notice tone="warn" testId="goal-plan-action-release-twice">
          {t(
            '已经发起的那个有了结果以后，这一步会按新的再发起一次：两个都批准的话，会执行两次。',
            'Once the one asked for is settled, the step asks again as changed: approve both and it runs twice.',
          )}
        </Notice>
      ) : null}
    </fieldset>
  );
}

function ReasonField({
  value,
  error,
  onChange,
}: {
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: string) => void;
}) {
  const t = useT();
  const id = useId();
  return (
    <Field
      id={id}
      label={t('修订原因（可选）', 'Why (optional)')}
      hint={t(
        `显示在计划版本的时间线上，最多 ${MAX_REVISION_REASON_CHARS} 字。写为什么改，不要写凭据的值。`,
        `Shown on the plan’s revision timeline, at most ${MAX_REVISION_REASON_CHARS} characters. Say why, never a credential’s value.`,
      )}
      error={error}
    >
      <Textarea
        id={id}
        aria-label={t('修订原因', 'Reason')}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        minRows={2}
        maxRows={5}
        invalid={error !== null}
        data-testid="goal-plan-reason"
      />
    </Field>
  );
}

/** Legacy 662: what a revision in progress keeps — the draft and the revision it is made from. */
interface KeptRevision {
  readonly draft: PlanDraft;
  readonly base: GoalDetailWire['planRevision'];
  readonly baseRevision: number;
}

/** Where `useFormDraft` files a goal's revision in progress; `GoalDetailPage` reads it to open the
 *  editor again after a session that expired under it. */
export function goalRevisionDraftTarget(goalRunId: string): string {
  return `goal:${goalRunId}`;
}

/** The editor's own 「edited」 (below), from the draft alone. */
function draftEdited(draft: PlanDraft, goal: GoalDetailWire): boolean {
  if (draft.reason.trim() !== '') return true;
  const plan = planOf(draft);
  if (plan === null) return true;
  const diff = planDiff(goal.planRevision.plan, plan);
  return (
    diff.added.length > 0 ||
    diff.removed.length > 0 ||
    diff.changed.length > 0 ||
    diff.acceptanceChanged ||
    diff.deliverableChanged ||
    budgetOf(draft, goal.budget) !== null
  );
}

/** A kept revision this editor can take, or `null` (another console's shape, or not one). */
function parseKeptRevision(raw: unknown): KeptRevision | null {
  if (!raw || typeof raw !== 'object') return null;
  const kept = raw as Record<string, unknown>;
  const draft = kept.draft as Record<string, unknown> | undefined;
  const base = kept.base as Record<string, unknown> | undefined;
  if (typeof kept.baseRevision !== 'number' || !draft || !base) return null;
  if (typeof base.revision !== 'number' || !base.plan || typeof base.plan !== 'object') return null;
  if (
    !Array.isArray(draft.steps) ||
    !Array.isArray(draft.acceptance) ||
    !draft.budget ||
    typeof draft.budget !== 'object' ||
    typeof draft.reason !== 'string' ||
    !draft.removals ||
    typeof draft.removals !== 'object'
  )
    return null;
  // S11 GO18b: a draft kept by a console before reviews were edited holds no `review`; RS2: nor, by
  // one before that, an `intent` — both read off the check as the plan has it.
  const acceptance = (draft.acceptance as Record<string, unknown>[]).map((check) => {
    const original = check.original as AcceptanceCheck | null;
    return {
      review: original?.kind === 'review' ? reviewDraftOf(original) : null,
      intent: original ? intentDraftOf(original) : null,
      ...check,
    };
  });
  // GO19a-2, GO19b: one kept before checkpoints, or actions, were edited says nothing of them: every
  // step is a Worker's.
  const steps = (draft.steps as Record<string, unknown>[]).map((step) => ({
    checkpoint: null,
    action: null,
    ...step,
  }));
  const normalized = {
    ...kept,
    draft: { ...draft, steps, acceptance },
  } as unknown as KeptRevision;
  try {
    planOf(normalized.draft);
  } catch {
    return null;
  }
  return normalized;
}
