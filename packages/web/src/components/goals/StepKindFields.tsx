import {
  type ApprovalPlanStep,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  type GoalStepKind,
  type OperationPlanStep,
  type PlanStep,
  visibleLines,
} from '@nexttime/shared';
import { prettyJsonVisible, redactSensitive, shortId } from '../../lib/format.js';
import {
  bindingSentence,
  durationText,
  reconcileCheckSentence,
  stepKindLabel,
} from '../../lib/goals.js';
import type { Translate } from '../../lib/i18n.js';
import { RedactedNote } from '../kit/redacted-note.js';

/** What a step is, where a `worker` step shows its Worker (GO19). */
export function StepKindChip({ kind, t }: { readonly kind: GoalStepKind; readonly t: Translate }) {
  return (
    <span className="chip chip-s" data-testid="goal-step-kind" data-step-kind={kind}>
      {stepKindLabel(kind, t)}
    </span>
  );
}

/**
 * components/goals/StepKindFields (GO19): what a step without a Worker declares — an operation
 * step's call and its params, an approval step's question, who answers it and for how long it
 * waits. Read only: this version neither runs nor edits these steps. A `worker` step has nothing
 * here.
 */
export function StepKindFields({
  step,
  gateNames,
  t,
}: {
  readonly step: PlanStep;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly t: Translate;
}) {
  if (step.kind === 'operation') return <OperationFields step={step} gateNames={gateNames} t={t} />;
  if (step.kind === 'approval') return <ApprovalFields step={step} gateNames={gateNames} t={t} />;
  return null;
}

function OperationFields({
  step,
  gateNames,
  t,
}: {
  readonly step: OperationPlanStep;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly t: Translate;
}) {
  const { operation, params, bindings, reconcile } = step;
  const gate = gateNames.get(operation.gatekeeperId) ?? shortId(operation.gatekeeperId);
  const shownParams = redactSensitive(params);
  return (
    <div className="stack-s" data-testid="goal-step-operation">
      <span>
        {t(
          `在门「${gate}」上执行 ${operation.name}；确认计划不等于批准这个动作，发起时照常按策略决定要不要审批。`,
          `Runs ${operation.name} on gate “${gate}”. Confirming the plan does not approve this action: policy decides about approval when it is raised.`,
        )}
      </span>
      {bindings ? (
        <ul className="stack-s wrap-anywhere text-small text-3">
          {bindings.map((binding, index) => (
            <li key={`${binding.from}-${binding.path}-${index}`}>{bindingSentence(binding, t)}</li>
          ))}
        </ul>
      ) : null}
      {reconcile ? (
        <span className="text-small text-3">
          {t('结果不明时平台这样核对：', 'When the outcome is unknown the platform checks: ')}
          {reconcileCheckSentence(
            reconcile.check,
            gateNames.get(reconcile.check.gatekeeperId) ?? null,
            t,
          )}
        </span>
      ) : null}
      {params !== undefined ? (
        <details className="disclosure" data-testid="goal-step-operation-params">
          <summary>{t('动作的参数', 'The action’s params')}</summary>
          <div className="disclosure-body stack-s">
            <pre className="code-block">{prettyJsonVisible(shownParams)}</pre>
            <RedactedNote value={shownParams} testId="goal-step-operation-params-redacted" />
          </div>
        </details>
      ) : null}
    </div>
  );
}

function ApprovalFields({
  step,
  gateNames,
  t,
}: {
  readonly step: ApprovalPlanStep;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly t: Translate;
}) {
  const wait = durationText(step.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS, t);
  return (
    <div className="stack-s" data-testid="goal-step-approval">
      <span className="pre-wrap">{visibleLines(step.prompt)}</span>
      <span className="text-small text-3">
        {approverText(step.approver, gateNames, t)}
        {t(
          `最多等 ${wait}。这是计划里的检查点，不批准任何动作。`,
          ` Waits up to ${wait}. A checkpoint of the plan: it approves no action.`,
        )}
      </span>
    </div>
  );
}

function approverText(
  approver: ApprovalPlanStep['approver'],
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): string {
  if (approver.kind === 'requester') return t('由请求人决定，', 'The requester decides.');
  const gate = gateNames.get(approver.gatekeeperId) ?? shortId(approver.gatekeeperId);
  return approver.requesterMayDecide === true
    ? t(
        `由能审批门「${gate}」动作的人决定（请求人自己也可以），`,
        `Someone who may approve actions on gate “${gate}” decides, the requester included.`,
      )
    : t(
        `由请求人以外、能审批门「${gate}」动作的人决定，`,
        `Someone other than the requester who may approve actions on gate “${gate}” decides.`,
      );
}
