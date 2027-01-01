import { CAPABILITY_REGISTRY } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { GOAL_ACT_CAPABILITIES } from './goal-acts.js';

describe('what a person does to a goal (RS4)', () => {
  it('says of every capability that changes a goal or decides on its actions whether it counts', () => {
    const names = CAPABILITY_REGISTRY.filter(
      (capability) => capability.group === 'goal' && capability.mode !== 'observe',
    ).map((capability) => capability.name);
    expect(Object.keys(GOAL_ACT_CAPABILITIES).sort()).toEqual(
      [...names, 'approve', 'reject'].sort(),
    );
  });
});
