import type {
  GoalDetailWire,
  PlanHint,
  StepAcceptanceWire,
  StepRunWire,
  StepTrialApprovalWire,
} from '@nexttime/shared';
import {
  DEFAULT_MAX_ATTEMPTS,
  isStepCheckMade,
  isWorkerPlanStep,
  planStepKind,
  stepAcceptance,
} from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  formatDateTime,
  formatRelative,
  prettyJsonVisible,
  redactSensitive,
  shortId,
} from '../../lib/format.js';
import type { GoalViewer } from '../../lib/goal-actions.js';
import { hintTrial, stepTrialApprovals, trialApprovalText } from '../../lib/goal-trials.js';
import {
  type StepView,
  absenceBaselineOf,
  absenceOperationKey,
  actionFailureCodeText,
  actionFailureLabel,
  actionNotRunOf,
  bindingSentence,
  checkKindLabel,
  filesFromSentence,
  goalFirstAttemptAt,
  goalSteps,
  isActionHint,
  isStepAuthorityHint,
  isStepContractHint,
  isTerminalGoalStatus,
  planCheckSentence,
  planHintKey,
  planHintText,
  reconcileAbsenceCheckOf,
  reconcileCheckSentence,
  reconciliationLabel,
  retriedStepKeys,
  sameActionsOnce,
  sealRefusedReasonOf,
  stepAcceptanceLabel,
  stepFailureText,
  stepHeldLabel,
  stepHintChipLabel,
  stepHintTone,
  stepWaitingReasonLabel,
} from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { taskFailureReasonText } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import {
  type StepAdmissionView,
  stepAdmissionReasons,
  stepAdmissionText,
  stepAdmissionView,
} from '../../lib/worker-spec-detail.js';
import { CheckpointState } from '../checkpoints/CheckpointState.js';
import { InfoLabel } from '../kit/info-tip.js';
import { OutputReader } from '../kit/markdown-reader.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { DashboardCard } from '../kit/section.js';
import { StatusChip } from '../kit/status-chip.js';
import { AbsenceBaselineLine, AbsenceBasis } from './AbsenceBasis.js';
import { ActionChip } from './ActionChip.js';
import type { GoalOperationOutcome } from './GoalOperationsBar.js';
import { OutputContractFields, OutputProblemList } from './OutputContract.js';
import { WorkerFactsLine } from './StepFactsLine.js';
import { StepKindChip, StepKindFields } from './StepKindFields.js';
import { StepTrialApproval } from './StepTrialApproval.js';
import { WorkerSpecFields } from './WorkerSpecFields.js';
import type { AbsenceOperations } from './useAbsenceOperations.js';

export interface GoalStepsSectionProps {
  readonly detail: GoalDetailWire;
  readonly http: CapabilityCaller;
  readonly gateNames: ReadonlyMap<string, string>;
  /** Legacy 470: the Objects the checks name by id, 「名字 · 类型」 (`useObjectLabels`). */
  readonly objectNames?: ReadonlyMap<string, string>;
  /** S11 「门确认不存在」 B: what each absence check rests on (`useAbsenceOperations`). */
  readonly absenceOperations?: AbsenceOperations;
  /** S11 GO8b: who reads the page, and what the page does after an approval of a step's trial —
   *  the 「批准试用」 button shows only when both are given. */
  readonly viewer?: GoalViewer;
  readonly onDone?: (outcome: GoalOperationOutcome) => void;
}

/**
 * components/goals/GoalStepsSection (S11 GO6): the plan in force, step by step — its Worker, what
 * it depends on, where its StepRun stands (and, while waiting or failed, why), its attempts (the
 * Tasks), the actions it raised (the ActionRequests, each opening its approval), its own
 * acceptance checks and reconcile declarations as sentences, and its input. S11 GO5d-1: the inputs
 * it takes from earlier steps' outputs as sentences (「输入 host 来自步骤 scan 输出的 hosts[0]」),
 * its output contract, the output it handed back, and per attempt whether it was the one automatic
 * rework and where its last refused report broke the contract. Steps a revision
 * replaced are listed under their own disclosure, oldest first. While the run is proposed, what the
 * requester's authority would stop now (S11 GO5c hints) heads the card, and each step it names
 * carries a chip — and, S11 GO8a, so does what would stop a paused run's steps that have not
 * started, with what the admission of a step's WorkerSpec says; a step with a WorkerSpec shows
 * what it sets differently for its Worker (`WorkerSpecFields`). S11 GO8b: a step whose Worker would
 * use draft Skills offers 「批准试用」 under its hint (`StepTrialApproval`), and each step lists the
 * approvals of its trial and where they stand.
 */
export function GoalStepsSection({
  detail,
  http,
  gateNames,
  objectNames,
  absenceOperations,
  viewer,
  onDone,
}: GoalStepsSectionProps) {
  const t = useT();
  const { current, superseded } = goalSteps(detail);
  const acceptanceByRun = new Map(detail.acceptance.steps.map((step) => [step.stepRunId, step]));
  const authorityHints = detail.planRevision.hints.filter(isStepAuthorityHint);
  // S11 GO13: advice about a step and its Worker's contract — the step starts as planned.
  const contractHints = detail.planRevision.hints.filter(isStepContractHint);
  // A proposal can still be turned down; a paused run's revision is in force, revised again.
  const hintContext = detail.status === 'proposed' ? 'proposal' : 'revision';
  // S11 GO8a: a step waiting to be tried again would not be tried again (UX on #853).
  const retried = retriedStepKeys(detail);
  const hintsByStep = new Map<string, PlanHint[]>();
  for (const hint of [...authorityHints, ...contractHints]) {
    if (hint.stepKey === undefined) continue;
    hintsByStep.set(hint.stepKey, [...(hintsByStep.get(hint.stepKey) ?? []), hint]);
  }
  return (
    <DashboardCard title={t('步骤', 'Steps')} data-testid="goal-steps">
      <div className="stack-s">
        {authorityHints.length > 0 ? (
          <div className="stack-s wrap-anywhere">
            {sameActionsOnce(authorityHints).map(({ hint, steps }) => (
              <Notice key={planHintKey(hint)} tone={stepHintTone(hint)} testId="goal-step-hint">
                {planHintText(
                  hint,
                  t,
                  gateNames,
                  hintContext,
                  hint.stepKey !== undefined && retried.has(hint.stepKey),
                  { steps },
                )}
                {/* Legacy 513: where the requester connects their own account. */}
                {hint.code === 'step_account_not_connected' ? (
                  <>
                    {' '}
                    <a href={hrefs.systems()} data-testid="goal-step-hint-connect">
                      {t('去「系统与授权」', 'Open Systems & access')}
                    </a>
                  </>
                ) : null}
                {/* S11 GO8b: one trial of the step, approved by someone who may publish its drafts. */}
                {(() => {
                  const trial = hintTrial(hint);
                  return trial && hint.stepKey !== undefined && viewer && onDone ? (
                    <div className="row-wrap" style={{ marginTop: 'var(--space-2, 8px)' }}>
                      <StepTrialApproval
                        goal={detail}
                        stepKey={hint.stepKey}
                        trial={trial}
                        viewer={viewer}
                        http={http}
                        onDone={onDone}
                      />
                    </div>
                  ) : null;
                })()}
              </Notice>
            ))}
          </div>
        ) : null}
        {contractHints.length > 0 ? (
          <div className="stack-s wrap-anywhere">
            {contractHints.map((hint) => (
              <Notice key={planHintKey(hint)} tone="info" testId="goal-step-contract-hint">
                {planHintText(hint, t, gateNames, hintContext)}
              </Notice>
            ))}
          </div>
        ) : null}
        <ol className="stack-s goal-steps">
          {current.map((view) => (
            <StepItem
              key={view.key}
              view={view}
              acceptance={view.run ? acceptanceByRun.get(view.run.id) : undefined}
              hints={hintsByStep.get(view.key) ?? []}
              trials={stepTrialApprovals(detail, view.key, view.run ?? null)}
              admission={stepAdmissionView(
                detail.planRevision,
                view.key,
                view.run ?? null,
                stepTrialApprovals(detail, view.key, view.run ?? null),
              )}
              http={http}
              gateNames={gateNames}
              objectNames={objectNames}
              absenceOperations={absenceOperations}
              detail={detail}
              viewer={viewer}
              onDone={onDone}
              t={t}
            />
          ))}
        </ol>
      </div>
      {superseded.length > 0 ? (
        <details className="disclosure" data-testid="goal-steps-superseded">
          <summary>
            {t(
              `已被修订替换的步骤（${superseded.length}）`,
              `Steps a revision replaced (${superseded.length})`,
            )}
          </summary>
          <div className="disclosure-body">
            <ol className="stack-s goal-steps">
              {superseded.map((run) => (
                <StepItem
                  key={run.id}
                  view={{ key: run.stepKey, planStep: null, run }}
                  acceptance={acceptanceByRun.get(run.id)}
                  hints={[]}
                  trials={stepTrialApprovals(detail, run.stepKey, run)}
                  http={http}
                  gateNames={gateNames}
                  objectNames={objectNames}
                  t={t}
                />
              ))}
            </ol>
          </div>
        </details>
      ) : null}
    </DashboardCard>
  );
}

/**
 * S11 GO14: the earlier steps whose files a step reads (its plan entry's `filesFrom`), each with
 * the attempt whose files its Worker gets — that step's accepted attempt, linked to its Task — or
 * why there is none yet. A step whose files are gone when it would start pauses the run, and the
 * pause says so. The files themselves stay on the worker host: the console never sees them.
 */
function StepFilesFrom({
  keys,
  detail,
  http,
  t,
}: {
  readonly keys: readonly string[];
  readonly detail: GoalDetailWire | undefined;
  readonly http: CapabilityCaller;
  readonly t: Translate;
}) {
  const runs = new Map(
    detail ? goalSteps(detail).current.map((view) => [view.key, view.run] as const) : [],
  );
  return (
    <div className="stack-s" data-testid="goal-step-files-from">
      <span className="text-small text-3">
        {filesFromSentence(keys, t)}
        {t('（只读）', ' (read-only)')}
      </span>
      {detail ? (
        <ul className="stack-s">
          {keys.map((key) => {
            const run = runs.get(key) ?? null;
            const accepted =
              run?.status === 'succeeded'
                ? run.attempts.find((attempt) => attempt.attempt === run.attemptCount)
                : undefined;
            return (
              <li
                key={key}
                className="row-wrap text-small"
                data-testid="goal-step-files-source"
                data-source-step={key}
              >
                <span className="mono">{key}</span>
                {accepted ? (
                  <>
                    <span className="text-3">
                      {t(`第 ${accepted.attempt} 次尝试`, `attempt ${accepted.attempt}`)}
                    </span>
                    <RefChip
                      kind="task"
                      id={accepted.taskId}
                      http={http}
                      href={hrefs.task(accepted.taskId)}
                      size="s"
                    />
                  </>
                ) : run?.status === 'skipped' ? (
                  <span className="text-warn">
                    {t('这一步被跳过了，没有留下文件', 'This step was skipped and left no files')}
                  </span>
                ) : (
                  <span className="text-3">
                    {t('这一步成功后才有文件', 'Its files come once it succeeds')}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/** S11 GO15a: a step's admission verdict in one line — the kernel's (its hints classed by
 *  `stepAdmissionOf`) and the short reasons it rests on. */
export function StepAdmissionLine({
  view,
  gateNames,
  className,
  t,
}: {
  readonly view: StepAdmissionView;
  /** UX P3-5 on #888: a gate the requester cannot act on is named. */
  readonly gateNames: ReadonlyMap<string, string>;
  readonly className?: string;
  readonly t: Translate;
}) {
  const verdict = view.kind === 'checked' ? view.admission.verdict : view.kind;
  const reasons = stepAdmissionReasons(view, t, gateNames);
  const tone =
    verdict === 'refused' ? 'text-danger' : verdict === 'needs_approval' ? 'text-warn' : 'text-3';
  return (
    <span
      className={`text-small ${tone}${className ? ` ${className}` : ''}`}
      data-testid="goal-step-admission"
      data-verdict={verdict}
    >
      {stepAdmissionText(view, t)}
      {reasons.length > 0
        ? t(`（理由：${reasons.join('、')}）`, ` (because: ${reasons.join(', ')})`)
        : ''}
    </span>
  );
}

interface StepItemProps {
  readonly view: StepView;
  readonly acceptance: StepAcceptanceWire | undefined;
  /** The step's own authority hints (S11 GO5c), shown as chips by its status. */
  readonly hints: readonly PlanHint[];
  /** S11 GO8b: the approvals of a trial of the step's draft Skills (`stepTrialApprovals`). */
  readonly trials: readonly StepTrialApprovalWire[];
  /** S11 GO15a: the step's admission verdict (`stepAdmissionView`) — a step of the plan in force
   *  only; shown when the read checked it, or when its WorkerSpec is what admission weighs. */
  readonly admission?: StepAdmissionView;
  readonly http: CapabilityCaller;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly objectNames: ReadonlyMap<string, string> | undefined;
  /** What the plan in force's absence checks rest on; a superseded step's are not shown. */
  readonly absenceOperations?: AbsenceOperations;
  /** S11 「门确认不存在」 B-c: the run, for the platform's look before the goal's work at each of
   *  the step's absence checks; a superseded step's are not shown. */
  readonly detail?: GoalDetailWire;
  /** GO19a-2: who reads the page, for a checkpoint that waits for them or that they may ask again. */
  readonly viewer?: GoalViewer;
  readonly onDone?: (outcome: GoalOperationOutcome) => void;
  readonly t: Translate;
}

function StepItem({
  view,
  acceptance,
  hints,
  trials,
  admission,
  http,
  gateNames,
  objectNames,
  absenceOperations,
  detail,
  viewer,
  onDone,
  t,
}: StepItemProps) {
  const { planStep, run } = view;
  const dependsOn = planStep?.dependsOn ?? [];
  const workerStep = planStep && isWorkerPlanStep(planStep) ? planStep : null;
  // A step a revision replaced has no entry here: what it was is on its StepRun.
  const kind = planStep ? planStepKind(planStep) : (run?.kind ?? 'worker');
  const checks = planStep ? stepAcceptance(planStep) : [];
  // OC-0: a step waiting on a check only a later version makes is not being verified by this one.
  const waitsForUpgrade =
    run?.waitingReason === 'acceptance' && checks.some((check) => !isStepCheckMade(check));
  // A checkpoint is asked again by its requester alone: no limit counts its attempts.
  const maxAttempts =
    kind === 'approval'
      ? null
      : planStep && planStep.kind !== 'approval'
        ? (planStep.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
        : DEFAULT_MAX_ATTEMPTS;
  // Legacy 515: a start the evaluation seal refused reads as that refusal, not its category.
  const failure = run?.failureCategory
    ? stepFailureText(run.failureCategory, t, sealRefusedReasonOf(run), actionNotRunOf(run))
    : null;
  // Legacy 582: a step the pause says did not start does not read 「可以开始」.
  const held = detail && run ? stepHeldLabel(detail, view.key, t) : null;
  // Legacy 1186: not on a goal that ended. Its steps may have run before the kernel went by their
  // capabilities, and each one's task says how many facts it wrote.
  const factsLine = detail !== undefined && !isTerminalGoalStatus(detail.status);
  return (
    <li
      className="goal-step stack-s"
      data-testid="goal-step"
      data-step-key={view.key}
      data-step-status={run?.status ?? 'not_started'}
    >
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <span className="row-wrap">
          <strong className="mono">{view.key}</strong>
          {workerStep ? (
            <>
              <RefChip
                kind="workerDefinition"
                id={workerStep.worker.definitionId}
                http={http}
                size="s"
              />
              <span className="text-3 text-small">v{workerStep.worker.version}</span>
            </>
          ) : kind !== 'worker' ? (
            <StepKindChip kind={kind} t={t} />
          ) : null}
        </span>
        <span className="row-wrap">
          {[...new Map(hints.map((hint) => [stepHintChipLabel(hint, t), hint] as const))].map(
            ([label, hint]) =>
              label ? (
                <span
                  key={label}
                  className={`chip chip-${stepHintTone(hint)} chip-s`}
                  data-testid={
                    isStepContractHint(hint) ? 'goal-step-contract-chip' : 'goal-step-hint-chip'
                  }
                >
                  {label}
                </span>
              ) : null,
          )}
          {/* S11 GO8b (UX P3-4 on #855): a trial approved and waiting, or one that lapsed. */}
          {trialChip(trials, t)}
          {held ? (
            <span className="chip chip-warn chip-s" data-testid="goal-step-held">
              {held}
            </span>
          ) : run?.approval ? (
            // GO19a-2: a checkpoint someone disagreed at did not pass; nothing of it failed.
            <StatusChip machine="stepApproval" status={run.approval.status} size="s" />
          ) : run ? (
            <StatusChip machine="stepRun" status={run.status} size="s" />
          ) : (
            <span className="text-3 text-small">{t('尚未开始', 'Not started')}</span>
          )}
        </span>
      </div>

      <span className="text-small text-3">
        {dependsOn.length > 0
          ? t(`在这些步骤之后：${dependsOn.join('、')}`, `After: ${dependsOn.join(', ')}`)
          : t('没有前置步骤', 'No earlier step')}
        {run?.supersededInRevision
          ? t(
              ` · 第 ${run.introducedInRevision} 版引入，第 ${run.supersededInRevision} 版替换`,
              ` · introduced in v${run.introducedInRevision}, replaced in v${run.supersededInRevision}`,
            )
          : ''}
      </span>

      {planStep ? (
        <StepKindFields
          step={planStep}
          gateNames={gateNames}
          foreseen={hints.some(isActionHint)}
          t={t}
        />
      ) : null}

      {workerStep?.spec ? (
        <WorkerSpecFields
          spec={workerStep.spec}
          worker={workerStep.worker}
          http={http}
          gateNames={gateNames}
          facts={factsLine}
          t={t}
        />
      ) : workerStep && factsLine ? (
        <WorkerFactsLine worker={workerStep.worker} http={http} t={t} />
      ) : null}

      {admission && (admission.kind === 'checked' || workerStep?.spec) ? (
        <StepAdmissionLine view={admission} gateNames={gateNames} t={t} />
      ) : null}

      {workerStep?.bindings ? (
        <ul className="stack-s wrap-anywhere" data-testid="goal-step-bindings">
          {workerStep.bindings.map((binding, index) => (
            <li
              key={`${binding.to}-${index}`}
              className="text-small text-3"
              data-testid="goal-step-binding"
            >
              {bindingSentence(binding, t)}
            </li>
          ))}
        </ul>
      ) : null}

      {workerStep?.filesFrom && workerStep.filesFrom.length > 0 ? (
        <StepFilesFrom keys={workerStep.filesFrom} detail={detail} http={http} t={t} />
      ) : null}

      {trials.length > 0
        ? trials.map((approval) => (
            <span
              key={approval.id}
              className={`row-wrap text-small ${approval.state === 'lapsed' ? 'text-3' : ''}`}
              data-testid="goal-step-trial"
              data-trial-state={approval.state}
            >
              <span>{trialApprovalText(approval, t, (run?.attemptCount ?? 0) > 0)}</span>
              <span className="text-3">{t('批准人', 'Approved by')}</span>
              <RefChip kind="principal" id={approval.approvedBy} http={http} size="s" />
              <time className="text-3" title={formatDateTime(approval.approvedAt)}>
                {formatRelative(approval.approvedAt, t)}
              </time>
            </span>
          ))
        : null}

      {run?.approval ? (
        <CheckpointState
          goal={detail}
          run={run}
          planStep={planStep?.kind === 'approval' ? planStep : null}
          viewer={viewer}
          http={http}
          onDone={onDone}
        />
      ) : null}
      {/* What a checkpoint waits for, and what came of it, is said above in full. */}
      {run?.waitingReason && !run.approval ? (
        <span className="text-small text-warn" data-testid="goal-step-waiting">
          {waitsForUpgrade
            ? t(
                '这一步的验收里有这个版本的平台不做的读数对照检查：等平台升级后再验收',
                'This step is checked by comparing readings, which this version of the platform does not do: it is checked once the platform is upgraded',
              )
            : stepWaitingReasonLabel(run.waitingReason, t)}
        </span>
      ) : null}
      {failure && !run?.approval ? (
        <span className="stack-s" data-testid="goal-step-failure">
          <span className="text-small text-danger">{failure.short}</span>
          <span className="text-small text-3">{failure.detail}</span>
        </span>
      ) : null}
      {acceptance?.state && !(waitsForUpgrade && acceptance.state === 'verifying') ? (
        <span
          className={`text-small ${acceptance.state === 'passed' ? 'text-3' : 'text-warn'}`}
          data-testid="goal-step-acceptance"
        >
          {stepAcceptanceLabel(acceptance.state, t)}
        </span>
      ) : null}

      {run && maxAttempts !== null ? (
        <Attempts run={run} maxAttempts={maxAttempts} http={http} t={t} />
      ) : null}
      {run && run.actions.length > 0 ? <Actions run={run} http={http} t={t} /> : null}

      {run?.output ? (
        <details className="disclosure" data-testid="goal-step-output">
          <summary>{t('这一步交回的输出', 'The output this step handed back')}</summary>
          <div className="disclosure-body">
            <OutputReader
              value={redactSensitive(run.output)}
              fileName={view.key}
              redactedTestId="goal-step-output-redacted"
            />
          </div>
        </details>
      ) : null}
      {workerStep?.outputSchema ? (
        <details className="disclosure" data-testid="goal-step-output-contract">
          <summary>{t('输出约定', 'Output contract')}</summary>
          <div className="disclosure-body">
            <OutputContractFields schema={workerStep.outputSchema} t={t} />
          </div>
        </details>
      ) : null}

      {checks.length > 0 ? (
        <details className="disclosure">
          <summary>
            {t(`这一步的验收检查（${checks.length}）`, `This step’s checks (${checks.length})`)}
          </summary>
          <div className="disclosure-body">
            <ul className="stack-s">
              {checks.map((check) => {
                const latest = acceptance?.rounds
                  .at(-1)
                  ?.checks.find((candidate) => candidate.checkKey === check.key);
                return (
                  <li key={check.key} className="row-wrap" data-testid="goal-step-check">
                    {latest && (latest.status !== 'pending' || isStepCheckMade(check)) ? (
                      <StatusChip machine="goalCheck" status={latest.status} size="s" />
                    ) : null}
                    <span className="text-3 text-small">{checkKindLabel(check.kind, t)}</span>
                    <span className="wrap-anywhere">
                      {planCheckSentence(check, gateNames, t, objectNames)}
                    </span>
                    {check.kind === 'observe_absent' && absenceOperations ? (
                      <AbsenceBasis
                        http={http}
                        operation={absenceOperations.get(absenceOperationKey(check.check))}
                      />
                    ) : null}
                    {check.kind === 'observe_absent' && detail ? (
                      <AbsenceBaselineLine
                        baseline={absenceBaselineOf(detail, view.key, check.key)}
                        goalStatus={detail.status}
                        firstAttemptAt={goalFirstAttemptAt(detail)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </details>
      ) : null}
      {workerStep?.reconcile ? (
        <details className="disclosure">
          <summary>
            {t(
              `结果不明时平台怎么核对（${workerStep.reconcile.length}）`,
              `How the platform checks an unknown outcome (${workerStep.reconcile.length})`,
            )}
          </summary>
          <div className="disclosure-body">
            <ul className="stack-s">
              {workerStep.reconcile.map((declaration, index) => (
                // Its own stack: the note under an absence call is a line of its own (#799 UX P2-1).
                <li
                  key={`${declaration.action.gatekeeperId}-${declaration.action.operation}-${index}`}
                  className="stack-s"
                  data-testid="goal-reconcile-declaration"
                >
                  <span>
                    {t(
                      `对门「${gateLabel(gateNames, declaration.action.gatekeeperId)}」上的 ${declaration.action.operation}：`,
                      `For ${declaration.action.operation} on gate “${gateLabel(gateNames, declaration.action.gatekeeperId)}”: `,
                    )}
                    {reconcileCheckSentence(
                      declaration.check,
                      gateNames.get(declaration.check.gatekeeperId) ?? null,
                      t,
                    )}
                  </span>
                  <ReconcileAbsenceNote
                    goalAcceptance={detail?.planRevision.plan.acceptance ?? []}
                    stepAcceptance={checks}
                    check={declaration.check}
                    t={t}
                  />
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
      {workerStep?.input !== undefined ? (
        <details className="disclosure">
          <summary>{t('输入', 'Input')}</summary>
          <div className="disclosure-body">
            <pre className="code-block">{prettyJsonVisible(redactSensitive(workerStep.input))}</pre>
          </div>
        </details>
      ) : null}
    </li>
  );
}

/** S11 「门确认不存在」 reconcile: under a reconcile declaration whose check is an absence call, what
 *  "not there" counts for and whose look it goes by. */
function ReconcileAbsenceNote({
  goalAcceptance,
  stepAcceptance,
  check,
  t,
}: {
  readonly goalAcceptance: Parameters<typeof reconcileAbsenceCheckOf>[0];
  readonly stepAcceptance: Parameters<typeof reconcileAbsenceCheckOf>[1];
  readonly check: Parameters<typeof reconcileAbsenceCheckOf>[2];
  readonly t: Translate;
}) {
  const by = reconcileAbsenceCheckOf(goalAcceptance, stepAcceptance, check);
  if (!by) return null;
  return (
    <span className="text-small text-3" data-testid="goal-reconcile-absence">
      {by.ofGoal
        ? t(
            `门回答它不在，就算这个动作生效了。前提是动作之前平台看到过它在：用的是目标的验收检查「${by.key}」那次事先查看。`,
            `The gate answering that it is not there counts as this action having taken effect, provided the platform saw it there before the action: the look taken for the goal’s check “${by.key}”.`,
          )
        : t(
            `门回答它不在，就算这个动作生效了。前提是动作之前平台看到过它在：用的是这一步的验收检查「${by.key}」那次事先查看。`,
            `The gate answering that it is not there counts as this action having taken effect, provided the platform saw it there before the action: the look taken for this step’s check “${by.key}”.`,
          )}
    </span>
  );
}

function gateLabel(names: ReadonlyMap<string, string>, gatekeeperId: string): string {
  return names.get(gatekeeperId) ?? shortId(gatekeeperId);
}

function Attempts({
  run,
  maxAttempts,
  http,
  t,
}: {
  readonly run: StepRunWire;
  readonly maxAttempts: number;
  readonly http: CapabilityCaller;
  readonly t: Translate;
}) {
  return (
    <div className="stack-s" data-testid="goal-step-attempts">
      <span className="text-small text-3 tabular">
        {t(
          `尝试 ${run.attemptCount}/${maxAttempts}`,
          `Attempts ${run.attemptCount}/${maxAttempts}`,
        )}
      </span>
      {run.attempts.map((attempt) => (
        <div key={attempt.taskId} className="stack-s" data-testid="goal-step-attempt">
          <span className="row-wrap text-small">
            <span className="text-3 tabular">#{attempt.attempt}</span>
            <RefChip
              kind="task"
              id={attempt.taskId}
              http={http}
              href={hrefs.task(attempt.taskId)}
              size="s"
            />
            <StatusChip machine="task" status={attempt.status} size="s" />
            {attempt.rework ? (
              <span className="chip chip-info chip-s" data-testid="goal-step-attempt-rework">
                {t('自动返工', 'Automatic rework')}
              </span>
            ) : null}
            {attempt.status === 'failed' && attempt.failureReason ? (
              <InfoLabel
                className="text-danger"
                testId="goal-step-attempt-failure"
                tip={taskFailureReasonText(attempt.failureReason, t).detail}
              >
                {taskFailureReasonText(attempt.failureReason, t).short}
              </InfoLabel>
            ) : null}
            <time className="text-3" title={formatDateTime(attempt.createdAt)}>
              {formatRelative(attempt.createdAt, t)}
            </time>
          </span>
          {attempt.rework ? (
            <span className="text-small text-3" data-testid="goal-step-attempt-rework-note">
              {t(
                '上一次尝试没有交回平台接受的结果，平台自动重做了这一次，并把被拒的原因告诉了 Worker。',
                'The attempt before it handed back no result the platform accepted, so the platform redid the step once and told the Worker what was refused.',
              )}
            </span>
          ) : null}
          {attempt.outputProblems && attempt.outputProblemCount > 0 ? (
            <div className="stack-s goal-step-attempt-problems">
              <span className="text-small text-warn">
                {t(
                  `最后一次被拒的报告有 ${attempt.outputProblemCount} 处不符合输出约定：`,
                  `Its last refused report broke the output contract in ${attempt.outputProblemCount} place(s):`,
                )}
              </span>
              <OutputProblemList
                problems={attempt.outputProblems}
                problemCount={attempt.outputProblemCount}
                t={t}
                testId="goal-step-attempt-problems"
              />
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function Actions({
  run,
  http,
  t,
}: {
  readonly run: StepRunWire;
  readonly http: CapabilityCaller;
  readonly t: Translate;
}) {
  return (
    <div className="stack-s" data-testid="goal-step-actions">
      <span className="text-small text-3">{t('提交的动作', 'Actions raised')}</span>
      {run.actions.map((action) => (
        <span
          key={action.actionRequestId}
          className="row-wrap text-small"
          data-testid="goal-step-action"
        >
          <ActionChip actionRequestId={action.actionRequestId} http={http} />
          {action.failureKind === 'outcome_unknown' ? (
            // Whether it took effect is the open question (待核对的动作), so it reads as unknown,
            // not as failed — as everywhere else in the console (`actionOutcomeChip`).
            <span className="chip chip-s chip-danger" data-testid="goal-step-action-unknown">
              {actionFailureLabel(action.failureKind, t)}
            </span>
          ) : (
            <>
              <StatusChip machine="actionRequest" status={action.status} size="s" />
              {action.failureKind ? (
                <span className="text-danger">{actionFailureLabel(action.failureKind, t)}</span>
              ) : null}
              {/* Legacy 513: why, by its code — the reason's text is on the request's page. */}
              {action.failureCode ? (
                <span className="text-2" data-testid="goal-step-action-reason">
                  {actionFailureCodeText(action.failureCode, t)}
                </span>
              ) : null}
            </>
          )}
          {action.reconciliation ? (
            <span className="text-3">{reconciliationLabel(action.reconciliation, t)}</span>
          ) : null}
        </span>
      ))}
    </div>
  );
}

/** The chip a step's title carries for the approvals of its trial: one waiting to be used, else —
 *  none used either — the newest lapsed. Nothing once one was used: the line under it says so. */
function trialChip(trials: readonly StepTrialApprovalWire[], t: Translate) {
  if (trials.some((approval) => approval.state === 'pending')) {
    return (
      <span className="chip chip-info chip-s" data-testid="goal-step-trial-chip">
        {t('已批准试用', 'Trial approved')}
      </span>
    );
  }
  if (trials.length > 0 && trials.every((approval) => approval.state === 'lapsed')) {
    return (
      <span className="chip chip-neutral chip-s" data-testid="goal-step-trial-chip">
        {t('批准已失效', 'Approval lapsed')}
      </span>
    );
  }
  return null;
}
