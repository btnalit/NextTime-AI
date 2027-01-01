import type { GoalPlan, PlannerRevisionClassReasonWire } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  type ClassifyPlannerRevisionInput,
  type RunningStepFacts,
  type StepAbility,
  changedStepKeys,
  classifyPlannerRevision,
} from './revision-class.js';

/** application/goal/revision-class (S11 GO9b): the classing rule, table by table. What the facts
 *  are read from (`plannerRevisionFacts`) is covered by `goal-planner.integration.test.ts`. */

const workerA = { definitionId: '00000000-0000-4000-8000-00000000000a', version: 1 };
const workerB = { definitionId: '00000000-0000-4000-8000-00000000000b', version: 2 };

const observe = (key: string, value: string) => ({
  kind: 'observe_predicate',
  key,
  check: { gatekeeperId: 'g', operation: 'ledger.get', params: { id: value }, predicate: 'x' },
});

type Step = Record<string, unknown> & { readonly key: string };
const step = (key: string, extra: Record<string, unknown> = {}): Step => ({
  key,
  worker: workerA,
  ...extra,
});
const plan = (steps: readonly Step[], acceptance?: readonly unknown[]): GoalPlan =>
  ({ steps, ...(acceptance ? { acceptance } : {}) }) as unknown as GoalPlan;

const reads: StepAbility = {
  kind: 'resolved',
  executeCapabilities: [],
  addedGates: [],
  blocked: false,
};
const acts: StepAbility = { ...reads, executeCapabilities: ['request_action'] };
const blocked: StepAbility = { ...reads, blocked: true };
const reaches = (...gates: string[]): StepAbility => ({ ...reads, addedGates: gates });
const live: RunningStepFacts = { ended: false, liveWork: false };
const busy: RunningStepFacts = { ended: false, liveWork: true };
const done: RunningStepFacts = { ended: true, liveWork: false };

function classify(
  input: Partial<ClassifyPlannerRevisionInput> &
    Pick<ClassifyPlannerRevisionInput, 'base' | 'candidate'>,
): { readonly revisionClass: string; readonly reasons: readonly PlannerRevisionClassReasonWire[] } {
  const abilities =
    input.abilities ??
    new Map(changedStepKeys(input.base, input.candidate).map((key) => [key, reads] as const));
  return classifyPlannerRevision({ running: new Map(), ...input, abilities });
}

const reason = (
  code: PlannerRevisionClassReasonWire['code'],
  stepKey: string | null = null,
): PlannerRevisionClassReasonWire => ({ code, stepKey });

describe('changedStepKeys', () => {
  it('names the steps added or changed, not the ones kept or removed', () => {
    const base = plan([step('a'), step('b'), step('c')]);
    const candidate = plan([step('a'), step('b', { worker: workerB }), step('d')]);
    expect(changedStepKeys(base, candidate)).toEqual(['b', 'd']);
  });

  it('reads a step the same whatever the order of its fields', () => {
    const base = plan([{ worker: workerA, key: 'a', input: { x: 1, y: 2 } }]);
    const candidate = plan([step('a', { input: { y: 2, x: 1 } })]);
    expect(changedStepKeys(base, candidate)).toEqual([]);
  });
});

describe('classifyPlannerRevision', () => {
  const cases: readonly {
    readonly name: string;
    readonly input: Partial<ClassifyPlannerRevisionInput> &
      Pick<ClassifyPlannerRevisionInput, 'base' | 'candidate'>;
    readonly reasons: readonly PlannerRevisionClassReasonWire[];
  }[] = [
    {
      name: 'a different Worker for a failed step that only reads is minor',
      input: {
        base: plan([step('fetch'), step('sum', { dependsOn: ['fetch'] })]),
        candidate: plan([
          step('fetch', { worker: workerB }),
          step('sum', { dependsOn: ['fetch'] }),
        ]),
        running: new Map([['fetch', live]]),
      },
      reasons: [],
    },
    {
      name: 'a new step, a removed step without checks and a new order are minor',
      input: {
        base: plan([step('a'), step('b', { dependsOn: ['a'] })]),
        candidate: plan([step('c'), step('b', { dependsOn: ['c'] })]),
        running: new Map([
          ['a', live],
          ['b', live],
        ]),
      },
      reasons: [],
    },
    {
      name: 'adding a goal acceptance check is the requester’s',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a')], [observe('done', '1')]),
      },
      reasons: [reason('goal_acceptance_changed')],
    },
    {
      name: 'saying hold of a goal acceptance check is the requester’s (RS2)',
      input: {
        base: plan([step('a')], [observe('done', '1')]),
        candidate: plan([step('a')], [{ ...observe('done', '1'), intent: 'hold' }]),
      },
      reasons: [reason('goal_acceptance_changed')],
    },
    {
      name: 'no longer saying it is too',
      input: {
        base: plan([step('a')], [{ ...observe('done', '1'), intent: 'hold' }]),
        candidate: plan([step('a')], [observe('done', '1')]),
      },
      reasons: [reason('goal_acceptance_changed')],
    },
    {
      name: 'removing the goal acceptance is the requester’s',
      input: {
        base: plan([step('a')], [observe('done', '1')]),
        candidate: plan([step('a')]),
      },
      reasons: [reason('goal_acceptance_changed')],
    },
    {
      // Legacy 581: no goal acceptance and an empty one mean the same — the requester confirms
      // (`plan.ts` `planHints`, `roundAcceptance`) — so a planner that writes `[]` changes nothing.
      name: 'an empty goal acceptance where the plan in force had none, and back, changes nothing',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a')], []),
      },
      reasons: [],
    },
    {
      name: 'the plan in force’s empty goal acceptance left out changes nothing',
      input: {
        base: plan([step('a')], []),
        candidate: plan([step('a')]),
      },
      reasons: [],
    },
    {
      name: 'a goal acceptance check added where the plan in force’s was empty is the requester’s',
      input: {
        base: plan([step('a')], []),
        candidate: plan([step('a')], [observe('done', '1')]),
      },
      reasons: [reason('goal_acceptance_changed')],
    },
    {
      name: 'a changed step that drops one of its checks',
      input: {
        base: plan([step('a', { acceptance: [observe('k1', '1'), observe('k2', '2')] })]),
        candidate: plan([step('a', { worker: workerB, acceptance: [observe('k1', '1')] })]),
        running: new Map([['a', live]]),
      },
      reasons: [reason('step_acceptance_changed', 'a')],
    },
    {
      name: 'a changed step that loosens a check (same key, other params)',
      input: {
        base: plan([step('a', { acceptance: [observe('k1', '1')] })]),
        candidate: plan([step('a', { acceptance: [observe('k1', 'anything')] })]),
        running: new Map([['a', live]]),
      },
      reasons: [reason('step_acceptance_changed', 'a')],
    },
    {
      name: 'a changed step that adds a check keeps what had to hold: minor',
      input: {
        base: plan([step('a', { acceptance: [observe('k1', '1')] })]),
        candidate: plan([step('a', { acceptance: [observe('k1', '1'), observe('k2', '2')] })]),
        running: new Map([['a', live]]),
      },
      reasons: [],
    },
    {
      name: 'a removed step with checks no other step takes over',
      input: {
        base: plan([step('verify', { acceptance: [observe('k1', '1')] }), step('b')]),
        candidate: plan([step('b'), step('verify2')]),
        running: new Map([['verify', live]]),
      },
      reasons: [reason('step_acceptance_changed', 'verify')],
    },
    {
      name: 'a removed step whose checks a new step takes over, under its own key: minor',
      input: {
        base: plan([step('verify', { acceptance: [observe('k1', '1')] })]),
        candidate: plan([
          step('verify2', { worker: workerB, acceptance: [observe('other', '1')] }),
        ]),
        running: new Map([['verify', live]]),
      },
      reasons: [],
    },
    {
      name: 'a check that only a kept, ended step still declares does not count as kept',
      input: {
        base: plan([
          step('done1', { acceptance: [observe('k1', '1')] }),
          step('a', { acceptance: [observe('k1', '1')] }),
        ]),
        candidate: plan([step('done1', { acceptance: [observe('k1', '1')] }), step('b')]),
        running: new Map([
          ['done1', done],
          ['a', live],
        ]),
      },
      reasons: [reason('step_acceptance_changed', 'a')],
    },
    {
      name: 'removing an ended step’s checks changes nothing to verify',
      input: {
        base: plan([step('old', { acceptance: [observe('k1', '1')] }), step('a')]),
        candidate: plan([step('a', { worker: workerB })]),
        running: new Map([['old', done]]),
      },
      reasons: [],
    },
    {
      name: 'a new step whose Worker could request actions',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('write')]),
        abilities: new Map([['write', acts]]),
      },
      reasons: [{ ...reason('execution_step', 'write'), capabilities: ['request_action'] }],
    },
    {
      name: 'a changed step that may start Workers of its own',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a', { nested: true })]),
      },
      reasons: [reason('execution_step', 'a')],
    },
    {
      name: 'a new step that declares reconcile checks (it raises actions), named once',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('w', { reconcile: [{ action: {}, check: {} }] })]),
        abilities: new Map([['w', acts]]),
      },
      reasons: [{ ...reason('execution_step', 'w'), capabilities: ['request_action'] }],
    },
    {
      name: 'a changed step that reaches a gate its step did not, even only to read (#866 P3-2)',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a', { worker: workerB })]),
        abilities: new Map([['a', reaches('gate-2', 'gate-1')]]),
      },
      reasons: [{ ...reason('gate_added', 'a'), gates: ['gate-1', 'gate-2'] }],
    },
    {
      name: 'a gate that acts too is named on both reasons, each once',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('w', { nested: true })]),
        abilities: new Map([
          [
            'w',
            { ...acts, executeCapabilities: ['gate.execute', 'request_action'], addedGates: ['g'] },
          ],
        ]),
      },
      reasons: [
        { ...reason('execution_step', 'w'), capabilities: ['gate.execute', 'request_action'] },
        { ...reason('gate_added', 'w'), gates: ['g'] },
      ],
    },
    {
      name: 'a kept step that can act is not the revision’s doing: minor',
      input: {
        base: plan([step('write', { nested: true }), step('a')]),
        candidate: plan([step('write', { nested: true }), step('a', { worker: workerB })]),
      },
      reasons: [],
    },
    {
      name: 'a new step that would wait for a person to start',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('draft')]),
        abilities: new Map([['draft', blocked]]),
      },
      reasons: [reason('admission_blocked', 'draft')],
    },
    {
      name: 'a requester who cannot start Workers blocks every new step',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('b')]),
        requesterBlocked: true,
      },
      reasons: [reason('admission_blocked')],
    },
    {
      name: 'changing a step whose Task still runs would stop it',
      input: {
        base: plan([step('slow'), step('a')]),
        candidate: plan([step('slow', { worker: workerB }), step('a')]),
        running: new Map([['slow', busy]]),
      },
      reasons: [reason('stops_live_work', 'slow')],
    },
    {
      name: 'removing a step with an action in flight would stop it',
      input: {
        base: plan([step('slow'), step('a')]),
        candidate: plan([step('a')]),
        running: new Map([['slow', busy]]),
      },
      reasons: [reason('stops_live_work', 'slow')],
    },
    {
      name: 'a busy step the revision keeps as it is: minor',
      input: {
        base: plan([step('slow'), step('a')]),
        candidate: plan([step('slow'), step('a', { worker: workerB })]),
        running: new Map([['slow', busy]]),
      },
      reasons: [],
    },
    {
      name: 'a step whose abilities could not be worked out',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('b')]),
        abilities: new Map([['b', { kind: 'unresolved' } as const]]),
      },
      reasons: [reason('unresolvable', 'b')],
    },
    {
      name: 'a step the facts left out counts as unresolvable',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), step('b')]),
        abilities: new Map(),
      },
      reasons: [reason('unresolvable', 'b')],
    },
    {
      name: 'every reason is named, goal first, then step by step',
      input: {
        base: plan(
          [step('a', { acceptance: [observe('k', '1')] }), step('busy')],
          [observe('g', '1')],
        ),
        candidate: plan([step('busy', { worker: workerB }), step('w')], [observe('g', '2')]),
        running: new Map([
          ['a', live],
          ['busy', busy],
        ]),
        abilities: new Map([
          ['busy', reads],
          ['w', { ...acts, blocked: true }],
        ]),
      },
      reasons: [
        reason('goal_acceptance_changed'),
        reason('step_acceptance_changed', 'a'),
        reason('stops_live_work', 'busy'),
        { ...reason('execution_step', 'w'), capabilities: ['request_action'] },
        reason('admission_blocked', 'w'),
      ],
    },
  ];

  const go = { key: 'go', kind: 'approval', prompt: 'Go on?', approver: { kind: 'requester' } };
  const act = { key: 'act', kind: 'operation', operation: { gatekeeperId: 'g', name: 'x' } };
  const fedAct = {
    ...act,
    dependsOn: ['fetch'],
    bindings: [{ to: 'id', from: 'fetch', path: 'id' }],
  };
  const kindCases: typeof cases = [
    {
      name: 'GO19: taking out an approval step is the requester’s',
      input: { base: plan([step('a'), go]), candidate: plan([step('a', { worker: workerB })]) },
      reasons: [reason('approval_step_changed', 'go')],
    },
    {
      name: 'GO19: a Worker step in place of an approval step is the requester’s',
      input: { base: plan([go]), candidate: plan([step('go')]) },
      reasons: [reason('approval_step_changed', 'go')],
    },
    {
      name: 'GO19a: a new approval step is the requester’s, and asks nothing of a Worker',
      input: { base: plan([step('a')]), candidate: plan([step('a'), go]), abilities: new Map() },
      reasons: [reason('approval_step_changed', 'go')],
    },
    {
      name: 'GO19a: other words for one are the requester’s',
      input: { base: plan([go]), candidate: plan([{ ...go, prompt: 'Go on now?' }]) },
      reasons: [reason('approval_step_changed', 'go')],
    },
    {
      name: 'GO19a: work that no longer waits for one is the requester’s, named by the work',
      input: {
        base: plan([go, step('act', { dependsOn: ['go'] })]),
        candidate: plan([go, step('act')]),
      },
      reasons: [reason('approval_step_changed', 'act')],
    },
    {
      name: 'GO19a: one that was passed holds nobody back',
      input: {
        base: plan([go, step('act', { dependsOn: ['go'] })]),
        candidate: plan([go, step('act', { worker: workerB })]),
        running: new Map([['go', done]]),
      },
      reasons: [],
    },
    {
      name: 'GO19: taking out an operation step is the requester’s, its checks with it',
      input: {
        base: plan([step('a'), { ...act, acceptance: [observe('k', '1')] }]),
        candidate: plan([step('a')]),
      },
      reasons: [reason('execution_step', 'act'), reason('step_acceptance_changed', 'act')],
    },
    {
      name: 'GO19b: a new operation step is the requester’s, and asks nothing of a Worker',
      input: { base: plan([step('a')]), candidate: plan([step('a'), act]), abilities: new Map() },
      reasons: [reason('execution_step', 'act')],
    },
    {
      name: 'GO19b: an operation step run with other params is the requester’s, named once',
      input: {
        base: plan([act]),
        candidate: plan([{ ...act, params: { id: '2' } }]),
        abilities: new Map(),
      },
      reasons: [reason('execution_step', 'act')],
    },
    {
      name: 'GO19b: so is changing the step it takes its params from, while it has not ended',
      input: {
        base: plan([step('fetch'), fedAct]),
        candidate: plan([step('fetch', { worker: workerB }), fedAct]),
        running: new Map([
          ['fetch', done],
          ['act', live],
        ]),
      },
      reasons: [reason('execution_step', 'act')],
    },
    {
      name: 'GO19b: an operation step that has ended, or takes nothing from the step, is not touched by it',
      input: {
        base: plan([step('fetch'), step('look'), fedAct, { ...act, key: 'other' }]),
        candidate: plan([
          step('fetch', { worker: workerB }),
          step('look', { worker: workerB }),
          fedAct,
          { ...act, key: 'other' },
        ]),
        running: new Map([
          ['act', done],
          ['other', live],
        ]),
      },
      reasons: [],
    },
    {
      name: 'GO19: approval and operation steps left as they are ask nothing',
      input: {
        base: plan([step('a'), go, act]),
        candidate: plan([step('a', { worker: workerB }), go, act]),
      },
      reasons: [],
    },
  ];

  const hands = (made: GoalPlan, step: string, field = 'text'): GoalPlan => ({
    ...made,
    deliverable: { step, field },
  });
  const deliverableCases: typeof cases = [
    {
      name: 'A3: another step as the goal’s deliverable is the requester’s, named',
      input: {
        base: hands(plan([step('report')]), 'report'),
        candidate: hands(plan([step('report'), step('report-2')]), 'report-2'),
      },
      reasons: [reason('deliverable_changed', 'report-2')],
    },
    {
      name: 'A3: so is another field of the same step',
      input: {
        base: hands(plan([step('report')]), 'report'),
        candidate: hands(plan([step('report')]), 'report', 'summary'),
      },
      reasons: [reason('deliverable_changed', 'report')],
    },
    {
      name: 'A3: a deliverable where there was none is the requester’s',
      input: { base: plan([step('a')]), candidate: hands(plan([step('a')]), 'a') },
      reasons: [reason('deliverable_changed', 'a')],
    },
    {
      name: 'A3: a deliverable taken out is the requester’s',
      input: { base: hands(plan([step('a')]), 'a'), candidate: plan([step('a')]) },
      reasons: [reason('deliverable_changed')],
    },
    {
      name: 'A3: the deliverable’s step done otherwise under its key asks nothing',
      input: {
        base: hands(plan([step('report')]), 'report'),
        candidate: hands(plan([step('report', { worker: workerB })]), 'report'),
      },
      reasons: [],
    },
  ];

  const comparing = (key: string, change: Record<string, unknown> = {}) => ({
    kind: 'observe_compare',
    key,
    reading: { path: 'state' },
    observe: { gatekeeperId: 'g', operation: 'ledger.get', params: { id: 'a' }, path: 'state' },
    relation: 'equals',
    ...change,
  });
  const checked = (key: string, ...acceptance: readonly unknown[]) => step(key, { acceptance });
  const compareCases: typeof cases = [
    {
      name: 'OC-1: a reading-compare check on a new step is the requester’s, named',
      input: {
        base: plan([step('a')]),
        candidate: plan([step('a'), checked('b', comparing('c'))]),
      },
      reasons: [reason('step_acceptance_changed', 'b')],
    },
    {
      name: 'OC-1: so is one added to a step that has checks',
      input: {
        base: plan([checked('a', observe('up', 'a'))]),
        candidate: plan([checked('a', observe('up', 'a'), comparing('c'))]),
      },
      reasons: [reason('step_acceptance_changed', 'a')],
    },
    ...(
      [
        ['what is read', { reading: { path: 'other' } }],
        [
          'what is asked',
          {
            observe: {
              gatekeeperId: 'g',
              operation: 'ledger.get',
              params: { id: 'b' },
              path: 'state',
            },
          },
        ],
        ['the relation', { relation: 'same_set' }],
      ] as const
    ).map(([what, change]) => ({
      name: `OC-1: one changed is the requester’s: ${what}`,
      input: {
        base: plan([checked('a', comparing('c'))]),
        candidate: plan([checked('a', comparing('c', change))]),
      },
      reasons: [reason('step_acceptance_changed', 'a')],
    })),
    {
      name: 'OC-1: one taken out of a step still to run is the requester’s',
      input: { base: plan([checked('a', comparing('c'))]), candidate: plan([step('a')]) },
      reasons: [reason('step_acceptance_changed', 'a')],
    },
    {
      name: 'OC-1: the same check on another step asks nothing',
      input: {
        base: plan([checked('a', comparing('c'))]),
        candidate: plan([checked('b', comparing('c'))]),
      },
      reasons: [],
    },
    {
      name: 'OC-1: nor does one a finished step declares, on the step that does its work again',
      input: {
        base: plan([checked('a', comparing('c'))]),
        candidate: plan([checked('a', comparing('c')), checked('b', comparing('c'))]),
        running: new Map([['a', done]]),
      },
      reasons: [],
    },
  ];

  for (const { name, input, reasons } of [
    ...cases,
    ...kindCases,
    ...deliverableCases,
    ...compareCases,
  ]) {
    it(name, () => {
      const result = classify(input);
      expect(result.reasons).toEqual(reasons);
      expect(result.revisionClass).toBe(reasons.length > 0 ? 'major' : 'minor');
    });
  }
});
