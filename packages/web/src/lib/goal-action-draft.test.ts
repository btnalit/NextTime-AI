import type { GoalDetailWire, OperationPlanStep, StepRunWire } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { GATE_ID, goalDetail, stepRun } from '../components/goals/goal-fixtures.test-helpers.js';
import {
  type ActionDraft,
  EMPTY_ACTION_DRAFT,
  actionDraftOf,
  actionProblemField,
  actionProblems,
  actionRan,
  actionRemovalText,
  actionStepOf,
  actsAgainText,
} from './goal-action-draft.js';
import {
  type PlanDraft,
  checkpointWait,
  draftFromDetail,
  draftProblems,
  emptyAction,
  fieldOfProblem,
  fieldOfRefusal,
  planOf,
  removalsOf,
  supersededAskedActions,
  supersededLiveSteps,
  supersededRunningActions,
} from './goal-plan-draft.js';
import type { Translate } from './i18n.js';

const zh: Translate = (zhText) => zhText;
const OTHER_GATE = '99999999-9999-4999-8999-999999999999';

/** As the plan in force has it: every part an action may have. */
const ACT: OperationPlanStep = {
  key: 'act',
  kind: 'operation',
  operation: { gatekeeperId: GATE_ID, name: 'cert.replace', digest: `sha256:${'a'.repeat(64)}` },
  params: { host: 'web-1', note: '[redacted]' },
  bindings: [{ to: 'serial', from: 'fetch', path: 'serial' }],
  dependsOn: ['fetch'],
  maxAttempts: 2,
  reconcile: { check: { gatekeeperId: GATE_ID, operation: 'cert.get' } },
};
const PLACE = { key: 'act', dependsOn: ACT.dependsOn, maxAttempts: 2 };
const stepOf = (patch: Partial<ActionDraft>, place = PLACE) =>
  actionStepOf(place, { ...actionDraftOf(ACT), ...patch }, ACT);

describe('lib/goal-action-draft (GO19b)', () => {
  it('left as read it is the very step the plan has, whatever a read masked in it', () => {
    expect(stepOf({})).toBe(ACT);
    // The same params written in another order or spacing are the same params.
    expect(stepOf({ paramsText: '{"note":"[redacted]","host":"web-1"}' })).toBe(ACT);
  });

  it('a change keeps the definition the plan names, its own checks and how its outcome is checked', () => {
    expect(stepOf({ paramsText: '{"host":"web-2"}' })).toEqual({
      ...ACT,
      params: { host: 'web-2' },
    });
    expect(stepOf({ bindings: [] })).not.toHaveProperty('bindings');
    expect(stepOf({ paramsText: '' })).not.toHaveProperty('params');
    expect(actionStepOf({ ...PLACE, maxAttempts: undefined }, actionDraftOf(ACT), ACT)).toEqual(
      expect.not.objectContaining({ maxAttempts: expect.anything() }),
    );
  });

  it('another gate or action, or the definition published now, names none: the kernel takes the one in force', () => {
    expect(stepOf({ operationName: 'cert.revoke' })?.operation).toEqual({
      gatekeeperId: GATE_ID,
      name: 'cert.revoke',
    });
    expect(stepOf({ gatekeeperId: OTHER_GATE })?.operation).toEqual({
      gatekeeperId: OTHER_GATE,
      name: 'cert.replace',
    });
    const latest = stepOf({ latest: true });
    expect(latest).toEqual({
      ...ACT,
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
    });
  });

  it('a new one holds what was picked and nothing else; unfinished, it says what is missing', () => {
    const place = { key: 'action', dependsOn: undefined, maxAttempts: undefined };
    const draft = { ...EMPTY_ACTION_DRAFT, gatekeeperId: GATE_ID, operationName: ' cert.replace ' };
    expect(actionStepOf(place, draft, null)).toEqual({
      key: 'action',
      kind: 'operation',
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
    });
    expect([...actionProblems(EMPTY_ACTION_DRAFT, zh)]).toEqual([
      ['gate', '选一道门。'],
      ['operation', '选一个动作。'],
    ]);
    for (const paramsText of ['[1]', '"web-1"', '{"host":', 'null']) {
      expect([...actionProblems({ ...draft, paramsText }, zh).keys()]).toEqual(['params']);
      expect(actionStepOf(place, { ...draft, paramsText }, null)).toBeNull();
    }
    expect(actionProblems(draft, zh).size).toBe(0);
  });

  it('puts what the kernel found on the field it is about', () => {
    const fields = {
      'operation.gatekeeperId': 'gate',
      'operation: Gatekeeper 1234 is not enabled in this workspace': 'gate',
      'operation: "cert.replace" is not published in the definition the step names': 'definition',
      'operation: "cert.look" only reads': 'operation',
      'operation.name': 'operation',
      'params.host': 'params',
      'params: "host" is required': 'params',
      'bindings[0].path': 'params',
      'maxAttempts must be at most 5': null,
    };
    for (const [what, field] of Object.entries(fields)) {
      expect([what, actionProblemField(what)]).toEqual([what, field]);
    }
  });

  it('knows whether the action ran: surely, maybe, or not', () => {
    type Action = StepRunWire['actions'][number];
    const ran = (...actions: Partial<Action>[]) =>
      actionRan(
        stepRun({
          kind: 'operation',
          actions: actions.map(
            (action) =>
              ({
                actionRequestId: 'ar-1',
                status: 'failed',
                failureKind: null,
                reconciliation: null,
                ...action,
              }) as Action,
          ),
        }),
      );
    expect(actionRan(undefined)).toBeNull();
    expect(ran()).toBeNull();
    for (const status of ['pending_approval', 'approved', 'rejected', 'withdrawn'] as const) {
      expect([status, ran({ status })]).toEqual([status, null]);
    }
    expect(ran({ status: 'executed' })).toBe('ran');
    expect(ran({ status: 'verified' })).toBe('ran');
    expect(ran({ status: 'executing' })).toBe('unknown');
    expect(ran({ failureKind: 'outcome_unknown' })).toBe('unknown');
    // Somebody looked: it took effect, or it did not.
    expect(ran({ failureKind: 'outcome_unknown', reconciliation: 'effect_seen' })).toBe('ran');
    expect(ran({ failureKind: 'outcome_unknown', reconciliation: 'effect_absent' })).toBeNull();
    expect(actsAgainText(null, zh)).toBeNull();
    expect(actsAgainText('ran', zh)).toBe('它的动作已经执行过一次，会再执行一次');
    expect(actsAgainText('unknown', zh)).toContain('可能已经执行过');
  });

  it('says what becomes of one asked for and not yet run', () => {
    expect(actionRemovalText(undefined, zh)).toBe('撤回它还没执行的动作');
    expect(actionRemovalText({ mode: 'let_finish', release: ['ar-1'] }, zh)).toContain(
      '照常审批和执行，结果只记录',
    );
  });
});

describe('actions in the plan draft (GO19b)', () => {
  /** `fetch` done, then `act` with what came of it, then `apply`. */
  const withAction = (
    act: Partial<StepRunWire> = {},
    hints: GoalDetailWire['planRevision']['hints'] = [],
  ): GoalDetailWire => {
    const base = goalDetail();
    const [fetch, apply] = base.planRevision.plan.steps;
    return goalDetail({
      status: 'paused',
      pauseReason: 'requested',
      confirmedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      planRevision: {
        ...base.planRevision,
        hints,
        plan: {
          ...base.planRevision.plan,
          steps: [fetch, ACT, { ...apply, dependsOn: ['act'] }] as OperationPlanStep[],
        },
      },
      steps: [
        stepRun({ status: 'succeeded' }),
        stepRun({
          id: 'sr-act',
          stepKey: 'act',
          kind: 'operation',
          status: 'pending',
          attempts: [],
          ...act,
        }),
      ],
    });
  };
  const change = (draft: PlanDraft, patch: Partial<ActionDraft>): PlanDraft => ({
    ...draft,
    steps: draft.steps.map((step) =>
      step.action === null ? step : { ...step, action: { ...step.action, ...patch } },
    ),
  });
  const without = (draft: PlanDraft): PlanDraft => ({
    ...draft,
    steps: draft.steps.map((step) => (step.key === 'act' ? { ...step, removed: true } : step)),
  });
  const asked = (status: 'pending_approval' | 'executing') => ({
    status: 'waiting' as const,
    actions: [
      {
        actionRequestId: 'ar-1',
        status,
        failureKind: null,
        failureCode: null,
        reconciliation: null,
      },
    ],
  });

  it('a plan with one opens as it is and goes back as it is', () => {
    const detail = withAction();
    const draft = draftFromDetail(detail);
    expect(planOf(draft)).toEqual(detail.planRevision.plan);
    expect(planOf(draft)?.steps[1]).toBe(ACT);
    // What a read masked in its params is no problem while it is left alone.
    expect(draftProblems(draft, detail, zh).size).toBe(0);
  });

  it('a new one gets a key of its own and waits for a gate and an action', () => {
    const detail = withAction();
    const draft = draftFromDetail(detail);
    const first = emptyAction(draft);
    const second = emptyAction({ steps: [...draft.steps, first] });
    expect([first.key, second.key]).toEqual(['action', 'action-2']);
    const problems = draftProblems({ ...draft, steps: [...draft.steps, first] }, detail, zh);
    expect([...problems.keys()]).toEqual([
      `step:${first.uid}:action.gate`,
      `step:${first.uid}:action.operation`,
    ]);
  });

  it('changed anywhere, its params are written anew: what a read masked in them has to go', () => {
    const detail = withAction();
    const draft = change(draftFromDetail(detail), { latest: true });
    const { uid } = draft.steps[1] ?? { uid: '' };
    expect([...draftProblems(draft, detail, zh).keys()]).toEqual([`step:${uid}:action.params`]);
    const written = change(draft, { paramsText: '{"host":"web-1"}' });
    expect(draftProblems(written, detail, zh).size).toBe(0);
    expect(planOf(change(draft, { paramsText: '{' }))).toBeNull();
  });

  it('one asked for is withdrawn or let go its way; one its gate runs leaves nothing to choose', () => {
    const waiting = withAction(asked('pending_approval'));
    const gone = without(draftFromDetail(waiting));
    expect(supersededAskedActions(gone, waiting)).toEqual(['act']);
    // A Worker's step is stopped; this has no work to stop.
    expect(supersededLiveSteps(gone, waiting)).toEqual([]);
    expect(removalsOf(gone, waiting)).toBeNull();
    const release = { mode: 'let_finish', release: ['ar-1'] } as const;
    const released = { ...gone, removals: { act: { ...release, release: ['ar-1'] } } };
    expect(removalsOf(released, waiting)).toEqual({ act: release });
    // Put back: nothing is asked about it any more.
    expect(
      removalsOf({ ...draftFromDetail(waiting), removals: released.removals }, waiting),
    ).toBeNull();

    const executing = withAction(asked('executing'));
    const changed = change(draftFromDetail(executing), { paramsText: '{"host":"web-2"}' });
    expect(supersededAskedActions(changed, executing)).toEqual([]);
    expect(supersededRunningActions(changed, executing)).toEqual(['act']);
  });

  it('the wait for people counts an action the kernel said has to be approved, while it is kept', () => {
    const hint = {
      code: 'step_action_needs_approval' as const,
      message: 'act: …',
      stepKey: 'act',
      operationName: 'cert.replace',
    };
    const detail = withAction({}, [hint]);
    const draft = draftFromDetail(detail);
    expect(checkpointWait(draft, detail)).toBe(24 * 3600);
    expect(checkpointWait(draft, withAction())).toBe(0);
    expect(checkpointWait(without(draft), detail)).toBe(0);
    expect(checkpointWait(draft, withAction({ status: 'succeeded' }, [hint]))).toBe(0);
  });

  it('lands the kernel’s word on the action it is about', () => {
    const draft = draftFromDetail(withAction());
    const uid = draft.steps[1]?.uid;
    expect(fieldOfRefusal('plan.steps.1.params.host', draft)).toBe(`step:${uid}:action.params`);
    expect(
      fieldOfProblem(
        'step "act": operation: "cert.replace" on gate 1234 is not published in the definition the step names (digest) — leave digest out to take the one published now',
        draft,
      ),
    ).toBe(`step:${uid}:action.definition`);
    expect(fieldOfProblem('step "act": attempts …', draft)).toBe(`step:${uid}`);
  });
});
