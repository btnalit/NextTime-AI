import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalPlan, Operation, OutputSchema, ProcedureStep, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSupervisorClientPort,
} from '../../adapters/supervisor-client/index.js';
import {
  markActionRequestExecuted,
  startActionRequestExecution,
} from '../../governance/approval/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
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
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { listNotifications, registerTriggerUpdatedConsumer } from '../linkage/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import { completeTaskWithResult } from '../task/index.js';
import { fireDueTrigger } from '../trigger/index.js';
import {
  type PinnedOperation,
  getProcedure,
  procedureDraftDigest,
  proposeProcedure,
  proposeWorkerDefinition,
  publishWorkerDefinition,
} from '../worker/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19b-3
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §9.10, §11): a goal made from a Procedure with
 * operation and approval steps.
 *
 *   - Publishing a Procedure records which definition each operation step calls — once, beside the
 *     content and not in it.
 *   - I-G13: a goal made from that version calls that definition. Once another is published, the plan
 *     is refused — when proposed, when confirmed, when a scheduled task is made or resumed, and when
 *     one comes due, whose creator is told — until the Procedure has a new version.
 *   - No scheduled task that only reads runs one.
 *
 * What a Procedure expands to step by step is `goal/from-procedure-steps.test.ts`'s; how the goal runs
 * its operation steps, `goal-step-operation-runs.integration.test.ts`'s.
 */
const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };
const SITE: OutputSchema = {
  type: 'object',
  properties: { site: { type: 'string', minLength: 1 } },
  required: ['site'],
};
const HOSTS: OutputSchema = { type: 'object', properties: { host: { type: 'string' } } };

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

const REPUBLISH =
  'is no longer published in the definition this version of the Procedure was published with — publish a new version of the Procedure to call the one published now';

function operation(name: string, overrides: Partial<Operation> = {}): Operation {
  return {
    name,
    binding: { kind: 'http', method: 'POST', path: `/${name}` },
    params_schema: {
      type: 'object',
      properties: { host: { type: 'string' }, site: { type: 'string' } },
    },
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

type TriggerUpdatedEvent = Extract<DomainEvent, { type: 'TriggerUpdated' }>;

const supervisor: TaskSupervisorClientPort = {
  spawn: async (input: TaskSpawnInput) => ({
    containerId: `container-${input.workerRunId}`,
    ip: '198.51.100.31',
  }),
  terminate: async () => true,
  status: async () => undefined,
};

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

describe.runIf(DATABASE_URL !== undefined)(
  'a goal from a Procedure with operation and approval steps — GO19b-3 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let gatekeeperId: string;
    let worker: { definitionId: string; version: number };
    let keptSettings: PlatformSettings;
    /** An execute-class Operation of the test's own, published. */
    let replace: string;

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

    const caller = (principalId: string, role: Role): ResolvedCaller => ({
      channel: 'human',
      principal: { workspaceId, id: principalId, kind: 'human', role, displayName: null },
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
    /** As the workspace's owner, who asks for every goal here. */
    const call = async <T = unknown>(name: string, params: Record<string, unknown>) =>
      (await dispatchCapability({ pool }, caller(ownerId, 'owner'), name, params)) as T;
    /** The problems `call` is refused with (400 `invalid_params`). */
    async function problemsOf(name: string, params: Record<string, unknown>) {
      const mapped = await refusal(call(name, params));
      expect(mapped).toMatchObject({ status: 400, code: 'invalid_params' });
      return (mapped.details as { problems: string[] }).problems;
    }

    const activity = (client: PoolClient, kind: string) =>
      startActivity(client, workspaceId, { kind, principalId: ownerId });
    async function publish(proposed: Operation): Promise<void> {
      await as(ownerId, async (client) => {
        await proposeOperation(client, workspaceId, {
          gatekeeperId,
          operation: proposed,
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: (await activity(client, 'test.manifest')).id,
        });
        await publishOperation(client, workspaceId, { gatekeeperId, name: proposed.name });
      });
    }
    const live = (name: string) =>
      as(ownerId, async (client) => {
        const found = await getPublishedOperation(client, workspaceId, gatekeeperId, name);
        if (!found) throw new Error(`no published ${name}`);
        return { version: found.version, digest: operationRecordDigest(found) };
      });

    const work = (fields: Record<string, unknown> = {}) =>
      ({ kind: 'worker', ...worker, ...fields }) as ProcedureStep;
    const act = (fields: Record<string, unknown> = {}) =>
      ({
        kind: 'operation',
        gatekeeperId,
        operationName: replace,
        params: { host: 'web-1' },
        ...fields,
      }) as ProcedureStep;
    const approval: ProcedureStep = { kind: 'approval', description: 'Replace it on this host?' };

    interface Version {
      readonly procedureId: string;
      readonly version: number;
      readonly published: Record<string, unknown>;
      /** Its draft's, which the publisher read. */
      readonly draftDigest: string;
    }
    /** Proposed, then published as the console does — the next version of `procedureId`, if given. */
    async function procedure(
      steps: readonly ProcedureStep[],
      options: { parameters?: OutputSchema; procedureId?: string } = {},
    ): Promise<Version> {
      const draft = await as(ownerId, (client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: `renew-${randomUUID().slice(0, 8)}`,
          description: 'Renew the certificate of a host.',
          steps,
          ...options,
        }),
      );
      expect(draft.pinnedOperations).toBeNull();
      const draftDigest = procedureDraftDigest(draft);
      const published = await call<Record<string, unknown>>('publish_procedure', {
        procedureId: draft.id,
        version: draft.version,
        draftDigest,
        credentialsReviewed: true,
      });
      return { procedureId: draft.id, version: draft.version, published, draftDigest };
    }
    const stored = async ({ procedureId, version }: Version) => {
      const row = await as(ownerId, (client) =>
        getProcedure(client, workspaceId, { procedureId, version }),
      );
      if (!row) throw new Error('no such Procedure version');
      return row;
    };
    /** As published before the definitions were recorded. */
    const forgetPins = ({ procedureId, version }: Version) =>
      raw(
        `update procedures set pinned_operations = null
          where workspace_id = $1 and id = $2 and version = $3`,
        [workspaceId, procedureId, version],
      );
    /** Its row as `list_procedures` answers it. */
    const listed = async (of: Pick<Version, 'procedureId' | 'version'>) => {
      const { items } = await call<{
        items: readonly { id: string; version: number; operations?: unknown }[];
      }>('list_procedures', { limit: 200 });
      const item = items.find(({ id, version }) => id === of.procedureId && version === of.version);
      if (!item) throw new Error('list_procedures does not list it');
      return item;
    };
    const makesGoal = async (of: Version) => {
      const { name } = await stored(of);
      const { items } = await call<{
        items: { procedureId: string; version: number; makesGoal: boolean }[];
      }>('find_procedures', { need: name });
      const item = items.find(
        (found) => found.procedureId === of.procedureId && found.version === of.version,
      );
      if (!item) throw new Error('find_procedures does not list it');
      expect(item).not.toHaveProperty('pinnedOperations');
      return item.makesGoal;
    };

    const proposal = (
      { procedureId, version }: Pick<Version, 'procedureId' | 'version'>,
      parameters?: Record<string, unknown>,
    ) => ({
      // Another each time: the same proposal again is the same run.
      statement: `renew the certificate ${randomUUID().slice(0, 8)}`,
      fromProcedure: { procedureId, version, ...(parameters ? { parameters } : {}) },
      budget: BUDGET,
    });
    const park = (goalRunId: string) =>
      raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
    async function propose(of: Version, parameters?: Record<string, unknown>): Promise<string> {
      const { goalRunId } = await call<{ goalRunId: string }>(
        'propose_goal',
        proposal(of, parameters),
      );
      return goalRunId;
    }
    const planOf = async (goalRunId: string): Promise<GoalPlan> => {
      const [row] = await raw<{ plan: GoalPlan }>(
        'select plan from plan_revisions where workspace_id = $1 and goal_run_id = $2 and revision = 1',
        [workspaceId, goalRunId],
      );
      if (!row) throw new Error('no revision 1');
      return row.plan;
    };
    async function advance(goalRunId: string) {
      await advanceGoalRun(
        { pool, taskRuntime: { pool, privateKey, supervisorClient: supervisor } },
        { workspaceId, goalRunId, requesterId: ownerId },
      );
      const [goal] = await raw<{
        status: string;
        pause_reason: string | null;
        outcome: string | null;
      }>(
        'select status, pause_reason, outcome from goal_runs where workspace_id = $1 and id = $2',
        [workspaceId, goalRunId],
      );
      await park(goalRunId);
      return goal;
    }
    const requestsOf = (goalRunId: string) =>
      raw<{ id: string; params: unknown; operation_digest: string; actor_runtime: string }>(
        `select a.id, a.params, a.operation_digest, a.actor_runtime from action_requests a
           join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
          where a.workspace_id = $1 and s.goal_run_id = $2`,
        [workspaceId, goalRunId],
      );

    /** What a request's reader is told of the plan its step is in. */
    const plannedOf = async (actionRequestId: string | undefined) => {
      const action = await call<{ fromGoalStep?: { planned?: unknown } }>('get_action', {
        actionRequestId,
      });
      return action.fromGoalStep?.planned;
    };

    const scheduled = (of: Version, fields: Record<string, unknown> = {}) => ({
      name: 'Nightly renewal',
      schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' },
      action: { kind: 'procedure', procedureId: of.procedureId, version: of.version },
      budget: BUDGET,
      ...fields,
    });

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      ({ privateKey } = await generateEphemeralHandleKeyPair());
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19b-from-procedure',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
        await client.query(
          `insert into quotas (workspace_id, key, value, updated_by)
           values ($1, 'task.daily_cost_budget_usd', '10'::jsonb, $2)`,
          [workspaceId, ownerId],
        );
      });
      gatekeeperId = await as(ownerId, async (client) => {
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'certificates',
          transportKind: 'http',
          target: 'example-certificates',
          endpoint: 'http://127.0.0.1:9',
          activityId: (await activity(client, 'test.connection')).id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });
      await raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $2)`,
        [workspaceId, ownerId, gatekeeperId],
      );
      worker = await as(ownerId, async (client) => {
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
      // One global row on the shared test database: put back after.
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
      await withAdminClient(pool, (client) =>
        updatePlatformSettings(
          client,
          { triggersEnabled: true, triggerActiveLimitPerPerson: 100 },
          null,
        ),
      );
    });

    beforeEach(async () => {
      replace = `cert.replace-${randomUUID().slice(0, 8)}`;
      await publish(operation(replace));
    });

    afterAll(async () => {
      await withAdminClient(pool, (client) =>
        updatePlatformSettings(
          client,
          {
            triggersEnabled: keptSettings.triggersEnabled,
            triggerActiveLimitPerPerson: keptSettings.triggerActiveLimitPerPerson,
          },
          null,
        ),
      );
      // Nothing of this file is left for a later file's advancer or timer.
      await raw(
        `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                paused_by_authority = null, ended_at = now(), next_tick_at = null
          where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
        [workspaceId],
      );
      await raw(
        `update triggers set status = 'paused', pause_reason = 'requested', paused_by = created_by,
                paused_by_authority = 'creator', next_run_at = null
          where workspace_id = $1 and status = 'active'`,
        [workspaceId],
      );
      await pool.end();
    });

    describe('publishing records the definition each operation step calls (I-G13, worker/0018)', () => {
      it('the one published then, per step, said in the answer — and the digest the reviewer read stands', async () => {
        const other = `${replace}-other`;
        await publish(operation(other));
        await publish(operation(other, V2));
        const made = await procedure([work(), act(), approval, act({ operationName: other })]);
        const first = await live(replace);
        const second = await live(other);
        expect(second.version).toBe(2);
        expect(made.published).toEqual({
          id: made.procedureId,
          version: 1,
          status: 'published',
          operations: [
            { stepIndex: 1, operationVersion: 1 },
            { stepIndex: 3, operationVersion: 2 },
          ],
        });
        const row = await stored(made);
        const pins: PinnedOperation[] = [
          { stepIndex: 1, mode: 'execute', ...first },
          { stepIndex: 3, mode: 'execute', ...second },
        ];
        expect(row.pinnedOperations).toEqual(pins);
        // What it is read with: the versions, and whether each acts — never the digest.
        expect((await listed(made)).operations).toEqual([
          { stepIndex: 1, operationVersion: 1, acts: true },
          { stepIndex: 3, operationVersion: 2, acts: true },
        ]);
        expect(procedureDraftDigest(row)).toBe(made.draftDigest);

        // Another definition since changes nothing of it; the next version has it.
        await publish(operation(replace, V2));
        expect((await stored(made)).pinnedOperations).toEqual(pins);
        const next = await procedure([act()], { procedureId: made.procedureId });
        expect((await stored(next)).pinnedOperations).toEqual([
          { stepIndex: 0, mode: 'execute', ...(await live(replace)) },
        ]);
      });

      it('nothing for a Procedure without such a step', async () => {
        const made = await procedure([work(), approval]);
        expect(made.published).toEqual({
          id: made.procedureId,
          version: 1,
          status: 'published',
        });
        expect((await stored(made)).pinnedOperations).toBeNull();
      });

      it('once: the database refuses another, a later first one, and one on a draft', async () => {
        const made = await procedure([act()]);
        const older = await procedure([act()]);
        await forgetPins(older);
        const pin = (of: Pick<Version, 'procedureId'>, value: string) =>
          admin((client) =>
            client.query(
              'update procedures set pinned_operations = $3::jsonb where workspace_id = $1 and id = $2',
              [workspaceId, of.procedureId, value],
            ),
          );
        await expect(pin(made, '[]')).rejects.toThrow(/immutable once published/);
        await expect(pin(older, '[]')).rejects.toThrow(/immutable once published/);
        const draft = await as(ownerId, (client) =>
          proposeProcedure(client, workspaceId, ownerId, {
            origin: 'human',
            name: 'draft',
            description: '',
            steps: [act()],
          }),
        );
        expect(await listed({ procedureId: draft.id, version: draft.version })).not.toHaveProperty(
          'operations',
        );
        await expect(pin({ procedureId: draft.id }, '[]')).rejects.toThrow(
          /procedures_pinned_operations_published/,
        );
      });
    });

    describe('the goal made from it', () => {
      it('runs to achieved: the Worker, the checkpoint, the action the platform takes, the check', async () => {
        const made = await procedure(
          [
            work({ key: 'scan', outputSchema: HOSTS }),
            approval,
            // It names nothing to wait for: the checkpoint, and the step it takes from (GO19b-4).
            act({
              params: undefined,
              bindings: [
                { to: 'site', from: '$params', path: 'site' },
                { to: 'host', from: 'scan', path: 'host' },
                { to: 'reload.after', from: 'scan', path: 'host' },
              ],
            }),
            { kind: 'verify', description: 'The site answers with the new certificate.' },
          ],
          { parameters: SITE },
        );
        expect(await makesGoal(made)).toBe(true);
        const goalRunId = await propose(made, { site: 'main' });
        const { digest } = await live(replace);
        expect((await planOf(goalRunId)).steps).toMatchObject([
          { key: 'scan' },
          { key: 'step-2', kind: 'approval', approver: { kind: 'requester' } },
          {
            key: 'step-3',
            kind: 'operation',
            operation: { gatekeeperId, name: replace, digest },
            params: { site: 'main' },
            dependsOn: ['step-2', 'scan'],
          },
        ]);
        await call('confirm_goal', { goalRunId, revision: 1 });

        await advance(goalRunId);
        const [run] = await raw<{ task_id: string; run_id: string }>(
          `select t.id as task_id, w.id as run_id from tasks t
             join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
            where t.workspace_id = $1 and t.goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        if (!run) throw new Error('the Worker step has no run');
        await as(ownerId, (client) =>
          completeTaskWithResult(client, workspaceId, ownerId, run.task_id, run.run_id, {
            summary: 'done',
            output: { host: 'web-7' },
          }),
        );
        await advance(goalRunId);
        await advance(goalRunId);
        expect(await requestsOf(goalRunId)).toEqual([]);
        const [asked] = await raw<{ id: string }>(
          'select id from step_approvals where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        );
        const card = await call<{ cardDigest: string }>('get_step_approval', {
          stepApprovalId: asked?.id,
        });
        await call('decide_step_approval', {
          stepApprovalId: asked?.id,
          decision: 'approve',
          cardDigest: card.cardDigest,
        });
        await advance(goalRunId);
        await advance(goalRunId);
        const [request, ...more] = await requestsOf(goalRunId);
        expect(more).toEqual([]);
        expect(request).toMatchObject({
          actor_runtime: 'platform',
          operation_digest: digest,
          params: { site: 'main', host: 'web-7', reload: { after: 'web-7' } },
        });
        // Whoever decides the action reads when its plan was confirmed, and what that could not show:
        // the host the Worker found, not the site it was proposed with (§14).
        const { confirmedAt } = await call<{ confirmedAt: string | null }>('get_goal', {
          goalRunId,
        });
        expect(confirmedAt).not.toBeNull();
        // A value put inside a param is told as that param, which is what the card lists.
        const settledSince = ['host', 'reload'];
        expect(await plannedOf(request?.id)).toEqual({ confirmedAt, settledSince });
        await as(ownerId, (client) =>
          startActionRequestExecution(client, workspaceId, request?.id as string),
        );
        await as(ownerId, (client) =>
          markActionRequestExecuted(client, workspaceId, request?.id as string),
        );
        expect(await advance(goalRunId)).toMatchObject({ status: 'verifying' });
        await advance(goalRunId);
        await call('confirm_goal_acceptance', { goalRunId });
        expect(await advance(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
        });

        // Had the platform adopted that version on its own, nobody would have confirmed it.
        await raw(
          `insert into goal_planning_rounds
             (workspace_id, goal_run_id, based_on_revision, step_run_id, step_attempt,
              failure_category, kind, status, revision, revision_class, settled_at)
           select s.workspace_id, s.goal_run_id, 1, s.id, 1, 'transient', 'autonomous', 'applied', 1,
                  'minor', now()
             from step_runs s where s.workspace_id = $1 and s.goal_run_id = $2 and s.step_key = 'scan'`,
          [workspaceId, goalRunId],
        );
        expect(await plannedOf(request?.id)).toEqual({ confirmedAt: null, settledSince });
      });

      it('says which steps written after a checkpoint do not wait for it, another that does notwithstanding (GO19b-4)', async () => {
        type Hint = { code: string; stepKey?: string; unheldKeys?: string[] };
        const passed = (hints: readonly Hint[]) =>
          hints
            .filter((hint) => hint.code === 'approval_not_waited_for')
            .map((hint) => [hint.stepKey, hint.unheldKeys]);
        const scan = work({ key: 'scan' });
        const go = { ...approval, key: 'go' } as ProcedureStep;
        // What the closed entry let an author write: `apply` names the step it needs, and could not
        // name the checkpoint.
        const args = proposal(
          await procedure([
            scan,
            go,
            work({ key: 'tell' }),
            work({ key: 'apply', dependsOn: ['scan'] }),
          ]),
        );
        // One written before it does not read as if it waited.
        const beside = proposal(
          await procedure([
            scan,
            work({ key: 'aside', dependsOn: ['scan'] }),
            { ...go, dependsOn: ['scan'] } as ProcedureStep,
            work({ key: 'tell' }),
          ]),
        );
        const made: string[] = [];
        const ask = async (input: Record<string, unknown>) => {
          const { goalRunId, hints } = await call<{ goalRunId: string; hints: Hint[] }>(
            'propose_goal',
            input,
          );
          if (!made.includes(goalRunId)) made.push(goalRunId);
          return { goalRunId, hints };
        };
        const first = await ask(args);
        expect(passed(first.hints)).toEqual([['go', ['apply']]]);
        expect(passed((await ask(beside)).hints)).toEqual([]);
        // Asked again, the same run answers the same.
        expect(await ask(args)).toEqual(first);
        const read = async () =>
          (
            await call<{ planRevision: { hints: Hint[] } }>('get_goal', {
              goalRunId: first.goalRunId,
            })
          ).planRevision.hints;
        expect(passed(await read())).toEqual([['go', ['apply']]]);
        // The same steps written out say nothing of their order: one waits, and that is enough.
        const { steps } = await planOf(first.goalRunId);
        const { fromProcedure: _made, ...rest } = args as Record<string, unknown>;
        expect(passed((await ask({ ...rest, plan: { steps } })).hints)).toEqual([]);
        // All after it wait for it, at once or through another: nothing to say.
        const held = proposal(
          await procedure([scan, go, work({ key: 'tell' }), work({ dependsOn: ['tell'] })]),
        );
        expect(passed((await ask(held)).hints)).toEqual([]);
        // A person holds a few proposals at a time: none of these is left.
        expect(made).toHaveLength(4);
        for (const goalRunId of made) await call('reject_goal', { goalRunId, revision: 1 });
      });

      it('of a definition no longer published is refused, proposed or confirmed, until a new version', async () => {
        const made = await procedure([act()]);
        const proposed = await propose(made);
        await publish(operation(replace, V2));
        const problem = `step "step-1": operation: "${replace}" ${REPUBLISH}`;
        expect(await problemsOf('propose_goal', proposal(made))).toEqual([problem]);
        expect(await problemsOf('confirm_goal', { goalRunId: proposed, revision: 1 })).toEqual([
          problem,
        ]);

        const next = await procedure([act()], { procedureId: made.procedureId });
        const goalRunId = await propose(next);
        expect((await planOf(goalRunId)).steps).toMatchObject([
          { operation: { digest: (await live(replace)).digest } },
        ]);
        await call('confirm_goal', { goalRunId, revision: 1 });
        await park(goalRunId);
      });

      it('of an Operation that only looks since is refused for the change, and the next version makes none', async () => {
        const made = await procedure([act()]);
        const looks = { mode: 'observe', binding: { kind: 'http', method: 'GET', path: '/' } };
        await publish(operation(replace, looks as Partial<Operation>));
        expect(await problemsOf('propose_goal', proposal(made))).toEqual([
          `step "step-1": operation: "${replace}" ${REPUBLISH}`,
        ]);
        // Followed by hand it is published all the same: nothing in it speaks of a plan.
        const next = await procedure([work(), act({ params: undefined })], {
          procedureId: made.procedureId,
        });
        expect(await makesGoal(next)).toBe(false);
        expect((await listed(next)).operations).toEqual([
          { stepIndex: 1, operationVersion: 2, acts: false },
        ]);
        expect(await problemsOf('propose_goal', proposal(next))).toEqual([
          expect.stringMatching(/^Procedure step 2 calls ".+", which is observe-class — /),
        ]);
      });

      it('of a version published before that was recorded is refused: a new version has it', async () => {
        const made = await procedure([act()]);
        await forgetPins(made);
        expect(await makesGoal(made)).toBe(false);
        // Not recorded, which is not the same as: nothing could be read (below).
        expect((await listed(made)).operations).toBeNull();
        expect(await problemsOf('propose_goal', proposal(made))).toEqual([
          expect.stringMatching(/does not record which definition .* publish a new version/),
        ]);
      });

      it('of a definition that cannot be read is refused until the Operation is published again, then the Procedure (GO19b-4)', async () => {
        await raw(
          `update objects set properties = jsonb_set(properties, '{binding}', '{"kind":"gone"}')
            where workspace_id = $1 and object_type = 'Operation' and identity_key->>'name' = $2`,
          [workspaceId, replace],
        );
        const byHand = [work(), act({ params: undefined })];
        const made = await procedure(byHand);
        // Apart from a version published before this was recorded, which has nothing at all.
        expect((await stored(made)).pinnedOperations).toEqual([]);
        expect(made.published).toMatchObject({ operations: [] });
        expect((await listed(made)).operations).toEqual([]);
        expect(await makesGoal(made)).toBe(false);
        const unread = [
          expect.stringMatching(
            /since the published one could not be read — publish a corrected definition of the Operation, then a new version of the Procedure$/,
          ),
        ];
        expect(await problemsOf('propose_goal', proposal(made))).toEqual(unread);
        // The Procedure alone is not what is wrong.
        const again = await procedure(byHand, { procedureId: made.procedureId });
        expect(await problemsOf('propose_goal', proposal(again))).toEqual(unread);

        await publish(operation(replace, V2));
        const next = await procedure(byHand, { procedureId: made.procedureId });
        await propose(next);
        // One made before the definition broke: what to do is said the same way.
        await raw(
          `update objects set properties = jsonb_set(properties, '{binding}', '{"kind":"gone"}')
            where workspace_id = $1 and object_type = 'Operation' and identity_key->>'name' = $2`,
          [workspaceId, replace],
        );
        expect(await problemsOf('propose_goal', proposal(next))).toEqual([
          `step "step-2": operation: the published definition of "${replace}" cannot be read — publish a corrected definition of the Operation`,
        ]);
      });
    });

    describe('a scheduled task that runs it (§9.10)', () => {
      it('cannot be read-only', async () => {
        const made = await procedure([work(), act()]);
        expect(await problemsOf('create_trigger', scheduled(made, { readOnly: true }))).toEqual([
          'step "step-2": a read-only run takes no action — leave its operation steps out',
        ]);
        // A checkpoint is no action.
        const asks = await procedure([work(), approval]);
        await call('create_trigger', scheduled(asks, { readOnly: true }));
      });

      it('fails its run once the definition changed, and tells its creator; it is neither made nor resumed so, and a new version runs', async () => {
        const made = await procedure([act()]);
        const trigger = await call<{ id: string; nextRunAt: string; revision: number }>(
          'create_trigger',
          scheduled(made),
        );
        await publish(operation(replace, V2));
        await fireDueTrigger(
          { pool },
          { workspaceId, triggerId: trigger.id, createdBy: ownerId },
          { now: new Date(trigger.nextRunAt) },
        );
        expect(
          await raw(
            `select outcome, failure, goal_run_id from trigger_runs
              where workspace_id = $1 and trigger_id = $2`,
            [workspaceId, trigger.id],
          ),
        ).toEqual([{ outcome: 'failed', failure: 'operation_changed', goal_run_id: null }]);
        expect(
          await raw('select id from goal_runs where workspace_id = $1 and trigger_id = $2', [
            workspaceId,
            trigger.id,
          ]),
        ).toEqual([]);

        // Its creator hears which it was.
        let consumer:
          | ((event: TriggerUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void)
          | undefined;
        registerTriggerUpdatedConsumer(
          {
            subscribe: (_type, given) => {
              consumer = given;
              return () => undefined;
            },
          },
          { pool },
        );
        for (const { id, payload } of await raw<{ id: string; payload: TriggerUpdatedEvent }>(
          `select id, payload from outbox
            where workspace_id = $1 and event_type = 'TriggerUpdated' and payload->>'triggerId' = $2`,
          [workspaceId, trigger.id],
        )) {
          await consumer?.(payload, { outboxId: String(id), workspaceId });
        }
        const { items } = await as(ownerId, (client) =>
          listNotifications(client, workspaceId, ownerId, {}),
        );
        expect(
          items.filter((note) => note.subjectId === trigger.id).map((note) => note.data),
        ).toEqual([{ failure: 'operation_changed' }]);

        const problem = `step "step-1": operation: "${replace}" ${REPUBLISH}`;
        expect(await problemsOf('create_trigger', scheduled(made))).toEqual([problem]);
        await call('pause_trigger', { triggerId: trigger.id });
        expect(await problemsOf('resume_trigger', { triggerId: trigger.id })).toEqual([problem]);

        const next = await procedure([act()], { procedureId: made.procedureId });
        await call('update_trigger', {
          triggerId: trigger.id,
          revision: trigger.revision,
          action: scheduled(next).action,
        });
        await call('resume_trigger', { triggerId: trigger.id });
        const run = await call<{ outcome: string; failure: string | null; goalRunId: string }>(
          'run_trigger_now',
          { triggerId: trigger.id },
        );
        expect(run).toMatchObject({ outcome: 'started', failure: null });
        // Nobody confirmed this run's plan, and the action's approval does not say that somebody did.
        await advance(run.goalRunId);
        const [request] = await requestsOf(run.goalRunId);
        expect(await plannedOf(request?.id)).toEqual({ confirmedAt: null, settledSince: [] });
        await park(run.goalRunId);
      });

      it('says when its requester first accepted a version of the plan with the action in it, and never that a version nobody read was (GO19b-4)', async () => {
        const made = await procedure([
          act({ key: 'kept', dependsOn: [] }),
          act({ key: 'changed', dependsOn: [], params: { host: 'web-2' } }),
        ]);
        const plannedFor = async (goalRunId: string, host: string) => {
          const found = (await requestsOf(goalRunId)).filter(
            ({ params }) => (params as { host: string }).host === host,
          );
          expect(found).toHaveLength(1);
          const planned = (await plannedOf(found[0]?.id)) as { confirmedAt: string | null };
          return planned.confirmedAt;
        };
        const decidedAt = async (goalRunId: string, revision: number) => {
          const [row] = await raw<{ decided_at: Date }>(
            `select decided_at from plan_revisions
              where workspace_id = $1 and goal_run_id = $2 and revision = $3`,
            [workspaceId, goalRunId, revision],
          );
          return row?.decided_at.toISOString();
        };
        /** The requester's own revision: only `changed` is called with another host. */
        const revise = async (goalRunId: string, basedOnRevision: number, host: string) => {
          const plan = await planOf(goalRunId);
          await call('revise_goal', {
            goalRunId,
            basedOnRevision,
            plan: {
              ...plan,
              steps: plan.steps.map((step) =>
                step.key === 'changed' ? { ...step, params: { host } } : step,
              ),
            },
          });
        };

        const trigger = await call<{ id: string }>('create_trigger', scheduled(made));
        const { goalRunId } = await call<{ goalRunId: string }>('run_trigger_now', {
          triggerId: trigger.id,
        });
        await call('pause_trigger', { triggerId: trigger.id });
        await advance(goalRunId);
        expect(await plannedFor(goalRunId, 'web-1')).toBeNull();
        await call('pause_goal', { goalRunId });
        await revise(goalRunId, 1, 'web-3');
        await revise(goalRunId, 2, 'web-4');
        await call('resume_goal', { goalRunId });
        await advance(goalRunId);
        const [second, third] = [await decidedAt(goalRunId, 2), await decidedAt(goalRunId, 3)];
        // One step of it kept through both, one written anew by each, one the first of them took out.
        expect(await plannedFor(goalRunId, 'web-1')).toBe(second);
        expect(await plannedFor(goalRunId, 'web-4')).toBe(third);
        expect(await plannedFor(goalRunId, 'web-2')).toBeNull();

        // Who wrote a version does not matter, only who accepted it: the goal planner's that the
        // requester took is theirs, one the platform took on its own is nobody's.
        const plannersRound = (status: 'proposed' | 'applied', attempt: number) =>
          raw(
            `insert into goal_planning_rounds
               (workspace_id, goal_run_id, based_on_revision, step_run_id, step_attempt,
                failure_category, kind, status, revision, revision_class, settled_at)
             select s.workspace_id, s.goal_run_id, 2, s.id, $4, 'transient', 'autonomous', $3, 3,
                    'minor', now()
               from step_runs s
              where s.workspace_id = $1 and s.goal_run_id = $2 and s.step_key = 'kept'`,
            [workspaceId, goalRunId, status, attempt],
          );
        await plannersRound('proposed', 1);
        expect(await plannedFor(goalRunId, 'web-4')).toBe(third);
        await plannersRound('applied', 2);
        expect(await plannedFor(goalRunId, 'web-4')).toBeNull();
        expect(await plannedFor(goalRunId, 'web-1')).toBe(second);
        await park(goalRunId);

        // A goal somebody confirmed: as of then, whatever was revised since.
        const own = await propose(made);
        await call('confirm_goal', { goalRunId: own, revision: 1 });
        await advance(own);
        await call('pause_goal', { goalRunId: own });
        await revise(own, 1, 'web-5');
        await call('resume_goal', { goalRunId: own });
        await advance(own);
        const { confirmedAt } = await call<{ confirmedAt: string | null }>('get_goal', {
          goalRunId: own,
        });
        expect(confirmedAt).not.toBeNull();
        expect(await plannedFor(own, 'web-1')).toBe(confirmedAt);
        expect(await plannedFor(own, 'web-2')).toBe(confirmedAt);
        expect(await plannedFor(own, 'web-5')).toBe(await decidedAt(own, 2));
        await park(own);
      });

      it('still fails `plan_refused` for anything else the plan is refused for', async () => {
        const made = await procedure([act()]);
        const trigger = await call<{ id: string; nextRunAt: string }>(
          'create_trigger',
          scheduled(made),
        );
        await as(ownerId, (client) =>
          deprecateOperation(client, workspaceId, { gatekeeperId, name: replace }),
        );
        await fireDueTrigger(
          { pool },
          { workspaceId, triggerId: trigger.id, createdBy: ownerId },
          { now: new Date(trigger.nextRunAt) },
        );
        expect(
          await raw(
            'select failure from trigger_runs where workspace_id = $1 and trigger_id = $2',
            [workspaceId, trigger.id],
          ),
        ).toEqual([{ failure: 'plan_refused' }]);
      });

      it('fails `operation_changed` when one definition changed and another Operation is gone (GO19b-4)', async () => {
        const gone = `${replace}-gone`;
        await publish(operation(gone));
        // The one that is gone comes first: which problem is met first does not decide.
        const made = await procedure([act({ operationName: gone }), act()]);
        const trigger = await call<{ id: string; nextRunAt: string }>(
          'create_trigger',
          scheduled(made),
        );
        await publish(operation(replace, V2));
        await as(ownerId, (client) =>
          deprecateOperation(client, workspaceId, { gatekeeperId, name: gone }),
        );
        await fireDueTrigger(
          { pool },
          { workspaceId, triggerId: trigger.id, createdBy: ownerId },
          { now: new Date(trigger.nextRunAt) },
        );
        expect(
          await raw(
            'select failure from trigger_runs where workspace_id = $1 and trigger_id = $2',
            [workspaceId, trigger.id],
          ),
        ).toEqual([{ failure: 'operation_changed' }]);
      });

      it('is not made when the plan would carry a suspected credential, though the Procedure was published (GO19b-4)', async () => {
        // Nothing in it speaks of a plan, so publishing asked its reviewer only.
        const made = await procedure([
          work(),
          { kind: 'approval', description: `Go on with Bearer ${FAKE}?` },
        ]);
        const count = () =>
          raw('select count(*)::int as n from triggers where workspace_id = $1', [workspaceId]);
        const before = await count();
        const refused = await refusal(call('create_trigger', scheduled(made)));
        expect(refused).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(JSON.stringify(refused)).toContain('plan.steps.1.prompt');
        expect(JSON.stringify(refused)).not.toContain(FAKE);
        expect(await count()).toEqual(before);
      });
    });
  },
);
