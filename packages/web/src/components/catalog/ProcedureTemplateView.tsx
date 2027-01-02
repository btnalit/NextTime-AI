import {
  type ProcedureApprovalStep,
  type ProcedureBinding,
  type ProcedureOperationStep,
  type ProcedureStep,
  type ProcedureVerifyStep,
  visibleText,
} from '@nexttime/shared';
import { checkIntent, checkIntentMeaning, isIntentCheck } from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionKindTagText, prettyJsonVisible } from '../../lib/format.js';
import { useGateOperations } from '../../lib/gate-operations.js';
import { factCheckObjectIds, planCheckSentence } from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import {
  type ProcedureOperations,
  type ProcedurePlanPlace,
  parsedProcedureParameters,
  parsedProcedureSteps,
  pinOf,
  procedureActions,
  procedureBindingIssue,
  procedureBindingSentence,
  procedureDependencySentence,
  procedureHoldsOnlyText,
  procedureNoPlanReason,
  procedureNoPlanText,
  procedurePlanPlaces,
  procedureUnheldSteps,
  procedureWorkersByKey,
  unheldStepsText,
  withoutParams,
} from '../../lib/procedure-template.js';
import { BLAST_RADIUS_TONES } from '../../lib/status-tone.js';
import { planApproverPhrase, planWaitText } from '../../lib/step-approvals.js';
import { useGatekeeperNames } from '../approvals/useDirectoryNames.js';
import { CheckIntentTag } from '../goals/CheckBaseline.js';
import { OutputContractExplanation, OutputContractFields } from '../goals/OutputContract.js';
import { useObjectLabels } from '../graph/useObjectLabels.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';

const KIND_LABEL: Readonly<Record<ProcedureStep['kind'], readonly [string, string]>> = {
  operation: ['动作', 'Action'],
  worker: ['Worker', 'Worker'],
  approval: ['检查点', 'Checkpoint'],
  verify: ['验证', 'Verify'],
};

/**
 * components/catalog/ProcedureTemplateView (S11 GO5d-2): a Procedure's steps on its catalog page,
 * read as the template a goal's plan is made from (`lib/procedure-template`) — whether it can make
 * one at all, and for each step what it becomes: a `worker` step's place in the plan, what it waits
 * for, where its inputs come from, its output contract and attempts; an `operation` step's action, the
 * version of it this Procedure was published with and its params; an `approval` step's question and who
 * answers it; a `verify` step's check, the platform's or the requester's. Then the parameters a goal made from it asks for. The steps as
 * JSON stay one click away.
 *
 * UX acceptance of #722: a draft is not yet a template (publishing checks it), so it says so, and
 * a binding the page can already tell is wrong is marked where it is read; a Procedure that makes
 * no plan shows no place in one.
 */
export function ProcedureTemplateView({
  http,
  status,
  steps: rawSteps,
  parameters: rawParameters,
  operations,
  inUseVersion,
}: {
  readonly http: CapabilityCaller;
  /** The version's status: a draft is only checked as a template when it is published. */
  readonly status: string;
  readonly steps: readonly unknown[];
  readonly parameters: unknown;
  /** GO19b: what each of its actions was published with, as `list_procedures` tells of a published
   *  version that has any. */
  readonly operations?: ProcedureOperations;
  /** On a draft, the family's published version in use, if any (UX acceptance of #764, P3-2): a
   *  draft binding problem is then fixed as that version's next one, not by copying the draft into
   *  a new Procedure. */
  readonly inUseVersion?: number;
}) {
  const t = useT();
  const steps = parsedProcedureSteps(rawSteps);
  const noPlan = procedureNoPlanReason(steps, operations);
  const places: ReadonlyMap<number, ProcedurePlanPlace> =
    noPlan === null ? procedurePlanPlaces(steps) : new Map();
  const workers = procedureWorkersByKey(steps, places);
  const parameters = parsedProcedureParameters(rawParameters);
  const issueOf = (binding: ProcedureBinding, place: ProcedurePlanPlace) =>
    procedureBindingIssue(binding, place, workers, parameters, t);
  const hasIssue = [...places].some(([index, place]) => {
    const step = steps[index];
    return (
      (step?.kind === 'worker' || step?.kind === 'operation') &&
      (step.bindings ?? []).some((b) => issueOf(b, place) !== null)
    );
  });
  const acts = noPlan === null && procedureActions(steps).length > 0;
  const unheld = procedureUnheldSteps(steps, places);
  const draft = status === 'draft';
  const holdsOnly = procedureHoldsOnlyText(steps, t);
  return (
    <div className="stack-s procedure-template" data-testid="procedure-template">
      <span className="section-title">{t('步骤', 'Steps')}</span>
      {noPlan !== null ? (
        <Notice testId="procedure-template-manual">
          {procedureNoPlanText(noPlan, t)}{' '}
          {t('它仍然可以照着手工执行。', 'It can still be followed by hand.')}
        </Notice>
      ) : (
        <span className="text-small text-3" data-testid="procedure-template-summary">
          {draft
            ? t(
                '发布后可以用这个流程生成目标（发布时平台会检查它生成的计划）：验证步骤成为目标的验收，带检查的由平台检查，其余由请求人确认；别的步骤成为计划的步骤。',
                'Once published, a goal can be made from this Procedure (publishing checks the plan it makes): its verify steps become the goal’s acceptance — the platform makes the checks they carry, and the requester confirms the rest — and its other steps the plan’s steps.',
              )
            : t(
                '可以用这个流程生成目标：验证步骤成为目标的验收，带检查的由平台检查，其余由请求人确认；别的步骤成为计划的步骤。',
                'A goal can be made from this Procedure: its verify steps become the goal’s acceptance — the platform makes the checks they carry, and the requester confirms the rest — and its other steps the plan’s steps.',
              )}
        </span>
      )}
      {acts ? (
        <span className="text-small text-3" data-testid="procedure-template-acts">
          {t(
            '动作由平台以请求人的授权发起；要不要人审批，按轮到它时门上的规则决定。',
            'The platform asks for its actions with the requester’s authority; the gate’s rules when their turn comes decide whether somebody has to approve them.',
          )}
        </span>
      ) : null}
      {unheld.length > 0 ? (
        <Notice tone="warn" testId="procedure-unheld-steps">
          <ul className="stack-s">
            {unheld.map((found) => (
              <li key={found.checkpoint}>{unheldStepsText(found, t)}</li>
            ))}
          </ul>
          {t(
            '要让检查点把关，提一个新版本，让那一步等它。',
            'To have a checkpoint hold a step back, propose a new version in which that step waits for it.',
          )}
        </Notice>
      ) : null}
      {holdsOnly !== null ? (
        <Notice tone="warn" testId="procedure-holds-only">
          {holdsOnly}
        </Notice>
      ) : null}
      {hasIssue ? (
        <Notice tone="warn" testId="procedure-template-issues">
          {draft && inUseVersion !== undefined
            ? t(
                `下面标出的绑定有问题，这个草稿发布时会被拒：请丢弃这份草稿，再在已发布的 v${inUseVersion} 上用「编辑（新版本草稿）」，在 JSON 视图里改好。`,
                `The bindings marked below have problems, so publishing this draft is refused: discard this draft, then use “Edit as new draft version” on published v${inUseVersion} and fix them in the JSON view.`,
              )
            : draft
              ? t(
                  '下面标出的绑定有问题，这个草稿发布时会被拒：请「另存为新的流程」，在 JSON 视图里改好，再丢弃这份草稿。',
                  'The bindings marked below have problems, so publishing this draft is refused: use “Save as a new Procedure”, fix them in the JSON view, then discard this draft.',
                )
              : t(
                  '下面标出的绑定有问题，用这个流程生成目标会被拒。',
                  'The bindings marked below have problems, so making a goal from this Procedure is refused.',
                )}
        </Notice>
      ) : null}
      <ol className="stack-s">
        {steps.map((step, index) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are an ordered, unkeyed list.
            key={index}
            className="card card-padded stack-s"
            data-testid="procedure-template-step"
          >
            {step ? (
              <StepBody
                http={http}
                step={step}
                index={index}
                place={places.get(index) ?? null}
                pin={pinOf(operations, index)}
                issueOf={issueOf}
                t={t}
              />
            ) : (
              <>
                <span className="tag">{index + 1}</span>
                <pre className="code-block">{prettyJsonVisible(rawSteps[index])}</pre>
              </>
            )}
          </li>
        ))}
      </ol>
      {parameters ? (
        <div className="stack-s" data-testid="procedure-template-parameters">
          <span className="section-title">{t('启动参数', 'Parameters')}</span>
          <span className="text-small text-3">
            {t(
              '用这个流程生成目标时要填写这些参数；Worker 步骤的输入和动作的参数可以从中取值。',
              'A goal made from this Procedure is proposed with these parameters; the input of a Worker step and the params of an action can take values from them.',
            )}
          </span>
          <OutputContractFields schema={parameters} t={t} explain={false} />
        </div>
      ) : null}
      <details className="disclosure">
        <summary>{t('步骤原文（JSON）', 'The steps as JSON')}</summary>
        <div className="disclosure-body">
          <pre className="code-block" data-testid="procedure-detail-steps">
            {prettyJsonVisible(rawSteps)}
          </pre>
        </div>
      </details>
    </div>
  );
}

function StepBody({
  http,
  step,
  index,
  place,
  pin,
  issueOf,
  t,
}: {
  readonly http: CapabilityCaller;
  readonly step: ProcedureStep;
  readonly index: number;
  /** `null`: not a step of a plan (a `verify` step, or the Procedure makes none). */
  readonly place: ProcedurePlanPlace | null;
  /** What an `operation` step was published with, when that is known. */
  readonly pin: ReturnType<typeof pinOf>;
  readonly issueOf: (binding: ProcedureBinding, place: ProcedurePlanPlace) => string | null;
  readonly t: Translate;
}) {
  const [zh, en] = KIND_LABEL[step.kind];
  return (
    <>
      <span className="row-wrap">
        <span className="tag">{index + 1}</span>
        <strong>{t(zh, en)}</strong>
        {step.kind === 'worker' ? (
          <>
            <RefChip kind="workerDefinition" id={step.definitionId} http={http} size="s" />
            <span className="text-3 text-small">v{step.version}</span>
          </>
        ) : step.kind === 'operation' ? (
          <>
            <RefChip kind="gatekeeper" id={step.gatekeeperId} http={http} size="s" />
            <span className="mono text-small">{actionKindTagText(step.operationName)}</span>
          </>
        ) : null}
        {place ? (
          <span className="text-small text-3" data-testid="procedure-template-step-key">
            {t('计划里的步骤名', 'In the plan:')} <span className="mono">{place.key}</span>
          </span>
        ) : null}
      </span>
      {step.description ? (
        <span className={step.kind === 'approval' ? 'pre-wrap' : undefined}>
          {step.description}
        </span>
      ) : null}
      {step.kind !== 'verify' && place ? (
        <ul className="stack-s text-small" data-testid="procedure-template-step-lines">
          <li>{procedureDependencySentence(place, t)}</li>
          {step.kind === 'approval' ? <DeciderLine http={http} step={step} t={t} /> : null}
          {step.kind === 'operation' ? (
            <ActionLine http={http} step={step} pin={pin} t={t} />
          ) : null}
          {(step.kind === 'approval' ? [] : (step.bindings ?? [])).map((binding) => {
            const issue = issueOf(binding, place);
            return (
              <li key={`${binding.from}:${binding.to}`} className="stack-s">
                <span data-testid="procedure-template-binding">
                  {procedureBindingSentence(
                    binding,
                    step.kind === 'operation' ? 'params' : 'input',
                    t,
                  )}
                </span>
                {issue ? (
                  <span className="text-warn" data-testid="procedure-template-binding-issue">
                    {issue}
                  </span>
                ) : null}
              </li>
            );
          })}
          {step.kind !== 'approval' && step.maxAttempts !== undefined ? (
            <li>{t(`最多尝试 ${step.maxAttempts} 次`, `At most ${step.maxAttempts} attempts`)}</li>
          ) : null}
          {step.kind === 'worker' && step.deliverable !== undefined ? (
            <li data-testid="procedure-template-deliverable">
              {t(
                `它输出里的 ${visibleText(step.deliverable.field)} 是目标的交付物`,
                `${visibleText(step.deliverable.field)} of its output is the goal’s deliverable`,
              )}
            </li>
          ) : null}
        </ul>
      ) : null}
      {step.kind === 'worker' && step.input !== undefined ? (
        <details className="disclosure">
          <summary>{t('写定的输入', 'Its fixed input')}</summary>
          <div className="disclosure-body">
            <pre className="code-block">{prettyJsonVisible(step.input)}</pre>
          </div>
        </details>
      ) : null}
      {step.kind === 'operation' && Object.keys(step.params ?? {}).length > 0 ? (
        <details className="disclosure" data-testid="procedure-template-params">
          <summary>{t('写定的参数', 'Its fixed params')}</summary>
          <div className="disclosure-body">
            <pre className="code-block">{prettyJsonVisible(step.params)}</pre>
          </div>
        </details>
      ) : null}
      {step.kind === 'worker' && step.outputSchema !== undefined ? (
        <details className="disclosure" data-testid="procedure-template-output-contract">
          <summary>{t('输出约定', 'Output contract')}</summary>
          <div className="disclosure-body stack-s">
            <OutputContractExplanation t={t} />
            <OutputContractFields schema={step.outputSchema} t={t} explain={false} />
          </div>
        </details>
      ) : null}
      {step.kind === 'verify' ? (
        step.check ? (
          <VerifyCheckLine http={http} check={step.check} t={t} />
        ) : (
          <span className="text-small text-3" data-testid="procedure-template-confirm">
            {t('在目标里由请求人确认这一条。', 'In a goal, the requester confirms this.')}
          </span>
        )
      ) : null}
    </>
  );
}

/** Who answers a checkpoint and how long it waits. */
function DeciderLine({
  http,
  step,
  t,
}: {
  readonly http: CapabilityCaller;
  readonly step: ProcedureApprovalStep;
  readonly t: Translate;
}) {
  const gateNames = useGatekeeperNames(http);
  const who = planApproverPhrase(step.approver ?? { kind: 'requester' }, gateNames, t);
  const wait = planWaitText(step, t);
  return (
    <li data-testid="procedure-template-decider">
      {t(
        `由${who}决定，最多等 ${wait}；不批准任何动作`,
        `Decided by ${who}, within ${wait}; it approves no action`,
      )}
    </li>
  );
}

/** What an action step calls: how far its effect reaches, the version this Procedure was published
 *  with — a goal made from it calls that definition or none — and whether it is called with nothing. */
function ActionLine({
  http,
  step,
  pin,
  t,
}: {
  readonly http: CapabilityCaller;
  readonly step: ProcedureOperationStep;
  readonly pin: ReturnType<typeof pinOf>;
  readonly t: Translate;
}) {
  const { state } = useGateOperations(http, { gatekeeperId: step.gatekeeperId });
  const published =
    state.status === 'ready'
      ? state.choices.find((choice) => choice.name === step.operationName)
      : undefined;
  const reach = published?.blastRadius ? BLAST_RADIUS_TONES[published.blastRadius].label : null;
  const now = published?.version ?? null;
  return (
    <>
      {reach === null ? null : (
        <li data-testid="procedure-template-action-reach">
          {typeof reach === 'string' ? reach : t(reach.zh, reach.en)}
        </li>
      )}
      {pin === undefined ? null : (
        <li data-testid="procedure-template-action-version">
          {t(
            `流程发布时，这个动作是 v${pin.operationVersion} 版`,
            `Published with v${pin.operationVersion} of this action`,
          )}
          {now !== null && now !== pin.operationVersion
            ? t(
                `，现在发布的是 v${now}：如果动作的定义变了，要先发布这个流程的新版本，才能再用它生成目标`,
                `; v${now} is published now: if the action’s definition changed, this Procedure needs a new version before a goal can be made from it again`,
              )
            : null}
        </li>
      )}
      {withoutParams(step) ? (
        <li data-testid="procedure-template-action-bare">
          {t('不带参数执行', 'Runs without params')}
        </li>
      ) : null}
    </>
  );
}

/** A verify step's check — its own component, so the gate directory is read only when one is. */
function VerifyCheckLine({
  http,
  check,
  t,
}: {
  readonly http: CapabilityCaller;
  readonly check: NonNullable<ProcedureVerifyStep['check']>;
  readonly t: Translate;
}) {
  const gateNames = useGatekeeperNames(http);
  const objectNames = useObjectLabels(
    http,
    check.kind === 'fact_predicate' ? factCheckObjectIds(check.fact) : [],
  );
  const intent = checkIntent(check);
  return (
    <>
      <span className="text-small" data-testid="procedure-template-check">
        <span className="text-3">
          {t('在目标里由平台检查：', 'In a goal, the platform checks: ')}
        </span>
        {planCheckSentence(check, gateNames, t, objectNames)}
      </span>
      {/* RS2: an absence check says what it asks of the time before the work in its own sentence. */}
      {intent !== null && isIntentCheck(check) ? (
        <span className="row-wrap text-small text-3" data-testid="procedure-template-check-intent">
          <CheckIntentTag intent={intent} />
          {checkIntentMeaning(intent, t)}
        </span>
      ) : null}
    </>
  );
}
