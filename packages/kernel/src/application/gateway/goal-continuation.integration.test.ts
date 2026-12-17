import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HandleClaims, Operation, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type { GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import { withdrawActionRequest } from '../../governance/approval/execution.js';
import { ApprovalDrainer } from '../../governance/approval/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  importManifest,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { HANDOFF_JUDGMENT_OVERDUE_MS } from '../goal/continuation.js';
import { createGoalRun } from '../goal/index.js';
import { HANDOFF_JUDGMENT_DELAY_MS, judgeTaskHandoff, readTaskHandoff } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { createAdminWithTransaction, createGatekeeperActionExecutor } from './action-executor.js';
import { dispatchCapability } from './dispatch.js';
import { setRequestActionDeps } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for legacy 967 stage 3, wave
 * W3-2 (docs/tool-result-and-budget-design-2026-11-27.md §4.6 「目标里的步骤」): a goal step's
 * attempt that hands off unfinished work (`unfinished`, W3-1) may leave the step's `output` out;
 * once the kernel has judged the handoff, the advancer continues one judged near its budget with
 * the step's next attempt (`running --continue--> ready`, goal/0025; the new attempt Task names
 * the one it continues, task/0021, and `get_task` shows it the handoff), within the step's
 * attempts and `task.max_continuations`. One that is not continued is the step's result as it is,
 * or — without the output the step asks for — an attempt that ended without an accepted result
 * (reworked once, as legacy 358's are). The advancer waits for a pending judgment, and stops
 * waiting when it is overdue. The goal/0025 and task/0021 guards close the file.
 *
 * W3-3b (§4.6 「「没有进展」怎么判」): an attempt that continues another goes on only when it made a
 * gate call or wrote an observed Fact its chain had not; one that did not — or that handed off the
 * list the attempt before it did — is the step's result as it is, and the goal waits for a person.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };

const SCAN_SCHEMA = {
  type: 'object',
  properties: { hosts: { type: 'array', items: { type: 'string' }, minItems: 1 } },
  required: ['hosts'],
  additionalProperties: false,
};

const HANDOFF = {
  summary: 'scanned the first rack',
  findings: ['h1 and h2 answer'],
  unfinished: ['scan racks 2 and 3'],
};

/** An observe-class Operation a gated step's Worker reads hosts through. */
const READ_HOSTS: Operation = {
  name: 'w33b.read_hosts',
  description: 'Reads the hosts of a rack.',
  binding: { kind: 'http', method: 'GET', path: '/hosts' },
  params_schema: {},
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

/** An execute-class Operation no one approves here: a request for it waits for approval. */
const RESTART_HOST: Operation = {
  name: 'w33d.restart_host',
  description: 'Restarts a host.',
  binding: { kind: 'http', method: 'POST', path: '/restart' },
  params_schema: {},
  mode: 'execute',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: false,
  await_decision: false,
  reads: [],
  writes: [],
};

const notInThisFile = async (): Promise<never> => {
  throw new Error('the step continuation tests call no other gate method');
};
/** A gate client that answers every observe in-process, reporting nothing observed. */
const STEP_GATE: GatekeeperClient = {
  describeOperations: notInThisFile,
  observe: async () => ({ data: { ok: true }, observedFacts: [] }),
  // A request for `RESTART_HOST` waits for approval; its card asks what it would do.
  simulate: async () => ({ description: 'restarts the host (test fake)' }),
  apply: notInThisFile,
  lookupApply: notInThisFile,
  revert: notInThisFile,
  health: notInThisFile,
  storeConnectedAccount: notInThisFile,
  deleteConnectedAccount: notInThisFile,
};

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.23',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.23' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    return this.statuses.delete(workerRunId);
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

interface AttemptRow {
  id: string;
  status: string;
  step_attempt: number;
  failure_reason: string | null;
  input: unknown;
  result: Record<string, unknown> | null;
  output_schema: unknown;
  rejected_output: Record<string, unknown> | null;
  rework_of: Record<string, unknown> | null;
  continued_from: string | null;
  token_budget: string | null;
}

describe.runIf(DATABASE_URL !== undefined)(
  'goal step continuation — legacy 967 stage 3, W3-2 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let worker: { definitionId: string; version: number };
    /** W3-3b: a step Worker that reads through the file's gate. */
    let gatedWorker: { definitionId: string; version: number };
    let gateId: string;
    const supervisor = new FakeTaskSupervisorClient();

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    async function newPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, `${role}-${id.slice(0, 8)}`],
        ),
      );
      return id;
    }

    const human = (principalId: string): ResolvedCaller => ({
      channel: 'human',
      principal: { workspaceId, id: principalId, kind: 'human', role: 'member', displayName: null },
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
    });

    const parkGoal = (goalRunId: string) =>
      raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);

    /** Proposed with `steps` (each given the file's Worker), confirmed through the gateway, and
     *  advanced once — its first steps started. */
    async function startGoal(requesterId: string, steps: readonly Record<string, unknown>[]) {
      const created = await as(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'scan the lab, a part at a time',
          plan: { steps: steps.map((step) => ({ worker, ...step })) },
          budget: BUDGET,
        }),
      );
      await dispatchCapability({ pool }, human(requesterId), 'confirm_goal', {
        goalRunId: created.goalRunId,
        revision: 1,
      });
      await advanceOnce(created.goalRunId, requesterId);
      return created.goalRunId;
    }

    async function advanceOnce(goalRunId: string, requesterId: string) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 60 * 60 * 1000 },
        },
        { workspaceId, goalRunId, requesterId },
      );
      await parkGoal(goalRunId);
    }

    async function stepRun(goalRunId: string, key: string) {
      const [row] = await raw<{
        id: string;
        status: string;
        failure_category: string | null;
        attempt_count: number;
        continues_task_id: string | null;
      }>(
        `select id, status, failure_category, attempt_count, continues_task_id from step_runs
          where workspace_id = $1 and goal_run_id = $2 and step_key = $3
            and status <> 'superseded'`,
        [workspaceId, goalRunId, key],
      );
      if (!row) throw new Error(`no step ${key}`);
      return row;
    }

    const attempts = (stepRunId: string) =>
      raw<AttemptRow>(
        `select id, status, step_attempt, failure_reason, input, result, output_schema,
                rejected_output, rework_of, continued_from, token_budget
           from tasks where workspace_id = $1 and step_run_id = $2 order by step_attempt`,
        [workspaceId, stepRunId],
      );

    async function latest(goalRunId: string, key: string): Promise<AttemptRow> {
      const rows = await attempts((await stepRun(goalRunId, key)).id);
      const row = rows.at(-1);
      if (!row) throw new Error(`step ${key} has no attempt`);
      return row;
    }

    const goalRow = async (goalRunId: string) =>
      (
        await raw<{ status: string; pause_reason: string | null }>(
          'select status, pause_reason from goal_runs where workspace_id = $1 and id = $2',
          [workspaceId, goalRunId],
        )
      )[0];

    const lastPause = async (goalRunId: string) =>
      (
        await raw<{ payload: Record<string, unknown> }>(
          `select payload from audit_records
            where workspace_id = $1 and resource_id = $2 and action = 'goal_run.pause'
            order by created_at desc, id desc limit 1`,
          [workspaceId, goalRunId],
        )
      )[0]?.payload;

    /** The attempt Task's own Worker, as its Handle calls the gateway. */
    async function workerOf(taskId: string): Promise<ResolvedCaller> {
      const [row] = await raw<{
        session_id: string;
        jti: string;
        on_behalf_of: string;
        scope: HandleClaims['scope'];
        expires_at: Date;
      }>(
        `select wr.session_id, h.jti, h.on_behalf_of, h.scope, h.expires_at
           from worker_runs wr
           join capability_handles h
             on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
          where wr.workspace_id = $1 and wr.task_id = $2
          order by wr.started_at desc limit 1`,
        [workspaceId, taskId],
      );
      if (!row) throw new Error(`no WorkerRun Handle for Task ${taskId}`);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: row.session_id,
          obo: row.on_behalf_of,
          scope: row.scope,
          jti: row.jti,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(new Date(row.expires_at).getTime() / 1000),
        },
      };
    }

    const report = async (taskId: string, contract: Record<string, unknown>) =>
      dispatchCapability({ pool }, await workerOf(taskId), 'report_task_result', contract);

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

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'w32-step-continuation',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      const proposed = await as(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        }),
      );
      await as(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      worker = { definitionId: proposed.id, version: proposed.version };

      gateId = await as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const { gatekeeperId } = await registerGatekeeper(client, workspaceId, {
          name: 'w33b-gate',
          transportKind: 'http',
          target: 'w33b-gate',
          endpoint: 'http://w33b-gate.invalid:8080',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        await importManifest(client, workspaceId, {
          gatekeeperId,
          operations: [READ_HOSTS, RESTART_HOST],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        await publishOperation(client, workspaceId, { gatekeeperId, name: READ_HOSTS.name });
        await publishOperation(client, workspaceId, { gatekeeperId, name: RESTART_HOST.name });
        return gatekeeperId;
      });
      const gated = await as(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: {
            systemPrompt: 'You read hosts through a gate.',
            gates: [gateId],
            capabilities: ['request_action'],
          },
        }),
      );
      await as(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: gated.id,
          version: gated.version,
        }),
      );
      gatedWorker = { definitionId: gated.id, version: gated.version };
      const adminWithTransaction = createAdminWithTransaction(pool);
      setRequestActionDeps({
        gatekeeperClient: STEP_GATE,
        drainer: new ApprovalDrainer({
          executor: createGatekeeperActionExecutor({
            gatekeeperClient: STEP_GATE,
            withTransaction: adminWithTransaction,
          }),
          withTransaction: adminWithTransaction,
        }),
      });
    });

    afterAll(async () => {
      await raw(
        `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                paused_by_authority = null, ended_at = now(), next_tick_at = null
          where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
        [workspaceId],
      );
      await pool.end();
    });

    const owner = (): ResolvedCaller => {
      const caller = human(ownerId);
      return caller.channel === 'human'
        ? { ...caller, principal: { ...caller.principal, role: 'owner' } }
        : caller;
    };

    const setMaxContinuations = (value: number) =>
      dispatchCapability({ pool }, owner(), 'set_quota', { key: 'task.max_continuations', value });

    /** The attempt hands off — no output, `HANDOFF` unless `contract` is another — and the kernel
     *  judges it: near its budget when `near`
     *  (four fifths used and counted), not near otherwise (nothing counted). */
    async function handOff(
      taskId: string,
      near: boolean,
      contract: Record<string, unknown> = HANDOFF,
    ) {
      await report(taskId, contract);
      if (near) {
        await raw(
          `update tasks set tokens_used = (token_budget * 4) / 5, tokens_counted = (token_budget * 4) / 5
            where workspace_id = $1 and id = $2`,
          [workspaceId, taskId],
        );
      }
      const judged = await admin((client) => judgeTaskHandoff(client, workspaceId, taskId));
      expect(judged).toMatchObject({ nearLine: near, reason: near ? 'budget_share' : 'not_near' });
    }

    const stepAudits = (stepRunId: string) =>
      raw<{ action: string; payload: Record<string, unknown> }>(
        `select action, payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action like 'step_run.%'
          order by created_at, id`,
        [workspaceId, stepRunId],
      );

    it('a handoff judged near the budget is continued: the next attempt names it, get_task shows it the handoff, and its output completes the step', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, [{ key: 'scan', outputSchema: SCAN_SCHEMA }]);
      const first = await latest(goalRunId, 'scan');
      expect(Number(first.token_budget)).toBeGreaterThan(0);

      // The handoff needs no output; it is recorded pending, and the advancer waits for its
      // judgment — the step stays running, the run's next tick when the judgment is due.
      await report(first.id, HANDOFF);
      const reported = await latest(goalRunId, 'scan');
      expect(reported.status).toBe('completed');
      expect(reported.result).toMatchObject(HANDOFF);
      expect(reported.result).not.toHaveProperty('output');
      const pending = await admin((client) => readTaskHandoff(client, workspaceId, first.id));
      expect(pending.state).toBe('pending');
      const before = Date.now();
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 60 * 60 * 1000 },
        },
        { workspaceId, goalRunId, requesterId: requester },
      );
      const [tick] = await raw<{ next_tick_at: Date | null }>(
        'select next_tick_at from goal_runs where workspace_id = $1 and id = $2',
        [workspaceId, goalRunId],
      );
      await parkGoal(goalRunId);
      expect(await stepRun(goalRunId, 'scan')).toMatchObject({
        status: 'running',
        attempt_count: 1,
      });
      if (pending.state !== 'pending') throw new Error('unreachable');
      const due = pending.reportedAt.getTime() + HANDOFF_JUDGMENT_DELAY_MS;
      const at = tick?.next_tick_at?.getTime() ?? 0;
      expect(at).toBeGreaterThanOrEqual(Math.min(due, before));
      expect(at).toBeLessThanOrEqual(Math.max(due, Date.now()) + 5_000);

      // Judged near: the step goes back to ready naming the attempt, and starts its next one.
      await raw(
        `update tasks set tokens_used = (token_budget * 4) / 5, tokens_counted = (token_budget * 4) / 5
          where workspace_id = $1 and id = $2`,
        [workspaceId, first.id],
      );
      await admin((client) => judgeTaskHandoff(client, workspaceId, first.id));
      await advanceOnce(goalRunId, requester);
      const step = await stepRun(goalRunId, 'scan');
      expect(step).toMatchObject({ status: 'running', attempt_count: 2, continues_task_id: null });
      const second = await latest(goalRunId, 'scan');
      expect(second).toMatchObject({
        step_attempt: 2,
        status: 'running',
        continued_from: first.id,
        rework_of: null,
        output_schema: SCAN_SCHEMA,
      });
      // One advance moved and started it: its audit rows share a time, so they are matched, not
      // ordered.
      const audits = await stepAudits(step.id);
      expect(audits.filter((row) => row.action === 'step_run.continue')).toEqual([
        {
          action: 'step_run.continue',
          payload: expect.objectContaining({ continuesTaskId: first.id }),
        },
      ]);
      expect(audits.filter((row) => row.action === 'step_run.start')).toEqual(
        expect.arrayContaining([
          {
            action: 'step_run.start',
            payload: expect.objectContaining({ continuedFrom: first.id, attempt: 2 }),
          },
        ]),
      );

      // What the continuing Worker reads, and what a person reads of it.
      const continuationOf = { taskId: first.id, ...HANDOFF, actionRequests: [] };
      const shown = (await dispatchCapability({ pool }, await workerOf(second.id), 'get_task', {
        taskId: second.id,
      })) as Record<string, unknown>;
      expect(shown).toMatchObject({ continuationOf, reworkOf: null });
      const seen = (await dispatchCapability({ pool }, human(requester), 'get_task', {
        taskId: second.id,
      })) as Record<string, unknown>;
      expect(seen.continuationOf).toEqual(continuationOf);
      const earlier = (await dispatchCapability({ pool }, human(requester), 'get_task', {
        taskId: first.id,
      })) as Record<string, unknown>;
      expect(earlier).not.toHaveProperty('continuationOf');

      // The handoff is redacted when it is written (`scrubReport`); a read masks it again, for a
      // row written before a rule knew its pattern. Stored as it came here, it is still shown
      // masked to the continuing Worker and to the requester.
      await raw(
        `update tasks set result = result || jsonb_build_object(
                'summary', $3::text, 'unfinished', jsonb_build_array($4::text))
          where workspace_id = $1 and id = $2`,
        [
          workspaceId,
          first.id,
          'scanned the first rack token=synthetic-continuation-1',
          'scan racks 2 and 3 password=synthetic-continuation-2',
        ],
      );
      for (const caller of [await workerOf(second.id), human(requester)]) {
        const read = (await dispatchCapability({ pool }, caller, 'get_task', {
          taskId: second.id,
        })) as { continuationOf: Record<string, unknown> };
        expect(read.continuationOf).toEqual({
          taskId: first.id,
          summary: 'scanned the first rack token=[redacted]',
          findings: HANDOFF.findings,
          unfinished: ['scan racks 2 and 3 password=[redacted]'],
          actionRequests: [],
        });
      }

      await report(second.id, { summary: 'scanned every rack', output: { hosts: ['h1', 'h2'] } });
      await advanceOnce(goalRunId, requester);
      expect(await stepRun(goalRunId, 'scan')).toMatchObject({ status: 'succeeded' });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'verifying' });
    });

    it('a handoff judged not near, without the output its step asks for, ended without an accepted result: reworked once (nothing refused), and the second needs a person', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, [{ key: 'scan', outputSchema: SCAN_SCHEMA }]);
      const first = await latest(goalRunId, 'scan');
      await handOff(first.id, false);
      await advanceOnce(goalRunId, requester);
      const step = await stepRun(goalRunId, 'scan');
      const audits = await stepAudits(step.id);
      expect(audits.find((row) => row.action === 'step_run.fail')?.payload).toMatchObject({
        rework: true,
        withoutOutput: true,
        handoffNotContinued: 'not_near',
      });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
      const second = await latest(goalRunId, 'scan');
      expect(second).toMatchObject({ step_attempt: 2, status: 'running', continued_from: null });
      expect(second.rework_of).toEqual({ taskId: first.id, attempt: 1, rejectedOutput: null });
      const shown = (await dispatchCapability({ pool }, await workerOf(second.id), 'get_task', {
        taskId: second.id,
      })) as Record<string, unknown>;
      expect(shown.reworkOf).toMatchObject({ taskId: first.id, attempt: 1, rejectedOutput: null });
      expect(shown).not.toHaveProperty('continuationOf');

      await handOff(second.id, false);
      await advanceOnce(goalRunId, requester);
      expect(await goalRow(goalRunId)).toEqual({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      expect(await stepRun(goalRunId, 'scan')).toMatchObject({
        status: 'failed',
        failure_category: 'contract_violation',
        attempt_count: 2,
      });
      expect(await lastPause(goalRunId)).toMatchObject({
        detail: expect.stringContaining('ended without an accepted result again'),
      });
    });

    it('a step that asks for no output takes a handoff not continued as its result, the reason audited — here task.max_continuations is 0', async () => {
      await setMaxContinuations(0);
      try {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, [{ key: 'notes' }]);
        const first = await latest(goalRunId, 'notes');
        await handOff(first.id, true);
        await advanceOnce(goalRunId, requester);
        const step = await stepRun(goalRunId, 'notes');
        expect(step).toMatchObject({ status: 'succeeded', attempt_count: 1 });
        expect(
          (await stepAudits(step.id)).find((row) => row.action === 'step_run.succeed')?.payload,
        ).toMatchObject({ handoffNotContinued: 'continuations' });
      } finally {
        await setMaxContinuations(3);
      }
    });

    it('task.max_continuations bounds the chain: past it, a handoff without the output waits for a person, who is told why', async () => {
      await setMaxContinuations(1);
      try {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, [{ key: 'scan', outputSchema: SCAN_SCHEMA }]);
        const first = await latest(goalRunId, 'scan');
        await handOff(first.id, true);
        await advanceOnce(goalRunId, requester);
        const second = await latest(goalRunId, 'scan');
        expect(second).toMatchObject({ step_attempt: 2, continued_from: first.id });
        await handOff(second.id, true);
        await advanceOnce(goalRunId, requester);
        expect(await goalRow(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        const step = await stepRun(goalRunId, 'scan');
        expect(step).toMatchObject({
          status: 'failed',
          failure_category: 'contract_violation',
          attempt_count: 2,
        });
        expect(
          (await stepAudits(step.id)).filter((row) => row.action === 'step_run.fail').at(-1)
            ?.payload,
        ).toMatchObject({
          rework: false,
          withoutOutput: true,
          handoffNotContinued: 'continuations',
        });
        expect(await lastPause(goalRunId)).toMatchObject({
          detail: expect.stringContaining('task.max_continuations'),
        });
      } finally {
        await setMaxContinuations(3);
      }
    });

    it('a continuation counts against the step’s attempts: on its last one, a handoff near the budget is not continued', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, [
        { key: 'scan', outputSchema: SCAN_SCHEMA, maxAttempts: 1 },
      ]);
      const first = await latest(goalRunId, 'scan');
      await handOff(first.id, true);
      await advanceOnce(goalRunId, requester);
      const step = await stepRun(goalRunId, 'scan');
      expect(step).toMatchObject({
        status: 'failed',
        failure_category: 'contract_violation',
        attempt_count: 1,
      });
      expect(
        (await stepAudits(step.id)).find((row) => row.action === 'step_run.fail')?.payload,
      ).toMatchObject({ withoutOutput: true, handoffNotContinued: 'attempts' });
      expect(await goalRow(goalRunId)).toEqual({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      expect(await lastPause(goalRunId)).toMatchObject({
        detail: expect.stringContaining('1 of 1 attempts failed'),
      });
    });

    it('a judgment overdue is taken as not continued — the bounded side', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, [{ key: 'notes' }]);
      const first = await latest(goalRunId, 'notes');
      await report(first.id, HANDOFF);
      await raw(
        `update task_handoff_judgments set reported_at = now() - $3::interval
          where workspace_id = $1 and task_id = $2`,
        [workspaceId, first.id, `${HANDOFF_JUDGMENT_OVERDUE_MS + 60_000} milliseconds`],
      );
      await advanceOnce(goalRunId, requester);
      const step = await stepRun(goalRunId, 'notes');
      expect(step).toMatchObject({ status: 'succeeded', attempt_count: 1 });
      expect(
        (await stepAudits(step.id)).find((row) => row.action === 'step_run.succeed')?.payload,
      ).toMatchObject({ handoffNotContinued: 'judgment_overdue' });
    });

    describe('W3-3b: an attempt that continues another goes on only with progress over its chain', () => {
      /** The second attempt's handoff: another list than the first's. */
      const LATER = { ...HANDOFF, unfinished: ['scan rack 3'] };

      /** A goal of a new member's — granted the file's gate — with `step`, its first attempt
       *  continued by its second. */
      async function continuedOnce(step: Record<string, unknown>) {
        const requester = await newPrincipal('member');
        await dispatchCapability({ pool }, owner(), 'grant_capability', {
          principalId: requester,
          resourceType: 'gatekeeper',
          resourceId: gateId,
        });
        const goalRunId = await startGoal(requester, [step]);
        const key = step.key as string;
        const first = await latest(goalRunId, key);
        await handOff(first.id, true);
        await advanceOnce(goalRunId, requester);
        const second = await latest(goalRunId, key);
        expect(second).toMatchObject({ step_attempt: 2, continued_from: first.id });
        return { requester, goalRunId, first, second };
      }

      const lastOf = async (stepRunId: string, action: string) =>
        (await stepAudits(stepRunId)).filter((row) => row.action === action).at(-1)?.payload;

      it('a step that asks for no output takes the result of an attempt that made no gate call, and the goal waits for a person', async () => {
        const { requester, goalRunId, second } = await continuedOnce({ key: 'notes' });
        await handOff(second.id, true, LATER);
        await advanceOnce(goalRunId, requester);
        const step = await stepRun(goalRunId, 'notes');
        expect(step).toMatchObject({ status: 'succeeded', attempt_count: 2 });
        expect(await lastOf(step.id, 'step_run.succeed')).toMatchObject({
          handoffNotContinued: 'no_progress',
          handoffProgress: { gateCalls: 0, newGateCalls: 0, facts: 0, newFacts: 0 },
        });
        expect(await goalRow(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        expect(await lastPause(goalRunId)).toMatchObject({
          detail: expect.stringMatching(
            /^step notes: attempt 2 made no progress over the attempts of the step before it .* so it was not continued; its result was taken as the step’s/,
          ),
        });
      });

      it('one without the output its step asks for fails and waits for a person, not reworked', async () => {
        const { requester, goalRunId, second } = await continuedOnce({
          key: 'scan',
          outputSchema: SCAN_SCHEMA,
        });
        await handOff(second.id, true, LATER);
        await advanceOnce(goalRunId, requester);
        const step = await stepRun(goalRunId, 'scan');
        expect(step).toMatchObject({
          status: 'failed',
          failure_category: 'contract_violation',
          attempt_count: 2,
        });
        expect(await lastOf(step.id, 'step_run.fail')).toMatchObject({
          rework: false,
          withoutOutput: true,
          handoffNotContinued: 'no_progress',
        });
        expect(await goalRow(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        expect(await lastPause(goalRunId)).toMatchObject({
          detail: expect.stringContaining('it left out the output its step asks for'),
        });
      });

      it('an attempt that hands off the list the one before it did ends the chain alike, its progress not read', async () => {
        const { requester, goalRunId, second } = await continuedOnce({ key: 'notes' });
        await handOff(second.id, true, {
          ...HANDOFF,
          unfinished: [...HANDOFF.unfinished].reverse(),
        });
        await advanceOnce(goalRunId, requester);
        const step = await stepRun(goalRunId, 'notes');
        expect(step).toMatchObject({ status: 'succeeded', attempt_count: 2 });
        const succeeded = await lastOf(step.id, 'step_run.succeed');
        expect(succeeded).toMatchObject({ handoffNotContinued: 'same_unfinished' });
        expect(succeeded).not.toHaveProperty('handoffProgress');
        expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused' });
        expect(await lastPause(goalRunId)).toMatchObject({
          detail: expect.stringContaining('handed off the same unfinished items'),
        });
      });

      it('a step that checks its result holds it for acceptance, and the goal waits for a person before the round opens', async () => {
        const { requester, goalRunId, second } = await continuedOnce({
          key: 'checked',
          worker: gatedWorker,
          acceptance: [
            {
              kind: 'observe_predicate',
              key: 'ok',
              check: {
                gatekeeperId: gateId,
                operation: READ_HOSTS.name,
                params: { rack: 'r1' },
                expect: { path: 'ok', op: 'eq', value: true },
              },
            },
          ],
        });
        await handOff(second.id, true, LATER);
        await advanceOnce(goalRunId, requester);
        const step = await stepRun(goalRunId, 'checked');
        expect(step).toMatchObject({ status: 'waiting', attempt_count: 2 });
        expect(await goalRow(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        expect(await lastPause(goalRunId)).toMatchObject({
          detail: expect.stringContaining('its result waits on the step’s acceptance'),
        });
        const rounds = await raw(
          'select 1 from step_acceptance_checks where workspace_id = $1 and step_run_id = $2',
          [workspaceId, step.id],
        );
        expect(rounds).toEqual([]);
      });

      it('an attempt that made a gate call its chain had not is continued, what it did on the step’s audit', async () => {
        const { requester, goalRunId, first, second } = await continuedOnce({
          key: 'read',
          worker: gatedWorker,
        });
        expect(
          await dispatchCapability({ pool }, await workerOf(second.id), 'observe_operation', {
            gatekeeperId: gateId,
            operation: READ_HOSTS.name,
            params: { rack: 'r2' },
          }),
        ).toMatchObject({ status: 'ok' });
        await handOff(second.id, true, LATER);
        await advanceOnce(goalRunId, requester);
        const third = await latest(goalRunId, 'read');
        expect(third).toMatchObject({ step_attempt: 3, continued_from: second.id });
        const step = await stepRun(goalRunId, 'read');
        const continues = (await stepAudits(step.id)).filter(
          (row) => row.action === 'step_run.continue',
        );
        expect(continues).toEqual([
          {
            action: 'step_run.continue',
            payload: expect.objectContaining({ continuesTaskId: first.id }),
          },
          {
            action: 'step_run.continue',
            payload: expect.objectContaining({
              continuesTaskId: second.id,
              handoffProgress: { gateCalls: 1, newGateCalls: 1, facts: 0, newFacts: 0 },
            }),
          },
        ]);
        expect(continues[0]?.payload).not.toHaveProperty('handoffProgress');
        expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
      });
    });

    describe('the guards (goal/0025, task/0021)', () => {
      /** A step whose first attempt completed with a handoff judged `near` — or none when `near` is
       *  undefined — left running: the advancer is not run on it. */
      async function completedAttempt(near?: boolean) {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, [{ key: 'scan', outputSchema: SCAN_SCHEMA }]);
        const task = await latest(goalRunId, 'scan');
        if (near === undefined)
          await report(task.id, { summary: 'done', output: { hosts: ['h'] } });
        else await handOff(task.id, near);
        return { goalRunId, step: await stepRun(goalRunId, 'scan'), task };
      }

      const setStep = (stepRunId: string, set: string, params: readonly unknown[] = []) =>
        admin((client) =>
          client.query(`update step_runs set ${set} where workspace_id = $1 and id = $2`, [
            workspaceId,
            stepRunId,
            ...params,
          ]),
        );

      /** A copy of `fromTaskId` under a new id, with `changes`, inserted with every trigger on. */
      const insertCopy = (fromTaskId: string, changes: Record<string, unknown>) =>
        admin((client) =>
          client.query(
            `insert into tasks
             select (jsonb_populate_record(null::tasks, to_jsonb(t) || $3::jsonb)).*
               from tasks t where t.workspace_id = $1 and t.id = $2`,
            [workspaceId, fromTaskId, JSON.stringify({ id: randomUUID(), ...changes })],
          ),
        );

      it('a step goes back to ready from running only by continuing its current attempt, completed', async () => {
        const { step, task } = await completedAttempt(true);
        await expect(setStep(step.id, "status = 'ready'")).rejects.toThrow(
          /goes back to ready from running only to continue its attempt/,
        );
        const other = await completedAttempt(true);
        await expect(
          setStep(step.id, "status = 'ready', continues_task_id = $3", [other.task.id]),
        ).rejects.toThrow(/continues its current attempt, completed/);
        await setStep(step.id, "status = 'ready', continues_task_id = $3", [task.id]);
        // Named only by the continue, and only while ready.
        await expect(setStep(step.id, 'continues_task_id = $3', [other.task.id])).rejects.toThrow(
          /only a continue \(running or waiting -> ready\) names an attempt/,
        );
        await expect(setStep(step.id, "status = 'cancelled', ended_at = now()")).rejects.toThrow(
          /step_runs_continues_task/,
        );
        await setStep(step.id, "status = 'cancelled', ended_at = now(), continues_task_id = null");
      });

      it('a running step names no attempt to continue', async () => {
        const { step, task } = await completedAttempt(true);
        await expect(setStep(step.id, 'continues_task_id = $3', [task.id])).rejects.toThrow(
          /only a continue \(running or waiting -> ready\) names an attempt/,
        );
      });

      it('a Task continues only a completed Task of its step judged near its budget, for its person, as the step’s next attempt, and never changes which', async () => {
        const near = await completedAttempt(true);
        const notNear = await completedAttempt(false);
        const plain = await completedAttempt();
        await expect(
          insertCopy(notNear.task.id, {
            status: 'queued',
            step_attempt: 2,
            continued_from: notNear.task.id,
          }),
        ).rejects.toThrow(/only a Task judged near its token budget with work left is continued/);
        await expect(
          insertCopy(plain.task.id, {
            status: 'queued',
            step_attempt: 2,
            continued_from: plain.task.id,
          }),
        ).rejects.toThrow(/only a Task judged near its token budget with work left is continued/);
        await expect(
          insertCopy(near.task.id, {
            status: 'queued',
            step_attempt: 3,
            continued_from: near.task.id,
          }),
        ).rejects.toThrow(/a step's continuation is its next attempt \(3 after 1\)/);
        await expect(
          insertCopy(near.task.id, {
            status: 'queued',
            step_attempt: 2,
            step_run_id: plain.step.id,
            continued_from: near.task.id,
          }),
        ).rejects.toThrow(/a continuation stays on the step of the Task it continues/);
        await expect(
          insertCopy(near.task.id, {
            status: 'queued',
            step_attempt: 2,
            on_behalf_of: await newPrincipal('member'),
            continued_from: near.task.id,
          }),
        ).rejects.toThrow(/a continuation acts for the person the Task it continues acted for/);
        const running = await startGoal(await newPrincipal('member'), [{ key: 'scan' }]);
        const live = await latest(running, 'scan');
        await expect(
          insertCopy(live.id, { status: 'queued', step_attempt: 2, continued_from: live.id }),
        ).rejects.toThrow(/only a completed Task is continued, not a running one/);
        await expect(
          admin((client) =>
            client.query(
              'update tasks set continued_from = $3 where workspace_id = $1 and id = $2',
              [workspaceId, plain.task.id, near.task.id],
            ),
          ),
        ).rejects.toThrow(/the Task a Task continues never changes/);
      });
    });

    describe('W3-3d: what an attempt that continues another is shown of its chain', () => {
      it('the output the attempt before it gave, and the execute requests its chain made', async () => {
        const requester = await newPrincipal('member');
        await dispatchCapability({ pool }, owner(), 'grant_capability', {
          principalId: requester,
          resourceType: 'gatekeeper',
          resourceId: gateId,
        });
        const goalRunId = await startGoal(requester, [
          { key: 'read', worker: gatedWorker, outputSchema: SCAN_SCHEMA },
        ]);
        const first = await latest(goalRunId, 'read');
        expect(
          await dispatchCapability({ pool }, await workerOf(first.id), 'request_action', {
            gatekeeperId: gateId,
            operation: RESTART_HOST.name,
            params: { host: 'h1' },
          }),
        ).toMatchObject({ status: 'pending_approval' });
        const raised = await raw<{ id: string }>(
          `select r.id
             from action_requests r
             join worker_runs w on w.workspace_id = r.workspace_id and w.id = r.parent_worker_run_id
            where r.workspace_id = $1 and w.task_id = $2`,
          [workspaceId, first.id],
        );
        expect(raised).toHaveLength(1);
        // A request still waiting holds the step (scenario S5); taken back, it no longer does.
        const [withdrawn] = raised;
        if (!withdrawn) throw new Error('unreachable');
        await admin((client) => withdrawActionRequest(client, workspaceId, withdrawn.id));

        // A handoff near the budget with the output so far is continued like one without it.
        await handOff(first.id, true, { ...HANDOFF, output: { hosts: ['h1'] } });
        await advanceOnce(goalRunId, requester);
        const second = await latest(goalRunId, 'read');
        expect(second).toMatchObject({ step_attempt: 2, continued_from: first.id });
        const continuationOf = {
          taskId: first.id,
          ...HANDOFF,
          output: { hosts: ['h1'] },
          actionRequests: [
            {
              id: withdrawn.id,
              taskId: first.id,
              gatekeeperId: gateId,
              operation: RESTART_HOST.name,
              status: 'withdrawn',
              failureKind: null,
              target: null,
            },
          ],
        };
        for (const caller of [await workerOf(second.id), human(requester)]) {
          const read = (await dispatchCapability({ pool }, caller, 'get_task', {
            taskId: second.id,
          })) as { continuationOf: Record<string, unknown> };
          expect(read.continuationOf).toEqual(continuationOf);
        }
      });
    });
  },
);
