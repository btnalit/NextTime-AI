import type { GoalPlan } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { approvalStepChanges, changesApprovalSteps } from './approval-step-changes.js';

/** GO19a-1 (docs/procedure-steps-in-goals-design-2026-12-22.md §9.8): what a revision does to the
 *  checkpoints of the plan in force. */

const worker = { definitionId: '00000000-0000-4000-8000-00000000000a', version: 1 };
const work = (key: string, ...dependsOn: string[]) => ({ key, worker, dependsOn });
const ask = (key: string, ...dependsOn: string[]) => ({
  key,
  kind: 'approval',
  prompt: 'Go on?',
  approver: { kind: 'requester' },
  dependsOn,
});
const plan = (...steps: object[]) => ({ steps }) as unknown as GoalPlan;
const nothing = { added: [], changed: [], removed: [], released: [] };

const base = plan(work('read'), ask('go', 'read'), work('act', 'go'), work('tell', 'act'));

describe('approvalStepChanges', () => {
  const cases: readonly {
    readonly name: string;
    readonly to: GoalPlan;
    readonly from?: GoalPlan;
    readonly ended?: readonly string[];
    readonly changes: Partial<typeof nothing> | Record<string, readonly string[]>;
  }[] = [
    { name: 'the same plan does nothing to them', to: base, changes: {} },
    {
      name: 'so does one that changes only the work before, between and after',
      to: plan(
        work('look'),
        work('read', 'look'),
        ask('go', 'read'),
        work('prepare', 'go'),
        work('act', 'prepare'),
        work('tell', 'act'),
      ),
      changes: {},
    },
    {
      name: 'one more checkpoint is added',
      to: plan(...base.steps, ask('sure', 'tell')),
      changes: { added: ['sure'] },
    },
    {
      name: 'a checkpoint in place of work is added',
      to: plan(work('read'), ask('go', 'read'), ask('act', 'go'), work('tell', 'act')),
      changes: { added: ['act'] },
    },
    {
      name: 'other words, another person, another time or another place are a change',
      to: plan(
        work('read'),
        { ...ask('go', 'read'), timeoutSeconds: 600 },
        work('act', 'go'),
        work('tell', 'act'),
      ),
      changes: { changed: ['go'] },
    },
    {
      name: 'one taken out is removed, and work in its place is no checkpoint',
      to: plan(work('read'), work('go', 'read'), work('act', 'go'), work('tell', 'act')),
      changes: { removed: ['go'] },
    },
    {
      name: 'work that no longer waits for it is released, and what waited through that work',
      to: plan(work('read'), ask('go', 'read'), work('act', 'read'), work('tell', 'act')),
      changes: { released: ['act', 'tell'] },
    },
    {
      name: 'so is work that is taken out: it can come back under another name',
      to: plan(work('read'), ask('go', 'read'), work('act-2', 'read'), work('tell', 'go')),
      changes: { released: ['act'] },
    },
    {
      name: 'work that waits for it another way is not',
      to: plan(work('read'), ask('go', 'read'), work('act', 'go'), work('tell', 'go')),
      changes: {},
    },
    {
      name: 'a checkpoint that was passed holds nobody back',
      to: plan(work('read'), ask('go', 'read'), work('act', 'read'), work('tell', 'act')),
      ended: ['read', 'go'],
      changes: {},
    },
    {
      name: 'nor is work released that has ended',
      from: plan(ask('go'), work('act', 'go'), work('aside', 'go')),
      to: plan(ask('go'), work('aside', 'go')),
      ended: ['act'],
      changes: {},
    },
  ];

  it.each(cases)('$name', ({ from = base, to, ended = [], changes }) => {
    const found = approvalStepChanges(from, to, (key) => ended.includes(key));
    expect(found).toEqual({ ...nothing, ...changes });
    expect(changesApprovalSteps(found)).toBe(Object.keys(changes).length > 0);
  });
});
