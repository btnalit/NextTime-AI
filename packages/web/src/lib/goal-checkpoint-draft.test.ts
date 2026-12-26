import type { ApprovalPlanStep, GoalDetailWire, PlanStep } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { stepApproval } from '../components/checkpoints/checkpoint-fixtures.test-helpers.js';
import {
  GATE_ID,
  WORKER_ID,
  goalDetail,
  stepRun,
} from '../components/goals/goal-fixtures.test-helpers.js';
import type { CheckpointDraft } from './goal-checkpoint-draft.js';
import {
  type PlanDraft,
  checkpointWait,
  draftFromDetail,
  draftProblems,
  emptyCheckpoint,
  fieldOfProblem,
  fieldOfRefusal,
  planOf,
  reviewCheckDraft,
  supersededLiveSteps,
  wallClockShort,
  withdrawnCheckpoints,
} from './goal-plan-draft.js';
import { planDiff } from './goals.js';
import type { Translate } from './i18n.js';

const zh: Translate = (zhText) => zhText;
const HOUR = 3600;

const worker = (key: string, dependsOn?: string[]): PlanStep => ({
  key,
  worker: { definitionId: WORKER_ID, version: 2 },
  ...(dependsOn ? { dependsOn } : {}),
});
const GO: ApprovalPlanStep = {
  key: 'go',
  kind: 'approval',
  prompt: '新证书对吗？',
  approver: { kind: 'gate', gatekeeperId: GATE_ID },
  timeoutSeconds: 4 * HOUR,
  dependsOn: ['fetch'],
};

const paused = (
  steps: PlanStep[] = [worker('fetch'), GO, worker('apply', ['go'])],
  overrides: Partial<GoalDetailWire> = {},
) => {
  const base = goalDetail();
  return goalDetail({
    status: 'paused',
    pauseReason: 'requested',
    confirmedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    planRevision: { ...base.planRevision, plan: { steps } },
    steps: [stepRun({ status: 'succeeded' })],
    ...overrides,
  });
};

const asked = (status: 'waiting' | 'failed' | 'succeeded') =>
  stepRun({ id: 'sr-go', stepKey: 'go', kind: 'approval', status });

/** `draft` with the checkpoint `go` changed. */
const ask = (
  draft: PlanDraft,
  patch: Partial<CheckpointDraft>,
  dependsOn?: string[],
): PlanDraft => ({
  ...draft,
  steps: draft.steps.map((step) =>
    step.key === 'go' && step.checkpoint !== null
      ? {
          ...step,
          checkpoint: { ...step.checkpoint, ...patch },
          dependsOn: dependsOn ?? step.dependsOn,
        }
      : step,
  ),
});
const goOf = (draft: PlanDraft) => planOf(draft)?.steps.find((step) => step.key === 'go');
const problemsOf = (draft: PlanDraft, detail: GoalDetailWire) => [
  ...draftProblems(draft, detail, zh).entries(),
];

describe('a checkpoint in the plan editor (GO19a-2)', () => {
  it('left alone it is the plan’s own; changed, what is sent says only what was picked', () => {
    const detail = paused();
    const draft = draftFromDetail(detail);
    expect(goOf(draft)).toBe(GO);
    expect(planDiff(detail.planRevision.plan, planOf(draft) ?? { steps: [] })).toMatchObject({
      added: [],
      removed: [],
      changed: [],
    });
    expect(problemsOf(draft, detail)).toEqual([]);

    expect(goOf(ask(draft, { prompt: '能换吗？', requesterMayDecide: true }))).toEqual({
      ...GO,
      prompt: '能换吗？',
      approver: { kind: 'gate', gatekeeperId: GATE_ID, requesterMayDecide: true },
    });
    // The requester instead, for the platform's default time, after nothing.
    expect(goOf(ask(draft, { approver: 'requester', timeoutSeconds: '' }, []))).toEqual({
      key: 'go',
      kind: 'approval',
      prompt: GO.prompt,
      approver: { kind: 'requester' },
    });
    // Picked and picked back: the plan's own again.
    const back = ask(ask(draft, { approver: 'requester' }), { approver: 'gate' });
    expect(goOf(back)).toBe(GO);
  });

  it('a new one has a key no step has, is asked of the requester, and must say what it asks', () => {
    const detail = paused([worker('fetch'), { ...GO, key: 'checkpoint' }]);
    const draft = draftFromDetail(detail);
    const added = emptyCheckpoint(draft);
    expect(added.key).toBe('checkpoint-2');
    const next = { ...draft, steps: [...draft.steps, added] };
    expect(problemsOf(next, detail)).toEqual([
      [`step:${added.uid}:checkpoint.prompt`, '写上要问什么。'],
    ]);
    expect(planOf(next)?.steps.at(-1)).toEqual({
      key: 'checkpoint-2',
      kind: 'approval',
      prompt: '',
      approver: { kind: 'requester' },
    });
  });

  it('holds back what the kernel would refuse, each on its field', () => {
    const detail = paused();
    const draft = draftFromDetail(detail);
    const uid = draft.steps.find((step) => step.key === 'go')?.uid;
    expect(problemsOf(ask(draft, { gatekeeperId: '' }), detail)).toEqual([
      [`step:${uid}:checkpoint.approver`, '选一道门。'],
    ]);
    expect(problemsOf(ask(draft, { prompt: 'x'.repeat(2001) }), detail)).toEqual([
      [`step:${uid}:checkpoint.prompt`, '最多 2000 个字符。'],
    ]);
    // Asked of the requester, the gate no longer matters.
    expect(problemsOf(ask(draft, { approver: 'requester', gatekeeperId: '' }), detail)).toEqual([]);
    // What the kernel refuses all the same lands on the field its words are about.
    expect(
      fieldOfProblem(
        'step "go": the prompt looks like it carries a credential (1 suspected)',
        draft,
      ),
    ).toBe(`step:${uid}:checkpoint.prompt`);
    expect(fieldOfProblem('step "go": approver: Gatekeeper x is not enabled', draft)).toBe(
      `step:${uid}:checkpoint.approver`,
    );
    expect(fieldOfRefusal('plan.steps.1.prompt', draft)).toBe(`step:${uid}:checkpoint.prompt`);
    expect(fieldOfRefusal('plan.steps.1.approver.gatekeeperId', draft)).toBe(
      `step:${uid}:checkpoint.approver`,
    );
    expect(fieldOfRefusal('plan.steps.1.dependsOn', draft)).toBe(`step:${uid}`);
  });

  it('a question holding what a read only showed goes back as it was, or is written anew', () => {
    const detail = paused([worker('fetch'), { ...GO, prompt: 'a\\u{200B}b 对吗？' }]);
    const draft = draftFromDetail(detail);
    expect(problemsOf(draft, detail)).toEqual([]);
    // Changed anywhere, the whole checkpoint is one call written anew.
    const [problem] = problemsOf(ask(draft, { timeoutSeconds: '' }), detail);
    expect(problem?.[0]).toMatch(/:checkpoint\.prompt$/);
    expect(problem?.[1]).toContain('看不见的字符');
  });

  it('gives a review nothing to score', () => {
    const draft = draftFromDetail(paused([worker('fetch'), GO]));
    expect(reviewCheckDraft(draft).review?.subjects).toEqual(['fetch']);
  });

  it('removed or changed while it waits, what it asks is withdrawn, with nothing to choose', () => {
    const detail = paused(undefined, {
      steps: [stepRun({ status: 'succeeded' }), asked('waiting')],
    });
    const draft = draftFromDetail(detail);
    expect(withdrawnCheckpoints(draft, detail)).toEqual([]);
    const changed = ask(draft, { prompt: '能换吗？' });
    expect(withdrawnCheckpoints(changed, detail)).toEqual(['go']);
    expect(supersededLiveSteps(changed, detail)).toEqual([]);
  });

  it('adds up the waits one after another, but not one that has its answer, and raises the limit by them', () => {
    const second: ApprovalPlanStep = { ...GO, key: 'go-2', dependsOn: ['apply'] };
    const beside: ApprovalPlanStep = { ...GO, key: 'beside', timeoutSeconds: HOUR };
    const steps = [worker('fetch'), GO, beside, worker('apply', ['go', 'beside']), second];
    const detail = paused(steps);
    const draft = {
      ...draftFromDetail(detail),
      budget: { ...draftFromDetail(detail).budget, maxWallClockMinutes: '120' },
    };
    expect(checkpointWait(draft, detail)).toBe(8 * HOUR);
    expect(wallClockShort(draft, 8 * HOUR, 0)).toEqual({
      left: 2 * HOUR,
      raised: { maxWallClockMinutes: '600' },
    });
    const raised = { ...draft, budget: { ...draft.budget, maxWallClockMinutes: '600' } };
    expect(wallClockShort(raised, 8 * HOUR, 0)).toBeNull();
    const answered = paused(steps, {
      steps: [stepRun({ status: 'succeeded' }), asked('succeeded')],
    });
    expect(checkpointWait(draftFromDetail(answered), answered)).toBe(5 * HOUR);
  });

  it('counts one that waits already for what it has left, unless the draft asks it afresh', () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    const second: ApprovalPlanStep = { ...GO, key: 'go-2', dependsOn: ['apply'] };
    const detail = paused([worker('fetch'), GO, worker('apply', ['go']), second], {
      steps: [
        stepRun({ status: 'succeeded' }),
        { ...asked('waiting'), approval: stepApproval({ expiresAt: '2026-12-26T13:00:00Z' }) },
      ],
    });
    const draft = draftFromDetail(detail);
    expect(checkpointWait(draft, detail, now)).toBe(5 * HOUR);
    expect(checkpointWait(ask(draft, { prompt: '能换吗？' }), detail, now)).toBe(8 * HOUR);
    // Past its time, before the kernel has closed it.
    expect(checkpointWait(draft, detail, now + 2 * HOUR * 1000)).toBe(4 * HOUR);
  });

  it('holds the waits against what the goal has left of its time', () => {
    const base = draftFromDetail(paused());
    const day = { ...base, budget: { ...base.budget, maxWallClockMinutes: '1440' } };
    // Four hours fit in a day, not in the last three of it.
    expect(wallClockShort(day, 4 * HOUR, 19 * HOUR)).toBeNull();
    expect(wallClockShort(day, 4 * HOUR, 21 * HOUR)).toEqual({
      left: 3 * HOUR,
      raised: { maxWallClockMinutes: String(28 * 60) },
    });
    // Nothing left: the wait, and an hour for the steps.
    expect(wallClockShort(day, 4 * HOUR, 30 * HOUR + 5)).toEqual({
      left: 0,
      raised: { maxWallClockMinutes: String(35 * 60 + 1) },
    });
  });
});
