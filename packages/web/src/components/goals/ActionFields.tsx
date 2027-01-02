import type { StepRunWire } from '@nexttime/shared';
import type { ReactNode } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type ActionDraft, type ActionField, actionRan } from '../../lib/goal-action-draft.js';
import { releasableActions } from '../../lib/goal-plan-draft.js';
import { bindingSentence } from '../../lib/goals.js';
import { useT } from '../../lib/i18n.js';
import type { ParamProblem } from '../../lib/operation-params.js';
import { useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { OperationParamsField } from '../catalog/OperationParamsField.js';
import { OperationStepFields } from '../catalog/OperationStepFields.js';
import { Button } from '../kit/button.js';
import { Notice } from '../kit/notice.js';

/**
 * components/goals/ActionFields (GO19b): an action in the plan editor — one call the platform makes
 * itself when the plan gets there. The gate and the action are picked from what is published, the
 * params filled in one by one. Whether somebody has to approve it is the gate's rules to say when it
 * is asked for, never this form's.
 */
export function ActionFields({
  id,
  action,
  isNew,
  changed,
  run,
  replaced,
  http,
  paramsNote,
  errorOf,
  paramProblems,
  onChange,
  onParamProblems,
}: {
  readonly id: string;
  readonly action: ActionDraft;
  readonly isNew: boolean;
  /** Whether the step is not as the plan has it. */
  readonly changed: boolean;
  readonly run: StepRunWire | undefined;
  /** Whether the action was published in another definition since the plan was made. */
  readonly replaced: boolean;
  readonly http: CapabilityCaller;
  /** What a read masked in the params, while they are as read. */
  readonly paramsNote: string | null;
  readonly errorOf: (field: ActionField) => string | null;
  readonly paramProblems: Readonly<Record<string, ParamProblem>>;
  readonly onChange: (action: ActionDraft) => void;
  readonly onParamProblems: (problems: Readonly<Record<string, ParamProblem>>) => void;
}) {
  const t = useT();
  const gates = useGatekeeperDirectory(http).rows;
  const patch = (next: Partial<ActionDraft>) => onChange({ ...action, ...next });
  const ran = actionRan(run);
  const taken = new Set(action.bindings.map((binding) => binding.to.split(/[.[]/)[0]));
  const definitionError = errorOf('definition');
  const paramsError = errorOf('params');
  return (
    <>
      {isNew ? null : ran !== null ? (
        <Notice tone="warn" testId="goal-plan-action-ran">
          {ran === 'ran'
            ? t(
                '它的动作已经执行过一次。改动这一步的任何一项，它就是一个新的动作，轮到它时会再执行一次。',
                'Its action ran once already. Change anything in this step and it is another action, which runs again when the plan gets there.',
              )
            : t(
                '它的动作可能已经执行过，还没有确定的结果。改动这一步的任何一项，它就是一个新的动作，轮到它时会再执行一次：先到目标系统上看一看。',
                'Its action may have run already; its outcome is not known. Change anything in this step and it is another action, which runs again when the plan gets there: look at the target system first.',
              )}
        </Notice>
      ) : releasableActions(run).length > 0 ? (
        <span className="text-3 text-small" data-testid="goal-plan-step-restart">
          {t(
            '它的动作已经发起，还没执行。改动这一步的任何一项，它就是一个新的动作：已经发起的那个按你在下面选的处理，目标继续后按新的重新发起。',
            'Its action was asked for and has not run yet. Change anything in this step and it is another action: the one asked for is dealt with as you choose below, and it is asked for anew once the goal goes on.',
          )}
        </span>
      ) : null}
      {replaced || definitionError !== null || action.latest ? (
        <div className="stack-s" data-testid="goal-plan-action-replaced">
          {definitionError === null ? (
            <span className="text-small">
              {t(
                '这个动作的定义在计划定下之后换过，照原来的定义不会执行。',
                'The definition of this action was replaced after the plan was made; by the old one it does not run.',
              )}
            </span>
          ) : (
            <p className="field-error" role="alert">
              {definitionError}
            </p>
          )}
          <label className="goal-plan-choice text-small">
            <input
              type="checkbox"
              checked={action.latest}
              onChange={(event) => patch({ latest: event.target.checked })}
              data-testid="goal-plan-action-latest"
            />
            <span>
              {t(
                '改用现在发布的定义（参数对照下面的再看一遍）',
                'Use the definition published now (look through the params below again)',
              )}
            </span>
          </label>
        </div>
      ) : null}
      <OperationStepFields
        http={http}
        prefix={id}
        testPrefix="goal-plan-action"
        gatekeeperId={action.gatekeeperId}
        operationName={action.operationName}
        gatekeepers={gates}
        busy={false}
        gateError={errorOf('gate')}
        operationError={errorOf('operation')}
        inPlan
        // Nothing to fill in before there is an action to call.
        renderParams={(params) =>
          action.operationName === '' ? null : (
            <OperationParamsField
              // The fields start from the JSON once: again for another action, and once its params
              // are known.
              key={`${action.gatekeeperId}\u0000${action.operationName}\u0000${params !== undefined}`}
              id={`${id}-params`}
              testPrefix="goal-plan-action-params"
              params={params?.map((param) =>
                taken.has(param.name) ? { ...param, required: false } : param,
              )}
              text={action.paramsText}
              hint={paramsHint(paramsNote, t)}
              errors={[
                ...(paramsError === null ? [] : [{ path: '', message: paramsError }]),
                ...(changed
                  ? Object.keys(paramProblems).map((path) => ({ path, message: '' }))
                  : []),
              ]}
              busy={false}
              onChange={(paramsText) => patch({ paramsText })}
              onProblems={onParamProblems}
            />
          )
        }
        onChange={patch}
      />
      {action.bindings.length > 0 ? (
        <div className="stack-s" data-testid="goal-plan-action-bindings">
          <span className="text-small">
            {t(
              '这些参数在执行时才从前面步骤的结果里取：',
              'These params are taken from what earlier steps find, when it runs:',
            )}
          </span>
          {action.bindings.map((binding, index) => (
            <div
              key={`${binding.to}-${binding.from}-${binding.path}`}
              className="row-wrap text-small"
            >
              <span className="wrap-anywhere">{bindingSentence(binding, t)}</span>
              <Button
                variant="ghost"
                size="s"
                aria-label={t(`${binding.to} 不再从结果里取`, `Stop taking ${binding.to}`)}
                onClick={() =>
                  patch({ bindings: action.bindings.filter((_, other) => other !== index) })
                }
                data-testid="goal-plan-action-binding-drop"
              >
                {t('改为自己填', 'Fill it in instead')}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <span className="text-3 text-small">
        {t(
          '轮到它时平台以你的授权发起；要不要人审批，按那时门上的规则决定。',
          'The platform asks for it with your authority when the plan gets there; the gate’s rules at that time decide whether somebody has to approve it.',
        )}
      </span>
    </>
  );
}

function paramsHint(note: string | null, t: ReturnType<typeof useT>): ReactNode {
  return [
    t(
      '不要写凭据的值：门用它自己配置的凭证。',
      'Never a credential’s value: the gate uses the credentials configured on it.',
    ),
    note,
  ]
    .filter((part) => part !== null)
    .join(' ');
}
