import { randomUUID } from 'node:crypto';
import { type PlanHint, PlanHintSchema } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { toWirePlanHint } from './goal-handlers.js';

describe('toWirePlanHint', () => {
  // It names each field, and two were left out as they were added (UX on #853, GO19a): the console
  // then read a hint with a gap in it.
  it('keeps every field a hint may have', () => {
    const hint: Required<PlanHint> = {
      code: 'step_input_mismatch',
      message: 'what is wrong',
      stepKey: 'go',
      planActs: true,
      checkKeys: ['up'],
      gatekeeperIds: [randomUUID()],
      capabilityNames: ['request_action'],
      skillRefs: ['restart'],
      model: 'a-model',
      inputProblems: [{ path: 'input.host', message: 'required, missing' }],
      inputProblemCount: 30,
      waitSeconds: 600,
      operationName: 'restart_service',
      deciders: { owners: 1, operators: 2, requesterMayDecide: false },
      approvalKeys: ['ask'],
      sourceKeys: ['look'],
      movableKeys: ['ask'],
      unreadSourceKeys: ['list'],
      unheldKeys: ['beside'],
      unavailableBindings: [
        { reason: 'nothing_selected', to: '/host', from: 'look', path: 'hosts[0]' },
      ],
      trial: {
        specDigest: 'sha256:spec',
        drafts: [
          {
            skillId: randomUUID(),
            version: 1,
            name: 'restart',
            draftDigest: 'sha256:draft',
            proposedBy: randomUUID(),
          },
        ],
      },
    };
    expect(Object.keys(hint).sort()).toEqual(Object.keys(PlanHintSchema.shape).sort());
    expect(toWirePlanHint(PlanHintSchema.parse(hint))).toEqual(hint);
  });
});
