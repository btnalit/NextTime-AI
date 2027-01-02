import { DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS, type StepRunWire } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import { shortId } from '../../lib/format.js';
import {
  CHECKPOINT_WAIT_CHOICES,
  type CheckpointDecider,
  type CheckpointDraft,
} from '../../lib/goal-checkpoint-draft.js';
import { durationText } from '../../lib/goals.js';
import { useT } from '../../lib/i18n.js';
import { useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { Field } from '../kit/field.js';
import { Select } from '../kit/select.js';
import { Textarea } from '../kit/textarea.js';

/**
 * components/goals/CheckpointFields (GO19a-2): a checkpoint in the plan editor — the question as
 * text, who answers it and how long it waits picked. The reader is the goal's requester, the only
 * one who revises its plan.
 */
export function CheckpointFields({
  id,
  checkpoint,
  run,
  http,
  promptError,
  approverError,
  onChange,
}: {
  readonly id: string;
  readonly checkpoint: CheckpointDraft;
  readonly run: StepRunWire | undefined;
  readonly http: CapabilityCaller;
  readonly promptError: string | null;
  readonly approverError: string | null;
  readonly onChange: (checkpoint: CheckpointDraft) => void;
}) {
  const t = useT();
  const gates = useGatekeeperDirectory(http).rows ?? [];
  const patch = (next: Partial<CheckpointDraft>) => onChange({ ...checkpoint, ...next });
  const byGate = checkpoint.approver === 'gate';
  const asked =
    run?.status === 'waiting'
      ? t(
          '它正在等人决定。改动它的任何一项，现在的问题会撤回，目标继续后按新的重新问。',
          'It is waiting for a decision. Change anything in it and what it asks now is withdrawn; it is asked again as changed once the goal goes on.',
        )
      : run?.status === 'failed'
        ? t(
            '它上次没有通过。改动它的任何一项，目标继续后会按新的重新问；不改，就要在目标页点「再问一次」。',
            'It did not pass last time. Change anything in it and it is asked again as changed once the goal goes on; left as it is, press “Ask again” on the goal page.',
          )
        : null;
  return (
    <>
      {asked === null ? null : (
        <span className="text-3 text-small" data-testid="goal-plan-checkpoint-asked">
          {asked}
        </span>
      )}
      <Field
        id={`${id}-prompt`}
        label={t('要问什么', 'What is asked')}
        required
        hint={
          byGate
            ? t(
                '决定的人不一定看得到前面步骤的结果，要对方判断的内容请写进问题里。不要写凭据的值。',
                'Whoever decides may not see what the steps before it reported: write what they have to judge into the question. Never a credential’s value.',
              )
            : t(
                '你在目标页上回答，前面步骤的结果也在那里。不要写凭据的值。',
                'You answer it on the goal page, where the results of the steps before it are too. Never write a credential’s value.',
              )
        }
        error={promptError}
      >
        <Textarea
          id={`${id}-prompt`}
          aria-label={t('要问什么', 'What is asked')}
          value={checkpoint.prompt}
          onChange={(event) => patch({ prompt: event.target.value })}
          minRows={2}
          maxRows={10}
          invalid={promptError !== null}
          data-testid="goal-plan-checkpoint-prompt"
        />
      </Field>
      <CheckpointDeciderFields
        id={id}
        testPrefix="goal-plan-checkpoint"
        decider={checkpoint}
        gates={gates}
        error={approverError}
        onChange={patch}
      />
    </>
  );
}

/**
 * Who decides a checkpoint and how long it waits — of a goal's plan, which its requester writes
 * (「我自己」), or of a Procedure (`template`), from which anybody may propose a goal (「请求人」).
 */
export function CheckpointDeciderFields({
  id,
  testPrefix,
  decider,
  gates,
  error,
  template = false,
  busy = false,
  onChange,
}: {
  readonly id: string;
  /** Where the test ids start (`goal-plan-checkpoint-gate`, …). */
  readonly testPrefix: string;
  readonly decider: CheckpointDecider;
  readonly gates: readonly { readonly id: string; readonly name: string }[];
  readonly error: string | null;
  readonly template?: boolean;
  readonly busy?: boolean;
  readonly onChange: (patch: Partial<CheckpointDecider>) => void;
}) {
  const t = useT();
  const byGate = decider.approver === 'gate';
  const { gatekeeperId, timeoutSeconds } = decider;
  const waits = [...CHECKPOINT_WAIT_CHOICES];
  if (timeoutSeconds !== '' && !waits.includes(Number(timeoutSeconds))) {
    waits.push(Number(timeoutSeconds));
    waits.sort((a, b) => a - b);
  }
  return (
    <>
      <fieldset className="stack-s fieldset-box" data-testid={`${testPrefix}-approver`}>
        <legend className="text-small">{t('谁来决定', 'Who decides')}</legend>
        <label className="goal-plan-choice text-small">
          <input
            type="radio"
            name={`${id}-approver`}
            checked={!byGate}
            disabled={busy}
            onChange={() => onChange({ approver: 'requester' })}
          />
          <span>
            {template
              ? t('目标的请求人', 'The goal’s requester')
              : t('我自己（目标的请求人）', 'I do (the goal’s requester)')}
          </span>
        </label>
        <label className="goal-plan-choice text-small">
          <input
            type="radio"
            name={`${id}-approver`}
            checked={byGate}
            disabled={busy}
            onChange={() => onChange({ approver: 'gate' })}
            data-testid={`${testPrefix}-by-gate`}
          />
          <span>
            {t('能审批某道门上动作的人', 'Whoever may approve actions on one of the gates')}
          </span>
        </label>
        {byGate ? (
          <>
            <Field id={`${id}-gate`} label={t('哪道门', 'Which gate')} required error={error}>
              <Select
                id={`${id}-gate`}
                aria-label={t('哪道门', 'Which gate')}
                className="select-fit"
                value={gatekeeperId}
                disabled={busy}
                onChange={(event) => onChange({ gatekeeperId: event.target.value })}
                invalid={error !== null}
                data-testid={`${testPrefix}-gate`}
              >
                <option value="">{t('选一道门…', 'Choose a gate…')}</option>
                {gatekeeperId !== '' && !gates.some((gate) => gate.id === gatekeeperId) ? (
                  <option value={gatekeeperId}>{shortId(gatekeeperId)}</option>
                ) : null}
                {gates.map((gate) => (
                  <option key={gate.id} value={gate.id}>
                    {gate.name}
                  </option>
                ))}
              </Select>
            </Field>
            <label className="goal-plan-choice text-small">
              <input
                type="checkbox"
                checked={decider.requesterMayDecide}
                disabled={busy}
                onChange={(event) => onChange({ requesterMayDecide: event.target.checked })}
                data-testid={`${testPrefix}-requester-too`}
              />
              <span>
                {template
                  ? t(
                      '请求人也能审批这道门的动作时，可以由请求人决定（不勾选就必须是别人）',
                      'The requester may decide it too when they may approve actions on that gate (unticked, it has to be someone else)',
                    )
                  : t(
                      '我也能审批这道门的动作时，可以由我决定（不勾选就必须是别人）',
                      'I may decide it too when I may approve actions on that gate (unticked, it has to be someone else)',
                    )}
              </span>
            </label>
          </>
        ) : null}
      </fieldset>
      <Field
        id={`${id}-wait`}
        label={t('最多等多久', 'Waits at most')}
        hint={t(
          '等待也算目标的用时。到期没有人决定，按不同意处理，目标暂停。',
          'Waiting counts against the goal’s wall clock. With no answer in time it does not pass, and the goal pauses.',
        )}
      >
        <Select
          id={`${id}-wait`}
          aria-label={t('最多等多久', 'Waits at most')}
          className="select-fit"
          value={timeoutSeconds}
          disabled={busy}
          onChange={(event) => onChange({ timeoutSeconds: event.target.value })}
          data-testid={`${testPrefix}-wait`}
        >
          <option value="">
            {t(
              `默认（${durationText(DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS, t)}）`,
              `Default (${durationText(DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS, t)})`,
            )}
          </option>
          {waits.map((seconds) => (
            <option key={seconds} value={String(seconds)}>
              {durationText(seconds, t)}
            </option>
          ))}
        </Select>
      </Field>
    </>
  );
}
