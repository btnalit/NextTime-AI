import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GatekeeperBase,
  InMemoryIdempotencyStore,
  createGatekeeperServer,
} from '@nexttime/gatekeeper-base';
import {
  type ActionRequestWire,
  ActionRequestWireSchema,
  CapabilityScopeSchema,
  GOAL_STEP_STATEMENT_MAX_CHARS,
  type HandleClaims,
  type Operation,
  type OutputSchema,
  type PlatformEvent,
  type PrincipalKind,
  type ProcedureStep,
  type Role,
  TRIGGER_PROMPT_BUDGET_DEFAULT,
  TaskWireSchema,
  type TriggerRunWire,
  TriggerRunWireSchema,
  type TriggerWire,
  TriggerWireSchema,
  WorkspaceLlmUsageDailyWireSchema,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type GatekeeperClient,
  HttpGatekeeperClient,
  deriveConnectionSecret,
} from '../../adapters/gatekeeper-client/index.js';
import { createOutboundTargetGuard } from '../../adapters/outbound-target/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import { setAgentProfile } from '../../governance/agent-profile/index.js';
import { ApprovalDrainer, requestAction } from '../../governance/approval/index.js';
import {
  WORKER_CEILING_CAPABILITIES,
  entryScope,
  generateEphemeralHandleKeyPair,
  isExecuteClassCapability,
  issueHandle,
} from '../../governance/capability/index.js';
import {
  importManifest,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { subscribeToPrincipalPushEvents } from '../chat/index.js';
import {
  createAdminWithTransaction,
  createGatekeeperActionExecutor,
} from '../gateway/action-executor.js';
import { withAdminClient } from '../gateway/auth.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import { setRequestActionDeps } from '../gateway/request-action-handler.js';
import type { ResolvedCaller } from '../gateway/resolve-caller.js';
import {
  advanceGoalRun,
  confirmGoalRun,
  createGoalRun,
  getGoalRun,
  getPlanRevision,
} from '../goal/index.js';
import type { GoalRunRow } from '../goal/types.js';
import { listNotifications, registerTriggerUpdatedConsumer } from '../linkage/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import {
  RunConfigSnapshotSchema,
  completeTaskWithResult,
  defaultWorkerCapabilities,
  invokeWorker,
  reactToSupervisorStatus,
  resolveStepAuthority,
  terminateTaskWith,
} from '../task/index.js';
import {
  deprecateProcedure,
  deprecateWorkerDefinition,
  procedureDraftDigest,
  proposeProcedure,
  proposeWorkerDefinition,
  publishWorkerDefinition,
} from '../worker/index.js';
import {
  CATCH_UP_GRACE_MS,
  type TriggerPushes,
  claimDueTriggers,
  dueTimes,
  fireDueTrigger,
  publishTriggerPushes,
  runTriggerTick,
  settleTriggerGoal,
} from './index.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-006 TR3: what makes a
 * scheduled task (Trigger) run — a scheduled run when it comes due (`fireDueTrigger`, the timer's
 * tick), a run by hand (`run_trigger_now`), and what the end of a run's goal changes on its Trigger
 * (`settleTriggerGoal`). Each scheduled time runs once (I-T6); a kernel down across times records
 * them missed and runs once to catch up (I-T7); the checks before a run (§5.8) skip it in order,
 * the two that would skip it at every later time pausing it; a run's goal is confirmed by the
 * revision in force (I-T4), written as the Trigger (I-T9), read-only when the revision is (I-T3);
 * failures in a row, read from the runs, pause it at its limit; the creator hears of a pause, a
 * failed start and the first of a row of skips (linkage 0005), never of a run by hand.
 *
 * The scheduled runs are made at an instant the test names (`FireOptions.now`), so no test waits
 * for a clock. The platform settings are one global row: this file turns scheduled tasks on for
 * its run and puts them back after.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };
const NIGHTLY = { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' } as const;
const DAY_MS = 86_400_000;
const NAME = 'Nightly site check';

const SITE: OutputSchema = {
  type: 'object',
  properties: { site: { type: 'string', minLength: 1 } },
  required: ['site'],
};

/** What a scheduled watch reads: a value that changes, on an Object that stays. */
const METER_READ: Operation = {
  name: 'meter.read',
  description: 'Reads the meter.',
  binding: { kind: 'http', method: 'GET', path: '/meter' },
  params_schema: {},
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

type TriggerUpdatedEvent = Extract<DomainEvent, { type: 'TriggerUpdated' }>;

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];
  private readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.40',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.40' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    return this.statuses.delete(workerRunId);
  }

  /** The container of `workerRunId` died on its own. */
  crash(workerRunId: string): void {
    const status = this.statuses.get(workerRunId);
    if (!status) throw new Error(`nothing runs for WorkerRun ${workerRunId}`);
    this.statuses.set(workerRunId, { ...status, status: 'failed', exitCode: 137 });
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

function humanCaller(
  workspaceId: string,
  principalId: string,
  role: Role,
  kind: PrincipalKind = 'human',
): ResolvedCaller {
  return {
    channel: 'human',
    principal: { workspaceId, id: principalId, kind, role, displayName: null },
    session: {
      workspaceId,
      id: randomUUID(),
      principalId,
      kind: 'web',
      onBehalfOf: principalId,
      status: 'active',
      createdAt: new Date(),
      expiresAt: null,
    },
  };
}

/** What the HTTP transport answers for the call's refusal (it must refuse). */
async function refusal(call: Promise<unknown>) {
  let thrown: unknown;
  try {
    await call;
  } catch (err) {
    thrown = err;
  }
  if (thrown === undefined) throw new Error('expected the call to be refused');
  return mapCapabilityError(thrown);
}

interface RunRow {
  readonly id: string;
  readonly revision: number;
  readonly cause: string;
  readonly scheduled_for: Date;
  readonly outcome: string;
  readonly skip_reason: string | null;
  readonly failure: string | null;
  readonly goal_run_id: string | null;
}

interface TriggerDbRow {
  readonly status: string;
  readonly pause_reason: string | null;
  readonly paused_by: string | null;
  readonly next_run_at: Date | null;
  readonly consecutive_failures: number;
  readonly ended_at: Date | null;
}

describe.runIf(DATABASE_URL !== undefined)(
  'scheduled tasks — C-006 TR3 runs (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    const supervisor = new FakeTaskSupervisorClient();
    const ids = {
      owner: randomUUID(),
      alice: randomUUID(), // builder: the creator in most cases
      bob: randomUUID(), // builder
    };
    const roles: Record<keyof typeof ids, Role> = {
      owner: 'owner',
      alice: 'builder',
      bob: 'builder',
    };
    let worker: { definitionId: string; version: number };
    let procedure: { procedureId: string; version: number };
    let keptSettings: PlatformSettings;

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);

    const call = (
      who: string,
      role: Role,
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> =>
      dispatchCapability({ pool }, humanCaller(workspaceId, who, role), name, params);
    const as = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      call(ids[who], roles[who], name, params);

    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));

    const setDailyCap = (usd: number | null) =>
      admin(async (client) => {
        await client.query(
          "delete from quotas where workspace_id = $1 and key = 'task.daily_cost_budget_usd'",
          [workspaceId],
        );
        await client.query(
          `insert into quotas (workspace_id, key, value, updated_by)
           values ($1, 'task.daily_cost_budget_usd', $2::jsonb, $3)`,
          [workspaceId, JSON.stringify(usd), ids.owner],
        );
      });

    async function newPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, `p-${id.slice(0, 8)}`],
        ),
      );
      return id;
    }

    async function publishWorker(
      definition: Record<string, unknown>,
    ): Promise<{ definitionId: string; version: number }> {
      const proposed = await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        (client) =>
          proposeWorkerDefinition(client, workspaceId, ids.owner, {
            origin: 'human',
            kind: 'worker',
            definition,
          }),
      );
      await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
        publishWorkerDefinition(client, workspaceId, ids.owner, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      return { definitionId: proposed.id, version: proposed.version };
    }

    /** A published Procedure with one worker step, its `site` parameter bound into the input, and
     *  `more` steps after it. */
    async function publishedProcedure(
      stepWorker: { definitionId: string; version: number } = worker,
      more: readonly ProcedureStep[] = [],
    ): Promise<{ procedureId: string; version: number }> {
      const row = await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
        proposeProcedure(client, workspaceId, ids.owner, {
          origin: 'human',
          name: `check-${randomUUID().slice(0, 8)}`,
          description: 'Check a site.',
          steps: [
            {
              kind: 'worker',
              ...stepWorker,
              key: 'check',
              input: { mode: 'read' },
              bindings: [{ to: 'target.site', from: '$params', path: 'site' }],
            } as ProcedureStep,
            ...more,
          ],
          parameters: SITE,
        }),
      );
      await as('owner', 'publish_procedure', {
        procedureId: row.id,
        version: row.version,
        draftDigest: procedureDraftDigest(row),
        credentialsReviewed: true,
      });
      return { procedureId: row.id, version: row.version };
    }

    const definition = (fields: Record<string, unknown> = {}) => ({
      name: NAME,
      schedule: NIGHTLY,
      action: { kind: 'procedure', ...procedure, parameters: { site: 'main' } },
      budget: BUDGET,
      ...fields,
    });

    /** A Trigger made active by `creator` (alice unless named). */
    const create = async (
      fields: Record<string, unknown> = {},
      creator: { readonly id: string; readonly role: Role } = { id: ids.alice, role: 'builder' },
    ): Promise<TriggerWire> =>
      TriggerWireSchema.parse(
        await call(creator.id, creator.role, 'create_trigger', definition(fields)),
      );

    const firstTime = (trigger: TriggerWire): Date => {
      if (trigger.nextRunAt === null) throw new Error(`${trigger.id} has no next time`);
      return new Date(trigger.nextRunAt);
    };
    const later = (time: Date, ms: number) => new Date(time.getTime() + ms);

    const fire = (trigger: TriggerWire, now: Date): Promise<TriggerPushes | null> =>
      fireDueTrigger(
        { pool },
        { workspaceId, triggerId: trigger.id, createdBy: trigger.createdBy },
        { now },
      );

    const runsOf = (triggerId: string) =>
      rows<RunRow>(
        `select id, revision, cause, scheduled_for, outcome, skip_reason, failure, goal_run_id
           from trigger_runs where workspace_id = $1 and trigger_id = $2
          order by scheduled_for, fired_at, id`,
        [workspaceId, triggerId],
      );
    const lastRunOf = async (triggerId: string): Promise<RunRow> => {
      const all = await runsOf(triggerId);
      const last = all[all.length - 1];
      if (!last) throw new Error(`${triggerId} has no run`);
      return last;
    };
    const rowOf = async (triggerId: string): Promise<TriggerDbRow> => {
      const [row] = await rows<TriggerDbRow>(
        `select status, pause_reason, paused_by, next_run_at, consecutive_failures, ended_at
           from triggers where workspace_id = $1 and id = $2`,
        [workspaceId, triggerId],
      );
      if (!row) throw new Error(`no trigger ${triggerId}`);
      return row;
    };
    const goalOf = async (goalRunId: string | null): Promise<GoalRunRow> => {
      if (goalRunId === null) throw new Error('the run started no goal');
      const goal = await admin((client) => getGoalRun(client, workspaceId, goalRunId));
      if (!goal) throw new Error(`no goal run ${goalRunId}`);
      return goal;
    };
    const goalsOf = async (triggerId: string) =>
      (
        await rows<{ count: number }>(
          'select count(*)::int as count from goal_runs where workspace_id = $1 and trigger_id = $2',
          [workspaceId, triggerId],
        )
      )[0]?.count ?? 0;

    /** The goal advancer's own end of a goal, set on the row by hand (the replica role skips the
     *  status guard), as goal-consumer.integration does. */
    const endGoal = (goalRunId: string | null, status: 'failed' | 'completed') =>
      admin(async (client) => {
        if (goalRunId === null) throw new Error('the run started no goal');
        await client.query('set local session_replication_role = replica');
        await client.query(
          `update goal_runs
              set status = $3, ended_at = now(), next_tick_at = null, pause_reason = null,
                  outcome = case when $3 = 'completed' then 'achieved' end,
                  outcome_basis = case when $3 = 'completed' then 'verified_by_check' end
            where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId, status],
        );
      });

    const auditOf = (resourceId: string, action?: string) =>
      rows<{
        action: string;
        actor_principal_id: string;
        acting_through: string | null;
        payload: Record<string, unknown>;
      }>(
        `select action, actor_principal_id, acting_through, payload from audit_records
          where workspace_id = $1 and resource_id = $2 ${action ? 'and action = $3' : ''}
          order by created_at, id`,
        action ? [workspaceId, resourceId, action] : [workspaceId, resourceId],
      );

    // The `TriggerUpdated` consumer, fed the outbox rows by hand.
    let triggerConsumer:
      | ((event: TriggerUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void)
      | undefined;
    const deliver = async (triggerId: string) => {
      const events = await rows<{ id: string; payload: TriggerUpdatedEvent }>(
        `select id, payload from outbox
          where workspace_id = $1 and event_type = 'TriggerUpdated' and payload->>'triggerId' = $2
          order by id`,
        [workspaceId, triggerId],
      );
      for (const event of events) {
        await triggerConsumer?.(event.payload, { outboxId: String(event.id), workspaceId });
      }
      return events.map((event) => event.payload.notice);
    };
    const notesOf = async (recipientId: string, triggerId: string) =>
      (
        await withWorkspace(pool, { workspaceId, principalId: recipientId }, (client) =>
          listNotifications(client, workspaceId, recipientId, {}),
        )
      ).items
        .filter((row) => row.subjectId === triggerId)
        .map((row) => ({ kind: row.kind, subjectType: row.subjectType, data: row.data }));

    /** Every push to `who` while `fn` runs. */
    async function pushedTo<T>(
      who: string,
      fn: () => Promise<T>,
    ): Promise<{ result: T; triggers: TriggerWire[]; runs: TriggerRunWire[] }> {
      const triggers: TriggerWire[] = [];
      const runs: TriggerRunWire[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(who, (event: PlatformEvent) => {
        if (event.type === 'trigger.updated') triggers.push(event.trigger);
        if (event.type === 'trigger.run') runs.push(event.run);
      });
      try {
        return { result: await fn(), triggers, runs };
      } finally {
        unsubscribe();
      }
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'tr3-trigger-runs',
          ]);
          for (const who of Object.keys(ids) as (keyof typeof ids)[]) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'human', $3, $4)`,
              [workspaceId, ids[who], roles[who], who],
            );
          }
        },
        { skipRoleSwitch: true },
      );
      worker = await publishWorker({ systemPrompt: 'You check a site.' });
      procedure = await publishedProcedure();
      await setDailyCap(10);
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
      await setPlatform({ triggersEnabled: true, triggerActiveLimitPerPerson: 100 });
      registerTriggerUpdatedConsumer(
        {
          subscribe: (_type, consumer) => {
            triggerConsumer = consumer;
            return () => {
              triggerConsumer = undefined;
            };
          },
        },
        { pool },
      );
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({
        triggersEnabled: keptSettings.triggersEnabled,
        triggerActiveLimitPerPerson: keptSettings.triggerActiveLimitPerPerson,
      });
      // Nothing this file started is left for a later file's goal advancer.
      await admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(
          `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                  paused_by_authority = null, ended_at = now(), next_tick_at = null
            where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
          [workspaceId],
        );
        await client.query(
          `update triggers set status = 'paused', pause_reason = 'requested',
                  paused_by = created_by, paused_by_authority = 'creator', next_run_at = null
            where workspace_id = $1 and status = 'active'`,
          [workspaceId],
        );
      });
      await pool.end();
    });

    describe('dueTimes', () => {
      it('the latest time due runs, the ones before it are missed, and the next is after now', () => {
        const first = new Date('2026-12-01T03:00:00.000Z');
        const onTime = dueTimes(NIGHTLY, first, later(first, 1000));
        expect(onTime).toMatchObject({ at: first, missed: [], missedTotal: 0 });
        expect(onTime.next).toEqual(later(first, DAY_MS));

        const down = dueTimes(NIGHTLY, first, later(first, 3 * DAY_MS + 3_600_000));
        expect(down.at).toEqual(later(first, 3 * DAY_MS));
        expect(down.missed).toEqual([first, later(first, DAY_MS), later(first, 2 * DAY_MS)]);
        expect(down).toMatchObject({ missedTotal: 3, missedCountAtLeast: false });
        expect(down.next).toEqual(later(first, 4 * DAY_MS));
      });

      it('records at most 100 missed times, the latest ones, and counts the rest', () => {
        const first = new Date('2026-01-01T03:00:00.000Z');
        const down = dueTimes(NIGHTLY, first, later(first, 300 * DAY_MS + 60_000));
        expect(down.missedTotal).toBe(300);
        expect(down.missed).toHaveLength(100);
        expect(down.missed[99]).toEqual(later(first, 299 * DAY_MS));
        expect(down.at).toEqual(later(first, 300 * DAY_MS));
      });

      it('a frequent schedule down for long: the latest time from the last day, the count a floor', () => {
        const every15 = { kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' } as const;
        const first = new Date('2026-01-01T00:00:00.000Z');
        const now = new Date('2026-06-01T10:07:00.000Z');
        const down = dueTimes(every15, first, now);
        expect(down.at).toEqual(new Date('2026-06-01T10:00:00.000Z'));
        expect(down.next).toEqual(new Date('2026-06-01T10:15:00.000Z'));
        expect(down.missedCountAtLeast).toBe(true);
        expect(down.missedTotal).toBeGreaterThan(4999);
        expect(down.missed).toHaveLength(100);
      });

      it('a once schedule has nothing after it', () => {
        const at = new Date('2026-12-24T01:00:00.000Z');
        const once = { kind: 'once', at: at.toISOString(), timezone: 'UTC' } as const;
        expect(dueTimes(once, at, later(at, 10))).toMatchObject({ at, missed: [], next: null });
      });
    });

    describe('a scheduled run', () => {
      it('starts and confirms the goal its revision stands for, written as the Trigger, and moves to the next time — pushed to the creator', async () => {
        const made = await create();
        const at = firstTime(made);
        const { result, triggers, runs } = await pushedTo(ids.alice, async () => {
          const pushes = await fire(made, at);
          publishTriggerPushes(pushes);
          return pushes;
        });
        expect(result).not.toBeNull();

        const [run, ...more] = await runsOf(made.id);
        expect(more).toEqual([]);
        expect(run).toMatchObject({
          revision: 1,
          cause: 'schedule',
          scheduled_for: at,
          outcome: 'started',
          skip_reason: null,
          failure: null,
        });
        const goal = await goalOf(run?.goal_run_id ?? null);
        expect(goal).toMatchObject({
          status: 'running',
          onBehalfOf: ids.alice,
          statement: NAME,
          fromTrigger: { triggerId: made.id, triggerRunId: run?.id },
          readOnly: false,
        });
        expect(await rowOf(made.id)).toMatchObject({
          status: 'active',
          next_run_at: later(at, DAY_MS),
          consecutive_failures: 0,
        });

        // I-T4, I-T9: the goal's every row is the Trigger's, naming it and the run — its
        // confirmation by the creator included.
        const goalAudit = await auditOf(goal.id);
        expect(goalAudit.length).toBeGreaterThan(0);
        expect(goalAudit.map((row) => row.action)).toEqual(
          expect.arrayContaining(['goal_run.propose', 'goal_run.confirm']),
        );
        for (const row of goalAudit) {
          expect(row).toMatchObject({
            actor_principal_id: ids.alice,
            acting_through: 'trigger',
            payload: { fromTrigger: { triggerId: made.id, triggerRunId: run?.id } },
          });
        }
        // A read names the Trigger as what the act came through.
        const read = (await as('owner', 'audit_query', {
          filter: { resourceId: goal.id, actingThrough: 'trigger' },
        })) as { items: { actingThrough: string; actingName?: string | null }[] };
        expect(read.items.length).toBe(goalAudit.length);
        for (const item of read.items) {
          expect(item).toMatchObject({ actingThrough: 'trigger', actingName: NAME });
        }

        expect(runs).toEqual([
          expect.objectContaining({ id: run?.id, outcome: 'started', goalRunId: goal.id }),
        ]);
        expect(triggers).toEqual([
          expect.objectContaining({ id: made.id, nextRunAt: later(at, DAY_MS).toISOString() }),
        ]);
        // A run that started is no notification.
        expect(await deliver(made.id)).toEqual([]);
      });

      it('its name reads the same wherever the Trigger is named: its own read, its goal, the rows written as it', async () => {
        // A bidirectional control is no credential, so the name keeps it; every read shows it
        // escaped (`shownFreeText`), never as the reordering it would be.
        const made = await create({ name: `${NAME} \u202Eevil` });
        const shown = `${NAME} \\u{202E}evil`;
        expect(made.name).toBe(shown);
        await fire(made, firstTime(made));
        const goalRunId = (await lastRunOf(made.id)).goal_run_id;
        const goal = (await as('alice', 'get_goal', { goalRunId })) as {
          fromTrigger?: { triggerName: string };
        };
        expect(goal.fromTrigger?.triggerName).toBe(shown);
        const read = (await as('owner', 'audit_query', {
          filter: { resourceId: goalRunId, actingThrough: 'trigger' },
        })) as { items: { actingName?: string | null }[] };
        expect(read.items.length).toBeGreaterThan(0);
        for (const item of read.items) expect(item.actingName).toBe(shown);
      });

      it('two timers reaching the same time run it once (I-T6)', async () => {
        const made = await create();
        const at = firstTime(made);
        const results = await Promise.all([fire(made, at), fire(made, at), fire(made, at)]);
        expect(results.filter((result) => result !== null)).toHaveLength(1);
        expect(await runsOf(made.id)).toHaveLength(1);
        expect(await goalsOf(made.id)).toBe(1);
        // Not due any more at that time.
        expect(await fire(made, at)).toBeNull();
        expect(await runsOf(made.id)).toHaveLength(1);
      });

      it('nothing before its time, and nothing while scheduled tasks are turned off', async () => {
        const made = await create();
        const at = firstTime(made);
        expect(await fire(made, later(at, -1000))).toBeNull();
        await setPlatform({ triggersEnabled: false });
        try {
          expect(await fire(made, at)).toBeNull();
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        expect(await runsOf(made.id)).toEqual([]);
      });

      it('a kernel down across times: the times between recorded missed, one run to catch up (I-T7)', async () => {
        const made = await create();
        const first = firstTime(made);
        await fire(made, later(first, 3 * DAY_MS + 3_600_000));
        const runs = await runsOf(made.id);
        expect(
          runs.map((run) => [run.scheduled_for, run.cause, run.outcome, run.skip_reason]),
        ).toEqual([
          [first, 'schedule', 'skipped', 'missed'],
          [later(first, DAY_MS), 'schedule', 'skipped', 'missed'],
          [later(first, 2 * DAY_MS), 'schedule', 'skipped', 'missed'],
          [later(first, 3 * DAY_MS), 'catch_up', 'started', null],
        ]);
        expect(await goalsOf(made.id)).toBe(1);
        expect((await rowOf(made.id)).next_run_at).toEqual(later(first, 4 * DAY_MS));
        expect(await auditOf(made.id, 'trigger.missed')).toEqual([
          expect.objectContaining({
            actor_principal_id: ids.alice,
            acting_through: 'trigger',
            payload: expect.objectContaining({
              missed: 3,
              recorded: 3,
              firstMissedAt: first.toISOString(),
              catchUpAt: later(first, 3 * DAY_MS).toISOString(),
            }),
          }),
        ]);
        // A missed time is no notification: the catch-up run tells.
        expect(await deliver(made.id)).toEqual([]);
      });

      it(`late past ${CATCH_UP_GRACE_MS / 60_000} minutes with nothing missed: still a catch-up run`, async () => {
        const onTime = await create();
        await fire(onTime, later(firstTime(onTime), CATCH_UP_GRACE_MS));
        expect((await lastRunOf(onTime.id)).cause).toBe('schedule');
        const late = await create();
        await fire(late, later(firstTime(late), CATCH_UP_GRACE_MS + 1000));
        expect((await lastRunOf(late.id)).cause).toBe('catch_up');
        expect(await runsOf(late.id)).toHaveLength(1);
      });

      it('a once schedule ends its Trigger after its run', async () => {
        const at = new Date(Date.now() + 2 * 3_600_000);
        at.setUTCSeconds(0, 0);
        const made = await create({
          schedule: { kind: 'once', at: at.toISOString(), timezone: 'UTC' },
        });
        expect(firstTime(made)).toEqual(at);
        await fire(made, at);
        expect(await lastRunOf(made.id)).toMatchObject({ outcome: 'started', cause: 'schedule' });
        const ended = await rowOf(made.id);
        expect(ended).toMatchObject({ status: 'ended', next_run_at: null });
        expect(ended.ended_at).not.toBeNull();
        expect(await auditOf(made.id, 'trigger.end')).toEqual([
          expect.objectContaining({ acting_through: 'trigger', actor_principal_id: ids.alice }),
        ]);
      });
    });

    describe('the checks before a run (§5.8)', () => {
      it('the previous run’s goal still going (I-T5): skipped `overlap`, one notification for the row of them', async () => {
        const made = await create();
        const first = firstTime(made);
        await fire(made, first);
        await fire(made, later(first, DAY_MS));
        await fire(made, later(first, 2 * DAY_MS));
        const runs = await runsOf(made.id);
        expect(runs.map((run) => [run.outcome, run.skip_reason])).toEqual([
          ['started', null],
          ['skipped', 'overlap'],
          ['skipped', 'overlap'],
        ]);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'active',
          next_run_at: later(first, 3 * DAY_MS),
          consecutive_failures: 0,
        });
        expect(await deliver(made.id)).toEqual(['run_skipped']);
        // Delivered again (a restarted kernel's consumer too): no second notification.
        await deliver(made.id);
        expect(await notesOf(ids.alice, made.id)).toEqual([
          { kind: 'trigger_run_skipped', subjectType: 'trigger', data: { skipReason: 'overlap' } },
        ]);

        // The goal ended: the next time runs.
        await endGoal(runs[0]?.goal_run_id ?? null, 'completed');
        await fire(made, later(first, 3 * DAY_MS));
        expect((await lastRunOf(made.id)).outcome).toBe('started');
      });

      it('the daily cost cap unset, or spent: skipped `daily_cap_unset` / `budget`', async () => {
        const made = await create();
        const first = firstTime(made);
        try {
          await setDailyCap(null);
          await fire(made, first);
          expect(await lastRunOf(made.id)).toMatchObject({
            outcome: 'skipped',
            skip_reason: 'daily_cap_unset',
          });
          await setDailyCap(0);
          await fire(made, later(first, DAY_MS));
          expect(await lastRunOf(made.id)).toMatchObject({
            outcome: 'skipped',
            skip_reason: 'budget',
          });
        } finally {
          await setDailyCap(10);
        }
        expect(await goalsOf(made.id)).toBe(0);
        expect((await rowOf(made.id)).status).toBe('active');
        // Two rows of skips, each for its own reason: one notification each.
        expect(await deliver(made.id)).toEqual(['run_skipped', 'run_skipped']);
        expect((await notesOf(ids.alice, made.id)).map((note) => note.data)).toEqual([
          { skipReason: 'budget' },
          { skipReason: 'daily_cap_unset' },
        ]);
      });

      it('the creator’s agents paused by an evaluation seal: skipped `agents_paused`', async () => {
        const dana = await newPrincipal('builder');
        const made = await create({}, { id: dana, role: 'builder' });
        await admin((client) =>
          client.query(
            `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
             values ($1, $2, 5, '{"capabilityResult": 5, "capabilityError": 0, "workerStart": 0}')`,
            [workspaceId, dana],
          ),
        );
        await fire(made, firstTime(made));
        expect(await lastRunOf(made.id)).toMatchObject({
          outcome: 'skipped',
          skip_reason: 'agents_paused',
        });
        expect((await rowOf(made.id)).status).toBe('active');
      });

      it('its creator no longer a builder (I-T2): skipped `owner_ineligible`, and paused `owner_authority_lost` — one notification, the pause', async () => {
        const erin = await newPrincipal('builder');
        const made = await create({}, { id: erin, role: 'builder' });
        await admin((client) =>
          client.query(
            "update principals set role = 'member' where workspace_id = $1 and id = $2",
            [workspaceId, erin],
          ),
        );
        const { triggers } = await pushedTo(erin, async () =>
          publishTriggerPushes(await fire(made, firstTime(made))),
        );
        const run = await lastRunOf(made.id);
        expect(run).toMatchObject({ outcome: 'skipped', skip_reason: 'owner_ineligible' });
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'owner_authority_lost',
          paused_by: null,
          next_run_at: null,
        });
        expect(triggers).toEqual([
          expect.objectContaining({
            status: 'paused',
            pauseReason: 'owner_authority_lost',
            pausedBy: null,
          }),
        ]);
        expect(await auditOf(made.id, 'trigger.auto_pause')).toEqual([
          expect.objectContaining({
            actor_principal_id: erin,
            acting_through: 'trigger',
            payload: expect.objectContaining({
              resultingStatus: 'paused',
              pauseReason: 'owner_authority_lost',
              consecutiveFailures: 0,
              triggerRunId: run.id,
              fromTrigger: { triggerId: made.id, triggerRunId: run.id },
            }),
          }),
        ]);
        expect(await deliver(made.id)).toEqual(['auto_paused']);
        expect(await notesOf(erin, made.id)).toEqual([
          {
            kind: 'trigger_auto_paused',
            subjectType: 'trigger',
            data: { pauseReason: 'owner_authority_lost' },
          },
        ]);
      });

      it('its creator disabled (I-T2): skipped `owner_ineligible`, no goal, and paused `owner_authority_lost`', async () => {
        const erin = await newPrincipal('builder');
        const made = await create({}, { id: erin, role: 'builder' });
        await admin((client) =>
          client.query(
            'update principals set disabled_at = now() where workspace_id = $1 and id = $2',
            [workspaceId, erin],
          ),
        );
        await fire(made, firstTime(made));
        expect(await lastRunOf(made.id)).toMatchObject({
          outcome: 'skipped',
          skip_reason: 'owner_ineligible',
          goal_run_id: null,
        });
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'owner_authority_lost',
          next_run_at: null,
        });
      });

      it('its Procedure version no longer published: skipped `target_unpublished`, and paused `procedure_unpublished`', async () => {
        const own = await publishedProcedure();
        const made = await create({
          action: { kind: 'procedure', ...own, parameters: { site: 'main' } },
        });
        await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          deprecateProcedure(client, workspaceId, own.procedureId),
        );
        await fire(made, firstTime(made));
        expect(await lastRunOf(made.id)).toMatchObject({
          outcome: 'skipped',
          skip_reason: 'target_unpublished',
        });
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'procedure_unpublished',
        });
        expect(await deliver(made.id)).toEqual(['auto_paused']);
      });

      it('its plan refused when it runs: failed `plan_refused`, no goal left — failures in a row pause it at its limit', async () => {
        const ownWorker = await publishWorker({ systemPrompt: 'You check a site.' });
        const own = await publishedProcedure(ownWorker);
        const made = await create({
          action: { kind: 'procedure', ...own, parameters: { site: 'main' } },
          pauseAfterFailures: 2,
        });
        await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          deprecateWorkerDefinition(client, workspaceId, ownWorker),
        );
        const first = firstTime(made);
        await fire(made, first);
        expect(await lastRunOf(made.id)).toMatchObject({
          outcome: 'failed',
          failure: 'plan_refused',
          goal_run_id: null,
        });
        expect(await goalsOf(made.id)).toBe(0);
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 1 });
        expect(await deliver(made.id)).toEqual(['run_failed']);

        await fire(made, later(first, DAY_MS));
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'consecutive_failures',
          consecutive_failures: 2,
        });
        // The pause says it; the second failed start is no notification of its own.
        expect(await deliver(made.id)).toEqual(['run_failed', 'auto_paused']);
        expect((await notesOf(ids.alice, made.id)).map((note) => [note.kind, note.data])).toEqual([
          ['trigger_auto_paused', { pauseReason: 'consecutive_failures' }],
          ['trigger_run_failed', { failure: 'plan_refused' }],
        ]);
      });
    });

    describe('a run’s goal ended (settleTriggerGoal)', () => {
      it('a failed goal counts toward the limit — read from the runs, so delivered twice it counts once — and a resume does not clear it', async () => {
        const made = await create({ pauseAfterFailures: 2 });
        const first = firstTime(made);
        const settle = async (goalRunId: string | null) => {
          if (goalRunId === null) throw new Error('the run started no goal');
          const pushes = await settleTriggerGoal(pool, workspaceId, goalRunId);
          publishTriggerPushes(pushes);
          return pushes;
        };

        await fire(made, first);
        const g0 = (await lastRunOf(made.id)).goal_run_id;
        // Not ended yet: nothing.
        expect(await settle(g0)).toBeNull();
        await endGoal(g0, 'failed');
        const once = await settle(g0);
        expect(once?.run).toMatchObject({ goalStatus: 'failed' });
        expect(once?.trigger).toMatchObject({ status: 'active', consecutiveFailures: 1 });
        // Again: nothing changed.
        expect((await settle(g0))?.trigger).toBeNull();
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 1 });

        await fire(made, later(first, DAY_MS));
        const g1 = (await lastRunOf(made.id)).goal_run_id;
        await endGoal(g1, 'failed');
        await settle(g1);
        await settle(g1);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'consecutive_failures',
          consecutive_failures: 2,
        });
        expect(await auditOf(made.id, 'trigger.auto_pause')).toHaveLength(1);
        expect(await deliver(made.id)).toEqual(['auto_paused']);

        // Resumed: its next time read from the database's clock, which this test's made-up times
        // are ahead of — a time already run, as a clock gone back would give. That time is not run
        // again; the Trigger moves on to the first time after the last one run.
        await as('alice', 'resume_trigger', { triggerId: made.id });
        const resumedAt = (await rowOf(made.id)).next_run_at;
        if (resumedAt === null) throw new Error('a resumed Trigger has a next time');
        expect(resumedAt.getTime()).toBeLessThanOrEqual(later(first, DAY_MS).getTime());
        const movedOn = await fire(made, resumedAt);
        expect(movedOn).toMatchObject({
          run: null,
          trigger: { status: 'active', nextRunAt: later(first, 2 * DAY_MS).toISOString() },
        });
        expect(await runsOf(made.id)).toHaveLength(2);

        // Its next run's goal failing again pauses it again.
        await fire(made, later(first, 2 * DAY_MS));
        const g2 = (await lastRunOf(made.id)).goal_run_id;
        await endGoal(g2, 'failed');
        await settle(g2);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'consecutive_failures',
          consecutive_failures: 3,
        });
      });

      it('a goal that ended otherwise stops the count', async () => {
        const made = await create({ pauseAfterFailures: 2 });
        const first = firstTime(made);
        await fire(made, first);
        const g0 = (await lastRunOf(made.id)).goal_run_id;
        await endGoal(g0, 'failed');
        await settleTriggerGoal(pool, workspaceId, g0 as string);
        await fire(made, later(first, DAY_MS));
        const g1 = (await lastRunOf(made.id)).goal_run_id;
        await endGoal(g1, 'completed');
        await settleTriggerGoal(pool, workspaceId, g1 as string);
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 0 });
      });

      it('a change starts the count again: the failures of an earlier revision say nothing of the one in force', async () => {
        const made = await create({ pauseAfterFailures: 2 });
        const first = firstTime(made);
        await fire(made, first);
        const g0 = (await lastRunOf(made.id)).goal_run_id;
        await endGoal(g0, 'failed');
        await settleTriggerGoal(pool, workspaceId, g0 as string);
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 1 });

        const revised = TriggerWireSchema.parse(
          await as('alice', 'update_trigger', {
            triggerId: made.id,
            revision: made.revision,
            name: `${NAME}, every page`,
          }),
        );
        expect(revised).toMatchObject({ revision: 2, consecutiveFailures: 0 });

        // Its next time from the database's clock is the one already run; it runs the day after.
        await fire(made, later(first, DAY_MS));
        const run = await lastRunOf(made.id);
        expect(run).toMatchObject({ revision: 2, outcome: 'started' });
        await endGoal(run.goal_run_id, 'failed');
        await settleTriggerGoal(pool, workspaceId, run.goal_run_id as string);
        // One failure under revision 2 — not two in a row, which would have paused it.
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 1 });
      });

      it('a run by hand never counts: its goal failing pauses nothing, and the scheduled count leaves it out', async () => {
        const made = await create({ pauseAfterFailures: 1 });
        const byHand = TriggerRunWireSchema.parse(
          await as('alice', 'run_trigger_now', { triggerId: made.id }),
        );
        await endGoal(byHand.goalRunId, 'failed');
        const settled = await settleTriggerGoal(pool, workspaceId, byHand.goalRunId as string);
        expect(settled).toMatchObject({ trigger: null, run: { goalStatus: 'failed' } });
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 0 });

        // The next scheduled run starts; its goal still going, the failure by hand before it is
        // not counted either.
        await fire(made, firstTime(made));
        expect(await lastRunOf(made.id)).toMatchObject({ cause: 'schedule', outcome: 'started' });
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 0 });
      });
    });

    describe('run_trigger_now', () => {
      it('runs it now through the same checks: its status, next time and failures unchanged, the run pushed to the caller, no notification', async () => {
        const made = await create();
        const before = await rowOf(made.id);
        const { result, runs } = await pushedTo(ids.alice, async () =>
          TriggerRunWireSchema.parse(await as('alice', 'run_trigger_now', { triggerId: made.id })),
        );
        expect(result).toMatchObject({
          triggerId: made.id,
          revision: 1,
          cause: 'manual',
          outcome: 'started',
          goalStatus: 'running',
        });
        expect(runs).toEqual([expect.objectContaining({ id: result.id })]);
        const goal = await goalOf(result.goalRunId);
        expect(goal.fromTrigger).toEqual({ triggerId: made.id, triggerRunId: result.id });
        for (const row of await auditOf(goal.id)) expect(row.acting_through).toBe('trigger');
        expect(await rowOf(made.id)).toEqual(before);

        // Again while that goal goes: skipped, said in the answer, no notification.
        const again = TriggerRunWireSchema.parse(
          await as('alice', 'run_trigger_now', { triggerId: made.id }),
        );
        expect(again).toMatchObject({ outcome: 'skipped', skipReason: 'overlap', cause: 'manual' });
        expect(await deliver(made.id)).toEqual([]);
        expect(await rowOf(made.id)).toEqual(before);

        // A run by hand is no failure in a row, nor does it stop one.
        await endGoal(goal.id, 'failed');
        const settled = await settleTriggerGoal(pool, workspaceId, goal.id);
        expect(settled?.trigger).toBeNull();
        expect((await rowOf(made.id)).consecutive_failures).toBe(0);
      });

      it('runs a paused one its creator paused; refuses one an owner holds, one not theirs, and any while scheduled tasks are off', async () => {
        const paused = await create();
        await as('alice', 'pause_trigger', { triggerId: paused.id });
        const run = TriggerRunWireSchema.parse(
          await as('alice', 'run_trigger_now', { triggerId: paused.id }),
        );
        expect(run.outcome).toBe('started');
        expect((await rowOf(paused.id)).status).toBe('paused');

        const held = await create();
        await as('owner', 'pause_trigger', { triggerId: held.id });
        expect(await refusal(as('alice', 'run_trigger_now', { triggerId: held.id }))).toMatchObject(
          { status: 409, code: 'illegal_transition' },
        );
        // Another builder does not see it; an owner sees it but does not run what is not theirs.
        expect(await refusal(as('bob', 'run_trigger_now', { triggerId: held.id }))).toMatchObject({
          status: 404,
        });
        expect(await refusal(as('owner', 'run_trigger_now', { triggerId: held.id }))).toMatchObject(
          { status: 403, code: 'forbidden' },
        );

        const active = await create();
        await setPlatform({ triggersEnabled: false });
        try {
          expect(
            await refusal(as('alice', 'run_trigger_now', { triggerId: active.id })),
          ).toMatchObject({ status: 409, code: 'triggers_disabled' });
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        expect(await runsOf(held.id)).toEqual([]);
        expect(await runsOf(active.id)).toEqual([]);
      });
    });

    describe('the timer', () => {
      it('reads the Triggers due only while scheduled tasks are on, and runs each', async () => {
        const made = await create();
        // Due since yesterday's time (the database's clock: the timer reads `now()`).
        const yesterday = new Date();
        yesterday.setUTCHours(3, 0, 0, 0);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        await admin((client) =>
          client.query('update triggers set next_run_at = $3 where workspace_id = $1 and id = $2', [
            workspaceId,
            made.id,
            yesterday,
          ]),
        );
        await setPlatform({ triggersEnabled: false });
        try {
          expect(await claimDueTriggers(pool, { limit: 1000 })).toEqual([]);
          expect(await runTriggerTick({ pool }, { limit: 1000 })).toBe(0);
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        expect(await claimDueTriggers(pool, { limit: 1000 })).toEqual(
          expect.arrayContaining([{ workspaceId, triggerId: made.id, createdBy: ids.alice }]),
        );
        const errors: unknown[] = [];
        await runTriggerTick(
          { pool },
          {
            limit: 1000,
            onError: (err, target) => {
              if (target.triggerId === made.id) errors.push(err);
            },
          },
        );
        expect(errors).toEqual([]);
        const run = (await runsOf(made.id)).find((row) => row.skip_reason !== 'missed');
        expect(run).toMatchObject({ cause: 'catch_up', outcome: 'started' });
        const next = (await rowOf(made.id)).next_run_at;
        expect(next?.getTime()).toBeGreaterThan(Date.now());
        expect(
          (await claimDueTriggers(pool, { limit: 1000 })).some((due) => due.triggerId === made.id),
        ).toBe(false);
      });
    });

    describe('a run that throws partway', () => {
      /** `pool`, with the first `times` statements `fails` picks refused before they reach the
       *  database. */
      const failing = (
        fails: (text: string, values: readonly unknown[]) => boolean,
        times = 1,
      ): PoolLike => {
        let left = times;
        return {
          async connect() {
            const client = await pool.connect();
            return new Proxy(client, {
              get(target, prop) {
                const value: unknown = Reflect.get(target, prop, target);
                if (prop !== 'query') {
                  return typeof value === 'function' ? value.bind(target) : value;
                }
                return (text: unknown, values?: unknown) => {
                  if (
                    left > 0 &&
                    typeof text === 'string' &&
                    fails(text, Array.isArray(values) ? values : [])
                  ) {
                    left -= 1;
                    return Promise.reject(new Error('injected: this statement failed'));
                  }
                  return (target.query as (...args: unknown[]) => unknown)(text, values);
                };
              },
            });
          },
        };
      };

      it('its goal written, then its confirmation failing: failed `internal_error`, and the goal undone with it (the savepoint)', async () => {
        const made = await create();
        const first = firstTime(made);
        const pushes = await fireDueTrigger(
          {
            pool: failing((text) => /update plan_revisions set status = 'accepted'/.test(text)),
          },
          { workspaceId, triggerId: made.id, createdBy: made.createdBy },
          { now: first },
        );
        expect(pushes?.run).toMatchObject({
          outcome: 'failed',
          failure: 'internal_error',
          goalRunId: null,
        });
        expect(await goalsOf(made.id)).toBe(0);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'active',
          consecutive_failures: 1,
          next_run_at: later(first, DAY_MS),
        });
        expect(await deliver(made.id)).toEqual(['run_failed']);
      });

      /** `made` due since yesterday's time (the database's clock: the timer reads `now()`). */
      const dueSinceYesterday = async (made: TriggerWire) => {
        const yesterday = new Date();
        yesterday.setUTCHours(3, 0, 0, 0);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        await admin((client) =>
          client.query('update triggers set next_run_at = $3 where workspace_id = $1 and id = $2', [
            workspaceId,
            made.id,
            yesterday,
          ]),
        );
      };
      // The overlap check reads a Trigger's goals before any goal is written: outside the
      // savepoint, so the whole run rolls back.
      const overlapCheckOf = (made: TriggerWire) => (text: string, values: readonly unknown[]) =>
        /from goal_runs\s+where/.test(text) && values[1] === made.id;

      it('one that throws outside the attempt is tried once more in the same tick, and started: a fault that passes costs no time', async () => {
        const made = await create();
        await dueSinceYesterday(made);
        const errors: unknown[] = [];
        await runTriggerTick(
          { pool: failing(overlapCheckOf(made)) },
          {
            limit: 1000,
            onError: (err, target) => {
              if (target.triggerId === made.id) errors.push(err);
            },
          },
        );
        expect(errors.map(String)).toEqual(['Error: injected: this statement failed']);
        const runs = (await runsOf(made.id)).filter((row) => row.skip_reason !== 'missed');
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ cause: 'catch_up', outcome: 'started', failure: null });
        expect(await goalsOf(made.id)).toBe(1);
        expect(await rowOf(made.id)).toMatchObject({ status: 'active', consecutive_failures: 0 });
      });

      it('one that throws outside the attempt, and again when tried once more, is recorded failed by the timer, moves on and pauses at its limit — never first in every batch', async () => {
        const made = await create({ pauseAfterFailures: 1 });
        await dueSinceYesterday(made);
        const throwing = failing(overlapCheckOf(made), 2);
        const errors: unknown[] = [];
        await runTriggerTick(
          { pool: throwing },
          {
            limit: 1000,
            onError: (err, target) => {
              if (target.triggerId === made.id) errors.push(err);
            },
          },
        );
        expect(errors.map(String)).toEqual([
          'Error: injected: this statement failed',
          'Error: injected: this statement failed',
        ]);
        const run = (await runsOf(made.id)).find((row) => row.skip_reason !== 'missed');
        expect(run).toMatchObject({
          cause: 'catch_up',
          outcome: 'failed',
          failure: 'internal_error',
          goal_run_id: null,
        });
        expect(await goalsOf(made.id)).toBe(0);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'consecutive_failures',
          consecutive_failures: 1,
          next_run_at: null,
        });
        expect(await deliver(made.id)).toEqual(['auto_paused']);
        expect(
          (await claimDueTriggers(pool, { limit: 1000 })).some((due) => due.triggerId === made.id),
        ).toBe(false);
      });
    });

    describe('a read-only Trigger (I-T3)', () => {
      it('its goal is read-only, and its step’s Handle only observes — no execute-class capability, no gate; a Trigger that may act still waits for approval like any goal', async () => {
        const gate = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ids.owner,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `tr3-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'tr3-salt',
            activityId: activity.id,
            registeredBy: { id: ids.owner, kind: 'human' },
          });
          await client.query(
            `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
             values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
            [workspaceId, ids.alice, registered.gatekeeperId, ids.owner],
          );
          return registered.gatekeeperId;
        });
        const acting = await publishWorker({
          systemPrompt: 'You check a site.',
          capabilities: ['request_action', 'observe_operation'],
          gates: [gate],
        });
        const own = await publishedProcedure(acting);
        const action = { kind: 'procedure', ...own, parameters: { site: 'main' } };

        const handleOf = async (readOnly: boolean) => {
          const made = await create({ action, readOnly });
          await fire(made, firstTime(made));
          const goal = await goalOf((await lastRunOf(made.id)).goal_run_id);
          expect(goal.readOnly).toBe(readOnly);
          await advanceGoalRun(
            {
              pool,
              taskRuntime: { pool, privateKey, supervisorClient: supervisor },
              options: { retryBackoffMs: () => 0 },
            },
            { workspaceId, goalRunId: goal.id, requesterId: ids.alice },
          );
          const [task] = await rows<{
            id: string;
            step_run_id: string;
            run_config_snapshot: unknown;
          }>(
            `select t.id, t.step_run_id, t.run_config_snapshot from tasks t
               join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
              where t.workspace_id = $1 and s.goal_run_id = $2 and t.step_attempt is not null`,
            [workspaceId, goal.id],
          );
          if (!task) throw new Error(`goal ${goal.id} started no step attempt`);
          const handle = RunConfigSnapshotSchema.parse(task.run_config_snapshot).handle;
          // The Handle the WorkerRun was minted with is what the snapshot records — what the Worker
          // can actually do, not only what the attempt says it can.
          const [minted] = await rows<{
            scope: { capabilities: string[]; resources: Record<string, string[]> };
          }>(
            `select h.scope from worker_runs w
               join capability_handles h
                 on h.workspace_id = w.workspace_id and h.session_id = w.session_id
              where w.workspace_id = $1 and w.task_id = $2`,
            [workspaceId, task.id],
          );
          if (!minted) throw new Error(`step attempt ${task.id} minted no Handle`);
          expect([...minted.scope.capabilities].sort()).toEqual([...handle.capabilities].sort());
          expect(minted.scope.resources.gatekeeper ?? []).toEqual(handle.gatekeepers ?? []);
          return { handle, taskId: task.id, stepRunId: task.step_run_id };
        };

        const { handle: acts, taskId, stepRunId } = await handleOf(false);
        expect(acts.capabilities).toContain('request_action');
        expect(acts.gatekeepers).toEqual([gate]);
        // §8 TR3: a write its step asks for that needs an approval waits for one, like any goal's —
        // the Trigger's standing confirmation is of the plan (I-T4), never of the actions in it.
        const [workerRun] = await rows<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        if (!workerRun) throw new Error(`step attempt ${taskId} has no WorkerRun`);
        const asked = await admin((client) =>
          requestAction(client, workspaceId, {
            gatekeeperId: gate,
            actionKind: 'test.tr3.write',
            blastRadius: 'medium',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ids.alice,
            actorRuntime: 'pi',
            stepRunId,
            parentWorkerRunId: workerRun.id,
            requesterScope: { capabilities: ['request_action'], resources: { gatekeeper: [gate] } },
          }),
        );
        expect(asked.status).toBe('pending_approval');
        const { handle: observes } = await handleOf(true);
        expect(observes.capabilities).toContain('observe_operation');
        expect(observes.capabilities).not.toContain('request_action');
        expect(observes.gatekeepers ?? []).toEqual([]);
      });

      it('a read-only run’s step declares no gate, so it starts though its requester holds none of the gates its Worker names', async () => {
        const ungranted = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ids.owner,
          });
          return (
            await registerGatekeeper(client, workspaceId, {
              name: `tr3-ungranted-${randomUUID().slice(0, 8)}`,
              transportKind: 'http',
              target: 'example-system',
              endpoint: 'http://127.0.0.1:9',
              connectionSecretSalt: 'tr3-salt',
              activityId: activity.id,
              registeredBy: { id: ids.owner, kind: 'human' },
            })
          ).gatekeeperId;
        });
        const worker = await publishWorker({
          systemPrompt: 'You check a site.',
          gates: [ungranted],
        });
        const made = await create({
          action: {
            kind: 'procedure',
            ...(await publishedProcedure(worker)),
            parameters: { site: 'main' },
          },
          readOnly: true,
        });
        await fire(made, firstTime(made));
        const goalRunId = (await lastRunOf(made.id)).goal_run_id;
        if (goalRunId === null) throw new Error(`scheduled task ${made.id} started no goal`);
        await advanceGoalRun(
          {
            pool,
            taskRuntime: { pool, privateKey, supervisorClient: supervisor },
            options: { retryBackoffMs: () => 0 },
          },
          { workspaceId, goalRunId, requesterId: ids.alice },
        );
        const [task] = await rows<{ run_config_snapshot: unknown }>(
          `select t.run_config_snapshot from tasks t
             join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
            where t.workspace_id = $1 and s.goal_run_id = $2 and t.step_attempt is not null`,
          [workspaceId, goalRunId],
        );
        if (!task) throw new Error(`goal ${goalRunId} started no step attempt`);
        expect(
          RunConfigSnapshotSchema.parse(task.run_config_snapshot).handle.gatekeepers ?? [],
        ).toEqual([]);
      });
    });

    /** One advance of a goal a Trigger of `requesterId`'s started. */
    const advance = (goalRunId: string, requesterId: string = ids.alice) =>
      advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId },
      );

    /** The step attempt `goal`'s first advance starts, and the WorkerRun it spawned. */
    async function startedStep(
      goal: GoalRunRow,
    ): Promise<{ readonly taskId: string; readonly workerRunId: string }> {
      const [taskId] = (await advance(goal.id, goal.onBehalfOf)).startedTaskIds;
      if (!taskId) throw new Error(`goal ${goal.id} started no step attempt`);
      const [workerRun] = await rows<{ id: string }>(
        'select id from worker_runs where workspace_id = $1 and task_id = $2',
        [workspaceId, taskId],
      );
      if (!workerRun) throw new Error(`step attempt ${taskId} has no WorkerRun`);
      return { taskId, workerRunId: workerRun.id };
    }

    /** `goal`'s step attempt ended with a result, and the goal advanced until it stops running. */
    async function finishedStep(
      goal: GoalRunRow,
      step: { readonly taskId: string; readonly workerRunId: string },
    ): Promise<GoalRunRow> {
      await withWorkspace(pool, { workspaceId, principalId: goal.onBehalfOf }, (client) =>
        completeTaskWithResult(
          client,
          workspaceId,
          goal.onBehalfOf,
          step.taskId,
          step.workerRunId,
          {
            summary: 'the site answers',
          },
        ),
      );
      return settledGoal(goal);
    }

    /** `goal`, its step's attempt ended, advanced until it stops running. */
    async function settledGoal(goal: GoalRunRow): Promise<GoalRunRow> {
      for (let round = 0; round < 4; round += 1) {
        if ((await goalOf(goal.id)).status !== 'running') break;
        await advance(goal.id, goal.onBehalfOf);
      }
      return goalOf(goal.id);
    }

    /** `made`'s run at `at`, its one worker step run to a result, advanced until it stops running. */
    async function ranOnce(made: TriggerWire, at: Date): Promise<GoalRunRow> {
      await fire(made, at);
      const started = await goalOf((await lastRunOf(made.id)).goal_run_id);
      return finishedStep(started, await startedStep(started));
    }

    describe('its runs reach no public address (legacy 1050, external review X8)', () => {
      const GATE_TOKEN = 'trigger-egress-integration-test-token-0123456789abcdef';
      const GATE_SALT = 'e'.repeat(32);
      const LOOK: Operation = {
        name: 'inventory.get',
        binding: { kind: 'http', method: 'GET', path: '/inventory' },
        params_schema: {},
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };
      const started: string[] = [];
      let gateApp: Awaited<ReturnType<typeof createGatekeeperServer>> | undefined;
      const taskRuntime = () => ({ pool, privateKey, supervisorClient: supervisor });
      afterEach(async () => {
        for (const taskId of started.splice(0))
          await terminateTaskWith(taskRuntime(), workspaceId, ids.alice, taskId);
        await gateApp?.close();
        gateApp = undefined;
      });

      /** What the kernel asked worker-supervisor to start for `workerRunId`. */
      const spawnOf = (workerRunId: string): TaskSpawnInput => {
        const spawned = supervisor.spawnCalls.find((input) => input.workerRunId === workerRunId);
        if (!spawned) throw new Error(`nothing was started for WorkerRun ${workerRunId}`);
        return spawned;
      };
      const stepOf = async (goalRunId: string | null) => {
        const step = await startedStep(await goalOf(goalRunId));
        started.push(step.taskId);
        return step;
      };
      const claimsOf = async (workerRunId: string): Promise<HandleClaims> => {
        const [row] = await rows<{
          jti: string;
          session_id: string;
          on_behalf_of: string;
          scope: HandleClaims['scope'];
          expires_at: Date;
        }>(
          `select h.jti, h.session_id, h.on_behalf_of, h.scope, h.expires_at from worker_runs w
             join capability_handles h
               on h.workspace_id = w.workspace_id and h.session_id = w.session_id
            where w.workspace_id = $1 and w.id = $2`,
          [workspaceId, workerRunId],
        );
        if (!row) throw new Error(`WorkerRun ${workerRunId} holds no Handle`);
        return {
          ws: workspaceId,
          sid: row.session_id,
          obo: row.on_behalf_of,
          scope: row.scope,
          jti: row.jti,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(row.expires_at.getTime() / 1000),
        };
      };

      it.each([
        ['a Procedure that may act', () => ({ readOnly: false })],
        ['a read-only Procedure', () => ({ readOnly: true })],
        [
          'a sentence',
          () => ({ action: { kind: 'prompt', text: 'Say how it went.' }, budget: undefined }),
        ],
      ])(
        'the Worker of a run of %s starts with every request out denied',
        async (_what, fields) => {
          const made = await create(fields());
          await fire(made, firstTime(made));
          const { workerRunId } = await stepOf((await lastRunOf(made.id)).goal_run_id);
          expect(spawnOf(workerRunId).egressDenyAll).toBe(true);
        },
      );

      it('a run by hand is one of its runs: denied too', async () => {
        const made = await create();
        const run = TriggerRunWireSchema.parse(
          await as('alice', 'run_trigger_now', { triggerId: made.id }),
        );
        const { workerRunId } = await stepOf(run.goalRunId);
        expect(spawnOf(workerRunId).egressDenyAll).toBe(true);
      });

      it('so is a child Task a step’s Worker starts, and that child’s own retry after a crash', async () => {
        const made = await create();
        await fire(made, firstTime(made));
        const { workerRunId } = await stepOf((await lastRunOf(made.id)).goal_run_id);
        // A step's Handle starts no Worker today (legacy 981), so the caller's scope is given it
        // here: the child still carries the goal (task/0007), which is what is asked.
        const claims = await claimsOf(workerRunId);
        const child = await invokeWorker(
          workspaceId,
          {
            principalId: ids.alice,
            channel: 'handle',
            claims: {
              ...claims,
              scope: {
                ...claims.scope,
                capabilities: [...claims.scope.capabilities, 'invoke_worker'],
              },
            },
          },
          { definitionId: worker.definitionId, version: worker.version, input: {}, wait: false },
          taskRuntime(),
        );
        started.push(child.taskId);
        expect(spawnOf(child.workerRunId).egressDenyAll).toBe(true);

        supervisor.crash(child.workerRunId);
        await reactToSupervisorStatus(taskRuntime(), workspaceId, ids.alice, child.workerRunId);
        const retries = supervisor.spawnCalls.filter(
          (input) => input.taskId === child.taskId && input.workerRunId !== child.workerRunId,
        );
        expect(retries.map((input) => input.egressDenyAll)).toEqual([true]);
      });

      it('denied, its Worker still looks at a connected system through its gate, on its own Handle', async () => {
        const gate = new GatekeeperBase({
          manifest: [LOOK],
          transport: { kind: 'http', invoke: async () => ({ data: { hosts: ['h1', 'h2'] } }) },
          credentialResolver: { resolve: async () => ({}) },
          idempotencyStore: new InMemoryIdempotencyStore(),
        });
        gateApp = createGatekeeperServer({
          gate,
          token: deriveConnectionSecret(GATE_TOKEN, workspaceId, GATE_SALT),
        });
        await gateApp.listen({ port: 0, host: '127.0.0.1' });
        const endpoint = `http://127.0.0.1:${(gateApp.server.address() as AddressInfo).port}`;
        const gatekeeperId = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ids.owner,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `x8-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint,
            connectionSecretSalt: GATE_SALT,
            activityId: activity.id,
            registeredBy: { id: ids.owner, kind: 'human' },
          });
          await importManifest(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            operations: [LOOK],
            proposedBy: { id: ids.owner, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            name: LOOK.name,
          });
          return registered.gatekeeperId;
        });
        const gatekeeperClient = new HttpGatekeeperClient({
          token: GATE_TOKEN,
          outboundTargetGuard: createOutboundTargetGuard({
            policy: { platformSubnets: [], allowHosts: ['127.0.0.1'] },
          }),
        });
        const withTransaction = createAdminWithTransaction(pool);
        setRequestActionDeps({
          gatekeeperClient,
          drainer: new ApprovalDrainer({
            executor: createGatekeeperActionExecutor({ gatekeeperClient, withTransaction }),
            withTransaction,
          }),
          awaitDecisionTimeoutMs: 800,
        });

        const made = await create({ readOnly: true });
        await fire(made, firstTime(made));
        const { workerRunId } = await stepOf((await lastRunOf(made.id)).goal_run_id);
        expect(spawnOf(workerRunId).egressDenyAll).toBe(true);
        const caller = { channel: 'handle', claims: await claimsOf(workerRunId) } as const;
        // What the Worker makes its gate tools from as it starts (platform-extension's worker mode).
        expect(
          await dispatchCapability({ pool }, caller, 'list_allowed_operations', {}),
        ).toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({
              gatekeeperId,
              name: LOOK.name,
              operation: expect.objectContaining({ mode: 'observe' }),
            }),
          ]),
        });
        expect(
          await dispatchCapability({ pool }, caller, 'observe_operation', {
            gatekeeperId,
            operation: LOOK.name,
            params: {},
          }),
        ).toMatchObject({ data: { hosts: ['h1', 'h2'] } });
      });

      it('nothing else changes: a goal a person starts from the same Procedure, and a Worker they start, go out as before', async () => {
        const goalRunId = await withWorkspace(
          pool,
          { workspaceId, principalId: ids.alice },
          async (client) => {
            const created = await createGoalRun(client, workspaceId, {
              requesterId: ids.alice,
              proposedBy: ids.alice,
              statement: 'Check the site once.',
              fromProcedure: { ...procedure, parameters: { site: 'main' } },
              budget: BUDGET,
            });
            await confirmGoalRun(client, workspaceId, {
              goalRunId: created.goalRunId,
              revision: 1,
              confirmedBy: ids.alice,
            });
            return created.goalRunId;
          },
        );
        const { workerRunId } = await stepOf(goalRunId);
        expect(spawnOf(workerRunId)).not.toHaveProperty('egressDenyAll');

        const own = await invokeWorker(
          workspaceId,
          { principalId: ids.alice, channel: 'human' },
          { definitionId: worker.definitionId, version: worker.version, input: {}, wait: false },
          taskRuntime(),
        );
        started.push(own.taskId);
        expect(spawnOf(own.workerRunId)).not.toHaveProperty('egressDenyAll');
      });
    });

    describe('the work a run started names it (C-006 TR4)', () => {
      /** The step attempts this block's tests started, ended after each: a live one counts against
       *  alice's concurrent Tasks (`task.max_concurrent_worker_runs_per_user`), which later runs in
       *  this file need for their own steps. */
      const started: string[] = [];
      afterEach(async () => {
        for (const taskId of started.splice(0))
          await terminateTaskWith(
            { pool, privateKey, supervisorClient: supervisor },
            workspaceId,
            ids.alice,
            taskId,
          );
      });
      /** A run of a Trigger whose step's Worker may act: its goal advanced to the step's attempt,
       *  which asks for one write (`asked`), next to one no step asked for (`outside`). `carol` is
       *  an approver who is not the owner: an operator holding a grant on the gate (I14). */
      const stepRequests = async () => {
        const carol = await newPrincipal('operator');
        const gate = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ids.owner,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `tr4-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'tr4-salt',
            activityId: activity.id,
            registeredBy: { id: ids.owner, kind: 'human' },
          });
          for (const holder of [ids.alice, carol])
            await client.query(
              `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
               values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
              [workspaceId, holder, registered.gatekeeperId, ids.owner],
            );
          return registered.gatekeeperId;
        });
        const acting = await publishWorker({
          systemPrompt: 'You check a site.',
          capabilities: ['request_action'],
          gates: [gate],
        });
        const own = await publishedProcedure(acting);
        const made = await create({
          action: { kind: 'procedure', ...own, parameters: { site: 'main' } },
          readOnly: false,
        });
        await fire(made, firstTime(made));
        const run = await lastRunOf(made.id);
        if (run.goal_run_id === null) throw new Error(`run ${run.id} started no goal`);
        await advanceGoalRun(
          {
            pool,
            taskRuntime: { pool, privateKey, supervisorClient: supervisor },
            options: { retryBackoffMs: () => 0 },
          },
          { workspaceId, goalRunId: run.goal_run_id, requesterId: ids.alice },
        );
        const [task] = await rows<{ id: string; step_run_id: string }>(
          `select t.id, t.step_run_id from tasks t
             join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
            where t.workspace_id = $1 and s.goal_run_id = $2 and t.step_attempt is not null`,
          [workspaceId, run.goal_run_id],
        );
        if (!task) throw new Error(`goal ${run.goal_run_id} started no step attempt`);
        started.push(task.id);
        const [workerRun] = await rows<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, task.id],
        );
        if (!workerRun) throw new Error(`step attempt ${task.id} has no WorkerRun`);
        const ask = (stepRunId: string | undefined) =>
          admin((client) =>
            requestAction(client, workspaceId, {
              gatekeeperId: gate,
              actionKind: 'test.tr4.write',
              resourceScope: gate,
              blastRadius: 'medium',
              operationAutoApprovable: true,
              awaitDecision: false,
              onBehalfOf: ids.alice,
              actorRuntime: 'pi',
              ...(stepRunId !== undefined ? { stepRunId, parentWorkerRunId: workerRun.id } : {}),
              requesterScope: {
                capabilities: ['request_action'],
                resources: { gatekeeper: [gate] },
              },
            }),
          );
        const asked = await ask(task.step_run_id);
        expect(asked.status).toBe('pending_approval');
        const outside = await ask(undefined);
        expect(outside.status).toBe('pending_approval');
        return { carol, acting, made, run, goalRunId: run.goal_run_id, task, asked, outside };
      };
      const approvers = (carol: string) =>
        [
          { id: ids.owner, role: 'owner' },
          { id: carol, role: 'operator' },
        ] as const;

      it('its step’s Task and the request it waits on read `fromTrigger` as its goal does — every read of them; a Task and a request no Trigger started read none', async () => {
        const { carol, acting, made, run, goalRunId, task, asked, outside } = await stepRequests();

        // The Trigger as it reads now, the run that started the goal, the Trigger's conversation —
        // the same four on the goal, its Task and the request its Task made.
        const named = {
          triggerId: made.id,
          triggerName: made.name,
          triggerRunId: run.id,
          chatId: made.chatId,
        };
        expect(made.chatId).not.toBeNull();
        const goal = (await as('alice', 'get_goal', { goalRunId })) as {
          fromTrigger?: unknown;
        };
        expect(goal.fromTrigger).toEqual(named);

        const read = TaskWireSchema.parse(await as('alice', 'get_task', { taskId: task.id }));
        expect(read.fromTrigger).toEqual(named);
        const tasks = (await as('alice', 'list_tasks', {})) as { items: unknown[] };
        const listedTask = tasks.items
          .map((item) => TaskWireSchema.parse(item))
          .find((item) => item.id === task.id);
        expect(listedTask?.fromTrigger).toEqual(named);

        let listed: ActionRequestWire[] = [];
        for (const reader of approvers(carol)) {
          const got = ActionRequestWireSchema.parse(
            await call(reader.id, reader.role, 'get_action', { actionRequestId: asked.id }),
          );
          expect(got.fromTrigger).toEqual(named);
          const pending = (await call(reader.id, reader.role, 'list_pending', {})) as {
            items: unknown[];
          };
          listed = pending.items.map((item) => ActionRequestWireSchema.parse(item));
          expect(listed.find((row) => row.id === asked.id)?.fromTrigger).toEqual(named);
          const history = (await call(reader.id, reader.role, 'list_action_requests', {})) as {
            items: unknown[];
          };
          const historyRow = history.items
            .map((item) => ActionRequestWireSchema.parse(item))
            .find((row) => row.id === asked.id);
          expect(historyRow?.fromTrigger).toEqual(named);
        }

        // A request no goal made reads none, nor does a Task outside any goal.
        const plain = ActionRequestWireSchema.parse(
          await as('owner', 'get_action', { actionRequestId: outside.id }),
        );
        expect(plain).not.toHaveProperty('fromTrigger');
        expect(listed.find((row) => row.id === outside.id)).not.toHaveProperty('fromTrigger');
        const loose = await admin((client) =>
          client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
             values ($1, 'completed', $2, $3, $4) returning id`,
            [workspaceId, ids.alice, acting.definitionId, acting.version],
          ),
        );
        const looseId = loose.rows[0]?.id;
        if (!looseId) throw new Error('no loose Task');
        const looseRead = TaskWireSchema.parse(await as('alice', 'get_task', { taskId: looseId }));
        expect(looseRead).not.toHaveProperty('fromTrigger');
      });

      it('its goal’s model calls are its own in the owner’s daily usage split by scheduled task, named as it reads now; every other call is no_trigger’s (TR4c)', async () => {
        const made = await create();
        await fire(made, firstTime(made));
        const run = await lastRunOf(made.id);
        if (run.goal_run_id === null) throw new Error(`run ${run.id} started no goal`);
        await advanceGoalRun(
          {
            pool,
            taskRuntime: { pool, privateKey, supervisorClient: supervisor },
            options: { retryBackoffMs: () => 0 },
          },
          { workspaceId, goalRunId: run.goal_run_id, requesterId: ids.alice },
        );
        // The Handle the step attempt's Worker holds: what llm-proxy meters its calls under.
        const [worked] = await rows<{ task_id: string; session_id: string; jti: string }>(
          `select t.id as task_id, w.session_id, h.jti
             from tasks t
             join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
             join capability_handles h on h.workspace_id = w.workspace_id and h.session_id = w.session_id
            where t.workspace_id = $1 and t.goal_run_id = $2 and t.step_attempt is not null`,
          [workspaceId, run.goal_run_id],
        );
        if (!worked) throw new Error(`goal ${run.goal_run_id} has no Worker holding a Handle`);
        started.push(worked.task_id);
        // A Task of the goal that is no step attempt — a child the step attempt's Worker invoked —
        // runs its own Worker under a session of its own: its calls are the scheduled task's too.
        const child = await admin(async (client) => {
          const task = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, goal_run_id, step_run_id, plan_revision)
             select workspace_id, 'running', on_behalf_of, worker_definition_id,
                    worker_definition_version, goal_run_id, step_run_id, plan_revision
               from tasks where workspace_id = $1 and id = $2
             returning id`,
            [workspaceId, worked.task_id],
          );
          const taskId = task.rows[0]?.id as string;
          const session = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             select workspace_id, principal_id, kind, on_behalf_of, 'active'
               from sessions where workspace_id = $1 and id = $2
             returning id`,
            [workspaceId, worked.session_id],
          );
          const sessionId = session.rows[0]?.id as string;
          await client.query(
            `insert into worker_runs (workspace_id, status, task_id, parent_worker_run_id, session_id)
             select workspace_id, 'running', $3, id, $4
               from worker_runs where workspace_id = $1 and session_id = $2`,
            [workspaceId, worked.session_id, taskId, sessionId],
          );
          const parent = await client.query<{ scope: Parameters<typeof issueHandle>[1]['scope'] }>(
            'select scope from capability_handles where workspace_id = $1 and jti = $2',
            [workspaceId, worked.jti],
          );
          const issued = await issueHandle(client, {
            sessionId,
            scope: parent.rows[0]?.scope ?? entryScope(),
            ttlSeconds: 3600,
            privateKey,
            basis: { kind: 'role', role: 'builder', credential: null },
          });
          return { task_id: taskId, session_id: sessionId, jti: issued.jti };
        });
        started.push(child.task_id);
        const [childTask] = await rows<{ step_attempt: number | null; goal_run_id: string }>(
          'select step_attempt, goal_run_id from tasks where workspace_id = $1 and id = $2',
          [workspaceId, child.task_id],
        );
        expect(childTask).toEqual({ step_attempt: null, goal_run_id: run.goal_run_id });
        // A call no Trigger made: the owner's own conversation.
        const outside = await admin(async (client) => {
          const session = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'entry', $2, 'active') returning id`,
            [workspaceId, ids.owner],
          );
          const sessionId = session.rows[0]?.id as string;
          const issued = await issueHandle(client, {
            sessionId,
            scope: entryScope(),
            ttlSeconds: 3600,
            privateKey,
            basis: { kind: 'role', role: 'owner', credential: null },
          });
          return { session_id: sessionId, jti: issued.jti };
        });
        const meter = (handle: { session_id: string; jti: string }, second: number, cost: number) =>
          admin((client) =>
            client.query(
              `insert into llm_usage (
                 workspace_id, session_id, jti, provider, model, input_tokens, output_tokens,
                 cost_usd, started_at, finished_at, status, request_id
               ) values ($1, $2, $3, 'example-provider', 'model-a', 100, 10, $4,
                         date_trunc('day', now() at time zone 'utc') at time zone 'utc'
                           + make_interval(secs => $5),
                         now(), 'completed', $6)`,
              [workspaceId, handle.session_id, handle.jti, cost, second, randomUUID()],
            ),
          );
        await meter(worked, 1, 0.25);
        await meter(worked, 2, 0.125);
        await meter(child, 4, 0.0625);
        await meter(outside, 3, 1);

        const daily = async () =>
          WorkspaceLlmUsageDailyWireSchema.parse(
            await as('owner', 'get_llm_usage_daily', { days: 1, groupBy: 'trigger' }),
          );
        const out = await daily();
        expect(out.groupBy).toBe('trigger');
        const mine = out.groups.find(
          (group) => group.kind === 'trigger' && group.triggerId === made.id,
        );
        expect(mine).toMatchObject({ kind: 'trigger', name: made.name, calls: 3, refusedCalls: 0 });
        expect(mine?.costUsd).toBeCloseTo(0.4375, 9);
        const rest = out.groups.filter((group) => group.kind === 'no_trigger');
        expect(rest).toHaveLength(1);
        expect(rest[0]?.calls).toBeGreaterThanOrEqual(1);
        // Every call is in exactly one group: the day's groups add up to the day.
        const [today] = out.days;
        expect(today?.groups.reduce((sum, entry) => sum + entry.calls, 0)).toBe(today?.calls);
        expect(
          today?.groups.reduce((sum, entry) => sum + entry.costUsd, 0) ?? Number.NaN,
        ).toBeCloseTo(today?.costUsd ?? 0, 9);

        // Renamed, it reads by its new name.
        await as('alice', 'update_trigger', {
          triggerId: made.id,
          revision: made.revision,
          name: 'tr4c renamed',
        });
        const renamed = (await daily()).groups.find(
          (group) => group.kind === 'trigger' && group.triggerId === made.id,
        );
        expect(renamed).toMatchObject({ name: 'tr4c renamed', calls: 3 });
      });

      it('the request a goal step made names that goal and step on every read — the statement as every read shows it, its first line, cut; a request no step made names none (legacy 1052, TR4b)', async () => {
        const { carol, goalRunId, task, asked, outside } = await stepRequests();
        const [step] = await rows<{ step_key: string }>(
          'select step_key from step_runs where workspace_id = $1 and id = $2',
          [workspaceId, task.step_run_id],
        );
        if (!step) throw new Error(`no step ${task.step_run_id}`);
        /** The request as each approver reads it: `get_action`, its `list_pending` row and its
         *  `list_action_requests` row. */
        const everyRead = async (actionRequestId: string) => {
          const reads: ActionRequestWire[] = [];
          for (const reader of approvers(carol)) {
            reads.push(
              ActionRequestWireSchema.parse(
                await call(reader.id, reader.role, 'get_action', { actionRequestId }),
              ),
            );
            for (const list of ['list_pending', 'list_action_requests']) {
              const page = (await call(reader.id, reader.role, list, {})) as { items: unknown[] };
              const row = page.items
                .map((item) => ActionRequestWireSchema.parse(item))
                .find((item) => item.id === actionRequestId);
              if (!row) throw new Error(`${list} for ${reader.role} lists no ${actionRequestId}`);
              reads.push(row);
            }
          }
          return reads;
        };
        const named = async (statement: string, statementTruncated: boolean) => {
          for (const read of await everyRead(asked.id))
            expect(read.fromGoalStep).toEqual({
              goalRunId,
              statement,
              statementTruncated,
              stepKey: step.step_key,
            });
        };

        const goal = (await as('alice', 'get_goal', { goalRunId })) as { statement: string };
        expect(goal.statement).not.toContain('\n');
        await named(goal.statement, false);
        for (const read of await everyRead(outside.id))
          expect(read).not.toHaveProperty('fromGoalStep');

        // A statement stored with a credential in it (one written before proposals refused them)
        // and a second line: masked first, then only its first line. A statement never changes
        // (the `goal_runs` update guard), so the fixture writes it with the guards off.
        const restate = (statement: string) =>
          admin(async (client) => {
            await client.query('set local session_replication_role = replica');
            await client.query(
              'update goal_runs set statement = $3 where workspace_id = $1 and id = $2',
              [workspaceId, goalRunId, statement],
            );
          });
        await restate(
          `rotate the key, the old one is API_KEY=${'abcdefghijklmnopqrstuvwxyz0123'}\nthen tell the team`,
        );
        await named('rotate the key, the old one is API_KEY=[redacted]', true);
        // One long line is cut at the limit, in characters, not UTF-16 units.
        const long = `${'目'.repeat(GOAL_STEP_STATEMENT_MAX_CHARS - 1)}🎯${'标'.repeat(10)}`;
        await restate(long);
        await named(`${'目'.repeat(GOAL_STEP_STATEMENT_MAX_CHARS - 1)}🎯…`, true);
        await restate('目'.repeat(GOAL_STEP_STATEMENT_MAX_CHARS));
        await named('目'.repeat(GOAL_STEP_STATEMENT_MAX_CHARS), false);
      });
    });

    describe('a read-only run whose plan declares no acceptance check is reported (C-006 TR3b, goal/0023)', () => {
      /** The goal advancer's end of a run, written as it would be — the status guard on. */
      const reportByHand = (goalRunId: string) =>
        rows(
          `update goal_runs set status = 'completed', ended_at = now(), next_tick_at = null
            where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId],
        );

      it('ends when its step is done: completed with no outcome, read as reported, no check made; the next time runs', async () => {
        const own = await publishWorker({ systemPrompt: 'You check a site.' });
        const made = await create({
          action: {
            kind: 'procedure',
            ...(await publishedProcedure(own)),
            parameters: { site: 'main' },
          },
          readOnly: true,
        });
        const goal = await ranOnce(made, firstTime(made));
        expect(goal).toMatchObject({ status: 'completed', outcome: null, outcomeBasis: null });
        expect(goal.endedAt).not.toBeNull();
        const read = (await as('alice', 'get_goal', { goalRunId: goal.id })) as {
          planRevision: { hints: { code: string }[] };
        };
        expect(read).toMatchObject({
          status: 'completed',
          outcome: 'reported',
          outcomeBasis: null,
          readOnly: true,
          // Its results are in the Trigger's own conversation (UX on #1721).
          fromTrigger: { triggerId: made.id, chatId: made.chatId },
        });
        expect(made.chatId).not.toBeNull();
        // Nothing is left to the requester's word either (UX on #1721).
        expect(read.planRevision.hints.map((hint) => hint.code)).not.toContain(
          'requester_confirm_only',
        );
        // Nothing was checked: no round, not even the requester's implicit confirmation.
        expect(
          await rows(
            'select 1 from goal_acceptance_checks where workspace_id = $1 and goal_run_id = $2',
            [workspaceId, goal.id],
          ),
        ).toEqual([]);
        const report = await auditOf(goal.id, 'goal_run.report');
        expect(report).toHaveLength(1);
        expect(report[0]?.payload).not.toHaveProperty('outcome');
        // It ended, so the Trigger's next time is no overlap.
        await fire(made, later(firstTime(made), DAY_MS));
        expect((await lastRunOf(made.id)).outcome).toBe('started');

        // Never a precedent, never an attainment: no verdict to learn from.
        const precedents = (await as('alice', 'find_goal_precedents', {
          workerDefinitionIds: [own.definitionId],
        })) as { items: unknown[] };
        expect(precedents.items).toEqual([]);
        const stats = (await as('alice', 'get_worker_definition_stats', {
          definitionId: own.definitionId,
        })) as {
          versions: { outcomes: { primary: { total: number }; proxy: { total: number } } }[];
        };
        expect(stats.versions[0]?.outcomes.primary.total).toBe(0);
        expect(stats.versions[0]?.outcomes.proxy.total).toBe(0);
      });

      it('a run that may act, or whose plan declares a check, is verified as before', async () => {
        const acting = await create();
        const verifying = await ranOnce(acting, firstTime(acting));
        expect(verifying).toMatchObject({ status: 'verifying', outcome: null });
        // The requester confirms it, and its plan says so.
        const read = (await as('alice', 'get_goal', { goalRunId: verifying.id })) as {
          readOnly: boolean;
          planRevision: { hints: { code: string }[] };
        };
        expect(read.readOnly).toBe(false);
        expect(read.planRevision.hints.map((hint) => hint.code)).toContain(
          'requester_confirm_only',
        );
        const checked = await publishedProcedure(worker, [
          { kind: 'verify', description: 'The site answers.' },
        ]);
        const confirming = await create({
          action: { kind: 'procedure', ...checked, parameters: { site: 'main' } },
          readOnly: true,
        });
        expect(await ranOnce(confirming, firstTime(confirming))).toMatchObject({
          status: 'verifying',
          outcome: null,
        });
      });

      it('the database ends a run with no outcome only as a report: read-only, from a Trigger, nothing declared, every step done', async () => {
        const notDone = await create({ readOnly: true });
        await fire(notDone, firstTime(notDone));
        const fresh = await goalOf((await lastRunOf(notDone.id)).goal_run_id);
        expect(fresh.status).toBe('running');
        await expect(reportByHand(fresh.id)).rejects.toThrow(
          /reported only once every step of its plan is done/,
        );

        const declared = await create({
          action: {
            kind: 'procedure',
            ...(await publishedProcedure(worker, [
              { kind: 'verify', description: 'The site answers.' },
            ])),
            parameters: { site: 'main' },
          },
          readOnly: true,
        });
        await fire(declared, firstTime(declared));
        const withCheck = (await lastRunOf(declared.id)).goal_run_id;
        if (withCheck === null) throw new Error('the run started no goal');
        await expect(reportByHand(withCheck)).rejects.toThrow(
          /plan in force declares acceptance checks is verified, never reported/,
        );

        const acting = await create();
        await fire(acting, firstTime(acting));
        const mayAct = (await lastRunOf(acting.id)).goal_run_id;
        if (mayAct === null) throw new Error('the run started no goal');
        await expect(reportByHand(mayAct)).rejects.toThrow(
          /only a read-only run a scheduled task started is reported/,
        );
      });
    });

    describe('a prompt action: a sentence handed to the read-only Worker (C-006 TR3b)', () => {
      const SENTENCE = 'Say how the main site answered overnight.';
      /** A `prompt` Trigger's fields: no budget named, the platform's default its runs'. */
      const prompt = (fields: Record<string, unknown> = {}) => ({
        action: { kind: 'prompt', text: SENTENCE },
        budget: undefined,
        ...fields,
      });

      // A builder's run is the one that tests legacy 1032: a member's own scope holds no proposal,
      // so only a builder's step would carry one were the read-only rule not to drop it.
      it.each(['member', 'builder'] as const)(
        'a %s’s runs one step, the pinned Worker handed its sentence, read-only, within the platform’s budget — reported once the step is done; the step holds nothing that acts or proposes (legacy 1032)',
        async (role) => {
          const creator = await newPrincipal(role);
          const made = await create(prompt(), { id: creator, role });
          expect(made).toMatchObject({
            readOnly: true,
            budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
            action: {
              kind: 'prompt',
              text: SENTENCE,
              workerDefinitionId: worker.definitionId,
              workerVersion: worker.version,
            },
          });

          await fire(made, firstTime(made));
          expect(await lastRunOf(made.id)).toMatchObject({ outcome: 'started', failure: null });
          const goal = await goalOf((await lastRunOf(made.id)).goal_run_id);
          expect(goal).toMatchObject({
            readOnly: true,
            onBehalfOf: creator,
            statement: NAME,
            budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
            fromTrigger: { triggerId: made.id },
          });
          const plan = (await admin((client) => getPlanRevision(client, workspaceId, goal.id, 1)))
            ?.plan;
          expect(plan).toMatchObject({
            steps: [
              {
                key: 'report',
                worker: { definitionId: worker.definitionId, version: worker.version },
                input: SENTENCE,
              },
            ],
          });
          expect((plan?.steps as unknown[]).length).toBe(1);
          expect(plan).not.toHaveProperty('acceptance');

          const step = await startedStep(goal);
          const [task] = await rows<{ run_config_snapshot: unknown }>(
            'select run_config_snapshot from tasks where workspace_id = $1 and id = $2',
            [workspaceId, step.taskId],
          );
          const handle = RunConfigSnapshotSchema.parse(task?.run_config_snapshot).handle;
          // The Worker declares none, so it would hold the platform's default — proposals among them —
          // and a builder's step that is not read-only does hold them.
          expect(
            defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES).some((name) =>
              name.startsWith('propose_'),
            ),
          ).toBe(true);
          const acting = await admin((client) =>
            resolveStepAuthority(client, workspaceId, creator, {
              definitionId: worker.definitionId,
              version: worker.version,
            }),
          );
          if (acting.kind !== 'ok') throw new Error(`no step authority: ${acting.refusal.detail}`);
          expect(acting.childScope.capabilities.some((name) => name.startsWith('propose_'))).toBe(
            role === 'builder',
          );
          expect(handle.capabilities.filter((name) => name.startsWith('propose_'))).toEqual([]);
          expect(handle.capabilities.filter(isExecuteClassCapability)).toEqual([]);
          expect(handle.capabilities).toContain('report_task_result');
          expect(handle.gatekeepers ?? []).toEqual([]);
          // Legacy 642: nor does it start Workers — the run's one Worker is the advancer's — and
          // the run still reports, below.
          expect(handle.capabilities).not.toContain('invoke_worker');
          expect(handle.capabilities).not.toContain('find_workers');
          const [minted] = await rows<{ scope: { capabilities: string[] } }>(
            `select h.scope from worker_runs w
             join capability_handles h
               on h.workspace_id = w.workspace_id and h.session_id = w.session_id
            where w.workspace_id = $1 and w.id = $2`,
            [workspaceId, step.workerRunId],
          );
          expect([...(minted?.scope.capabilities ?? [])].sort()).toEqual(
            [...handle.capabilities].sort(),
          );

          expect(await finishedStep(goal, step)).toMatchObject({
            status: 'completed',
            outcome: null,
            outcomeBasis: null,
          });
          expect(await call(creator, role, 'get_goal', { goalRunId: goal.id })).toMatchObject({
            status: 'completed',
            outcome: 'reported',
          });
        },
      );

      /** A gate that answers in-process, its one Operation reading `value()` off one meter. */
      async function meterGate(value: () => number): Promise<string> {
        const notHere = () => Promise.reject(new Error('not asked in this file'));
        const gatekeeperClient: GatekeeperClient = {
          describeOperations: notHere,
          observe: async () => ({
            data: { value: value() },
            observedFacts: [
              { objectType: 'test.Meter', identity: { id: 'm1' }, properties: { value: value() } },
            ],
          }),
          simulate: notHere,
          apply: notHere,
          lookupApply: notHere,
          revert: notHere,
          health: notHere,
          storeConnectedAccount: notHere,
          deleteConnectedAccount: notHere,
        };
        const withTransaction = createAdminWithTransaction(pool);
        setRequestActionDeps({
          gatekeeperClient,
          drainer: new ApprovalDrainer({
            executor: createGatekeeperActionExecutor({ gatekeeperClient, withTransaction }),
            withTransaction,
          }),
        });
        return admin(async (client) => {
          const by = { id: ids.owner, kind: 'human' } as const;
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ids.owner,
          });
          const { gatekeeperId } = await registerGatekeeper(client, workspaceId, {
            name: `meter-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-meter',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'tr3-salt',
            activityId: activity.id,
            registeredBy: by,
          });
          await importManifest(client, workspaceId, {
            gatekeeperId,
            operations: [METER_READ],
            proposedBy: by,
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId,
            name: METER_READ.name,
            actor: { principalId: ids.owner, role: 'owner' },
          });
          return gatekeeperId;
        });
      }

      /** The call a WorkerRun's container makes with the Handle it was minted. */
      async function runCaller(workerRunId: string): Promise<ResolvedCaller> {
        const [minted] = await rows<{ jti: string; sid: string; obo: string; scope: unknown }>(
          `select h.jti, h.session_id as sid, h.on_behalf_of as obo, h.scope
             from worker_runs w
             join capability_handles h
               on h.workspace_id = w.workspace_id and h.session_id = w.session_id
            where w.workspace_id = $1 and w.id = $2`,
          [workspaceId, workerRunId],
        );
        if (!minted) throw new Error(`WorkerRun ${workerRunId} has no Handle`);
        const iat = Math.floor(Date.now() / 1000);
        return {
          channel: 'handle',
          claims: {
            ...minted,
            ws: workspaceId,
            scope: CapabilityScopeSchema.parse(minted.scope),
            iat,
            exp: iat + 600,
          },
        };
      }

      // What a scheduled watch of a changing reading does to the graph. Observed through a gate, the
      // reading is the gate's account, one origin whichever run asked: it moves on. Reported by each
      // run as a Fact of its own, it is that run's word, and runs that differ leave a Conflict.
      it('a reading that changes between runs, observed through a gate: the Object moves on, no Conflict — the runs’ own Facts of it open one', async () => {
        const reading = { value: 0 };
        const gate = await meterGate(() => reading.value);
        const made = await create(prompt());
        const conflictsOn = async (linkType: string) =>
          (
            await rows(
              `select 1 from conflicts c
                 join links l on l.workspace_id = c.workspace_id and l.id = c.link_a_id
                where c.workspace_id = $1 and l.link_type = $2 and $3 in (l.source_object_id, l.target_object_id)`,
              [workspaceId, linkType, meterId],
            )
          ).length;
        let meterId: string | undefined;
        let time = firstTime(made);
        for (const value of [41, 42, 43]) {
          reading.value = value;
          await fire(made, time);
          const goal = await goalOf((await lastRunOf(made.id)).goal_run_id);
          const step = await startedStep(goal);
          const run = await runCaller(step.workerRunId);
          expect(
            await dispatchCapability({ pool }, run, 'observe_operation', {
              gatekeeperId: gate,
              operation: METER_READ.name,
              params: {},
            }),
          ).toMatchObject({ status: 'ok', data: { value }, observedFactCount: 1 });
          const standing = await rows<{ meter: string; value: number }>(
            `select o.id as meter, (o.properties ->> 'value')::int as value
               from links l
               join objects o on o.workspace_id = l.workspace_id and o.id = l.target_object_id
              where l.workspace_id = $1 and l.source_object_id = $2 and l.link_type = 'observed'
                and l.superseded_at is null and l.invalidated_at is null`,
            [workspaceId, gate],
          );
          meterId ??= standing[0]?.meter;
          expect(standing).toEqual([{ meter: meterId, value }]);

          await dispatchCapability({ pool }, run, 'report_task_result', {
            summary: `the meter reads ${value}`,
            factsToAssert: [
              {
                linkType: 'reads',
                source: { objectId: meterId },
                target: { objectId: meterId },
                properties: { value },
              },
            ],
          });
          expect((await settledGoal(goal)).status).toBe('completed');
          time = later(time, DAY_MS);
        }
        expect(await conflictsOn('observed')).toBe(0);
        expect(await conflictsOn('reads')).toBeGreaterThan(0);
      });

      it('its pinned Worker no longer a read-only one its creator may use: skipped `target_unpublished`, and paused `procedure_unpublished`', async () => {
        const member = await newPrincipal('member');
        const made = await create(prompt(), { id: member, role: 'member' });
        await admin((client) =>
          setAgentProfile(client, workspaceId, member, ids.owner, {
            excludedWorkerDefinitions: [worker.definitionId],
          }),
        );
        await fire(made, firstTime(made));
        expect(await lastRunOf(made.id)).toMatchObject({
          outcome: 'skipped',
          skip_reason: 'target_unpublished',
          goal_run_id: null,
        });
        expect(await goalsOf(made.id)).toBe(0);
        expect(await rowOf(made.id)).toMatchObject({
          status: 'paused',
          pause_reason: 'procedure_unpublished',
        });
        expect(await deliver(made.id)).toEqual(['auto_paused']);
      });
    });

    describe('the database holds a run and its goal to each other (goal/0022)', () => {
      const BUDGET_COLUMNS =
        'budget_max_tokens, budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds';

      it('a goal naming a run that did not start it, a read-only goal no Trigger started, a run naming a goal that does not name it', async () => {
        const made = await create();
        await fire(made, firstTime(made));
        const run = await lastRunOf(made.id);
        await expect(
          rows(
            `insert into goal_runs (workspace_id, status, on_behalf_of, statement, trigger_id, trigger_run_id, ${BUDGET_COLUMNS})
             values ($1, 'proposed', $2, 'x', $3, $4, 1, 1, 0, 1)`,
            [workspaceId, ids.alice, made.id, run.id],
          ),
        ).rejects.toThrow(/did not start it/);
        await expect(
          rows(
            `insert into goal_runs (workspace_id, status, on_behalf_of, statement, read_only, ${BUDGET_COLUMNS})
             values ($1, 'proposed', $2, 'x', true, 1, 1, 0, 1)`,
            [workspaceId, ids.alice],
          ),
        ).rejects.toThrow(/goal_runs_from_trigger/);
        const [plain] = await rows<{ id: string }>(
          `insert into goal_runs (workspace_id, status, on_behalf_of, statement, ${BUDGET_COLUMNS})
           values ($1, 'proposed', $2, 'x', 1, 1, 0, 1) returning id`,
          [workspaceId, ids.alice],
        );
        await expect(
          rows(
            `insert into trigger_runs (workspace_id, trigger_id, revision, cause, scheduled_for, outcome, goal_run_id)
             values ($1, $2, 1, 'manual', now(), 'started', $3)`,
            [workspaceId, made.id, plain?.id],
          ),
        ).rejects.toThrow(/does not name it/);
      });

      it('a goal read-only otherwise than the revision its run ran under', async () => {
        const made = await create();
        expect(made.readOnly).toBe(false);
        const goalRunId = randomUUID();
        const runId = randomUUID();
        // A goal and the run that started it, written together as a run writes them.
        const both = (readOnly: boolean) =>
          admin(async (client) => {
            await client.query(
              `insert into goal_runs (workspace_id, id, status, on_behalf_of, statement, trigger_id, trigger_run_id, read_only, ${BUDGET_COLUMNS})
               values ($1, $2, 'proposed', $3, 'x', $4, $5, $6, 1, 1, 0, 1)`,
              [workspaceId, goalRunId, ids.alice, made.id, runId, readOnly],
            );
            await client.query(
              `insert into trigger_runs (workspace_id, id, trigger_id, revision, cause, scheduled_for, outcome, goal_run_id)
               values ($1, $2, $3, 1, 'manual', now(), 'started', $4)`,
              [workspaceId, runId, made.id, goalRunId],
            );
          });
        await expect(both(true)).rejects.toThrow(/not read-only as it is/);
        // The same two, read-only as the revision is: held.
        await both(false);
        expect(await goalsOf(made.id)).toBe(1);
      });
    });
  },
);
