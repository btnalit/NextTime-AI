import { describe, expect, it } from 'vitest';
import { auditResult, auditResultText } from './audit-result.js';

const zh = <T>(text: T) => text;
const row = (over: Partial<Parameters<typeof auditResult>[0]> = {}) => ({
  action: 'set_principal_role',
  resourceType: 'principal',
  payload: {},
  ...over,
});

describe('auditResult (console batch 9d)', () => {
  it('reads the outcome the kernel recorded before anything it could infer', () => {
    const refused = { outcome: 'refused', refusal: { code: 'forbidden', status: 403 } };
    expect(auditResult(row({ payload: refused }))).toEqual({ kind: 'refused' });
    // Legacy 1089: the commit stands, what came after it did not finish.
    expect(
      auditResult(
        row({ payload: { afterCommit: true, outcome: 'failed', failure: { status: 500 } } }),
      ),
    ).toEqual({ kind: 'failed_after_commit' });
    expect(auditResult(row({ payload: { unchanged: true } }))).toEqual({ kind: 'unchanged' });
  });

  it('a transition says where it left the thing, not that it succeeded', () => {
    const waiting = auditResult(
      row({
        action: 'action_request.propose',
        resourceType: 'action_request',
        payload: { resultingStatus: 'pending_approval' },
      }),
    );
    expect(waiting).toEqual({
      kind: 'status',
      machine: 'actionRequest',
      status: 'pending_approval',
    });
    expect(auditResultText(waiting, zh)).toBe('待审批');
  });

  it.each([
    ['goal_run.pause', 'goal_run', 'paused', '已暂停'],
    ['step_run.succeed', 'step_run', 'succeeded', '已完成'],
    ['step_approval.approve', 'step_approval', 'approved', '已通过'],
  ])('%s says where it left its goal, step or checkpoint', (action, resourceType, status, text) => {
    const result = auditResult(row({ action, resourceType, payload: { resultingStatus: status } }));
    expect(result).toMatchObject({ kind: 'status', status });
    expect(auditResultText(result, zh)).toBe(text);
  });

  it('a call with nothing against it is done: a dispatched call is audited after it was', () => {
    expect(auditResult(row())).toEqual({ kind: 'ok' });
    expect(auditResultText({ kind: 'ok' }, zh)).toBe('成功');
  });

  it('claims nothing for a row that records no outcome', () => {
    // Not a capability; and a row a migration wrote, which no one called (legacy 740).
    expect(auditResult(row({ action: 'chat.compacted' }))).toEqual({ kind: 'none' });
    expect(auditResult(row({ payload: { by: 'migration core/0059_x' } }))).toEqual({
      kind: 'none',
    });
    // A status on something the console has no machine for is not guessed at either.
    expect(
      auditResult(
        row({
          action: 'something.moved',
          resourceType: 'constructor',
          payload: { resultingStatus: 'done' },
        }),
      ),
    ).toEqual({ kind: 'none' });
    expect(auditResultText({ kind: 'none' }, zh)).toBe('');
  });
});
