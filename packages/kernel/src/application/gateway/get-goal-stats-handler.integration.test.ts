import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CapabilityScope,
  type GoalCheckShapeStatsWire,
  type GoalOriginStatsWire,
  type GoalStatsWire,
  GoalStatsWireSchema,
  type ProcedureCheckStatsWire,
  ProcedureStatsWireSchema,
  type Role,
  STATS_MINIMUM_SAMPLE,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { createGoalRun } from '../goal/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/get-goal-stats-handler.integration.test: DB-gated (real Postgres; auto-skip without
 * DATABASE_URL) — `get_goal_stats` (RS4 and AN5, docs/goal-stats-read-models-design-2027-01-01.md): who
 * may call it, and how it counts; and the checks of `get_procedure_stats`, counted by the same module. The goals are written with the guards off, as other modules' write
 * paths end them; each is built to be of one class, so what is expected is counted while building and
 * never by the code under test. What a person's act leaves in the audit log is taken from the real
 * capabilities once (`confirm_goal` … `end_goal`), so a change of those records fails here.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const GATE = '11111111-1111-4111-8111-111111111111';
const LOST_GATE = '22222222-2222-4222-8222-222222222222';
const EXPECT = { path: 'State.Running', op: 'eq', value: true };
/** Synthetic: what must never leave in the answer. */
const SECRET_PARAM = 'param-nobody-may-read';
const FREE_LINK_TYPE = 'words of the plan author';

const observe = (key: string, extra: Record<string, unknown> = {}) => ({
  kind: 'observe_predicate',
  key,
  check: {
    gatekeeperId: GATE,
    operation: 'container.inspect',
    params: { name: SECRET_PARAM },
    expect: EXPECT,
  },
  ...extra,
});
const absent = (key: string) => ({
  kind: 'observe_absent',
  key,
  check: { gatekeeperId: LOST_GATE, operation: 'container.inspect', params: { name: 'x' } },
});
const factOf = (key: string, linkType: string) => ({
  kind: 'fact_predicate',
  key,
  fact: {
    linkType,
    source: { objectType: 'Host', identity: { name: 'a' } },
    target: { objectType: 'Container', identity: { name: 'b' } },
  },
});

type Check = ReturnType<typeof observe> | ReturnType<typeof absent> | ReturnType<typeof factOf>;
type Look = 'held' | 'notHeld' | 'undetermined' | 'noFact' | 'notSeen';

interface GoalFixture {
  readonly status?: 'completed' | 'cancelled' | 'failed';
  readonly outcome?: 'achieved' | 'not_achieved' | 'reported';
  readonly basis?: 'verified_by_check' | 'requester' | 'reviewer_assessed';
  /** The accepted revisions' checks, oldest first. */
  readonly revisions?: readonly (readonly Check[])[];
  /** The checks of a revision turned down before the last accepted one. */
  readonly turnedDown?: readonly Check[];
  readonly looks?: readonly {
    readonly check: Check;
    readonly seen: Look;
    readonly afterStepsStarted?: boolean;
  }[];
  /** The last round, by check key. */
  readonly round?: Readonly<Record<string, 'passed' | 'failed' | 'unavailable'>>;
  /** The round before it. */
  readonly earlierRound?: Readonly<Record<string, 'passed' | 'failed' | 'unavailable'>>;
  readonly overridden?: readonly string[];
  readonly refuted?: 'wrong_at_completion' | 'surfaced_later' | 'not_by_this_run';
  readonly withdrawn?: boolean;
  readonly baselinesRequired?: boolean;
  readonly scheduled?: boolean;
  /** The Procedure and version it was made from; `true`: some other. */
  readonly fromProcedure?: boolean | readonly [procedureId: string, version: number];
  /** `false`: it ended as a proposal nobody confirmed. */
  readonly confirmed?: boolean;
  /** The step's Worker can act. */
  readonly acts?: boolean;
  readonly endedAt?: Date;
}

/** Confirmed at noon, ended an hour later. */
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

describe.runIf(DATABASE_URL !== undefined)(
  'get_goal_stats and the checks of get_procedure_stats (RS4, AN5, integration, real Postgres)',
  () => {
    let pool: Pool;

    /** One workspace of its own, so that each test counts only what it made. */
    async function workspace() {
      const workspaceId = randomUUID();
      const principals: Record<Role, string> = {
        owner: randomUUID(),
        builder: randomUUID(),
        operator: randomUUID(),
        member: randomUUID(),
        auditor: randomUUID(),
      };
      const serviceId = randomUUID();
      const reader = randomUUID();
      const actor = randomUUID();

      const raw = async <T = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<T[]> =>
        withWorkspace(
          pool,
          { workspaceId, principalId: principals.owner },
          async (client) => {
            await client.query('set local session_replication_role = replica');
            return (await client.query(sql, [...params])).rows as T[];
          },
          { skipRoleSwitch: true },
        );

      await raw('insert into workspaces (id, name) values ($1, $2)', [workspaceId, 'rs4']);
      for (const [role, id] of Object.entries(principals)) {
        await raw(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $3)`,
          [workspaceId, id, role],
        );
      }
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'service', 'owner', 'bot')`,
        [workspaceId, serviceId],
      );
      for (const [id, capabilities] of [
        [reader, ['observe_operation']],
        [actor, ['request_action']],
      ] as const) {
        await raw(
          `insert into worker_definitions (workspace_id, id, version, kind, status, definition,
             proposed_by)
           values ($1, $2, 1, 'worker', 'published', $3, $4)`,
          [
            workspaceId,
            id,
            JSON.stringify({ name: `w-${id.slice(0, 8)}`, capabilities }),
            principals.owner,
          ],
        );
      }
      await raw(
        `insert into objects (workspace_id, id, object_type, properties)
         values ($1, $2, 'Gatekeeper', $3)`,
        [workspaceId, GATE, JSON.stringify({ name: 'docker-a' })],
      );

      const human = (role: Role, kind: 'human' | 'service' = 'human'): ResolvedCaller => ({
        channel: 'human',
        principal: {
          workspaceId,
          id: kind === 'human' ? principals[role] : serviceId,
          kind,
          role,
          displayName: null,
        },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId: principals[role],
          kind: 'web',
          onBehalfOf: principals[role],
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      });

      /** As a builder who takes no part in anything reads it — and as an owner does: some tables
       *  show a reader only their own rows, and no count may depend on that. */
      const stats = async (params: { from?: string; before?: string } = {}) => {
        const [asBuilder, asOwner] = await Promise.all(
          (['builder', 'owner'] as const).map((role) =>
            dispatchCapability({ pool }, human(role), 'get_goal_stats', params),
          ),
        );
        expect(asBuilder).toEqual(asOwner);
        return asBuilder as GoalStatsWire;
      };

      async function goal(fixture: GoalFixture): Promise<string> {
        const status = fixture.status ?? 'completed';
        const endedAt = fixture.endedAt ?? at('13:00:00');
        const confirmedAt = new Date(endedAt.getTime() - 3_600_000);
        const revisions = fixture.revisions ?? [[]];
        const source =
          fixture.fromProcedure === true ? ([randomUUID(), 1] as const) : fixture.fromProcedure;
        const plans = revisions.map((acceptance) => ({ acceptance, decided: 'accepted' }));
        if (fixture.turnedDown) {
          plans.splice(-1, 0, { acceptance: fixture.turnedDown, decided: 'rejected' });
        }
        const outcome = status === 'completed' ? (fixture.outcome ?? 'achieved') : null;
        // A read-only run that only reported: no outcome is stored.
        const judged = outcome === 'reported' ? null : outcome;
        const basis = judged ? (fixture.basis ?? 'requester') : null;
        const decisionId = randomUUID();
        const [row] = await raw<{ id: string }>(
          `insert into goal_runs (workspace_id, status, outcome, outcome_basis, outcome_decision_id,
             on_behalf_of, statement, current_revision, confirmed_at, budget_max_tokens,
             budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds, created_at,
             ended_at, baselines_required, trigger_id, trigger_run_id, read_only)
           values ($1, $2, $3, $4, $5, $6, 'a goal', $7, $8, 100000, 10, 5, 3600, $13, $9, $10,
                   $11, $11, $12)
           returning id`,
          [
            workspaceId,
            status,
            judged,
            basis,
            basis === 'requester' ? decisionId : null,
            principals.member,
            fixture.confirmed === false ? null : plans.length,
            fixture.confirmed === false ? null : confirmedAt,
            endedAt,
            fixture.baselinesRequired ?? true,
            fixture.scheduled ? randomUUID() : null,
            outcome === 'reported',
            confirmedAt,
          ],
        );
        const goalRunId = row?.id as string;
        if (basis === 'requester') {
          await raw(
            `insert into decisions (workspace_id, id, status, activity_id, rationale, decided_by)
             values ($1, $2, 'approved', $3, $4, $5)`,
            [
              workspaceId,
              decisionId,
              randomUUID(),
              JSON.stringify({
                overriddenChecks: (fixture.overridden ?? []).map((checkKey) => ({ checkKey })),
              }),
              principals.member,
            ],
          );
        }
        for (const [index, { acceptance, decided }] of plans.entries()) {
          await raw(
            `insert into plan_revisions (workspace_id, goal_run_id, revision, based_on_revision,
               status, plan, proposed_by, decided_by, decided_at, source_procedure_id,
               source_procedure_version)
             values ($1, $2, $3, nullif($3 - 1, 0), $8, $4, $5, $5, now(), $6, $7)`,
            [
              workspaceId,
              goalRunId,
              index + 1,
              JSON.stringify({
                steps: [
                  {
                    key: 's1',
                    worker: { definitionId: fixture.acts ? actor : reader, version: 1 },
                    input: {},
                  },
                ],
                ...(acceptance.length > 0 ? { acceptance } : {}),
              }),
              principals.member,
              (index === 0 && source && source[0]) || null,
              (index === 0 && source && source[1]) || null,
              decided,
            ],
          );
        }
        for (const [index, { check, seen, afterStepsStarted }] of (fixture.looks ?? []).entries()) {
          if (check.kind === 'observe_absent') {
            await raw(
              `insert into goal_absence_baselines (workspace_id, goal_run_id, check_key, take,
                 observation_check, status, attempts, first_attempt_at, observation_id, settled_at)
               values ($1, $2, $3, $4, $5, $6, 1, now(), $7, now())`,
              [
                workspaceId,
                goalRunId,
                check.key,
                index + 1,
                JSON.stringify('check' in check ? check.check : null),
                seen === 'held'
                  ? 'never_seen_present'
                  : seen === 'notHeld'
                    ? 'seen_present'
                    : 'unavailable',
                seen === 'notSeen' ? null : randomUUID(),
              ],
            );
            continue;
          }
          const isFact = check.kind === 'fact_predicate';
          const settled =
            seen === 'held' ? 'satisfied' : seen === 'notSeen' ? 'unavailable' : 'unsatisfied';
          const code =
            seen === 'noFact'
              ? 'fact_not_observed'
              : seen === 'undetermined'
                ? 'predicate_undetermined'
                : seen === 'notSeen'
                  ? 'refused'
                  : null;
          const sawFact = isFact && (seen === 'held' || seen === 'notHeld');
          await raw(
            `insert into goal_check_baselines (workspace_id, goal_run_id, check_key, take, kind,
               observation_check, fact_check, status, attempts, first_attempt_at, observation_id,
               fact_id, fact_confirmed_at, after_steps_started, last_error, settled_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 1, now(), $9, $10, $11, $12, $13, now())`,
            [
              workspaceId,
              goalRunId,
              check.key,
              index + 1,
              check.kind,
              'check' in check ? JSON.stringify(check.check) : null,
              'fact' in check ? JSON.stringify(check.fact) : null,
              settled,
              !isFact && settled !== 'unavailable' ? randomUUID() : null,
              sawFact ? randomUUID() : null,
              sawFact ? new Date() : null,
              afterStepsStarted ?? false,
              code,
            ],
          );
        }
        const rounds = [fixture.earlierRound, fixture.round].filter((round) => round !== undefined);
        const verified = rounds.flatMap((round, index) =>
          (revisions.at(-1) ?? []).map((check) => ({
            check,
            round: index + 1,
            checkStatus: round[check.key],
          })),
        );
        for (const { check, round, checkStatus } of verified) {
          if (!checkStatus) continue;
          const isFact = check.kind === 'fact_predicate';
          const shown = checkStatus !== 'unavailable';
          await raw(
            `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
               plan_revision, kind, observation_check, fact_check, status, observation_id, fact_id,
               last_error, settled_at)
             values ($1, $2, $12, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())`,
            [
              workspaceId,
              goalRunId,
              check.key,
              plans.length,
              check.kind,
              'check' in check ? JSON.stringify(check.check) : null,
              'fact' in check ? JSON.stringify(check.fact) : null,
              checkStatus,
              !isFact && shown ? randomUUID() : null,
              isFact && shown ? randomUUID() : null,
              shown ? null : 'refused',
              round,
            ],
          );
        }
        if (fixture.refuted) {
          await raw(
            `insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by,
               given_at, withdrawn_by, withdrawn_at)
             values ($1, $2, $3, 'it was not', $4, $5, $6, $7)`,
            [
              workspaceId,
              goalRunId,
              fixture.refuted,
              principals.member,
              at('12:00:00', '2026-12-01'),
              fixture.withdrawn ? principals.member : null,
              fixture.withdrawn ? at('12:30:00', '2026-12-01') : null,
            ],
          );
        }
        return goalRunId;
      }

      /** A Procedure with `versions` versions; how each did is asked as `stats` asks. */
      async function procedure(versions: number) {
        const id = randomUUID();
        for (let version = 1; version <= versions; version += 1) {
          await raw(
            `insert into procedures (workspace_id, id, version, status, name, description, steps,
               proposed_by)
             values ($1, $2, $3, $4, 'p', 'd', '[]', $5)`,
            [workspaceId, id, version, version < versions ? 'deprecated' : 'published', actor],
          );
        }
        const checks = async (): Promise<Map<number, ProcedureCheckStatsWire[]>> => {
          const [asBuilder, asOwner] = await Promise.all(
            (['builder', 'owner'] as const).map((role) =>
              dispatchCapability({ pool }, human(role), 'get_procedure_stats', { procedureId: id }),
            ),
          );
          expect(asBuilder).toEqual(asOwner);
          const { versions: read } = ProcedureStatsWireSchema.parse(asBuilder);
          return new Map(read.map((row) => [row.version, row.checks]));
        };
        return { id, checks };
      }

      /** One audit record. */
      async function audit(input: {
        readonly action: string;
        readonly resourceId: string;
        readonly at: Date;
        readonly by?: string;
        readonly through?: string | null;
        readonly payload?: Record<string, unknown>;
      }): Promise<void> {
        await raw(
          `insert into audit_records (workspace_id, actor_principal_id, action, resource_type,
             resource_id, payload, created_at, acting_through)
           values ($1, $2, $3, 'x', $4, $5, $6, $7)`,
          [
            workspaceId,
            input.by ?? principals.member,
            input.action,
            input.resourceId,
            JSON.stringify(input.payload ?? {}),
            input.at,
            input.through === undefined ? 'person' : input.through,
          ],
        );
      }

      /** What a person's call leaves: a record under its name, and one of each move it made. */
      async function act(
        capability: string,
        moves: readonly (readonly [action: string, resourceId: string])[],
        when: Date,
        by = principals.member,
      ): Promise<void> {
        const resourceId = moves[0]?.[1] ?? randomUUID();
        for (const [action, id] of [...moves, [capability, resourceId] as const]) {
          await audit({ action, resourceId: id, at: when, by });
        }
      }

      return {
        workspaceId,
        principals,
        serviceId,
        reader,
        actor,
        raw,
        human,
        stats,
        procedure,
        goal,
        audit,
        act,
      };
    }

    const requestedOf = async (
      w: Awaited<ReturnType<typeof workspace>>,
    ): Promise<GoalOriginStatsWire> => (await w.stats()).requested;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    afterAll(async () => {
      await pool.end();
    });

    it('answers an owner and a builder on the human channel, and nobody else', async () => {
      const w = await workspace();
      const call = (caller: ResolvedCaller) =>
        dispatchCapability({ pool }, caller, 'get_goal_stats', {});
      for (const role of ['owner', 'builder'] as const) {
        expect(GoalStatsWireSchema.parse(await call(w.human(role)))).toBeDefined();
      }
      for (const role of ['operator', 'member', 'auditor'] as const) {
        await expect(call(w.human(role))).rejects.toBeInstanceOf(ForbiddenError);
      }
      // A service Principal's API key reaches the human channel, whatever its role.
      await expect(call(w.human('owner', 'service'))).rejects.toBeInstanceOf(ForbiddenError);
      const now = Math.floor(Date.now() / 1000);
      const scope: CapabilityScope = { capabilities: ['get_goal_stats'], resources: {} };
      await expect(
        call({
          channel: 'handle',
          claims: {
            ws: w.workspaceId,
            sid: randomUUID(),
            obo: w.principals.owner,
            scope,
            jti: randomUUID(),
            iat: now,
            exp: now + 600,
          },
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('takes whole days only, and counts a goal on the UTC day it ended', async () => {
      const w = await workspace();
      await w.goal({ endedAt: at('23:59:59.999', '2026-11-09') });
      await w.goal({ endedAt: at('00:00:00', '2026-11-10') });
      await w.goal({ endedAt: at('00:00:00', '2026-11-11') });
      const ended = async (params: { from?: string; before?: string }) =>
        (await w.stats(params)).requested.goals.ended;
      expect(await ended({})).toBe(3);
      expect(await ended({ from: '2026-11-10' })).toBe(2);
      expect(await ended({ before: '2026-11-10' })).toBe(1);
      expect(await ended({ from: '2026-11-10', before: '2026-11-11' })).toBe(1);
      const refused = (params: Record<string, string>) =>
        expect(
          dispatchCapability({ pool }, w.human('owner'), 'get_goal_stats', params),
        ).rejects.toThrow();
      await refused({ from: '2026-11-10T12:00:00Z' });
      await refused({ from: '0000-01-01' });
      await refused({ from: '2026-02-30' });
    });

    it('is all zeros, and no share or time, in a workspace where no goal ever started', async () => {
      const w = await workspace();
      await w.goal({ status: 'cancelled', confirmed: false, revisions: [[observe('c1')]] });
      const empty = await w.stats();
      expect(empty.requested.goals.ended).toBe(0);
      expect(empty.requested.platformChecked.total).toBe(0);
      expect(empty.requested.interventions).toMatchObject({
        goals: 0,
        steer: { acts: 0, goals: 0 },
      });
      expect(empty.checkShapes).toEqual([]);
      expect(empty.actionApprovals).toEqual({
        approved: 0,
        rejected: 0,
        expired: 0,
        medianSeconds: null,
        p90Seconds: null,
      });
      expect(empty.skillPublishes.published).toBe(0);
      expect(empty.delegation.direct).toBe(0);
    });

    describe('the goals the platform could check', () => {
      const change = observe('c1');
      const hold = observe('h1', { intent: 'hold' });
      const revised = observe('c1', {
        check: { gatekeeperId: GATE, operation: 'container.list', expect: EXPECT },
      });

      const revisedKey = observe('c2');

      it.each<[string, GoalFixture, keyof GoalOriginStatsWire['platformChecked']]>([
        [
          'seen not to hold, then passed',
          {
            basis: 'verified_by_check',
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'passed' },
          },
          'achieved',
        ],
        [
          'passed, and a confirmation on top',
          {
            revisions: [[change, hold]],
            looks: [
              { check: change, seen: 'undetermined' },
              { check: hold, seen: 'held' },
            ],
            round: { c1: 'passed', h1: 'passed' },
          },
          'achieved',
        ],
        [
          'achieved over a check that failed',
          {
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'failed' },
            overridden: ['c1'],
          },
          'onRequesterWord',
        ],
        [
          'passed and refuted since',
          {
            basis: 'verified_by_check',
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'passed' },
            refuted: 'surfaced_later',
          },
          'refuted',
        ],
        [
          'passed and a refutation taken back',
          {
            basis: 'verified_by_check',
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'passed' },
            refuted: 'surfaced_later',
            withdrawn: true,
          },
          'achieved',
        ],
        [
          'ended not achieved',
          {
            outcome: 'not_achieved',
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
          },
          'notAchieved',
        ],
        [
          'an absence check whose thing was there, on a run from before the other baselines',
          {
            basis: 'verified_by_check',
            baselinesRequired: false,
            revisions: [[absent('a1')]],
            looks: [{ check: absent('a1'), seen: 'notHeld' }],
            round: { a1: 'passed' },
          },
          'achieved',
        ],
        [
          'a check that held already, revised into one that did not',
          {
            basis: 'verified_by_check',
            revisions: [[change], [factOf('c1', 'runs_on')]],
            looks: [
              { check: change, seen: 'held' },
              { check: factOf('c1', 'runs_on'), seen: 'noFact' },
            ],
            round: { c1: 'passed' },
          },
          'achieved',
        ],
        [
          'an absence check revised into another kind under its key, and looked at again',
          {
            basis: 'verified_by_check',
            revisions: [[absent('c1')], [change]],
            looks: [
              { check: absent('c1'), seen: 'notHeld' },
              { check: change, seen: 'notHeld' },
            ],
            round: { c1: 'passed' },
          },
          'achieved',
        ],
        [
          'a check revised into an absence check under its key, and looked at again',
          {
            basis: 'verified_by_check',
            revisions: [[change], [absent('c1')]],
            looks: [
              { check: change, seen: 'notHeld' },
              { check: absent('c1'), seen: 'notHeld' },
            ],
            round: { c1: 'passed' },
          },
          'achieved',
        ],
        [
          'its checks passed, recorded while it was paused before it was confirmed',
          {
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'unavailable' },
          },
          'notConfirmed',
        ],
        [
          'refuted since, over a check that had failed',
          {
            revisions: [[change]],
            looks: [{ check: change, seen: 'notHeld' }],
            round: { c1: 'failed' },
            overridden: ['c1'],
            refuted: 'wrong_at_completion',
          },
          'refuted',
        ],
        [
          'a check a revision added, looked at once the work had begun',
          {
            basis: 'verified_by_check',
            revisions: [[change], [change, revisedKey]],
            looks: [
              { check: change, seen: 'notHeld' },
              { check: revisedKey, seen: 'notHeld', afterStepsStarted: true },
            ],
            round: { c1: 'passed', c2: 'passed' },
          },
          'achieved',
        ],
        [
          'a check that held at first, and no longer when the goal went on',
          {
            basis: 'verified_by_check',
            revisions: [[change]],
            looks: [
              { check: change, seen: 'held' },
              { check: change, seen: 'notHeld' },
            ],
            round: { c1: 'passed' },
          },
          'achieved',
        ],
        [
          'a look that failed, taken again once the goal went on',
          {
            outcome: 'not_achieved',
            revisions: [[change]],
            looks: [
              { check: change, seen: 'notSeen' },
              { check: change, seen: 'notHeld' },
            ],
          },
          'notAchieved',
        ],
      ])('%s', async (_name, fixture, counted) => {
        const w = await workspace();
        await w.goal(fixture);
        const { platformChecked } = await requestedOf(w);
        expect(platformChecked).toMatchObject({ total: 1, [counted]: 1 });
        const { achieved, notAchieved, refuted, onRequesterWord, notConfirmed } = platformChecked;
        expect(achieved + notAchieved + refuted + onRequesterWord + notConfirmed).toBe(1);
        expect(new Set(Object.values(platformChecked.notCheckable))).toEqual(new Set([0]));
        const late = fixture.looks?.some((look) => look.afterStepsStarted) ?? false;
        expect(platformChecked.lookedAtLate).toBe(late ? 1 : 0);
      });

      it.each<[string, GoalFixture, keyof GoalOriginStatsWire['platformChecked']['notCheckable']]>([
        ['no check, and nothing it can act with', {}, 'noPlatformCheck'],
        ['no check, and a step that can act', { acts: true }, 'noPlatformCheckActing'],
        [
          'only a check that is to still hold',
          {
            revisions: [[hold]],
            looks: [{ check: hold, seen: 'held' }],
            round: { h1: 'passed' },
          },
          'holdOnly',
        ],
        [
          'a check that held before the work',
          {
            outcome: 'not_achieved',
            revisions: [[change]],
            looks: [{ check: change, seen: 'held' }],
          },
          'alreadyTrue',
        ],
        [
          'one check that held and one that could not be seen',
          {
            outcome: 'not_achieved',
            revisions: [[change, absent('a1')]],
            looks: [
              { check: absent('a1'), seen: 'notSeen' },
              { check: change, seen: 'held' },
            ],
          },
          'alreadyTrue',
        ],
        [
          'a run from before the baselines',
          {
            basis: 'verified_by_check',
            baselinesRequired: false,
            revisions: [[change]],
            round: { c1: 'passed' },
          },
          'notRecorded',
        ],
        [
          'a look the gate refused',
          {
            outcome: 'not_achieved',
            revisions: [[change]],
            looks: [{ check: change, seen: 'notSeen' }],
          },
          'notSeen',
        ],
        [
          'a check that is to still hold, and did not before the work',
          {
            outcome: 'not_achieved',
            revisions: [[change, hold]],
            looks: [
              { check: change, seen: 'notHeld' },
              { check: hold, seen: 'undetermined' },
            ],
          },
          'holdBroken',
        ],
        [
          'ended before the platform had looked',
          { outcome: 'not_achieved', revisions: [[change]] },
          'notLookedAt',
        ],
        [
          'ended before the platform had looked at the check as it was revised',
          {
            outcome: 'not_achieved',
            revisions: [[change], [revised]],
            looks: [{ check: change, seen: 'notHeld' }],
          },
          'notLookedAt',
        ],
        [
          'revised back to a check it had looked at before another',
          {
            outcome: 'not_achieved',
            revisions: [[change], [revised], [change]],
            looks: [
              { check: change, seen: 'notHeld' },
              { check: revised, seen: 'notHeld' },
            ],
          },
          'notLookedAt',
        ],
      ])('left out: %s', async (_name, fixture, reason) => {
        const w = await workspace();
        await w.goal(fixture);
        const { platformChecked } = await requestedOf(w);
        expect(platformChecked.total).toBe(0);
        const counted = Object.entries(platformChecked.notCheckable).filter(([, n]) => n > 0);
        expect(counted).toEqual([[reason, 1]]);
      });
    });

    it('counts refutations by what the goal rested on and by cause, and never one taken back', async () => {
      const w = await workspace();
      await w.goal({ basis: 'requester', refuted: 'wrong_at_completion' });
      await w.goal({ basis: 'requester' });
      await w.goal({ basis: 'reviewer_assessed', refuted: 'not_by_this_run' });
      await w.goal({ basis: 'reviewer_assessed', refuted: 'surfaced_later', withdrawn: true });
      await w.goal({ outcome: 'not_achieved' });
      const { refutations } = await requestedOf(w);
      expect(refutations).toEqual({
        achieved: 4,
        refuted: 2,
        byBasis: expect.arrayContaining([
          { basis: 'requester', achieved: 2, refuted: 1 },
          { basis: 'reviewer_assessed', achieved: 2, refuted: 1 },
          { basis: 'verified_by_check', achieved: 0, refuted: 0 },
        ]),
        byCause: [
          { cause: 'wrong_at_completion', refuted: 1 },
          { cause: 'surfaced_later', refuted: 0 },
          { cause: 'not_by_this_run', refuted: 1 },
        ],
      });
    });

    describe('what people did in between', () => {
      it('counts a call that moved something of the goal once, as the kind of its capability', async () => {
        const w = await workspace();
        const goalRunId = await w.goal({});
        const [revision] = await w.raw<{ id: string }>(
          'select id from plan_revisions where workspace_id = $1 and goal_run_id = $2',
          [w.workspaceId, goalRunId],
        );
        const revisionId = revision?.id as string;
        const stepRunId = randomUUID();
        await w.raw(
          `insert into step_runs (workspace_id, id, goal_run_id, step_key, introduced_in_revision,
             status, attempt_count, ended_at)
           values ($1, $2, $3, 's1', 1, 'succeeded', 1, now())`,
          [w.workspaceId, stepRunId, goalRunId],
        );
        const requestId = randomUUID();
        await w.raw(
          `insert into action_requests (workspace_id, id, status, gatekeeper_id, action_kind,
             blast_radius, policy_decision, on_behalf_of, actor_runtime, step_run_id)
           values ($1, $2, 'executed', $3, 'x', 'low', 'allow', $4, 'worker', $5)`,
          [w.workspaceId, requestId, GATE, w.principals.member, stepRunId],
        );
        const { owner } = w.principals;
        await w.act('approve', [['action_request.approve', requestId]], at('12:10:00'));
        // The owner's counts too, at the very same instant as well.
        await w.act('approve', [['action_request.approve', requestId]], at('12:10:00'), owner);
        // Refusing a checkpoint pauses the goal with it.
        await w.act(
          'decide_step_approval',
          [
            ['step_run.fail', stepRunId],
            ['goal_run.pause', goalRunId],
          ],
          at('12:20:00'),
        );
        await w.act('resume_goal', [['goal_run.resume', goalRunId]], at('12:30:00'));
        // The end itself, at the instant the goal ended: it turns the proposed revision down too.
        await w.act(
          'end_goal',
          [
            ['goal_run.complete', goalRunId],
            ['plan_revision.reject', revisionId],
          ],
          at('13:00:00'),
        );

        // None of these is one. Nothing moved: a second click.
        await w.act('pause_goal', [], at('12:31:00'));
        // The opening confirmation, and anything before it or after the end.
        await w.act('confirm_goal', [['goal_run.confirm', goalRunId]], at('12:00:00'));
        await w.act('pause_goal', [['goal_run.pause', goalRunId]], at('11:59:00'));
        await w.act('pause_goal', [['goal_run.pause', goalRunId]], at('12:00:00'));
        await w.act('refute_goal', [['goal_run.refute', goalRunId]], at('15:00:00'));
        // The closing confirmation.
        await w.act('confirm_goal_acceptance', [['goal_run.complete', goalRunId]], at('12:59:00'));
        // The platform's own moves name the requester as their actor.
        const pause = { action: 'goal_run.pause', resourceId: goalRunId };
        await w.audit({ ...pause, at: at('12:41:00'), through: 'system' });
        // An agent's call for the person, a service's with its API key, and a move with no call.
        for (const call of [
          { at: at('12:42:00'), through: 'entry_agent' },
          { at: at('12:43:00'), by: w.serviceId },
        ]) {
          await w.audit({ ...pause, ...call });
          await w.audit({ action: 'pause_goal', resourceId: goalRunId, ...call });
        }
        await w.audit({ ...pause, at: at('12:44:00') });
        // Another goal's.
        await w.act('pause_goal', [['goal_run.pause', randomUUID()]], at('12:45:00'));

        expect((await requestedOf(w)).interventions).toEqual({
          goals: 1,
          goalsWithNone: 0,
          gate: { acts: 3, goals: 1 },
          steer: { acts: 1, goals: 1 },
          stop: { acts: 1, goals: 1 },
        });
      });

      it('reads the records the real capabilities leave', async () => {
        const w = await workspace();
        const member = w.human('member');
        const created = await withWorkspace(
          pool,
          { workspaceId: w.workspaceId, principalId: w.principals.member },
          (client) =>
            createGoalRun(client, w.workspaceId, {
              requesterId: w.principals.member,
              proposedBy: w.principals.member,
              statement: 'a real goal',
              plan: {
                steps: [{ key: 's1', worker: { definitionId: w.reader, version: 1 }, input: {} }],
              },
              budget: {
                maxTokens: 100_000,
                maxSteps: 10,
                maxRevisions: 5,
                maxWallClockSeconds: 3600,
              },
            }),
        );
        const { goalRunId } = created;
        const call = (caller: ResolvedCaller, name: string, params: Record<string, unknown> = {}) =>
          dispatchCapability({ pool }, caller, name, { goalRunId, ...params });
        await call(member, 'confirm_goal', { revision: 1 });
        expect((await w.stats()).requested.goals.ended).toBe(0);
        await call(member, 'pause_goal');
        // Changes nothing, and counts for nothing.
        await call(member, 'pause_goal');
        await call(w.human('owner'), 'pause_goal');
        await call(w.human('owner'), 'release_goal_hold');
        await call(member, 'resume_goal');
        await call(member, 'pause_goal');
        await call(member, 'end_goal', { outcome: 'not_achieved' });
        const { goals, interventions } = await requestedOf(w);
        expect(goals).toMatchObject({ ended: 1, notAchieved: 1 });
        // pause, hold, pause and end stop it; release and resume steer it.
        expect(interventions).toEqual({
          goals: 1,
          goalsWithNone: 0,
          gate: { acts: 0, goals: 0 },
          steer: { acts: 2, goals: 1 },
          stop: { acts: 4, goals: 1 },
        });
      });
    });

    it('groups checks by what they look at, without a parameter, a value or a plan author’s word', async () => {
      const w = await workspace();
      const c1 = observe('c1');
      await w.goal({
        basis: 'verified_by_check',
        revisions: [[c1]],
        looks: [{ check: c1, seen: 'notHeld' }],
        round: { c1: 'passed' },
        refuted: 'wrong_at_completion',
      });
      // The same Operation under another key and other parameters is the same shape; the check held
      // already and was revised away, and the one in its place was never reached.
      const c2 = observe('c2');
      await w.goal({
        status: 'cancelled',
        revisions: [[c2], [absent('a1')]],
        looks: [
          { check: c2, seen: 'held' },
          { check: absent('a1'), seen: 'notSeen' },
        ],
      });
      // Looked at only once a step had started: nothing known of the time before.
      await w.goal({
        revisions: [[], [c1]],
        looks: [{ check: c1, seen: 'held', afterStepsStarted: true }],
        round: { c1: 'failed' },
        overridden: ['c1'],
        refuted: 'wrong_at_completion',
      });
      await w.goal({
        revisions: [[factOf('f1', FREE_LINK_TYPE), factOf('f2', 'observed')]],
        looks: [{ check: factOf('f1', FREE_LINK_TYPE), seen: 'noFact' }],
        round: { f1: 'passed', f2: 'passed' },
        refuted: 'surfaced_later',
      });
      // A Procedure's goal is on the Procedure's own page.
      await w.goal({ fromProcedure: true, revisions: [[c1]], baselinesRequired: false });

      const answer = await w.stats();
      const none = {
        held: 0,
        notHeld: 0,
        undetermined: 0,
        noFact: 0,
        notSeen: 0,
        notLookedAt: 0,
        notRecorded: 0,
      };
      const expected: GoalCheckShapeStatsWire[] = [
        {
          kind: 'observe_predicate',
          intent: 'change',
          gatekeeperId: GATE,
          gateName: 'docker-a',
          operation: 'container.inspect',
          linkType: null,
          uses: 3,
          before: { ...none, held: 1, notHeld: 1, notLookedAt: 1 },
          after: { passed: 1, notPassed: 1, notReached: 1 },
          overridden: 1,
          passedThenRefuted: 1,
        },
        {
          kind: 'observe_absent',
          intent: 'change',
          gatekeeperId: LOST_GATE,
          gateName: null,
          operation: 'container.inspect',
          linkType: null,
          uses: 1,
          before: { ...none, notSeen: 1 },
          after: { passed: 0, notPassed: 0, notReached: 1 },
          overridden: 0,
          passedThenRefuted: 0,
        },
        {
          kind: 'fact_predicate',
          intent: 'change',
          gatekeeperId: null,
          gateName: null,
          operation: null,
          linkType: null,
          uses: 1,
          before: { ...none, noFact: 1 },
          after: { passed: 1, notPassed: 0, notReached: 0 },
          overridden: 0,
          passedThenRefuted: 0,
        },
        {
          kind: 'fact_predicate',
          intent: 'change',
          gatekeeperId: null,
          gateName: null,
          operation: null,
          linkType: 'observed',
          uses: 1,
          before: { ...none, notLookedAt: 1 },
          after: { passed: 1, notPassed: 0, notReached: 0 },
          overridden: 0,
          passedThenRefuted: 0,
        },
      ];
      expect(answer.checkShapes).toHaveLength(expected.length);
      for (const { uses, before, after } of answer.checkShapes) {
        for (const parts of [before, after]) {
          expect(Object.values(parts).reduce((sum, n) => sum + n, 0)).toBe(uses);
        }
      }
      expect(answer.checkShapes).toEqual(expect.arrayContaining(expected));
      expect(answer.checkShapes[0]?.uses).toBe(3);
      const sent = JSON.stringify(answer);
      for (const kept of [SECRET_PARAM, FREE_LINK_TYPE, 'State.Running', 'a goal', 'it was not']) {
        expect(sent).not.toContain(kept);
      }
    });

    it('keeps what a check showed with the shape it had then, when a revision gave its key another', async () => {
      const w = await workspace();
      // The way the platform itself offers a check that holds already: say it is to stay so.
      const change = observe('c1');
      const hold = observe('c1', { intent: 'hold' });
      const c2 = observe('c2');
      await w.goal({
        basis: 'requester',
        revisions: [
          [change, c2],
          [hold, c2],
        ],
        looks: [
          { check: change, seen: 'held' },
          { check: c2, seen: 'notHeld' },
        ],
        round: { c1: 'failed', c2: 'passed' },
        overridden: ['c1'],
      });
      // Another kind under the same key: each kind has its own first look.
      await w.goal({
        revisions: [[absent('c3')], [observe('c3')]],
        looks: [
          { check: absent('c3'), seen: 'held' },
          { check: observe('c3'), seen: 'notHeld' },
        ],
        round: { c3: 'passed' },
      });
      const shapes = (await w.stats()).checkShapes.map(
        ({ kind, intent, uses, before, after, overridden }) => ({
          shape: `${kind} ${intent}`,
          uses,
          before: Object.fromEntries(Object.entries(before).filter(([, n]) => n > 0)),
          after: Object.fromEntries(Object.entries(after).filter(([, n]) => n > 0)),
          overridden,
        }),
      );
      expect(shapes).toEqual([
        {
          shape: 'observe_predicate change',
          uses: 3,
          before: { held: 1, notHeld: 2 },
          after: { passed: 2, notReached: 1 },
          overridden: 0,
        },
        {
          shape: 'observe_absent change',
          uses: 1,
          before: { held: 1 },
          after: { notReached: 1 },
          overridden: 0,
        },
        {
          shape: 'observe_predicate hold',
          uses: 1,
          before: { held: 1 },
          after: { notPassed: 1 },
          overridden: 1,
        },
      ]);
    });

    it('compares link types as the plan wrote them, and only shows the undeclared ones as one', async () => {
      const w = await workspace();
      const first = factOf('f1', FREE_LINK_TYPE);
      const then = factOf('f1', `other ${FREE_LINK_TYPE}`);
      await w.goal({
        revisions: [[first], [then]],
        looks: [
          { check: first, seen: 'held' },
          { check: then, seen: 'noFact' },
        ],
        round: { f1: 'passed' },
      });
      const { checkShapes } = await w.stats();
      expect(checkShapes).toHaveLength(1);
      expect(checkShapes[0]).toMatchObject({
        kind: 'fact_predicate',
        linkType: null,
        uses: 2,
        before: { held: 1, noFact: 1, notLookedAt: 0 },
        after: { passed: 1, notPassed: 0, notReached: 1 },
      });
    });

    it('goes by the first look that settled, where a check was looked at more than once', async () => {
      const w = await workspace();
      const c1 = observe('c1');
      const goalRunId = await w.goal({
        revisions: [[observe('c0'), c1]],
        looks: [
          { check: observe('c0'), seen: 'notHeld' },
          { check: c1, seen: 'notHeld' },
          { check: c1, seen: 'held' },
        ],
      });
      // The one of `c1` it began with never settled.
      await w.raw(
        `insert into goal_check_baselines (workspace_id, goal_run_id, check_key, take, kind,
           observation_check, status)
         values ($1, $2, 'c1', 1, 'observe_predicate', $3, 'pending')`,
        [w.workspaceId, goalRunId, JSON.stringify(c1.check)],
      );
      const answer = await w.stats();
      expect(answer.checkShapes.map(({ uses, before }) => ({ uses, before }))).toEqual([
        { uses: 2, before: expect.objectContaining({ notHeld: 2, held: 0, notLookedAt: 0 }) },
      ]);
      // The class of the goal goes by the last look instead.
      expect(answer.requested.platformChecked.notCheckable).toMatchObject({ alreadyTrue: 1 });
    });

    it('a look that had not settled when the goal ended leaves it unlooked at', async () => {
      const w = await workspace();
      const c1 = observe('c1');
      const goalRunId = await w.goal({ outcome: 'not_achieved', revisions: [[c1]] });
      await w.raw(
        `insert into goal_check_baselines (workspace_id, goal_run_id, check_key, take, kind,
           observation_check, status)
         values ($1, $2, 'c1', 1, 'observe_predicate', $3, 'pending')`,
        [w.workspaceId, goalRunId, JSON.stringify(c1.check)],
      );
      expect((await requestedOf(w)).platformChecked).toMatchObject({
        total: 0,
        notCheckable: { notLookedAt: 1 },
      });
    });

    it('goes by what was accepted and by the last round, and not by a step’s own look', async () => {
      const w = await workspace();
      const c1 = observe('c1');
      const gone = absent('a1');
      const goalRunId = await w.goal({
        basis: 'verified_by_check',
        revisions: [[c1], [c1, gone]],
        turnedDown: [observe('c9', { intent: 'hold' })],
        looks: [
          { check: c1, seen: 'notHeld' },
          { check: gone, seen: 'notHeld' },
        ],
        earlierRound: { c1: 'failed', a1: 'unavailable' },
        round: { c1: 'passed', a1: 'passed' },
      });
      // A step's own criterion of the same key, looked at later and found already gone.
      await w.raw(
        `insert into goal_absence_baselines (workspace_id, goal_run_id, step_key, check_key, take,
           observation_check, status, attempts, first_attempt_at, observation_id, settled_at)
         values ($1, $2, 's1', 'a1', 9, $3, 'never_seen_present', 1, now(), $4, now())`,
        [w.workspaceId, goalRunId, JSON.stringify(gone.check), randomUUID()],
      );
      const answer = await w.stats();
      expect(answer.requested.platformChecked).toMatchObject({ total: 1, achieved: 1 });
      expect(answer.checkShapes).toHaveLength(2);
      for (const shape of answer.checkShapes) {
        expect(shape).toMatchObject({
          intent: 'change',
          uses: 1,
          before: { notHeld: 1 },
          after: { passed: 1, notPassed: 0, notReached: 0 },
        });
      }
    });

    it('agrees with a count kept while building goals of every class at random', async () => {
      const w = await workspace();
      const random = randomOf(Number(process.env.SEED ?? 20270101));
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const c = observe('c1');
      const h = observe('h1', { intent: 'hold' });
      const checked = {
        achieved: {
          basis: 'verified_by_check',
          revisions: [[c]],
          looks: [{ check: c, seen: 'notHeld' }],
          round: { c1: 'passed' },
        },
        notConfirmed: {
          revisions: [[c]],
          looks: [{ check: c, seen: 'notHeld' }],
          round: { c1: 'unavailable' },
        },
        onRequesterWord: {
          revisions: [[c]],
          looks: [{ check: c, seen: 'notHeld' }],
          round: { c1: 'failed' },
          overridden: ['c1'],
        },
        refuted: {
          basis: 'verified_by_check',
          revisions: [[c]],
          looks: [{ check: c, seen: 'noFact' }],
          round: { c1: 'passed' },
          refuted: 'wrong_at_completion',
        },
        notAchieved: {
          outcome: 'not_achieved',
          revisions: [[c]],
          looks: [{ check: c, seen: 'notHeld' }],
        },
      } as const satisfies Record<string, GoalFixture>;
      const left = {
        noPlatformCheckActing: { acts: true },
        noPlatformCheck: {},
        holdOnly: {
          revisions: [[h]],
          looks: [{ check: h, seen: 'held' }],
          round: { h1: 'passed' },
        },
        alreadyTrue: {
          outcome: 'not_achieved',
          revisions: [[c, h]],
          looks: [{ check: c, seen: 'held' }],
        },
        notRecorded: { baselinesRequired: false, revisions: [[c]], round: { c1: 'passed' } },
        notSeen: {
          outcome: 'not_achieved',
          revisions: [[c]],
          looks: [{ check: c, seen: 'notSeen' }],
        },
        holdBroken: {
          revisions: [[c, h]],
          looks: [
            { check: c, seen: 'notHeld' },
            { check: h, seen: 'notHeld' },
          ],
        },
        notLookedAt: { outcome: 'not_achieved', revisions: [[c]] },
      } as const satisfies Record<string, GoalFixture>;
      const ended = {
        cancelled: { status: 'cancelled', revisions: [[c]] },
        failed: { status: 'failed' },
        reported: { outcome: 'reported', scheduled: true },
      } as const satisfies Record<string, GoalFixture>;
      const zero = () => ({
        checked: { achieved: 0, notAchieved: 0, refuted: 0, onRequesterWord: 0, notConfirmed: 0 },
        left: {
          noPlatformCheckActing: 0,
          noPlatformCheck: 0,
          holdOnly: 0,
          alreadyTrue: 0,
          holdBroken: 0,
          notRecorded: 0,
          notSeen: 0,
          notLookedAt: 0,
        },
        ended: { cancelled: 0, failed: 0, reported: 0 },
        goals: 0,
        gate: { acts: 0, goals: 0 },
        steer: { acts: 0, goals: 0 },
        stop: { acts: 0, goals: 0 },
        withNone: 0,
      });
      const counted = { requested: zero(), scheduled: zero() };
      for (let index = 0; index < 60; index += 1) {
        const scheduled = random() < 0.4;
        const group = pick(['checked', 'left', 'ended'] as const);
        const name = pick(
          Object.keys({ checked, left, ended }[group]).filter((n) => scheduled || n !== 'reported'),
        );
        const fixture = ({ checked, left, ended }[group] as Record<string, GoalFixture>)[name];
        const goalRunId = await w.goal({ ...fixture, scheduled });
        const origin = counted[scheduled ? 'scheduled' : 'requested'];
        (origin[group] as Record<string, number>)[name] =
          ((origin[group] as Record<string, number>)[name] ?? 0) + 1;
        origin.goals += 1;
        const kinds = new Set<'gate' | 'steer' | 'stop'>();
        for (let act = Math.floor(random() * 4); act > 0; act -= 1) {
          const [capability, kind] = pick([
            ['decide_step_approval', 'gate'],
            ['revise_goal', 'steer'],
            ['resume_goal', 'steer'],
            ['pause_goal', 'stop'],
          ] as const);
          // A call is known by its person and its instant: no two goals share one.
          const when = at(`12:0${act}:00.${String(index).padStart(3, '0')}`);
          await w.act(capability, [['goal_run.moved', goalRunId]], when);
          origin[kind].acts += 1;
          kinds.add(kind);
        }
        for (const kind of kinds) origin[kind].goals += 1;
        if (kinds.size === 0) origin.withNone += 1;
      }
      const answer = await w.stats();
      for (const name of ['requested', 'scheduled'] as const) {
        const got = answer[name];
        const want = counted[name];
        const total = Object.values(want.checked).reduce((a, b) => a + b, 0);
        expect(got.platformChecked).toEqual({
          total,
          ...want.checked,
          lookedAtLate: 0,
          notCheckable: want.left,
        });
        expect(got.goals).toMatchObject({ ended: want.goals, ...want.ended });
        // Every goal with an outcome is in exactly one class.
        expect(got.goals.achieved + got.goals.notAchieved).toBe(
          total + Object.values(want.left).reduce((a, b) => a + b, 0),
        );
        expect(got.interventions).toEqual({
          goals: want.goals,
          goalsWithNone: want.withNone,
          gate: want.gate,
          steer: want.steer,
          stop: want.stop,
        });
      }
    });

    describe('the checks of each version of a Procedure (get_procedure_stats)', () => {
      const shown = (counts: Record<string, number>) =>
        Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
      const brief = (checks: readonly ProcedureCheckStatsWire[] = []) =>
        checks.map(({ before, after, ...check }) => ({
          ...check,
          before: shown(before),
          after: shown(after),
        }));
      const up = observe('up');
      const kept = observe('kept', { intent: 'hold' });
      const seen = factOf('seen', 'observed');

      it('counts each by its key, in the Procedure’s order, over the goals made from the version', async () => {
        const w = await workspace();
        const p = await w.procedure(3);
        const revisions = [[up, kept, seen]];
        await w.goal({
          fromProcedure: [p.id, 1],
          basis: 'verified_by_check',
          revisions,
          looks: [
            { check: up, seen: 'notHeld' },
            { check: kept, seen: 'held' },
            { check: seen, seen: 'noFact' },
          ],
          round: { up: 'passed', kept: 'passed', seen: 'passed' },
          refuted: 'wrong_at_completion',
        });
        await w.goal({
          fromProcedure: [p.id, 1],
          revisions,
          looks: [
            { check: up, seen: 'held' },
            { check: kept, seen: 'held' },
          ],
          round: { up: 'failed', kept: 'unavailable', seen: 'passed' },
          overridden: ['up'],
          scheduled: true,
        });
        await w.goal({ fromProcedure: [p.id, 1], status: 'cancelled', revisions });
        await w.goal({
          fromProcedure: [p.id, 2],
          revisions: [[absent('up')]],
          looks: [{ check: absent('up'), seen: 'notHeld' }],
          round: { up: 'passed' },
        });
        // Not of this Procedure; never confirmed; of no Procedure.
        await w.goal({ fromProcedure: true, revisions });
        await w.goal({
          fromProcedure: [p.id, 1],
          status: 'cancelled',
          confirmed: false,
          revisions,
        });
        await w.goal({ revisions });

        const checks = await p.checks();
        expect(brief(checks.get(1))).toEqual([
          {
            key: 'up',
            kind: 'observe_predicate',
            intent: 'change',
            uses: 3,
            before: { held: 1, notHeld: 1, notLookedAt: 1 },
            after: { passed: 1, notPassed: 1, notReached: 1 },
            overridden: 1,
            passedThenRefuted: 1,
          },
          {
            key: 'kept',
            kind: 'observe_predicate',
            intent: 'hold',
            uses: 3,
            before: { held: 2, notLookedAt: 1 },
            after: { passed: 1, notPassed: 1, notReached: 1 },
            overridden: 0,
            passedThenRefuted: 1,
          },
          {
            key: 'seen',
            kind: 'fact_predicate',
            intent: 'change',
            uses: 3,
            before: { noFact: 1, notLookedAt: 2 },
            after: { passed: 2, notReached: 1 },
            overridden: 0,
            passedThenRefuted: 1,
          },
        ]);
        expect(brief(checks.get(2))).toEqual([
          {
            key: 'up',
            kind: 'observe_absent',
            intent: 'change',
            uses: 1,
            before: { notHeld: 1 },
            after: { passed: 1 },
            overridden: 0,
            passedThenRefuted: 0,
          },
        ]);
        expect(checks.get(3)).toEqual([]);
      });

      it('counts a check a goal wrote or changed itself apart, and never names it', async () => {
        const w = await workspace();
        const p = await w.procedure(1);
        const held = observe('up', { intent: 'hold' });
        const written = observe('words-of-the-requester');
        // While it ran: its own check made `hold`, one added, one dropped.
        await w.goal({
          fromProcedure: [p.id, 1],
          revisions: [
            [up, seen],
            [written, held],
          ],
          looks: [{ check: up, seen: 'held' }],
          round: { up: 'passed', [written.key]: 'failed' },
          overridden: [written.key],
        });
        // Before it was confirmed: what the Procedure has is the first plan, which nobody accepted.
        await w.goal({
          fromProcedure: [p.id, 1],
          turnedDown: [up, seen],
          revisions: [[written, up]],
          looks: [{ check: up, seen: 'notHeld' }],
          round: { up: 'passed', [written.key]: 'passed' },
        });
        const checks = await p.checks();
        expect(brief(checks.get(1))).toEqual([
          {
            key: 'up',
            kind: 'observe_predicate',
            intent: 'change',
            uses: 2,
            before: { held: 1, notHeld: 1 },
            after: { passed: 1, notReached: 1 },
            overridden: 0,
            passedThenRefuted: 0,
          },
          {
            key: 'seen',
            kind: 'fact_predicate',
            intent: 'change',
            uses: 1,
            before: { notLookedAt: 1 },
            after: { notReached: 1 },
            overridden: 0,
            passedThenRefuted: 0,
          },
          {
            key: null,
            kind: null,
            intent: null,
            uses: 3,
            before: { held: 1, notLookedAt: 2 },
            after: { passed: 2, notPassed: 1 },
            overridden: 1,
            passedThenRefuted: 0,
          },
        ]);
        expect(JSON.stringify([...checks.values()])).not.toContain(written.key);
      });

      it('knows the Procedure’s checks in a goal the real capabilities made from it', async () => {
        const w = await workspace();
        const owner = w.human('owner');
        const call = async <T>(name: string, params: Record<string, unknown>) =>
          (await dispatchCapability({ pool }, owner, name, params)) as T;
        const { id: definitionId } = await call<{ id: string }>('propose_worker_definition', {
          kind: 'worker',
          definition: { name: 'looker', description: 'Looks.', systemPrompt: 'Look.' },
        });
        await call('publish_worker_definition', { definitionId, version: 1 });
        const worker = { kind: 'worker', key: 's1', definitionId, version: 1 };
        const still = { ...factOf('still', 'observed'), intent: 'hold' };
        const verify = (check: Check) => ({ kind: 'verify', description: check.key, check });
        const draft = await call<{ id: string; version: number; draftDigest: string }>(
          'propose_procedure',
          {
            procedure: {
              name: 'bring it up',
              description: 'Brings it up and looks.',
              steps: [
                worker,
                verify(seen),
                verify(still),
                { kind: 'verify', description: 'Look.' },
              ],
            },
          },
        );
        const procedureId = draft.id;
        await call('publish_procedure', {
          procedureId,
          version: draft.version,
          draftDigest: draft.draftDigest,
        });
        const { goalRunId } = await call<{ goalRunId: string }>('propose_goal', {
          statement: 'a real goal',
          fromProcedure: { procedureId },
          budget: {
            maxTokens: 100_000,
            maxSteps: 10,
            maxRevisions: 5,
            maxWallClockSeconds: 3600,
          },
        });
        await call('confirm_goal', { goalRunId, revision: 1 });
        await call('pause_goal', { goalRunId });
        await call('end_goal', { goalRunId, outcome: 'not_achieved' });
        const stats = ProcedureStatsWireSchema.parse(
          await call('get_procedure_stats', { procedureId }),
        );
        expect(stats.versions.map(({ checks }) => brief(checks))).toEqual([
          [seen, still].map(({ key, kind, ...check }) => ({
            key,
            kind,
            intent: 'intent' in check ? check.intent : 'change',
            uses: 1,
            before: { notLookedAt: 1 },
            after: { notReached: 1 },
            overridden: 0,
            passedThenRefuted: 0,
          })),
        ]);
      });

      it('agrees with a count kept while building goals of two versions at random', async () => {
        const w = await workspace();
        const p = await w.procedure(2);
        const random = randomOf(Number(process.env.SEED ?? 20270102));
        const own = [
          ['a', 'b', 'c'].map((key) => observe(key)),
          ['b', 'd'].map((key) => observe(key, { intent: 'hold' })),
        ] as const;
        type Tally = Record<string, number>;
        const counted = new Map<string, Tally>();
        const count = (version: number, key: string, ...names: string[]): void => {
          const id = `${version} ${key}`;
          const tally = counted.get(id) ?? {};
          counted.set(id, tally);
          for (const name of ['uses', ...names]) tally[name] = (tally[name] ?? 0) + 1;
        };
        for (let index = 0; index < 60; index += 1) {
          const version = random() < 0.5 ? 1 : 2;
          const mine = own[version - 1] ?? [];
          const refuted = random() < 0.3;
          const passed = refuted ? ['passed', 'passedThenRefuted'] : ['passed'];
          const later: Check[] = [];
          const looks: { check: Check; seen: Look }[] = [];
          const round: Record<string, 'passed' | 'failed'> = {};
          const overridden: string[] = [];
          for (const check of mine) {
            const first = (['held', 'notHeld', 'notSeen'] as const)[Math.floor(random() * 4)];
            if (first) looks.push({ check, seen: first });
            const before = first ?? 'notLookedAt';
            const fate = Math.floor(random() * 4);
            if (fate === 0) {
              count(version, check.key, before, 'notReached');
            } else if (fate === 1) {
              later.push(check);
              round[check.key] = 'passed';
              count(version, check.key, before, ...passed);
            } else if (fate === 2) {
              later.push(check);
              round[check.key] = 'failed';
              overridden.push(check.key);
              count(version, check.key, before, 'notPassed', 'overridden');
            } else {
              // Made to look at something else, under its own key.
              later.push({ ...check, check: { ...check.check, operation: 'container.list' } });
              round[check.key] = 'passed';
              count(version, check.key, before, 'notReached');
              count(version, 'others', 'notLookedAt', ...passed);
            }
          }
          if (random() < 0.5) {
            later.push(observe(`extra-${index}`));
            count(version, 'others', 'notLookedAt', 'notReached');
          }
          await w.goal({
            fromProcedure: [p.id, version],
            revisions: [mine, later],
            looks,
            round,
            overridden,
            ...(refuted ? { refuted: 'not_by_this_run' } : {}),
          });
        }
        const read = new Map<string, Tally>();
        for (const [version, checks] of await p.checks()) {
          for (const check of checks) {
            const { uses, before, after, overridden, passedThenRefuted } = check;
            read.set(
              `${version} ${check.key ?? 'others'}`,
              shown({ uses, ...before, ...after, overridden, passedThenRefuted }),
            );
            for (const parts of [before, after]) {
              expect(Object.values(parts).reduce((sum, n) => sum + n, 0)).toBe(uses);
            }
          }
        }
        expect(Object.fromEntries(read)).toEqual(Object.fromEntries(counted));
      });
    });

    describe('approvals', () => {
      /** An action approval asked at noon, answered `seconds` later. */
      async function approval(
        w: Awaited<ReturnType<typeof workspace>>,
        status: string,
        seconds: number | null,
        decidedBy = w.principals.owner,
        policyDecision = 'require_approval',
      ): Promise<void> {
        const decisionId = seconds === null ? null : randomUUID();
        if (decisionId !== null) {
          await w.raw(
            `insert into decisions (workspace_id, id, status, activity_id, decided_by, decided_at)
             values ($1, $2, 'approved', $3, $4, $5)`,
            [
              w.workspaceId,
              decisionId,
              randomUUID(),
              decidedBy,
              new Date(at('12:00:00').getTime() + (seconds ?? 0) * 1000),
            ],
          );
        }
        await w.raw(
          `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind,
             blast_radius, policy_decision, on_behalf_of, actor_runtime, approval_decision_id,
             requested_at, failure_kind)
           values ($1, $2, $3, 'x', 'low', $8, $4, 'worker', $5, $6, $7)`,
          [
            w.workspaceId,
            status,
            GATE,
            w.principals.member,
            decisionId,
            at('12:00:00'),
            status === 'failed' ? 'refused' : null,
            policyDecision,
          ],
        );
      }

      it('counts a person’s answers, and gives their times only once there are enough', async () => {
        const w = await workspace();
        for (let n = 1; n < STATS_MINIMUM_SAMPLE; n += 1) {
          await approval(w, n % 3 === 0 ? 'rejected' : 'executed', n * 10);
        }
        await approval(w, 'expired', null);
        await approval(w, 'pending_approval', null);
        await approval(w, 'executed', 1, w.serviceId);
        // Let through by policy, and never carried out.
        await approval(w, 'expired', null, w.principals.owner, 'allow');
        expect((await w.stats()).actionApprovals).toEqual({
          approved: 6,
          rejected: 3,
          expired: 1,
          medianSeconds: null,
          p90Seconds: null,
        });
        await approval(w, 'failed', 100);
        const { actionApprovals } = await w.stats();
        expect(actionApprovals).toMatchObject({ approved: 7, rejected: 3, medianSeconds: 55 });
        expect(actionApprovals.p90Seconds).toBeCloseTo(91);
        expect((await w.stats({ from: '2026-11-11' })).actionApprovals.approved).toBe(0);
      });

      it('counts checkpoints apart', async () => {
        const w = await workspace();
        const goalRunId = await w.goal({});
        for (const [index, settled] of ['approved', 'rejected', 'expired', null].entries()) {
          const stepRunId = randomUUID();
          const stepApprovalId = randomUUID();
          await w.raw(
            `insert into step_runs (workspace_id, id, goal_run_id, step_key, introduced_in_revision,
               status, attempt_count, ended_at, kind)
             values ($1, $2, $3, $4, 1, 'succeeded', 1, now(), 'approval')`,
            [w.workspaceId, stepRunId, goalRunId, `c${index}`],
          );
          await w.audit({
            action: 'step_approval.create',
            resourceId: stepApprovalId,
            at: at('12:10:00'),
            through: 'system',
          });
          if (settled === null) continue;
          await w.audit({
            action: settled === 'approved' ? 'step_run.succeed' : 'step_run.fail',
            resourceId: stepRunId,
            at: at(`12:2${index}:00`),
            through: settled === 'expired' ? 'system' : 'person',
            payload: { stepApprovalId, stepApproval: settled },
          });
        }
        const answer = await w.stats();
        expect(answer.checkpoints).toMatchObject({ approved: 1, rejected: 1, expired: 1 });
        expect(answer.actionApprovals).toMatchObject({ approved: 0, rejected: 0, expired: 0 });
      });
    });

    it('counts Skill versions by what the evaluation their publish named had found', async () => {
      const w = await workspace();
      const skillId = randomUUID();
      const versions: readonly [string, Record<string, unknown> | null][] = [
        ['deprecated', { id: randomUUID(), verdict: 'inconclusive' }],
        ['published', { id: randomUUID(), verdict: 'better' }],
        ['deprecated', null],
      ];
      for (const [index, [status, evaluation]] of versions.entries()) {
        const version = index + 1;
        await w.raw(
          `insert into skills (workspace_id, id, version, status, name, description, markdown,
             proposed_by, published_by, published_at)
           values ($1, $2, $3, $4, 's', 'd', 'm', $5, $5, $6)`,
          [w.workspaceId, skillId, version, status, w.principals.owner, at('12:00:00')],
        );
        const payload = { params: { version }, acknowledgedFailures: 0, evaluation };
        await w.audit({
          action: 'publish_skill',
          resourceId: skillId,
          at: at('12:00:00'),
          payload,
        });
      }
      await w.raw(`update audit_records set resource_type = 'skill' where workspace_id = $1`, [
        w.workspaceId,
      ]);
      await w.raw(
        `insert into skills (workspace_id, id, version, status, name, description, markdown,
           proposed_by, published_by, published_at)
         values ($1, $2, 1, 'published', 'from a pack', 'd', 'm', $3, $3, $4),
                ($1, $5, 1, 'published', 'another', 'd', 'm', $3, $3, $4),
                ($1, $6, 1, 'draft', 'a draft', 'd', 'm', $3, null, null)`,
        [
          w.workspaceId,
          randomUUID(),
          w.principals.owner,
          at('12:00:00'),
          randomUUID(),
          randomUUID(),
        ],
      );
      expect((await w.stats()).skillPublishes).toEqual({
        published: 5,
        inconclusive: 1,
        noEvaluation: 1,
        notRecorded: 2,
        deprecated: 2,
      });
    });

    it('counts what an entry agent handed straight to a Worker, and the Turns that did it twice', async () => {
      const w = await workspace();
      const task = async (input: {
        readonly turnId: string | null;
        readonly parentRunId?: string;
        readonly continuedFrom?: string;
        readonly goal?: {
          readonly goalRunId: string;
          readonly stepRunId: string;
          readonly attempt?: number;
        };
        readonly evaluation?: true;
        readonly clientSession?: true;
        readonly clientKey?: true;
        readonly adminAgent?: true;
      }) => {
        const id = randomUUID();
        const runId = randomUUID();
        await w.raw(
          `insert into tasks (workspace_id, id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, created_by_activity_id, created_at, continued_from,
             goal_run_id, step_run_id, plan_revision, step_attempt, run_config_snapshot, purpose,
             observe_scope, origin_session_id, admin_agent_session_id, origin_api_key_id)
           values ($1, $2, 'completed', $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                   $16, $17)`,
          [
            w.workspaceId,
            id,
            w.principals.member,
            w.reader,
            input.turnId,
            at('12:00:00'),
            input.continuedFrom ?? null,
            input.goal?.goalRunId ?? null,
            input.goal?.stepRunId ?? null,
            input.goal ? 1 : null,
            input.goal ? (input.goal.attempt ?? 1) : null,
            input.goal ? '{}' : null,
            input.evaluation ? 'evaluation' : null,
            input.evaluation ? [] : null,
            input.clientSession ? randomUUID() : null,
            input.adminAgent ? randomUUID() : null,
            input.clientKey ? randomUUID() : null,
          ],
        );
        await w.raw(
          `insert into worker_runs (workspace_id, id, status, task_id, parent_worker_run_id,
             started_at, attempt)
           values ($1, $2, 'terminated', $3, $4, now(), 1)`,
          [w.workspaceId, runId, id, input.parentRunId ?? null],
        );
        return { id, runId };
      };
      const acted = (runId: string) =>
        w.raw(
          `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind,
             blast_radius, policy_decision, on_behalf_of, actor_runtime, parent_worker_run_id)
           values ($1, 'auto_approved', $2, 'x', 'low', 'allow', $3, 'worker', $4)`,
          [w.workspaceId, GATE, w.principals.member, runId],
        );

      // One Turn, two of them: a Task the first one's Worker started acted, and is the first's.
      const first = randomUUID();
      const a = await task({ turnId: first });
      await acted((await task({ turnId: first, parentRunId: a.runId })).runId);
      await task({ turnId: first });
      // Another Turn, one: what continued it acted, in a later Turn.
      const c = await task({ turnId: randomUUID() });
      await acted((await task({ turnId: randomUUID(), continuedFrom: c.id })).runId);
      // And one that only read.
      await task({ turnId: randomUUID() });
      // A goal a Turn proposed: two attempts of one step, the second of which acted.
      const proposed = await w.goal({});
      await w.raw(
        'update goal_runs set originated_in_turn_id = $3 where workspace_id = $1 and id = $2',
        [w.workspaceId, proposed, randomUUID()],
      );
      const step = { goalRunId: proposed, stepRunId: randomUUID() };
      await task({ turnId: null, goal: step });
      await acted((await task({ turnId: null, goal: { ...step, attempt: 2 } })).runId);
      await task({ turnId: null, goal: { goalRunId: proposed, stepRunId: randomUUID() } });
      // None of these is an entry agent's.
      await task({ turnId: randomUUID(), adminAgent: true });
      await task({ turnId: null, evaluation: true });
      // Nor are these, and they are counted beside them.
      await task({ turnId: null });
      await task({ turnId: randomUUID(), clientSession: true });
      await task({ turnId: randomUUID(), clientKey: true });
      const scheduled = await w.goal({ scheduled: true });
      await task({ turnId: null, goal: { goalRunId: scheduled, stepRunId: randomUUID() } });

      expect((await w.stats()).delegation).toEqual({
        direct: 4,
        directActing: 2,
        withoutTurn: 3,
        turns: 3,
        turnsWithSeveral: 1,
        goalSteps: 2,
        goalStepsActing: 1,
      });
      expect((await w.stats({ before: DAY })).delegation).toMatchObject({
        direct: 0,
        goalSteps: 0,
      });
    });
  },
);
