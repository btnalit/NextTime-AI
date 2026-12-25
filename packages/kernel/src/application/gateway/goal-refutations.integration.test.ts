import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CapabilityScope,
  type EntryGoalPrecedentWire,
  GOAL_REFUTATION_CAUSE_VALUES,
  GoalDetailWireSchema,
  type GoalRefutationResultWire,
  type GoalRunWire,
  MAX_GOAL_NOTE_CHARS,
  type Role,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { WS_ERROR_CODES, mapDispatchError } from '../../interfaces/ws/rpc.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/goal-refutations.integration.test: DB-gated (real Postgres; auto-skip without
 * DATABASE_URL) — RS3 (docs/goal-refutation-design-2026-12-23.md): the requester's word, after a
 * goal ended achieved, that it was not. `refute_goal` and `withdraw_goal_refutation` with every
 * refusal; that the goal keeps the outcome it ended with (I-G17); who may (I-G18); that what was
 * said is only added to, below the capabilities too (I-G19, migration goal/0027); and the three
 * places a goal is read as a precedent (I-G20). The goals are written with the guards off: other
 * modules' write paths end them.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

// Synthetic, credential-shaped: never a real one.
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

describe.runIf(DATABASE_URL !== undefined)(
  'goal refutations (RS3, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    const ownerId = randomUUID();
    const aliceId = randomUUID();
    const bobId = randomUUID();
    const serviceId = randomUUID();
    const workerId = randomUUID();

    function human(
      principalId: string,
      role: Role = 'member',
      kind: 'human' | 'service' = 'human',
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

    function agentOf(principalId: string, capabilities: readonly string[]): ResolvedCaller {
      const now = Math.floor(Date.now() / 1000);
      const scope: CapabilityScope = { capabilities: [...capabilities], resources: {} };
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: principalId,
          scope,
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }

    const call = <T>(caller: ResolvedCaller, name: string, params: unknown) =>
      dispatchCapability({ pool }, caller, name, params) as Promise<T>;

    const refute = (
      goalRunId: string,
      reason: string,
      cause = 'wrong_at_completion',
      caller = human(aliceId),
    ) => call<GoalRefutationResultWire>(caller, 'refute_goal', { goalRunId, cause, reason });

    const withdraw = (
      goalRunId: string,
      refutationId: string,
      note?: string,
      caller = human(aliceId),
    ) =>
      call<GoalRefutationResultWire>(caller, 'withdraw_goal_refutation', {
        goalRunId,
        refutationId,
        ...(note !== undefined ? { note } : {}),
      });

    async function thrown(promise: Promise<unknown>): Promise<unknown> {
      try {
        await promise;
      } catch (err) {
        return err;
      }
      throw new Error('expected a refusal');
    }
    const refusal = async (promise: Promise<unknown>) => mapCapabilityError(await thrown(promise));

    /** With the guards off — fixtures whose write paths this file does not own. */
    const raw = async <T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> =>
      withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          return (await client.query(sql, [...params])).rows as T[];
        },
        { skipRoleSwitch: true },
      );

    /** As the application's database role, guards on. */
    const asApp = <T>(principalId: string, work: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId, principalId }, work);
    /** As the tables' owner, guards on: what the triggers refuse whatever is granted. */
    const guarded = (sql: string, params: readonly unknown[]) =>
      withWorkspace(
        pool,
        { workspaceId, principalId: aliceId },
        async (client) => (await client.query(sql, [...params])).rows,
        { skipRoleSwitch: true },
      );

    interface GoalFixture {
      readonly status?: 'completed' | 'paused' | 'cancelled';
      readonly outcome?: 'achieved' | 'not_achieved' | null;
      readonly requester?: string;
      /** Whether its last round passed with a check the platform makes: a positive precedent. */
      readonly checked?: boolean;
      /** Goals its revision 1 cites as precedents. */
      readonly cites?: readonly string[];
    }

    async function goal(input: GoalFixture = {}): Promise<string> {
      const status = input.status ?? 'completed';
      const outcome =
        input.outcome !== undefined ? input.outcome : status === 'completed' ? 'achieved' : null;
      const requester = input.requester ?? aliceId;
      const [row] = await raw<{ id: string }>(
        `insert into goal_runs (workspace_id, status, pause_reason, outcome, outcome_basis,
           on_behalf_of, statement, current_revision, confirmed_at, budget_max_tokens,
           budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds, ended_at)
         values ($1, $2, $3, $4, $5, $6, 'renew the certificate', 1, now(), 100000, 10, 5, 3600, $7)
         returning id`,
        [
          workspaceId,
          status,
          status === 'paused' ? 'needs_decision' : null,
          outcome,
          outcome === null ? null : 'verified_by_check',
          requester,
          status === 'paused' ? null : new Date(),
        ],
      );
      const goalRunId = row?.id as string;
      await raw(
        `insert into plan_revisions (workspace_id, goal_run_id, revision, status, plan, proposed_by,
           decided_by, decided_at, cited_precedents)
         values ($1, $2, 1, 'accepted', $3, $4, $4, now(), $5::uuid[])`,
        [
          workspaceId,
          goalRunId,
          JSON.stringify({
            steps: [
              { key: 'renew', worker: { definitionId: workerId, version: 1 }, input: { n: 1 } },
            ],
          }),
          requester,
          input.cites ?? null,
        ],
      );
      if (input.checked !== false) {
        await raw(
          `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
             plan_revision, kind, observation_check, status, attempts, first_attempt_at,
             observation_id, settled_at)
           values ($1, $2, 1, 'up', 1, 'observe_predicate', $3::jsonb, 'passed', 1, now(), $4, now())`,
          [
            workspaceId,
            goalRunId,
            JSON.stringify({
              gatekeeperId: randomUUID(),
              operation: 'svc.status',
              expect: { path: 'state', op: 'eq', value: 'up' },
            }),
            randomUUID(),
          ],
        );
      }
      return goalRunId;
    }

    interface StoredRefutation {
      id: string;
      cause: string;
      reason: string;
      withdrawn_at: Date | null;
      withdrawal_note: string | null;
    }
    const stored = (goalRunId: string) =>
      raw<StoredRefutation>(
        `select id, cause, reason, withdrawn_at, withdrawal_note from goal_refutations
          where workspace_id = $1 and goal_run_id = $2 order by given_at, id`,
        [workspaceId, goalRunId],
      );
    const audits = (goalRunId: string, action: string) =>
      raw<{ actor_principal_id: string; payload: Record<string, unknown> }>(
        `select actor_principal_id, payload from audit_records
          where workspace_id = $1 and resource_type = 'goal_run' and resource_id = $2
            and action = $3
          order by created_at, id`,
        [workspaceId, goalRunId, action],
      );

    const detailOf = async (goalRunId: string, caller = human(aliceId)) =>
      GoalDetailWireSchema.parse(await call(caller, 'get_goal', { goalRunId }));

    /** The goal as each of the three readers of precedents gives it. */
    async function precedentIn(goalRunId: string, citingGoalRunId: string) {
      const found = await call<{
        items: { goalRunId: string; polarity: string; refutation: unknown; outcome: string }[];
      }>(agentOf(aliceId, ['find_goal_precedents']), 'find_goal_precedents', { limit: 10 });
      const entry = await call<{ precedents: EntryGoalPrecedentWire[] }>(
        agentOf(aliceId, ['get_entry_context']),
        'get_entry_context',
        {},
      );
      return {
        found: found.items.find((item) => item.goalRunId === goalRunId),
        entry: entry.precedents.find((item) => item.id === goalRunId),
        cited: (await detailOf(citingGoalRunId)).revisions[0]?.citedPrecedents[0],
      };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'rs3-goal-refutations',
          ]);
          for (const [id, kind, role] of [
            [ownerId, 'human', 'owner'],
            [aliceId, 'human', 'member'],
            [bobId, 'human', 'member'],
            [serviceId, 'service', 'member'],
          ]) {
            await client.query(
              'insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, $3, $4, $5)',
              [workspaceId, id, kind, role, `${kind}-${role}`],
            );
          }
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('refute_goal', () => {
      it('records who said what, when, beside a goal that keeps every column it ended with', async () => {
        const goalRunId = await goal();
        const row = async () =>
          (
            await raw<{ row: unknown }>(
              'select to_jsonb(g) as row from goal_runs g where workspace_id = $1 and id = $2',
              [workspaceId, goalRunId],
            )
          )[0]?.row;
        const before = await row();
        const beforeWire = await detailOf(goalRunId);
        expect(beforeWire).toMatchObject({ refutation: null, refutations: [] });

        const result = await refute(goalRunId, '  the site still answered with the old one  ');
        expect(result).toMatchObject({
          goalRunId,
          status: 'completed',
          changed: true,
          refutation: {
            cause: 'wrong_at_completion',
            reason: 'the site still answered with the old one',
            givenBy: aliceId,
            withdrawnBy: null,
            withdrawnAt: null,
            withdrawalNote: null,
          },
        });
        const after = await detailOf(goalRunId);
        expect(after).toEqual({
          ...beforeWire,
          refutation: result.refutation,
          refutations: [result.refutation],
        });
        const listed = await call<{ items: GoalRunWire[] }>(human(aliceId), 'list_goals', {});
        expect(listed.items.find((item) => item.id === goalRunId)).toMatchObject({
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          refutation: result.refutation,
        });

        await withdraw(goalRunId, result.refutation.id);
        expect(await row()).toEqual(before);
        expect(await audits(goalRunId, 'goal_run.refute')).toEqual([
          {
            actor_principal_id: aliceId,
            payload: expect.objectContaining({
              refutationId: result.refutation.id,
              cause: 'wrong_at_completion',
              outcome: 'achieved',
              outcomeBasis: 'verified_by_check',
              reason: 'the site still answered with the old one',
            }),
          },
        ]);
        // A person said it: no session of an agent's stands behind it, and nothing else is written.
        const decisions = await raw(
          `select id from decisions where workspace_id = $1 and rationale ->> 'goalRunId' = $2`,
          [workspaceId, goalRunId],
        );
        expect(decisions).toEqual([]);
      });

      it('the same cause and reason again finds the one in force; anything else is refused, unwritten', async () => {
        const goalRunId = await goal();
        const first = await refute(goalRunId, 'the site was still down');
        const again = await refute(goalRunId, 'the site was still down ');
        expect(again).toEqual({ ...first, changed: false });
        for (const attempt of [
          () => refute(goalRunId, 'the site was down again'),
          () => refute(goalRunId, 'the site was still down', 'surfaced_later'),
        ]) {
          expect(await refusal(attempt())).toMatchObject({
            status: 409,
            code: 'illegal_transition',
          });
        }
        expect(await stored(goalRunId)).toMatchObject([
          { id: first.refutation.id, cause: 'wrong_at_completion', withdrawn_at: null },
        ]);
        expect(await audits(goalRunId, 'goal_run.refute')).toHaveLength(1);
      });

      it('two at once: one record, whichever comes second finds it', async () => {
        const same = await goal();
        const both = await Promise.all([
          refute(same, 'the site was still down'),
          refute(same, 'the site was still down'),
        ]);
        expect(both.map((result) => result.changed).sort()).toEqual([false, true]);
        expect(both[0]?.refutation.id).toBe(both[1]?.refutation.id);
        expect(await stored(same)).toHaveLength(1);

        const other = await goal();
        const settled = await Promise.allSettled([
          refute(other, 'the site was still down'),
          refute(other, 'someone else renewed it', 'not_by_this_run'),
        ]);
        expect(settled.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        const failed = settled.find((result) => result.status === 'rejected');
        expect(mapCapabilityError((failed as PromiseRejectedResult).reason)).toMatchObject({
          status: 409,
          code: 'illegal_transition',
        });
        expect(await stored(other)).toHaveLength(1);
      });

      it('is stamped when it was recorded: a request that waited for another comes after it', async () => {
        const goalRunId = await goal();
        /** `work` started while another request holds the goal; when that one let go of it. */
        const waited = async (work: () => Promise<GoalRefutationResultWire>) => {
          let pending: Promise<GoalRefutationResultWire> | undefined;
          const letGo = await withWorkspace(
            pool,
            { workspaceId, principalId: ownerId },
            async (client) => {
              const [holder] = (
                await client.query<{ pid: number }>(
                  `select pg_backend_pid() as pid from goal_runs
                    where workspace_id = $1 and id = $2 for update`,
                  [workspaceId, goalRunId],
                )
              ).rows;
              pending = work();
              await vi.waitFor(async () => {
                const blocked = await pool.query(
                  'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
                  [holder?.pid],
                );
                expect(blocked.rows).toHaveLength(1);
              });
              const [clock] = (
                await client.query<{ at: Date }>('select clock_timestamp() as at, pg_sleep(0.01)')
              ).rows;
              return clock?.at as Date;
            },
            { skipRoleSwitch: true },
          );
          return { letGo, ...((await pending) as GoalRefutationResultWire) };
        };

        const given = await waited(() => refute(goalRunId, 'the site was still down'));
        expect(new Date(given.refutation.givenAt).getTime()).toBeGreaterThan(given.letGo.getTime());
        const taken = await waited(() => withdraw(goalRunId, given.refutation.id));
        expect(new Date(taken.refutation.withdrawnAt as string).getTime()).toBeGreaterThan(
          taken.letGo.getTime(),
        );
      });

      it('only a goal that ended achieved', async () => {
        for (const fixture of [
          { outcome: 'not_achieved' },
          { status: 'paused' },
          { status: 'cancelled' },
        ] as const) {
          const goalRunId = await goal(fixture);
          expect(await refusal(refute(goalRunId, 'no')), JSON.stringify(fixture)).toMatchObject({
            status: 409,
            code: 'illegal_transition',
          });
          expect(await stored(goalRunId)).toEqual([]);
        }
        // C-006 TR3b: a reported goal was judged by nobody — there is nothing to refute.
        const reported = await goal();
        await raw(
          `update goal_runs set outcome = null, outcome_basis = null, trigger_id = $3,
                  trigger_run_id = $4, read_only = true
            where workspace_id = $1 and id = $2`,
          [workspaceId, reported, randomUUID(), randomUUID()],
        );
        expect(await refusal(refute(reported, 'no'))).toMatchObject({ status: 409 });
      });

      it('needs a cause it knows and a reason that says something', async () => {
        const goalRunId = await goal();
        for (const params of [
          { cause: 'surfaced_later' },
          { cause: 'surfaced_later', reason: ' \n ' },
          { cause: 'surfaced_later', reason: 'x'.repeat(MAX_GOAL_NOTE_CHARS + 1) },
          { cause: 'changed_my_mind', reason: 'no' },
          { reason: 'no' },
        ]) {
          expect(
            await refusal(call(human(aliceId), 'refute_goal', { goalRunId, ...params })),
            JSON.stringify(params).slice(0, 80),
          ).toMatchObject({ status: 400 });
        }
        expect(await stored(goalRunId)).toEqual([]);
      });
    });

    describe('withdraw_goal_refutation', () => {
      it('stamps the same record once; the goal may be refuted again, as another', async () => {
        const goalRunId = await goal();
        const { refutation } = await refute(goalRunId, 'the monitor still showed the old one');
        const taken = await withdraw(goalRunId, refutation.id, ' the monitor lagged ');
        expect(taken).toMatchObject({
          goalRunId,
          status: 'completed',
          changed: true,
          refutation: {
            ...refutation,
            withdrawnBy: aliceId,
            withdrawnAt: expect.any(String),
            withdrawalNote: 'the monitor lagged',
          },
        });
        // Already withdrawn: nothing more is stamped, not even another note.
        expect(await withdraw(goalRunId, refutation.id, 'something else')).toEqual({
          ...taken,
          changed: false,
        });
        expect(await audits(goalRunId, 'goal_run.withdraw_refutation')).toEqual([
          {
            actor_principal_id: aliceId,
            payload: expect.objectContaining({
              refutationId: refutation.id,
              cause: 'wrong_at_completion',
              note: 'the monitor lagged',
            }),
          },
        ]);

        const second = await refute(goalRunId, 'the monitor still showed the old one');
        expect(second.changed).toBe(true);
        expect(second.refutation.id).not.toBe(refutation.id);
        expect(await detailOf(goalRunId)).toMatchObject({
          refutation: second.refutation,
          refutations: [taken.refutation, second.refutation],
        });
      });

      it("a refutation of another goal's reads exactly like one that does not exist", async () => {
        const goalRunId = await goal();
        await refute(goalRunId, 'the site was still down');
        const other = await goal();
        const { refutation } = await refute(other, 'the site was still down');
        const unknown = randomUUID();
        for (const id of [refutation.id, unknown]) {
          const err = await thrown(withdraw(goalRunId, id));
          expect(mapCapabilityError(err)).toMatchObject({
            status: 404,
            code: 'not_found',
            message: `goal run ${goalRunId} has no refutation ${id}`,
          });
          expect(mapDispatchError(err)).toMatchObject({ code: WS_ERROR_CODES.NOT_FOUND });
        }
        expect((await stored(other))[0]?.withdrawn_at).toBeNull();
      });
    });

    describe('who (I-G18)', () => {
      it('only the requester: the owner reads the goal but is refused, anyone else does not find it', async () => {
        const goalRunId = await goal();
        const { refutation } = await refute(goalRunId, 'the site was still down');
        const fresh = await goal();
        expect(
          await refusal(refute(fresh, 'no', 'surfaced_later', human(ownerId, 'owner'))),
        ).toMatchObject({ status: 403, code: 'forbidden' });
        expect(
          await refusal(withdraw(goalRunId, refutation.id, undefined, human(ownerId, 'owner'))),
        ).toMatchObject({ status: 403, code: 'forbidden' });
        expect((await detailOf(goalRunId, human(ownerId, 'owner'))).refutation).toEqual(refutation);

        for (const attempt of [
          () => refute(fresh, 'no', 'surfaced_later', human(bobId)),
          () => withdraw(goalRunId, refutation.id, undefined, human(bobId)),
          () => refute(randomUUID(), 'no'),
          () => withdraw(randomUUID(), refutation.id),
        ]) {
          expect(await refusal(attempt())).toMatchObject({ status: 404, code: 'not_found' });
        }
        expect(await stored(fresh)).toEqual([]);
        expect((await stored(goalRunId))[0]?.withdrawn_at).toBeNull();
      });

      it('no agent, whatever its scope says, and no service Principal', async () => {
        const goalRunId = await goal();
        const { refutation } = await refute(goalRunId, 'the site was still down');
        const fresh = await goal();
        const ofService = await goal({ requester: serviceId });
        const agent = agentOf(aliceId, ['refute_goal', 'withdraw_goal_refutation']);
        for (const attempt of [
          () => refute(fresh, 'no', 'surfaced_later', agent),
          () => withdraw(goalRunId, refutation.id, undefined, agent),
          () => refute(ofService, 'no', 'surfaced_later', human(serviceId, 'member', 'service')),
          () =>
            withdraw(goalRunId, refutation.id, undefined, human(serviceId, 'member', 'service')),
        ]) {
          expect(await refusal(attempt())).toMatchObject({ status: 403, code: 'forbidden' });
        }
        expect(await stored(fresh)).toEqual([]);
        expect(await stored(ofService)).toEqual([]);
      });
    });

    describe('its two free texts', () => {
      const leak = `the call sent PGPASSWORD=${FAKE} and was refused`;

      it('are refused with a suspected credential, nothing written, the value not repeated', async () => {
        const goalRunId = await goal();
        const reason = await refusal(refute(goalRunId, leak));
        expect(reason).toMatchObject({
          status: 400,
          code: 'credentials_in_text',
          details: { field: 'reason' },
        });
        expect(JSON.stringify(reason)).not.toContain(FAKE);
        expect(await stored(goalRunId)).toEqual([]);

        const { refutation } = await refute(goalRunId, 'the site was still down');
        const note = await refusal(withdraw(goalRunId, refutation.id, leak));
        expect(note).toMatchObject({
          status: 400,
          code: 'credentials_in_text',
          details: { field: 'note' },
        });
        expect(JSON.stringify(note)).not.toContain(FAKE);
        expect((await stored(goalRunId))[0]?.withdrawn_at).toBeNull();
      });

      it('are masked wherever they are read, should one be stored all the same', async () => {
        const goalRunId = await goal();
        const inForce = randomUUID();
        await raw(
          `insert into goal_refutations (workspace_id, id, goal_run_id, cause, reason, given_by,
             given_at, withdrawn_by, withdrawn_at, withdrawal_note)
           values ($1, $2, $3, 'surfaced_later', $4, $5, now() - interval '1 hour', $5, now(), $4),
                  ($1, $6, $3, 'surfaced_later', $4, $5, now(), null, null, null)`,
          [workspaceId, randomUUID(), goalRunId, leak, aliceId, inForce],
        );
        const masked = 'the call sent PGPASSWORD=[redacted] and was refused';
        const detail = await detailOf(goalRunId);
        expect(detail.refutation?.reason).toBe(masked);
        expect(detail.refutations).toMatchObject([
          { reason: masked, withdrawalNote: masked },
          { reason: masked, withdrawalNote: null },
        ]);
        const reads = [
          detail,
          await call(human(aliceId), 'list_goals', {}),
          await call(agentOf(aliceId, ['find_goal_precedents']), 'find_goal_precedents', {
            limit: 10,
          }),
          await call(agentOf(aliceId, ['get_entry_context']), 'get_entry_context', {}),
          await withdraw(goalRunId, inForce),
        ];
        for (const read of reads) expect(JSON.stringify(read)).not.toContain(FAKE);
        expect(JSON.stringify(reads[2])).toContain(masked);
      });
    });

    describe('the database (goal/0027, I-G17, I-G18, I-G19)', () => {
      const insertSql = `insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by)
                         values ($1, $2, $3, $4, $5)`;
      const insert = (goalRunId: string, givenBy: string, cause = 'surfaced_later', reason = 'x') =>
        guarded(insertSql, [workspaceId, goalRunId, cause, reason, givenBy]);

      it('takes the causes the contract names, and no other', async () => {
        for (const cause of GOAL_REFUTATION_CAUSE_VALUES) {
          await insert(await goal(), aliceId, cause);
        }
        await expect(insert(await goal(), aliceId, 'changed_my_mind')).rejects.toThrow(
          /goal_refutations_cause/,
        );
        await expect(insert(await goal(), aliceId, 'surfaced_later', '')).rejects.toThrow(
          /goal_refutations_reason/,
        );
        await expect(
          insert(await goal(), aliceId, 'surfaced_later', 'x'.repeat(MAX_GOAL_NOTE_CHARS + 1)),
        ).rejects.toThrow(/goal_refutations_reason/);
      });

      it('refuses a refutation of a goal that did not end achieved, or by anyone but its requester', async () => {
        for (const fixture of [{ outcome: 'not_achieved' }, { status: 'paused' }] as const) {
          await expect(insert(await goal(fixture), aliceId)).rejects.toThrow(/I-G17/);
        }
        const goalRunId = await goal();
        await expect(insert(goalRunId, ownerId)).rejects.toThrow(/I-G18/);
        await expect(insert(await goal({ requester: serviceId }), serviceId)).rejects.toThrow(
          /person of the workspace \(I-G18\)/,
        );
        const formerId = randomUUID();
        await raw(
          `insert into principals (workspace_id, id, kind, role, display_name, disabled_at)
           values ($1, $2, 'human', 'member', 'former member', now())`,
          [workspaceId, formerId],
        );
        await expect(insert(await goal({ requester: formerId }), formerId)).rejects.toThrow(
          /person of the workspace \(I-G18\)/,
        );
        await expect(
          guarded(
            `insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by,
               withdrawn_by, withdrawn_at)
             values ($1, $2, 'surfaced_later', 'x', $3, $3, now())`,
            [workspaceId, goalRunId, aliceId],
          ),
        ).rejects.toThrow(/in force when given \(I-G19\)/);
      });

      it('refuses a second one in force, any change to what was said, a second withdrawal and a deletion', async () => {
        const goalRunId = await goal();
        const { refutation } = await refute(goalRunId, 'the site was still down');
        await expect(insert(goalRunId, aliceId)).rejects.toThrow(/goal_refutations_live_uidx/);

        const update = (set: string, params: readonly unknown[] = []) =>
          guarded(`update goal_refutations set ${set} where workspace_id = $1 and id = $2`, [
            workspaceId,
            refutation.id,
            ...params,
          ]);
        for (const set of [
          "cause = 'not_by_this_run'",
          "reason = 'another'",
          "given_at = now() - interval '1 day'",
        ]) {
          await expect(update(set), set).rejects.toThrow(/never changes \(I-G19\)/);
        }
        // Nor whose word it is, nor the goal it speaks of.
        for (const [set, id] of [
          ['given_by = $3', bobId],
          ['goal_run_id = $3', await goal()],
        ] as const) {
          await expect(update(set, [id]), set).rejects.toThrow(/never changes \(I-G19\)/);
        }
        await expect(update('withdrawn_by = $3, withdrawn_at = now()', [ownerId])).rejects.toThrow(
          /whoever gave it \(I-G18\)/,
        );
        await expect(update("withdrawal_note = 'x'")).rejects.toThrow(/I-G18|withdrawal/);

        await withdraw(goalRunId, refutation.id);
        for (const set of ['withdrawn_at = now()', 'withdrawn_by = null, withdrawn_at = null']) {
          await expect(update(set), set).rejects.toThrow(/withdrawn once \(I-G19\)/);
        }
        await expect(
          guarded('delete from goal_refutations where workspace_id = $1 and id = $2', [
            workspaceId,
            refutation.id,
          ]),
        ).rejects.toThrow(/never deleted/);
        // The application's own role cannot even ask.
        await expect(
          asApp(aliceId, (client) =>
            client.query('delete from goal_refutations where workspace_id = $1 and id = $2', [
              workspaceId,
              refutation.id,
            ]),
          ),
        ).rejects.toThrow(/permission denied/);
      });

      it('shows a workspace only its own', async () => {
        const goalRunId = await goal();
        await refute(goalRunId, 'the site was still down');
        const seen = await withWorkspace(
          pool,
          { workspaceId: randomUUID(), principalId: randomUUID() },
          (client) =>
            client.query('select id from goal_refutations where goal_run_id = $1', [goalRunId]),
        );
        expect(seen.rows).toEqual([]);
      });
    });

    describe('as a precedent (I-G20)', () => {
      it('reads negative in all three places while refuted, positive again once withdrawn', async () => {
        const goalRunId = await goal();
        const citing = await goal({ status: 'paused', cites: [goalRunId] });
        expect(await precedentIn(goalRunId, citing)).toMatchObject({
          found: { polarity: 'positive', refutation: null },
          entry: { polarity: 'positive', refutedAt: null },
          cited: { polarity: 'positive', refutedAt: null },
        });

        const { refutation } = await refute(
          goalRunId,
          'someone else renewed it',
          'not_by_this_run',
        );
        const refuted = await precedentIn(goalRunId, citing);
        expect(refuted).toMatchObject({
          // What it ended with is still told, with why it no longer counts.
          found: {
            outcome: 'achieved',
            polarity: 'negative',
            refutation: {
              cause: 'not_by_this_run',
              reason: 'someone else renewed it',
              givenAt: refutation.givenAt,
            },
          },
          entry: { outcome: 'achieved', polarity: 'negative', refutedAt: refutation.givenAt },
          cited: { outcome: 'achieved', polarity: 'negative', refutedAt: refutation.givenAt },
        });
        // The entry context, read before every model call, gives when and not the words.
        expect(JSON.stringify(refuted.entry)).not.toContain('someone else renewed it');

        await withdraw(goalRunId, refutation.id);
        expect(await precedentIn(goalRunId, citing)).toMatchObject({
          found: { polarity: 'positive', refutation: null },
          entry: { polarity: 'positive', refutedAt: null },
          cited: { polarity: 'positive', refutedAt: null },
        });
      });

      it('several refutations over time never list the goal twice', async () => {
        const goalRunId = await goal();
        for (const reason of ['first', 'second']) {
          const { refutation } = await refute(goalRunId, reason);
          await withdraw(goalRunId, refutation.id);
        }
        await refute(goalRunId, 'third');
        const found = await call<{ items: { goalRunId: string }[] }>(
          human(aliceId),
          'find_goal_precedents',
          { limit: 10 },
        );
        expect(found.items.filter((item) => item.goalRunId === goalRunId)).toHaveLength(1);
        const entry = await call<{ precedents: EntryGoalPrecedentWire[] }>(
          agentOf(aliceId, ['get_entry_context']),
          'get_entry_context',
          {},
        );
        expect(entry.precedents.filter((item) => item.id === goalRunId)).toHaveLength(1);
      });
    });
  },
);
