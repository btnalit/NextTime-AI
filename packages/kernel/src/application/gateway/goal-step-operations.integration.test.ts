import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Operation, PlanStep, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  deprecateOperation,
  getPublishedOperation,
  operationRecordDigest,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19b-2
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §9): an operation step of a goal — one call the
 * platform makes itself. Here, what a plan holds of it: the definition of its Operation the kernel
 * pins (I-G13), what it may name at all, and which entries of a revision are looked at again.
 *
 * Since GO19b-4 through `propose_goal` and `revise_goal`, as people and their agents write one.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 5, maxWallClockSeconds: 3600 };

function operation(name: string, overrides: Partial<Operation> = {}): Operation {
  return {
    name,
    binding: { kind: 'http', method: 'POST', path: `/${name}` },
    params_schema: { type: 'object', properties: { host: { type: 'string' } } },
    mode: 'execute',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
    ...overrides,
  };
}

/** The same Operation as its gate makes it later: another definition. */
const V2: Partial<Operation> = { binding: { kind: 'http', method: 'POST', path: '/v2' } };
const LOOK = operation('cert.get', {
  binding: { kind: 'http', method: 'GET', path: '/cert' },
  mode: 'observe',
});

describe.runIf(DATABASE_URL !== undefined)(
  'operation steps of a goal — GO19b-2 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let gatekeeperId: string;
    /** An execute-class Operation of the test's own, published. */
    let replace: string;
    let worker: { definitionId: string; version: number };

    /** As the application runs: its role, row-level security, `principalId` acting. */
    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    /** Triggers off: to set a scene, never to show what a guard does. */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    async function person(role: Role): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', $3, 'someone')`,
        [workspaceId, id, role],
      );
      return id;
    }

    const caller = (principalId: string): ResolvedCaller => ({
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
    const call = async <T>(name: string, params: Record<string, unknown>, by = requesterId) =>
      (await dispatchCapability({ pool }, caller(by), name, params)) as T;
    async function refusal(attempt: Promise<unknown>) {
      let thrown: unknown;
      try {
        await attempt;
      } catch (err) {
        thrown = err;
      }
      if (thrown === undefined) throw new Error('expected the call to be refused');
      return mapCapabilityError(thrown);
    }
    const problemsOf = async (attempt: Promise<unknown>) => {
      const refused = await refusal(attempt);
      expect(refused.status).toBe(400);
      return (refused.details as { problems: readonly string[] }).problems;
    };

    /** A draft of this Operation: of its next version, when one is published. */
    const draft = (proposed: Operation) =>
      as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.manifest',
          principalId: ownerId,
        });
        await proposeOperation(client, workspaceId, {
          gatekeeperId,
          operation: proposed,
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
      });
    async function publish(proposed: Operation): Promise<void> {
      await draft(proposed);
      await as(ownerId, (client) =>
        publishOperation(client, workspaceId, { gatekeeperId, name: proposed.name }),
      );
    }
    const deprecate = (name: string) =>
      as(ownerId, (client) => deprecateOperation(client, workspaceId, { gatekeeperId, name }));

    const digestOf = (name: string) =>
      as(ownerId, async (client) => {
        const live = await getPublishedOperation(client, workspaceId, gatekeeperId, name);
        if (!live) throw new Error(`no published ${name}`);
        return operationRecordDigest(live);
      });

    const work = (key: string, extra: Record<string, unknown> = {}) => ({ key, worker, ...extra });
    const act = (extra: Record<string, unknown> = {}, called: Record<string, unknown> = {}) => ({
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId, name: replace, ...called },
      params: { host: 'web-1' },
      ...extra,
    });

    async function propose(steps: readonly object[]): Promise<string> {
      const { goalRunId } = await call<{ goalRunId: string }>('propose_goal', {
        statement: 'renew the certificate',
        plan: { steps },
        budget: BUDGET,
      });
      return goalRunId;
    }

    /** Running, nothing started. */
    async function start(steps: readonly object[]): Promise<string> {
      const goalRunId = await propose(steps);
      await call('confirm_goal', { goalRunId, revision: 1 });
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      return goalRunId;
    }

    const revise = (
      goalRunId: string,
      basedOnRevision: number,
      steps: readonly object[],
      budget?: typeof BUDGET,
    ) =>
      call('revise_goal', {
        goalRunId,
        basedOnRevision,
        plan: { steps },
        ...(budget ? { budget } : {}),
      });

    const storedSteps = async (goalRunId: string, revision: number) => {
      const [row] = await raw<{ steps: PlanStep[] }>(
        `select plan -> 'steps' as steps from plan_revisions
          where workspace_id = $1 and goal_run_id = $2 and revision = $3`,
        [workspaceId, goalRunId, revision],
      );
      if (!row) throw new Error('no such revision');
      return row.steps;
    };

    const stepRuns = (goalRunId: string, key = 'act') =>
      raw<{ id: string; kind: string; status: string; introduced_in_revision: number }>(
        `select id, kind, status, introduced_in_revision from step_runs
          where workspace_id = $1 and goal_run_id = $2 and step_key = $3
          order by introduced_in_revision`,
        [workspaceId, goalRunId, key],
      );

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19b-step-operations',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
      });
      gatekeeperId = await as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'certificates',
          transportKind: 'http',
          target: 'example-certificates',
          endpoint: 'http://127.0.0.1:9',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });
      await publish(LOOK);
      worker = await admin(async (client) => {
        const proposed = await proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        });
        await publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        });
        return { definitionId: proposed.id, version: proposed.version };
      });
    });

    beforeEach(async () => {
      requesterId = await person('builder');
      await raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, requesterId, gatekeeperId, ownerId],
      );
      replace = `cert.replace-${randomUUID().slice(0, 8)}`;
      await publish(operation(replace));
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

    describe('the definition a plan is pinned to (I-G13)', () => {
      it('the kernel writes the one published now; an entry that names it is taken, one that names another refused', async () => {
        const digest = await digestOf(replace);
        const written = await propose([work('fetch'), act({ dependsOn: ['fetch'] })]);
        expect(await storedSteps(written, 1)).toEqual([
          work('fetch'),
          act({ dependsOn: ['fetch'] }, { digest }),
        ]);
        const named = await propose([act({}, { digest })]);
        expect(await storedSteps(named, 1)).toEqual([act({}, { digest })]);

        const other = `sha256:${'0'.repeat(64)}`;
        expect(await problemsOf(propose([act({}, { digest: other })]))).toEqual([
          `step "act": operation: "${replace}" is not published in the definition the step names (digest) — leave digest out to take the one published now`,
        ]);
      });

      it('a gate not enabled, an Operation not published, one that only looks, one the platform cut off: each refused, saying which', async () => {
        const elsewhere = randomUUID();
        const unpublished = `cert.draft-${randomUUID().slice(0, 8)}`;
        const retired = `cert.retired-${randomUUID().slice(0, 8)}`;
        await draft(operation(unpublished));
        await publish(operation(retired));
        await deprecate(retired);
        const cutOff = `cert.cut-${randomUUID().slice(0, 8)}`;
        await publish(operation(cutOff));
        // The gate as one enabled from the platform's catalog, whose connector denies that Operation.
        const connector = `certificates-${randomUUID().slice(0, 8)}`;
        await raw(
          `insert into connectors (name, kind, mode, disabled_operations)
           values ($1, 'http', 'platform_preset', $2::jsonb)`,
          [connector, JSON.stringify([cutOff])],
        );
        await raw(
          `insert into gate_instances
             (gate_id, connector, display_name, transport_kind, endpoint, status, trust)
           values ($1, $1, $1, 'http', 'https://certificates.example.invalid', 'enabled', 'byo')`,
          [connector],
        );
        await raw(
          `insert into workspace_gate_links (workspace_id, gate_id, gatekeeper_object_id, enabled_by)
           values ($1, $2, $3, $4)`,
          [workspaceId, connector, gatekeeperId, ownerId],
        );
        const on = (key: string, called: Record<string, unknown>) => act({ key }, called);
        expect(
          await problemsOf(
            propose([
              on('elsewhere', { gatekeeperId: elsewhere }),
              on('unknown', { name: 'cert.none' }),
              on('draft', { name: unpublished }),
              on('retired', { name: retired }),
              on('looks', { name: LOOK.name }),
              on('cut-off', { name: cutOff }),
            ]),
          ),
        ).toEqual([
          `step "elsewhere": operation: Gatekeeper ${elsewhere} is not enabled in this workspace`,
          'step "unknown": operation: "cert.none" is not a published Operation of its Gatekeeper',
          `step "draft": operation: "${unpublished}" is not a published Operation of its Gatekeeper`,
          `step "retired": operation: "${retired}" is not a published Operation of its Gatekeeper`,
          'step "looks": operation: "cert.get" is observe-class — an operation step acts; what only looks is an acceptance check, or a Worker\'s step',
          `step "cut-off": operation: "${cutOff}" is disabled by the platform`,
        ]);
      });

      it('what its reconcile and acceptance checks name is looked up as a Worker step’s is', async () => {
        const check = (name: string) => ({
          gatekeeperId,
          operation: name,
          params: { host: 'web-1' },
          expect: { path: 'state', op: 'eq', value: 'new' },
        });
        const accepted = (name: string) => [
          { kind: 'observe_predicate', key: 'served', check: check(name) },
        ];
        const problems = await problemsOf(
          propose([
            act({ reconcile: { check: check(replace) }, acceptance: accepted('cert.none') }),
          ]),
        );
        expect(problems).toEqual([
          `step "act": reconcile: check: "${replace}" cannot be observed (not_observe_class)`,
          'step "act": acceptance[0] "served": check: "cert.none" cannot be observed (no_published_operation)',
        ]);
        await propose([
          act({ reconcile: { check: check(LOOK.name) }, acceptance: accepted(LOOK.name) }),
        ]);
      });

      it('a read-only goal holds none', async () => {
        const goalRunId = await start([work('fetch')]);
        await call('pause_goal', { goalRunId });
        await raw(
          `update goal_runs set read_only = true, trigger_id = gen_random_uuid(),
                  trigger_run_id = gen_random_uuid()
            where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId],
        );
        expect(await problemsOf(revise(goalRunId, 1, [work('fetch'), act()]))).toEqual([
          'step "act": a read-only run takes no action — leave its operation steps out',
        ]);
      });

      it('published again before the requester confirms: the plan they read is no longer the one that would run', async () => {
        const goalRunId = await propose([act()]);
        await publish(operation(replace, V2));
        expect(await problemsOf(call('confirm_goal', { goalRunId, revision: 1 }))).toEqual([
          `step "act": operation: "${replace}" is not published in the definition the step names (digest) — leave digest out to take the one published now`,
        ]);
      });
    });

    describe('a revision after the Operation was published again', () => {
      /** Paused with `act` pinned to the first definition, the second one published since. */
      async function republished() {
        const goalRunId = await start([work('fetch'), act({ dependsOn: ['fetch'] })]);
        await call('pause_goal', { goalRunId });
        const first = await digestOf(replace);
        await publish(operation(replace, V2));
        const second = await digestOf(replace);
        expect(second).not.toBe(first);
        return { goalRunId, first, second, kept: act({ dependsOn: ['fetch'] }, { digest: first }) };
      }

      it('left as it is, it keeps its definition and its StepRun: for the budget alone, and with another step changed', async () => {
        const { goalRunId, kept } = await republished();
        const [before] = await stepRuns(goalRunId);
        await revise(goalRunId, 1, [work('fetch'), kept], { ...BUDGET, maxTokens: 200_000 });
        await revise(goalRunId, 2, [work('fetch', { maxAttempts: 2 }), kept]);
        // Not even one that is gone keeps the requester from revising the rest.
        await deprecate(replace);
        await revise(goalRunId, 3, [work('fetch', { maxAttempts: 3 }), kept]);
        expect((await storedSteps(goalRunId, 4)).at(-1)).toEqual(kept);
        expect(await stepRuns(goalRunId)).toEqual([before]);
      });

      it('changed, or its digest left out, it is pinned again and is another step', async () => {
        const { goalRunId, first, second } = await republished();
        // Any change of it asks for a definition that is published: the old one is not.
        const changed = { dependsOn: ['fetch'], params: { host: 'web-2' } };
        expect(
          await problemsOf(revise(goalRunId, 1, [work('fetch'), act(changed, { digest: first })])),
        ).toEqual([
          `step "act": operation: "${replace}" is not published in the definition the step names (digest) — leave digest out to take the one published now`,
        ]);
        await revise(goalRunId, 1, [work('fetch'), act({ dependsOn: ['fetch'] })]);
        expect((await storedSteps(goalRunId, 2)).at(-1)).toEqual(
          act({ dependsOn: ['fetch'] }, { digest: second }),
        );
        expect(await stepRuns(goalRunId)).toMatchObject([
          { kind: 'operation', status: 'superseded', introduced_in_revision: 1 },
          { kind: 'operation', status: 'pending', introduced_in_revision: 2 },
        ]);
      });
    });

    it('a revision puts one in, changes it, and takes it out: each is another StepRun, or the end of it', async () => {
      const goalRunId = await start([work('fetch')]);
      await call('pause_goal', { goalRunId });
      const digest = await digestOf(replace);
      await revise(goalRunId, 1, [work('fetch'), act({ dependsOn: ['fetch'] })]);
      const first = act({ dependsOn: ['fetch'] }, { digest });
      expect((await storedSteps(goalRunId, 2)).at(-1)).toEqual(first);
      // Written the way the plan is read, or without the definition it was pinned to, it is the
      // same one; with other params it is another.
      await revise(goalRunId, 2, [work('fetch', { maxAttempts: 2 }), first]);
      await revise(goalRunId, 3, [
        work('fetch', { maxAttempts: 2 }),
        act({ dependsOn: ['fetch'], maxAttempts: 1, params: { host: 'web-2' } }),
      ]);
      expect(await stepRuns(goalRunId)).toMatchObject([
        { kind: 'operation', status: 'superseded', introduced_in_revision: 2 },
        { kind: 'operation', status: 'pending', introduced_in_revision: 4 },
      ]);
      await revise(goalRunId, 4, [work('fetch', { maxAttempts: 2 })]);
      expect((await stepRuns(goalRunId)).map((run) => run.status)).toEqual([
        'superseded',
        'superseded',
      ]);
    });

    it('one behind a checkpoint, as an agent writes it: stored as written but for its definition', async () => {
      const go = {
        key: 'go',
        kind: 'approval',
        prompt: 'The report is above. Replace it?',
        approver: { kind: 'requester' },
        dependsOn: ['fetch'],
      };
      const goalRunId = await propose([work('fetch'), go, act({ dependsOn: ['go'] })]);
      expect(await storedSteps(goalRunId, 1)).toEqual([
        work('fetch'),
        go,
        act({ dependsOn: ['go'] }, { digest: await digestOf(replace) }),
      ]);
    });
  },
);
