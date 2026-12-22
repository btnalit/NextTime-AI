import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrincipalKind, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { type ExplainResult, startActivity } from '../../substrate/epistemic/index.js';
import { type Fact, SqlGraphStore } from '../../substrate/graph/index.js';
import { postWorkerResult } from '../task/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import { assertFactHandler } from './fact-handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/fact-author.integration.test: whose word a direct graph write is, through
 * `dispatchCapability` on a real Postgres (DB-gated; auto-skip without DATABASE_URL). What a
 * Worker run asserts is recorded as the run's — like the Facts of its result contract — never as
 * the word of the person it acts for; what each may then do to the other's Facts follows (I5).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const LINK_TYPE = 'has_note';
const store = new SqlGraphStore();

interface Edge {
  readonly sourceObjectId: string;
  readonly targetObjectId: string;
  readonly linkType: string;
}

interface Run {
  readonly taskId: string;
  readonly workerRunId: string;
  readonly caller: ResolvedCaller;
}

describe.runIf(DATABASE_URL !== undefined)(
  'whose word a direct graph write is (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    const collector = randomUUID();
    /** One per WorkerDefinition: every run below shares it. */
    const workerAgent = randomUUID();

    const asAdmin = <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId, principalId: owner }, fn, { skipRoleSwitch: true });
    const asMember = <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId, principalId: member }, fn);

    async function newSession(kind: string, obo: string): Promise<string> {
      const [row] = await rows<{ id: string }>(
        `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
         values ($1, $2, $3, $2, 'active') returning id`,
        [workspaceId, obo, kind],
      );
      return row?.id ?? '';
    }

    const rows = <T>(sql: string, params: readonly unknown[]): Promise<T[]> =>
      asAdmin(async (client) => (await client.query(sql, [...params])).rows as T[]);

    function handleOf(sid: string, obo: string): ResolvedCaller {
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid,
          obo,
          scope: {
            capabilities: ['assert_fact', 'supersede_fact', 'invalidate_fact'],
            resources: {},
          },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }

    /** One more run of the same WorkerDefinition, for the member. */
    async function newRun(agentPrincipalId: string | null = workerAgent): Promise<Run> {
      const sessionId = await newSession('worker_run', member);
      const [task] = await rows<{ id: string }>(
        `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                            worker_definition_version, input)
         values ($1, 'running', $2, $3, 1, '{}'::jsonb) returning id`,
        [workspaceId, member, randomUUID()],
      );
      const [run] = await rows<{ id: string }>(
        `insert into worker_runs (workspace_id, status, task_id, session_id, agent_principal_id,
                                  started_at)
         values ($1, 'running', $2, $3, $4, now()) returning id`,
        [workspaceId, task?.id, sessionId, agentPrincipalId],
      );
      return {
        taskId: task?.id ?? '',
        workerRunId: run?.id ?? '',
        caller: handleOf(sessionId, member),
      };
    }

    const person = (): ResolvedCaller => ({
      channel: 'human',
      principal: { workspaceId, id: member, kind: 'human', role: 'member', displayName: null },
      session: {
        workspaceId,
        id: randomUUID(),
        principalId: member,
        kind: 'web',
        onBehalfOf: member,
        status: 'active',
        createdAt: new Date(),
        expiresAt: null,
      },
    });

    async function newEdge(): Promise<Edge> {
      const [sourceObjectId, targetObjectId] = await asAdmin(async (client) => {
        const object = async () =>
          (
            await store.upsertObject(client, workspaceId, {
              objectType: 'test.author',
              kernelAuthored: true,
              properties: {},
            })
          ).id;
        return [await object(), await object()] as const;
      });
      return { sourceObjectId, targetObjectId, linkType: LINK_TYPE };
    }

    const call = (caller: ResolvedCaller, capability: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, caller, capability, params);
    const attempt = (
      caller: ResolvedCaller,
      capability: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => call(caller, capability, params).catch((err: unknown) => err);
    const assertValue = async (caller: ResolvedCaller, edge: Edge, value: number): Promise<Fact> =>
      (await call(caller, 'assert_fact', { ...edge, properties: { value } })) as Fact;

    /** The same edge written by the run's result contract instead. */
    const reportValue = async (run: Run, edge: Edge, value: number): Promise<string> => {
      const outcome = await asMember((client) =>
        postWorkerResult(client, workspaceId, {
          actorPrincipalId: member,
          agentPrincipalId: workerAgent,
          taskId: run.taskId,
          workerRunId: run.workerRunId,
          contract: {
            summary: 'measured',
            factsToAssert: [
              {
                linkType: edge.linkType,
                source: { objectId: edge.sourceObjectId },
                target: { objectId: edge.targetObjectId },
                properties: { value },
              },
            ],
          },
        }),
      );
      return outcome.factIds[0] ?? '';
    };

    async function stateOf(factId: string): Promise<'active' | 'superseded' | 'invalidated'> {
      const [row] = await rows<{ superseded: boolean; invalidated: boolean }>(
        `select superseded_at is not null as superseded, invalidated_at is not null as invalidated
           from links where workspace_id = $1 and id = $2`,
        [workspaceId, factId],
      );
      if (row === undefined) throw new Error(`no Fact ${factId}`);
      return row.superseded ? 'superseded' : row.invalidated ? 'invalidated' : 'active';
    }

    const openConflicts = async (a: string, b: string): Promise<number> =>
      (
        await rows(
          `select 1 from conflicts
            where workspace_id = $1 and link_a_id = $2 and link_b_id = $3 and status = 'open'`,
          [workspaceId, a, b],
        )
      ).length;

    interface Recorded {
      readonly asserted_by: string;
      readonly epistemic_status: string;
      readonly started_by: string;
      readonly status: string;
      readonly metadata: Record<string, unknown>;
      readonly sources:
        | { readonly kind: string; readonly name: string; readonly owner: string }[]
        | null;
      readonly observation_is_the_activitys: boolean | null;
    }

    /** What the graph recorded of who said `factId`, and through what. */
    async function recorded(factId: string): Promise<Recorded> {
      const [row] = await rows<Recorded>(
        `select l.asserted_by, l.epistemic_status, a.started_by, a.status, a.metadata,
                (select json_agg(json_build_object('kind', s.kind, 'name', s.name,
                                                    'owner', s.owner_principal_id))
                   from observations o
                   join sources s on s.workspace_id = o.workspace_id and s.id = o.source_id
                  where o.workspace_id = l.workspace_id and o.activity_id = l.activity_id) as sources,
                (select o.activity_id = l.activity_id from observations o
                  where o.workspace_id = l.workspace_id and o.id = l.observation_id)
                  as observation_is_the_activitys
           from links l
           join activities a on a.workspace_id = l.workspace_id and a.id = l.activity_id
          where l.workspace_id = $1 and l.id = $2`,
        [workspaceId, factId],
      );
      if (row === undefined) throw new Error(`no Fact ${factId}`);
      return row;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await asAdmin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'fact-author-test',
        ]);
        const principals: readonly (readonly [string, PrincipalKind, Role, string])[] = [
          [owner, 'human', 'owner', 'owner'],
          [member, 'human', 'member', 'member'],
          [collector, 'service', 'member', 'collector'],
          [workerAgent, 'agent', 'member', 'worker:site-check'],
        ];
        for (const [id, kind, role, name] of principals) {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, $3, $4, $5)`,
            [workspaceId, id, kind, role, name],
          );
        }
      });
    });

    afterAll(async () => {
      await pool?.end();
    });

    // ---------------------------------------------------------------------------------------
    // What is recorded
    // ---------------------------------------------------------------------------------------

    it('a Worker run’s is its own: its agent, inferred, through the run’s Source, for the person', async () => {
      const run = await newRun();
      const asserted = await assertValue(run.caller, await newEdge(), 1);
      const superseding = (await call(run.caller, 'supersede_fact', {
        factId: asserted.id,
        sourceObjectId: asserted.sourceObjectId,
        targetObjectId: asserted.targetObjectId,
        linkType: asserted.linkType,
        properties: { value: 2 },
      })) as Fact;

      for (const fact of [asserted, superseding]) {
        expect(await recorded(fact.id)).toEqual({
          asserted_by: workerAgent,
          epistemic_status: 'inferred',
          started_by: workerAgent,
          status: 'completed',
          metadata: { taskId: run.taskId, workerRunId: run.workerRunId, onBehalfOf: member },
          sources: [{ kind: 'worker_run', name: run.workerRunId, owner: member }],
          observation_is_the_activitys: true,
        });
      }
    });

    it('the audit row still names the person it acts for, and what it came through', async () => {
      const run = await newRun();
      const fact = await assertValue(run.caller, await newEdge(), 1);
      expect(
        await rows(
          `select actor_principal_id, acting_through from audit_records
            where workspace_id = $1 and action = 'assert_fact' and resource_id = $2`,
          [workspaceId, fact.id],
        ),
      ).toEqual([{ actor_principal_id: member, acting_through: 'worker_handle' }]);
    });

    it('where it came from reads as the Worker and its run', async () => {
      const run = await newRun();
      const fact = await assertValue(run.caller, await newEdge(), 1);
      const explained = (await call(person(), 'explain', { nodeId: fact.id })) as ExplainResult;
      expect(explained.fact?.assertedByPrincipal).toMatchObject({
        id: workerAgent,
        kind: 'agent',
        displayName: 'worker:site-check',
      });
      expect(explained.fact?.lastObservation?.source).toMatchObject({ kind: 'worker_run' });
    });

    it('a person’s own, and a service’s, are theirs as before', async () => {
      const service = handleOf(await newSession('service', collector), collector);
      for (const [caller, principalId, epistemicStatus] of [
        [person(), member, 'asserted'],
        [service, collector, 'observed'],
      ] as const) {
        const fact = await assertValue(caller, await newEdge(), 1);
        expect(await recorded(fact.id)).toEqual({
          asserted_by: principalId,
          epistemic_status: epistemicStatus,
          started_by: principalId,
          status: 'completed',
          metadata: {},
          sources: null,
          observation_is_the_activitys: null,
        });
      }
    });

    // ---------------------------------------------------------------------------------------
    // What follows between a person and their Worker, and between runs (I5)
    // ---------------------------------------------------------------------------------------

    it('a value other than the person’s opens a Conflict, in either order; the same value adds nothing', async () => {
      const run = await newRun();
      const edge = await newEdge();
      const byHand = await assertValue(person(), edge, 1);
      expect(await assertValue(run.caller, edge, 1)).toMatchObject({ id: byHand.id });
      const byWorker = await assertValue(run.caller, edge, 2);
      expect([await stateOf(byHand.id), await stateOf(byWorker.id)]).toEqual(['active', 'active']);
      expect(await openConflicts(byHand.id, byWorker.id)).toBe(1);

      const other = await newEdge();
      const first = await assertValue(run.caller, other, 1);
      const correction = await assertValue(person(), other, 2);
      expect([await stateOf(first.id), await stateOf(correction.id)]).toEqual(['active', 'active']);
      expect(await openConflicts(first.id, correction.id)).toBe(1);
    });

    it('writing the same value again leaves no Activity and no Source behind', async () => {
      const edge = await newEdge();
      await assertValue(person(), edge, 1);
      const run = await newRun();
      await assertValue(run.caller, edge, 1);
      expect(
        await rows(
          `select 'activity' as left_behind from activities
            where workspace_id = $1 and metadata ->> 'workerRunId' = $2
           union all
           select 'source' from sources where workspace_id = $1 and name = $2`,
          [workspaceId, run.workerRunId],
        ),
      ).toEqual([]);
    });

    it('a run writing its own value again is one more observation of it, as reporting it again is', async () => {
      const run = await newRun();
      const seenLast = async (factId: string) => {
        const [row] = await rows<{ observation: string; at: Date; through: string }>(
          `select o.id as observation, l.last_observed_at as at, a.status as through
             from links l
             join observations o on o.workspace_id = l.workspace_id
                                and o.id = l.last_observation_id
             join activities a on a.workspace_id = o.workspace_id and a.id = o.activity_id
            where l.workspace_id = $1 and l.id = $2`,
          [workspaceId, factId],
        );
        return { ...row, at: row?.at.toISOString() };
      };

      const edge = await newEdge();
      const first = await assertValue(run.caller, edge, 1);
      const again = await assertValue(run.caller, edge, 1);
      expect(again.id).toBe(first.id);
      expect(again.lastObservationId).not.toBe(first.lastObservationId);
      // What the call answers is what is kept, on an Activity that ended.
      expect(await seenLast(first.id)).toEqual({
        observation: again.lastObservationId,
        at: again.lastObservedAt,
        through: 'completed',
      });

      expect(await reportValue(run, edge, 1)).toBe(first.id);
      expect((await seenLast(first.id)).observation).not.toBe(again.lastObservationId);
    });

    it('a run changes its own value, whether it asserted or reported it; another run’s opens a Conflict', async () => {
      const run = await newRun();
      const edge = await newEdge();
      const first = await assertValue(run.caller, edge, 1);
      const second = await assertValue(run.caller, edge, 2);
      expect(await stateOf(first.id)).toBe('superseded');
      const reported = await reportValue(run, edge, 3);
      expect(await stateOf(second.id)).toBe('superseded');
      expect(await stateOf(reported)).toBe('active');

      const later = await assertValue((await newRun()).caller, edge, 4);
      expect([await stateOf(reported), await stateOf(later.id)]).toEqual(['active', 'active']);
      expect(await openConflicts(reported, later.id)).toBe(1);
    });

    const retire = (capability: string, factId: string, edge: Edge) =>
      capability === 'invalidate_fact' ? { factId } : { factId, ...edge, properties: { value: 9 } };

    it.each(['invalidate_fact', 'supersede_fact'])(
      '%s: a run withdraws what it asserted and what it reported, nothing of the person’s or another run’s',
      async (capability) => {
        const run = await newRun();
        const own = [
          async (edge: Edge) => (await assertValue(run.caller, edge, 1)).id,
          (edge: Edge) => reportValue(run, edge, 1),
        ];
        for (const write of own) {
          const edge = await newEdge();
          const factId = await write(edge);
          expect(
            await attempt(run.caller, capability, retire(capability, factId, edge)),
          ).not.toBeInstanceOf(Error);
          expect(await stateOf(factId)).not.toBe('active');
        }

        const others = [
          async (edge: Edge) => (await assertValue(person(), edge, 1)).id,
          async (edge: Edge) => (await assertValue((await newRun()).caller, edge, 1)).id,
          async (edge: Edge) => reportValue(await newRun(), edge, 1),
          // Its agent's, with no run recorded: which run said it cannot be told.
          (edge: Edge) =>
            asMember(async (client) => {
              const by = { kind: 'test', principalId: workerAgent };
              const { id: activityId } = await startActivity(client, workspaceId, by);
              const written = { ...edge, activityId, properties: { value: 1 } };
              return (await store.assertFact(client, workspaceId, { id: workerAgent }, written)).id;
            }),
        ];
        // A run that has recorded something, and one that has not yet.
        for (const caller of [run.caller, (await newRun()).caller]) {
          for (const write of others) {
            const edge = await newEdge();
            const factId = await write(edge);
            expect(
              await attempt(caller, capability, retire(capability, factId, edge)),
            ).toMatchObject({ reason: 'not_fact_origin', capabilityName: capability });
            expect(await stateOf(factId)).toBe('active');
          }
        }
      },
    );

    it('the person overrules their Worker by saying why, and the audit row names the run', async () => {
      const run = await newRun();
      const fact = await assertValue(run.caller, await newEdge(), 1);
      expect(await attempt(person(), 'invalidate_fact', { factId: fact.id })).toMatchObject({
        issues: [{ path: ['reason'] }],
      });
      expect(await stateOf(fact.id)).toBe('active');

      await call(person(), 'invalidate_fact', { factId: fact.id, reason: 'read the wrong port' });
      expect(await stateOf(fact.id)).toBe('invalidated');
      const [audit] = await rows<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = 'invalidate_fact' and resource_id = $2`,
        [workspaceId, fact.id],
      );
      expect(audit?.payload.overruledOrigin).toMatchObject({
        kind: 'source',
        sourceKind: 'worker_run',
      });
    });

    // ---------------------------------------------------------------------------------------
    // What a run cannot do
    // ---------------------------------------------------------------------------------------

    it('a run names no Activity to write on — neither the person’s, nor its agent’s', async () => {
      const run = await newRun();
      const edge = await newEdge();
      const standing = await assertValue(run.caller, edge, 1);
      const activities = await asMember(async (client) => [
        (await startActivity(client, workspaceId, { kind: 'test', principalId: member })).id,
        (await startActivity(client, workspaceId, { kind: 'test', principalId: workerAgent })).id,
        standing.activityId,
      ]);
      for (const activityId of activities) {
        for (const [capability, params] of [
          ['assert_fact', { ...edge, properties: { value: 2 }, activityId }],
          ['supersede_fact', { ...retire('supersede_fact', standing.id, edge), activityId }],
        ] as const) {
          const outcome = await attempt(run.caller, capability, params);
          expect(outcome).toBeInstanceOf(ForbiddenError);
          expect((outcome as Error).message).toContain('omit activityId');
        }
      }
      expect(await stateOf(standing.id)).toBe('active');
    });

    it('a run is told by its session also where the caller’s context does not name the session’s kind', async () => {
      const { caller } = await newRun();
      if (caller.channel !== 'handle') throw new Error('not a Handle');
      const { claims } = caller;
      const edge = await newEdge();
      const { result } = await asMember((client) =>
        assertFactHandler(
          client,
          workspaceId,
          { ...edge, properties: { value: 1 } },
          { channel: 'handle', principalId: member, claims },
        ),
      );
      expect(result).toMatchObject({ assertedBy: workerAgent });
    });

    it('a Worker session with no run, or a run with no agent, writes nothing rather than as the person', async () => {
      const edge = await newEdge();
      const noRun = handleOf(await newSession('worker_run', member), member);
      expect(
        await attempt(noRun, 'assert_fact', { ...edge, properties: { value: 1 } }),
      ).toBeInstanceOf(ForbiddenError);
      const noAgent = (await newRun(null)).caller;
      expect(
        await attempt(noAgent, 'assert_fact', { ...edge, properties: { value: 1 } }),
      ).toMatchObject({ message: expect.stringContaining('agent_principal_id') });
      expect(
        await rows('select 1 from links where workspace_id = $1 and source_object_id = $2', [
          workspaceId,
          edge.sourceObjectId,
        ]),
      ).toEqual([]);
    });
  },
);
