import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { INVARIANT_CHECK_IDS, runInvariantChecks } from './invariant-checks.js';

/**
 * substrate/audit/invariant-checks.integration: the S3.8 acceptance test (docs/development-
 * tasks.md S3.8: "人为写入违反 I7 的记录后告警计数为 1" — generalized to I6, this file's own chosen
 * DB-checkable target; see the doc comment on the first `it()` below for why, including a real
 * correction CI's own real-Postgres run caught in an earlier draft of this file).
 *
 * **Why this test measures a *delta*, not a global "everything reads zero".** `packages/kernel/
 * vitest.config.ts`'s own doc comment already documents the real constraint: every DB-gated
 * integration suite in this package shares *one* Postgres database, and files run serially with no
 * reset between them — a later test file's `runInvariantChecks()` call sees every earlier file's
 * fixture data. Several existing integration tests write `action_requests` rows directly via raw
 * SQL to set up fixtures (e.g. `application/gateway/members-flow.integration.test.ts`'s
 * `adminInsertActionRequest`), bypassing `governance/approval`'s own audited write path
 * (`transition-log.ts`'s `recordTransition`) entirely — which is exactly the shape I11's own check
 * here is built to catch. Asserting "every check reads 0" unconditionally in this file would
 * therefore be genuinely test-order-dependent against the rest of the suite, not a property of
 * this module's own correctness. Instead: the first `it()` below captures a *baseline* snapshot
 * before touching anything, asserts the one invariant this test actually drives (I6) starts at `0`
 * for the specific fabricated ActionRequest id this test uses (a fresh random uuid — no other test
 * file can possibly have touched it), inserts one illegal transition, asserts the delta is exactly
 * `+1` on I6 and `+0` on every other invariant (proving the violation is attributed to "exactly
 * that invariant", the task brief's own phrase, regardless of whatever baseline noise the rest of
 * the suite may have left behind), and confirms `sample` names the fabricated id. `audit_records`
 * is append-only (no UPDATE/DELETE grant, 0004_audit.sql's own trigger) — there is nothing to clean
 * up or restore afterward; the fabricated rows simply become part of this database's permanent
 * history, same as any other AuditRecord.
 *
 * **Its own database.** A check reports at most five sample rows, newest (or longest stuck)
 * first. In the shared database, after a full run, the rows other files left — a Task they left
 * `queued`, an audit trail they wrote — came before this file's own, so "the sample names this
 * file's row" failed by order alone. The file now runs on a database of its own, created and
 * dropped around it; the baseline-and-delta shape above stays, so a check another file's rows
 * would move still could not read as this file's.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

async function waitForNoConnections(cluster: Pool, name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await cluster.query<{ n: string }>(
      'select count(*)::text as n from pg_stat_activity where datname = $1',
      [name],
    );
    if (rows[0]?.n === '0') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A database of this file's own (as llm-admin.integration.test.ts makes one), dropped after it. */
async function createIsolatedDatabase(): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  if (DATABASE_URL === undefined) throw new Error('createIsolatedDatabase needs DATABASE_URL');
  const cluster = createPool();
  const name = `nexttime_invariant_checks_${randomUUID().replace(/-/g, '')}`;
  try {
    await cluster.query(`create database "${name}"`);
  } catch (err) {
    await cluster.end();
    throw err;
  }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const pool = createPool({ connectionString: url.toString() });
  return {
    pool,
    drop: async () => {
      await pool.end();
      await waitForNoConnections(cluster, name);
      await cluster.query(`drop database if exists "${name}" with (force)`);
      await cluster.end();
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'substrate/audit/invariant-checks (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let sessionId: string;
    let dropDatabase: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const isolated = await createIsolatedDatabase();
      pool = isolated.pool;
      dropDatabase = isolated.drop;
      await runMigrations(pool, MIGRATIONS_DIR);

      workspaceId = randomUUID();
      ownerId = randomUUID();
      sessionId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'invariant-checks-test-workspace',
          ]);
          await client.query(
            'insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, $3, $4, $5)',
            [workspaceId, ownerId, 'human', 'owner', 'owner'],
          );
          await client.query(
            `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, $3, 'web', $3, 'active')`,
            [workspaceId, sessionId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await dropDatabase?.();
    }, 60_000);

    /** Inserts one `audit_records` row with an explicit `created_at` — raw SQL, not `writeAudit`
     *  (substrate/audit/writer.ts), so this test controls ordering deterministically rather than
     *  relying on two real transactions happening to get distinguishable `now()` snapshots.
     *  `resource_id` carries no FK (migrations/core/0004_audit.sql) — a fabricated ActionRequest
     *  id with no matching `action_requests` row is a legal row here, exactly as it would be if
     *  the real Task/ActionRequest were later purged while its audit trail is kept. */
    async function insertAuditRecord(params: {
      action: string;
      resourceType: string;
      resourceId: string;
      /** Omitted for an annotation of the request (no status change, no `resultingStatus`). */
      resultingStatus?: string;
      createdAt: Date;
      /** The row's own id, when a case orders rows sharing a `created_at` against their ids. */
      id?: string;
    }): Promise<void> {
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query(
          `insert into audit_records
             (workspace_id, actor_principal_id, action, resource_type, resource_id, payload,
              created_at, id)
           values ($1, $2, $3, $4, $5, $6::jsonb, $7, coalesce($8, gen_random_uuid()))`,
          [
            workspaceId,
            ownerId,
            params.action,
            params.resourceType,
            params.resourceId,
            JSON.stringify(
              params.resultingStatus === undefined
                ? {}
                : { resultingStatus: params.resultingStatus },
            ),
            params.createdAt,
            params.id ?? null,
          ],
        ),
      );
    }

    it('I6: a transition audit trail that skips a legal edge is counted as exactly one violation; a legal sequence is not', async () => {
      const illegalId = randomUUID();
      const legalId = randomUUID();
      const t1 = new Date(Date.now() - 60_000);
      const t2 = new Date(Date.now() - 30_000);

      const baseline = await runInvariantChecks(pool);
      const baselineI6 = baseline.find((result) => result.invariant === 'I6');
      expect(baselineI6).toBeDefined();
      // Not asserted at 0 unconditionally (other test files may have left their own audit rows
      // behind) — the per-id sample check below is what actually proves attribution.
      expect(baselineI6?.sample).not.toContain(
        `${workspaceId}:${illegalId} pending_approval->executed`,
      );

      // A legal sequence first — proves the check does not simply flag "any second transition".
      // policy_evaluated -> pending_approval -> approved is two real edges
      // (ACTION_REQUEST_EDGES: {from:'policy_evaluated', event:'require_approval',
      // to:'pending_approval'}, {from:'pending_approval', event:'approve', to:'approved'}).
      await insertAuditRecord({
        action: 'action_request.request',
        resourceType: 'action_request',
        resourceId: legalId,
        resultingStatus: 'pending_approval',
        createdAt: t1,
      });
      await insertAuditRecord({
        action: 'action_request.approve',
        resourceType: 'action_request',
        resourceId: legalId,
        resultingStatus: 'approved',
        createdAt: t2,
      });

      const afterLegal = await runInvariantChecks(pool);
      expect(afterLegal.find((r) => r.invariant === 'I6')?.sample).not.toContain(
        `${workspaceId}:${legalId} pending_approval->approved`,
      );

      // Nothing in the DB blocks this insert — audit_records has no FK from resource_id to
      // action_requests, and the append-only trigger (0004_audit.sql) only ever blocks UPDATE/
      // DELETE, never INSERT. pending_approval -> executed is not an edge in ACTION_REQUEST_EDGES
      // (pending_approval only ever goes to approved/rejected/expired) — see this module's own
      // doc comment table for why I6 has no DB-level defense at all (unlike I13, corrected in the
      // same table after CI caught an earlier draft's wrong claim about that one).
      await insertAuditRecord({
        action: 'action_request.request',
        resourceType: 'action_request',
        resourceId: illegalId,
        resultingStatus: 'pending_approval',
        createdAt: t1,
      });
      await insertAuditRecord({
        action: 'action_request.complete',
        resourceType: 'action_request',
        resourceId: illegalId,
        resultingStatus: 'executed',
        createdAt: t2,
      });

      const withViolation = await runInvariantChecks(pool);
      const i6 = withViolation.find((result) => result.invariant === 'I6');
      expect(i6?.sample).toContain(`${workspaceId}:${illegalId} pending_approval->executed`);
      // >= 1, not a strict-1 equality: other DB-gated test files running earlier in the same
      // shared-Postgres CI job may have exercised the real governed transition paths too, which
      // could not itself add a *violation* (only a real illegal edge would), but this stays
      // robust against that noise either way rather than assuming this suite runs in isolation.
      expect(i6?.violations ?? 0).toBeGreaterThanOrEqual((baselineI6?.violations ?? 0) + 1);

      // The task brief's own phrase: "violations: 1 for exactly that invariant" — every other
      // check's count is unaffected by these audit_records inserts (none of the other nine
      // checks reads audit_records at all, except I11 and I16 — I11 only ever counts action_
      // requests rows missing an audit trail, never audit rows themselves, so an *extra* audit
      // row cannot move it; I16 only matches a fixed set of publish_* action names, which
      // 'action_request.request'/'action_request.approve'/'action_request.complete' are not).
      for (const result of withViolation) {
        if (result.invariant === 'I6') continue;
        const before = baseline.find((b) => b.invariant === result.invariant);
        expect(result.violations).toBe(before?.violations ?? 0);
      }
    });

    it('I6: transitions one transaction wrote (one created_at) are compared in lifecycle order, not by their ids — an edge they skip, or a step back across two, is still a violation', async () => {
      const togetherId = randomUUID();
      const skippedId = randomUUID();
      const at = new Date(Date.now() - 20_000);
      const baseline = await runInvariantChecks(pool);
      const baselineI6 = baseline.find((result) => result.invariant === 'I6');

      // Approved, started and failed in one transaction: one `created_at`, and ids that sort the
      // other way round (failed first), as gen_random_uuid() may well hand out.
      const trail = [
        { action: 'action_request.approve', resultingStatus: 'approved', id: 'ffffffff' },
        { action: 'action_request.start_execution', resultingStatus: 'executing', id: '88888888' },
        { action: 'action_request.fail', resultingStatus: 'failed', id: '00000000' },
      ];
      await insertAuditRecord({
        action: 'action_request.request',
        resourceType: 'action_request',
        resourceId: togetherId,
        resultingStatus: 'pending_approval',
        createdAt: new Date(at.getTime() - 10_000),
      });
      for (const row of trail) {
        await insertAuditRecord({
          action: row.action,
          resourceType: 'action_request',
          resourceId: togetherId,
          resultingStatus: row.resultingStatus,
          createdAt: at,
          id: `${row.id}-${randomUUID().slice(9)}`,
        });
      }
      // In one transaction as well, but approved -> executed skips `executing`: no order of the
      // two makes that a legal edge.
      await insertAuditRecord({
        action: 'action_request.request',
        resourceType: 'action_request',
        resourceId: skippedId,
        resultingStatus: 'pending_approval',
        createdAt: new Date(at.getTime() - 10_000),
      });
      for (const [status, id] of [
        ['approved', 'ffffffff'],
        ['executed', '00000000'],
      ] as const) {
        await insertAuditRecord({
          action: status === 'approved' ? 'action_request.approve' : 'action_request.complete',
          resourceType: 'action_request',
          resourceId: skippedId,
          resultingStatus: status,
          createdAt: at,
          id: `${id}-${randomUUID().slice(9)}`,
        });
      }

      // A step back across two transactions: `executed`, then `approved` a second later. The
      // depth order is only within one `created_at`; across two, the recorded order stands.
      const backId = randomUUID();
      await insertAuditRecord({
        action: 'action_request.complete',
        resourceType: 'action_request',
        resourceId: backId,
        resultingStatus: 'executed',
        createdAt: new Date(at.getTime() - 1000),
      });
      await insertAuditRecord({
        action: 'action_request.approve',
        resourceType: 'action_request',
        resourceId: backId,
        resultingStatus: 'approved',
        createdAt: at,
      });

      const i6 = (await runInvariantChecks(pool)).find((result) => result.invariant === 'I6');
      expect(i6?.sample.filter((row) => row.includes(togetherId))).toEqual([]);
      expect(i6?.sample).toContain(`${workspaceId}:${skippedId} approved->executed`);
      expect(i6?.sample).toContain(`${workspaceId}:${backId} executed->approved`);
      expect(i6?.violations).toBe((baselineI6?.violations ?? 0) + 2);
    });

    it('I6: an annotation of a request (no resultingStatus, or one restating its status) is not a transition — it is neither a violation nor hides one', async () => {
      const annotatedId = randomUUID();
      const maskedId = randomUUID();
      const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000);
      const baseline = await runInvariantChecks(pool);
      const baselineI6 = baseline.find((result) => result.invariant === 'I6');

      // A legal trail with every kind of annotation the kernel writes between its transitions:
      // legacy 287's `outcome_in_doubt` (restates `executing`), S11 GO3c's `reconcile` /
      // `reexecute` and GO3b's `release` (no `resultingStatus`).
      const trail: { action: string; resultingStatus?: string }[] = [
        { action: 'action_request.request', resultingStatus: 'auto_approved' },
        { action: 'action_request.start_execution', resultingStatus: 'executing' },
        { action: 'action_request.outcome_in_doubt', resultingStatus: 'executing' },
        { action: 'action_request.fail', resultingStatus: 'failed' },
        { action: 'action_request.reconcile' },
        { action: 'action_request.reexecute' },
        { action: 'action_request.release' },
        { action: 'action_request.compensate', resultingStatus: 'compensated' },
      ];
      for (const [index, entry] of trail.entries()) {
        await insertAuditRecord({
          ...entry,
          resourceType: 'action_request',
          resourceId: annotatedId,
          createdAt: at(25 - index),
        });
      }
      const afterLegal = await runInvariantChecks(pool);
      const i6 = afterLegal.find((result) => result.invariant === 'I6');
      expect(i6?.violations).toBe(baselineI6?.violations ?? 0);
      expect(i6?.sample.some((entry) => entry.includes(annotatedId))).toBe(false);

      // ...and one standing between two statuses that are not an edge does not hide the skip.
      await insertAuditRecord({
        action: 'action_request.request',
        resourceType: 'action_request',
        resourceId: maskedId,
        resultingStatus: 'pending_approval',
        createdAt: at(12),
      });
      await insertAuditRecord({
        action: 'action_request.reconcile',
        resourceType: 'action_request',
        resourceId: maskedId,
        createdAt: at(11),
      });
      await insertAuditRecord({
        action: 'action_request.complete',
        resourceType: 'action_request',
        resourceId: maskedId,
        resultingStatus: 'executed',
        createdAt: at(10),
      });
      const withSkip = await runInvariantChecks(pool);
      const skipped = withSkip.find((result) => result.invariant === 'I6');
      expect(skipped?.sample).toContain(`${workspaceId}:${maskedId} pending_approval->executed`);
      expect(skipped?.violations).toBe((baselineI6?.violations ?? 0) + 1);
    });

    it("I13: the capability_handles_inheritance trigger rejects a child Handle whose expires_at exceeds its parent's at INSERT time (governance/0008_capability_handle_inheritance.sql) — this check itself always reads 0 in a clean database", async () => {
      const results = await runInvariantChecks(pool);
      expect(results.find((r) => r.invariant === 'I13')?.violations).toBe(0);

      const sessionForHandle = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, $3, 'web', $3, 'active')`,
            [workspaceId, sessionForHandle, ownerId],
          ),
        { skipRoleSwitch: true },
      );

      const parentJti = randomUUID();
      const parentExpiresAt = new Date(Date.now() + 60 * 60 * 1000); // +1h
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into capability_handles
               (workspace_id, jti, session_id, on_behalf_of, parent_jti, scope, expires_at)
             values ($1, $2, $3, $4, null, '{}'::jsonb, $5)`,
            [workspaceId, parentJti, sessionForHandle, ownerId, parentExpiresAt],
          ),
        { skipRoleSwitch: true },
      );

      const badChildJti = randomUUID();
      const badChildExpiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // +2h, exceeds parent's
      await expect(
        withWorkspace(
          pool,
          { workspaceId, principalId: ownerId },
          (client) =>
            client.query(
              `insert into capability_handles
                 (workspace_id, jti, session_id, on_behalf_of, parent_jti, scope, expires_at)
               values ($1, $2, $3, $4, $5, '{}'::jsonb, $6)`,
              [workspaceId, badChildJti, sessionForHandle, ownerId, parentJti, badChildExpiresAt],
            ),
          { skipRoleSwitch: true },
        ),
      ).rejects.toThrow(/expires_at cannot exceed its parent/);
    });

    it('I-S5-3: a Task stuck `queued` past 5 minutes is counted as a violation; a fresh `queued` Task is not (S5.6, docs/development-tasks.md §5b)', async () => {
      const staleTaskId = randomUUID();
      const freshTaskId = randomUUID();
      const staleUpdatedAt = new Date(Date.now() - 6 * 60 * 1000); // 6 min ago — past the 5-min threshold

      const baseline = await runInvariantChecks(pool);
      const baselineIS53 = baseline.find((result) => result.invariant === 'I-S5-3');
      expect(baselineIS53).toBeDefined();
      expect(baselineIS53?.sample).not.toContain(`${workspaceId}:${staleTaskId}`);

      // No WorkerDefinition FK on `tasks` at this migration ordering (0001_tasks.sql's own header
      // comment: `worker` sorts after `task`) — an arbitrary uuid is a legal `worker_definition_id`.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query(
          `insert into tasks (
             workspace_id, id, status, on_behalf_of, worker_definition_id, worker_definition_version,
             created_at, updated_at
           ) values ($1, $2, 'queued', $3, $4, 1, $5, $5)`,
          [workspaceId, staleTaskId, ownerId, randomUUID(), staleUpdatedAt],
        ),
      );

      // A fresh `queued` Task (updated_at defaults to `now()`, well inside both the reaper's own
      // 60s sweep window and this check's 5-minute alarm threshold) must never be flagged — this
      // check watches for a *stuck* row, not `queued` itself.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query(
          `insert into tasks (
             workspace_id, id, status, on_behalf_of, worker_definition_id, worker_definition_version
           ) values ($1, $2, 'queued', $3, $4, 1)`,
          [workspaceId, freshTaskId, ownerId, randomUUID()],
        ),
      );

      const withViolation = await runInvariantChecks(pool);
      const isS53 = withViolation.find((result) => result.invariant === 'I-S5-3');
      expect(isS53?.sample).toContain(`${workspaceId}:${staleTaskId}`);
      expect(isS53?.sample).not.toContain(`${workspaceId}:${freshTaskId}`);
      expect(isS53?.violations ?? 0).toBeGreaterThanOrEqual((baselineIS53?.violations ?? 0) + 1);

      // Every other check's count is unaffected by these two raw `tasks` INSERTs.
      for (const result of withViolation) {
        if (result.invariant === 'I-S5-3') continue;
        const before = baseline.find((b) => b.invariant === result.invariant);
        expect(result.violations).toBe(before?.violations ?? 0);
      }
    });

    it('ops.outbox_stuck: dead-lettered rows come first in the sample, marked, apart from rows still being retried; every entry carries its attempts (legacy 1068)', async () => {
      const baseline = await runInvariantChecks(pool);
      const baselineStuck = baseline.find((result) => result.invariant === 'ops.outbox_stuck');
      expect(baselineStuck).toBeDefined();

      // On the login role, as the dispatcher writes them: a row being retried that is older than
      // the threshold, a dead-lettered one created after it (so `created_at` order alone would
      // put it second), and a fresh row with no attempt yet, which is not stuck.
      const payload = JSON.stringify({ type: 'FactAsserted', workspaceId, factId: randomUUID() });
      const insert = (attempts: number, minutesAgo: number) =>
        pool
          .query<{ id: string }>(
            `insert into outbox (workspace_id, event_type, payload, created_at, attempts)
             values ($1, 'FactAsserted', $2::jsonb, now() - $3::int * interval '1 minute', $4)
             returning id`,
            [workspaceId, payload, minutesAgo, attempts],
          )
          .then((result) => String(result.rows[0]?.id));
      const retrying = await insert(3, 90);
      const deadLettered = await insert(10, 60);
      const fresh = await insert(0, 0);

      const results = await runInvariantChecks(pool);
      const stuck = results.find((result) => result.invariant === 'ops.outbox_stuck');
      expect(stuck?.violations).toBe((baselineStuck?.violations ?? 0) + 2);
      expect(stuck?.sample[0]).toBe(
        `${workspaceId}:${deadLettered} (dead-lettered after 10 attempts)`,
      );
      expect(stuck?.sample).toContain(`${workspaceId}:${retrying} (3 attempts)`);
      expect(stuck?.sample.some((entry) => entry.startsWith(`${workspaceId}:${fresh} `))).toBe(
        false,
      );

      await pool.query('delete from outbox where workspace_id = $1 and id = any($2::bigint[])', [
        workspaceId,
        [retrying, deadLettered, fresh],
      ]);
    });

    it('ops.turn_queue_stuck: an agent with Turns waiting, none running, and nothing begun for five minutes — not one whose Turn ended just now, nor one at work (legacy 1180)', async () => {
      const stuckOf = async () =>
        (await runInvariantChecks(pool)).find(
          (result) => result.invariant === 'ops.turn_queue_stuck',
        );
      const baseline = await stuckOf();
      expect(baseline).toBeDefined();

      const person = async () => {
        const id = randomUUID();
        await pool.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'member', 'waits')`,
          [workspaceId, id],
        );
        return id;
      };
      const turn = async (
        principalId: string,
        status: string,
        sentMinutesAgo: number,
        endedMinutesAgo: number | null = null,
      ) => {
        const chat = await pool.query<{ id: string }>(
          `insert into chats (workspace_id, owner_principal_id, visibility)
           values ($1, $2, 'private') returning id`,
          [workspaceId, principalId],
        );
        await pool.query(
          `insert into activities
             (workspace_id, kind, chat_id, status, started_by, created_at, started_at, ended_at,
              metadata)
           values ($1, 'agent_turn', $2, $3, $4, now() - $5::int * interval '1 minute',
                   case when $3 = 'queued' then null else now() - $5::int * interval '1 minute' end,
                   now() - $6::int * interval '1 minute', '{"startAttempt": 0}')`,
          [workspaceId, chat.rows[0]?.id, status, principalId, sentMinutesAgo, endedMinutesAgo],
        );
      };
      const [stuck, justFreed, atWork, justSent] = [
        await person(),
        await person(),
        await person(),
        await person(),
      ];
      await turn(stuck, 'completed', 30, 12);
      await turn(stuck, 'queued', 20);
      await turn(stuck, 'queued', 1);
      // Waited behind a long answer that ended a minute ago.
      await turn(justFreed, 'completed', 30, 1);
      await turn(justFreed, 'queued', 20);
      await turn(atWork, 'running', 30);
      await turn(atWork, 'queued', 20);
      await turn(justSent, 'queued', 0);

      const found = await stuckOf();
      expect(found?.violations).toBe((baseline?.violations ?? 0) + 1);
      expect(found?.sample.filter((entry) => entry.startsWith(`${workspaceId}:`))).toEqual([
        expect.stringMatching(
          new RegExp(`^${workspaceId}:${stuck} entry agent \\(2 waiting, nothing started since `),
        ),
      ]);

      await pool.query(
        'delete from activities where workspace_id = $1 and started_by = any($2::uuid[])',
        [workspaceId, [stuck, justFreed, atWork, justSent]],
      );
    });

    it('ops.collector_silent: a service-owned Source in an active standard workspace whose newest observation is older than the threshold is counted; a fresh one, a never-observed one, a retired one (no active Handle — revoked before its session was, governance 0042), and one in an ephemeral workspace are not (S6 leftover 41; leftover 62)', async () => {
      const serviceId = randomUUID();
      const silentSourceId = randomUUID();
      const freshSourceId = randomUUID();
      const neverObservedSourceId = randomUUID();
      const activityId = randomUUID();
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);

      const ephemeralWorkspaceId = randomUUID();
      const ephemeralServiceId = randomUUID();
      const ephemeralSourceId = randomUUID();
      const ephemeralActivityId = randomUUID();

      // leftover 62: a second service Principal with the same silent shape but no active Handle
      // (its own was let expire, or the collector was re-pointed elsewhere) — a retired/orphaned
      // Source, never flagged regardless of how long it stays silent.
      const retiredServiceId = randomUUID();
      const retiredSourceId = randomUUID();
      const retiredHandleJti = randomUUID();
      const retiredActivityId = randomUUID();

      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'collector')`,
            [workspaceId, serviceId],
          );
          // A currently-credentialed collector (leftover 62's own "not excluded" control) — an
          // active session + Handle, same shape `purge-workspace.ts`'s `service_handle_in_use`
          // warning already uses.
          const session = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'service', $2, 'active') returning id`,
            [workspaceId, serviceId],
          );
          await client.query(
            `insert into capability_handles (workspace_id, jti, session_id, on_behalf_of, scope, expires_at)
             values ($1, $2, $3, $4, $5, now() + interval '1 hour')`,
            [
              workspaceId,
              randomUUID(),
              session.rows[0]?.id,
              serviceId,
              JSON.stringify({ capabilities: ['register_source'], resources: {} }),
            ],
          );
          for (const sourceId of [silentSourceId, freshSourceId, neverObservedSourceId]) {
            await client.query(
              `insert into sources (workspace_id, id, kind, name, owner_principal_id, visibility)
               values ($1, $2::uuid, 'collector-test', $3, $4, 'workspace')`,
              [workspaceId, sourceId, sourceId, serviceId],
            );
          }
          await client.query(
            `insert into activities (workspace_id, id, kind, status, started_by)
             values ($1, $2, 'collector_run', 'completed', $3)`,
            [workspaceId, activityId, serviceId],
          );
          await client.query(
            `insert into observations (workspace_id, source_id, activity_id, created_at)
             values ($1, $2, $3, $4), ($1, $2, $3, $4 - interval '1 hour'), ($1, $5, $3, now())`,
            [workspaceId, silentSourceId, activityId, threeHoursAgo, freshSourceId],
          );

          // The retired service Principal: no capability_handles row at all — its Source's own
          // silence must not count.
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'collector-retired')`,
            [workspaceId, retiredServiceId],
          );
          await client.query(
            `insert into sources (workspace_id, id, kind, name, owner_principal_id, visibility)
             values ($1, $2, 'collector-test', 'retired', $3, 'workspace')`,
            [workspaceId, retiredSourceId, retiredServiceId],
          );
          await client.query(
            `insert into activities (workspace_id, id, kind, status, started_by)
             values ($1, $2, 'collector_run', 'completed', $3)`,
            [workspaceId, retiredActivityId, retiredServiceId],
          );
          await client.query(
            `insert into observations (workspace_id, source_id, activity_id, created_at)
             values ($1, $2, $3, $4)`,
            [workspaceId, retiredSourceId, retiredActivityId, threeHoursAgo],
          );
          // A revoked Handle (present, but not active) exercises the `revoked_at is null` half of
          // the exclusion, not just "no row at all". The session is revoked after the Handle is
          // in: no Handle is inserted under a revoked session (governance 0042).
          const retiredSession = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'service', $2, 'active') returning id`,
            [workspaceId, retiredServiceId],
          );
          await client.query(
            `insert into capability_handles
               (workspace_id, jti, session_id, on_behalf_of, scope, expires_at, revoked_at)
             values ($1, $2, $3, $4, $5, now() + interval '1 hour', now())`,
            [
              workspaceId,
              retiredHandleJti,
              retiredSession.rows[0]?.id,
              retiredServiceId,
              JSON.stringify({ capabilities: ['register_source'], resources: {} }),
            ],
          );
          await client.query(`update sessions set status = 'revoked' where id = $1`, [
            retiredSession.rows[0]?.id,
          ]);

          // The same silent shape in an ephemeral workspace — expected to go quiet, never flagged.
          await client.query(
            `insert into workspaces (id, name, purpose, expires_at)
             values ($1, 'invariant-checks-ephemeral', 'ephemeral', now() + interval '1 day')`,
            [ephemeralWorkspaceId],
          );
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'member', 'collector')`,
            [ephemeralWorkspaceId, ephemeralServiceId],
          );
          await client.query(
            `insert into sources (workspace_id, id, kind, name, owner_principal_id, visibility)
             values ($1, $2, 'collector-test', 'ephemeral', $3, 'workspace')`,
            [ephemeralWorkspaceId, ephemeralSourceId, ephemeralServiceId],
          );
          await client.query(
            `insert into activities (workspace_id, id, kind, status, started_by)
             values ($1, $2, 'collector_run', 'completed', $3)`,
            [ephemeralWorkspaceId, ephemeralActivityId, ephemeralServiceId],
          );
          await client.query(
            `insert into observations (workspace_id, source_id, activity_id, created_at)
             values ($1, $2, $3, $4)`,
            [ephemeralWorkspaceId, ephemeralSourceId, ephemeralActivityId, threeHoursAgo],
          );
        },
        { skipRoleSwitch: true },
      );

      const results = await runInvariantChecks(pool);
      const silent = results.find((result) => result.invariant === 'ops.collector_silent');
      expect(silent).toBeDefined();
      const flagged = (silent?.sample ?? []).map((entry) => entry.split(' ')[0]);
      expect(flagged).toContain(`${workspaceId}:${silentSourceId}`);
      expect(flagged).not.toContain(`${workspaceId}:${freshSourceId}`);
      expect(flagged).not.toContain(`${workspaceId}:${neverObservedSourceId}`);
      expect(flagged).not.toContain(`${workspaceId}:${retiredSourceId}`);
      expect(flagged).not.toContain(`${ephemeralWorkspaceId}:${ephemeralSourceId}`);
      expect(
        silent?.sample.find((entry) => entry.startsWith(`${workspaceId}:${silentSourceId}`)),
      ).toMatch(/last observed/);

      // A wider threshold clears it — the same Source is fine when its cadence is slower.
      const relaxed = await runInvariantChecks(pool, {
        collectorSilenceThresholdMs: 24 * 60 * 60 * 1000,
      });
      const relaxedSilent = relaxed.find((result) => result.invariant === 'ops.collector_silent');
      expect((relaxedSilent?.sample ?? []).map((entry) => entry.split(' ')[0])).not.toContain(
        `${workspaceId}:${silentSourceId}`,
      );
    });

    it('I4/I12: the append-only and publish-immutability triggers are present and enabled (unconditional — pg_trigger presence, not data)', async () => {
      const results = await runInvariantChecks(pool);
      expect(results.find((r) => r.invariant === 'I4')?.violations).toBe(0);
      expect(results.find((r) => r.invariant === 'I12')?.violations).toBe(0);
    });

    it('I4: a trigger switched to fire only under replica (ENABLE REPLICA TRIGGER) counts as missing — it is off for every ordinary session', async () => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('alter table links enable replica trigger links_immutable_content');
        // The checks run on this one connection, inside the transaction rolled back below.
        const results = await runInvariantChecks({
          connect: async () =>
            ({
              query: client.query.bind(client),
              release: () => undefined,
            }) as unknown as PoolClient,
        });
        expect(results.find((r) => r.invariant === 'I4')).toMatchObject({
          violations: 1,
          sample: ['links.links_immutable_content'],
        });
      } finally {
        await client.query('rollback');
        client.release();
      }
    });

    it('I-P1: two published families declaring the same ObjectType name count once; a LinkType or a draft sharing a name does not (S10 P0)', async () => {
      const typeName = `Collide_${randomUUID().slice(0, 8)}`;
      const familyA = randomUUID();
      const familyB = randomUUID();
      const definition = (extra: object = {}) =>
        JSON.stringify({ objectTypes: [{ name: typeName }], linkTypes: [], ...extra });
      const baseline = await runInvariantChecks(pool);
      const before = baseline.find((result) => result.invariant === 'I-P1');
      expect(before?.sample.some((entry) => entry.includes(typeName))).toBe(false);

      // Raw inserts on the login role: both publish functions would refuse the second family
      // (assertOntologyPublishable) — this is the "written before the check existed" shape.
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const insert = `insert into ontology_versions (workspace_id, id, version, status, definition, proposed_by, published_by)
                          values ($1, $2, 1, $3, $4, $5, $6)`;
          await client.query(insert, [
            workspaceId,
            familyA,
            'published',
            definition(),
            ownerId,
            ownerId,
          ]);
          await client.query(insert, [
            workspaceId,
            familyB,
            'published',
            definition(),
            ownerId,
            ownerId,
          ]);
          // A draft of a third family with the same name is not part of the namespace.
          await client.query(insert, [
            workspaceId,
            randomUUID(),
            'draft',
            definition(),
            ownerId,
            null,
          ]);
        },
        { skipRoleSwitch: true },
      );

      const after = await runInvariantChecks(pool);
      const ip1 = after.find((result) => result.invariant === 'I-P1');
      expect((ip1?.violations ?? 0) - (before?.violations ?? 0)).toBe(1);
      // `sample` is capped at five rows ordered by workspace; earlier files in this shared database
      // may already hold collisions sorted ahead of this one.
      if ((ip1?.violations ?? 0) <= 5) {
        const entry = ip1?.sample.find((line) => line.includes(typeName));
        expect(entry).toContain(`${workspaceId}:object:${typeName}`);
        expect(entry).toContain(familyA);
        expect(entry).toContain(familyB);
      }
    });

    it('I-P1-LINK: a published head’s LinkType end naming no declared ObjectType counts once; "*", its own type, another family’s, an older version and a draft do not (legacy 303)', async () => {
      const tag = randomUUID().slice(0, 8);
      const own = `Own_${tag}`;
      const other = `Other_${tag}`;
      const missing = `Missing_${tag}`;
      const familyC = randomUUID();
      const familyD = randomUUID();
      const link = (name: string, domain: string, range: string) => ({
        name,
        domain,
        range,
        description: 'd',
      });
      const baseline = await runInvariantChecks(pool);
      const before = baseline.find((result) => result.invariant === 'I-P1-LINK');

      // Raw inserts: every publish path would refuse familyC's head (assertOntologyPublishable).
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const insert = `insert into ontology_versions (workspace_id, id, version, status, definition, proposed_by, published_by)
                          values ($1, $2, $3, $4, $5, $6, $7)`;
          const definition = (objectTypes: string[], linkTypes: object[]) =>
            JSON.stringify({ objectTypes: objectTypes.map((name) => ({ name })), linkTypes });
          // An older published version is not the head: its end is not counted.
          await client.query(insert, [
            workspaceId,
            familyC,
            1,
            'published',
            definition([own], [link('older', own, `Older_${tag}`)]),
            ownerId,
            ownerId,
          ]);
          await client.query(insert, [
            workspaceId,
            familyC,
            2,
            'published',
            definition(
              [own],
              [link('any', own, '*'), link('across', own, other), link('dangling', own, missing)],
            ),
            ownerId,
            ownerId,
          ]);
          await client.query(insert, [
            workspaceId,
            familyD,
            1,
            'published',
            definition([other], []),
            ownerId,
            ownerId,
          ]);
          await client.query(insert, [
            workspaceId,
            randomUUID(),
            1,
            'draft',
            definition([`Draft_${tag}`], [link('drafted', `Draft_${tag}`, missing)]),
            ownerId,
            null,
          ]);
        },
        { skipRoleSwitch: true },
      );

      const after = await runInvariantChecks(pool);
      const ip1Link = after.find((result) => result.invariant === 'I-P1-LINK');
      expect((ip1Link?.violations ?? 0) - (before?.violations ?? 0)).toBe(1);
      if ((ip1Link?.violations ?? 0) <= 5) {
        expect(ip1Link?.sample).toContain(`${workspaceId}:${familyC}:dangling.range -> ${missing}`);
      }
    });

    it('runInvariantChecks always returns exactly INVARIANT_CHECK_IDS, in that fixed order', async () => {
      const results = await runInvariantChecks(pool);
      expect(results.map((result) => result.invariant)).toEqual(INVARIANT_CHECK_IDS);
      // Every result is well-formed regardless of its violation count — no check ever throws or
      // returns a malformed shape (a real SQL error in any one of the ten queries would already
      // have failed every test above, since every one of them calls the full runner).
      for (const result of results) {
        expect(typeof result.violations).toBe('number');
        expect(result.violations).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(result.sample)).toBe(true);
        expect(result.sample.length).toBeLessThanOrEqual(5);
      }
    });
  },
);
