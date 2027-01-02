import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type MyActionRequestWire, type Role, getCapability } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { computeActionRequestHolders } from '../../governance/approval/routing.js';
import { recordActionRequestInDoubt } from '../../governance/approval/service.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/my-action-requests.integration.test: DB-gated (auto-skip without
 * DATABASE_URL) coverage of `list_my_action_requests` (C-017) through `dispatchCapability`:
 *
 *   - whose rows: `on_behalf_of` = the caller and nothing else — a member holding a grant on the
 *     gate, an operator holding one and the workspace owner each read their own only, while the
 *     same grant does show others' rows to whoever `list_action_requests` is for;
 *   - what a row carries: exactly the wire's own fields, no value from `params`;
 *   - who could decide it, counted by role — no account that cannot sign in; the decision, the end
 *     and an unknown outcome; the conversation and the scheduled task it came from.
 *
 * Rows are seeded directly, as approval-history.integration.test.ts does and for its reason.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const ACTION = 'mine.test.action';
/** In every seeded request's `params` and target: read back anywhere, a value of them leaked. */
const PARAM_MARKER = 'param-value-9f31';

interface Page {
  readonly items: readonly MyActionRequestWire[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

describe.runIf(DATABASE_URL !== undefined)(
  'C-017 list_my_action_requests (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const gatekeeperId = randomUUID();
    const otherGateId = randomUUID();
    const people = {
      owner: randomUUID(),
      member: randomUUID(),
      colleague: randomUUID(),
      operator: randomUUID(),
      operatorElsewhere: randomUUID(),
      auditor: randomUUID(),
      serviceOwner: randomUUID(),
      disabledOwner: randomUUID(),
    };

    /** As the login role, with triggers and foreign keys off: a seed writes only what is read. */
    function seed<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(
        pool,
        { workspaceId, principalId: people.owner },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          return fn(client);
        },
        { skipRoleSwitch: true },
      );
    }

    function caller(principalId: string, role: Role): ResolvedCaller {
      return {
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
      };
    }

    async function mine(
      principalId: string,
      role: Role,
      params: Record<string, unknown> = {},
    ): Promise<Page> {
      const result = await dispatchCapability(
        { pool },
        caller(principalId, role),
        'list_my_action_requests',
        params,
      );
      // The wire contract holds for what was really read, unknown keys refused.
      getCapability('list_my_action_requests')?.resultSchema?.parse(result);
      return result as Page;
    }

    function seedRequest(input: {
      readonly onBehalfOf: string;
      readonly gate?: string;
      readonly status?: string;
      readonly requestedAt?: string;
      readonly workerRunId?: string;
      readonly stepRunId?: string;
      readonly requesterCanApprove?: boolean;
      readonly failedAt?: string;
      readonly failureKind?: string;
    }): Promise<string> {
      const id = randomUUID();
      const gate = input.gate ?? gatekeeperId;
      return seed(async (client) => {
        await client.query(
          `insert into action_requests
             (workspace_id, id, status, gatekeeper_id, action_kind, resource_scope, blast_radius,
              policy_decision, await_decision, on_behalf_of, parent_worker_run_id, actor_runtime,
              requester_can_approve, params, target, requested_at, step_run_id, failed_at,
              failure_kind)
           values ($1, $2, $3, $4::uuid, $5, $4::text, 'medium', $15, false, $6, $7,
                   'pi', $8, $9, $10, coalesce($11::timestamptz, now()), $12,
                   $13, $14)`,
          [
            workspaceId,
            id,
            input.status ?? 'pending_approval',
            gate,
            ACTION,
            input.onBehalfOf,
            input.workerRunId ?? null,
            input.requesterCanApprove ?? true,
            { service: PARAM_MARKER },
            { type: 'Service', params: ['service'], identity: [PARAM_MARKER] },
            input.requestedAt ?? null,
            input.stepRunId ?? null,
            input.failedAt ?? null,
            input.failureKind ?? null,
            // A row nobody approved starts only where policy let it (the table's own CHECK).
            input.status === 'executing' || input.status === 'failed'
              ? 'allow'
              : 'require_approval',
          ],
        );
        return id;
      });
    }

    async function seedChat(
      ownerId: string,
      title: string | null,
      input: { readonly visibility?: string; readonly agentKind?: string } = {},
    ): Promise<{ readonly chatId: string; readonly turnId: string }> {
      const chatId = randomUUID();
      const turnId = randomUUID();
      await seed(async (client) => {
        await client.query(
          `insert into chats (workspace_id, id, owner_principal_id, title, visibility, agent_kind)
           values ($1, $2, $3, $4, $5, $6)`,
          [
            workspaceId,
            chatId,
            ownerId,
            title,
            input.visibility ?? 'private',
            input.agentKind ?? 'entry',
          ],
        );
        await client.query(
          `insert into activities (workspace_id, id, kind, status, started_by, chat_id)
           values ($1, $2, 'agent_turn', 'completed', $3, $4)`,
          [workspaceId, turnId, ownerId, chatId],
        );
      });
      return { chatId, turnId };
    }

    /** A Task run for `onBehalfOf` and the WorkerRun that raises the request. */
    async function seedWorkerRun(input: {
      readonly onBehalfOf: string;
      readonly turnId?: string;
      readonly goal?: { readonly goalRunId: string; readonly stepRunId: string };
    }): Promise<string> {
      return seed(async (client) => {
        const taskId = randomUUID();
        const runId = randomUUID();
        await client.query(
          `insert into tasks (workspace_id, id, status, on_behalf_of, worker_definition_id,
                              worker_definition_version, created_by_activity_id, goal_run_id,
                              step_run_id, plan_revision)
           values ($1, $2, 'running', $3, $4, 1, $5, $6, $7, $8)`,
          [
            workspaceId,
            taskId,
            input.onBehalfOf,
            randomUUID(),
            input.turnId ?? null,
            input.goal?.goalRunId ?? null,
            input.goal?.stepRunId ?? null,
            input.goal ? 1 : null,
          ],
        );
        await client.query(
          `insert into worker_runs (workspace_id, id, status, task_id) values ($1, $2, 'running', $3)`,
          [workspaceId, runId, taskId],
        );
        return runId;
      });
    }

    const byId = (page: Page, id: string) => page.items.find((item) => item.id === id);

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await seed(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'my-action-requests-test',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, disabled_at)
           values ($1, $2, 'human', 'owner', 'owner', null),
                  ($1, $3, 'human', 'member', 'member', null),
                  ($1, $4, 'human', 'member', 'colleague', null),
                  ($1, $5, 'human', 'operator', 'operator', null),
                  ($1, $6, 'human', 'operator', 'operator-elsewhere', null),
                  ($1, $7, 'human', 'auditor', 'auditor', null),
                  ($1, $8, 'service', 'owner', 'service-owner', null),
                  ($1, $9, 'human', 'owner', 'disabled-owner', now())`,
          [
            workspaceId,
            people.owner,
            people.member,
            people.colleague,
            people.operator,
            people.operatorElsewhere,
            people.auditor,
            people.serviceOwner,
            people.disabledOwner,
          ],
        );
        // The member may use the gate (so their agent can): a grant that shows an approver other
        // people's requests on it, and must show a member none.
        for (const [principalId, gate] of [
          [people.member, gatekeeperId],
          [people.operator, gatekeeperId],
          [people.operatorElsewhere, otherGateId],
        ]) {
          await client.query(
            `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
             values ($1, $2, 'gatekeeper', $3, $4)`,
            [workspaceId, principalId, gate, people.owner],
          );
        }
      });
    });

    afterAll(async () => {
      await pool.end();
    });

    it('shows each person their own requests only — a grant on the gate and the owner role add none', async () => {
      const requests = {
        member: await seedRequest({ onBehalfOf: people.member }),
        colleague: await seedRequest({ onBehalfOf: people.colleague }),
        operator: await seedRequest({ onBehalfOf: people.operator }),
        owner: await seedRequest({ onBehalfOf: people.owner }),
      };
      const own = async (principalId: string, role: Role) =>
        (await mine(principalId, role)).items.map((item) => item.id);

      expect(await own(people.member, 'member')).toEqual([requests.member]);
      expect(await own(people.colleague, 'member')).toEqual([requests.colleague]);
      expect(await own(people.operator, 'operator')).toEqual([requests.operator]);
      expect(await own(people.owner, 'owner')).toEqual([requests.owner]);
      expect(await own(people.operatorElsewhere, 'operator')).toEqual([]);

      // By id too: one of their own alone, and of anyone else's the same nothing as of no request.
      const byId = async (principalId: string, role: Role, actionRequestId: string) =>
        (await mine(principalId, role, { actionRequestId })).items.map((item) => item.id);
      const second = await seedRequest({ onBehalfOf: people.member });
      expect(await byId(people.member, 'member', requests.member)).toEqual([requests.member]);
      for (const [principalId, role] of [
        [people.colleague, 'member'],
        [people.operator, 'operator'],
        [people.owner, 'owner'],
      ] as const) {
        expect(await byId(principalId, role, requests.member)).toEqual([]);
      }
      expect(await byId(people.member, 'member', randomUUID())).toEqual([]);

      // The rows are there to be seen by whoever decides them: the operator's grant — the member
      // holds the same one — shows all five on the approver's list.
      const queue = (await dispatchCapability(
        { pool },
        caller(people.operator, 'operator'),
        'list_action_requests',
        {},
      )) as { items: { id: string }[] };
      expect(queue.items.map((item) => item.id).sort()).toEqual(
        [...Object.values(requests), second].sort(),
      );
    });

    it('opens nothing else: the approver’s reads still refuse a member, and an auditor has no list', async () => {
      const own = await seedRequest({ onBehalfOf: people.member });
      const member = caller(people.member, 'member');
      for (const [name, params] of [
        ['list_action_requests', {}],
        ['list_pending', {}],
        ['get_action', { actionRequestId: own }],
      ] as const) {
        await expect(dispatchCapability({ pool }, member, name, params)).rejects.toMatchObject({
          name: 'ForbiddenError',
        });
      }
      await expect(mine(people.auditor, 'auditor')).rejects.toMatchObject({
        name: 'ForbiddenError',
      });
      // No parameter names another person: an attempt is refused, not ignored.
      await expect(
        mine(people.member, 'member', { onBehalfOf: people.colleague }),
      ).rejects.toThrow();
    });

    it('carries the wire’s own fields and no value from the parameters or the target', async () => {
      const id = await seedRequest({ onBehalfOf: people.member });
      const page = await mine(people.member, 'member');
      expect(Object.keys(byId(page, id) ?? {}).sort()).toEqual([
        'actionKindTag',
        'blastRadius',
        'chat',
        'decidedAt',
        'decidedBy',
        'deciders',
        'decisionReason',
        'executedAt',
        'failedAt',
        'failureKind',
        'gatekeeperId',
        'id',
        'outcomeInDoubt',
        'queuedBehind',
        'requestedAt',
        'status',
      ]);
      expect(JSON.stringify(page)).not.toContain(PARAM_MARKER);
    });

    it('counts who could decide a waiting request: active people, by role, the requester apart', async () => {
      const waiting = await seedRequest({ onBehalfOf: people.member });
      const elsewhere = await seedRequest({ onBehalfOf: people.member, gate: randomUUID() });
      const done = await seedRequest({ onBehalfOf: people.member, status: 'expired' });
      const page = await mine(people.member, 'member');
      // Not counted: the disabled owner, the service owner, the operator granted another gate, and
      // the member themself, whose grant lets their agent use the gate and decides nothing.
      expect(byId(page, waiting)?.deciders).toEqual({
        owners: 1,
        operators: 1,
        requesterMayDecide: false,
      });
      expect(byId(page, elsewhere)?.deciders).toEqual({
        owners: 1,
        operators: 0,
        requesterMayDecide: false,
      });
      expect(byId(page, done)?.deciders).toBeNull();

      const allowed = await seedRequest({ onBehalfOf: people.owner });
      const refused = await seedRequest({ onBehalfOf: people.owner, requesterCanApprove: false });
      const owners = await mine(people.owner, 'owner');
      expect(byId(owners, allowed)?.deciders).toEqual({
        owners: 0,
        operators: 1,
        requesterMayDecide: true,
      });
      expect(byId(owners, refused)?.deciders).toEqual({
        owners: 0,
        operators: 1,
        requesterMayDecide: false,
      });
    });

    it('leaves out an account the platform disabled, in the counts and in who is told', async () => {
      const gate = randomUUID();
      const accounts = {
        owner: { principalId: randomUUID(), userId: randomUUID(), role: 'owner' },
        operator: { principalId: randomUUID(), userId: randomUUID(), role: 'operator' },
      };
      const adminId = randomUUID();
      await seed(async (client) => {
        for (const [userId, platformRole] of [
          [accounts.owner.userId, 'user'],
          [accounts.operator.userId, 'user'],
          [adminId, 'admin'],
        ]) {
          await client.query(
            'insert into users (id, login, display_name, platform_role) values ($1, $2, $2, $3)',
            [userId, `mine-${userId}`, platformRole],
          );
        }
        for (const { principalId, userId, role } of Object.values(accounts)) {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name, user_id)
             values ($1, $2, 'human', $3, $3, $4)`,
            [workspaceId, principalId, role, userId],
          );
        }
        await client.query(
          `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
           values ($1, $2, 'gatekeeper', $3, $4)`,
          [workspaceId, accounts.operator.principalId, gate, people.owner],
        );
      });
      const id = await seedRequest({ onBehalfOf: people.member, gate });
      const deciders = async () => byId(await mine(people.member, 'member'), id)?.deciders;
      const told = () =>
        withWorkspace(pool, { workspaceId, principalId: people.owner }, (client) =>
          computeActionRequestHolders(client, workspaceId, {
            actionKind: ACTION,
            resourceScope: gate,
          }),
        );
      const { owner, operator } = accounts;
      expect(await deciders()).toMatchObject({ owners: 2, operators: 1 });
      expect(await told()).toEqual(
        expect.arrayContaining([owner.principalId, operator.principalId]),
      );

      // The platform's own switch: the memberships stay, neither can sign in.
      for (const { userId } of [owner, operator]) {
        await dispatchCapability(
          { pool },
          {
            channel: 'platform',
            user: {
              id: adminId,
              login: 'mine-admin',
              displayName: 'mine-admin',
              platformRole: 'admin',
              mustChangePassword: false,
              consoleSessionId: randomUUID(),
            },
          },
          'set_user_status',
          { userId, status: 'disabled' },
        );
      }
      expect(await deciders()).toMatchObject({ owners: 1, operators: 0 });
      const stillTold = await told();
      expect(stillTold).toContain(people.owner);
      expect(stillTold).not.toContain(owner.principalId);
      expect(stillTold).not.toContain(operator.principalId);
    });

    it('says who decided, when and why once someone has', async () => {
      const id = await seedRequest({ onBehalfOf: people.member });
      await dispatchCapability({ pool }, caller(people.owner, 'owner'), 'reject', {
        actionRequestId: id,
        reason: 'not during the change freeze',
      });
      const row = byId(await mine(people.member, 'member'), id);
      expect(row).toMatchObject({
        status: 'rejected',
        decidedBy: people.owner,
        decisionReason: 'not during the change freeze',
        deciders: null,
      });
      const decision = await seed((client) =>
        client.query<{ decided_at: Date }>(
          `select d.created_at as decided_at from decisions d
             join action_requests a
               on a.workspace_id = d.workspace_id and a.approval_decision_id = d.id
            where a.workspace_id = $1 and a.id = $2`,
          [workspaceId, id],
        ),
      );
      expect(row?.decidedAt).toBe(decision.rows[0]?.decided_at.toISOString());
    });

    it('says when and how one failed, and since when an outcome is unknown, without the audited reason', async () => {
      const failed = await seedRequest({
        onBehalfOf: people.member,
        status: 'failed',
        failedAt: '2026-03-01T01:02:03.000Z',
        failureKind: 'refused',
      });
      const running = await seedRequest({ onBehalfOf: people.member, status: 'executing' });
      const silent = await seedRequest({ onBehalfOf: people.member, status: 'executing' });
      await withWorkspace(pool, { workspaceId, principalId: people.owner }, (client) =>
        recordActionRequestInDoubt(client, workspaceId, silent, { reason: 'no answer in time' }),
      );
      const page = await mine(people.member, 'member');
      expect(byId(page, failed)).toMatchObject({
        status: 'failed',
        failedAt: '2026-03-01T01:02:03.000Z',
        failureKind: 'refused',
        executedAt: null,
        outcomeInDoubt: null,
      });
      expect(byId(page, running)?.outcomeInDoubt).toBeNull();
      const audited = await seed((client) =>
        client.query<{ created_at: Date }>(
          `select created_at from audit_records
            where workspace_id = $1 and resource_id = $2
              and action = 'action_request.outcome_in_doubt'`,
          [workspaceId, silent],
        ),
      );
      expect(byId(page, silent)?.outcomeInDoubt).toEqual({
        since: audited.rows[0]?.created_at.toISOString(),
      });
      expect(JSON.stringify(page)).not.toContain('no answer in time');
    });

    it('says an approved request is held back by another, without saying which', async () => {
      const gate = randomUUID();
      const ahead = await seedRequest({
        onBehalfOf: people.colleague,
        gate,
        requestedAt: '2026-01-01T00:00:00Z',
      });
      const held = await seedRequest({ onBehalfOf: people.member, gate, status: 'auto_approved' });
      const page = await mine(people.member, 'member');
      expect(byId(page, held)?.queuedBehind).toMatchObject({ status: 'pending_approval' });
      expect(JSON.stringify(page)).not.toContain(ahead);
    });

    it('names the conversation it came from — the Turn’s, else the goal’s, only the person’s own — and the scheduled task', async () => {
      const asked = await seedChat(people.member, 'Restart the report service');
      const proposed = await seedChat(people.member, null);
      const scheduled = await seedChat(people.member, 'Nightly check');
      const shared = await seedChat(people.colleague, 'Shared by a colleague', {
        visibility: 'workspace',
      });
      const adminAgent = await seedChat(people.member, 'Admin agent', { agentKind: 'admin_agent' });
      const goal = { goalRunId: randomUUID(), stepRunId: randomUUID() };
      const scheduledGoal = { goalRunId: randomUUID(), stepRunId: randomUUID() };
      const trigger = { id: randomUUID(), runId: randomUUID() };
      await seed(async (client) => {
        await client.query(
          `insert into triggers (workspace_id, id, chat_id, created_by, status, revision, next_run_at)
           values ($1, $2, $3, $4, 'active', 1, now())`,
          [workspaceId, trigger.id, scheduled.chatId, people.member],
        );
        await client.query(
          `insert into trigger_revisions
             (workspace_id, trigger_id, revision, status, author, name, schedule_kind,
              cron_expression, timezone, action_kind, prompt_text, read_only, budget_max_tokens,
              budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds,
              pause_after_failures, decided_at)
           values ($1, $2, 1, 'confirmed', 'person', 'Night check', 'cron', '0 3 * * *', 'UTC',
                   'prompt', 'check the night', true, 1000, 1, 0, 60, 3, now())`,
          [workspaceId, trigger.id],
        );
        await client.query(
          `insert into goal_runs
             (workspace_id, id, on_behalf_of, statement, originated_in_turn_id, trigger_id,
              trigger_run_id, budget_max_tokens, budget_max_steps, budget_max_revisions,
              budget_max_wall_clock_seconds)
           values ($1, $2, $4, 'Keep the report service up', $5, null, null, 1, 1, 1, 1),
                  ($1, $3, $4, 'Keep the report service up', null, $6, $7, 1, 1, 1, 1)`,
          [
            workspaceId,
            goal.goalRunId,
            scheduledGoal.goalRunId,
            people.member,
            proposed.turnId,
            trigger.id,
            trigger.runId,
          ],
        );
        for (const { goalRunId, stepRunId } of [goal, scheduledGoal]) {
          await client.query(
            `insert into step_runs (workspace_id, id, goal_run_id, step_key, introduced_in_revision)
             values ($1, $2, $3, 'restart', 1)`,
            [workspaceId, stepRunId, goalRunId],
          );
        }
      });
      const requestOf = async (run: Parameters<typeof seedWorkerRun>[0]) =>
        seedRequest({
          onBehalfOf: people.member,
          workerRunId: await seedWorkerRun(run),
          stepRunId: run.goal?.stepRunId,
        });
      const member = people.member;
      const ids = {
        asked: await requestOf({ onBehalfOf: member, turnId: asked.turnId }),
        goal: await requestOf({ onBehalfOf: member, goal }),
        scheduled: await requestOf({ onBehalfOf: member, goal: scheduledGoal }),
        shared: await requestOf({ onBehalfOf: member, turnId: shared.turnId }),
        adminAgent: await requestOf({ onBehalfOf: member, turnId: adminAgent.turnId }),
        none: await requestOf({ onBehalfOf: member }),
        // GO19b: the platform's own, for an operation step — no Worker stands between it and the goal.
        goalAction: await seedRequest({ onBehalfOf: member, stepRunId: goal.stepRunId }),
        scheduledAction: await seedRequest({
          onBehalfOf: member,
          stepRunId: scheduledGoal.stepRunId,
        }),
      };
      const page = await mine(member, 'member');
      const chatOf = (id: string) => byId(page, id)?.chat;
      expect(chatOf(ids.asked)).toEqual({
        id: asked.chatId,
        title: 'Restart the report service',
      });
      expect(chatOf(ids.goal)).toEqual({ id: proposed.chatId, title: null });
      expect(chatOf(ids.scheduled)).toEqual({ id: scheduled.chatId, title: 'Nightly check' });
      expect(chatOf(ids.shared)).toBeNull();
      expect(chatOf(ids.adminAgent)).toBeNull();
      expect(chatOf(ids.none)).toBeNull();
      expect(chatOf(ids.goalAction)).toEqual({ id: proposed.chatId, title: null });
      expect(chatOf(ids.scheduledAction)).toEqual({ id: scheduled.chatId, title: 'Nightly check' });
      expect(byId(page, ids.goal)?.fromGoalStep).toEqual({
        goalRunId: goal.goalRunId,
        statement: 'Keep the report service up',
        statementTruncated: false,
        stepKey: 'restart',
      });
      expect(byId(page, ids.scheduled)?.fromTrigger).toEqual({
        triggerId: trigger.id,
        triggerName: 'Night check',
        triggerRunId: trigger.runId,
        chatId: scheduled.chatId,
      });
      expect(byId(page, ids.goal)).not.toHaveProperty('fromTrigger');
    });

    it('pages newest first, narrows by status, and says when a limit was cut', async () => {
      const person = people.operatorElsewhere;
      const at = (minute: number) => `2026-02-01T00:0${minute}:00Z`;
      const first = await seedRequest({ onBehalfOf: person, requestedAt: at(1) });
      const second = await seedRequest({
        onBehalfOf: person,
        requestedAt: at(2),
        status: 'expired',
      });
      const third = await seedRequest({ onBehalfOf: person, requestedAt: at(3) });

      const page = await mine(person, 'operator', { limit: 2 });
      expect(page.items.map((item) => item.id)).toEqual([third, second]);
      const rest = await mine(person, 'operator', { limit: 2, cursor: page.nextCursor });
      expect(rest.items.map((item) => item.id)).toEqual([first]);
      expect(rest.nextCursor).toBeUndefined();

      const pending = await mine(person, 'operator', { status: 'pending_approval' });
      expect(pending.items.map((item) => item.id)).toEqual([third, first]);
      const both = await mine(person, 'operator', { status: ['expired', 'rejected'] });
      expect(both.items.map((item) => item.id)).toEqual([second]);
      expect((await mine(person, 'operator', { limit: 5000 })).truncated).toBe(true);
    });
  },
);
