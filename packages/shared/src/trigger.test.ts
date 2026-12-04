import { describe, expect, it } from 'vitest';
import { getCapability } from './capabilities.js';
import { TriggerDefinitionParamsSchema, TriggerScheduleSchema } from './trigger.js';

/**
 * trigger (C-006, TR1 contract): the rules a scheduled task's definition holds to in the registry —
 * what the console and the entry agent can send before the kernel's own checks (the cron
 * expression, the time zone, the Procedure and its parameters) look at it.
 */

const budget = { maxTokens: 20000, maxSteps: 3, maxRevisions: 1, maxWallClockSeconds: 1800 };
const nightly = { kind: 'cron', expression: '0 3 * * *', timezone: 'Asia/Shanghai' } as const;
const prompt = {
  name: 'Nightly backup check',
  schedule: nightly,
  action: { kind: 'prompt', text: 'Did last night’s backup succeed?' },
} as const;
const procedure = {
  name: 'Weekly cleanup',
  schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'UTC' },
  action: {
    kind: 'procedure',
    procedureId: '6f1c2a54-1f0e-4d51-9d0a-6c3c3c0c2f10',
    parameters: { days: 30 },
  },
  readOnly: false,
  budget,
} as const;

describe('TriggerScheduleSchema', () => {
  it('takes a cron expression or one time, each with its time zone', () => {
    expect(TriggerScheduleSchema.parse(nightly)).toEqual(nightly);
    const once = { kind: 'once', at: '2026-12-24T09:00:00+08:00', timezone: 'Asia/Shanghai' };
    expect(TriggerScheduleSchema.parse(once)).toEqual(once);
  });

  it('refuses a schedule with no time zone, and a time that is not an ISO instant', () => {
    expect(TriggerScheduleSchema.safeParse({ kind: 'cron', expression: '0 3 * * *' }).success).toBe(
      false,
    );
    expect(
      TriggerScheduleSchema.safeParse({ kind: 'once', at: 'tomorrow 9am', timezone: 'UTC' })
        .success,
    ).toBe(false);
  });
});

describe('TriggerDefinitionParamsSchema', () => {
  it('takes a prompt trigger without a budget (the platform’s default), and a procedure one with it', () => {
    expect(TriggerDefinitionParamsSchema.safeParse(prompt).success).toBe(true);
    expect(TriggerDefinitionParamsSchema.safeParse(procedure).success).toBe(true);
  });

  it('refuses a prompt trigger that is not read-only, and a procedure one without a budget', () => {
    const notReadOnly = TriggerDefinitionParamsSchema.safeParse({ ...prompt, readOnly: false });
    expect(notReadOnly.error?.issues.map((issue) => issue.path)).toEqual([['readOnly']]);
    const { budget: _budget, ...noBudget } = procedure;
    const refused = TriggerDefinitionParamsSchema.safeParse(noBudget);
    expect(refused.error?.issues.map((issue) => issue.path)).toEqual([['budget']]);
  });

  it('refuses a sentence that says nothing, and a field it does not know', () => {
    expect(
      TriggerDefinitionParamsSchema.safeParse({
        ...prompt,
        action: { kind: 'prompt', text: '   ' },
      }).success,
    ).toBe(false);
    expect(TriggerDefinitionParamsSchema.safeParse({ ...prompt, autoApprove: true }).success).toBe(
      false,
    );
  });
});

describe('the trigger capabilities’ params', () => {
  const params = (name: string) => {
    const capability = getCapability(name);
    if (!capability) throw new Error(`no capability ${name}`);
    return capability.paramsSchema;
  };

  it('create_trigger and propose_trigger hold a definition to the same rules; propose_trigger may name the Trigger it changes', () => {
    expect(params('create_trigger').safeParse(prompt).success).toBe(true);
    expect(params('propose_trigger').safeParse(prompt).success).toBe(true);
    expect(
      params('propose_trigger').safeParse({
        ...prompt,
        triggerId: '0b9d2f0e-7d7c-4a59-8f7e-2a1d5c6b9e01',
      }).success,
    ).toBe(true);
    for (const name of ['create_trigger', 'propose_trigger']) {
      expect(params(name).safeParse({ ...prompt, readOnly: false }).success).toBe(false);
    }
    // create_trigger names no Trigger: it makes one.
    expect(
      params('create_trigger').safeParse({
        ...prompt,
        triggerId: '0b9d2f0e-7d7c-4a59-8f7e-2a1d5c6b9e01',
      }).success,
    ).toBe(false);
  });

  it('update_trigger takes the revision it was made on and at least one field to change', () => {
    const triggerId = '0b9d2f0e-7d7c-4a59-8f7e-2a1d5c6b9e01';
    expect(params('update_trigger').safeParse({ triggerId, revision: 2 }).success).toBe(false);
    expect(params('update_trigger').safeParse({ triggerId, name: 'Renamed' }).success).toBe(false);
    expect(
      params('update_trigger').safeParse({ triggerId, revision: 2, name: 'Renamed' }).success,
    ).toBe(true);
  });

  it('update_trigger refuses a prompt action given with readOnly false, as create_trigger does', () => {
    const triggerId = '0b9d2f0e-7d7c-4a59-8f7e-2a1d5c6b9e01';
    const promptAction = { kind: 'prompt', text: 'Check last night’s backups' };
    const refused = params('update_trigger').safeParse({
      triggerId,
      revision: 2,
      action: promptAction,
      readOnly: false,
    });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((issue) => issue.path)).toEqual([['readOnly']]);
    for (const change of [
      { action: promptAction },
      { readOnly: false },
      { action: promptAction, readOnly: true },
    ]) {
      expect(
        params('update_trigger').safeParse({ triggerId, revision: 2, ...change }).success,
      ).toBe(true);
    }
  });

  it('every change is a person’s on the human channel; the reads and the proposal are on both', () => {
    for (const name of [
      'create_trigger',
      'update_trigger',
      'pause_trigger',
      'resume_trigger',
      'release_trigger_hold',
      'delete_trigger',
      'run_trigger_now',
      'confirm_trigger',
      'reject_trigger',
    ]) {
      expect(getCapability(name)).toMatchObject({ channel: 'human', actsForPerson: true });
    }
    // Lifting a workspace owner's hold is an owner's, as a goal's is (release_goal_hold).
    expect(getCapability('release_trigger_hold')).toMatchObject({ minRole: 'owner' });
    for (const name of ['list_triggers', 'get_trigger', 'list_trigger_runs']) {
      expect(getCapability(name)).toMatchObject({ channel: 'handle', mode: 'observe' });
    }
    expect(getCapability('propose_trigger')).toMatchObject({
      channel: 'handle',
      mode: 'propose',
      actsForPerson: true,
    });
  });
});
