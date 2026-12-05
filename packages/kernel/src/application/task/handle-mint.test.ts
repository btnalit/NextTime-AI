import { randomUUID } from 'node:crypto';
import {
  CAPABILITY_REGISTRY,
  type CapabilityScope,
  type HandleClaims,
  WORKER_DERIVATION_CAPABILITY_NAMES,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  HandleIssuanceError,
  WORKER_CEILING_CAPABILITIES,
  WORKER_INFRASTRUCTURE_CAPABILITY_NAMES,
  adminAgentScope,
  entryScope,
  generateEphemeralHandleKeyPair,
  isExecuteClassCapability,
  verifyHandle,
} from '../../governance/capability/index.js';
import {
  type DeclaredGateRecord,
  EMPTY_CAPABILITY_SCOPE,
  type MintWorkerRunHandleInput,
  computeChildHandleScope,
  defaultWorkerCapabilities,
  mintWorkerRunHandle,
  resolveParentAuthorityWithBasis,
  resolveRequestedGateIds,
} from './handle-mint.js';
import { InvokeWorkerAttenuationError, InvokeWorkerValidationError } from './types.js';

/**
 * application/task/handle-mint.test: pure, no-DB unit tests for `computeChildHandleScope` — the
 * literal mechanism behind docs/development-tasks.md S2.7's acceptance criterion "入口 Handle 请求
 * 含 execute 的子 Handle 被拒" (see handle-mint.ts's own module doc comment for the full rule).
 */

describe('computeChildHandleScope', () => {
  it('narrows to the intersection of declared capabilities and the worker ceiling (drops an unregistered name)', () => {
    const scope = computeChildHandleScope({
      parentAuthority: 'unconstrained',
      declaredCapabilities: ['get_object', 'not_a_real_capability'],
      declaredGates: [],
    });
    // S2.9: list_allowed_operations/report_task_result are force-unioned in unconditionally (see
    // handle-mint.ts's own doc comment) — with `unconstrained` authority every non-execute-class
    // name passes through, so both appear here alongside the explicitly declared `get_object`.
    expect(scope.capabilities).toEqual([
      'get_object',
      'list_allowed_operations',
      'report_task_result',
      // Legacy 155: a Worker reports its run's tool calls — its own run only, by `claims.sid`.
      'report_tool_calls',
      // S2.12 host run: a Worker reads its own Task on `context` — infrastructure, not a need.
      'get_task',
      // Leftover 98: worker mode's observe-class gate tools call it.
      'observe_operation',
    ]);
  });

  // Legacy 642 (external review 2026-12-05, X2): a Worker whose definition declares no
  // `capabilities` — the built-in packs' ops-runner and knowledge-researcher — starts no Worker of
  // its own. Worker mode has no tool for either name, but its container can call the kernel with
  // the run's Handle, and a Worker holding `invoke_worker` and a gate hands `request_action` to
  // the Worker it starts (`delegatedRequestAction`). The integration test of the minted Handle
  // and the call is application/gateway/default-worker-derivation.integration.test.ts.
  describe('the default leaves out starting Workers (legacy 642)', () => {
    it('both names are in the Worker ceiling and neither is execute-class — the default leaves them out by name', () => {
      for (const name of WORKER_DERIVATION_CAPABILITY_NAMES) {
        expect(WORKER_CEILING_CAPABILITIES).toContain(name);
        expect(isExecuteClassCapability(name)).toBe(false);
        expect(defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES)).not.toContain(name);
      }
      expect([...WORKER_DERIVATION_CAPABILITY_NAMES].sort()).toEqual([
        'find_workers',
        'invoke_worker',
      ]);
    });

    it('is the ceiling less every execute-class name and those two, nothing else', () => {
      expect([...defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES)].sort()).toEqual(
        WORKER_CEILING_CAPABILITIES.filter(
          (name) =>
            !isExecuteClassCapability(name) && !WORKER_DERIVATION_CAPABILITY_NAMES.has(name),
        ).sort(),
      );
    });

    it('a member’s entry agent delegating with a gate: the default Worker holds the gate but neither name nor request_action; a definition that declares them still nests', () => {
      const parentAuthority = entryScope(
        { resources: { gatekeeper: ['gk-1'] } },
        { role: 'member' },
      );
      expect(parentAuthority.capabilities).toEqual(
        expect.arrayContaining(['invoke_worker', 'find_workers']),
      );
      const plain = computeChildHandleScope({
        parentAuthority,
        declaredCapabilities: defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
        declaredGates: ['gk-1'],
      });
      expect(plain.capabilities).not.toContain('invoke_worker');
      expect(plain.capabilities).not.toContain('find_workers');
      expect(plain.capabilities).not.toContain('request_action');
      expect(plain.resources.gatekeeper).toEqual(['gk-1']);

      const nesting = computeChildHandleScope({
        parentAuthority,
        declaredCapabilities: ['get_object', 'find_workers', 'invoke_worker'],
        declaredGates: ['gk-1'],
      });
      expect(nesting.capabilities).toEqual(
        expect.arrayContaining(['find_workers', 'invoke_worker']),
      );
    });
  });

  // Leftover 98: worker mode routes observe-class gate tools through `observe_operation` (entry /
  // interactive modes already did), so the Worker capability ceiling carries it — read-only,
  // approval-exempt — and every child Handle gets it whenever its parent holds it (I13), even from
  // a definition whose explicit `capabilities` list predates it. It never brings gate scope along.
  describe('observe_operation for Workers (leftover 98)', () => {
    it('is in the Worker ceiling and in the non-execute default, never execute-class', () => {
      expect(WORKER_CEILING_CAPABILITIES).toContain('observe_operation');
      expect(defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES)).toContain('observe_operation');
      expect(isExecuteClassCapability('observe_operation')).toBe(false);
      expect(WORKER_INFRASTRUCTURE_CAPABILITY_NAMES).toContain('observe_operation');
    });

    it('an ungranted member’s entry Handle (the real entry ceiling, no gate) passes it to a default Worker — with no gate scope and no request_action', () => {
      const entryNoGrant = entryScope({}, { role: 'member' });
      expect(entryNoGrant.capabilities).toContain('observe_operation');
      const child = computeChildHandleScope({
        parentAuthority: entryNoGrant,
        declaredCapabilities: defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
        declaredGates: ['gk-ungranted'],
      });
      expect(child.capabilities).toContain('observe_operation');
      expect(child.capabilities).not.toContain('request_action');
      expect(child.resources.gatekeeper).toBeUndefined();
      // I13: every child capability is one the parent holds.
      for (const capability of child.capabilities) {
        expect(entryNoGrant.capabilities).toContain(capability);
      }
    });

    it('a definition whose explicit list omits it (published before leftover 98) still gets it', () => {
      const child = computeChildHandleScope({
        parentAuthority: entryScope(
          { resources: { gatekeeper: ['gk-granted'] } },
          { role: 'member' },
        ),
        declaredCapabilities: ['get_object', 'request_action'],
        declaredGates: ['gk-granted'],
      });
      expect(child.capabilities).toContain('observe_operation');
      expect(child.capabilities).toContain('request_action');
      expect(child.resources.gatekeeper).toEqual(['gk-granted']);
    });

    it('is only passed on when the parent holds it — a parent scope without it yields a child without it', () => {
      const child = computeChildHandleScope({
        parentAuthority: { capabilities: ['get_object', 'invoke_worker'], resources: {} },
        declaredCapabilities: ['get_object', 'observe_operation'],
        declaredGates: [],
      });
      expect(child.capabilities).not.toContain('observe_operation');
    });

    it('a Worker holding it passes it to a grandchild; an ungranted member’s execute need is still refused', () => {
      const child = computeChildHandleScope({
        parentAuthority: entryScope({}, { role: 'member' }),
        declaredCapabilities: defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
        declaredGates: ['gk-ungranted'],
      });
      const grandchild = computeChildHandleScope({
        parentAuthority: child,
        declaredCapabilities: ['get_object'],
        declaredGates: ['gk-ungranted'],
      });
      expect(grandchild.capabilities).toContain('observe_operation');
      expect(grandchild.resources.gatekeeper).toBeUndefined();
      expect(() =>
        computeChildHandleScope({
          parentAuthority: entryScope({}, { role: 'member' }),
          declaredCapabilities: ['request_action'],
          declaredGates: ['gk-ungranted'],
        }),
      ).toThrow(InvokeWorkerAttenuationError);
    });
  });

  it('entry Handle (no execute-class capability in scope) requesting an execute-class capability is rejected — S2.7 acceptance', () => {
    const entryLikeScope = {
      capabilities: ['get_object', 'traverse', 'invoke_worker'], // never <gate>.<op>:execute
      resources: {},
    };
    expect(() =>
      computeChildHandleScope({
        parentAuthority: entryLikeScope,
        declaredCapabilities: ['get_object', '<gate>.<op>:execute'],
        declaredGates: [],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('request_action is also treated as execute-class and rejected the same way when the parent holds no gate resources', () => {
    const entryLikeScope = { capabilities: ['get_object'], resources: {} };
    expect(() =>
      computeChildHandleScope({
        parentAuthority: entryLikeScope,
        declaredCapabilities: ['request_action'],
        declaredGates: [],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  // Spec correction (S2.12 / G1): the right to *propose* on a gate is delegated with the gate
  // resource. An entry Handle never holds `request_action` by name, but it carries the gates its
  // user was granted via connect_gatekeeper — a Worker it invokes may request actions on exactly
  // those gates (execution still goes through policy/approval), and on nothing else.
  it('an entry Handle granted gate X can mint a Worker that holds request_action scoped to X', () => {
    const entryScopeWithGate = {
      capabilities: ['get_object', 'invoke_worker'],
      resources: { gatekeeper: ['gk-x'] },
    };
    const child = computeChildHandleScope({
      parentAuthority: entryScopeWithGate,
      declaredCapabilities: ['get_object', 'request_action'],
      declaredGates: ['gk-x'],
    });
    expect(child.capabilities).toContain('request_action');
    expect(child.capabilities).not.toContain('<gate>.<op>:execute');
    expect(child.resources.gatekeeper).toEqual(['gk-x']);
  });

  it('an entry Handle granted gate X is still rejected for a Worker that needs request_action on gate Y', () => {
    const entryScopeWithGate = {
      capabilities: ['get_object', 'invoke_worker'],
      resources: { gatekeeper: ['gk-x'] },
    };
    expect(() =>
      computeChildHandleScope({
        parentAuthority: entryScopeWithGate,
        declaredCapabilities: ['request_action'],
        declaredGates: ['gk-y'],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('gate resources never delegate the direct <gate>.<op>:execute projection by name', () => {
    const entryScopeWithGate = {
      capabilities: ['get_object', 'invoke_worker'],
      resources: { gatekeeper: ['gk-x'] },
    };
    expect(() =>
      computeChildHandleScope({
        parentAuthority: entryScopeWithGate,
        declaredCapabilities: ['<gate>.<op>:execute'],
        declaredGates: ['gk-x'],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('a non-execute-class capability the parent lacks is silently dropped, not rejected', () => {
    const parentScope = { capabilities: ['get_object'], resources: {} };
    const scope = computeChildHandleScope({
      parentAuthority: parentScope,
      declaredCapabilities: ['get_object', 'propose_skill'], // propose_skill not held by parent
      declaredGates: [],
    });
    expect(scope.capabilities).toEqual(['get_object']);
  });

  // Design doc §11 "门上的观察" (D4 revoked 2026-09-27): an observe-only Worker that declares a gate
  // its member was never granted is still delegable and still reaches that gate — by observation,
  // which `observeRefusal` decides with no gate scope (request_action's observe branch,
  // list_allowed_operations; pinned in request-action.integration.test.ts). The gate stays OUT of
  // the child's `resources.gatekeeper`: that list is execute authority, and putting an ungranted
  // gate in it would let a grandchild obtain `request_action` on it (`delegatedRequestAction`).
  it('an observe-only Worker declaring an ungranted gate is delegable; the gate never enters the child’s execute scope', () => {
    const entryScopeWithGate = {
      capabilities: ['get_object', 'invoke_worker', 'list_allowed_operations', 'get_task'],
      resources: { gatekeeper: ['gk-granted'] },
    };
    const child = computeChildHandleScope({
      parentAuthority: entryScopeWithGate,
      declaredCapabilities: ['get_object', 'invoke_worker'],
      declaredGates: ['gk-granted', 'gk-observe-only'],
    });
    expect(child.resources.gatekeeper).toEqual(['gk-granted']);
    expect(child.capabilities).not.toContain('request_action');

    // No Grant at all: still delegable (observation needs none), and still no execute scope.
    const noGrant = computeChildHandleScope({
      parentAuthority: { capabilities: ['get_object', 'invoke_worker'], resources: {} },
      declaredCapabilities: ['get_object', 'invoke_worker'],
      declaredGates: ['gk-observe-only'],
    });
    expect(noGrant.resources.gatekeeper).toBeUndefined();

    // Escalation guard: that child invoking a grandchild that declares request_action on the
    // ungranted gate is refused — it never held the gate as execute authority to pass on.
    expect(() =>
      computeChildHandleScope({
        parentAuthority: child,
        declaredCapabilities: ['request_action'],
        declaredGates: ['gk-observe-only'],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('a Worker Handle that already holds the execute-class capability can pass it to a child', () => {
    const workerScope = {
      capabilities: ['get_object', '<gate>.<op>:execute'],
      resources: { gatekeeper: ['gk-1'] },
    };
    const scope = computeChildHandleScope({
      parentAuthority: workerScope,
      declaredCapabilities: ['get_object', '<gate>.<op>:execute'],
      declaredGates: ['gk-1'],
    });
    expect(scope.capabilities).toContain('<gate>.<op>:execute');
    expect(scope.resources.gatekeeper).toEqual(['gk-1']);
  });

  it('requesting a gate not covered by the parent scope is rejected when execute-class capabilities are involved', () => {
    const workerScope = {
      capabilities: ['<gate>.<op>:execute'],
      resources: { gatekeeper: ['gk-1'] },
    };
    expect(() =>
      computeChildHandleScope({
        parentAuthority: workerScope,
        declaredCapabilities: ['<gate>.<op>:execute'],
        declaredGates: ['gk-1', 'gk-2'],
        requestedGates: ['gk-2'],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('requesting a gate the WorkerDefinition itself never declared is a validation error, not attenuation', () => {
    expect(() =>
      computeChildHandleScope({
        parentAuthority: 'unconstrained',
        declaredCapabilities: ['get_object'],
        declaredGates: ['gk-1'],
        requestedGates: ['gk-not-declared'],
      }),
    ).toThrow(InvokeWorkerValidationError);
  });

  it('unconstrained (human/owner root call) skips the subset check entirely, including for execute-class capabilities', () => {
    const scope = computeChildHandleScope({
      parentAuthority: 'unconstrained',
      declaredCapabilities: ['get_object', '<gate>.<op>:execute'],
      declaredGates: ['gk-1'],
    });
    expect(scope.capabilities).toContain('<gate>.<op>:execute');
    expect(scope.resources.gatekeeper).toEqual(['gk-1']);
  });

  it('an empty scope (non-owner human, or a caller with nothing) rejects any execute-class need', () => {
    expect(() =>
      computeChildHandleScope({
        parentAuthority: EMPTY_CAPABILITY_SCOPE,
        declaredCapabilities: ['<gate>.<op>:execute'],
        declaredGates: ['gk-1'],
      }),
    ).toThrow(InvokeWorkerAttenuationError);
  });

  it('defaults requestedGates to every declared gate when omitted', () => {
    const scope = computeChildHandleScope({
      parentAuthority: 'unconstrained',
      declaredCapabilities: ['get_object'],
      declaredGates: ['gk-1', 'gk-2'],
    });
    expect(scope.resources.gatekeeper).toEqual(['gk-1', 'gk-2']);
  });

  it('never returns a capability outside WORKER_CEILING_CAPABILITIES', () => {
    const scope = computeChildHandleScope({
      parentAuthority: 'unconstrained',
      declaredCapabilities: [...WORKER_CEILING_CAPABILITIES, 'grant_capability'], // human-only, must be filtered
      declaredGates: [],
    });
    expect(scope.capabilities).not.toContain('grant_capability');
    for (const capability of scope.capabilities) {
      expect(WORKER_CEILING_CAPABILITIES).toContain(capability);
    }
  });

  // S11 GO5c (plan §4.4): the entry agent proposes goals and reads its person's; a Worker does
  // neither — a step's Worker that could propose goals would start teams outside the advancer.
  describe('goals: entry only (GO5c)', () => {
    const goalCapabilities = CAPABILITY_REGISTRY.filter((c) => c.group === 'goal').map(
      (c) => c.name,
    );
    const entryGoalNames = [
      'propose_goal',
      'get_goal',
      'list_goals',
      'get_goal_revision',
      'list_goal_unresolved_actions',
      'find_goal_precedents',
    ];

    it("a member's entry Handle holds propose_goal and the goal reads, and no goal operation", () => {
      const entry = entryScope({}, { role: 'member' });
      expect(goalCapabilities.filter((name) => entry.capabilities.includes(name)).sort()).toEqual(
        [...entryGoalNames].sort(),
      );
    });

    it('the Worker ceiling holds no goal capability, and a definition declaring one gets none', () => {
      expect(goalCapabilities.filter((name) => WORKER_CEILING_CAPABILITIES.includes(name))).toEqual(
        [],
      );
      const child = computeChildHandleScope({
        parentAuthority: entryScope({}, { role: 'member' }),
        declaredCapabilities: ['get_object', ...entryGoalNames],
        declaredGates: [],
      });
      for (const name of goalCapabilities) {
        expect(child.capabilities).not.toContain(name);
      }
      expect(child.capabilities).toContain('get_object');
    });
  });

  // S11 AA5a-1 (the AA5 plan's F2): a Worker the admin agent starts with `invoke_worker` gets a
  // Worker's ceiling — never what only an admin agent calls, and never its proposals — whatever
  // its definition declares and whatever the admin agent's own Handle holds.
  describe('a Worker the admin agent starts (AA5a-1)', () => {
    const adminOnly = CAPABILITY_REGISTRY.filter((c) => c.adminAgentOnly).map((c) => c.name);

    it('the Worker ceiling holds nothing only an admin agent calls', () => {
      expect(adminOnly.length).toBeGreaterThan(0);
      expect(adminOnly.filter((name) => WORKER_CEILING_CAPABILITIES.includes(name))).toEqual([]);
    });

    it("a definition declaring them gets none, from the admin agent's full Handle", () => {
      const parent = adminAgentScope({ gatekeeper: ['gk-1'] });
      expect(parent.capabilities).toContain('invoke_worker');
      const child = computeChildHandleScope({
        parentAuthority: parent,
        declaredCapabilities: [
          'get_object',
          ...adminOnly,
          'invoke_worker',
          'request_connection',
          'propose_admin_proposal',
        ],
        declaredGates: ['gk-1'],
      });
      for (const name of [...adminOnly, 'request_connection', 'propose_admin_proposal']) {
        expect(child.capabilities, name).not.toContain(name);
      }
      expect(child.capabilities).toContain('get_object');
      expect(child.capabilities.every((name) => WORKER_CEILING_CAPABILITIES.includes(name))).toBe(
        true,
      );
    });

    it('keeps every piece of Worker infrastructure: the Worker reads its Task and reports its result', () => {
      // A definition declaring only what it acts with (the ops-runner shape): the infrastructure is
      // force-declared, then intersected with the admin agent's Handle like everything else.
      const child = computeChildHandleScope({
        parentAuthority: adminAgentScope({ gatekeeper: ['gk-1'] }),
        declaredCapabilities: ['request_action'],
        declaredGates: ['gk-1'],
      });
      for (const name of WORKER_INFRASTRUCTURE_CAPABILITY_NAMES) {
        expect(child.capabilities, name).toContain(name);
      }
      expect(child.capabilities).toContain('request_action');
      expect(child.resources.gatekeeper).toEqual(['gk-1']);
    });
  });
});

// -------------------------------------------------------------------------------------------
// resolveRequestedGateIds — R4 (leftover audit "invoke_worker 接受门名"): a caller-supplied gate
// may be a declared id (unchanged) or a name that resolves to exactly one declared Gatekeeper.
// -------------------------------------------------------------------------------------------

describe('resolveRequestedGateIds', () => {
  const docker: DeclaredGateRecord = { id: 'gk-docker-id', name: 'docker' };
  const ragflow: DeclaredGateRecord = { id: 'gk-ragflow-id', name: 'ragflow' };
  const dupe: DeclaredGateRecord = { id: 'gk-docker-2-id', name: 'docker' }; // same name, different id

  it('id: a value that is already a declared Gatekeeper id passes through unchanged', () => {
    expect(resolveRequestedGateIds(['gk-docker-id'], [docker, ragflow])).toEqual(['gk-docker-id']);
  });

  it('unique name: a value that names exactly one declared Gatekeeper resolves to its id', () => {
    expect(resolveRequestedGateIds(['docker'], [docker, ragflow])).toEqual(['gk-docker-id']);
    expect(resolveRequestedGateIds(['ragflow'], [docker, ragflow])).toEqual(['gk-ragflow-id']);
  });

  it('ambiguous name: two declared Gatekeepers share the requested name -> InvokeWorkerValidationError listing both candidates', () => {
    expect(() => resolveRequestedGateIds(['docker'], [docker, dupe, ragflow])).toThrow(
      InvokeWorkerValidationError,
    );
    try {
      resolveRequestedGateIds(['docker'], [docker, dupe, ragflow]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvokeWorkerValidationError);
      const message = (err as Error).message;
      expect(message).toContain('docker (gk-docker-id)');
      expect(message).toContain('docker (gk-docker-2-id)');
    }
  });

  it('unknown: a value matching neither a declared id nor any declared name -> InvokeWorkerValidationError listing every declared id+name', () => {
    try {
      resolveRequestedGateIds(['ssh'], [docker, ragflow]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvokeWorkerValidationError);
      const message = (err as Error).message;
      expect(message).toContain('"ssh"');
      expect(message).toContain('docker (gk-docker-id)');
      expect(message).toContain('ragflow (gk-ragflow-id)');
    }
  });

  it('unknown against no declared gates at all still names the requested value, not a bare "not found"', () => {
    try {
      resolveRequestedGateIds(['ssh'], []);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvokeWorkerValidationError);
      expect((err as Error).message).toContain('(none declared)');
    }
  });

  it('resolves a mix of ids and names in one call, independently', () => {
    expect(resolveRequestedGateIds(['gk-ragflow-id', 'docker'], [docker, ragflow])).toEqual([
      'gk-ragflow-id',
      'gk-docker-id',
    ]);
  });
});

// -------------------------------------------------------------------------------------------
// mintWorkerRunHandle — lane-1 P2 follow-up fix: the same Date.now()-then-await-then-Date.now()
// rounding race handles.test.ts's `attenuate` test covers, reproduced here against
// mintWorkerRunHandle's own two reads (parentRemainingSeconds above, issueHandle's own iatSeconds
// after the session INSERT round trip below).
// -------------------------------------------------------------------------------------------

interface FakeSessionRow {
  workspaceId: string;
  onBehalfOf: string;
}

interface FakeHandleRow {
  workspace_id: string;
  session_id: string;
  on_behalf_of: string;
  parent_jti: string | null;
  scope: CapabilityScope;
  expires_at: string;
}

/** A tiny in-memory stand-in for `sessions` + `capability_handles`, matched against the exact
 *  small set of SQL statements mintWorkerRunHandle (session INSERT) and issueHandle (session
 *  SELECTs, issuance locks, authority read, capability_handles INSERT) issue — same pattern as governance/capability/
 *  handles.test.ts's own `createFakeCapabilityClient`. */
function createFakeMintClient() {
  const sessions = new Map<string, FakeSessionRow>();
  const handles = new Map<string, FakeHandleRow>();

  const query = vi.fn(async (text: string, params: unknown[] = []) => {
    const sql = text.trim();

    if (sql.startsWith('insert into sessions')) {
      const [workspaceId, , onBehalfOf] = params as [string, string, string];
      // A real UUID — HandleClaimsSchema validates `sid` as a uuid string.
      const id = randomUUID();
      sessions.set(id, { workspaceId, onBehalfOf });
      return { rows: [{ id }], rowCount: 1 };
    }

    // Legacy 702: issueHandle's unlocked lookup of where the session acts, its issuance locks
    // (governance 0043) and its authority re-read under them — an enabled owner with no user.
    if (sql.startsWith('select workspace_id, on_behalf_of from sessions')) {
      const [sessionId] = params as [string];
      const row = sessions.get(sessionId);
      return {
        rows: row ? [{ workspace_id: row.workspaceId, on_behalf_of: row.onBehalfOf }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.startsWith('select lock_issuing_authority(')) {
      return { rows: [{ user_id: null }], rowCount: 1 };
    }

    if (sql.startsWith('select p.role, p.user_id,')) {
      return { rows: [{ role: 'owner', user_id: null, disabled: false }], rowCount: 1 };
    }

    if (sql.startsWith('select workspace_id, on_behalf_of, kind, status from sessions')) {
      const [sessionId] = params as [string];
      const row = sessions.get(sessionId);
      return {
        rows: row
          ? [
              {
                workspace_id: row.workspaceId,
                on_behalf_of: row.onBehalfOf,
                kind: 'worker_run',
                status: 'active',
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      sql.startsWith('select revoked_at is not null as revoked, session_id from capability_handles')
    ) {
      const [, jti] = params as [string, string];
      const row = handles.get(jti);
      return {
        rows: row ? [{ revoked: false, session_id: row.session_id }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.startsWith('insert into capability_handles')) {
      const [workspaceId, jti, sessionId, onBehalfOf, parentJti, scopeJson, expiresAt] = params as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
      ];
      handles.set(jti, {
        workspace_id: workspaceId,
        session_id: sessionId,
        on_behalf_of: onBehalfOf,
        parent_jti: parentJti,
        scope: JSON.parse(scopeJson) as CapabilityScope,
        expires_at: expiresAt,
      });
      return { rows: [], rowCount: 1 };
    }

    // M1: issueHandle reads the workspace's allowed models — no policy row, every model allowed.
    if (
      sql.startsWith('select workspace_id, allowed_models,') &&
      sql.includes('from agent_policies')
    ) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`fake mint client: unhandled query: ${sql}`);
  });

  const client = { query } as unknown as PoolClient;
  return { client, sessions, handles };
}

describe('mintWorkerRunHandle', () => {
  it('lane-1 P2 follow-up fix: a Date.now() step between parentRemainingSeconds and issueHandle’s own never lets the child’s expires_at exceed the parent’s (rounding race, governance/0008’s trigger)', async () => {
    const { client, handles } = createFakeMintClient();
    const { privateKey, publicKey } = await generateEphemeralHandleKeyPair();
    const workspaceId = randomUUID();
    const onBehalfOf = randomUUID();

    const parentExpSeconds = Math.floor(Date.now() / 1000) + 3600;
    const parentJti = randomUUID();

    const input: MintWorkerRunHandleInput = {
      onBehalfOf,
      parentClaims: { jti: parentJti, exp: parentExpSeconds },
      scope: { capabilities: ['get_object'], resources: {} },
      ttlSeconds: 3600, // >= the parent's remaining ttl — the worst case for this race
      privateKey,
      basis: { kind: 'role', role: 'owner', credential: null },
    };

    // Same monotonically-advancing fake clock as handles.test.ts's `attenuate` race test: every
    // Date.now() call sees strictly more elapsed time than the one before it (1.5s/call, forcing
    // at least one whole-second Math.floor shift), regardless of how many calls land in between.
    const realNow = Date.now();
    let calls = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return realNow + calls * 1500;
    });

    let child: Awaited<ReturnType<typeof mintWorkerRunHandle>>;
    try {
      child = await mintWorkerRunHandle(client, workspaceId, input);
    } finally {
      nowSpy.mockRestore();
    }

    const parentExpiresAtMs = parentExpSeconds * 1000;
    expect(child.expiresAt.getTime()).toBeLessThanOrEqual(parentExpiresAtMs);

    const childClaims = await verifyHandle(child.token, {
      publicKey,
      isRevoked: async () => false,
    });
    expect(childClaims.exp).toBeLessThanOrEqual(parentExpSeconds);
    expect(childClaims.par).toBe(parentJti);

    const dbRow = handles.get(child.jti);
    expect(dbRow).toBeDefined();
    expect(new Date(dbRow?.expires_at ?? 0).getTime()).toBeLessThanOrEqual(parentExpiresAtMs);
  });

  it('lane-1 P2 follow-up fix: an already-expired parent throws HandleIssuanceError instead of minting an over-long child', async () => {
    const { client, handles } = createFakeMintClient();
    const { privateKey } = await generateEphemeralHandleKeyPair();
    const workspaceId = randomUUID();
    const onBehalfOf = randomUUID();

    // Expired 10 seconds ago — parentRemainingSeconds is strongly negative, so (with the
    // Math.max(..., 1) floor removed) ttlSeconds flows through unmodified into issueHandle's own
    // `ttlSeconds must be a positive number` check. Before this fix, the floor would have
    // manufactured a 1-second-TTL child anyway — silently minting a Handle under an authority
    // that had already run out.
    const parentExpSeconds = Math.floor(Date.now() / 1000) - 10;

    const input: MintWorkerRunHandleInput = {
      onBehalfOf,
      parentClaims: { jti: randomUUID(), exp: parentExpSeconds },
      scope: { capabilities: ['get_object'], resources: {} },
      ttlSeconds: 300,
      privateKey,
      basis: { kind: 'role', role: 'owner', credential: null },
    };

    await expect(mintWorkerRunHandle(client, workspaceId, input)).rejects.toThrow(
      HandleIssuanceError,
    );
    expect(handles.size).toBe(0);
  });
});

describe('resolveParentAuthorityWithBasis — what a Worker minted by invoke_worker is issued under (legacy 702, #1152 review P2-1)', () => {
  function roleClient(role: string | undefined): {
    readonly client: PoolClient;
    readonly query: ReturnType<typeof vi.fn>;
  } {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('select role from principals')) {
        return { rows: role === undefined ? [] : [{ role }], rowCount: role === undefined ? 0 : 1 };
      }
      throw new Error(`unhandled query: ${sql}`);
    });
    return { client: { query } as unknown as PoolClient, query };
  }

  it("a Handle-channel caller: its own Handle (parent basis, by the caller's jti) — so a caller Handle revoked between authorisation and spawn is refused under the lock, whatever the new session", async () => {
    const { client, query } = roleClient('owner');
    const now = Math.floor(Date.now() / 1000);
    const claims: HandleClaims = {
      ws: randomUUID(),
      sid: randomUUID(),
      obo: randomUUID(),
      scope: { capabilities: ['get_object'], resources: {} },
      jti: randomUUID(),
      iat: now,
      exp: now + 600,
    };

    const resolved = await resolveParentAuthorityWithBasis(client, claims.ws, {
      principalId: claims.obo,
      channel: 'handle',
      claims,
    });

    expect(resolved.basis).toEqual({ kind: 'parent', parentJti: claims.jti });
    expect(resolved.authority).toEqual(claims.scope);
    expect(query).not.toHaveBeenCalled();
  });

  it("a human-channel caller: the role read here (role basis); an owner's authority is unconstrained, anyone else's empty", async () => {
    const owner = await resolveParentAuthorityWithBasis(roleClient('owner').client, randomUUID(), {
      principalId: randomUUID(),
      channel: 'human',
    });
    expect(owner).toEqual({
      authority: 'unconstrained',
      basis: { kind: 'role', role: 'owner', credential: null },
    });

    const builder = await resolveParentAuthorityWithBasis(
      roleClient('builder').client,
      randomUUID(),
      { principalId: randomUUID(), channel: 'human' },
    );
    expect(builder).toEqual({
      authority: EMPTY_CAPABILITY_SCOPE,
      basis: { kind: 'role', role: 'builder', credential: null },
    });
  });

  it('a human-channel caller not in the workspace is a validation error, not an empty basis', async () => {
    await expect(
      resolveParentAuthorityWithBasis(roleClient(undefined).client, randomUUID(), {
        principalId: randomUUID(),
        channel: 'human',
      }),
    ).rejects.toThrow(InvokeWorkerValidationError);
  });
});
