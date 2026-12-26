import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IllegalTransition } from '@nexttime/shared';
import type { CapabilityScope } from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { grantCapability } from '../capability/index.js';
import { approveActionRequest, rejectActionRequest } from './decide.js';
import {
  expireActionRequest,
  markActionRequestFailed,
  startActionRequestExecution,
} from './execution.js';
import { listPendingForApprover, readApprovalDecisions } from './reads.js';
import { DERIVED_IDEMPOTENCY_KEY_PREFIX, requestAction } from './request-action.js';
import { ApprovalReasonRequiredError, ApprovalScopeError } from './types.js';

/**
 * governance/approval/service.integration: DB-backed tests for `request_action`/`approve`/
 * `reject`/I14/idempotency (docs/development-tasks.md S2.3 acceptance: "转移穷举；幂等键；I14").
 * Split from a single larger file per the design doc's own file-size guidance (§7.10 "单文件 ≤ 600
 * 行...超过即拆，不等重构") — `expire`/execution-lifecycle/routing/`set_policy` coverage lives in
 * `service-execution.integration.test.ts` (own `beforeAll` fixtures, same convention every
 * integration test file in this package already follows rather than sharing a common test-utils
 * module — see e.g. `governance/capability/handles.test.ts` / `adapters/db/
 * governance-schema.test.ts`). `drainer.ts`'s own drain-order/stop-at-pending tests live in
 * `drainer.integration.test.ts`. Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const GATEKEEPER_RESOURCE_SCOPE = 'gatekeeper';

function scopeCovering(...gatekeeperIds: string[]): CapabilityScope {
  return {
    capabilities: ['request_action'],
    resources: { [GATEKEEPER_RESOURCE_SCOPE]: gatekeeperIds },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'governance/approval — request_action/approve/reject (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let operatorId: string; // holds a matching grant
    let otherOperatorId: string; // role=operator, no grant
    let gatekeeperId: string;

    async function adminInsertWorkspace(name: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: id, principalId: randomUUID() },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function adminInsertPrincipal(
      ws: string,
      opts: { role: string; displayName: string },
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: ws, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $4)",
            [ws, id, opts.role, opts.displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function insertGatekeeperObject(ws: string, principalId: string): Promise<string> {
      return withWorkspace(pool, { workspaceId: ws, principalId }, async (client) => {
        const id = randomUUID();
        await client.query(
          "insert into objects (workspace_id, id, object_type) values ($1, $2, 'platform.Gatekeeper')",
          [ws, id],
        );
        return id;
      });
    }

    async function latestOutboxEvent(
      ws: string,
      eventType: string,
    ): Promise<{ payload: Record<string, unknown> } | undefined> {
      return withWorkspace(pool, { workspaceId: ws, principalId: ownerId }, async (client) => {
        const result = await client.query<{ payload: Record<string, unknown> }>(
          'select payload from outbox where workspace_id = $1 and event_type = $2 order by id desc limit 1',
          [ws, eventType],
        );
        return result.rows[0];
      });
    }

    async function latestAuditAction(ws: string, resourceId: string): Promise<string | undefined> {
      return withWorkspace(pool, { workspaceId: ws, principalId: ownerId }, async (client) => {
        const result = await client.query<{ action: string }>(
          'select action from audit_records where workspace_id = $1 and resource_id = $2 order by created_at desc limit 1',
          [ws, resourceId],
        );
        return result.rows[0]?.action;
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);

      workspaceId = await adminInsertWorkspace('approval-service-test-workspace');
      ownerId = await adminInsertPrincipal(workspaceId, { role: 'owner', displayName: 'owner' });
      operatorId = await adminInsertPrincipal(workspaceId, {
        role: 'operator',
        displayName: 'operator-with-grant',
      });
      otherOperatorId = await adminInsertPrincipal(workspaceId, {
        role: 'operator',
        displayName: 'operator-no-grant',
      });
      gatekeeperId = await insertGatekeeperObject(workspaceId, ownerId);

      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        grantCapability(client, workspaceId, {
          principalId: operatorId,
          resourceType: 'test.action',
          grantedBy: ownerId,
        }),
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('requestAction — policy resolution', () => {
      it('auto-approves a low-blast-radius, auto_approvable operation with no workspace policy row', async () => {
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.auto',
            blastRadius: 'low',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );

        expect(row.status).toBe('auto_approved');
        expect(row.policyDecision).toBe('allow');

        const event = await latestOutboxEvent(workspaceId, 'ActionRequestUpdated');
        expect(event?.payload).toMatchObject({ actionRequestId: row.id, status: 'auto_approved' });

        const auditAction = await latestAuditAction(workspaceId, row.id);
        expect(auditAction).toBe('action_request.request');
      });

      it('requires approval for a medium-blast-radius action with no workspace policy row, and fans out holders', async () => {
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.action',
            blastRadius: 'medium',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );

        expect(row.status).toBe('pending_approval');
        expect(row.policyDecision).toBe('require_approval');

        const event = await latestOutboxEvent(workspaceId, 'ActionRequestPending');
        expect(event?.payload).toMatchObject({
          actionRequestId: row.id,
          actionKindTag: 'test.action',
        });
        const holderIds =
          (event?.payload as { holderPrincipalIds?: string[] } | undefined)?.holderPrincipalIds ??
          [];
        expect(holderIds).toEqual(expect.arrayContaining([ownerId, operatorId]));
        expect(holderIds).not.toContain(otherOperatorId);
      });

      it('denies when the requester scope does not cover the gatekeeper', async () => {
        const otherGatekeeperId = await insertGatekeeperObject(workspaceId, ownerId);
        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.denied',
            blastRadius: 'low',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            requesterScope: scopeCovering(otherGatekeeperId),
          }),
        );

        expect(row.status).toBe('denied');
        expect(row.policyDecision).toBe('deny');
      });

      it('idempotencyKey: a repeat call returns the existing row unchanged (no duplicate insert)', async () => {
        const idempotencyKey = randomUUID();
        const first = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.idempotent',
            blastRadius: 'low',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            idempotencyKey,
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );
        const second = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.idempotent',
            blastRadius: 'low',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            idempotencyKey,
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );

        expect(second.id).toBe(first.id);

        const count = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const result = await client.query(
              'select count(*)::int as n from action_requests where workspace_id = $1 and idempotency_key = $2',
              [workspaceId, idempotencyKey],
            );
            return (result.rows[0] as { n: number }).n;
          },
        );
        expect(count).toBe(1);
      });
    });

    // 2026-10-02 review R-53 (maintainer decision D-12): a derived key — the `auto:` prefix
    // `request_action`'s handler puts on a key the caller did not supply — dedupes only against a
    // row still in flight; once that row is terminal, a repeat is a new intent with a new row. An
    // explicit key keeps "one row per key, whatever its status".
    describe('requestAction — idempotency window (R-53 / D-12)', () => {
      function derivedKey(): string {
        return `${DERIVED_IDEMPOTENCY_KEY_PREFIX}${ownerId}:${gatekeeperId}:test.window:${randomUUID()}`;
      }

      /** `medium` → `pending_approval`; `low` → `auto_approved`. Both in flight. */
      async function request(idempotencyKey: string, blastRadius: 'low' | 'medium' = 'medium') {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.window',
            blastRadius,
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            idempotencyKey,
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );
      }

      async function countByKey(idempotencyKey: string): Promise<number> {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          const result = await client.query<{ n: number }>(
            'select count(*)::int as n from action_requests where workspace_id = $1 and idempotency_key = $2',
            [workspaceId, idempotencyKey],
          );
          return result.rows[0]?.n ?? 0;
        });
      }

      it('a derived key collapses a repeat onto the row while it is in flight', async () => {
        const key = derivedKey();
        const first = await request(key);
        expect(first.status).toBe('pending_approval');

        const second = await request(key);
        expect(second.id).toBe(first.id);
        expect(await countByKey(key)).toBe(1);
      });

      it('a retry after `failed` creates a new row, which then collapses repeats in turn', async () => {
        const key = derivedKey();
        const first = await request(key, 'low');
        expect(first.status).toBe('auto_approved');
        expect((await request(key, 'low')).id).toBe(first.id);

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
          await startActionRequestExecution(client, workspaceId, first.id);
          await markActionRequestFailed(client, workspaceId, first.id, {
            failureKind: 'refused',
            reason: 'gate error',
          });
        });

        const retry = await request(key, 'low');
        expect(retry.id).not.toBe(first.id);
        expect(retry.status).toBe('auto_approved');
        expect((await request(key, 'low')).id).toBe(retry.id);
        expect(await countByKey(key)).toBe(2);
      });

      it('a retry after `rejected` or `expired` is evaluated again as a new request', async () => {
        const key = derivedKey();
        const first = await request(key);
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          rejectActionRequest(client, workspaceId, {
            actionRequestId: first.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );

        const second = await request(key);
        expect(second.id).not.toBe(first.id);
        expect(second.status).toBe('pending_approval');

        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          expireActionRequest(client, workspaceId, second.id),
        );

        const third = await request(key);
        expect(third.id).not.toBe(second.id);
        expect(third.id).not.toBe(first.id);
        expect(third.status).toBe('pending_approval');
        expect(await countByKey(key)).toBe(3);
      });

      it('an explicit key still replays its one row after that row is terminal', async () => {
        const key = `explicit:${ownerId}::${randomUUID()}`;
        const first = await request(key);
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          rejectActionRequest(client, workspaceId, {
            actionRequestId: first.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );

        const replay = await request(key);
        expect(replay.id).toBe(first.id);
        expect(replay.status).toBe('rejected');
        expect(await countByKey(key)).toBe(1);
      });
    });

    describe('approve / reject — I14', () => {
      async function pendingActionRequest(actionKind = 'test.action') {
        return withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind,
            blastRadius: 'medium',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );
      }

      it('403s (ApprovalScopeError) when the operator holds no matching grant', async () => {
        const row = await pendingActionRequest();
        await expect(
          withWorkspace(pool, { workspaceId, principalId: otherOperatorId }, (client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: otherOperatorId,
              approverRole: 'operator',
            }),
          ),
        ).rejects.toThrow(ApprovalScopeError);
      });

      it('succeeds when the operator holds a matching grant, writing the Approval Decision', async () => {
        const row = await pendingActionRequest();
        const updated = await withWorkspace(
          pool,
          { workspaceId, principalId: operatorId },
          (client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: operatorId,
              approverRole: 'operator',
            }),
        );

        expect(updated.status).toBe('approved');
        expect(updated.approvalDecisionId).not.toBeNull();

        const decision = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const result = await client.query<{
              status: string;
              action_request_id: string | null;
              goal_run_id: string | null;
            }>(
              `select status, action_request_id, goal_run_id from decisions
                where workspace_id = $1 and id = $2`,
              [workspaceId, updated.approvalDecisionId],
            );
            return result.rows[0];
          },
        );
        // Legacy 421: the Decision is about the request — read by whoever `get_action` shows it to.
        expect(decision).toEqual({
          status: 'approved',
          action_request_id: updated.id,
          goal_run_id: null,
        });
      });

      it('the workspace owner may always approve, regardless of grants', async () => {
        const row = await pendingActionRequest();
        const updated = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: row.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );
        expect(updated.status).toBe('approved');
      });

      it('reject transitions to rejected and writes a rejected Decision', async () => {
        const row = await pendingActionRequest();
        const updated = await withWorkspace(
          pool,
          { workspaceId, principalId: operatorId },
          (client) =>
            rejectActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: operatorId,
              approverRole: 'operator',
              reason: 'not now',
            }),
        );
        expect(updated.status).toBe('rejected');

        const decisionStatus = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const result = await client.query<{ status: string }>(
              'select status from decisions where workspace_id = $1 and id = $2',
              [workspaceId, updated.approvalDecisionId],
            );
            return result.rows[0]?.status;
          },
        );
        expect(decisionStatus).toBe('rejected');
      });

      it('rejects an illegal transition (approving an already-approved row) with IllegalTransition', async () => {
        const row = await pendingActionRequest();
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: row.id,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );

        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            }),
          ),
        ).rejects.toThrow(IllegalTransition);
      });

      // Legacy 1201: `reject` updates the row from whatever status it read, so the transition table
      // is the only thing between a second rejection and a second Decision about the same request.
      it('rejecting an already-rejected row throws IllegalTransition and leaves the first decision as it was', async () => {
        const row = await pendingActionRequest();
        const reject = (reason: string) =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            rejectActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
              reason,
            }),
          );
        const first = await reject('not now');

        await expect(reject('not ever')).rejects.toThrow(IllegalTransition);

        const after = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          async (client) => {
            const request = await client.query<{ status: string; approval_decision_id: string }>(
              'select status, approval_decision_id from action_requests where workspace_id = $1 and id = $2',
              [workspaceId, row.id],
            );
            const decisions = await client.query<{ id: string }>(
              'select id from decisions where workspace_id = $1 and action_request_id = $2',
              [workspaceId, row.id],
            );
            return { request: request.rows[0], decisions: decisions.rows };
          },
        );
        expect(after).toEqual({
          request: { status: 'rejected', approval_decision_id: first.approvalDecisionId },
          decisions: [{ id: first.approvalDecisionId }],
        });
      });

      it.each([
        ['approving a rejected row', rejectActionRequest, approveActionRequest, 'rejected'],
        ['rejecting an approved row', approveActionRequest, rejectActionRequest, 'approved'],
      ] as const)(
        '%s throws IllegalTransition and leaves its status',
        async (_, first, second, status) => {
          const row = await pendingActionRequest();
          const decide = (how: typeof first | typeof second) =>
            withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
              how(client, workspaceId, {
                actionRequestId: row.id,
                approverPrincipalId: ownerId,
                approverRole: 'owner',
              }),
            );
          await decide(first);

          await expect(decide(second)).rejects.toThrow(IllegalTransition);

          const after = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            client.query<{ status: string }>(
              'select status from action_requests where workspace_id = $1 and id = $2',
              [workspaceId, row.id],
            ),
          );
          expect(after.rows).toEqual([{ status }]);
        },
      );

      it('list_pending: the owner sees every pending row; a scoped operator sees only matching ones', async () => {
        const row = await pendingActionRequest();

        const ownerView = await withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          (client) =>
            listPendingForApprover(client, workspaceId, { principalId: ownerId, role: 'owner' }),
        );
        expect(ownerView.some((r) => r.id === row.id)).toBe(true);

        const operatorView = await withWorkspace(
          pool,
          { workspaceId, principalId: operatorId },
          (client) =>
            listPendingForApprover(client, workspaceId, {
              principalId: operatorId,
              role: 'operator',
            }),
        );
        expect(operatorView.some((r) => r.id === row.id)).toBe(true);

        const otherOperatorView = await withWorkspace(
          pool,
          { workspaceId, principalId: otherOperatorId },
          (client) =>
            listPendingForApprover(client, workspaceId, {
              principalId: otherOperatorId,
              role: 'operator',
            }),
        );
        expect(otherOperatorView.some((r) => r.id === row.id)).toBe(false);
      });

      // Item 2 decision (review job 652a4abc: "decide and document whether capability='gatekeeper'
      // grants satisfy I14 for that gate — recommended yes").
      it('a resourceType="gatekeeper" grant scoped to the gate also satisfies I14 for any action_kind there', async () => {
        const gateOperatorId = await adminInsertPrincipal(workspaceId, {
          role: 'operator',
          displayName: 'gate-operator',
        });
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          grantCapability(client, workspaceId, {
            principalId: gateOperatorId,
            resourceType: 'gatekeeper',
            resourceId: gatekeeperId,
            grantedBy: ownerId,
          }),
        );

        const row = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind: 'test.gate_grant_action',
            resourceScope: gatekeeperId,
            blastRadius: 'medium',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: ownerId,
            actorRuntime: 'pi',
            requesterScope: scopeCovering(gatekeeperId),
          }),
        );
        expect(row.status).toBe('pending_approval');

        const pendingView = await withWorkspace(
          pool,
          { workspaceId, principalId: gateOperatorId },
          (client) =>
            listPendingForApprover(client, workspaceId, {
              principalId: gateOperatorId,
              role: 'operator',
            }),
        );
        expect(pendingView.some((r) => r.id === row.id)).toBe(true);

        const updated = await withWorkspace(
          pool,
          { workspaceId, principalId: gateOperatorId },
          (client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: gateOperatorId,
              approverRole: 'operator',
            }),
        );
        expect(updated.status).toBe('approved');
      });

      // Item 3 fix (review job 652a4abc: "self-approval of high-blast allowed").
      describe('self-approval (item 3, I8 requester_can_approve)', () => {
        async function highBlastPendingActionRequest(onBehalfOf: string) {
          return withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            requestAction(client, workspaceId, {
              gatekeeperId,
              actionKind: 'test.action',
              blastRadius: 'high',
              operationAutoApprovable: false,
              awaitDecision: false,
              onBehalfOf,
              actorRuntime: 'pi',
              requesterScope: scopeCovering(gatekeeperId),
            }),
          );
        }

        it('persists requester_can_approve=false by default for a high-blast request', async () => {
          const row = await highBlastPendingActionRequest(operatorId);
          expect(row.status).toBe('pending_approval');
          expect(row.requesterCanApprove).toBe(false);
        });

        it('rejects the requester approving their own high-blast request', async () => {
          const row = await highBlastPendingActionRequest(operatorId);
          await expect(
            withWorkspace(pool, { workspaceId, principalId: operatorId }, (client) =>
              approveActionRequest(client, workspaceId, {
                actionRequestId: row.id,
                approverPrincipalId: operatorId,
                approverRole: 'operator',
              }),
            ),
          ).rejects.toThrow(ApprovalScopeError);
        });

        it('rejects the requester rejecting their own high-blast request too (same shared gate)', async () => {
          const row = await highBlastPendingActionRequest(operatorId);
          await expect(
            withWorkspace(pool, { workspaceId, principalId: operatorId }, (client) =>
              rejectActionRequest(client, workspaceId, {
                actionRequestId: row.id,
                approverPrincipalId: operatorId,
                approverRole: 'operator',
              }),
            ),
          ).rejects.toThrow(ApprovalScopeError);
        });

        it('a different approver (including the owner) may still approve it — with a reason (S6-A C25, high blast radius)', async () => {
          const row = await highBlastPendingActionRequest(operatorId);
          const updated = await withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            (client) =>
              approveActionRequest(client, workspaceId, {
                actionRequestId: row.id,
                approverPrincipalId: ownerId,
                approverRole: 'owner',
                reason: 'verified the target with the requester',
              }),
          );
          expect(updated.status).toBe('approved');
        });

        // S6-A C25 (docs/console-completion-plan.md §5.8 "确认态", §12 item 6): `approve.reason` is
        // required for `blast_radius = 'high'`, optional below — enforced here in the kernel.
        describe('approve.reason (S6-A C25, kernel-enforced)', () => {
          it('refuses a high-blast approve with no reason, and with a whitespace-only reason, leaving the row pending', async () => {
            const row = await highBlastPendingActionRequest(operatorId);
            for (const reason of [undefined, '', '   \n ']) {
              await expect(
                withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
                  approveActionRequest(client, workspaceId, {
                    actionRequestId: row.id,
                    approverPrincipalId: ownerId,
                    approverRole: 'owner',
                    reason,
                  }),
                ),
              ).rejects.toMatchObject({
                name: 'ApprovalReasonRequiredError',
                code: 'reason_required',
                actionRequestId: row.id,
              });
            }
            const pending = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) =>
                listPendingForApprover(client, workspaceId, {
                  principalId: ownerId,
                  role: 'owner',
                }),
            );
            expect(pending.some((r) => r.id === row.id)).toBe(true);
          });

          it('the scope gate fires before the reason gate (a caller who may not approve learns nothing about reasons)', async () => {
            const row = await highBlastPendingActionRequest(ownerId);
            await expect(
              withWorkspace(pool, { workspaceId, principalId: otherOperatorId }, (client) =>
                approveActionRequest(client, workspaceId, {
                  actionRequestId: row.id,
                  approverPrincipalId: otherOperatorId,
                  approverRole: 'operator',
                }),
              ),
            ).rejects.toThrow(ApprovalScopeError);
          });

          it('stores the trimmed reason in the decision rationale and the action_request.approve audit row; readApprovalDecisions reads it back with decidedBy/decidedAt', async () => {
            const row = await highBlastPendingActionRequest(operatorId);
            const updated = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) =>
                approveActionRequest(client, workspaceId, {
                  actionRequestId: row.id,
                  approverPrincipalId: ownerId,
                  approverRole: 'owner',
                  reason: '  change window confirmed with ops  ',
                }),
            );
            expect(updated.status).toBe('approved');
            expect(updated.approvalDecisionId).toEqual(expect.any(String));
            const decisionId = updated.approvalDecisionId as string;

            const decisions = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) => readApprovalDecisions(client, workspaceId, [decisionId]),
            );
            expect(decisions.get(decisionId)).toMatchObject({
              decisionId,
              reason: 'change window confirmed with ops',
              decidedBy: ownerId,
              decidedAt: expect.any(Date),
            });

            const audit = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) =>
                client.query<{ payload: Record<string, unknown>; actor_principal_id: string }>(
                  `select payload, actor_principal_id from audit_records
                   where workspace_id = $1 and action = 'action_request.approve' and resource_id = $2`,
                  [workspaceId, row.id],
                ),
            );
            expect(audit.rows).toHaveLength(1);
            expect(audit.rows[0]?.actor_principal_id).toBe(ownerId);
            expect(audit.rows[0]?.payload).toMatchObject({
              resultingStatus: 'approved',
              reason: 'change window confirmed with ops',
            });
          });

          it('a medium-blast approve needs no reason; a reason-less decision reads back reason: null', async () => {
            const row = await pendingActionRequest();
            const updated = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) =>
                approveActionRequest(client, workspaceId, {
                  actionRequestId: row.id,
                  approverPrincipalId: ownerId,
                  approverRole: 'owner',
                }),
            );
            expect(updated.status).toBe('approved');
            const decisionId = updated.approvalDecisionId as string;
            const decisions = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) => readApprovalDecisions(client, workspaceId, [decisionId]),
            );
            expect(decisions.get(decisionId)?.reason).toBeNull();
            expect(decisions.get(decisionId)?.decidedBy).toBe(ownerId);
          });

          it('reject keeps its optional reason and the same rationale/audit shape (symmetry)', async () => {
            const row = await pendingActionRequest();
            const updated = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) =>
                rejectActionRequest(client, workspaceId, {
                  actionRequestId: row.id,
                  approverPrincipalId: ownerId,
                  approverRole: 'owner',
                  reason: ' not now ',
                }),
            );
            expect(updated.status).toBe('rejected');
            const decisionId = updated.approvalDecisionId as string;
            const decisions = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) => readApprovalDecisions(client, workspaceId, [decisionId]),
            );
            expect(decisions.get(decisionId)?.reason).toBe('not now');
          });

          it('readApprovalDecisions: empty input → empty map, no round trip; unknown ids are absent', async () => {
            const empty = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) => readApprovalDecisions(client, workspaceId, []),
            );
            expect(empty.size).toBe(0);
            const unknown = await withWorkspace(
              pool,
              { workspaceId, principalId: ownerId },
              (client) => readApprovalDecisions(client, workspaceId, [randomUUID()]),
            );
            expect(unknown.size).toBe(0);
          });
        });

        it('does not block self-approval for a medium-blast request (requester_can_approve defaults true)', async () => {
          const row = await pendingActionRequest();
          expect(row.requesterCanApprove).toBe(true);
          const updated = await withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            (client) =>
              approveActionRequest(client, workspaceId, {
                actionRequestId: row.id,
                approverPrincipalId: ownerId,
                approverRole: 'owner',
              }),
          );
          expect(updated.status).toBe('approved');
        });
      });
    });
  },
);
