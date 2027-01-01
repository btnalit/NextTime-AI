import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type GoalCostFiguresWire,
  type GoalCostStatsWire,
  GoalCostStatsWireSchema,
  type GoalCostWire,
  GoalCostWireSchema,
  type LlmUsageStatus,
  type Role,
  STATS_MINIMUM_SAMPLE,
  type WorkspaceLlmUsageDailyWire,
  usedTokens,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { REFUSED_USAGE_STATUS, recordUsage } from '../../governance/llm-usage/index.js';
import { GoalRunNotFoundError } from '../goal/index.js';
import { readGoalRunsUsage, recordWorkerRunUsage } from '../task/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/get-goal-cost-handlers.integration (RS4-3,
 * docs/goal-stats-read-models-design-2027-01-01.md §3.5): `get_goal_cost_stats` and `get_goal_cost`
 * through `dispatchCapability`. Goals and their Tasks are written as rows; the calls go in the way
 * llm-proxy's report does — `recordUsage`, then the Task's count — so that the goal's `usage.tokens`
 * is there to compare with.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface Call {
  readonly provider?: string;
  readonly model?: string;
  readonly status?: LlmUsageStatus;
  /** Input, output, cache read, cache write. */
  readonly tokens?: readonly [number, number, number?, number?];
  /** USD; `null`: the record says none. */
  readonly cost?: number | null;
  readonly at?: Date;
}

interface GoalFixture {
  readonly status?: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly scheduled?: string;
  readonly confirmed?: boolean;
  /** Proposed an hour before. */
  readonly endedAt?: Date;
}

const DAY = '2026-11-10';
const at = (time: string, day = DAY) => new Date(`${day}T${time}Z`);

/** A small deterministic generator (mulberry32). */
function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOTHING: GoalCostFiguresWire = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  unknownCostCalls: 0,
};

describe.runIf(DATABASE_URL !== undefined)(
  'get_goal_cost_stats and get_goal_cost (RS4-3, integration, real Postgres)',
  () => {
    let pool: Pool;

    async function workspace() {
      const workspaceId = randomUUID();
      const ids = { owner: randomUUID(), builder: randomUUID(), member: randomUUID() };
      const serviceId = randomUUID();

      const inWorkspace = <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> =>
        withWorkspace(
          pool,
          { workspaceId, principalId: ids.owner },
          async (client) => {
            await client.query('set local session_replication_role = replica');
            return fn(client);
          },
          { skipRoleSwitch: true },
        );
      const raw = (sql: string, params: readonly unknown[]) =>
        inWorkspace(async (client) => (await client.query(sql, [...params])).rows);

      await raw('insert into workspaces (id, name) values ($1, $2)', [workspaceId, 'rs4-3']);
      for (const [name, id, kind, role] of [
        ['owner', ids.owner, 'human', 'owner'],
        ['builder', ids.builder, 'human', 'builder'],
        ['member', ids.member, 'human', 'member'],
        ['bot', serviceId, 'service', 'owner'],
      ]) {
        await raw(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, $3, $4, $5)`,
          [workspaceId, id, kind, role, name],
        );
      }

      const caller = (id: string, role: Role, kind: 'human' | 'service'): ResolvedCaller => ({
        channel: 'human',
        principal: { workspaceId, id, kind, role, displayName: null },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId: id,
          kind: 'web',
          onBehalfOf: id,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      });
      const callers = {
        owner: caller(ids.owner, 'owner', 'human'),
        builder: caller(ids.builder, 'builder', 'human'),
        member: caller(ids.member, 'member', 'human'),
        bot: caller(serviceId, 'owner', 'service'),
      };
      const call = (who: keyof typeof callers, name: string, params: Record<string, unknown>) =>
        dispatchCapability({ pool }, callers[who], name, params);

      async function goal(fixture: GoalFixture = {}): Promise<string> {
        const status = fixture.status ?? 'completed';
        const endedAt = fixture.endedAt ?? at('13:00:00');
        const createdAt = new Date(endedAt.getTime() - 3_600_000);
        const confirmed = fixture.confirmed ?? true;
        const id = randomUUID();
        await raw(
          `insert into goal_runs (workspace_id, id, status, outcome, outcome_basis,
             outcome_decision_id, on_behalf_of, statement, current_revision, confirmed_at,
             budget_max_tokens, budget_max_steps, budget_max_revisions,
             budget_max_wall_clock_seconds, created_at, ended_at, baselines_required, trigger_id,
             trigger_run_id, read_only)
           values ($1, $2, $3, $4, $5, $6, $7, 'a goal', $8, $9, 100000, 10, 5, 3600, $10, $11,
                   false, $12, $12, false)`,
          [
            workspaceId,
            id,
            status,
            status === 'completed' ? 'achieved' : null,
            status === 'completed' ? 'requester' : null,
            status === 'completed' ? randomUUID() : null,
            ids.member,
            confirmed ? 1 : null,
            confirmed ? createdAt : null,
            createdAt,
            status === 'running' ? null : endedAt,
            fixture.scheduled ?? null,
          ],
        );
        return id;
      }

      /** A Worker of a Task — of `goalRunId`, or of none — as the session its calls are metered
       *  under. A goal's is a step's attempt, a child Task, the planner's or a reviewer's. */
      async function worker(
        goalRunId: string | null,
        kind: 'attempt' | 'child' | 'planning' | 'review' = 'attempt',
      ): Promise<string> {
        const taskId = randomUUID();
        const sessionId = await session('worker_run');
        const own = kind === 'planning' || kind === 'review';
        const step = goalRunId !== null && !own;
        await raw(
          `insert into tasks (workspace_id, id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, goal_run_id, plan_revision, step_run_id, step_attempt,
             run_config_snapshot, purpose, planning_round_id, review_round, review_check_key,
             observe_scope, output_schema)
           values ($1, $2, 'completed', $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                   $15)`,
          [
            workspaceId,
            taskId,
            ids.member,
            randomUUID(),
            goalRunId,
            goalRunId === null ? null : 1,
            step ? randomUUID() : null,
            step && kind === 'attempt' ? 1 : null,
            step && kind === 'attempt' ? '{}' : null,
            own ? kind : null,
            kind === 'planning' ? randomUUID() : null,
            kind === 'review' ? 1 : null,
            kind === 'review' ? randomUUID() : null,
            own ? [] : null,
            own ? '{}' : null,
          ],
        );
        await raw(
          `insert into worker_runs (workspace_id, id, status, task_id, session_id, started_at,
             attempt)
           values ($1, $2, 'terminated', $3, $4, now(), 1)`,
          [workspaceId, randomUUID(), taskId, sessionId],
        );
        return sessionId;
      }

      /** A session calls are metered under: one Handle's, its `jti` the session's id here. */
      async function session(kind: 'worker_run' | 'entry'): Promise<string> {
        const sessionId = randomUUID();
        await raw(
          `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $4, $3, 'active')`,
          [workspaceId, sessionId, ids.member, kind],
        );
        await raw(
          `insert into capability_handles (workspace_id, jti, session_id, on_behalf_of, scope,
             expires_at)
           values ($1, $2, $2, $3, '[]', now())`,
          [workspaceId, sessionId, ids.member],
        );
        return sessionId;
      }

      /** As llm-proxy's report is recorded (interfaces/http/internal/llm-usage.ts). */
      const meter = (sessionId: string, calls: readonly Call[]) =>
        inWorkspace((client) =>
          recordUsage(
            client,
            calls.map((made, index) => {
              const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] =
                made.tokens ?? [100, 10];
              const startedAt = made.at ?? new Date(at('12:30:00').getTime() + index);
              return {
                workspaceId,
                sessionId,
                jti: sessionId,
                provider: made.provider ?? 'example',
                model: made.model ?? 'model-a',
                inputTokens,
                outputTokens,
                ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
                ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
                ...(made.cost === null ? {} : { costUsd: made.cost ?? 0.01 }),
                startedAt: startedAt.toISOString(),
                finishedAt: startedAt.toISOString(),
                status: made.status ?? 'completed',
                ...(made.status === 'refused'
                  ? { refusalScope: 'workspace_daily_cost' as const }
                  : {}),
                requestId: randomUUID(),
              };
            }),
            {
              resolveTurnId: async () => null,
              onRecordInserted: async (record, countedTokens) => {
                if (record.status === REFUSED_USAGE_STATUS) return;
                await recordWorkerRunUsage(client, workspaceId, record.sessionId, {
                  usedTokens: usedTokens(record),
                  countedTokens,
                });
              },
            },
          ),
        );

      const stats = async (
        params: { from?: string; before?: string } = {},
      ): Promise<GoalCostStatsWire> =>
        GoalCostStatsWireSchema.parse(await call('owner', 'get_goal_cost_stats', params));
      const cost = async (goalRunId: string): Promise<GoalCostWire> =>
        GoalCostWireSchema.parse(await call('owner', 'get_goal_cost', { goalRunId }));
      /** The tokens `get_goal` shows for it. */
      const tokensOf = async (goalRunId: string): Promise<number> =>
        (await inWorkspace((client) => readGoalRunsUsage(client, workspaceId, [goalRunId]))).get(
          goalRunId,
        )?.tokens ?? 0;

      return { call, goal, session, worker, meter, stats, cost, tokensOf };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, path.join(KERNEL_ROOT, 'migrations'));
    });
    afterAll(async () => {
      await pool.end();
    });

    it('adds up the calls of every Task of a goal by model, and no other call', async () => {
      const w = await workspace();
      const goalRunId = await w.goal();
      for (const [kind, cost] of [
        ['attempt', 0.5],
        ['attempt', 0.25],
        ['child', 0.125],
        ['planning', 0.0625],
      ] as const) {
        await w.meter(await w.worker(goalRunId, kind), [{ cost, tokens: [10, 1, 1000, 100] }]);
      }
      await w.meter(await w.worker(goalRunId, 'review'), [
        { model: 'model-b', cost: 2, tokens: [7, 5] },
        { provider: 'other', cost: 0.01, tokens: [1, 1] },
      ]);
      // A Worker outside any goal, a conversation, and another goal.
      await w.meter(await w.worker(null), [{ cost: 40 }]);
      await w.meter(await w.session('entry'), [{ cost: 50 }]);
      await w.meter(await w.worker(await w.goal()), [{ cost: 60 }]);

      expect(await w.cost(goalRunId)).toEqual({
        goalRunId,
        totals: {
          calls: 6,
          inputTokens: 48,
          outputTokens: 10,
          cacheReadTokens: 4000,
          cacheWriteTokens: 400,
          costUsd: 2.9475,
          unknownCostCalls: 0,
        },
        models: [
          {
            ...NOTHING,
            provider: 'example',
            model: 'model-b',
            calls: 1,
            inputTokens: 7,
            outputTokens: 5,
            costUsd: 2,
          },
          {
            provider: 'example',
            model: 'model-a',
            calls: 4,
            inputTokens: 40,
            outputTokens: 4,
            cacheReadTokens: 4000,
            cacheWriteTokens: 400,
            costUsd: 0.9375,
            unknownCostCalls: 0,
          },
          {
            ...NOTHING,
            provider: 'other',
            model: 'model-a',
            calls: 1,
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0.01,
          },
        ],
      });
      expect(await w.tokensOf(goalRunId)).toBe(48 + 10 + 4000 + 400);
    });

    it('reads a goal that has not ended so far, and one that made no call as nothing spent', async () => {
      const w = await workspace();
      const running = await w.goal({ status: 'running' });
      const silent = await w.goal();
      await w.meter(await w.worker(running), [{ cost: 0.5 }]);
      await w.worker(silent);
      expect((await w.cost(running)).totals.costUsd).toBe(0.5);
      expect(await w.cost(silent)).toEqual({ goalRunId: silent, totals: NOTHING, models: [] });
      const { requested } = await w.stats();
      expect(requested.completed).toEqual({ goals: 1, withCalls: 0, totals: NOTHING });
      expect(requested.models).toEqual([]);
    });

    it('counts a call whose cost is not known, and neither a refused one nor one the provider failed for nothing', async () => {
      const w = await workspace();
      const zero = [0, 0] as const;
      const costOf = async (calls: readonly Call[]) => {
        const goalRunId = await w.goal();
        await w.meter(await w.worker(goalRunId), calls);
        const { totals } = await w.cost(goalRunId);
        return [totals.calls, totals.unknownCostCalls];
      };
      expect(await costOf([{ cost: null }])).toEqual([1, 1]);
      // An answer that gave no usage: what it cost is not known.
      expect(await costOf([{ cost: null, tokens: zero }])).toEqual([1, 1]);
      expect(await costOf([{ cost: null, tokens: zero, status: 'client_closed' }])).toEqual([1, 1]);
      // A rate limit met on the way.
      expect(await costOf([{ cost: null, tokens: zero, status: 'error' }])).toEqual([1, 0]);
      // It broke off after tokens were used.
      for (const tokens of [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
        // The answer said nothing of a cache.
        [1, 0],
      ] as const) {
        expect(await costOf([{ cost: null, tokens, status: 'error' }])).toEqual([1, 1]);
      }
      expect(await costOf([{ cost: 0, tokens: zero, status: 'refused' }])).toEqual([0, 0]);

      const { requested } = await w.stats();
      expect(requested.completed).toMatchObject({ goals: 10, withCalls: 9 });
      expect(requested.completed.totals).toMatchObject({ calls: 9, unknownCostCalls: 8 });
      expect(requested.perCompletedGoal).toEqual({ goals: 1, medianUsd: null, p90Usd: null });
      expect(requested.models).toMatchObject([{ goals: 9, calls: 9 }]);
    });

    it('keeps what people asked for apart from scheduled goals, and completed ones from the rest', async () => {
      const w = await workspace();
      const spend = async (fixture: GoalFixture, cost: number) =>
        w.meter(await w.worker(await w.goal(fixture)), [{ cost }]);
      await spend({}, 1);
      await spend({ status: 'failed' }, 2);
      await spend({ status: 'cancelled' }, 4);
      await spend({ scheduled: randomUUID() }, 8);
      await spend({ scheduled: randomUUID(), status: 'cancelled' }, 16);
      // Neither is a goal that was confirmed and ended.
      await spend({ status: 'running' }, 32);
      await spend({ status: 'cancelled', confirmed: false }, 64);
      const { requested, scheduled } = await w.stats();
      const brief = (origin: typeof requested) => [
        [origin.completed.goals, origin.completed.totals.costUsd],
        [origin.notCompleted.goals, origin.notCompleted.totals.costUsd],
        origin.models.map((model) => [model.goals, model.costUsd]),
      ];
      expect(brief(requested)).toEqual([[1, 1], [2, 6], [[3, 7]]]);
      expect(brief(scheduled)).toEqual([[1, 8], [1, 16], [[2, 24]]]);
    });

    it('reads a goal’s whole cost on the day it ended, whatever day its calls were made', async () => {
      const w = await workspace();
      const spend = async (endedAt: Date, cost: number, made: Date) =>
        w.meter(await w.worker(await w.goal({ endedAt })), [{ cost, at: made }]);
      await spend(at('00:00:00'), 1, at('23:30:00', '2026-11-09'));
      await spend(at('23:59:59'), 2, at('23:30:00'));
      await spend(at('00:00:00', '2026-11-11'), 4, at('23:30:00'));
      const costIn = async (params: { from?: string; before?: string }) =>
        (await w.stats(params)).requested.completed.totals.costUsd;
      expect(await costIn({ from: DAY, before: '2026-11-11' })).toBe(3);
      expect(await costIn({ from: '2026-11-11' })).toBe(4);
      expect(await costIn({ before: DAY })).toBe(0);
      expect(await costIn({})).toBe(7);
      expect(await w.stats({ from: DAY })).toMatchObject({ from: DAY, before: null });
    });

    it('a call stamped a little before its goal was proposed is the goal’s: the two clocks differ', async () => {
      const w = await workspace();
      const goalRunId = await w.goal();
      await w.meter(await w.worker(goalRunId), [{ cost: 1, at: at('11:59:58') }]);
      expect((await w.cost(goalRunId)).totals.costUsd).toBe(1);
    });

    it(`gives the median and the 90th percentile of completed goals with a known cost, from ${STATS_MINIMUM_SAMPLE} on`, async () => {
      const w = await workspace();
      const spend = async (fixture: GoalFixture, calls: readonly Call[]) =>
        w.meter(await w.worker(await w.goal(fixture)), calls);
      // None of these is what a goal cost: too little is known, it was given up, or it made no call.
      await spend({}, [{ cost: 100 }, { cost: null }]);
      await spend({ status: 'cancelled' }, [{ cost: 0.0001 }]);
      await spend({}, [{ cost: 0, tokens: [0, 0], status: 'refused' }]);
      for (let index = 1; index < STATS_MINIMUM_SAMPLE; index += 1) {
        // Two calls each, one of them a rate limit.
        await spend({}, [{ cost: index }, { cost: null, tokens: [0, 0], status: 'error' }]);
      }
      expect((await w.stats()).requested.perCompletedGoal).toEqual({
        goals: 9,
        medianUsd: null,
        p90Usd: null,
      });
      await spend({}, [{ cost: 4 }, { cost: 6, model: 'model-b' }]);
      const { requested } = await w.stats();
      expect(requested.perCompletedGoal.goals).toBe(10);
      expect(requested.perCompletedGoal.medianUsd).toBeCloseTo(5.5, 9);
      expect(requested.perCompletedGoal.p90Usd).toBeCloseTo(9.1, 9);
      expect(requested.completed).toMatchObject({ goals: 12, withCalls: 11 });
    });

    it('is the owner’s alone, and a person’s: not a builder’s, the requester’s or a service’s', async () => {
      const w = await workspace();
      const goalRunId = await w.goal();
      for (const [name, params] of [
        ['get_goal_cost_stats', {}],
        ['get_goal_cost', { goalRunId }],
      ] as const) {
        for (const who of ['builder', 'member', 'bot'] as const) {
          await expect(w.call(who, name, params), `${who} ${name}`).rejects.toMatchObject({
            name: 'ForbiddenError',
          });
        }
        await expect(w.call('owner', name, params)).resolves.toBeDefined();
      }
    });

    it('a goal that is not there, or is another workspace’s, is not found', async () => {
      const w = await workspace();
      const other = await workspace();
      for (const goalRunId of [randomUUID(), await other.goal()]) {
        await expect(w.call('owner', 'get_goal_cost', { goalRunId })).rejects.toBeInstanceOf(
          GoalRunNotFoundError,
        );
      }
      // Nor is what it spent in the other's sums.
      await other.meter(await other.worker(await other.goal()), [{ cost: 3 }]);
      expect((await w.stats()).requested.completed.goals).toBe(0);
    });

    it('over goals at random: each one’s tokens are `get_goal`’s, the parts add up, and scheduled goals cost what the days say', async () => {
      const random = randomOf(Number(process.env.SEED ?? 20270101));
      const pick = <T>(values: readonly T[]): T =>
        values[Math.floor(random() * values.length)] as T;
      const w = await workspace();
      const triggerId = randomUUID();
      const today = new Date();
      const scheduledCosts: GoalCostWire[] = [];
      const ended = { requested: [] as string[], scheduled: [] as string[] };
      for (let index = 0; index < 40; index += 1) {
        const scheduled = random() < 0.5;
        const status = pick(['completed', 'completed', 'failed', 'cancelled', 'running'] as const);
        const goalRunId = await w.goal({
          status,
          endedAt: today,
          ...(scheduled ? { scheduled: triggerId } : {}),
        });
        if (status !== 'running') ended[scheduled ? 'scheduled' : 'requested'].push(goalRunId);
        for (let run = Math.floor(random() * 4); run > 0; run -= 1) {
          const kind = pick(['attempt', 'child', 'planning', 'review'] as const);
          await w.meter(
            await w.worker(goalRunId, kind),
            Array.from({ length: Math.floor(random() * 4) }, (_, n): Call => {
              const callStatus = pick([
                'completed',
                'completed',
                'error',
                'client_closed',
              ] as const);
              const tokens = () => (random() < 0.3 ? 0 : Math.floor(random() * 5000));
              return {
                provider: pick(['p', 'q']),
                model: pick(['m', 'n', 'o']),
                status: callStatus,
                tokens: [tokens(), tokens(), tokens(), tokens()],
                cost: random() < 0.2 ? null : Math.floor(random() * 1e6) / 1e6,
                at: new Date(today.getTime() - 1000 * (n + 1)),
              };
            }),
          );
        }
        const costs = await w.cost(goalRunId);
        if (scheduled) scheduledCosts.push(costs);
        const { totals, models } = costs;
        expect(
          totals.inputTokens +
            totals.outputTokens +
            totals.cacheReadTokens +
            totals.cacheWriteTokens,
        ).toBe(await w.tokensOf(goalRunId));
        expect(models.reduce((sum, model) => sum + model.calls, 0)).toBe(totals.calls);
        expect(models.reduce((sum, model) => sum + model.costUsd, 0)).toBeCloseTo(
          totals.costUsd,
          9,
        );
      }
      // The same calls as the days split by scheduled task show for these goals' task.
      const days = (await w.call('owner', 'get_llm_usage_daily', {
        days: 2,
        groupBy: 'trigger',
      })) as WorkspaceLlmUsageDailyWire;
      const byTrigger = days.groups.find((group) => group.kind === 'trigger');
      for (const figure of ['calls', 'inputTokens', 'outputTokens', 'costUsd'] as const) {
        expect(
          scheduledCosts.reduce((sum, goal) => sum + goal.totals[figure], 0),
          figure,
        ).toBeCloseTo(byTrigger?.[figure] ?? Number.NaN, 6);
      }

      const stats = await w.stats();
      for (const origin of ['requested', 'scheduled'] as const) {
        const { completed, notCompleted, models } = stats[origin];
        const each = await Promise.all(ended[origin].map((id) => w.cost(id)));
        expect(completed.goals + notCompleted.goals).toBe(each.length);
        expect(completed.withCalls + notCompleted.withCalls).toBe(
          each.filter((goal) => goal.totals.calls > 0).length,
        );
        for (const figure of ['calls', 'cacheReadTokens', 'costUsd', 'unknownCostCalls'] as const) {
          const spent = each.reduce((sum, goal) => sum + goal.totals[figure], 0);
          expect(completed.totals[figure] + notCompleted.totals[figure]).toBeCloseTo(spent, 6);
          expect(models.reduce((sum, model) => sum + model[figure], 0)).toBeCloseTo(spent, 6);
        }
        for (const model of models) {
          expect(model.goals).toBe(
            each.filter((goal) =>
              goal.models.some((m) => m.provider === model.provider && m.model === model.model),
            ).length,
          );
        }
      }
    });
  },
);
