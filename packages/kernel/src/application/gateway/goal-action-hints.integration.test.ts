import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BLAST_RADIUS_VALUES,
  type GoalDetailWire,
  type GoalPlan,
  type MyActionRequestWire,
  type Operation,
  type PlanHint,
  type Role,
  type StepApprovalDetailWire,
  StepApprovalDetailWireSchema,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newConnectionSecretSalt } from '../../adapters/gatekeeper-client/connection-secret.js';
import type { GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import {
  markActionRequestExecuted,
  startActionRequestExecution,
} from '../../governance/approval/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  deprecateOperation,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { newChat } from '../chat/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { createGoalRun } from '../goal/index.js';
import { reviseGoalRun } from '../goal/revise.js';
import { STEP_APPROVAL_PARAMS_MAX_CHARS } from '../goal/step-approval-actions.js';
import { registerActionRequestConsumers } from '../linkage/action-request-consumer.js';
import { completeTaskWithResult } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { setCredentialPresenceDeps } from './credential-presence.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for what a goal says of its
 * actions before they are asked for (GO19b-4,
 * docs/procedure-steps-in-goals-design-2026-12-22.md §8.4, §9.1): the hints of a plan, and the card
 * of the checkpoint an action waits for.
 *
 * What is said is compared with what then happens wherever it can be: the same goal is advanced, and
 * the request the platform makes — or does not — is what the hint said of it.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const DAY = 24 * 60 * 60;
const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 5, maxWallClockSeconds: 4 * DAY };

type BlastRadius = (typeof BLAST_RADIUS_VALUES)[number];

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
/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
/** More than a card shows of what its actions are called with. */
const LONG = 'the disk is full '.repeat(2_100);
/** The same Operation as its gate makes it later: another definition. */
const V2: Partial<Operation> = { binding: { kind: 'http', method: 'POST', path: '/v2' } };

describe.runIf(DATABASE_URL !== undefined)(
  'what a goal says of its actions beforehand — GO19b-4 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let gateId: string;
    let otherGateId: string;
    /** Execute-class Operations of the test's own on `gateId`: one the rules let run unasked, one a
     *  person approves. */
    let runs: string;
    let asks: string;
    let worker: { definitionId: string; version: number };
    const roles = new Map<string, Role>();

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

    const grant = (principalId: string, gatekeeperId: string) =>
      raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, principalId, gatekeeperId, ownerId],
      );
    const revoke = (principalId: string) =>
      raw(
        `update capability_grants set status = 'revoked', revoked_at = now()
          where workspace_id = $1 and principal_id = $2`,
        [workspaceId, principalId],
      );
    async function person(role: Role, gates: readonly string[]): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', $3, 'someone')`,
        [workspaceId, id, role],
      );
      roles.set(id, role);
      for (const gate of gates) await grant(id, gate);
      return id;
    }

    const caller = (principalId: string): ResolvedCaller => ({
      channel: 'human',
      principal: {
        workspaceId,
        id: principalId,
        kind: 'human',
        role: roles.get(principalId) ?? 'member',
        displayName: null,
      },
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

    /** A gate the workspace connected itself. */
    const registerGate = async (
      name: string,
      options: Partial<Parameters<typeof registerGatekeeper>[2]> = {},
    ) => {
      const gatekeeperId = await as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const gate = await registerGatekeeper(client, workspaceId, {
          name,
          transportKind: 'http',
          target: name,
          endpoint: 'http://127.0.0.1:9',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
          ...options,
        });
        return gate.gatekeeperId;
      });
      await raw(
        `insert into workspace_self_connections
           (workspace_id, gatekeeper_object_id, connector, target, endpoint)
         values ($1, $2, 'http', $3, 'http://127.0.0.1:9')`,
        [workspaceId, gatekeeperId, name],
      );
      return gatekeeperId;
    };
    async function publish(proposed: Operation, gatekeeperId = gateId): Promise<void> {
      await as(ownerId, async (client) => {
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
        await publishOperation(client, workspaceId, { gatekeeperId, name: proposed.name });
      });
    }

    const work = (key: string, extra: Record<string, unknown> = {}) => ({ key, worker, ...extra });
    /** A Worker step that reports a host to act on. */
    const scan = (extra: Record<string, unknown> = {}) =>
      work('scan', { outputSchema: { type: 'object' }, ...extra });
    const act = (name: string, extra: Record<string, unknown> = {}, gatekeeperId = gateId) => ({
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId, name },
      params: { host: 'web-1' },
      ...extra,
    });
    const fromScan = { bindings: [{ to: 'host', from: 'scan', path: 'host' }], params: undefined };
    const ask = (extra: Record<string, unknown> = {}) => ({
      key: 'go',
      kind: 'approval',
      prompt: 'Replace the certificate now?',
      approver: { kind: 'requester' },
      ...extra,
    });

    async function propose(
      steps: readonly object[],
      options: {
        budget?: Partial<typeof BUDGET>;
        requester?: string;
        key?: string;
        turnId?: string;
      } = {},
    ) {
      const requester = options.requester ?? requesterId;
      return as(requester, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: requester,
          proposedBy: requester,
          statement: 'renew the certificate',
          plan: { steps } as GoalPlan,
          budget: { ...BUDGET, ...options.budget },
          ...(options.key ? { idempotencyKey: options.key } : {}),
          ...(options.turnId ? { originatedInTurnId: options.turnId } : {}),
        }),
      );
    }
    const detail = (goalRunId: string, by = requesterId) =>
      call<GoalDetailWire>('get_goal', { goalRunId }, by);
    /** The hints on the plan in force, or on the proposal. */
    const hintsOf = async (goalRunId: string, by = requesterId): Promise<readonly PlanHint[]> =>
      (await detail(goalRunId, by)).planRevision.hints;
    const on = (hints: readonly PlanHint[], stepKey = 'act') =>
      hints.filter((hint) => hint.stepKey === stepKey);
    const codes = (hints: readonly PlanHint[], stepKey = 'act') =>
      on(hints, stepKey).map((hint) => hint.code);

    async function advance(goalRunId: string, by = requesterId) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: {
            pool,
            privateKey,
            supervisorClient: {
              spawn: async ({ workerRunId }) => ({
                containerId: `container-${workerRunId}`,
                ip: '198.51.100.24',
              }),
              terminate: async () => true,
              status: async () => undefined,
            },
          },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: by },
      );
      const [goal] = await raw<{ status: string; pause_reason: string | null }>(
        `update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2
         returning status, pause_reason`,
        [workspaceId, goalRunId],
      );
      if (!goal) throw new Error('no goal run');
      return goal;
    }
    async function confirmed(steps: readonly object[], requester = requesterId): Promise<string> {
      const { goalRunId } = await propose(steps, { requester });
      await call('confirm_goal', { goalRunId, revision: 1 }, requester);
      await advance(goalRunId, requester);
      return goalRunId;
    }
    const requestOf = async (goalRunId: string) => {
      const rows = await raw<{ id: string; status: string }>(
        `select a.id, a.status from action_requests a
           join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
          where a.workspace_id = $1 and s.goal_run_id = $2`,
        [workspaceId, goalRunId],
      );
      expect(rows.length).toBeLessThan(2);
      return rows[0];
    };
    async function finish(goalRunId: string, key: string, output: Record<string, unknown>) {
      const [run] = await raw<{ task_id: string; run_id: string }>(
        `select t.id as task_id, w.id as run_id from tasks t
           join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
           join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
          where t.workspace_id = $1 and s.goal_run_id = $2 and s.step_key = $3`,
        [workspaceId, goalRunId, key],
      );
      if (!run) throw new Error(`step ${key} has no run`);
      await as(requesterId, (client) =>
        completeTaskWithResult(client, workspaceId, requesterId, run.task_id, run.run_id, {
          summary: 'done',
          output,
        }),
      );
      await advance(goalRunId);
    }
    async function asked(goalRunId: string): Promise<string> {
      const [row] = await raw<{ id: string }>(
        'select id from step_approvals where workspace_id = $1 and goal_run_id = $2',
        [workspaceId, goalRunId],
      );
      if (!row) throw new Error('nothing was asked');
      return row.id;
    }
    const card = async (stepApprovalId: string, by = requesterId) =>
      StepApprovalDetailWireSchema.parse(
        await call<StepApprovalDetailWire>('get_step_approval', { stepApprovalId }, by),
      );

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      ({ privateKey } = await generateEphemeralHandleKeyPair());
      workspaceId = randomUUID();
      ownerId = randomUUID();
      roles.set(ownerId, 'owner');
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19b-action-hints',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
      });
      gateId = await registerGate('certificates');
      otherGateId = await registerGate('mail');
      await publish(operation('mail.send'), otherGateId);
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
      requesterId = await person('builder', [gateId, otherGateId]);
      const own = randomUUID().slice(0, 8);
      runs = `cert.check-${own}`;
      asks = `cert.replace-${own}`;
      await publish(operation(runs));
      await publish(operation(asks, { blast_radius: 'high', auto_approvable: false }));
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

    describe('what the platform would come to, were it to ask now', () => {
      const cases = (['low', 'medium', 'high'] as const satisfies readonly BlastRadius[]).flatMap(
        (blastRadius) =>
          [true, false].flatMap((autoApprovable) =>
            (['member', 'builder', 'operator', 'owner'] as const).map(
              (role) => [blastRadius, autoApprovable, role] as const,
            ),
          ),
      );

      it('is what it comes to: asked or not, and by how many, for every role and class of action', async () => {
        const said = new Set<string>();
        for (const [blastRadius, autoApprovable, role] of cases) {
          const about = `${blastRadius}, auto-approvable ${autoApprovable}, a ${role}`;
          const name = `cert.any-${randomUUID().slice(0, 8)}`;
          await publish(
            operation(name, { blast_radius: blastRadius, auto_approvable: autoApprovable }),
          );
          const requester = await person(role, [gateId]);
          const { goalRunId, hints } = await propose([act(name)], { requester });
          const [hint, ...more] = on(hints);
          expect(more, about).toEqual([]);
          expect(hint, about).toMatchObject({ operationName: name, gatekeeperIds: [gateId] });
          expect(on(await hintsOf(goalRunId, requester)), about).toEqual([hint]);

          await call('confirm_goal', { goalRunId, revision: 1 }, requester);
          await advance(goalRunId, requester);
          const request = await requestOf(goalRunId);
          expect(request?.status, about).toBe(
            hint?.code === 'step_action_unasked' ? 'auto_approved' : 'pending_approval',
          );
          const mine = await call<{ items: MyActionRequestWire[] }>(
            'list_my_action_requests',
            { actionRequestId: request?.id },
            requester,
          );
          expect(mine.items[0]?.deciders ?? undefined, about).toEqual(hint?.deciders);
          said.add(hint?.code ?? 'nothing');
        }
        // An owner is there throughout: there is always somebody else.
        expect([...said].sort()).toEqual(['step_action_needs_approval', 'step_action_unasked']);
      });

      it('a person is asked, and nobody may say yes: it would wait until it expires', async () => {
        // The requester may not approve a `high` action of their own. They are an owner, who acts
        // through a Grant like everybody else.
        const requester = ownerId;
        await person('operator', [gateId]);
        const hint = async () => on((await propose([act(asks)], { requester })).hints);
        expect(await hint()).toMatchObject([{ code: 'step_gate_not_held' }]);
        await grant(requester, gateId);
        expect(await hint()).toMatchObject([
          { code: 'step_action_needs_approval', deciders: { requesterMayDecide: false } },
        ]);
        await raw(
          'update principals set disabled_at = now() where workspace_id = $1 and id <> $2',
          [workspaceId, requester],
        );
        try {
          expect(await hint()).toMatchObject([
            {
              code: 'step_action_no_other_approver',
              deciders: { owners: 0, operators: 0, requesterMayDecide: false },
            },
          ]);
        } finally {
          await raw('update principals set disabled_at = null where workspace_id = $1', [
            workspaceId,
          ]);
          await revoke(requester);
        }
      });

      it.each([
        [
          'the requester holds no Grant on the gate',
          'step_gate_not_held',
          () => revoke(requesterId),
          'authority_lost',
        ],
        [
          'another definition was published',
          'step_operation_changed',
          () => publish(operation(runs, V2)),
          'needs_decision',
        ],
        [
          'a workspace owner detached the gate',
          'step_operation_unavailable',
          async () => {
            const { name, previewDigest } = await call<{ name: string; previewDigest: string }>(
              'preview_gatekeeper_detach',
              { gatekeeperId: gateId },
              ownerId,
            );
            const detached = { gatekeeperId: gateId, confirmName: name, previewDigest };
            await call('detach_gatekeeper', detached, ownerId);
          },
          'needs_decision',
        ],
        [
          'the Operation is deprecated',
          'step_operation_unavailable',
          () =>
            as(ownerId, (client) =>
              deprecateOperation(client, workspaceId, { gatekeeperId: gateId, name: runs }),
            ),
          'needs_decision',
        ],
      ] as const)(
        '%s: the step would not start, and the paused goal says the same',
        async (_name, code, change, reason) => {
          const { goalRunId, hints } = await propose([act(runs)]);
          expect(codes(hints)).toEqual(['step_action_unasked']);
          const unconfirmed = await propose([act(runs, { maxAttempts: 2 })]);
          await call('confirm_goal', { goalRunId, revision: 1 });
          await change();
          // What the console says of a proposal: one whose action cannot be called is refused.
          try {
            const confirming = call('confirm_goal', {
              goalRunId: unconfirmed.goalRunId,
              revision: 1,
            }).then(
              () => 'confirmed',
              (error: unknown) => mapCapabilityError(error).code,
            );
            expect(await confirming).toBe(
              code === 'step_gate_not_held' ? 'confirmed' : 'invalid_params',
            );
            expect(await advance(goalRunId)).toEqual({ status: 'paused', pause_reason: reason });
            expect(await requestOf(goalRunId)).toBeUndefined();
            const [hint, ...more] = on(await hintsOf(goalRunId));
            expect(more).toEqual([]);
            expect(hint).toMatchObject({ code, operationName: runs, gatekeeperIds: [gateId] });
            expect(hint?.deciders).toBeUndefined();
          } finally {
            await raw(
              `update workspace_gate_detachments
                  set reattached_by = $2, reattached_at = clock_timestamp()
                where workspace_id = $1 and reattached_at is null`,
              [workspaceId, ownerId],
            );
          }
        },
      );

      it('the requester’s own settings, and the trust of the service behind a gate, as the request is judged by them', async () => {
        const askedOf = async (name: string, gatekeeperId = gateId) => {
          const { goalRunId, hints } = await propose([act(name, {}, gatekeeperId)]);
          await call('confirm_goal', { goalRunId, revision: 1 });
          await advance(goalRunId);
          return [codes(hints), (await requestOf(goalRunId))?.status];
        };
        const UNASKED = [['step_action_unasked'], 'auto_approved'];
        const ASKED = [['step_action_needs_approval'], 'pending_approval'];
        expect(await askedOf(runs)).toEqual(UNASKED);
        await call('set_agent_profile', { autoApproveLow: false });
        expect(await askedOf(runs)).toEqual(ASKED);
        await call('set_agent_profile', { autoApproveLow: null });

        // An MCP service nobody vouched for: its Operation is as low, and a person is asked.
        const mcp = await registerGate(`tools-${randomUUID().slice(0, 8)}`, {
          transportKind: 'mcp',
        });
        await grant(requesterId, mcp);
        await publish(operation('sync', { binding: { kind: 'mcp', tool_name: 'sync' } }), mcp);
        expect(await askedOf('sync', mcp)).toEqual(ASKED);

        // A standing yes is for the definition it was given on.
        const name = `cert.medium-${randomUUID().slice(0, 8)}`;
        await publish(operation(name, { blast_radius: 'medium' }));
        const { goalRunId } = await propose([act(name)]);
        await call('confirm_goal', { goalRunId, revision: 1 });
        await advance(goalRunId);
        await call(
          'set_auto_approved_action_kind',
          {
            gatekeeperId: gateId,
            actionKindTag: name,
            actionRequestId: (await requestOf(goalRunId))?.id,
          },
          ownerId,
        );
        expect(await askedOf(name)).toEqual(UNASKED);
        await publish(operation(name, { blast_radius: 'medium', ...V2 }));
        expect(await askedOf(name)).toEqual(ASKED);
      });

      it('that the requester’s own account on the gate is not connected; of a step that would not start the gate is not asked', async () => {
        const own = await registerGate(`own-${randomUUID().slice(0, 8)}`, {
          connectionSecretSalt: newConnectionSecretSalt(),
        });
        const silent = await registerGate(`silent-${randomUUID().slice(0, 8)}`, {
          endpoint: 'http://127.0.0.1:10',
          connectionSecretSalt: newConnectionSecretSalt(),
        });
        await grant(requesterId, own);
        await publish(operation('push'), own);
        await publish(operation('push'), silent);
        const gates: string[] = [];
        setCredentialPresenceDeps({
          gatekeeperClient: {
            credentialPresence: async ({ endpoint }) => {
              gates.push(endpoint);
              return { credentialMode: 'connected_account', present: false };
            },
          } as Pick<GatekeeperClient, 'credentialPresence'> as GatekeeperClient,
        });
        try {
          const { goalRunId } = await propose([
            act('push', {}, own),
            act('push', { key: 'closed' }, silent),
          ]);
          const hints = await hintsOf(goalRunId);
          expect(codes(hints)).toEqual(['step_action_unasked', 'step_account_not_connected']);
          expect(codes(hints, 'closed')).toEqual(['step_gate_not_held']);
          expect(gates).toEqual(['http://127.0.0.1:9']);
        } finally {
          setCredentialPresenceDeps({});
        }
      });

      it('an inactive requester: once for the whole plan, and nothing of its actions', async () => {
        const { goalRunId } = await propose([act(runs), act(asks, { key: 'again' })]);
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          requesterId,
        ]);
        const hints = await hintsOf(goalRunId, ownerId);
        expect(hints.map((hint) => hint.code)).toEqual([
          'requester_confirm_only',
          'requester_cannot_start_workers',
        ]);
      });

      it('a proposal made again with the same key says the same, and one already confirmed nothing', async () => {
        const key = `explicit:${randomUUID()}`;
        const steps = [ask(), act(asks, { dependsOn: ['go'] })];
        const first = await propose(steps, { key });
        const again = await propose(steps, { key });
        expect(again).toMatchObject({ goalRunId: first.goalRunId, changed: false });
        expect(again.hints).toEqual(first.hints);
        expect(codes(first.hints)).toEqual(['step_action_needs_approval']);
        await call('confirm_goal', { goalRunId: first.goalRunId, revision: 1 });
        expect(codes((await propose(steps, { key })).hints)).toEqual([]);
      });

      it('says it of an attempt that lies ahead alone: not of one that waits, and not of an action that ran', async () => {
        const check = {
          kind: 'observe_predicate',
          key: 'served',
          check: {
            gatekeeperId: gateId,
            operation: 'cert.get',
            params: { host: 'web-1' },
            expect: { path: 'state', op: 'eq', value: 'new' },
          },
        };
        await publish(
          operation('cert.get', {
            binding: { kind: 'http', method: 'GET', path: '/cert' },
            mode: 'observe',
          }),
        );
        const goalRunId = await confirmed([act(runs, { acceptance: [check] })]);
        await call('pause_goal', { goalRunId });
        expect(codes(await hintsOf(goalRunId))).toEqual([]);
        const request = await requestOf(goalRunId);
        await as(ownerId, async (client) => {
          await startActionRequestExecution(client, workspaceId, request?.id as string);
        });
        await as(ownerId, async (client) => {
          await markActionRequestExecuted(client, workspaceId, request?.id as string);
        });
        // It ran; its check did not pass, and the step is to be verified again.
        await raw(
          `update step_runs set status = 'ready', waiting_reason = null
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        const { planRevision } = await detail(goalRunId);
        expect(codes(planRevision.hints)).toEqual([]);
        expect(planRevision.checkedStepKeys).toEqual(['act']);
      });

      it('a revision says it of what it adds, and of what it keeps and has yet to start', async () => {
        const goalRunId = await confirmed([scan(), act(asks, { dependsOn: ['scan'] })]);
        await call('pause_goal', { goalRunId });
        const { hints } = await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: {
              steps: [
                scan(),
                act(asks, { dependsOn: ['scan'] }),
                act(runs, { key: 'check', dependsOn: ['act'] }),
              ],
            } as GoalPlan,
          }),
        );
        expect(codes(hints)).toEqual(['step_action_needs_approval']);
        expect(codes(hints, 'check')).toEqual(['step_action_unasked']);
      });

      it('a revision says of a step it keeps what its action would come to now that a step before it has ended', async () => {
        const steps = [
          scan(),
          act(runs, { dependsOn: ['scan'], ...fromScan }),
          act(asks, { key: 'replace', dependsOn: ['act'] }),
        ];
        const goalRunId = await confirmed(steps);
        // Paused before the report comes in: the step that takes from it is kept, and yet to start.
        await call('pause_goal', { goalRunId });
        await finish(goalRunId, 'scan', {});
        const { hints } = await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: { steps: [...steps, work('tell', { dependsOn: ['replace'] })] } as GoalPlan,
          }),
        );
        expect(codes(hints)).toEqual(['step_binding_unavailable']);
        expect(codes(hints, 'replace')).toEqual(['step_action_needs_approval']);
      });
    });

    describe('values an action takes from a step before it', () => {
      const checkpointed = (dependsOn: readonly string[]) => [
        scan(),
        ask({ dependsOn }),
        act(runs, { dependsOn: ['scan', 'go'], ...fromScan }),
      ];

      it('nobody has seen yet: said of an action nobody is asked about, and of the checkpoint that does not wait for them', async () => {
        const { goalRunId, hints } = await propose(checkpointed([]));
        expect(on(hints)).toMatchObject([
          {
            code: 'approval_unseen_binding',
            approvalKeys: ['go'],
            sourceKeys: ['scan'],
            operationName: runs,
          },
          { code: 'step_action_unasked', sourceKeys: ['scan'] },
        ]);
        // Once the value is there, whoever reads the card reads it.
        await call('confirm_goal', { goalRunId, revision: 1 });
        await advance(goalRunId);
        const id = await asked(goalRunId);
        const unread = await card(id);
        expect(unread.following?.actions[0]).toMatchObject({
          params: {},
          bindings: [{ to: 'host', from: 'scan', path: 'host', value: 'later' }],
          asks: 'nobody',
        });
        await finish(goalRunId, 'scan', { host: 'web-7' });
        const read = await card(id);
        expect(read.following?.actions[0]).toMatchObject({
          params: { host: 'web-7' },
          bindings: [{ to: 'host', value: 'known' }],
        });
        expect(read.cardDigest).not.toBe(unread.cardDigest);
        await call('pause_goal', { goalRunId });
        const [hint, ...more] = on(await hintsOf(goalRunId));
        expect(more).toEqual([]);
        expect(hint).toMatchObject({ code: 'step_action_unasked' });
        expect(hint?.sourceKeys).toBeUndefined();
      });

      it('not when the checkpoint waits for the step, nor when the action is approved on its own', async () => {
        expect(codes((await propose(checkpointed(['scan']))).hints)).toEqual([
          'step_action_unasked',
        ]);
        const approved = await propose([
          scan(),
          ask(),
          act(asks, { dependsOn: ['scan', 'go'], ...fromScan }),
        ]);
        expect(codes(approved.hints)).toEqual(['step_action_needs_approval']);
      });

      it.each([
        ['there is none', {}, 'nothing_selected'],
        [
          'part of it was redacted as a credential',
          { host: 'web-1 with Authorization: [redacted]' },
          'credential_redacted',
        ],
        ['it is under a name for a credential', { password: 'plain-word-1' }, 'credential_field'],
      ] as const)(
        '%s: the step would not start, on the card and on the paused goal',
        async (_name, output, reason) => {
          for (const name of [runs, asks]) {
            const goalRunId = await confirmed([
              scan(),
              scan({ key: 'late' }),
              ask({ dependsOn: ['scan'], timeoutSeconds: 600 }),
              act(name, {
                dependsOn: ['scan', 'late', 'go'],
                bindings: [
                  { to: 'host', from: 'scan', path: 'password' in output ? 'password' : 'host' },
                  { to: 'note', from: 'late', path: 'note' },
                ],
                params: undefined,
              }),
            ]);
            await raw(
              `update goal_runs set budget_max_wall_clock_seconds = 4200
                where workspace_id = $1 and id = $2`,
              [workspaceId, goalRunId],
            );
            await finish(goalRunId, 'scan', output);
            const { following } = await card(await asked(goalRunId));
            expect(following?.actions[0]).toMatchObject({
              params: {},
              bindings: [{ value: 'unavailable' }, { value: 'later' }],
              asks: 'would_not_start',
            });
            await call('pause_goal', { goalRunId });
            const hints = await hintsOf(goalRunId);
            // Nothing of who would be asked: the step stops before it asks anybody, and no day is
            // counted for an approval.
            expect(codes(hints)).toEqual(['step_binding_unavailable']);
            expect(hints.map((hint) => hint.code)).not.toContain('approval_outlasts_budget');
            expect(
              on(hints).flatMap((hint) => hint.unavailableBindings?.map((b) => b.reason) ?? []),
            ).toEqual([reason]);
          }
        },
      );

      it('one of them is not to be had: nothing is said of the others nobody has seen', async () => {
        const goalRunId = await confirmed([
          scan(),
          scan({ key: 'late' }),
          ask({ dependsOn: ['scan'] }),
          act(runs, {
            dependsOn: ['scan', 'late', 'go'],
            bindings: [
              { to: 'host', from: 'scan', path: 'host' },
              { to: 'note', from: 'late', path: 'note' },
            ],
            params: undefined,
          }),
        ]);
        // Paused before the checkpoint asks, so that what its answer would not see is looked for.
        await call('pause_goal', { goalRunId });
        expect(codes(await hintsOf(goalRunId))).toEqual([
          'approval_unseen_binding',
          'step_action_unasked',
        ]);
        await finish(goalRunId, 'scan', {});
        expect(codes(await hintsOf(goalRunId))).toEqual(['step_binding_unavailable']);
      });

      it('seen through a step between, they are seen; from a step behind the checkpoint, no checkpoint can wait for it', async () => {
        // The checkpoint waits for the step that reports, if not by name.
        const through = [
          scan(),
          work('sum', { dependsOn: ['scan'] }),
          ask({ dependsOn: ['sum'] }),
          act(runs, { dependsOn: ['scan', 'go'], ...fromScan }),
        ];
        expect(codes((await propose(through)).hints)).toEqual(['step_action_unasked']);

        const before = on((await propose(checkpointed([]))).hints)[0];
        expect(before).toMatchObject({ code: 'approval_unseen_binding', movableKeys: ['go'] });
        expect(before?.message).toContain('have checkpoint "go" depend on that step');

        const behind = [
          ask(),
          scan({ dependsOn: ['go'] }),
          act(runs, { dependsOn: ['scan'], ...fromScan }),
        ];
        const [hint] = on((await propose(behind)).hints);
        expect(hint).toMatchObject({ code: 'approval_unseen_binding', approvalKeys: ['go'] });
        expect(hint?.movableKeys).toBeUndefined();
        expect(hint?.message).toContain('add another checkpoint that depends on it');
        // What it says to do is what the plan then accepts, and the hint is gone.
        const second = ask({ key: 'look', dependsOn: ['scan'] });
        const followed = await propose([
          ask(),
          scan({ dependsOn: ['go'] }),
          second,
          act(runs, { dependsOn: ['scan', 'look'], ...fromScan }),
        ]);
        expect(codes(followed.hints)).toEqual(['step_action_unasked']);
      });

      it('one read takes so many of them and says which it left: on the card, and on the paused goal', async () => {
        const MANY = 30;
        const fields = Array.from({ length: 8 }, (_, i) => `field${i}`);
        const own = `cert.many-${randomUUID().slice(0, 8)}`;
        await publish(
          operation(own, {
            params_schema: {
              type: 'object',
              properties: Object.fromEntries(fields.map((to) => [to, { type: 'string' }])),
            },
          }),
        );
        const goalRunId = await confirmed([
          scan(),
          ask({ dependsOn: ['scan'] }),
          ...Array.from({ length: MANY }, (_, i) =>
            act(own, {
              key: `act-${i}`,
              dependsOn: ['scan', 'go'],
              params: { host: `web-${i}` },
              bindings: fields.map((to) => ({ to, from: 'scan', path: 'log' })),
            }),
          ),
        ]);
        await finish(goalRunId, 'scan', { log: 'the disk is full '.repeat(1_500) });
        const read = await card(await asked(goalRunId));
        const { actions = [] } = read.following ?? {};
        expect(actions).toHaveLength(MANY);
        const states = actions.map(({ bindings }) => [...new Set(bindings.map((b) => b.value))]);
        expect(states[0]).toEqual(['known']);
        expect(states.at(-1)).toEqual(['unread']);
        // What it did not read is neither there nor missing: the rules still say who is asked.
        expect(new Set(actions.map((action) => action.asks))).toEqual(new Set(['nobody']));
        // And what it shows of them together is bounded, each saying that it is cut.
        expect(actions[0]).toMatchObject({ params: {} });
        expect(actions[0]?.paramsCutShort).toMatch(/^\{"host":"web-0","field0":"the disk is full/);
        expect(actions.at(-1)).toMatchObject({
          params: { host: `web-${MANY - 1}` },
          paramsCutShort: null,
        });
        const shown = actions.map(
          ({ params, paramsCutShort }) => paramsCutShort ?? JSON.stringify(params),
        );
        expect(shown.join('').length).toBeLessThanOrEqual(STEP_APPROVAL_PARAMS_MAX_CHARS + MANY);

        await call('pause_goal', { goalRunId });
        const { planRevision } = await detail(goalRunId);
        const [first] = on(planRevision.hints, 'act-0');
        expect(first).toMatchObject({ code: 'step_action_unasked' });
        expect(first?.unreadSourceKeys).toBeUndefined();
        const last = `act-${MANY - 1}`;
        expect(on(planRevision.hints, last)).toMatchObject([
          { code: 'step_action_unasked', unreadSourceKeys: ['scan'] },
        ]);
        expect(planRevision.checkedStepKeys).toContain('act-0');
        expect(planRevision.checkedStepKeys).not.toContain(last);
      });
    });

    describe('a checkpoint nothing waits for', () => {
      const idle = (hints: readonly PlanHint[]) =>
        hints
          .filter((hint) => hint.code === 'approval_not_waited_for')
          .map(({ stepKey, unheldKeys }) => [stepKey, unheldKeys]);

      it('is said with the steps that start whatever it is answered', async () => {
        // The step after it names only the step it takes from: the checkpoint holds nothing.
        const { goalRunId, hints } = await propose([
          scan(),
          ask({ dependsOn: ['scan'] }),
          work('report', { dependsOn: ['scan'] }),
        ]);
        expect(idle(hints)).toEqual([['go', ['report']]]);
        // One behind it, directly or through another, is enough; so is being the last look.
        for (const steps of [
          [scan(), ask({ dependsOn: ['scan'] }), work('report', { dependsOn: ['go'] })],
          [
            ask(),
            work('a', { dependsOn: ['go'] }),
            work('b', { dependsOn: ['a'] }),
            work('beside'),
          ],
          [scan(), work('report', { dependsOn: ['scan'] }), ask({ dependsOn: ['report'] })],
          [ask()],
        ]) {
          expect(idle((await propose(steps)).hints)).toEqual([]);
        }
        // Said while the goal is paused too, for as long as it is to be answered — and not of a step
        // that has ended: nothing holds it back any more.
        await call('confirm_goal', { goalRunId, revision: 1 });
        await advance(goalRunId);
        await call('pause_goal', { goalRunId });
        expect(idle(await hintsOf(goalRunId))).toEqual([['go', ['report']]]);
        await raw(
          `update step_runs set status = 'succeeded', ended_at = now()
            where workspace_id = $1 and goal_run_id = $2 and step_key = 'report'`,
          [workspaceId, goalRunId],
        );
        expect(idle(await hintsOf(goalRunId))).toEqual([]);
      });
    });

    describe('the time people may take', () => {
      const long = (hints: readonly PlanHint[]) =>
        hints.find((hint) => hint.code === 'approval_outlasts_budget')?.waitSeconds;
      const budget = { maxWallClockSeconds: 600 };

      it('counts an action somebody approves like a checkpoint: a day, after the one before it', async () => {
        expect(long((await propose([act(runs)], { budget })).hints)).toBeUndefined();
        expect(long((await propose([act(asks)], { budget })).hints)).toBe(DAY);
        const steps = [
          ask({ timeoutSeconds: 7200 }),
          act(asks, { dependsOn: ['go'] }),
          act(asks, { key: 'beside', params: { host: 'web-2' }, dependsOn: ['go'] }),
        ];
        expect(long((await propose(steps, { budget })).hints)).toBe(DAY + 7200);
      });

      it('and one that waits for what it has left', async () => {
        const goalRunId = await confirmed([act(asks)]);
        await raw(
          `update action_requests set requested_at = now() - interval '23 hours'
            where workspace_id = $1 and id = $2`,
          [workspaceId, (await requestOf(goalRunId))?.id],
        );
        const limit = (seconds: number) =>
          raw(
            `update goal_runs set budget_max_wall_clock_seconds = $3
              where workspace_id = $1 and id = $2`,
            [workspaceId, goalRunId, seconds],
          );
        await call('pause_goal', { goalRunId });
        await limit(600);
        const left = long(await hintsOf(goalRunId));
        expect(left).toBeGreaterThan(3500);
        expect(left).toBeLessThanOrEqual(3600);
        await limit(4200);
        expect(long(await hintsOf(goalRunId))).toBeUndefined();
      });
    });

    describe('on the card of the checkpoint they wait for (§8.4)', () => {
      it('the requester reads each one behind it, and whether it is asked about again', async () => {
        const goalRunId = await confirmed([
          ask(),
          act(runs, { dependsOn: ['go'] }),
          act(asks, { key: 'replace', dependsOn: ['go'], params: { host: 'web-2' } }),
          act(runs, { key: 'later', dependsOn: ['replace'] }),
          work('report', { dependsOn: ['go'] }),
        ]);
        const id = await asked(goalRunId);
        const { following, cardDigest } = await card(id);
        expect(following).toEqual({
          actions: [
            {
              stepKey: 'act',
              gatekeeperId: gateId,
              gatekeeperName: 'certificates',
              operationName: runs,
              afterOthers: false,
              params: { host: 'web-1' },
              paramsCutShort: null,
              bindings: [],
              asks: 'nobody',
            },
            {
              stepKey: 'replace',
              gatekeeperId: gateId,
              gatekeeperName: 'certificates',
              operationName: asks,
              afterOthers: false,
              params: { host: 'web-2' },
              paramsCutShort: null,
              bindings: [],
              asks: 'approval',
            },
            {
              stepKey: 'later',
              gatekeeperId: gateId,
              gatekeeperName: 'certificates',
              operationName: runs,
              afterOthers: true,
              params: { host: 'web-1' },
              paramsCutShort: null,
              bindings: [],
              asks: 'nobody',
            },
          ],
          elsewhere: 0,
        });
        // The rules change meanwhile: an answer to the card as it was is refused.
        await publish(operation(runs, V2));
        expect((await card(id)).following?.actions[0]?.asks).toBe('would_not_start');
        const refused = call('decide_step_approval', {
          stepApprovalId: id,
          decision: 'approve',
          cardDigest,
        });
        await expect(refused).rejects.toSatisfy((err) => mapCapabilityError(err).status === 409);
        const now = await card(id);
        await call('decide_step_approval', {
          stepApprovalId: id,
          decision: 'approve',
          cardDigest: now.cardDigest,
        });
        expect((await card(id)).following).toBeNull();
      });

      it('those behind other steps too, up to the next checkpoint that is still to ask', async () => {
        const second = ask({ key: 'sure', dependsOn: ['tell'] });
        const goalRunId = await confirmed([
          scan(),
          ask({ dependsOn: ['scan'] }),
          work('tell', { dependsOn: ['go'] }),
          act(runs, { dependsOn: ['tell', 'scan'], ...fromScan }),
          second,
          act(runs, { key: 'last', dependsOn: ['sure'] }),
          // Waits for both answers, and for nobody else after the second.
          act(runs, { key: 'both', dependsOn: ['go', 'sure'] }),
          act(runs, { key: 'beside' }),
        ]);
        await finish(goalRunId, 'scan', { host: 'web-7' });
        const shown = async () => {
          const { following } = await card(await asked(goalRunId));
          return following?.actions.map(({ stepKey, afterOthers, params }) => [
            stepKey,
            afterOthers,
            params.host,
          ]);
        };
        // The value it takes is there to be read before the answer that lets it run.
        expect(await shown()).toEqual([['act', true, 'web-7']]);

        // Once the later one has its answer, nobody else stands before what is behind both — and an
        // action that has ended is not there to be let run.
        await raw(
          `update step_runs set status = 'succeeded', ended_at = now()
            where workspace_id = $1 and goal_run_id = $2 and step_key in ('tell', 'sure')`,
          [workspaceId, goalRunId],
        );
        expect(await shown()).toEqual([
          ['act', false, 'web-7'],
          ['last', false, 'web-1'],
          ['both', false, 'web-1'],
        ]);
        await raw(
          `update step_runs set status = 'skipped', ended_at = now()
            where workspace_id = $1 and goal_run_id = $2 and step_key = 'last'`,
          [workspaceId, goalRunId],
        );
        expect((await shown())?.map(([key]) => key)).toEqual(['act', 'both']);
      });

      it('masks a credential in what an action will be called with', async () => {
        const goalRunId = await confirmed([ask(), act(runs, { dependsOn: ['go'] })]);
        // A plan that holds one is refused; one stored before the rule knew it is not.
        await raw(
          `update plan_revisions
              set plan = jsonb_set(plan, '{steps,1,params,note}', to_jsonb($3::text))
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId, `use sk-ant-${FAKE}`],
        );
        const read = await card(await asked(goalRunId));
        expect(read.following?.actions[0]?.params).toEqual({
          host: 'web-1',
          note: 'use [redacted]',
        });
        expect(JSON.stringify(read)).not.toContain(FAKE);
      });

      it('and in the start of what is too long to show whole', async () => {
        const goalRunId = await confirmed([ask(), act(runs, { dependsOn: ['go'] })]);
        await raw(
          `update plan_revisions
              set plan = jsonb_set(plan, '{steps,1,params,host}', to_jsonb($3::text))
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId, `sk-ant-${FAKE} ${LONG}`],
        );
        const read = await card(await asked(goalRunId));
        expect(read.following?.actions).toMatchObject([
          { params: {}, paramsCutShort: expect.stringMatching(/^\{"host":"\[redacted\] the disk/) },
        ]);
        expect(JSON.stringify(read)).not.toContain(FAKE);
      });

      it('an answer to a card that had no room for the end of it is refused once the end is another', async () => {
        const decider = await person('operator', [gateId]);
        const steps = (host: string) => [
          ask({ approver: { kind: 'gate', gatekeeperId: gateId } }),
          act(runs, { dependsOn: ['go'], params: { host } }),
        ];
        const goalRunId = await confirmed(steps(`${LONG}web-1`));
        const id = await asked(goalRunId);
        const read = await card(id, decider);
        expect(read.following?.actions[0]?.paramsCutShort).toMatch(/^\{"host":"the disk/);
        await call('pause_goal', { goalRunId });
        await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: { steps: steps(`${LONG}db-9`) } as GoalPlan,
          }),
        );
        const now = await card(id, decider);
        expect(now.following).toEqual(read.following);
        const answer = (cardDigest: string) =>
          call(
            'decide_step_approval',
            { stepApprovalId: id, decision: 'approve', cardDigest },
            decider,
          );
        await expect(answer(read.cardDigest)).rejects.toSatisfy(
          (err) => mapCapabilityError(err).status === 409,
        );
        await answer(now.cardDigest);
      });

      it('another decider reads the actions they may approve, and of the rest only that there are some', async () => {
        const decider = await person('operator', [gateId]);
        const goalRunId = await confirmed([
          ask({ approver: { kind: 'gate', gatekeeperId: gateId } }),
          act(asks, { dependsOn: ['go'] }),
          act('mail.send', { key: 'tell', dependsOn: ['go'] }, otherGateId),
        ]);
        const id = await asked(goalRunId);
        const theirs = await card(id, decider);
        expect(theirs.goalRunId).toBeNull();
        expect(theirs.following).toMatchObject({ actions: [{ stepKey: 'act' }], elsewhere: 1 });
        expect(theirs.following?.actions).toHaveLength(1);
        expect(JSON.stringify(theirs)).not.toContain('mail');
        expect((await card(id)).following).toMatchObject({
          actions: [{ stepKey: 'act' }, { stepKey: 'tell' }],
          elsewhere: 0,
        });
        // What they cannot see does not change what they have read, nor does a gate's new name.
        await publish(operation('mail.send', V2), otherGateId);
        expect((await card(id, decider)).cardDigest).toBe(theirs.cardDigest);
        await publish(operation('mail.send'), otherGateId);
        const rename = (name: string) =>
          raw(
            `update objects set properties = jsonb_set(properties, '{name}', to_jsonb($3::text))
              where workspace_id = $1 and id = $2`,
            [workspaceId, gateId, name],
          );
        await rename('certificates (new)');
        const renamed = await card(id, decider);
        await rename('certificates');
        expect(renamed.following?.actions[0]?.gatekeeperName).toBe('certificates (new)');
        expect(renamed.cardDigest).toBe(theirs.cardDigest);
        // That there is one more of them does.
        await call('pause_goal', { goalRunId });
        await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: {
              steps: [
                ask({ approver: { kind: 'gate', gatekeeperId: gateId } }),
                act(asks, { dependsOn: ['go'] }),
                act('mail.send', { key: 'tell', dependsOn: ['go'] }, otherGateId),
                act('mail.send', { key: 'again', dependsOn: ['tell'] }, otherGateId),
              ],
            } as GoalPlan,
          }),
        );
        const more = await card(id, decider);
        expect(more.following).toEqual({ ...theirs.following, elsewhere: 2 });
        expect(more.cardDigest).not.toBe(theirs.cardDigest);
      });

      it('of a requester who is not active any more none would start', async () => {
        const goalRunId = await confirmed([ask(), act(runs, { dependsOn: ['go'] })]);
        const id = await asked(goalRunId);
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          requesterId,
        ]);
        expect((await card(id, ownerId)).following?.actions).toMatchObject([
          { stepKey: 'act', params: { host: 'web-1' }, asks: 'would_not_start' },
        ]);
      });

      it('a revision that adds one behind a checkpoint it keeps is on the card', async () => {
        const goalRunId = await confirmed([ask(), act(asks, { dependsOn: ['go'] })]);
        const id = await asked(goalRunId);
        const read = await card(id);
        await call('pause_goal', { goalRunId });
        await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: {
              steps: [
                ask(),
                act(asks, { dependsOn: ['go'] }),
                act(runs, { key: 'check', dependsOn: ['go'] }),
              ],
            } as GoalPlan,
          }),
        );
        const now = await card(id);
        expect(now.following?.actions.map((action) => action.stepKey)).toEqual(['act', 'check']);
        expect(now.cardDigest).not.toBe(read.cardDigest);
      });
    });

    describe('in the conversation its goal came from (§8.4)', () => {
      it('the requester hears there of an action the platform asked for, and of what became of it', async () => {
        const origin = await as(requesterId, async (client) => {
          const chat = await newChat(client, workspaceId, requesterId, {});
          const turn = await startActivity(client, workspaceId, {
            kind: 'agent_turn',
            chatId: chat.id,
            principalId: requesterId,
          });
          return { chatId: chat.id, turnId: turn.id };
        });
        const { goalRunId } = await propose([act(asks)], { turnId: origin.turnId });
        await call('confirm_goal', { goalRunId, revision: 1 });
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        // The one they used last is not where it came from.
        const newer = await as(requesterId, (client) =>
          newChat(client, workspaceId, requesterId, {}),
        );
        const kinds = (chatId: string) =>
          raw<{ kind: string }>(
            `select content->>'kind' as kind from chat_messages
              where workspace_id = $1 and chat_id = $2 and content->>'actionRequestId' = $3
              order by sequence`,
            [workspaceId, chatId, request?.id],
          ).then((rows) => rows.map((row) => row.kind));

        const consumers = new Map<
          string,
          Parameters<Parameters<typeof registerActionRequestConsumers>[0]['subscribe']>[1]
        >();
        registerActionRequestConsumers(
          {
            subscribe: (eventType, consumer) => {
              consumers.set(eventType, consumer as never);
              return () => consumers.delete(eventType);
            },
          },
          { pool },
        );
        const deliver = async (eventType: string) => {
          const [event] = await raw<{ id: string; payload: Record<string, unknown> }>(
            `select id, payload from outbox
              where workspace_id = $1 and event_type = $2 and payload->>'actionRequestId' = $3
              order by id desc limit 1`,
            [workspaceId, eventType, request?.id],
          );
          if (!event) throw new Error(`no ${eventType}`);
          await consumers.get(eventType)?.(event.payload as never, {
            outboxId: event.id,
            workspaceId,
          });
        };
        // Of a request nobody was told of while it waited, too: the update finds its own way.
        await call('reject', { actionRequestId: request?.id, reason: 'not today' }, ownerId);
        await deliver('ActionRequestUpdated');
        expect(await kinds(origin.chatId)).toEqual(['system.action_update']);
        await deliver('ActionRequestPending');
        expect(await kinds(origin.chatId)).toEqual([
          'system.action_update',
          'system.action_pending',
        ]);
        expect(await kinds(newer.id)).toEqual([]);

        const mine = await call<{ items: MyActionRequestWire[] }>('list_my_action_requests', {
          actionRequestId: request?.id,
        });
        expect(mine.items[0]?.chat?.id).toBe(origin.chatId);
      });
    });
  },
);
