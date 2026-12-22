import type { PoolClient } from 'pg';
import {
  endActivity,
  recordSourceObservation,
  startActivity,
} from '../../substrate/epistemic/index.js';
import type { CallerPrincipal } from '../../substrate/graph/index.js';
import { currentPrincipalId } from '../chat/index.js';
import {
  findWorkerRunBySessionId,
  findWorkerRunSource,
  getOrCreateWorkerRunSource,
} from '../task/index.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityHandlerContext } from './capability-handler.js';
import { assertActivityStartedByCaller } from './provenance-anchor-guard.js';

/**
 * application/gateway/fact-author: whose word a Fact written or retired by a direct graph call is
 * (`assert_fact` / `supersede_fact` / `invalidate_fact`).
 *
 * A Handle's `obo` answers what the call may do and see (I13). Who says the Fact is another
 * question: a Worker's Handle acts for a person, but what the Worker concludes is not that
 * person's word. So a Worker run's direct writes are recorded exactly as the Facts of its result
 * contract are (`application/task/result.ts`):
 *
 * - `asserted_by` and the Activity's `started_by` are the run's agent Principal, whose kind makes
 *   the Fact `inferred` (§5.6);
 * - the Activity observes the run's own `worker_run` Source, so the Fact's origin (I5) is this run:
 *   a different value than the person's, or than another run's, opens a Conflict;
 * - the person it acts for is on the Activity (`onBehalfOf`), as on the audit row.
 *
 * Every other caller — a person, a service's Handle or API key — speaks for itself.
 */

/** The WorkerRun behind a call, and the person it acts for. */
interface AuthoringRun {
  readonly workerRunId: string;
  readonly taskId: string;
  readonly onBehalfOf: string;
}

export interface FactAuthor {
  /** The Principal a write is recorded under — the caller of the graph store. */
  readonly principalId: string;
  /** Set when a Worker run makes the call. */
  readonly run?: AuthoringRun;
}

/** The session kind a WorkerRun's Handle is issued under. */
const WORKER_RUN_SESSION_KIND = 'worker_run';

/** Who writes in this call. A Worker run whose agent Principal cannot be told is refused: its
 *  Facts would otherwise be recorded as the person's. */
export async function resolveFactAuthor(
  client: PoolClient,
  workspaceId: string,
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): Promise<FactAuthor> {
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));
  const sessionId = ctx?.channel === 'handle' ? ctx.claims?.sid : undefined;
  if (sessionId === undefined) return { principalId };
  // `undefined`: dispatch read no kind (a context built outside it), so the run is looked for.
  const kind = ctx?.handleSessionKind;
  if (kind !== undefined && kind !== WORKER_RUN_SESSION_KIND) return { principalId };

  const run = await findWorkerRunBySessionId(client, workspaceId, sessionId);
  if (run === null) {
    if (kind === undefined) return { principalId };
    throw new ForbiddenError(
      `${capability}: the calling Handle’s session has no WorkerRun — nothing to attribute the Fact to`,
    );
  }
  if (run.agentPrincipalId === null) {
    throw new Error(
      `${capability}: WorkerRun ${run.id} has no agent_principal_id — cannot attribute the Fact`,
    );
  }
  return {
    principalId: run.agentPrincipalId,
    run: { workerRunId: run.id, taskId: run.taskId, onBehalfOf: principalId },
  };
}

/** `author` as the graph store's caller for retiring a Fact: a run's own origin is its Source. */
export async function retiringCaller(
  client: PoolClient,
  workspaceId: string,
  author: FactAuthor,
): Promise<CallerPrincipal> {
  if (author.run === undefined) return { id: author.principalId };
  const sourceId = await findWorkerRunSource(client, workspaceId, author.run.workerRunId);
  return { id: author.principalId, runSourceId: sourceId ?? null };
}

export interface FactWriteActivity {
  readonly activityId: string;
  /** What the Fact points at so `explain` narrows to it: a run's own Observation. */
  readonly observationId?: string;
  /** Ends the Activity this call started; does nothing for one the caller named, whose lifecycle
   *  is the caller's to manage. */
  readonly end: () => Promise<void>;
}

/** Resolves the Activity a single ad-hoc Fact write traces to (I3) — the caller's own
 *  `activityId` when given, or a fresh one started around just this one write.
 *
 *  A given `activityId` must be one the caller started (R-02 / D-03, `provenance-anchor-guard.ts`):
 *  writing on someone else's Activity would borrow their origin and supersede their Fact without a
 *  Conflict (I5). A Worker run names none: the person's Activities are not its own, and its own
 *  each carry the platform's record of the run. */
export async function resolveWriteActivity(
  client: PoolClient,
  workspaceId: string,
  author: FactAuthor,
  capability: 'assert_fact' | 'supersede_fact',
  given: string | undefined,
): Promise<FactWriteActivity> {
  const { principalId, run } = author;
  if (given !== undefined) {
    if (run !== undefined) {
      throw new ForbiddenError(
        `${capability}: a Worker run’s Facts are recorded on an Activity of the run’s own — omit activityId to have this call start it`,
      );
    }
    await assertActivityStartedByCaller(client, workspaceId, capability, principalId, given);
    return { activityId: given, end: async () => {} };
  }

  const activity = await startActivity(client, workspaceId, {
    kind: `meta.${capability}`,
    principalId,
    ...(run === undefined ? {} : { metadata: { ...run } }),
  });
  const end = async () => {
    await endActivity(client, workspaceId, activity.id, 'completed');
  };
  if (run === undefined) return { activityId: activity.id, end };

  // Before the Fact is written: the store reads its origin from the Observations already there.
  const sourceId = await getOrCreateWorkerRunSource(client, workspaceId, {
    workerRunId: run.workerRunId,
    taskId: run.taskId,
    ownerPrincipalId: run.onBehalfOf,
  });
  const observation = await recordSourceObservation(client, workspaceId, {
    sourceId,
    activityId: activity.id,
  });
  return { activityId: activity.id, observationId: observation.id, end };
}
