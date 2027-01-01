import { describe, expect, it } from 'vitest';
import type { AgentPolicyRow } from '../../governance/agent-profile/index.js';
import {
  NO_OBSERVE_EXCLUSIONS,
  type ObserveExclusions,
  type ObserveTarget,
  observeExclusionsOf,
  observeGateExclusion,
  observeGateRefusal,
  observeRefusal,
} from './observe-access.js';
import type { GatekeeperPlatformPolicy } from './store.js';

/**
 * application/gates/observe-access.test: pure unit tests for the one observe predicate (design doc
 * §11 "门上的观察", decision D4 revoked 2026-09-27 — "只读调用不需要授权"). The DB-backed agreement
 * between it, enforcement and every read model is pinned by the integration suites
 * (`request-action.integration.test.ts`, `platform-gates.integration.test.ts`,
 * `find-procedures.integration.test.ts`).
 */

const GATE = 'gate-1';

function target(overrides: Partial<ObserveTarget> = {}): ObserveTarget {
  return {
    gatekeeperId: GATE,
    gateEnabled: true,
    operationName: 'items.list',
    publishedMode: 'observe',
    platformPolicy: null,
    ...overrides,
  };
}

function link(disabledOperations: readonly string[]): GatekeeperPlatformPolicy {
  return {
    origin: 'catalog',
    gateId: 'platform-gate',
    connector: 'fixture',
    trust: 'vetted',
    instanceStatus: 'enabled',
    disabledOperations: [...disabledOperations],
    detached: false,
  };
}

function policy(allowedGatekeepers: readonly string[]): AgentPolicyRow {
  return {
    workspaceId: 'ws',
    allowedModels: [],
    defaultModel: null,
    memberCanEditProfile: true,
    maxPromptAddendumChars: 2000,
    allowedSkills: [],
    allowedGatekeepers,
    allowMemberAutoApproveLow: false,
    updatedBy: null,
    updatedAt: null,
  };
}

describe('observeRefusal', () => {
  it('accepts a published observe-class Operation on an enabled gate with no Grant input at all', () => {
    // There is no Grant / resources.gatekeeper parameter to pass — that is the rule.
    expect(observeRefusal(NO_OBSERVE_EXCLUSIONS, target())).toBeUndefined();
  });

  it('refuses in enforcement order: gate → platform deny list → published → observe-class → exclusions', () => {
    const excluded: ObserveExclusions = {
      policyAllowedGatekeepers: [],
      profileExcludedGatekeepers: [GATE],
      taskScope: null,
    };
    expect(
      observeRefusal(
        excluded,
        target({
          gateEnabled: false,
          platformPolicy: link(['items.list']),
          publishedMode: undefined,
        }),
      ),
    ).toEqual({ reason: 'gate_not_enabled' });
    expect(
      observeRefusal(
        excluded,
        target({ platformPolicy: link(['items.list']), publishedMode: undefined }),
      ),
    ).toEqual({
      reason: 'disabled_by_platform',
      connector: 'fixture',
      cutoff: 'connector_deny_list',
    });
    expect(observeRefusal(excluded, target({ publishedMode: undefined }))).toEqual({
      reason: 'no_published_operation',
    });
    expect(observeRefusal(excluded, target({ publishedMode: 'execute' }))).toEqual({
      reason: 'not_observe_class',
      mode: 'execute',
    });
    expect(observeRefusal(excluded, target())).toEqual({ reason: 'excluded_by_profile' });
  });

  it('a deny list naming another Operation does not refuse this one', () => {
    expect(
      observeRefusal(NO_OBSERVE_EXCLUSIONS, target({ platformPolicy: link(['items.delete']) })),
    ).toBeUndefined();
  });

  it('a self-connected gate: no cut-off while its connection runs, every Operation refused once the platform suspends it', () => {
    const self = (suspended: boolean): GatekeeperPlatformPolicy => ({
      origin: 'self',
      connector: 'http',
      suspended,
      detached: false,
    });
    expect(
      observeRefusal(NO_OBSERVE_EXCLUSIONS, target({ platformPolicy: self(false) })),
    ).toBeUndefined();
    expect(observeRefusal(NO_OBSERVE_EXCLUSIONS, target({ platformPolicy: self(true) }))).toEqual({
      reason: 'disabled_by_platform',
      connector: 'http',
      cutoff: 'self_connection_suspended',
    });
  });

  // C-011: the workspace's own word on the gate, said as such — not as the platform's.
  it('a gate the workspace detached: every Operation refused, whatever its origin; the platform’s cut-off is said first', () => {
    const detached = { ...link(['items.delete']), detached: true };
    expect(observeRefusal(NO_OBSERVE_EXCLUSIONS, target({ platformPolicy: detached }))).toEqual({
      reason: 'gatekeeper_detached',
    });
    expect(
      observeRefusal(
        NO_OBSERVE_EXCLUSIONS,
        target({ platformPolicy: detached, operationName: 'items.delete' }),
      ),
    ).toEqual({
      reason: 'disabled_by_platform',
      connector: 'fixture',
      cutoff: 'connector_deny_list',
    });
    expect(
      observeRefusal(
        NO_OBSERVE_EXCLUSIONS,
        target({
          platformPolicy: { origin: 'self', connector: 'http', suspended: false, detached: true },
        }),
      ),
    ).toEqual({ reason: 'gatekeeper_detached' });
  });
});

describe('observeGateExclusion', () => {
  it('the AgentPolicy cap leaves out every gate it does not name; [] means no cap', () => {
    expect(observeGateExclusion(observeExclusionsOf(undefined, policy(['other'])), GATE)).toBe(
      'excluded_by_policy',
    );
    expect(
      observeGateExclusion(observeExclusionsOf(undefined, policy([GATE])), GATE),
    ).toBeUndefined();
    expect(observeGateExclusion(observeExclusionsOf(undefined, policy([])), GATE)).toBeUndefined();
  });

  it('the member’s own AgentProfile exclusion applies whether or not the gate was ever granted; the policy cap is reported first', () => {
    const profile = {
      workspaceId: 'ws',
      principalId: 'p',
      model: null,
      excludedSkills: [],
      excludedGatekeepers: [GATE],
      excludedWorkerDefinitions: [],
      promptAddendum: null,
      autoApproveLow: null,
      updatedBy: null,
      updatedAt: null,
    };
    expect(observeGateExclusion(observeExclusionsOf(profile, policy([])), GATE)).toBe(
      'excluded_by_profile',
    );
    expect(observeGateExclusion(observeExclusionsOf(profile, policy(['other'])), GATE)).toBe(
      'excluded_by_policy',
    );
  });
});

describe('the Task observation scope (S11 GO11)', () => {
  const TASK = 'task-1';
  function scoped(gatekeeperIds: readonly string[], base = NO_OBSERVE_EXCLUSIONS) {
    return { ...base, taskScope: { taskId: TASK, gatekeeperIds } };
  }

  it('leaves out every gate it does not name as excluded_by_policy, naming the Task; [] means no gate at all', () => {
    expect(observeRefusal(scoped(['other']), target())).toEqual({
      reason: 'excluded_by_policy',
      policy: 'task_scope',
      taskId: TASK,
    });
    expect(observeRefusal(scoped([]), target())).toEqual({
      reason: 'excluded_by_policy',
      policy: 'task_scope',
      taskId: TASK,
    });
    expect(observeRefusal(scoped([GATE, 'other']), target())).toBeUndefined();
    // The member-level read models carry none.
    expect(observeExclusionsOf(undefined, policy([])).taskScope).toBeNull();
    expect(NO_OBSERVE_EXCLUSIONS.taskScope).toBeNull();
  });

  it('only narrows: a gate the scope names is still refused by the AgentPolicy cap or the member’s own exclusion', () => {
    expect(
      observeRefusal(scoped([GATE], observeExclusionsOf(undefined, policy(['other']))), target()),
    ).toEqual({
      reason: 'excluded_by_policy',
      policy: 'agent_policy',
    });
    const excludedByMember: ObserveExclusions = {
      policyAllowedGatekeepers: [],
      profileExcludedGatekeepers: [GATE],
      taskScope: { taskId: TASK, gatekeeperIds: [GATE] },
    };
    expect(observeRefusal(excludedByMember, target())).toEqual({ reason: 'excluded_by_profile' });
  });

  it('is reported before the AgentPolicy cap when both leave the gate out, and after the gate, platform, published and mode conditions', () => {
    const both = scoped(['third'], observeExclusionsOf(undefined, policy(['other'])));
    expect(observeGateRefusal(both, GATE)).toEqual({
      reason: 'excluded_by_policy',
      policy: 'task_scope',
      taskId: TASK,
    });
    expect(observeGateExclusion(both, GATE)).toBe('excluded_by_policy');
    // Gate, platform, published and mode still come first (unchanged error shapes).
    expect(observeRefusal(scoped([]), target({ publishedMode: 'execute' }))).toEqual({
      reason: 'not_observe_class',
      mode: 'execute',
    });
    expect(observeRefusal(scoped([]), target({ gateEnabled: false }))).toEqual({
      reason: 'gate_not_enabled',
    });
  });
});
