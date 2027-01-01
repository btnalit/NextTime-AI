import { createHash } from 'node:crypto';
import type { PackInstallStatus, PackRequirementState } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { GateTarget } from '../../adapters/gatekeeper-client/index.js';
import { getGatekeeper } from '../../governance/gatekeepers/index.js';
import type {
  ChangeGateRef,
  ChangeSource,
  CheckSourceRequirements,
  PreparedSourceRequirements,
  RequirementCheck,
  RequirementGateCheck,
  SourceRequirements,
} from '../change-plan/index.js';
import {
  type GatekeeperPlatformPolicy,
  gateConnectedByPlatform,
  readGatekeeperPlatformPolicies,
} from '../gates/index.js';
import {
  type PackRegistryOptions,
  loadPackRegistry,
  readPackDependencies,
  readPackRequirements,
} from '../packs/index.js';
import { resolveGateTarget } from './gate-target.js';
import { type GatekeeperHealth, probeGatekeeperHealth } from './gatekeeper-read-handlers.js';

/**
 * application/gateway/change-verification: what a segment's verification needs from outside the
 * ChangePlan core (S11 P1-E, `application/change-plan/verify.ts`) — the systems its source needs
 * and how each stands now. For a pack: its version's `requires.connectors`
 * (`application/packs`), where each stands in the workspace (`readPackRequirements`), and the live
 * health of each `connected` Gatekeeper, probed exactly as `get_gatekeeper` probes it — the gate's
 * own `/gate/health`, through `resolveGateTarget` and the short-timeout client of
 * `gatekeeper-read-handlers.ts`. No new call path to a gate, no new credential: the probe asks a
 * gate whether it is up, never runs an Operation. And (S11 P1-F) its version's `requires.packs`,
 * each with how the workspace has that pack now (`readPackDependencies`).
 *
 * The source version counts as found only when this deployment ships it with the same content
 * (name, version and digest): what it needs is then known.
 *
 * An admin proposal's segment (S11 AA3b-2) is its own source, so it is always found, and builds on
 * no pack. It names no systems either: what it needs is the gates what it wrote runs through
 * (legacy 630, AA5 plan F5(a) — `verify.ts`' `gatesWrittenThrough`: each Operation item's gate,
 * the gates each Worker item's version names), so its requirements are those gates, one per
 * system they belong to (`gateRequirements`), each probed the same way. The verification then
 * needs every one of them to answer (`verify.ts`).
 *
 * Legacy 1074 (site 2): everything is read on the caller's connection first — the systems, each
 * gate's address and credential (`resolveGateTarget`), the packs — and the probes run later, on no
 * connection (`PreparedSourceRequirements.ask`), so no gate is asked while the segment's row is
 * locked. `basis` is what the answers depend on, for the verification to compare under the lock.
 */

/** A gate to probe: read now, probed by `ask`. */
interface PlannedGate {
  readonly id: string;
  readonly name: string;
  readonly target: GateTarget;
}

/** A requirement as read, its gates not yet probed. */
interface PlannedRequirement {
  readonly connector: string;
  readonly state: PackRequirementState;
  readonly gates: readonly PlannedGate[];
}

interface PlannedDependency {
  readonly name: string;
  readonly minVersion: number;
  readonly status: PackInstallStatus;
  readonly installedVersion: number | null;
}

async function planGates(
  client: PoolClient,
  workspaceId: string,
  gatekeeperIds: readonly string[],
): Promise<PlannedGate[]> {
  const gates: PlannedGate[] = [];
  for (const id of gatekeeperIds) {
    const gatekeeper = await getGatekeeper(client, workspaceId, id);
    if (!gatekeeper) continue;
    gates.push({
      id,
      name: gatekeeper.name,
      target: await resolveGateTarget(client, workspaceId, gatekeeper),
    });
  }
  return gates;
}

/** What was read, with the probes still to run (see this module's comment). */
function prepared(
  sourceFound: boolean,
  requirements: readonly PlannedRequirement[],
  dependencies: readonly PlannedDependency[],
): PreparedSourceRequirements {
  // Hashed: the credentials the gates are probed with are part of what the answers depend on, and
  // need not sit in a string.
  const basis = createHash('sha256')
    .update(JSON.stringify({ sourceFound, requirements, dependencies }))
    .digest('hex');
  return {
    basis,
    // Each probe has its own short timeout and never throws; all at once, so a run takes as long
    // as its slowest gate.
    ask: async (): Promise<SourceRequirements> => ({
      sourceFound,
      requirements: await Promise.all(
        requirements.map(async (requirement) => ({
          connector: requirement.connector,
          state: requirement.state,
          gates: await Promise.all(
            requirement.gates.map(async ({ id, name, target }) => ({
              id,
              name,
              health: verifiedHealth(await probeGatekeeperHealth(target)),
            })),
          ),
        })),
      ),
      dependencies: dependencies.map((dependency) => ({ ...dependency })),
    }),
  };
}

/** What a verification records of a gate, in the three values it has had since S11 P1-E: the record
 *  is stored, and the previous release refuses to read any other value. A gate that refuses some of
 *  its own Operations (legacy 1185) is recorded `unreachable`, which here means "not confirmed
 *  usable": before the gate said so it was recorded `ok`, so a change that runs through one now
 *  fails its verification. The gate's own page says which Operations, and what to change. */
function verifiedHealth(health: GatekeeperHealth): RequirementGateCheck['health'] {
  return health === 'misconfigured' ? 'unreachable' : health;
}

/** Whether a workspace Gatekeeper can be acted through now, by the platform's cut-offs — the one
 *  rule a system's standing is read by too (`gateConnectedByPlatform`). One with neither record
 *  (registered directly, never by a deployment's own paths) has no cut-off. */
function gateUsable(policy: GatekeeperPlatformPolicy | undefined): boolean {
  return policy === undefined || gateConnectedByPlatform(policy);
}

/** An admin proposal segment's requirements (see this module's comment): the gates it runs
 *  through, grouped by the system each belongs to (a gate with no platform record goes by its own
 *  name), in system order. A system is `connected` while every one of its listed gates can be acted
 *  through, each probed; one cut off by the platform (its instance disabled, its connection
 *  suspended) or no longer there makes the system `needs_platform` — only a platform
 *  administrator brings it back — and is not probed, so the requirement is not met. One the
 *  workspace's owner detached (C-011) is the workspace's to bring back: `can_enable`, not met
 *  either. */
async function gateRequirements(
  client: PoolClient,
  workspaceId: string,
  segmentGates: readonly ChangeGateRef[],
): Promise<PlannedRequirement[]> {
  if (segmentGates.length === 0) return [];
  const policies = await readGatekeeperPlatformPolicies(client, workspaceId);
  const systems = new Map<string, { usable: string[]; cutOff: boolean; detached: boolean }>();
  for (const gate of segmentGates) {
    const gatekeeper = await getGatekeeper(client, workspaceId, gate.id);
    const policy = policies.get(gate.id);
    const connector = policy?.connector ?? gatekeeper?.name ?? gate.name;
    const system = systems.get(connector) ?? { usable: [], cutOff: false, detached: false };
    systems.set(connector, system);
    if (gatekeeper === null || !gateUsable(policy)) system.cutOff = true;
    else if (policy?.detached) system.detached = true;
    else system.usable.push(gate.id);
  }
  const requirements: PlannedRequirement[] = [];
  for (const connector of [...systems.keys()].sort()) {
    const system = systems.get(connector);
    if (!system) continue;
    requirements.push({
      connector,
      state: system.cutOff ? 'needs_platform' : system.detached ? 'can_enable' : 'connected',
      gates: await planGates(client, workspaceId, system.usable),
    });
  }
  return requirements;
}

/** `CheckSourceRequirements` for a segment of `workspaceId` (see this module's comment).
 *  `registry` says where the packs are, for tests; the deployment's own by default. */
export function sourceRequirementsChecker(
  client: PoolClient,
  workspaceId: string,
  registry: PackRegistryOptions = {},
): CheckSourceRequirements {
  return async (source: ChangeSource, segmentGates: readonly ChangeGateRef[]) => {
    // S11 AA3b-2: an admin proposal's segment is its own source (the record keeps its digest), so
    // it is found; it builds on no pack, and needs the gates what it wrote runs through (legacy 630).
    if (source.kind === 'admin_proposal') {
      return prepared(true, await gateRequirements(client, workspaceId, segmentGates), []);
    }
    const packs = await loadPackRegistry(registry);
    const version = packs
      .get(source.name)
      ?.versions.find(
        (candidate) =>
          String(candidate.version) === source.version && candidate.digest === source.digest,
      );
    if (!version) return prepared(false, [], []);
    const statuses = await readPackRequirements(client, workspaceId, version.requiredConnectors);
    const requirements: PlannedRequirement[] = [];
    for (const status of statuses) {
      requirements.push({
        connector: status.connector,
        state: status.state,
        gates: await planGates(
          client,
          workspaceId,
          status.gatekeepers.map((gate) => gate.id),
        ),
      });
    }
    const dependencies = (
      await readPackDependencies(client, workspaceId, packs, version.requiredPacks)
    ).map(({ name, minVersion, status, installedVersion }) => ({
      name,
      minVersion,
      status,
      installedVersion,
    }));
    return prepared(true, requirements, dependencies);
  };
}
