import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalPlan, HandleClaims, WorkerSpec } from '@nexttime/shared';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { createGoalRun, pauseGoalRun, resumeGoalRun, reviseGoalRun } from '../goal/index.js';
import { invokeWorker } from '../task/index.js';
import { failTaskAndReapWorkerRuns } from '../task/lifecycle.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for legacy 1186: whether a
 * Worker's report may write Facts is what was declared for it — the step's WorkerSpec
 * `capabilities`, else its WorkerDefinition's, else the platform's default — and when that list
 * leaves out `assert_fact`, the kernel refuses every `factsToAssert` entry on its own: recorded on
 * the Task, audited, nothing written for it (its Objects included), the rest of the report kept.
 * Driven as a goal step's Worker and as a delegated one call the gateway, with the Handles their
 * runs were really minted — none of which holds `assert_fact`, the refused and the accepted alike.
 * The same answer shapes what `get_task` tells the Worker, and the preflight's counts
 * (`application/task/fact-declaration.preflight.sql`) close the file.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(path.resolve(HERE, '..', '..', '..'), 'migrations');
const PREFLIGHT_SQL = readFileSync(
  path.join(HERE, '..', 'task', 'fact-declaration.preflight.sql'),
  'utf8',
);

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.24',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.24' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    return this.statuses.delete(workerRunId);
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

interface ReportAnswer {
  readonly status: string;
  readonly factIds: string[];
  readonly factsRejected: { index: number; linkType: string; reason: string; detail?: string }[];
  readonly activityId: string;
}

describe.runIf(DATABASE_URL !== undefined)(
  'a Worker declared to write no Facts — legacy 1186 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    /** Worker definitions by what they name: nothing, a list with `assert_fact`, one without. */
    let plain: { definitionId: string; version: number };
    let writes: { definitionId: string; version: number };
    let readsOnly: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });
    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    /** A published WorkerDefinition; with `definitionId`, the next version of that one. */
    async function publishWorker(capabilities?: readonly string[], definitionId?: string) {
      const proposed = await as(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          ...(definitionId ? { definitionId } : {}),
          origin: 'human',
          kind: 'worker',
          definition: {
            systemPrompt: 'You do one piece of work.',
            ...(capabilities ? { capabilities: [...capabilities] } : {}),
          },
        }),
      );
      const ref = { definitionId: proposed.id, version: proposed.version };
      await as(ownerId, (client) => publishWorkerDefinition(client, workspaceId, ownerId, ref));
      return ref;
    }

    async function advance(goalRunId: string) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: ownerId },
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
    }

    const planOf = (worker: { definitionId: string; version: number }, spec?: WorkerSpec) => ({
      steps: [{ key: 'look', worker, ...(spec ? { spec } : {}) }],
    });

    /** A goal of one step run by `worker` with `spec`, confirmed, its first attempt started. */
    const startGoal = (
      worker: { definitionId: string; version: number },
      spec?: WorkerSpec,
    ): Promise<string> => startPlan(planOf(worker, spec));

    async function startPlan(plan: GoalPlan): Promise<string> {
      const { goalRunId } = await as(ownerId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: ownerId,
          proposedBy: ownerId,
          statement: `look at it ${randomUUID()}`,
          plan,
          budget: BUDGET,
        }),
      );
      await dispatchCapability({ pool }, human(), 'confirm_goal', { goalRunId, revision: 1 });
      await advance(goalRunId);
      return goalRunId;
    }

    const human = (): ResolvedCaller => ({
      channel: 'human',
      principal: { workspaceId, id: ownerId, kind: 'human', role: 'owner', displayName: null },
      session: {
        workspaceId,
        id: randomUUID(),
        principalId: ownerId,
        kind: 'web',
        onBehalfOf: ownerId,
        status: 'active',
        createdAt: new Date(),
        expiresAt: null,
      },
    });

    async function latestTask(goalRunId: string, stepKey = 'look'): Promise<string> {
      const [row] = await raw<{ id: string }>(
        `select t.id from tasks t
           join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
          where t.workspace_id = $1 and t.goal_run_id = $2 and s.step_key = $3
          order by t.plan_revision desc, t.step_attempt desc limit 1`,
        [workspaceId, goalRunId, stepKey],
      );
      if (!row) throw new Error('the step has no attempt');
      return row.id;
    }

    /** The Task of a Worker the owner's entry agent started (`invoke_worker`), outside any goal. */
    async function delegate(ref: { definitionId: string; version: number }): Promise<string> {
      const session = await as(ownerId, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'active') returning id`,
          [workspaceId, ownerId],
        );
        return result.rows[0]?.id as string;
      });
      const issued = await as(ownerId, (client) =>
        issueHandle(client, {
          sessionId: session,
          scope: entryScope(),
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role: 'owner', credential: null },
        }),
      );
      const claims: HandleClaims = {
        ws: workspaceId,
        sid: session,
        obo: ownerId,
        scope: issued.scope,
        jti: issued.jti,
        iat: Math.floor(issued.issuedAt.getTime() / 1000),
        exp: Math.floor(issued.expiresAt.getTime() / 1000),
      };
      const invoked = await invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims },
        { ...ref, input: { look: 'here' }, wait: false, idempotencyKey: randomUUID() },
        { pool, privateKey, supervisorClient: supervisor },
      );
      return invoked.taskId;
    }

    /** The Task's own Worker, with the Handle its run was minted. */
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
      // Whoever may write Facts, the Handle never says so: both ways in come from an entry scope.
      expect(row.scope.capabilities).not.toContain('assert_fact');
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

    /** Reports two Facts between Objects named for this Task, and reads what became of them. */
    async function reportFacts(taskId: string) {
      const host = (end: string) => ({
        objectType: 'Host',
        identity: { name: `${end}-${taskId}` },
      });
      const fact = { linkType: 'observed_state', source: host('a'), target: host('b') };
      const answer = (await dispatchCapability(
        { pool },
        await workerOf(taskId),
        'report_task_result',
        {
          summary: 'looked at both hosts',
          findings: ['a reaches b'],
          factsToAssert: [fact, { ...fact, linkType: 'reaches' }],
          evidence: [{ factIndex: 0, kind: 'note', content: { text: 'checked twice' } }],
        },
      )) as ReportAnswer;
      const [task] = await raw<{ status: string; result: Record<string, unknown> }>(
        'select status, result from tasks where workspace_id = $1 and id = $2',
        [workspaceId, taskId],
      );
      const audit = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action = 'task.result_fact_rejected'
          order by (payload ->> 'factIndex')::int`,
        [workspaceId, taskId],
      );
      const [written] = await raw<{ links: string; objects: string; evidence: string }>(
        `select (select count(*) from links l where l.workspace_id = $1 and l.activity_id = $2)
                  as links,
                (select count(*) from objects o
                  where o.workspace_id = $1 and o.identity_key ->> 'name' like '%' || $3) as objects,
                (select count(*) from evidence e
                   join links l on l.workspace_id = e.workspace_id and l.id = e.link_id
                  where e.workspace_id = $1 and l.activity_id = $2) as evidence`,
        [workspaceId, answer.activityId, taskId],
      );
      const [activity] = await raw<{ metadata: Record<string, unknown> }>(
        'select metadata from activities where workspace_id = $1 and id = $2',
        [workspaceId, answer.activityId],
      );
      return { answer, task, audit: audit.map((row) => row.payload), written, activity };
    }

    async function expectRefused(taskId: string, detail: string) {
      const { answer, task, audit, written, activity } = await reportFacts(taskId);
      const refused = [
        { index: 0, linkType: 'observed_state', reason: 'assert_fact_not_declared', detail },
        { index: 1, linkType: 'reaches', reason: 'assert_fact_not_declared', detail },
      ];
      // The Worker is told, the Task keeps it, and each has an audit row of its own.
      expect(answer).toMatchObject({ status: 'completed', factIds: [] });
      expect(answer.factsRejected).toEqual(refused);
      expect(task).toMatchObject({
        status: 'completed',
        result: {
          summary: 'looked at both hosts',
          findings: ['a reaches b'],
          factIds: [],
          factsRejected: refused,
        },
      });
      expect(audit).toEqual(
        refused.map((entry) =>
          expect.objectContaining({ ...entry, factIndex: entry.index, onBehalfOf: ownerId }),
        ),
      );
      // Nothing of a refused Fact is in the graph, and what backed it stays on the Activity.
      expect(written).toEqual({ links: '0', objects: '0', evidence: '0' });
      expect(activity?.metadata.evidence).toEqual([
        { factIndex: 0, kind: 'note', content: { text: 'checked twice' } },
      ]);
    }

    async function expectWritten(taskId: string) {
      const { answer, task, audit, written } = await reportFacts(taskId);
      expect(answer.status).toBe('completed');
      expect(answer.factIds).toHaveLength(2);
      expect(answer.factsRejected).toEqual([]);
      expect(task?.result.factsRejected).toEqual([]);
      expect(audit).toEqual([]);
      expect(written).toEqual({ links: '2', objects: '2', evidence: '1' });
    }

    const BY_STEP =
      'the capabilities this step sets for its Worker (spec.capabilities) leave out assert_fact, so it writes no Fact';
    const BY_DEFINITION =
      'the capabilities this WorkerDefinition names leave out assert_fact, so its Worker writes no Fact';

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'legacy-1186-fact-declaration',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
      });
      plain = await publishWorker();
      writes = await publishWorker(['get_object', 'assert_fact']);
      readsOnly = await publishWorker(['get_object']);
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

    describe('a goal step', () => {
      it('its own list without assert_fact: every Fact refused, whatever its definition names', async () => {
        await expectRefused(
          await latestTask(await startGoal(writes, { capabilities: ['get_object'] })),
          BY_STEP,
        );
      });

      it('an empty list is a list: no Facts', async () => {
        await expectRefused(
          await latestTask(await startGoal(plain, { capabilities: [] })),
          BY_STEP,
        );
      });

      it('its own list with assert_fact: written, though its definition leaves it out', async () => {
        await expectWritten(
          await latestTask(await startGoal(readsOnly, { capabilities: ['assert_fact'] })),
        );
      });

      it('no list of its own: its definition’s decides, also beside a WorkerSpec that sets something else', async () => {
        await expectRefused(await latestTask(await startGoal(readsOnly)), BY_DEFINITION);
        await expectRefused(
          await latestTask(await startGoal(readsOnly, { instructions: 'Look only.' })),
          BY_DEFINITION,
        );
        await expectWritten(await latestTask(await startGoal(writes)));
      });

      it('no list anywhere: the platform’s default has assert_fact, so Facts are written as before', async () => {
        await expectWritten(await latestTask(await startGoal(plain)));
      });

      it('goes by its own step’s list, not another step’s of the plan', async () => {
        const goalRunId = await startPlan({
          steps: [
            { key: 'write', worker: plain, spec: { capabilities: ['assert_fact'] } },
            { key: 'look', worker: plain, spec: { capabilities: ['get_object'] } },
          ],
        });
        await expectRefused(await latestTask(goalRunId, 'look'), BY_STEP);
        await expectWritten(await latestTask(goalRunId, 'write'));
      });

      it('goes by the plan its attempt was started under: a revision that leaves assert_fact out holds from its first attempt', async () => {
        const goalRunId = await startGoal(plain, { capabilities: ['assert_fact'] });
        const first = await latestTask(goalRunId);
        await failTaskAndReapWorkerRuns(
          { pool, privateKey, supervisorClient: supervisor },
          workspaceId,
          ownerId,
          first,
          'worker_failed',
        );
        const change = { goalRunId, actor: { principalId: ownerId, role: 'owner' as const } };
        await as(ownerId, (client) => pauseGoalRun(client, workspaceId, change));
        await as(ownerId, (client) =>
          reviseGoalRun(client, workspaceId, {
            ...change,
            basedOnRevision: 1,
            plan: planOf(plain, { capabilities: ['get_object'] }),
          }),
        );
        await as(ownerId, (client) => resumeGoalRun(client, workspaceId, change));
        await advance(goalRunId);
        const second = await latestTask(goalRunId);
        expect(second).not.toBe(first);
        await expectRefused(second, BY_STEP);
      });

      it('a revision made while its attempt runs changes nothing for that attempt', async () => {
        const goalRunId = await startGoal(plain, { capabilities: ['get_object'] });
        const running = await latestTask(goalRunId);
        const change = { goalRunId, actor: { principalId: ownerId, role: 'owner' as const } };
        await as(ownerId, (client) => pauseGoalRun(client, workspaceId, change));
        await as(ownerId, (client) =>
          reviseGoalRun(client, workspaceId, {
            ...change,
            basedOnRevision: 1,
            plan: planOf(plain, { capabilities: ['assert_fact'] }),
          }),
        );
        const [goal] = await raw<{ current_revision: number }>(
          'select current_revision from goal_runs where workspace_id = $1 and id = $2',
          [workspaceId, goalRunId],
        );
        expect(goal?.current_revision).toBe(2);
        await expectRefused(running, BY_STEP);
      });
    });

    it('a delegated Worker: its definition’s list decides, and the default writes Facts', async () => {
      await expectRefused(await delegate(readsOnly), BY_DEFINITION);
      await expectWritten(await delegate(writes));
      await expectWritten(await delegate(plain));
    });

    it('goes by the version of the definition its run was started with, not a newer one', async () => {
      const first = await publishWorker(['get_object']);
      const before = await delegate(first);
      const next = await publishWorker(['get_object', 'assert_fact'], first.definitionId);
      expect(next).toEqual({ definitionId: first.definitionId, version: first.version + 1 });
      await expectRefused(before, BY_DEFINITION);
      await expectWritten(await delegate(next));
    });

    it('is the first reason asked for: an Object it names is not even looked up', async () => {
      const taskId = await delegate(readsOnly);
      const missing = { objectId: randomUUID() };
      const answer = (await dispatchCapability(
        { pool },
        await workerOf(taskId),
        'report_task_result',
        {
          summary: 'names an Object that is not there',
          factsToAssert: [{ linkType: 'observed_state', source: missing, target: missing }],
        },
      )) as ReportAnswer;
      expect(answer.factsRejected.map((entry) => entry.reason)).toEqual([
        'assert_fact_not_declared',
      ]);
    });

    it('get_task tells its own Worker it has no LinkType to write with, ontology or not; one that may write is told as before', async () => {
      const vocabularyOf = async (taskId: string) =>
        (
          (await dispatchCapability({ pool }, await workerOf(taskId), 'get_task', {
            taskId,
          })) as { ontologyVocabulary?: unknown }
        ).ontologyVocabulary;
      const none = { objectTypes: [], linkTypes: [], omittedObjectTypes: 0, omittedLinkTypes: 0 };
      // This workspace has published no ontology: nothing to keep to, for a Worker that may write.
      expect(await vocabularyOf(await delegate(plain))).toBeNull();
      expect(await vocabularyOf(await delegate(readsOnly))).toEqual(none);
      const step = await latestTask(await startGoal(plain, { capabilities: [] }));
      expect(await vocabularyOf(step)).toEqual(none);
    });

    describe('fact-declaration.preflight.sql', () => {
      /** The file as the host runs it, by the platform's own database user. */
      async function counts() {
        const client = await pool.connect();
        try {
          const results = (await client.query(PREFLIGHT_SQL)) as unknown as QueryResult<
            Record<string, string>
          >[];
          const [definitions, steps] = results
            .filter((result) => result.command === 'SELECT')
            .map((result) => result.rows[0]);
          return {
            published: Number(definitions?.published_versions),
            wroteFacts: Number(definitions?.wrote_facts_30d),
            steps: Number(steps?.steps),
            goals: Number(steps?.goals),
          };
        } finally {
          client.release();
        }
      }

      it('counts the published definitions and the steps of open goals that name a list without assert_fact, and writes nothing', async () => {
        expect(PREFLIGHT_SQL).toMatch(/^begin transaction read only;$/m);
        expect(PREFLIGHT_SQL).toMatch(/^rollback;$/m);
        const before = await counts();

        // Three definitions, of which one leaves it out; that one wrote a Fact before this rule.
        await publishWorker();
        await publishWorker(['assert_fact']);
        const affected = await publishWorker(['get_object']);
        expect(await counts()).toEqual({ ...before, published: before.published + 1 });
        const taskId = await delegate(affected);
        await reportFacts(taskId);
        expect(await counts()).toEqual({ ...before, published: before.published + 1 });
        await raw(
          `update tasks set result = jsonb_set(result, '{factIds}', $3::jsonb)
            where workspace_id = $1 and id = $2`,
          [workspaceId, taskId, JSON.stringify([randomUUID()])],
        );
        expect(await counts()).toMatchObject({ wroteFacts: before.wroteFacts + 1 });

        // Two goals with such a step, one still to be confirmed; one that says so and may write;
        // and one that has ended.
        await startGoal(plain, { capabilities: [] });
        await as(ownerId, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: ownerId,
            proposedBy: ownerId,
            statement: `waiting ${randomUUID()}`,
            plan: planOf(plain, { capabilities: ['get_object'] }),
            budget: BUDGET,
          }),
        );
        await startGoal(plain, { capabilities: ['assert_fact'] });
        const ended = await startGoal(plain, { capabilities: [] });
        await raw(
          `update goal_runs set status = 'cancelled', ended_at = now()
            where workspace_id = $1 and id = $2`,
          [workspaceId, ended],
        );
        expect(await counts()).toMatchObject({
          steps: before.steps + 2,
          goals: before.goals + 2,
        });
      });
    });
  },
);
