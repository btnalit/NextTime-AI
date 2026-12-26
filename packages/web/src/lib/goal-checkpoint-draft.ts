import {
  type ApprovalPlanStep,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  MAX_ACCEPTANCE_PROMPT_CHARS,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/goal-checkpoint-draft (GO19a-2, docs/procedure-steps-in-goals-design-2026-12-22.md §7.1): a
 * checkpoint of a plan as the plan editor holds it (`lib/goal-plan-draft.ts`, `StepDraft`) — the
 * question is typed; who answers it and how long it waits are picked.
 */
export interface CheckpointDraft {
  readonly prompt: string;
  readonly approver: 'requester' | 'gate';
  /** The gate whose approvers decide; `''` until one is picked. Kept while the requester is picked
   *  instead, so going back finds it. */
  readonly gatekeeperId: string;
  /** Whether the requester is among those approvers. */
  readonly requesterMayDecide: boolean;
  /** Seconds, as the select holds them; `''`: the platform's default. */
  readonly timeoutSeconds: string;
}

export type CheckpointField = 'prompt' | 'approver';

export const EMPTY_CHECKPOINT_DRAFT: CheckpointDraft = {
  prompt: '',
  approver: 'requester',
  gatekeeperId: '',
  requesterMayDecide: false,
  timeoutSeconds: '',
};

const HOUR = 60 * 60;

/** The waits the editor offers besides the default, in seconds; a checkpoint's own is offered too. */
export const CHECKPOINT_WAIT_CHOICES: readonly number[] = [
  HOUR,
  4 * HOUR,
  8 * HOUR,
  48 * HOUR,
  72 * HOUR,
  7 * 24 * HOUR,
].filter((seconds) => seconds !== DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS);

export function checkpointDraftOf(step: ApprovalPlanStep): CheckpointDraft {
  const { approver } = step;
  return {
    prompt: step.prompt,
    approver: approver.kind,
    gatekeeperId: approver.kind === 'gate' ? approver.gatekeeperId : '',
    requesterMayDecide: approver.kind === 'gate' && approver.requesterMayDecide === true,
    timeoutSeconds: step.timeoutSeconds === undefined ? '' : String(step.timeoutSeconds),
  };
}

/** The checkpoint a draft stands for. Left as the plan in force has it, it is that very object: the
 *  kernel takes a step sent as read as unchanged, and only then keeps what a read showed otherwise
 *  than it is stored. */
export function checkpointStepOf(
  step: { readonly key: string; readonly dependsOn: readonly string[] | undefined },
  draft: CheckpointDraft,
  original: ApprovalPlanStep | null,
): ApprovalPlanStep {
  if (
    original !== null &&
    step.key === original.key &&
    step.dependsOn === original.dependsOn &&
    sameDraft(draft, checkpointDraftOf(original))
  ) {
    return original;
  }
  return {
    key: step.key,
    kind: 'approval',
    prompt: draft.prompt,
    approver:
      draft.approver === 'requester'
        ? { kind: 'requester' }
        : {
            kind: 'gate',
            gatekeeperId: draft.gatekeeperId,
            ...(draft.requesterMayDecide ? { requesterMayDecide: true } : {}),
          },
    ...(draft.timeoutSeconds === '' ? {} : { timeoutSeconds: Number(draft.timeoutSeconds) }),
    ...(step.dependsOn === undefined ? {} : { dependsOn: [...step.dependsOn] }),
  };
}

function sameDraft(a: CheckpointDraft, b: CheckpointDraft): boolean {
  if (a.prompt !== b.prompt || a.approver !== b.approver) return false;
  if (a.timeoutSeconds !== b.timeoutSeconds) return false;
  return (
    a.approver === 'requester' ||
    (a.gatekeeperId === b.gatekeeperId && a.requesterMayDecide === b.requesterMayDecide)
  );
}

/** What the kernel would certainly refuse in a checkpoint. A question that still holds what a read
 *  only showed (`[redacted]`, `\u{…}`) is `lib/goal-plan-draft`'s to say, as for every other text. */
export function checkpointProblems(
  draft: CheckpointDraft,
  t: Translate,
): ReadonlyMap<CheckpointField, string> {
  const problems = new Map<CheckpointField, string>();
  if (draft.prompt.trim() === '') {
    problems.set('prompt', t('写上要问什么。', 'Say what is asked.'));
  } else if (draft.prompt.length > MAX_ACCEPTANCE_PROMPT_CHARS) {
    problems.set(
      'prompt',
      t(
        `最多 ${MAX_ACCEPTANCE_PROMPT_CHARS} 个字符。`,
        `At most ${MAX_ACCEPTANCE_PROMPT_CHARS} characters.`,
      ),
    );
  }
  if (draft.approver === 'gate' && draft.gatekeeperId === '') {
    problems.set('approver', t('选一道门。', 'Pick a gate.'));
  }
  return problems;
}

/** The field of a checkpoint one of the kernel's plan problems is about — a path below the step
 *  (`prompt`, `approver.gatekeeperId`) or its wording (`the prompt looks like…`, `approver: …`);
 *  `null` for the step as a whole. */
export function checkpointProblemField(what: string): CheckpointField | null {
  if (/^(?:the )?prompt\b/.test(what)) return 'prompt';
  if (/^approver\b/.test(what)) return 'approver';
  return null;
}
