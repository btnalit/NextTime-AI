import type { CapabilityScope } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  GATEKEEPER_RESOURCE_SCOPE_KEY,
  HighBlastRadiusAutoApproveError,
  type PolicyEvaluationInput,
  assertPolicyWriteAllowed,
  evaluate,
} from './engine.js';

/**
 * governance/policy/engine.test: table-driven unit tests for `evaluate()` (design doc §5.4 I8;
 * docs/development-tasks.md S2.2 acceptance "三种判定的表驱动测试；试图为 high 开自动批准被拒"). Pure
 * — no IO, no DB, matches the module's own nature.
 */

const GATEKEEPER_ID = 'gk-1';
const OTHER_GATEKEEPER_ID = 'gk-2';

function scopeCovering(...gatekeeperIds: string[]): CapabilityScope {
  return {
    capabilities: ['request_action'],
    resources: { [GATEKEEPER_RESOURCE_SCOPE_KEY]: gatekeeperIds },
  };
}

const COVERING_SCOPE = scopeCovering(GATEKEEPER_ID);
const NON_COVERING_SCOPE = scopeCovering(OTHER_GATEKEEPER_ID);
const EMPTY_SCOPE: CapabilityScope = { capabilities: ['request_action'], resources: {} };

function baseInput(overrides: Partial<PolicyEvaluationInput> = {}): PolicyEvaluationInput {
  return {
    gatekeeperId: GATEKEEPER_ID,
    blastRadius: 'low',
    operationAutoApprovable: true,
    workspacePolicy: undefined,
    requesterScope: COVERING_SCOPE,
    ...overrides,
  };
}

describe('evaluate — deny (I13/coverage)', () => {
  it('denies when the requester scope does not cover the gatekeeper', () => {
    const result = evaluate(baseInput({ requesterScope: NON_COVERING_SCOPE }));
    expect(result.decision).toBe('deny');
    expect(result.reason).toBe('requester_scope_does_not_cover_gatekeeper');
  });

  it('denies when the requester scope has no resources at all', () => {
    const result = evaluate(baseInput({ requesterScope: EMPTY_SCOPE }));
    expect(result.decision).toBe('deny');
  });

  it('deny takes priority over an otherwise-auto-approvable low-blast-radius operation', () => {
    const result = evaluate(
      baseInput({
        requesterScope: NON_COVERING_SCOPE,
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('deny');
  });
});

describe('evaluate — allow (I8 double signal)', () => {
  it('allows low blast radius, operation auto_approvable, no workspace row (compiled-in default)', () => {
    const result = evaluate(baseInput({ blastRadius: 'low', operationAutoApprovable: true }));
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_low_blast_radius_default');
  });

  it('allows medium blast radius when the operation and workspace both opt in', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_workspace_policy');
  });

  it('never allows high blast radius, even when both signals say yes', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'high',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('blast_radius_high_requires_approval');
  });
});

describe('evaluate — require_approval (medium/high/unclassified/opted-out)', () => {
  it('requires approval for medium blast radius with no workspace policy row', () => {
    const result = evaluate(baseInput({ blastRadius: 'medium', operationAutoApprovable: true }));
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('no_workspace_policy_and_not_low_blast_radius');
  });

  it('requires approval for high blast radius unconditionally', () => {
    const result = evaluate(baseInput({ blastRadius: 'high', operationAutoApprovable: true }));
    expect(result.decision).toBe('require_approval');
  });

  it('requires approval for an unclassified operation (operationAutoApprovable: false) even at low blast radius', () => {
    const result = evaluate(baseInput({ blastRadius: 'low', operationAutoApprovable: false }));
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('operation_not_auto_approvable');
  });

  it('requires approval when a workspace row explicitly disables auto-approve at low blast radius', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: false },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('workspace_policy_disables_auto_approve');
  });
});

describe('evaluate — R-20 / D-15: only a gate-scoped rule can opt in to auto-approval', () => {
  it('a workspace-wide autoApprove:true is no opinion — a medium Operation still requires approval', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'workspace', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('no_workspace_policy_and_not_low_blast_radius');
  });

  it('a workspace-wide autoApprove:true leaves a low Operation on the compiled-in default', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'workspace', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_low_blast_radius_default');
  });

  it('a workspace-wide autoApprove:false still opts a low Operation out', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'workspace', autoApprove: false },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('workspace_policy_disables_auto_approve');
  });

  it("a workspace-wide row's requesterCanApprove still applies", () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        workspacePolicy: { scope: 'workspace', autoApprove: true, requesterCanApprove: false },
      }),
    );
    expect(result.requesterCanApprove).toBe(false);
  });

  it('a gate-scoped autoApprove:true opts a medium Operation in', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_workspace_policy');
  });
});

describe('evaluate — requesterCanApprove (§5.8)', () => {
  it('defaults to false at high blast radius', () => {
    const result = evaluate(baseInput({ blastRadius: 'high' }));
    expect(result.requesterCanApprove).toBe(false);
  });

  it('defaults to true at low/medium blast radius', () => {
    expect(evaluate(baseInput({ blastRadius: 'low' })).requesterCanApprove).toBe(true);
    expect(evaluate(baseInput({ blastRadius: 'medium' })).requesterCanApprove).toBe(true);
  });

  it('a workspace override can allow requester-approval at high blast radius', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'high',
        workspacePolicy: { scope: 'gatekeeper', autoApprove: false, requesterCanApprove: true },
      }),
    );
    expect(result.requesterCanApprove).toBe(true);
  });

  it('a workspace override can disallow requester-approval at low blast radius', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true, requesterCanApprove: false },
      }),
    );
    expect(result.requesterCanApprove).toBe(false);
  });

  it('null workspace requesterCanApprove falls back to the blast-radius default (not treated as false)', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'high',
        workspacePolicy: { scope: 'gatekeeper', autoApprove: false, requesterCanApprove: null },
      }),
    );
    expect(result.requesterCanApprove).toBe(false);
  });
});

describe('assertPolicyWriteAllowed — S2.2 acceptance "试图为 high 开自动批准被拒"', () => {
  it('throws HighBlastRadiusAutoApproveError for high + autoApprove:true', () => {
    expect(() =>
      assertPolicyWriteAllowed({
        actionKind: 'docker.compose_up',
        blastRadius: 'high',
        autoApprove: true,
      }),
    ).toThrow(HighBlastRadiusAutoApproveError);
  });

  it('allows high + autoApprove:false', () => {
    expect(() =>
      assertPolicyWriteAllowed({
        actionKind: 'docker.compose_up',
        blastRadius: 'high',
        autoApprove: false,
      }),
    ).not.toThrow();
  });

  it('allows low/medium + autoApprove:true', () => {
    expect(() =>
      assertPolicyWriteAllowed({ actionKind: 'k', blastRadius: 'low', autoApprove: true }),
    ).not.toThrow();
    expect(() =>
      assertPolicyWriteAllowed({ actionKind: 'k', blastRadius: 'medium', autoApprove: true }),
    ).not.toThrow();
  });

  it('allows autoApprove:true when blastRadius is undefined (unknown to this write)', () => {
    expect(() =>
      assertPolicyWriteAllowed({ actionKind: 'k', blastRadius: undefined, autoApprove: true }),
    ).not.toThrow();
  });
});

describe('evaluate — S3.13 principalAutoApproveLowEnabled (AgentProfile.autoApproveLow)', () => {
  it('narrows an otherwise-allow low-blast-radius outcome to require_approval when false', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
        principalAutoApproveLowEnabled: false,
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('principal_auto_approve_low_disabled');
  });

  it('does not narrow when true — the low-blast-radius outcome resolves allow as before', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
        principalAutoApproveLowEnabled: true,
      }),
    );
    expect(result.decision).toBe('allow');
  });

  it('omitted reproduces the exact pre-S3.13 behavior — resolves allow, same as never having called it', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_workspace_policy');
  });

  it('is a no-op on a medium-blast-radius Operation — that outcome was already require_approval', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        operationAutoApprovable: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
        principalAutoApproveLowEnabled: false,
      }),
    );
    // A medium-blast-radius operation resolves allow when the workspace policy explicitly opts
    // in — principalAutoApproveLowEnabled only ever gates the low-blast-radius path.
    expect(result.decision).toBe('allow');
  });

  it('never produces allow on its own — deny/require_approval signals still take priority', () => {
    const deniedByScope = evaluate(
      baseInput({
        requesterScope: NON_COVERING_SCOPE,
        blastRadius: 'low',
        principalAutoApproveLowEnabled: true,
      }),
    );
    expect(deniedByScope.decision).toBe('deny');

    const notAutoApprovable = evaluate(
      baseInput({
        blastRadius: 'low',
        operationAutoApprovable: false,
        principalAutoApproveLowEnabled: true,
      }),
    );
    expect(notAutoApprovable.decision).toBe('require_approval');
  });
});

describe('evaluate — params carrying suspected credentials (decision 2026-10-09 "二次确认")', () => {
  it('never auto-approves, even an auto_approvable low-blast operation with an "always allow" rule', () => {
    const result = evaluate(
      baseInput({
        paramsCarrySuspectedSecrets: true,
        workspacePolicy: { scope: 'gatekeeper', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('params_carry_suspected_credentials');
  });

  it('still denies an uncovered gatekeeper (deny outranks it), and is a no-op when false', () => {
    expect(
      evaluate(baseInput({ paramsCarrySuspectedSecrets: true, requesterScope: NON_COVERING_SCOPE }))
        .decision,
    ).toBe('deny');
    expect(evaluate(baseInput({ paramsCarrySuspectedSecrets: false })).decision).toBe('allow');
  });
});

describe('evaluate — legacy 218: "always allow" applies to the definition it was given for', () => {
  const allowRule = { scope: 'gatekeeper' as const, autoApprove: true };

  it('a medium Operation goes back through approval when the rule was given for another definition', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        workspacePolicy: { ...allowRule, allowsThisDefinition: false },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('auto_approve_rule_for_another_definition');
  });

  it('the same rule allows the definition it was given for', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        workspacePolicy: { ...allowRule, allowsThisDefinition: true },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_workspace_policy');
  });

  it('a stale rule counts as no rule: a low Operation keeps the compiled-in default', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        workspacePolicy: { ...allowRule, allowsThisDefinition: false },
      }),
    );
    expect(result.decision).toBe('allow');
    expect(result.reason).toBe('auto_approved_by_operation_and_low_blast_radius_default');
  });

  it('an opt-out needs no consent and always applies', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'low',
        workspacePolicy: { scope: 'gatekeeper', autoApprove: false, allowsThisDefinition: false },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('workspace_policy_disables_auto_approve');
  });
});

describe('evaluate — legacy 1251: the workspace-wide rule behind a gate-scoped one', () => {
  const everyGateAsks = { scope: 'workspace' as const, autoApprove: false };
  const allowRule = { scope: 'gatekeeper' as const, autoApprove: true };
  const suspended = { ...allowRule, allowsThisDefinition: false };

  it.each(['low', 'medium'] as const)(
    'decides a %s Operation while the gate-scoped "always allow" is suspended',
    (blastRadius) => {
      const result = evaluate(
        baseInput({ blastRadius, workspacePolicy: suspended, everyGatePolicy: everyGateAsks }),
      );
      expect(result.decision).toBe('require_approval');
      expect(result.reason).toBe('workspace_policy_disables_auto_approve');
    },
  );

  it('does not reach under a gate-scoped rule that applies', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        workspacePolicy: allowRule,
        everyGatePolicy: everyGateAsks,
      }),
    );
    expect(result.decision).toBe('allow');
  });

  it('never turns auto-approval on (R-20 / D-15)', () => {
    const result = evaluate(
      baseInput({
        blastRadius: 'medium',
        workspacePolicy: suspended,
        everyGatePolicy: { scope: 'workspace', autoApprove: true },
      }),
    );
    expect(result.decision).toBe('require_approval');
    expect(result.reason).toBe('auto_approve_rule_for_another_definition');
  });

  // gate-scoped rule | workspace-wide rule | low, medium | high
  it.each([
    [null, false, false, false],
    [null, null, true, false],
    [null, true, true, false],
    [true, false, true, true],
    [false, true, false, false],
  ])(
    'requesterCanApprove: %s on the gate over %s for every gate → %s, at high %s',
    (gate, everyGate, belowHigh, atHigh) => {
      for (const rule of [
        allowRule,
        suspended,
        { scope: 'gatekeeper' as const, autoApprove: false },
      ]) {
        const asked = (blastRadius: 'low' | 'medium' | 'high') =>
          evaluate(
            baseInput({
              blastRadius,
              workspacePolicy: { ...rule, requesterCanApprove: gate },
              everyGatePolicy: { ...everyGateAsks, requesterCanApprove: everyGate },
            }),
          ).requesterCanApprove;
        expect([asked('low'), asked('medium'), asked('high')]).toEqual([
          belowHigh,
          belowHigh,
          atHigh,
        ]);
      }
    },
  );
});
