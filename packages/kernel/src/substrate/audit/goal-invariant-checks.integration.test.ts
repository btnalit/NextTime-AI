import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOAL_PLANNER_NO_PROGRESS_LIMIT } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  DEFAULT_GOAL_BUDGET_GRACE_MS,
  type GoalInvariantCheckResult,
  checkIG1,
  checkIG2,
  checkIG5,
  checkIG6,
  checkIG9,
  checkIG10,
  checkIG11,
  checkIG12,
  checkIG15,
  checkIG17,
  checkIG18,
  checkIG19,
} from './goal-invariant-checks.js';
import { renderInvariantMetricsPrometheus, runInvariantChecks } from './invariant-checks.js';

/**
 * substrate/audit/goal-invariant-checks.integration (S11 GO1): each scheduled check counts the
 * breach it is for. Every breach is fabricated with the database's own guards off
 * (`session_replication_role = replica`: no triggers, no foreign keys — the CHECKs still hold),
 * which is the point: these checks are for what got past the write path. A healthy row next to
 * each breach is not counted. The database is shared with every other integration file, so each
 * assertion is about this file's own rows (a sample large enough to hold all of them), never a
 * global zero — same reasoning as `invariant-checks.integration.test.ts`.
 *
 * Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const ALL = 100_000;
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

describe.runIf(DATABASE_URL !== undefined)(
  'substrate/audit/goal-invariant-checks (S11 GO1, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;

    /** A write with the guards off, as a bug or a hand edit would make it. */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          return (await client.query(sql, [...params])).rows as T[];
        },
        { skipRoleSwitch: true },
      );

    /** A version of `call`'s Operation recording `review` as the confirmation of its "does not
     *  exist" answers — what an absence's Observation must name (legacy 496): published version 1
     *  unless `version` says otherwise. Written at rest through `raw`, like every other row this
     *  file checks, so a draft can hold one too (legacy 773: what the checker must not count). */
    async function confirmedVersion(
      call: { readonly gatekeeperId: string; readonly operation: string },
      review: { readonly reviewedBy: string; readonly reviewedAt: string },
      version: { readonly number?: number; readonly status?: string } = {},
    ): Promise<void> {
      const number = version.number ?? 1;
      await raw(
        `insert into objects (workspace_id, object_type, identity_key, properties)
         values ($1, 'Operation', $2::jsonb, $3::jsonb)`,
        [
          workspaceId,
          JSON.stringify({
            gatekeeperId: call.gatekeeperId,
            name: call.operation,
            version: number,
          }),
          JSON.stringify({
            name: call.operation,
            version: number,
            status: version.status ?? 'published',
            absentAnswersReviewedBy: review.reviewedBy,
            absentAnswersReviewedAt: review.reviewedAt,
          }),
        ],
      );
    }

    async function check(
      run: (client: PoolClient) => Promise<GoalInvariantCheckResult>,
    ): Promise<GoalInvariantCheckResult> {
      const client = await pool.connect();
      try {
        return await run(client);
      } finally {
        client.release();
      }
    }

    /** A check run in a transaction that is rolled back — for a breach no other file may see. */
    async function checkRolledBack(
      breach: string,
      run: (client: PoolClient) => Promise<GoalInvariantCheckResult>,
    ): Promise<GoalInvariantCheckResult> {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(breach);
        return await run(client);
      } finally {
        await client.query('rollback');
        client.release();
      }
    }

    const flagged = (result: GoalInvariantCheckResult, label: string, id: string) =>
      result.sample.some((line) => line.startsWith(`${label} ${workspaceId}:${id} (`));
    const mentioned = (result: GoalInvariantCheckResult, id: string) =>
      result.sample.some((line) => line.includes(`${workspaceId}:${id} (`));

    interface GoalFields {
      readonly status?: string;
      readonly currentRevision?: number;
      readonly confirmedAgo?: number;
      readonly updatedAgo?: number;
      readonly maxTokens?: number;
      readonly maxSteps?: number;
      readonly maxRevisions?: number;
      readonly maxWallClockSeconds?: number;
      /** `null` on a completed run: reported (C-006 TR3b, goal/0023), with no basis. */
      readonly outcome?: 'achieved' | 'not_achieved' | null;
      readonly outcomeBasis?: 'verified_by_check' | 'requester' | 'reviewer_assessed';
      /** A read-only run a scheduled task started (goal/0022): a Trigger and its run, read at rest
       *  only — the guards are off, so neither has to exist. */
      readonly fromTrigger?: boolean;
    }

    async function goal(fields: GoalFields = {}): Promise<string> {
      const status = fields.status ?? 'running';
      const ended = ['completed', 'cancelled', 'failed'].includes(status);
      const outcome =
        status === 'completed'
          ? fields.outcome === undefined
            ? 'achieved'
            : fields.outcome
          : null;
      const rows = await raw<{ id: string }>(
        `insert into goal_runs (workspace_id, status, on_behalf_of, statement, current_revision,
           confirmed_at, ended_at, updated_at, budget_max_tokens, budget_max_steps,
           budget_max_revisions, budget_max_wall_clock_seconds, outcome, outcome_basis,
           trigger_id, trigger_run_id, read_only)
         values ($1, $2, $3, 'a goal', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         returning id`,
        [
          workspaceId,
          status,
          ownerId,
          fields.currentRevision ?? 1,
          ago(fields.confirmedAgo ?? 60),
          ended ? new Date() : null,
          ago(fields.updatedAgo ?? 0),
          fields.maxTokens ?? 1_000_000,
          fields.maxSteps ?? 100,
          fields.maxRevisions ?? 10,
          fields.maxWallClockSeconds ?? 86_400,
          outcome,
          outcome !== null ? (fields.outcomeBasis ?? 'requester') : null,
          fields.fromTrigger ? randomUUID() : null,
          fields.fromTrigger ? randomUUID() : null,
          fields.fromTrigger === true,
        ],
      );
      return rows[0]?.id as string;
    }

    async function revision(
      goalRunId: string,
      revisionNumber: number,
      steps: readonly (string | Record<string, unknown>)[],
      status = 'accepted',
      basedOn: number | null = revisionNumber === 1 ? null : revisionNumber - 1,
      acceptance: readonly Record<string, unknown>[] = [],
    ): Promise<string> {
      const plan = {
        steps: steps.map((step) => (typeof step === 'string' ? { key: step } : step)),
        ...(acceptance.length > 0 ? { acceptance } : {}),
      };
      const rows = await raw<{ id: string }>(
        `insert into plan_revisions (workspace_id, goal_run_id, revision, based_on_revision, status,
           plan, proposed_by, decided_by, decided_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9) returning id`,
        [
          workspaceId,
          goalRunId,
          revisionNumber,
          basedOn,
          status,
          JSON.stringify(plan),
          ownerId,
          status === 'proposed' ? null : ownerId,
          status === 'proposed' ? null : new Date(),
        ],
      );
      return rows[0]?.id as string;
    }

    interface StepFields {
      readonly introducedIn?: number;
      readonly status?: string;
      readonly attemptCount?: number;
      readonly supersededIn?: number;
      readonly endedAgo?: number;
      /** GO19a: set by a trigger from the plan entry; here the guards are off. */
      readonly kind?: 'worker' | 'operation' | 'approval';
    }

    async function step(goalRunId: string, key: string, fields: StepFields = {}): Promise<string> {
      const status = fields.status ?? 'running';
      const ended = ['succeeded', 'superseded', 'cancelled', 'skipped'].includes(status);
      const rows = await raw<{ id: string }>(
        `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision,
           superseded_in_revision, status, waiting_reason, failure_category, attempt_count, ended_at,
           kind)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
        [
          workspaceId,
          goalRunId,
          key,
          fields.introducedIn ?? 1,
          status === 'superseded' ? (fields.supersededIn ?? 2) : null,
          status,
          status === 'waiting' ? (fields.kind === 'approval' ? 'step_approval' : 'approval') : null,
          status === 'failed' ? (fields.kind === 'approval' ? 'not_approved' : 'transient') : null,
          fields.attemptCount ?? 0,
          ended ? ago(fields.endedAgo ?? 60) : null,
          fields.kind ?? 'worker',
        ],
      );
      return rows[0]?.id as string;
    }

    interface TaskFields {
      readonly planRevision?: number;
      readonly attempt?: number | null;
      readonly status?: string;
      readonly tokens?: number;
      /** Legacy 967 stage 2: what it counted toward the budget; defaults to `tokens`. */
      readonly counted?: number;
      readonly endedAgo?: number;
    }

    async function task(
      goalRunId: string,
      stepRunId: string,
      fields: TaskFields = {},
    ): Promise<string> {
      const status = fields.status ?? 'completed';
      const endedAt = ['completed', 'failed', 'cancelled'].includes(status)
        ? ago(fields.endedAgo ?? 3600)
        : null;
      const attempt = fields.attempt ?? null;
      const rows = await raw<{ id: string }>(
        `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
           worker_definition_version, goal_run_id, step_run_id, plan_revision, step_attempt,
           run_config_snapshot, tokens_used, tokens_counted, completed_at, failed_at, cancelled_at)
         values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14) returning id`,
        [
          workspaceId,
          status,
          ownerId,
          randomUUID(),
          goalRunId,
          stepRunId,
          fields.planRevision ?? 1,
          attempt,
          attempt === null ? null : JSON.stringify({ definition: { version: 1 } }),
          fields.tokens ?? 0,
          fields.counted ?? fields.tokens ?? 0,
          status === 'completed' ? endedAt : null,
          status === 'failed' ? endedAt : null,
          status === 'cancelled' ? endedAt : null,
        ],
      );
      return rows[0]?.id as string;
    }

    interface RequestFields {
      readonly status: 'pending_approval' | 'auto_approved' | 'executed' | 'denied' | 'withdrawn';
      readonly stepRunId: string | null;
      readonly requestedAgo?: number;
      readonly executingAgo?: number;
      /** The WorkerRun that raised it. Default: for a request of a step, a WorkerRun of a Task of
       *  that step (as `request_action` records it); none for a request outside a goal. */
      readonly workerRunId?: string | null;
    }

    async function request(fields: RequestFields): Promise<string> {
      let workerRunId = fields.workerRunId ?? null;
      if (fields.workerRunId === undefined && fields.stepRunId !== null) {
        const owner = await raw<{ goal_run_id: string }>(
          'select goal_run_id from step_runs where workspace_id = $1 and id = $2',
          [workspaceId, fields.stepRunId],
        );
        const goalRunId = owner[0]?.goal_run_id as string;
        workerRunId = await workerRun(await task(goalRunId, fields.stepRunId, { attempt: null }));
      }
      const policy =
        fields.status === 'pending_approval'
          ? 'require_approval'
          : fields.status === 'denied'
            ? 'deny'
            : 'allow';
      const rows = await raw<{ id: string }>(
        `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind, blast_radius,
           policy_decision, await_decision, on_behalf_of, actor_runtime, requested_at, executing_at,
           step_run_id, parent_worker_run_id)
         values ($1, $2, $3, 'test.go1.check', 'low', $4, false, $5, 'pi', $6, $7, $8, $9)
         returning id`,
        [
          workspaceId,
          fields.status,
          randomUUID(),
          policy,
          ownerId,
          ago(fields.requestedAgo ?? 1200),
          fields.executingAgo === undefined ? null : ago(fields.executingAgo),
          fields.stepRunId,
          workerRunId,
        ],
      );
      return rows[0]?.id as string;
    }

    /** A Decision of `decidedBy` (default: the owner, who is every fixture goal's requester). */
    async function decision(
      rationale: Record<string, unknown>,
      fields: { readonly decidedBy?: string; readonly status?: string } = {},
    ): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into decisions (workspace_id, status, activity_id, rationale, decided_by, decided_at)
         values ($1, $2, $3, $4::jsonb, $5, now()) returning id`,
        [
          workspaceId,
          fields.status ?? 'approved',
          randomUUID(),
          JSON.stringify(rationale),
          fields.decidedBy ?? ownerId,
        ],
      );
      return rows[0]?.id as string;
    }

    /** The Observation an attempt of an acceptance check records. */
    async function checkObservation(
      goalRunId: string,
      round: number,
      checkKey: string,
      outcome = 'satisfied',
    ): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into observations (workspace_id, source_id, activity_id, content)
         values ($1, $2, $3, $4::jsonb) returning id`,
        [
          workspaceId,
          randomUUID(),
          randomUUID(),
          JSON.stringify({
            purpose: 'acceptance_check',
            goalRunId,
            round,
            checkKey,
            expect: CHECK.expect,
            outcome,
          }),
        ],
      );
      return rows[0]?.id as string;
    }

    interface AcceptanceFields {
      readonly round?: number;
      readonly kind?: 'observe_predicate' | 'requester_confirm';
      readonly status?: 'pending' | 'passed' | 'failed';
      readonly planRevision?: number;
      readonly observationId?: string;
      readonly decisionId?: string;
      /** The observation's check (`CHECK` by default) or the confirmation's prompt (`PROMPT`). */
      readonly check?: Record<string, unknown>;
      readonly prompt?: string;
    }

    /** What `acceptance` and `stepAcceptance` record by default — and a plan declares with
     *  `observed` / `confirmation` (goal/0007 binds a goal's checks to its plan). */
    const CHECK = {
      operation: 'svc.status',
      expect: { path: 'state', op: 'eq', value: 'running' },
    };
    const PROMPT = 'Is it done?';
    const observed = (key: string, check: Record<string, unknown> = CHECK) => ({
      kind: 'observe_predicate',
      key,
      check,
    });
    const confirmation = (key: string) => ({ kind: 'requester_confirm', key, prompt: PROMPT });
    /** Revision 1 of `goalRunId`, declaring `acceptance` as the goal's checks. */
    const declare = (goalRunId: string, acceptance: readonly Record<string, unknown>[]) =>
      revision(goalRunId, 1, ['s'], 'accepted', null, acceptance);

    /** An acceptance check of a round (S11 GO4a). Settled, it rests by default on its own
     *  evidence: an observation on an Observation of it that satisfied its predicate (or, failed,
     *  did not), a passed confirmation on the requester's Decision for it. */
    async function acceptance(
      goalRunId: string,
      key: string,
      fields: AcceptanceFields = {},
    ): Promise<void> {
      const kind = fields.kind ?? 'observe_predicate';
      const status = fields.status ?? 'passed';
      const round = fields.round ?? 1;
      const tried = kind === 'observe_predicate' && status !== 'pending';
      const observationId = tried
        ? (fields.observationId ??
          (await checkObservation(
            goalRunId,
            round,
            key,
            status === 'passed' ? 'satisfied' : 'unsatisfied',
          )))
        : null;
      const decisionId =
        kind === 'requester_confirm' && status === 'passed'
          ? (fields.decisionId ??
            (await decision({
              decision: 'goal_outcome',
              outcome: 'achieved',
              goalRunId,
              round,
              checkKey: key,
            })))
          : null;
      await raw(
        `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
           plan_revision, kind, observation_check, prompt, status, attempts, first_attempt_at,
           observation_id, decision_id, settled_at)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)`,
        [
          workspaceId,
          goalRunId,
          round,
          key,
          fields.planRevision ?? 1,
          kind,
          kind === 'observe_predicate' ? JSON.stringify(fields.check ?? CHECK) : null,
          kind === 'observe_predicate' ? null : (fields.prompt ?? PROMPT),
          status,
          tried ? 1 : 0,
          tried ? new Date() : null,
          observationId,
          decisionId,
          status === 'pending' ? null : new Date(),
        ],
      );
    }

    /** The Observation an attempt of a step's acceptance check records (S11 GO4b). */
    async function stepCheckObservation(
      goalRunId: string,
      stepRunId: string,
      round: number,
      checkKey: string,
      content: Record<string, unknown> = {},
    ): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into observations (workspace_id, source_id, activity_id, content)
         values ($1, $2, $3, $4::jsonb) returning id`,
        [
          workspaceId,
          randomUUID(),
          randomUUID(),
          JSON.stringify({
            purpose: 'step_acceptance_check',
            goalRunId,
            stepRunId,
            round,
            checkKey,
            expect: CHECK.expect,
            outcome: 'satisfied',
            ...content,
          }),
        ],
      );
      return rows[0]?.id as string;
    }

    interface StepAcceptanceFields {
      readonly round?: number;
      readonly attempt?: number;
      readonly status?: 'pending' | 'passed' | 'failed';
      readonly observationId?: string;
      readonly check?: Record<string, unknown>;
    }

    /** A step's acceptance check of a round (S11 GO4b); settled, it rests by default on an
     *  Observation of its own that satisfied its predicate (or, failed, did not). */
    async function stepAcceptance(
      goalRunId: string,
      stepRunId: string,
      key: string,
      fields: StepAcceptanceFields = {},
    ): Promise<void> {
      const status = fields.status ?? 'passed';
      const round = fields.round ?? 1;
      const tried = status !== 'pending';
      const observationId = tried
        ? (fields.observationId ??
          (await stepCheckObservation(goalRunId, stepRunId, round, key, {
            outcome: status === 'passed' ? 'satisfied' : 'unsatisfied',
          })))
        : null;
      await raw(
        `insert into step_acceptance_checks (workspace_id, goal_run_id, step_run_id, step_attempt,
           round, check_key, plan_revision, kind, observation_check, status, attempts,
           first_attempt_at, observation_id, settled_at)
         values ($1, $2, $3, $4, $5, $6, 1, 'observe_predicate', $7::jsonb, $8, $9, $10, $11, $12)`,
        [
          workspaceId,
          goalRunId,
          stepRunId,
          fields.attempt ?? 1,
          round,
          key,
          JSON.stringify(fields.check ?? CHECK),
          status,
          tried ? 1 : 0,
          tried ? new Date() : null,
          observationId,
          tried ? new Date() : null,
        ],
      );
    }

    async function object(objectType: string, identity: Record<string, unknown>): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into objects (workspace_id, object_type, identity_key) values ($1, $2, $3::jsonb)
         returning id`,
        [workspaceId, objectType, JSON.stringify(identity)],
      );
      return rows[0]?.id as string;
    }

    async function link(linkType: string, sourceId: string, targetId: string): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into links (workspace_id, link_type, source_object_id, target_object_id,
           epistemic_status, activity_id, asserted_by)
         values ($1, $2, $3, $4, 'observed', $5, $6) returning id`,
        [workspaceId, linkType, sourceId, targetId, randomUUID(), ownerId],
      );
      return rows[0]?.id as string;
    }

    /** A fact check of round 1 that passed on Fact `factId` (S11 GO4c) — the goal's, or with
     *  `stepRunId` a step's (at its attempt 1). */
    async function factAcceptance(
      goalRunId: string,
      key: string,
      fact: Record<string, unknown>,
      factId: string,
      stepRunId?: string,
    ): Promise<void> {
      const columns = stepRunId
        ? 'step_acceptance_checks (workspace_id, goal_run_id, step_run_id, step_attempt, round,'
        : 'goal_acceptance_checks (workspace_id, goal_run_id, round,';
      const values = stepRunId
        ? [workspaceId, goalRunId, stepRunId, 1, 1]
        : [workspaceId, goalRunId, 1];
      const at = values.length;
      await raw(
        `insert into ${columns} check_key, plan_revision, kind, fact_check, fact_id, status,
           attempts, first_attempt_at, settled_at)
         values (${values.map((_, i) => `$${i + 1}`).join(', ')}, $${at + 1}, 1, 'fact_predicate',
           $${at + 2}::jsonb, $${at + 3}, 'passed', 1, now(), now())`,
        [...values, key, JSON.stringify(fact), factId],
      );
    }

    /** A step waiting on its acceptance in goal run `goalRunId`. */
    const stepOf = (goalRunId: string) => step(goalRunId, 's', { status: 'waiting' });

    const setOutcomeDecision = (goalRunId: string, decisionId: string) =>
      raw('update goal_runs set outcome_decision_id = $3 where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
        decisionId,
      ]);

    async function workerRun(taskId: string): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into worker_runs (workspace_id, status, task_id) values ($1, 'running', $2)
         returning id`,
        [workspaceId, taskId],
      );
      return rows[0]?.id as string;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'go1-goal-invariant-checks',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('I-G1: each attempt of a StepRun is at most one Task', () => {
      it('counts attempts that do not number 1..attempt_count, and two unfinished attempts at once', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['ok', 'short', 'gap', 'both']);
        const ok = await step(goalRunId, 'ok', { attemptCount: 2 });
        await task(goalRunId, ok, { attempt: 1, status: 'failed' });
        await task(goalRunId, ok, { attempt: 2, status: 'running' });
        await task(goalRunId, ok, { status: 'running' }); // a nested child Task: no attempt
        const short = await step(goalRunId, 'short', { attemptCount: 2 });
        await task(goalRunId, short, { attempt: 1, status: 'failed' });
        const gap = await step(goalRunId, 'gap', { attemptCount: 2 });
        await task(goalRunId, gap, { attempt: 1, status: 'failed' });
        await task(goalRunId, gap, { attempt: 3, status: 'failed' });
        const both = await step(goalRunId, 'both', { attemptCount: 2 });
        await task(goalRunId, both, { attempt: 1, status: 'running' });
        await task(goalRunId, both, { attempt: 2, status: 'queued' });

        const result = await check((client) => checkIG1(client, ALL));
        expect(result.invariant).toBe('I-G1');
        expect(mentioned(result, ok)).toBe(false);
        expect(flagged(result, 'attempts', short)).toBe(true);
        expect(flagged(result, 'attempts', gap)).toBe(true);
        expect(flagged(result, 'concurrent', both)).toBe(true);
        expect(flagged(result, 'attempts', both)).toBe(false);
      });

      it('GO19: a step of another kind has no attempt Task to count', async () => {
        const goalRunId = await goal({ currentRevision: 2 });
        const kept = [
          { key: 'go', kind: 'approval' },
          { key: 'work', kind: 'worker' },
        ];
        await revision(goalRunId, 1, [
          { key: 'act', kind: 'operation' },
          { key: 'gone', kind: 'operation' },
          ...kept,
        ]);
        // Its kind is what the revision that introduced it says, also once a later one has no
        // such step, or a Worker step of its key.
        await revision(goalRunId, 2, ['act', ...kept]);
        const act = await step(goalRunId, 'act', { attemptCount: 2, status: 'superseded' });
        const gone = await step(goalRunId, 'gone', { attemptCount: 1, status: 'superseded' });
        const go = await step(goalRunId, 'go', { attemptCount: 1 });
        const work = await step(goalRunId, 'work', { attemptCount: 1 });

        const result = await check((client) => checkIG1(client, ALL));
        expect(mentioned(result, act)).toBe(false);
        expect(mentioned(result, gone)).toBe(false);
        expect(mentioned(result, go)).toBe(false);
        expect(flagged(result, 'attempts', work)).toBe(true);
      });

      it('counts an attempt Task carried by more than one WorkerRun (S11 GO2)', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['one-run', 'two-runs']);
        const oneRunStep = await step(goalRunId, 'one-run', { attemptCount: 1 });
        const oneRun = await task(goalRunId, oneRunStep, { attempt: 1, status: 'running' });
        await workerRun(oneRun);
        const twoRunsStep = await step(goalRunId, 'two-runs', { attemptCount: 1 });
        const twoRuns = await task(goalRunId, twoRunsStep, { attempt: 1, status: 'running' });
        await workerRun(twoRuns);
        await workerRun(twoRuns);
        // A nested child Task (no attempt number) keeps Task-internal retry: not counted.
        const child = await task(goalRunId, oneRunStep, { attempt: null, status: 'running' });
        await workerRun(child);
        await workerRun(child);

        const result = await check((client) => checkIG1(client, ALL));
        expect(flagged(result, 'runs', twoRuns)).toBe(true);
        expect(mentioned(result, oneRun)).toBe(false);
        expect(mentioned(result, child)).toBe(false);
      });

      it('counts the unique index going missing', async () => {
        const result = await checkRolledBack('drop index tasks_step_attempt_uidx', (client) =>
          checkIG1(client, ALL),
        );
        expect(
          result.sample.some((line) => line.startsWith('index tasks:tasks_step_attempt_uidx')),
        ).toBe(true);
        const intact = await check((client) => checkIG1(client, ALL));
        expect(intact.sample.some((line) => line.startsWith('index '))).toBe(false);
      });
    });

    describe('I-G2: only steps of the current plan revision advance', () => {
      it('counts a step dropped or redefined without being superseded, and a finished one redefined', async () => {
        const goalRunId = await goal({ currentRevision: 2 });
        await revision(goalRunId, 1, ['same', 'redefined', 'dropped', 'done']);
        await revision(goalRunId, 2, [
          'same',
          { key: 'redefined', note: 'v2' },
          { key: 'done', note: 'v2' },
        ]);
        const same = await step(goalRunId, 'same');
        const redefined = await step(goalRunId, 'redefined');
        const dropped = await step(goalRunId, 'dropped', { status: 'pending' });
        const done = await step(goalRunId, 'done', { status: 'succeeded' });

        const result = await check((client) => checkIG2(client, ALL));
        expect(result.invariant).toBe('I-G2');
        expect(mentioned(result, same)).toBe(false);
        expect(flagged(result, 'unfinished-not-in-plan', redefined)).toBe(true);
        expect(flagged(result, 'unfinished-not-in-plan', dropped)).toBe(true);
        expect(flagged(result, 'finished-redefined', done)).toBe(true);
      });

      it('counts a planned step with no live StepRun while the goal runs, not once it has ended', async () => {
        const running = await goal();
        await revision(running, 1, ['missing']);
        const ended = await goal({ status: 'failed' });
        await revision(ended, 1, ['missing']);

        const result = await check((client) => checkIG2(client, ALL));
        expect(flagged(result, 'planned-without-step', running)).toBe(true);
        expect(mentioned(result, ended)).toBe(false);
      });

      it('counts an attempt started outside its step’s live window, and an accepted revision past the current one', async () => {
        const goalRunId = await goal({ currentRevision: 2 });
        await revision(goalRunId, 1, ['x']);
        await revision(goalRunId, 2, ['x', 'y']);
        const ahead = await revision(goalRunId, 3, ['x', 'y', 'z']);
        const x = await step(goalRunId, 'x', { attemptCount: 1 });
        const y = await step(goalRunId, 'y', { introducedIn: 2, attemptCount: 1 });
        const inWindow = await task(goalRunId, x, { attempt: 1, planRevision: 2 });
        const before = await task(goalRunId, y, { attempt: 1, planRevision: 1 });

        const result = await check((client) => checkIG2(client, ALL));
        expect(mentioned(result, inWindow)).toBe(false);
        expect(flagged(result, 'task-outside-window', before)).toBe(true);
        expect(flagged(result, 'accepted-off-chain', ahead)).toBe(true);
      });

      it('counts an accepted revision the chain skips, and a revision in force that is not accepted (I-G3: the accepted revisions are one chain)', async () => {
        const forked = await goal({ currentRevision: 3 });
        await revision(forked, 1, ['x']);
        const skipped = await revision(forked, 2, ['x', 'y']);
        await revision(forked, 3, ['x', 'z'], 'accepted', 1);
        const unaccepted = await goal({ currentRevision: 2 });
        await revision(unaccepted, 1, ['x']);
        await revision(unaccepted, 2, ['x', 'y'], 'proposed');
        const healthy = await goal({ status: 'completed', currentRevision: 2 });
        const healthyRevisions = [
          await revision(healthy, 1, ['x']),
          await revision(healthy, 2, ['x', 'y']),
          await revision(healthy, 3, ['x', 'w'], 'rejected', 2),
          await revision(healthy, 4, ['w'], 'rejected', 1),
        ];

        const result = await check((client) => checkIG2(client, ALL));
        expect(flagged(result, 'accepted-off-chain', skipped)).toBe(true);
        expect(flagged(result, 'chain-not-accepted', unaccepted)).toBe(true);
        for (const id of [healthy, ...healthyRevisions]) expect(mentioned(result, id)).toBe(false);
      });

      it.each([
        ['goal_runs', 'goal_runs_status_guard'],
        ['plan_revisions', 'plan_revisions_guard'],
        ['plan_revisions', 'plan_revisions_adopted'],
        ['step_runs', 'step_runs_status_guard'],
        ['tasks', 'tasks_goal_step_immutable'],
      ])(
        'counts the guard %s.%s disabled, or switched to fire only under replica',
        async (table, trigger) => {
          for (const breach of [
            `alter table ${table} disable trigger ${trigger}`,
            `alter table ${table} enable replica trigger ${trigger}`,
          ]) {
            const result = await checkRolledBack(breach, (client) => checkIG2(client, ALL));
            expect(
              result.sample.some((line) => line.startsWith(`guards ${table}:${trigger} (`)),
              breach,
            ).toBe(true);
          }
          const intact = await check((client) => checkIG2(client, ALL));
          expect(intact.sample.some((line) => line.startsWith('guards '))).toBe(false);
        },
      );
    });

    describe('I-G5: a GoalRun’s outcome rests on its verification or on its requester’s word (S11 GO4a)', () => {
      it('counts a run achieved by check whose latest round did not pass whole on the current plan, with a check the platform made', async () => {
        const byCheck = (fields: GoalFields = {}) =>
          goal({ status: 'completed', outcomeBasis: 'verified_by_check', ...fields });
        const healthy = await byCheck();
        await declare(healthy, [observed('up'), confirmation('report')]);
        await acceptance(healthy, 'up');
        await acceptance(healthy, 'report', { kind: 'requester_confirm' });
        // An earlier round that did not pass does not count: the latest decides.
        const retried = await byCheck();
        await declare(retried, [observed('up')]);
        await acceptance(retried, 'up', { status: 'failed' });
        await acceptance(retried, 'up', { round: 2 });
        const noRound = await byCheck();
        const notPassed = await byCheck();
        await acceptance(notPassed, 'up');
        await acceptance(notPassed, 'up', { round: 2, status: 'failed' });
        await acceptance(notPassed, 'down', { round: 2 });
        const pending = await byCheck();
        await acceptance(pending, 'up');
        await acceptance(pending, 'down', { status: 'pending' });
        const offPlan = await byCheck({ currentRevision: 2 });
        await acceptance(offPlan, 'up', { planRevision: 1 });
        const confirmedOnly = await byCheck();
        await acceptance(confirmedOnly, 'report', { kind: 'requester_confirm' });
        const notAchieved = await byCheck({ outcome: 'not_achieved' });
        await acceptance(notAchieved, 'up');

        const result = await check((client) => checkIG5(client, ALL));
        expect(result.invariant).toBe('I-G5');
        expect(mentioned(result, healthy)).toBe(false);
        expect(mentioned(result, retried)).toBe(false);
        for (const [id, detail] of [
          [noRound, 'no acceptance round'],
          [notPassed, 'round 2: 1 not passed, 0 off the current plan, 2 made by the platform'],
          [pending, 'round 1: 1 not passed, 0 off the current plan, 2 made by the platform'],
          [offPlan, 'round 1: 0 not passed, 1 off the current plan, 1 made by the platform'],
          [confirmedOnly, 'round 1: 0 not passed, 0 off the current plan, 0 made by the platform'],
          [
            notAchieved,
            'outcome not_achieved, round 1: 0 not passed, 0 off the current plan, 1 made by the platform',
          ],
        ] as const) {
          expect(result.sample, detail).toContain(
            `achieved-by-check ${workspaceId}:${id} (${detail})`,
          );
        }
      });

      it('counts an outcome on the requester’s word without their own approved Decision saying so', async () => {
        const onWord = async (
          rationale: Record<string, unknown> | null,
          fields: Parameters<typeof decision>[1] = {},
        ) => {
          const id = await goal({ status: 'completed', outcome: 'not_achieved' });
          if (rationale) {
            const decided = await decision(
              { decision: 'goal_outcome', goalRunId: id, outcome: 'not_achieved', ...rationale },
              fields,
            );
            await setOutcomeDecision(id, decided);
          }
          return id;
        };
        const healthy = await onWord({});
        const none = await onWord(null);
        const someoneElse = await onWord({}, { decidedBy: randomUUID() });
        const notApproved = await onWord({}, { status: 'proposed' });
        const otherOutcome = await onWord({ outcome: 'achieved' });
        const otherRun = await onWord({ goalRunId: randomUUID() });
        const otherDecision = await onWord({ decision: 'goal_revision' });

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        for (const id of [none, someoneElse, notApproved, otherOutcome, otherRun, otherDecision]) {
          expect(flagged(result, 'requester-basis', id), id).toBe(true);
        }
        expect(
          result.sample.some(
            (line) =>
              line ===
              `requester-basis ${workspaceId}:${none} (not_achieved on the requester's word, decision none is not theirs saying so)`,
          ),
        ).toBe(true);
      });

      it('counts a reported run (completed, no outcome) with an acceptance check, a plan in force declaring one, or a step not done (C-006 TR3b, goal/0023)', async () => {
        // What the CHECKs already hold at rest (`goal_runs_reported`: a read-only scheduled run's)
        // cannot be written even with the guards off; these are what only the guard holds.
        const reported = async (
          steps: Record<string, string> = { s: 'succeeded' },
          declared: readonly Record<string, unknown>[] = [],
        ) => {
          const id = await goal({ status: 'completed', outcome: null, fromTrigger: true });
          await revision(id, 1, Object.keys(steps), 'accepted', null, declared);
          for (const [key, status] of Object.entries(steps)) await step(id, key, { status });
          return id;
        };
        const healthy = await reported({ s: 'succeeded', t: 'skipped' });
        const checked = await reported();
        await acceptance(checked, 'report', { kind: 'requester_confirm' });
        const declared = await reported({ s: 'succeeded' }, [observed('up')]);
        const undone = await reported({ s: 'succeeded', t: 'failed' });
        const stepless = await reported({});

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        for (const [id, detail] of [
          [checked, '1 acceptance checks'],
          [declared, 'its plan in force declares acceptance'],
          [undone, '1 steps not done of 2'],
          [stepless, '0 steps not done of 0'],
        ] as const) {
          expect(result.sample, detail).toContain(`reported ${workspaceId}:${id} (${detail})`);
        }
        // The guard and the CHECK hold the rest: no reported run that is not a read-only
        // scheduled task's.
        await expect(goal({ status: 'completed', outcome: null })).rejects.toThrow(
          /goal_runs_reported/,
        );
      });

      it('counts a passed check without its evidence: an Observation of that check that satisfied its predicate, or the requester’s own Decision for it', async () => {
        const verifying = () => goal({ status: 'verifying' });
        const healthy = await verifying();
        await acceptance(healthy, 'up');
        await acceptance(healthy, 'report', { kind: 'requester_confirm' });
        const cases: (readonly [string, string])[] = [];
        const breach = async (
          key: string,
          fields: (goalRunId: string) => Promise<AcceptanceFields>,
        ) => {
          const id = await verifying();
          await acceptance(id, key, await fields(id));
          cases.push([id, key]);
        };
        await breach('up', async (id) => ({
          observationId: await checkObservation(id, 1, 'other'),
        }));
        await breach('up', async (id) => ({
          observationId: await checkObservation(randomUUID(), 1, 'up'),
        }));
        await breach('up', async (id) => ({ observationId: await checkObservation(id, 2, 'up') }));
        await breach('up', async (id) => ({
          observationId: await checkObservation(id, 1, 'up', 'unsatisfied'),
        }));
        const confirmation =
          (rationale: Record<string, unknown>, fields: Parameters<typeof decision>[1] = {}) =>
          async (id: string) => ({
            kind: 'requester_confirm' as const,
            decisionId: await decision(
              {
                decision: 'goal_outcome',
                outcome: 'achieved',
                goalRunId: id,
                round: 1,
                checkKey: 'report',
                ...rationale,
              },
              fields,
            ),
          });
        await breach('report', confirmation({}, { decidedBy: randomUUID() }));
        await breach('report', confirmation({}, { status: 'rejected' }));
        await breach('report', confirmation({ outcome: 'not_achieved' }));
        await breach('report', confirmation({ round: 2 }));
        await breach('report', confirmation({ checkKey: 'other' }));
        await breach('report', confirmation({ goalRunId: randomUUID() }));
        // Every breach is written before the check reads: unawaited, they raced it, and the loop
        // below asserted only the cases that happened to land in between (#677's failure).
        expect(cases).toHaveLength(10);

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        for (const [id, key] of cases) {
          const kind = key === 'up' ? 'observe_predicate' : 'requester_confirm';
          expect(result.sample, `${id} ${key}`).toContain(
            `passed-without-evidence ${workspaceId}:${id} (round 1 check ${key} (${kind}) passed without its evidence)`,
          );
        }
      });

      // #493 on #1102: each of GO18's clauses flags what it is there to flag, not only leaves a
      // healthy run alone.
      it('counts a run achieved by check over a review, one achieved on a review whose latest round is not reviews passed without a confirmation, a review passed without its assessment passing it, and a review not as declared (S11 GO18)', async () => {
        const REVIEWED = {
          kind: 'review',
          key: 'quality',
          subjects: ['s'],
          criteria: [{ key: 'clear', description: 'Reads clearly', weight: 1 }],
          passAt: 75,
        };
        const declaredReview = ({ kind: _kind, key: _key, ...rest }: typeof REVIEWED) => rest;
        /** A review check of round `round`; settled, by default on an assessment with its verdict. */
        const review = async (
          goalRunId: string,
          fields: {
            readonly status?: 'pending' | 'passed' | 'failed';
            readonly round?: number;
            readonly assessed?: 'passed' | 'failed' | null;
            readonly declared?: typeof REVIEWED;
          } = {},
        ) => {
          const status = fields.status ?? 'passed';
          const round = fields.round ?? 1;
          await raw(
            `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
               plan_revision, kind, review_check, status, attempts, first_attempt_at, settled_at)
             values ($1, $2, $3, 'quality', 1, 'review', $4::jsonb, $5, $6, $7, $8)`,
            [
              workspaceId,
              goalRunId,
              round,
              JSON.stringify(declaredReview(fields.declared ?? REVIEWED)),
              status,
              status === 'pending' ? 0 : 1,
              status === 'pending' ? null : new Date(),
              status === 'pending' ? null : new Date(),
            ],
          );
          const verdict = fields.assessed === undefined ? status : fields.assessed;
          if (verdict === 'passed' || verdict === 'failed') {
            const score = verdict === 'passed' ? 4 : 0;
            await raw(
              `insert into goal_review_assessments (workspace_id, goal_run_id, round, check_key,
                 review_task_id, reviewer_model, executor_models, same_model, lines, comment,
                 points, max_points, pass_at, unassessed, verdict)
               values ($1, $2, $3, 'quality', $4, null, '[]'::jsonb, null, $5::jsonb, null, $6, 4,
                       75, '[]'::jsonb, $7)`,
              [
                workspaceId,
                goalRunId,
                round,
                randomUUID(),
                JSON.stringify([
                  {
                    criterion: 'clear',
                    weight: 1,
                    score,
                    reason: 'r',
                    points: score,
                    maxPoints: 4,
                  },
                ]),
                score,
                verdict,
              ],
            );
          }
        };
        const byReview = () => goal({ status: 'completed', outcomeBasis: 'reviewer_assessed' });

        const healthy = await byReview();
        await declare(healthy, [REVIEWED]);
        await review(healthy);
        // F7: a round with a review is never achieved by check alone.
        const checkOverReview = await goal({
          status: 'completed',
          outcomeBasis: 'verified_by_check',
        });
        await declare(checkOverReview, [observed('up'), REVIEWED]);
        await acceptance(checkOverReview, 'up');
        await review(checkOverReview);
        // Achieved on a review: none in the round, a confirmation in it, one not passed, no round.
        const noReview = await byReview();
        await declare(noReview, [observed('up')]);
        await acceptance(noReview, 'up');
        const confirmed = await byReview();
        await declare(confirmed, [REVIEWED, confirmation('report')]);
        await review(confirmed);
        await acceptance(confirmed, 'report', { kind: 'requester_confirm' });
        const failed = await byReview();
        await declare(failed, [REVIEWED]);
        await review(failed, { status: 'failed' });
        const noRound = await byReview();
        await declare(noRound, [REVIEWED]);
        // A review passed with no assessment, or with one that failed it.
        const unassessed = await goal({ status: 'verifying' });
        await review(unassessed, { assessed: null });
        const contradicted = await goal({ status: 'verifying' });
        await review(contradicted, { assessed: 'failed' });
        // The plan in force holds the review to a higher line than the round's check was.
        const notAsDeclared = await byReview();
        await declare(notAsDeclared, [{ ...REVIEWED, passAt: 90 }]);
        await review(notAsDeclared);

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        expect(result.sample).toContain(
          `achieved-by-check ${workspaceId}:${checkOverReview} (round 1: 0 not passed, 0 off the current plan, 1 made by the platform, 1 reviews)`,
        );
        for (const [id, detail] of [
          [noReview, 'round 1: 0 not passed, 0 off the current plan, 0 reviews, 0 confirmations'],
          [confirmed, 'round 1: 0 not passed, 0 off the current plan, 1 reviews, 1 confirmations'],
          [failed, 'round 1: 1 not passed, 0 off the current plan, 1 reviews, 0 confirmations'],
          [noRound, 'no acceptance round'],
        ] as const) {
          expect(result.sample, detail).toContain(
            `achieved-by-review ${workspaceId}:${id} (${detail})`,
          );
        }
        for (const id of [unassessed, contradicted]) {
          expect(result.sample, id).toContain(
            `passed-without-evidence ${workspaceId}:${id} (round 1 check quality (review) passed without its evidence)`,
          );
        }
        expect(result.sample).toContain(
          `achieved-not-as-declared ${workspaceId}:${notAsDeclared} (round 1: 1 not as the plan in force declares them, 0 declared checks missing)`,
        );
        expect(flagged(result, 'achieved-by-review', notAsDeclared)).toBe(false);
      });

      it('counts a succeeded step whose declared acceptance checks did not all pass for its current attempt in its latest round (S11 GO4b)', async () => {
        const goalRunId = await goal();
        const checked = (key: string) => ({
          key,
          acceptance: [
            { kind: 'observe_predicate', key: 'up', check: CHECK },
            { kind: 'observe_predicate', key: 'down', check: CHECK },
          ],
        });
        const keys = ['healthy', 'retried', 'noRound', 'notPassed', 'oldAttempt', 'missing'];
        await revision(goalRunId, 1, [...keys.map(checked), 'plain']);
        const succeeded = (key: string, attemptCount = 1) =>
          step(goalRunId, key, { status: 'succeeded', attemptCount });
        const healthy = await succeeded('healthy');
        await stepAcceptance(goalRunId, healthy, 'up');
        await stepAcceptance(goalRunId, healthy, 'down');
        // An earlier round of an earlier attempt that did not pass does not count.
        const retried = await succeeded('retried', 2);
        await stepAcceptance(goalRunId, retried, 'up', { status: 'failed' });
        await stepAcceptance(goalRunId, retried, 'down');
        await stepAcceptance(goalRunId, retried, 'up', { round: 2, attempt: 2 });
        await stepAcceptance(goalRunId, retried, 'down', { round: 2, attempt: 2 });
        // A step that declares none succeeds on its work alone.
        const plain = await succeeded('plain');
        const noRound = await succeeded('noRound');
        const notPassed = await succeeded('notPassed');
        await stepAcceptance(goalRunId, notPassed, 'up');
        await stepAcceptance(goalRunId, notPassed, 'down', { status: 'failed' });
        const oldAttempt = await succeeded('oldAttempt', 2);
        await stepAcceptance(goalRunId, oldAttempt, 'up');
        await stepAcceptance(goalRunId, oldAttempt, 'down');
        const missing = await succeeded('missing');
        await stepAcceptance(goalRunId, missing, 'up');

        const result = await check((client) => checkIG5(client, ALL));
        for (const id of [healthy, retried, plain]) expect(mentioned(result, id), id).toBe(false);
        for (const [id, detail] of [
          [noRound, 'step noRound succeeded at attempt 1: no acceptance round'],
          [
            notPassed,
            'step notPassed succeeded at attempt 1: round 1: 1 not passed for that attempt, 0 declared checks missing',
          ],
          [
            oldAttempt,
            'step oldAttempt succeeded at attempt 2: round 1: 2 not passed for that attempt, 0 declared checks missing',
          ],
          [
            missing,
            'step missing succeeded at attempt 1: round 1: 0 not passed for that attempt, 1 declared checks missing',
          ],
        ] as const) {
          expect(result.sample, detail).toContain(
            `step-succeeded-unverified ${workspaceId}:${id} (${detail})`,
          );
        }
      });

      it('counts a passed step check without an Observation of that check that satisfied its predicate (S11 GO4b)', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['s']);
        const healthy = await step(goalRunId, 'healthy', { status: 'waiting' });
        await stepAcceptance(goalRunId, healthy, 'up');
        const breaches: string[] = [];
        for (const content of [
          { checkKey: 'other' },
          { stepRunId: randomUUID() },
          { goalRunId: randomUUID() },
          { round: 2 },
          { outcome: 'unsatisfied' },
          { purpose: 'acceptance_check' },
        ]) {
          const stepRunId = await step(goalRunId, `s${breaches.length}`, { status: 'waiting' });
          await stepAcceptance(goalRunId, stepRunId, 'up', {
            observationId: await stepCheckObservation(goalRunId, stepRunId, 1, 'up', content),
          });
          breaches.push(stepRunId);
        }

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        for (const id of breaches) {
          expect(result.sample, id).toContain(
            `step-passed-without-evidence ${workspaceId}:${id} (round 1 check up (observe_predicate) passed without its evidence)`,
          );
        }
      });

      it('counts a passed absence check without the gate’s absence of its own call, recorded under a version a person confirmed, after a look that saw the thing there — on the goal and on a step (S11 「门确认不存在」 B, B-c I-AB1)', async () => {
        const CALL = { gatekeeperId: randomUUID(), operation: 'svc.get', params: { name: 'web' } };
        const REVIEW = { reviewedBy: randomUUID(), reviewedAt: new Date().toISOString() };
        await confirmedVersion(CALL, REVIEW);
        // Legacy 773 (review #493 on #1289): confirmations only a draft of the Operation, or one of
        // the same name on another gate, records.
        const ON_A_DRAFT = { reviewedBy: randomUUID(), reviewedAt: REVIEW.reviewedAt };
        await confirmedVersion(CALL, ON_A_DRAFT, { number: 2, status: 'draft' });
        const ON_ANOTHER_GATE = { reviewedBy: randomUUID(), reviewedAt: REVIEW.reviewedAt };
        await confirmedVersion({ ...CALL, gatekeeperId: randomUUID() }, ON_ANOTHER_GATE);
        /** What `acceptance-check.ts` records when the gate confirmed the thing is not there. */
        const CONFIRMED = {
          gatekeeperId: CALL.gatekeeperId,
          operation: CALL.operation,
          absent: { status: 404 },
          absentAnswersReview: REVIEW,
          outcome: 'satisfied',
        };
        const BREACHES: readonly Record<string, unknown>[] = [
          { absent: undefined },
          { expect: CHECK.expect },
          { gatekeeperId: randomUUID() },
          { operation: 'svc.other' },
          { absentAnswersReview: undefined },
          { absentAnswersReview: { reviewedAt: REVIEW.reviewedAt } },
          { absentAnswersReview: { ...REVIEW, reviewedBy: '' } },
          // Legacy 496: a confirmation no version of the Operation records.
          { absentAnswersReview: { ...REVIEW, reviewedBy: randomUUID() } },
          // Legacy 773: only a draft records it, or only the same name on another gate.
          { absentAnswersReview: ON_A_DRAFT },
          { absentAnswersReview: ON_ANOTHER_GATE },
          { outcome: 'unsatisfied' },
        ];
        const observation = async (content: Record<string, unknown>, ago = '0 seconds') => {
          const rows = await raw<{ id: string }>(
            `insert into observations (workspace_id, source_id, activity_id, content, created_at)
             values ($1, $2, $3, $4::jsonb, now() - $5::interval) returning id`,
            [workspaceId, randomUUID(), randomUUID(), JSON.stringify(content), ago],
          );
          return rows[0]?.id as string;
        };
        /** B-c: how the run's look before its work went, over one that saw the thing (`null`: no
         *  look). */
        interface Baseline {
          readonly stepKey?: string | null;
          readonly checkKey?: string;
          readonly call?: unknown;
          readonly status?: string;
          readonly content?: Record<string, unknown>;
          /** How long before the check's Observation the look's was made. */
          readonly ago?: string;
        }
        const BREACHES_OF_THE_LOOK: readonly (Baseline | null)[] = [
          null,
          { status: 'never_seen_present', content: { absent: { status: 404 } } },
          { checkKey: 'other' },
          { call: { ...CALL, params: { name: 'api' } } },
          { content: { purpose: 'acceptance_check' } },
          { content: { absent: { status: 404 } } },
          { ago: '-1 minute' },
        ];
        const look = async (goalRunId: string, stepKey: string | null, baseline: Baseline) => {
          const observationId = await observation(
            {
              purpose: 'absence_baseline',
              goalRunId,
              ...(stepKey !== null ? { stepKey } : {}),
              checkKey: 'gone',
              take: 1,
              gatekeeperId: CALL.gatekeeperId,
              operation: CALL.operation,
              result: { name: 'web' },
              outcome: 'unsatisfied',
              ...baseline.content,
            },
            baseline.ago ?? '1 minute',
          );
          await raw(
            `insert into goal_absence_baselines (workspace_id, goal_run_id, step_key, check_key,
               take, observation_check, status, attempts, first_attempt_at, observation_id,
               settled_at)
             values ($1, $2, $3, $4, 1, $5::jsonb, $6, 1, now(), $7, now())`,
            [
              workspaceId,
              goalRunId,
              baseline.stepKey === undefined ? stepKey : baseline.stepKey,
              baseline.checkKey ?? 'gone',
              JSON.stringify(baseline.call ?? CALL),
              baseline.status ?? 'seen_present',
              observationId,
            ],
          );
        };

        /** A verifying run whose plan declares the absence check `gone`, passed on an Observation
         *  of it with `content` over what the gate's confirmed absence records, after `baseline`. */
        const onGoal = async (content: Record<string, unknown>, baseline: Baseline | null = {}) => {
          const id = await goal({ status: 'verifying' });
          await declare(id, [{ kind: 'observe_absent', key: 'gone', check: CALL }]);
          if (baseline) await look(id, null, baseline);
          const observationId = await observation({
            purpose: 'acceptance_check',
            goalRunId: id,
            round: 1,
            checkKey: 'gone',
            ...CONFIRMED,
            ...content,
          });
          await raw(
            `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
               plan_revision, kind, observation_check, status, attempts, first_attempt_at,
               observation_id, settled_at)
             values ($1, $2, 1, 'gone', 1, 'observe_absent', $3::jsonb, 'passed', 1, now(), $4,
                     now())`,
            [workspaceId, id, JSON.stringify(CALL), observationId],
          );
          return id;
        };
        const stepsOf = await goal();
        await revision(stepsOf, 1, ['s']);
        /** A waiting step of `stepsOf` whose absence check `gone` passed on such an Observation. */
        const onStep = async (content: Record<string, unknown>, baseline: Baseline | null = {}) => {
          const stepKey = `a${randomUUID().slice(0, 8)}`;
          const stepRunId = await step(stepsOf, stepKey, { status: 'waiting' });
          if (baseline) await look(stepsOf, stepKey, baseline);
          const observationId = await observation({
            purpose: 'step_acceptance_check',
            goalRunId: stepsOf,
            stepRunId,
            round: 1,
            checkKey: 'gone',
            ...CONFIRMED,
            ...content,
          });
          await raw(
            `insert into step_acceptance_checks (workspace_id, goal_run_id, step_run_id,
               step_attempt, round, check_key, plan_revision, kind, observation_check, status,
               attempts, first_attempt_at, observation_id, settled_at)
             values ($1, $2, $3, 1, 1, 'gone', 1, 'observe_absent', $4::jsonb, 'passed', 1, now(),
                     $5, now())`,
            [workspaceId, stepsOf, stepRunId, JSON.stringify(CALL), observationId],
          );
          return stepRunId;
        };

        const healthyGoal = await onGoal({});
        const healthyStep = await onStep({});
        const goalBreaches: string[] = [];
        const stepBreaches: string[] = [];
        for (const content of BREACHES) {
          goalBreaches.push(await onGoal(content));
          stepBreaches.push(await onStep(content));
        }
        for (const baseline of BREACHES_OF_THE_LOOK) {
          goalBreaches.push(await onGoal({}, baseline));
          stepBreaches.push(await onStep({}, baseline));
        }
        // A look of the goal's own check does not vouch for a step's, nor a step's for the goal's.
        goalBreaches.push(await onGoal({}, { stepKey: 'a' }));
        stepBreaches.push(await onStep({}, { stepKey: null }));

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthyGoal)).toBe(false);
        expect(mentioned(result, healthyStep)).toBe(false);
        for (const id of goalBreaches) {
          expect(result.sample, id).toContain(
            `passed-without-evidence ${workspaceId}:${id} (round 1 check gone (observe_absent) passed without its evidence)`,
          );
        }
        for (const id of stepBreaches) {
          expect(result.sample, id).toContain(
            `step-passed-without-evidence ${workspaceId}:${id} (round 1 check gone (observe_absent) passed without its evidence)`,
          );
        }
      });

      it('counts the platform’s effect_seen on a "not there" answer without the request’s own absence reconcile check under a confirmed version and a look before the action that saw the thing (S11 「门确认不存在」 reconcile, I-AB1)', async () => {
        const CALL = { gatekeeperId: randomUUID(), operation: 'vm.get', params: { name: 'old' } };
        const REVIEW = { reviewedBy: randomUUID(), reviewedAt: new Date().toISOString() };
        await confirmedVersion(CALL, REVIEW);
        const observation = async (content: Record<string, unknown>, ago: string) => {
          const rows = await raw<{ id: string }>(
            `insert into observations (workspace_id, source_id, activity_id, content, created_at)
             values ($1, $2, $3, $4::jsonb, now() - $5::interval) returning id`,
            [workspaceId, randomUUID(), randomUUID(), JSON.stringify(content), ago],
          );
          return rows[0]?.id as string;
        };
        interface Case {
          /** The look that saw the thing (`null`: none); by default the step's, before the request
           *  (raised 20 minutes ago). */
          readonly baseline?: {
            readonly stepKey?: string | null;
            readonly call?: unknown;
            readonly ago?: string;
          } | null;
          /** What the request's reconcile check declares (`null`: no check). */
          readonly declared?: unknown;
          readonly evidence?: Record<string, unknown>;
        }
        /** Each case its own run: a look of the goal's own check vouches for all its steps. */
        const reconciled = async (c: Case = {}) => {
          const goalRunId = await goal();
          await revision(goalRunId, 1, ['s']);
          const stepKey = `r${randomUUID().slice(0, 8)}`;
          const stepRunId = await step(goalRunId, stepKey, { status: 'waiting' });
          if (c.baseline !== null) {
            const baseline = c.baseline ?? {};
            const looked = await observation(
              { purpose: 'absence_baseline', goalRunId, outcome: 'unsatisfied' },
              baseline.ago ?? '30 minutes',
            );
            await raw(
              `insert into goal_absence_baselines (workspace_id, goal_run_id, step_key, check_key,
                 take, observation_check, status, attempts, first_attempt_at, observation_id,
                 settled_at)
               values ($1, $2, $3, 'gone', 1, $4::jsonb, 'seen_present', 1, now(), $5, now())`,
              [
                workspaceId,
                goalRunId,
                baseline.stepKey === undefined ? stepKey : baseline.stepKey,
                JSON.stringify(baseline.call ?? CALL),
                looked,
              ],
            );
          }
          const requestId = await request({ status: 'executed', stepRunId });
          if (c.declared !== null) {
            await raw(
              `insert into action_request_reconcile_checks
                 (workspace_id, action_request_id, observation_check)
               values ($1, $2, $3::jsonb)`,
              [workspaceId, requestId, JSON.stringify(c.declared ?? CALL)],
            );
          }
          const evidence = await observation(
            {
              purpose: 'reconcile_check',
              actionRequestId: requestId,
              gatekeeperId: CALL.gatekeeperId,
              operation: CALL.operation,
              outcome: 'satisfied',
              absent: { status: 404 },
              absentAnswersReview: REVIEW,
              ...c.evidence,
            },
            '0 seconds',
          );
          const [found] = await raw<{ id: string }>(
            `insert into decisions (workspace_id, status, activity_id, rationale, decided_by,
               decided_at)
             values ($1, 'approved', $2, $3::jsonb, null, now()) returning id`,
            [
              workspaceId,
              randomUUID(),
              JSON.stringify({
                decision: 'reconcile',
                actionRequestId: requestId,
                verdict: 'effect_seen',
                basis: 'observation',
                observationId: evidence,
              }),
            ],
          );
          await raw(
            `update action_requests
                set status = 'failed', failure_kind = 'outcome_unknown', failed_at = now(),
                    reconciliation = 'effect_seen', reconciliation_decision_id = $3
              where workspace_id = $1 and id = $2`,
            [workspaceId, requestId, found?.id],
          );
          return requestId;
        };

        const healthy = await reconciled();
        const onGoalLook = await reconciled({ baseline: { stepKey: null } });
        const breaches = [
          await reconciled({ baseline: null }),
          await reconciled({ baseline: { ago: '0 seconds' } }),
          await reconciled({ baseline: { call: { ...CALL, params: { name: 'new' } } } }),
          await reconciled({ baseline: { stepKey: 'another' } }),
          await reconciled({ declared: null }),
          await reconciled({
            declared: { ...CALL, expect: { path: 'state', op: 'eq', value: 'x' } },
          }),
          await reconciled({ evidence: { absentAnswersReview: undefined } }),
          // Legacy 496: a confirmation no version of the Operation records.
          await reconciled({
            evidence: { absentAnswersReview: { ...REVIEW, reviewedAt: new Date(0).toISOString() } },
          }),
          await reconciled({ evidence: { operation: 'vm.list' } }),
        ];

        const result = await check((client) => checkIG5(client, ALL));
        expect(mentioned(result, healthy)).toBe(false);
        expect(mentioned(result, onGoalLook)).toBe(false);
        for (const id of breaches) {
          expect(flagged(result, 'reconciled-absent-unbaselined', id), id).toBe(true);
        }
      });

      it('counts a passed fact check whose Fact is not the Link it names; a run achieved on a Fact alone is achieved by a check the platform made (S11 GO4c)', async () => {
        const type = `test.go4c.${randomUUID().slice(0, 8)}`;
        const web = await object(`${type}.Service`, { name: 'web' });
        const host = await object(`${type}.Host`, { name: 'web-1' });
        const other = await object(`${type}.Host`, { name: 'web-2' });
        const runsOn = await link(`${type}.runs_on`, web, host);
        const byId = {
          linkType: `${type}.runs_on`,
          source: { objectId: web },
          target: { objectId: host },
        };
        const byIdentity = {
          linkType: `${type}.runs_on`,
          source: { objectType: `${type}.Service`, identity: { name: 'web' } },
          target: { objectType: `${type}.Host`, identity: { name: 'web-1' } },
        };

        const achieved = await goal({ status: 'completed', outcomeBasis: 'verified_by_check' });
        await declare(achieved, [{ kind: 'fact_predicate', key: 'runs', fact: byId }]);
        await factAcceptance(achieved, 'runs', byId, runsOn);
        const healthy = [achieved];
        for (const fact of [byIdentity, { ...byId, source: { objectId: web.toUpperCase() } }]) {
          const id = await goal({ status: 'verifying' });
          await factAcceptance(id, 'runs', fact, runsOn);
          healthy.push(id);
        }
        const breaches: string[] = [];
        for (const [fact, factId] of [
          [byId, await link(`${type}.other`, web, host)],
          [byId, await link(`${type}.runs_on`, web, other)],
          [byId, await link(`${type}.runs_on`, host, web)],
          [
            { ...byIdentity, target: { objectType: `${type}.Host`, identity: { name: 'web-2' } } },
            runsOn,
          ],
          [
            { ...byIdentity, source: { objectType: `${type}.Host`, identity: { name: 'web' } } },
            runsOn,
          ],
          [byId, randomUUID()],
        ] as const) {
          const id = await goal({ status: 'verifying' });
          await factAcceptance(id, 'runs', fact, factId);
          breaches.push(id);
        }
        const stepCheck = async (fact: Record<string, unknown>, factId: string) => {
          const goalRunId = await goal();
          const stepRunId = await stepOf(goalRunId);
          await factAcceptance(goalRunId, 'runs', fact, factId, stepRunId);
          return stepRunId;
        };
        const healthyStep = await stepCheck(byIdentity, runsOn);
        const breachingStep = await stepCheck(byId, await link(`${type}.runs_on`, web, other));

        const result = await check((client) => checkIG5(client, ALL));
        for (const id of [...healthy, healthyStep]) expect(mentioned(result, id), id).toBe(false);
        for (const id of breaches) {
          expect(result.sample, id).toContain(
            `passed-without-evidence ${workspaceId}:${id} (round 1 check runs (fact_predicate) passed without its evidence)`,
          );
        }
        expect(result.sample).toContain(
          `step-passed-without-evidence ${workspaceId}:${breachingStep} (round 1 check runs (fact_predicate) passed without its evidence)`,
        );
      });

      it('counts a run achieved by check on a round that is not the one its plan in force declares, and a succeeded step’s check not as its plan entry declares it (review #493 on GO4c)', async () => {
        const byCheck = async (declared: readonly Record<string, unknown>[] | null) => {
          const id = await goal({ status: 'completed', outcomeBasis: 'verified_by_check' });
          if (declared) await declare(id, declared);
          return id;
        };
        const healthy = await byCheck([observed('up'), confirmation('report')]);
        await acceptance(healthy, 'up');
        await acceptance(healthy, 'report', { kind: 'requester_confirm' });
        // A plan that declares none: the round is the requester's confirmation of the goal.
        const implicit = await byCheck([]);
        await acceptance(implicit, 'requester_confirm', {
          kind: 'requester_confirm',
          prompt: 'a goal',
        });
        // An earlier round off the plan does not count: the latest decides.
        const retried = await byCheck([observed('up')]);
        await acceptance(retried, 'down');
        await acceptance(retried, 'up', { round: 2 });
        const breaches: [string, string][] = [];
        const breach = (id: string, detail: string) => breaches.push([id, detail]);
        const undeclared = await byCheck([observed('up')]);
        await acceptance(undeclared, 'up');
        await acceptance(undeclared, 'down');
        breach(
          undeclared,
          'round 1: 1 not as the plan in force declares them, 0 declared checks missing',
        );
        const otherCheck = await byCheck([observed('up')]);
        await acceptance(otherCheck, 'up', { check: { ...CHECK, operation: 'svc.other' } });
        breach(
          otherCheck,
          'round 1: 1 not as the plan in force declares them, 0 declared checks missing',
        );
        const otherKind = await byCheck([observed('up')]);
        await acceptance(otherKind, 'up', { kind: 'requester_confirm' });
        breach(
          otherKind,
          'round 1: 1 not as the plan in force declares them, 0 declared checks missing',
        );
        const otherPrompt = await byCheck([]);
        await acceptance(otherPrompt, 'requester_confirm', { kind: 'requester_confirm' });
        breach(
          otherPrompt,
          'round 1: 1 not as the plan in force declares them, 0 declared checks missing',
        );
        const missing = await byCheck([observed('up'), observed('down')]);
        await acceptance(missing, 'up');
        await acceptance(missing, 'down');
        await acceptance(missing, 'up', { round: 2 });
        breach(
          missing,
          'round 2: 0 not as the plan in force declares them, 1 declared checks missing',
        );
        const noPlan = await byCheck(null);
        await acceptance(noPlan, 'up');
        breach(
          noPlan,
          'round 1: 1 not as the plan in force declares them, 0 declared checks missing',
        );

        const stepsOf = await goal();
        await revision(stepsOf, 1, [
          { key: 'good', acceptance: [observed('up')] },
          { key: 'bad', acceptance: [observed('up')] },
          { key: 'extra', acceptance: [observed('up')] },
        ]);
        const goodStep = await step(stepsOf, 'good', { status: 'succeeded' });
        await stepAcceptance(stepsOf, goodStep, 'up');
        const badStep = await step(stepsOf, 'bad', { status: 'succeeded' });
        await stepAcceptance(stepsOf, badStep, 'up', {
          check: { ...CHECK, operation: 'svc.other' },
        });
        const extraStep = await step(stepsOf, 'extra', { status: 'succeeded' });
        await stepAcceptance(stepsOf, extraStep, 'up');
        await stepAcceptance(stepsOf, extraStep, 'down');

        const result = await check((client) => checkIG5(client, ALL));
        for (const id of [healthy, implicit, retried, goodStep]) {
          expect(flagged(result, 'achieved-not-as-declared', id), id).toBe(false);
          expect(flagged(result, 'step-succeeded-not-as-declared', id), id).toBe(false);
        }
        for (const [id, detail] of breaches) {
          expect(result.sample, detail).toContain(
            `achieved-not-as-declared ${workspaceId}:${id} (${detail})`,
          );
        }
        for (const [id, key] of [
          [badStep, 'bad'],
          [extraStep, 'extra'],
        ] as const) {
          expect(result.sample, key).toContain(
            `step-succeeded-not-as-declared ${workspaceId}:${id} (step ${key} round 1: 1 not as its plan entry declares them)`,
          );
        }
      });

      it('a step’s observe_compare check is as declared, and passed on an Observation of it that its reading agrees with (OC-1)', async () => {
        const goalRunId = await goal();
        const observe = { gatekeeperId: randomUUID(), operation: 'svc.status', path: 'state' };
        const said = { reading: { path: 'state' }, observe, relation: 'equals' };
        const compare = { kind: 'observe_compare', key: 'as_reported', ...said };
        /** What each step's row and its Observation say otherwise than a healthy one's. */
        const cases: Record<
          string,
          { row?: Record<string, unknown>; seen?: Record<string, unknown>; status?: string }
        > = {
          healthy: {},
          notPassed: { status: 'failed', row: { reading: 'down' } },
          missing: { status: 'none' },
          otherCheck: {
            row: { compare_check: { ...said, observe: { ...observe, path: 'name' } } },
            seen: { path: 'name' },
          },
          differs: { row: { reading: 'down' } },
          nothingSeen: { seen: { value: undefined } },
          otherPurpose: { seen: { purpose: 'goal_acceptance_check' } },
          otherGoal: { seen: { goalRunId: randomUUID() } },
          otherStep: { seen: { stepRunId: randomUUID() } },
          otherAttempt: { seen: { stepAttempt: 2 } },
          otherRound: { seen: { round: 2 } },
          otherKey: { seen: { checkKey: 'up' } },
          otherGate: { seen: { gatekeeperId: randomUUID() } },
          otherCall: { seen: { operation: 'svc.list' } },
          otherPath: { seen: { path: 'name' } },
          predicate: { seen: { expect: CHECK.expect } },
          absence: { seen: { absent: true } },
          readingInIt: { seen: { reading: 'up' } },
          undeclared: {},
        };
        const keys = Object.keys(cases);
        await revision(
          goalRunId,
          1,
          keys.map((key) => ({
            key,
            acceptance: key === 'undeclared' ? [{ ...compare, key: 'another' }] : [compare],
          })),
        );
        const steps: Record<string, string> = {};
        for (const [key, { row = {}, seen = {}, status = 'passed' }] of Object.entries(cases)) {
          const id = await step(goalRunId, key, { status: 'succeeded', attemptCount: 1 });
          steps[key] = id;
          if (status === 'none') continue;
          const observationId = await stepCheckObservation(goalRunId, id, 1, 'as_reported', {
            expect: undefined,
            outcome: undefined,
            stepAttempt: 1,
            ...observe,
            value: 'up',
            ...seen,
          });
          const columns = { compare_check: said, reading: 'up', ...row };
          await raw(
            `insert into step_acceptance_checks (workspace_id, goal_run_id, step_run_id,
               step_attempt, round, check_key, plan_revision, kind, compare_check, reading, status,
               attempts, first_attempt_at, observation_id, settled_at)
             values ($1, $2, $3, 1, 1, 'as_reported', 1, 'observe_compare', $4::jsonb, $5::jsonb,
                     $6, 1, now(), $7, now())`,
            [
              workspaceId,
              goalRunId,
              id,
              JSON.stringify(columns.compare_check),
              JSON.stringify(columns.reading),
              status,
              observationId,
            ],
          );
        }
        const result = await check((client) => checkIG5(client, ALL));
        const linesOf = (key: string) =>
          result.sample
            .filter((line) => line.includes(steps[key] as string))
            .map((line) => line.split(' ')[0])
            .sort();
        const withoutEvidence = ['step-passed-without-evidence'];
        expect(Object.fromEntries(keys.map((key) => [key, linesOf(key)]))).toEqual({
          ...Object.fromEntries(keys.map((key) => [key, withoutEvidence])),
          healthy: [],
          notPassed: ['step-succeeded-unverified'],
          missing: ['step-succeeded-unverified'],
          otherCheck: ['step-succeeded-not-as-declared'],
          undeclared: ['step-succeeded-not-as-declared', 'step-succeeded-unverified'],
        });
      });

      it.each([
        ['goal_runs', 'goal_runs_status_guard'],
        ['goal_acceptance_checks', 'goal_acceptance_checks_guard'],
        ['step_runs', 'step_runs_acceptance_guard'],
        ['step_acceptance_checks', 'step_acceptance_checks_guard'],
      ])(
        'counts the guard %s.%s disabled, or switched to fire only under replica',
        async (table, trigger) => {
          for (const breach of [
            `alter table ${table} disable trigger ${trigger}`,
            `alter table ${table} enable replica trigger ${trigger}`,
          ]) {
            const result = await checkRolledBack(breach, (client) => checkIG5(client, ALL));
            expect(
              result.sample.some((line) => line.startsWith(`guards ${table}:${trigger} (`)),
              breach,
            ).toBe(true);
          }
          const intact = await check((client) => checkIG5(client, ALL));
          expect(intact.sample.some((line) => line.startsWith('guards '))).toBe(false);
        },
      );
    });

    describe('I-G6: a GoalRun stays within its budget', () => {
      const grace = DEFAULT_GOAL_BUDGET_GRACE_MS;

      it('counts a running goal past its wall clock by more than the grace period', async () => {
        const over = await goal({ confirmedAgo: 7200, maxWallClockSeconds: 3600 });
        const within = await goal({ confirmedAgo: 3600 + 60, maxWallClockSeconds: 3600 });
        const paused = await goal({ confirmedAgo: 7200, maxWallClockSeconds: 3600 });
        await raw(
          "update goal_runs set status = 'paused', pause_reason = 'budget_exhausted' where workspace_id = $1 and id = $2",
          [workspaceId, paused],
        );

        const result = await check((client) => checkIG6(client, ALL, grace));
        expect(result.invariant).toBe('I-G6');
        expect(flagged(result, 'wall-clock', over)).toBe(true);
        expect(mentioned(result, within)).toBe(false);
        expect(mentioned(result, paused)).toBe(false);
      });

      it('counts tokens, steps or revisions over budget once nothing of the goal runs and the grace period passed', async () => {
        const withTasks = async (fields: GoalFields, tasks: readonly TaskFields[]) => {
          const goalRunId = await goal({ updatedAgo: 3600, ...fields });
          await revision(goalRunId, 1, ['s']);
          const s = await step(goalRunId, 's', { attemptCount: tasks.length });
          for (const [index, taskFields] of tasks.entries()) {
            await task(goalRunId, s, { attempt: index + 1, ...taskFields });
          }
          return goalRunId;
        };
        const tokens = await withTasks({ maxTokens: 100 }, [{ tokens: 500 }]);
        const steps = await withTasks({ maxSteps: 1 }, [{}, {}]);
        const revisions = await goal({ updatedAgo: 3600, maxRevisions: 0, currentRevision: 2 });
        await revision(revisions, 1, ['s']);
        await revision(revisions, 2, ['s']);
        await step(revisions, 's', { introducedIn: 2 });
        const stillRunning = await withTasks({ maxTokens: 100 }, [
          { tokens: 500, status: 'running' },
        ]);
        const justEnded = await withTasks({ maxTokens: 100 }, [{ tokens: 500, endedAgo: 60 }]);
        const underBudget = await withTasks({ maxTokens: 1000 }, [{ tokens: 500 }]);
        // Legacy 967 stage 2: used past the budget in cache re-reads, counted within it.
        const rereads = await withTasks({ maxTokens: 100 }, [{ tokens: 500, counted: 60 }]);

        const result = await check((client) => checkIG6(client, ALL, grace));
        expect(flagged(result, 'usage', tokens)).toBe(true);
        expect(flagged(result, 'usage', steps)).toBe(true);
        expect(flagged(result, 'usage', revisions)).toBe(true);
        expect(mentioned(result, stillRunning)).toBe(false);
        expect(mentioned(result, justEnded)).toBe(false);
        expect(mentioned(result, underBudget)).toBe(false);
        expect(mentioned(result, rereads)).toBe(false);
      });
    });

    describe('I-G6: the goal planner stops where no step makes progress (S11 GO10)', () => {
      /** An autonomous round of `stepRunId`'s attempt `attempt`, `ago` seconds old, with its
       *  planner Task unless `withTask` is false. */
      async function autonomousRound(
        goalRunId: string,
        stepRunId: string,
        attempt: number,
        ago_: number,
        withTask = true,
      ): Promise<void> {
        const [round] = await raw<{ id: string }>(
          `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
             step_run_id, step_attempt, failure_category, status, kind, created_at, settled_at)
           values ($1, $2, 1, $3, $4, 'transient', 'no_revision', 'autonomous', $5, $5)
           returning id`,
          [workspaceId, goalRunId, stepRunId, attempt, ago(ago_)],
        );
        if (!withTask) return;
        await raw(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, goal_run_id, plan_revision, purpose, planning_round_id,
             observe_scope, output_schema, completed_at)
           values ($1, 'completed', $2, $3, 1, $4, 1, 'planning', $5, '{}', '{}'::jsonb, now())`,
          [workspaceId, ownerId, randomUUID(), goalRunId, round?.id],
        );
      }

      /** A running goal of one failed step `s`, confirmed an hour ago, with `rounds` autonomous
       *  rounds for its attempts, the oldest 50 minutes old, one a minute apart. */
      async function planned(rounds: number, withTask = true): Promise<{ id: string; s: string }> {
        const id = await goal({ confirmedAgo: 3600 });
        await revision(id, 1, ['s']);
        const s = await step(id, 's', { status: 'failed', attemptCount: rounds });
        for (let index = 0; index < rounds; index += 1) {
          await autonomousRound(id, s, index + 1, 3000 - index * 60, withTask);
        }
        return { id, s };
      }

      it('counts a running goal with more rounds in a row than the limit, not one a step or a person interrupted', async () => {
        const limit = GOAL_PLANNER_NO_PROGRESS_LIMIT;
        const over = await planned(limit + 1);
        const atLimit = await planned(limit);
        // Rounds that ran no planner (recorded failed before it) are not counted.
        const noTasks = await planned(limit + 1, false);
        // A step that succeeded after the first round: the rest are within the limit.
        const progressed = await planned(limit + 1);
        await step(progressed.id, 'other', { status: 'succeeded', endedAgo: 3000 - 30 });
        // The requester resumed it after the first round.
        const resumed = await planned(limit + 1);
        await raw(
          `insert into audit_records (workspace_id, actor_principal_id, action, resource_type,
             resource_id, payload, created_at)
           values ($1, $2, 'goal_run.resume', 'goal_run', $3, '{}'::jsonb, $4)`,
          [workspaceId, ownerId, resumed.id, ago(3000 - 30)],
        );
        const paused = await planned(limit + 1);
        await raw(
          "update goal_runs set status = 'paused', pause_reason = 'no_progress' where workspace_id = $1 and id = $2",
          [workspaceId, paused.id],
        );

        const result = await check((client) => checkIG6(client, ALL, DEFAULT_GOAL_BUDGET_GRACE_MS));
        expect(flagged(result, 'no-progress', over.id)).toBe(true);
        for (const fine of [atLimit, noTasks, progressed, resumed, paused]) {
          expect(mentioned(result, fine.id)).toBe(false);
        }
      });
    });

    describe('I-G9: only a live step of a live GoalRun raises actions, and only those run', () => {
      it('counts a request of a cancelled step or a cancelling goal left pending or queued', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['cancelled', 'live']);
        const cancelled = await step(goalRunId, 'cancelled', { status: 'cancelled' });
        const live = await step(goalRunId, 'live');
        const leftPending = await request({ status: 'pending_approval', stepRunId: cancelled });
        const withdrawn = await request({ status: 'withdrawn', stepRunId: cancelled });
        const ofLiveStep = await request({ status: 'auto_approved', stepRunId: live });

        const cancelling = await goal({ status: 'cancelling' });
        await revision(cancelling, 1, ['s']);
        const stepOfCancelling = await step(cancelling, 's');
        const leftQueued = await request({ status: 'auto_approved', stepRunId: stepOfCancelling });

        const result = await check((client) => checkIG9(client, ALL));
        expect(result.invariant).toBe('I-G9');
        expect(flagged(result, 'not-withdrawn', leftPending)).toBe(true);
        expect(flagged(result, 'not-withdrawn', leftQueued)).toBe(true);
        expect(mentioned(result, withdrawn)).toBe(false);
        expect(mentioned(result, ofLiveStep)).toBe(false);
      });

      it('counts a request that ran after its step was cancelled, or was raised after its step ended', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['cancelled', 'superseded']);
        const cancelled = await step(goalRunId, 'cancelled', {
          status: 'cancelled',
          endedAgo: 600,
        });
        const superseded = await step(goalRunId, 'superseded', {
          status: 'superseded',
          endedAgo: 600,
        });
        const ranAfter = await request({
          status: 'executed',
          stepRunId: cancelled,
          requestedAgo: 1200,
          executingAgo: 300,
        });
        const ranBefore = await request({
          status: 'executed',
          stepRunId: cancelled,
          requestedAgo: 1200,
          executingAgo: 900,
        });
        const raisedAfter = await request({
          status: 'denied',
          stepRunId: superseded,
          requestedAgo: 300,
        });

        const result = await check((client) => checkIG9(client, ALL));
        expect(flagged(result, 'ran-after-cancel', ranAfter)).toBe(true);
        expect(mentioned(result, ranBefore)).toBe(false);
        expect(flagged(result, 'raised-after-end', raisedAfter)).toBe(true);
      });

      it('counts a request of a superseded step left pending, or run after the step ended, unless the revision released it (S11 GO3b)', async () => {
        const goalRunId = await goal({ currentRevision: 2 });
        await revision(goalRunId, 1, ['a', 'b']);
        await revision(goalRunId, 2, ['b']);
        const superseded = await step(goalRunId, 'a', {
          status: 'superseded',
          supersededIn: 2,
          endedAgo: 600,
        });
        const releasedPending = await request({
          status: 'pending_approval',
          stepRunId: superseded,
        });
        const releasedRan = await request({
          status: 'executed',
          stepRunId: superseded,
          executingAgo: 300,
        });
        const leftQueued = await request({ status: 'auto_approved', stepRunId: superseded });
        const ranAfter = await request({
          status: 'executed',
          stepRunId: superseded,
          executingAgo: 300,
        });
        const ranBefore = await request({
          status: 'executed',
          stepRunId: superseded,
          executingAgo: 900,
        });
        await raw(
          `update plan_revisions set removals = $3::jsonb
            where workspace_id = $1 and goal_run_id = $2 and revision = 2`,
          [
            workspaceId,
            goalRunId,
            JSON.stringify({ a: { mode: 'let_finish', release: [releasedPending, releasedRan] } }),
          ],
        );

        const result = await check((client) => checkIG9(client, ALL));
        expect(flagged(result, 'not-withdrawn', leftQueued)).toBe(true);
        expect(flagged(result, 'ran-after-cancel', ranAfter)).toBe(true);
        expect(mentioned(result, releasedPending)).toBe(false);
        expect(mentioned(result, releasedRan)).toBe(false);
        expect(mentioned(result, ranBefore)).toBe(false);
      });

      it('counts a request whose step is not the one its Worker’s Task runs for', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, ['s']);
        const s = await step(goalRunId, 's', { attemptCount: 1 });
        const run = await workerRun(await task(goalRunId, s, { attempt: 1, status: 'running' }));
        const matching = await request({
          status: 'auto_approved',
          stepRunId: s,
          workerRunId: run,
        });
        const unrecorded = await request({
          status: 'auto_approved',
          stepRunId: null,
          workerRunId: run,
        });
        const other = await step(goalRunId, 'o', { attemptCount: 0, status: 'pending' });
        const wrongStep = await request({
          status: 'auto_approved',
          stepRunId: other,
          workerRunId: run,
        });
        const noWorker = await request({
          status: 'auto_approved',
          stepRunId: other,
          workerRunId: null,
        });
        const outside = await request({
          status: 'auto_approved',
          stepRunId: null,
          workerRunId: await workerRun(await task(goalRunId, s, { attempt: null })),
        });

        const result = await check((client) => checkIG9(client, ALL));
        expect(mentioned(result, matching)).toBe(false);
        expect(flagged(result, 'step-mismatch', unrecorded)).toBe(true);
        expect(flagged(result, 'step-mismatch', wrongStep)).toBe(true);
        expect(flagged(result, 'step-mismatch', noWorker)).toBe(true);
        // A nested child Task runs for its caller's step too: its requests must record it.
        expect(flagged(result, 'step-mismatch', outside)).toBe(true);
      });

      it('GO19: an operation step’s request has no Worker behind it; one from a Worker, or of an approval step, is still counted', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, [
          { key: 'act', kind: 'operation' },
          { key: 'go', kind: 'approval' },
          's',
        ]);
        const act = await step(goalRunId, 'act', { attemptCount: 1 });
        const go = await step(goalRunId, 'go', { attemptCount: 1 });
        const s = await step(goalRunId, 's', { attemptCount: 1 });
        const run = await workerRun(await task(goalRunId, s, { attempt: 1, status: 'running' }));
        const platform = await request({
          status: 'auto_approved',
          stepRunId: act,
          workerRunId: null,
        });
        const byWorker = await request({
          status: 'auto_approved',
          stepRunId: act,
          workerRunId: run,
        });
        const ofApproval = await request({
          status: 'auto_approved',
          stepRunId: go,
          workerRunId: null,
        });

        const result = await check((client) => checkIG9(client, ALL));
        expect(mentioned(result, platform)).toBe(false);
        expect(flagged(result, 'step-mismatch', byWorker)).toBe(true);
        expect(flagged(result, 'step-mismatch', ofApproval)).toBe(true);
      });

      it.each([['action_requests_status_guard'], ['action_requests_step_run_immutable']])(
        'counts the guard %s disabled, or switched to fire only under replica',
        async (trigger) => {
          for (const breach of [
            `alter table action_requests disable trigger ${trigger}`,
            `alter table action_requests enable replica trigger ${trigger}`,
          ]) {
            const result = await checkRolledBack(breach, (client) => checkIG9(client, ALL));
            expect(
              result.sample.some((line) => line.startsWith(`guard action_requests:${trigger} (`)),
              breach,
            ).toBe(true);
          }
          const intact = await check((client) => checkIG9(client, ALL));
          expect(intact.sample.some((line) => line.startsWith('guard '))).toBe(false);
        },
      );
    });

    describe('I-G10, I-G15 (GO19a): a step that asks a person', () => {
      const CHECKPOINT = { key: 'go', kind: 'approval' };

      async function principal(kind: 'human' | 'service'): Promise<string> {
        const id = randomUUID();
        await raw(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, $3, 'operator', 'an approver')`,
          [workspaceId, id, kind],
        );
        return id;
      }

      /** What attempt 1 of checkpoint `stepRunId` asked, and what became of it. */
      async function asked(
        goalRunId: string,
        stepRunId: string,
        status: string,
        fields: {
          readonly decidedBy?: string;
          readonly ofRequester?: boolean;
          readonly rationale?: Record<string, unknown>;
          readonly decisionGoal?: string | null;
          readonly decisionBy?: string;
        } = {},
      ): Promise<string> {
        const id = randomUUID();
        const decided = status === 'approved' || status === 'rejected';
        const decisionId = decided ? randomUUID() : null;
        const decidedBy = decided ? (fields.decidedBy ?? ownerId) : null;
        if (decided) {
          await raw(
            `insert into decisions (workspace_id, id, status, activity_id, summary, rationale,
               decided_by, decided_at, goal_run_id)
             values ($1, $2, $3, $4, 'a checkpoint', $5::jsonb, $6, now(), $7)`,
            [
              workspaceId,
              decisionId,
              status,
              randomUUID(),
              JSON.stringify(
                fields.rationale ?? { decision: 'goal_step_approval', stepApprovalId: id },
              ),
              fields.decisionBy ?? decidedBy,
              fields.decisionGoal === undefined ? goalRunId : fields.decisionGoal,
            ],
          );
        }
        await raw(
          `insert into step_approvals (workspace_id, id, goal_run_id, step_run_id, step_attempt,
             status, prompt, approver_kind, gatekeeper_id, requester_may_decide, requester_id,
             expires_at, decided_by, decision_id, card_digest, reject_reason, settled_at)
           values ($1, $2, $3, $4, 1, $5, 'Go on?', $6, $7, $8, $9, now() + interval '1 day',
             $10, $11, $12, $13, $14)`,
          [
            workspaceId,
            id,
            goalRunId,
            stepRunId,
            status,
            fields.ofRequester === false ? 'gate' : 'requester',
            fields.ofRequester === false ? randomUUID() : null,
            fields.ofRequester !== false,
            ownerId,
            decidedBy,
            decisionId,
            decided ? 'sha256:card' : null,
            status === 'rejected' ? 'not today' : null,
            status === 'pending' ? null : new Date(),
          ],
        );
        return id;
      }

      async function checkpoint(status: string): Promise<{ goalRunId: string; go: string }> {
        const goalRunId = await goal();
        await revision(goalRunId, 1, [CHECKPOINT]);
        const go = await step(goalRunId, 'go', { kind: 'approval', status, attemptCount: 1 });
        return { goalRunId, go };
      }

      it('counts a Task of a step that is not a Worker’s, and a kind that is not the plan’s', async () => {
        const goalRunId = await goal();
        await revision(goalRunId, 1, [
          CHECKPOINT,
          { key: 'act', kind: 'operation' },
          'work',
          { key: 'said', kind: 'approval' },
        ]);
        const go = await step(goalRunId, 'go', { kind: 'approval', attemptCount: 1 });
        const act = await step(goalRunId, 'act', { kind: 'operation' });
        const work = await step(goalRunId, 'work', { attemptCount: 1 });
        const said = await step(goalRunId, 'said');
        const healthy = await task(goalRunId, work, { attempt: 1 });
        const ofCheckpoint = await task(goalRunId, go, { attempt: 1 });
        const ofOperation = await task(goalRunId, act, { attempt: null });

        const result = await check((client) => checkIG10(client, ALL));
        expect(result.invariant).toBe('I-G10');
        expect(flagged(result, 'task-of-another-kind', ofCheckpoint)).toBe(true);
        expect(flagged(result, 'task-of-another-kind', ofOperation)).toBe(true);
        expect(flagged(result, 'kind-not-as-planned', said)).toBe(true);
        for (const id of [healthy, go, act, work]) expect(mentioned(result, id)).toBe(false);
      });

      it('counts a checkpoint decided by someone it was not for, or by no person', async () => {
        const other = await principal('human');
        const service = await principal('service');
        const decidedFor = async (fields: Parameters<typeof asked>[3]) => {
          const { goalRunId, go } = await checkpoint('succeeded');
          return asked(goalRunId, go, 'approved', fields);
        };
        const byRequester = await decidedFor({});
        const byApprover = await decidedFor({ ofRequester: false, decidedBy: other });
        const byAnother = await decidedFor({ decidedBy: other });
        const byItsRequester = await decidedFor({ ofRequester: false });
        const byService = await decidedFor({ ofRequester: false, decidedBy: service });

        const result = await check((client) => checkIG15(client, ALL));
        expect(result.invariant).toBe('I-G15');
        for (const id of [byAnother, byItsRequester, byService]) {
          expect(flagged(result, 'decided-by-another', id)).toBe(true);
        }
        for (const id of [byRequester, byApprover]) expect(mentioned(result, id)).toBe(false);
      });

      it('counts an answer without the decider’s own Decision of it that names the goal', async () => {
        const decidedWith = async (fields: Parameters<typeof asked>[3]) => {
          const { goalRunId, go } = await checkpoint('failed');
          return asked(goalRunId, go, 'rejected', fields);
        };
        const healthy = await decidedWith({});
        const ofAnother = await decidedWith({
          rationale: { decision: 'goal_step_approval', stepApprovalId: randomUUID() },
        });
        const nameless = await decidedWith({ decisionGoal: null });
        const bySomeoneElse = await decidedWith({ decisionBy: await principal('human') });
        const result = await check((client) => checkIG15(client, ALL));
        expect(flagged(result, 'decided-without-decision', ofAnother)).toBe(true);
        expect(flagged(result, 'decided-without-decision', nameless)).toBe(true);
        expect(flagged(result, 'decided-without-decision', bySomeoneElse)).toBe(true);
        expect(mentioned(result, healthy)).toBe(false);
      });

      it('counts a step that is not where its request left it, and a request nobody waits for', async () => {
        const at = async (stepStatus: string, requestStatus: string | null) => {
          const { goalRunId, go } = await checkpoint(stepStatus);
          const id = requestStatus ? await asked(goalRunId, go, requestStatus) : null;
          return { go, id };
        };
        const healthy = [
          await at('waiting', 'pending'),
          await at('succeeded', 'approved'),
          await at('failed', 'rejected'),
          await at('failed', 'expired'),
          await at('cancelled', 'withdrawn'),
        ];
        const broken = [
          await at('waiting', null),
          await at('waiting', 'approved'),
          await at('succeeded', 'expired'),
          await at('succeeded', null),
          await at('failed', 'approved'),
        ];
        const orphan = await at('cancelled', 'pending');

        const result = await check((client) => checkIG15(client, ALL));
        for (const { go } of broken) {
          expect(flagged(result, 'step-not-as-answered', go)).toBe(true);
        }
        expect(flagged(result, 'pending-without-wait', orphan.id ?? '')).toBe(true);
        for (const { go, id } of healthy) {
          expect(mentioned(result, go)).toBe(false);
          expect(mentioned(result, id ?? '')).toBe(false);
        }
      });

      it.each([
        ['tasks', 'tasks_goal_step_kind', checkIG10],
        ['step_runs', 'step_runs_kind', checkIG10],
        ['step_approvals', 'step_approvals_guard', checkIG15],
        ['step_runs', 'step_runs_approval_guard', checkIG15],
        ['step_runs', 'step_runs_withdraw_approval', checkIG15],
      ] as const)('counts the guard %s.%s disabled', async (table, trigger, run) => {
        for (const breach of [
          `alter table ${table} disable trigger ${trigger}`,
          `alter table ${table} enable replica trigger ${trigger}`,
        ]) {
          const result = await checkRolledBack(breach, (client) => run(client, ALL));
          expect(
            result.sample.some((line) => line.startsWith(`guards ${table}:${trigger} (`)),
            breach,
          ).toBe(true);
        }
        const intact = await check((client) => run(client, ALL));
        expect(intact.sample.some((line) => line.startsWith('guards '))).toBe(false);
      });

      it('I-G6: tokens spent stop nothing while every Worker step waits behind a checkpoint', async () => {
        const overspent = async (workStatus: string) => {
          const goalRunId = await goal({ maxTokens: 100, updatedAgo: 7200 });
          await revision(goalRunId, 1, ['first', CHECKPOINT, { key: 'then', dependsOn: ['go'] }]);
          const first = await step(goalRunId, 'first', { status: 'succeeded', attemptCount: 1 });
          await task(goalRunId, first, { attempt: 1, tokens: 500, endedAgo: 7200 });
          await step(goalRunId, 'go', { kind: 'approval', status: 'waiting', attemptCount: 1 });
          await step(goalRunId, 'then', { status: workStatus });
          return goalRunId;
        };
        const waits = await overspent('pending');
        const works = await overspent('ready');
        const result = await check((client) => checkIG6(client, ALL, DEFAULT_GOAL_BUDGET_GRACE_MS));
        expect(mentioned(result, waits)).toBe(false);
        expect(flagged(result, 'usage', works)).toBe(true);
      });

      it('I-G6: a question asked past the step budget is counted, with no Task to show for it', async () => {
        const goalRunId = await goal({ maxSteps: 1, updatedAgo: 7200 });
        await revision(goalRunId, 1, [CHECKPOINT, { ...CHECKPOINT, key: 'also' }]);
        for (const key of ['go', 'also']) {
          await step(goalRunId, key, { kind: 'approval', status: 'waiting', attemptCount: 1 });
        }
        const result = await check((client) => checkIG6(client, ALL, DEFAULT_GOAL_BUDGET_GRACE_MS));
        expect(flagged(result, 'usage', goalRunId)).toBe(true);
      });
    });

    describe('I-G11, I-G12 (GO19b): a step that is an action', () => {
      const GATE = randomUUID();
      const DIGEST = `sha256:${'a'.repeat(64)}`;
      const ACT = {
        key: 'act',
        kind: 'operation',
        operation: { gatekeeperId: GATE, name: 'cert.replace', digest: DIGEST },
      };

      /** A goal whose operation step stands at `status` after one attempt, the request that attempt
       *  acts through at `requestStatus` — none for `null`. */
      async function acting(
        status: string,
        requestStatus: string | null,
        fields: {
          readonly request?: Record<string, unknown>;
          readonly goal?: GoalFields;
          readonly kind?: 'operation' | 'worker';
          /** What the step names as its request: the one made, by default. */
          readonly named?: string | null;
        } = {},
      ) {
        const goalRunId = await goal(fields.goal);
        await revision(goalRunId, 1, [fields.kind === 'worker' ? 'act' : ACT]);
        const act = await step(goalRunId, 'act', {
          kind: fields.kind ?? 'operation',
          status,
          attemptCount: 1,
        });
        const id =
          requestStatus === null ? null : await platformRequest(act, requestStatus, fields);
        const named = fields.named === undefined ? id : fields.named;
        if (fields.kind !== 'worker') {
          await raw(
            'update step_runs set action_request_id = $3 where workspace_id = $1 and id = $2',
            [workspaceId, act, named],
          );
        }
        return { goalRunId, act, id: id ?? '' };
      }

      async function platformRequest(
        stepRunId: string,
        status: string,
        fields: { readonly request?: Record<string, unknown> } = {},
      ): Promise<string> {
        const row = {
          on_behalf_of: ownerId,
          step_attempt: 1,
          gatekeeper_id: GATE,
          action_kind: 'cert.replace',
          operation_digest: DIGEST,
          failure_kind: null,
          reconciliation: null,
          ...fields.request,
        };
        const rows = await raw<{ id: string }>(
          `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind,
             blast_radius, policy_decision, await_decision, on_behalf_of, actor_runtime,
             step_run_id, step_attempt, operation_digest, failure_kind, reconciliation,
             reconciliation_decision_id, requested_at)
           values ($1, $2, $3, $4, 'low', $5, false, $6, 'platform', $7, $8, $9, $10, $11, $12,
             now() - interval '1 hour')
           returning id`,
          [
            workspaceId,
            status,
            row.gatekeeper_id,
            row.action_kind,
            status === 'pending_approval' ? 'require_approval' : 'allow',
            row.on_behalf_of,
            stepRunId,
            row.step_attempt,
            row.operation_digest,
            row.failure_kind,
            row.reconciliation,
            row.reconciliation === null ? null : randomUUID(),
          ],
        );
        return rows[0]?.id as string;
      }

      it('a step that waits for its action, ran it, or lost it: counted by none of them', async () => {
        const healthy = [
          await acting('waiting', 'pending_approval'),
          await acting('waiting', 'auto_approved'),
          await acting('running', 'executing'),
          await acting('succeeded', 'executed'),
          await acting('succeeded', 'verified'),
          await acting('succeeded', 'failed', {
            request: { failure_kind: 'outcome_unknown', reconciliation: 'effect_seen' },
          }),
          // Undone after the step succeeded.
          await acting('succeeded', 'compensated', {
            request: { failure_kind: 'outcome_unknown', reconciliation: 'effect_seen' },
          }),
          await acting('failed', 'failed', { request: { failure_kind: 'refused' } }),
          await acting('cancelled', 'withdrawn'),
        ];
        for (const run of [checkIG1, checkIG9, checkIG10, checkIG11, checkIG12]) {
          const result = await check((client) => run(client, ALL));
          for (const { act, id } of healthy) {
            expect(mentioned(result, act), result.invariant).toBe(false);
            expect(mentioned(result, id), result.invariant).toBe(false);
          }
        }
      });

      it('I-G11 counts a platform request of a Worker’s step, for another person, or of a read-only goal', async () => {
        const broken = [
          await acting('running', 'executing', { kind: 'worker' }),
          await acting('waiting', 'pending_approval', { request: { on_behalf_of: randomUUID() } }),
          await acting('waiting', 'pending_approval', { goal: { fromTrigger: true } }),
        ];
        const result = await check((client) => checkIG11(client, ALL));
        expect(result.invariant).toBe('I-G11');
        for (const { id } of broken) expect(flagged(result, 'not-of-its-step', id)).toBe(true);
      });

      it('I-G11 counts a platform request for anything but what the plan was confirmed with (I-G13)', async () => {
        const broken = [
          await acting('waiting', 'pending_approval', { request: { gatekeeper_id: randomUUID() } }),
          await acting('waiting', 'pending_approval', { request: { action_kind: 'cert.revoke' } }),
          await acting('waiting', 'pending_approval', { request: { operation_digest: null } }),
          await acting('waiting', 'pending_approval', {
            request: { operation_digest: `sha256:${'b'.repeat(64)}` },
          }),
        ];
        const result = await check((client) => checkIG11(client, ALL));
        for (const { id } of broken) expect(flagged(result, 'not-as-confirmed', id)).toBe(true);
      });

      it('I-G12 counts a step that does not go by a request of its own, and a request no attempt started with', async () => {
        const another = await acting('waiting', 'pending_approval');
        const nameless = await acting('waiting', null);
        const borrowed = await acting('waiting', null, { named: another.id });
        const later = await acting('waiting', 'pending_approval', { request: { step_attempt: 2 } });
        const result = await check((client) => checkIG12(client, ALL));
        expect(result.invariant).toBe('I-G12');
        for (const { act } of [nameless, borrowed, later]) {
          expect(flagged(result, 'request-not-its-own', act)).toBe(true);
        }
        expect(flagged(result, 'attempt-not-started', later.id)).toBe(true);
        expect(mentioned(result, another.act)).toBe(false);
        expect(mentioned(result, another.id)).toBe(false);
      });

      it('I-G12 counts a second attempt that goes by the first one’s request though it made its own; not one given the first back', async () => {
        const secondAttempt = (act: string) =>
          raw('update step_runs set attempt_count = 2 where workspace_id = $1 and id = $2', [
            workspaceId,
            act,
          ]);
        const undelivered = { failure_kind: 'not_delivered' };
        const overtaken = await acting('waiting', 'failed', { request: undelivered });
        await secondAttempt(overtaken.act);
        await platformRequest(overtaken.act, 'pending_approval', { request: { step_attempt: 2 } });
        const givenBack = await acting('waiting', 'executed');
        await secondAttempt(givenBack.act);
        const result = await check((client) => checkIG12(client, ALL));
        expect(flagged(result, 'request-not-its-own', overtaken.act)).toBe(true);
        expect(mentioned(result, givenBack.act)).toBe(false);
      });

      it('I-G12 counts a step that succeeded though its action did not run', async () => {
        const broken = [
          await acting('succeeded', 'withdrawn'),
          await acting('succeeded', 'auto_approved'),
          await acting('succeeded', 'failed', { request: { failure_kind: 'refused' } }),
          await acting('succeeded', 'failed', { request: { failure_kind: 'outcome_unknown' } }),
          await acting('succeeded', 'failed', {
            request: { failure_kind: 'outcome_unknown', reconciliation: 'effect_absent' },
          }),
          await acting('succeeded', null),
        ];
        const result = await check((client) => checkIG12(client, ALL));
        for (const { act } of broken) {
          expect(flagged(result, 'succeeded-without-running', act)).toBe(true);
        }
      });

      it('counts the guards switched off, and the index gone with the attempts that made two', async () => {
        for (const [table, trigger, run] of [
          ['action_requests', 'action_requests_platform_guard', checkIG11],
          ['step_runs', 'step_runs_operation_guard', checkIG12],
        ] as const) {
          for (const breach of [
            `alter table ${table} disable trigger ${trigger}`,
            `alter table ${table} enable replica trigger ${trigger}`,
          ]) {
            const result = await checkRolledBack(breach, (client) => run(client, ALL));
            expect(result.sample, breach).toContain(
              `guard ${table}:${trigger} (missing or not enabled)`,
            );
          }
        }
        const { act, id } = await acting('waiting', 'pending_approval');
        const result = await checkRolledBack(
          `drop index action_requests_step_attempt_uidx;
           set local session_replication_role = replica;
           insert into action_requests
           select (jsonb_populate_record(a, jsonb_build_object('id', gen_random_uuid()))).*
             from action_requests a where id = '${id}'`,
          (client) => checkIG12(client, ALL),
        );
        expect(result.sample).toContain(
          'index action_requests:action_requests_step_attempt_uidx (missing or not a valid unique index)',
        );
        expect(flagged(result, 'several-of-an-attempt', act)).toBe(true);
        const intact = await check((client) => checkIG12(client, ALL));
        expect(intact.sample.some((line) => /^(guard|index) /.test(line))).toBe(false);
      });

      it('I-G6: tokens spent stop nothing while every Worker step waits behind an action', async () => {
        const overspent = async (workStatus: string) => {
          const goalRunId = await goal({ maxTokens: 100, updatedAgo: 7200 });
          await revision(goalRunId, 1, ['first', ACT, { key: 'then', dependsOn: ['act'] }]);
          const first = await step(goalRunId, 'first', { status: 'succeeded', attemptCount: 1 });
          await task(goalRunId, first, { attempt: 1, tokens: 500, endedAgo: 7200 });
          await step(goalRunId, 'act', { kind: 'operation', status: 'waiting', attemptCount: 1 });
          await step(goalRunId, 'then', { status: workStatus });
          return goalRunId;
        };
        const waits = await overspent('pending');
        const works = await overspent('ready');
        const result = await check((client) => checkIG6(client, ALL, DEFAULT_GOAL_BUDGET_GRACE_MS));
        expect(mentioned(result, waits)).toBe(false);
        expect(flagged(result, 'usage', works)).toBe(true);
      });
    });

    describe('I-G17, I-G18, I-G19 (RS3): the requester’s word that an achieved goal was not', () => {
      async function refutation(
        goalRunId: string,
        fields: { readonly givenBy?: string; readonly withdrawnBy?: string } = {},
      ): Promise<string> {
        const rows = await raw<{ id: string }>(
          `insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by,
             withdrawn_by, withdrawn_at)
           values ($1, $2, 'surfaced_later', 'it broke the day after', $3, $4, $5) returning id`,
          [
            workspaceId,
            goalRunId,
            fields.givenBy ?? ownerId,
            fields.withdrawnBy ?? null,
            fields.withdrawnBy === undefined ? null : new Date(),
          ],
        );
        return rows[0]?.id as string;
      }

      async function principal(kind: 'human' | 'service'): Promise<string> {
        const id = randomUUID();
        await raw(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, $3, 'member', 'another')`,
          [workspaceId, id, kind],
        );
        return id;
      }

      it('counts a refutation of a goal that did not end achieved', async () => {
        const healthy = await refutation(await goal({ status: 'completed' }));
        const notAchieved = await refutation(
          await goal({ status: 'completed', outcome: 'not_achieved' }),
        );
        const reported = await refutation(
          await goal({ status: 'completed', outcome: null, fromTrigger: true }),
        );
        const running = await refutation(await goal());
        const result = await check((client) => checkIG17(client, ALL));
        expect(result.invariant).toBe('I-G17');
        for (const id of [notAchieved, reported, running]) {
          expect(flagged(result, 'not-achieved', id)).toBe(true);
        }
        expect(mentioned(result, healthy)).toBe(false);
      });

      it('counts one given by another than the requester or by no person, or withdrawn by another', async () => {
        const other = await principal('human');
        const service = await principal('service');
        const healthy = await refutation(await goal({ status: 'completed' }), {
          withdrawnBy: ownerId,
        });
        const byAnother = await refutation(await goal({ status: 'completed' }), { givenBy: other });
        const ofService = await goal({ status: 'completed' });
        await raw('update goal_runs set on_behalf_of = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          ofService,
          service,
        ]);
        const byService = await refutation(ofService, { givenBy: service });
        const takenByAnother = await refutation(await goal({ status: 'completed' }), {
          withdrawnBy: other,
        });
        const result = await check((client) => checkIG18(client, ALL));
        expect(result.invariant).toBe('I-G18');
        expect(flagged(result, 'not-the-requester', byAnother)).toBe(true);
        expect(flagged(result, 'not-the-requester', byService)).toBe(true);
        expect(flagged(result, 'withdrawn-by-another', takenByAnother)).toBe(true);
        expect(mentioned(result, healthy)).toBe(false);
      });

      it('counts the guard switched off and the index gone, with the goals several stand for', async () => {
        for (const breach of [
          'alter table goal_refutations disable trigger goal_refutations_guard',
          'alter table goal_refutations enable replica trigger goal_refutations_guard',
        ]) {
          const result = await checkRolledBack(breach, (client) => checkIG19(client, ALL));
          expect(result.sample, breach).toEqual([
            'guard goal_refutations:goal_refutations_guard (missing or not enabled)',
          ]);
        }
        const twice = await goal({ status: 'completed' });
        const result = await checkRolledBack(
          `drop index goal_refutations_live_uidx;
           insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by)
           select '${workspaceId}', '${twice}', 'surfaced_later', 'said ' || n, '${ownerId}'
             from generate_series(1, 2) n`,
          (client) => checkIG19(client, ALL),
        );
        expect(result.sample).toEqual([
          'index goal_refutations:goal_refutations_live_uidx (missing or not a valid unique index)',
          `several-in-force ${workspaceId}:${twice} (2 refutations in force)`,
        ]);
        const intact = await check((client) => checkIG19(client, ALL));
        expect(intact).toEqual({ invariant: 'I-G19', violations: 0, sample: [] });
      });
    });

    it('runs with every other invariant and is exported as a gauge per invariant', async () => {
      const results = await runInvariantChecks(pool);
      for (const id of [
        'I-G1',
        'I-G2',
        'I-G5',
        'I-G6',
        'I-G9',
        'I-G10',
        'I-G11',
        'I-G12',
        'I-G15',
        'I-G17',
        'I-G18',
      ]) {
        const result = results.find((candidate) => candidate.invariant === id);
        expect(result, id).toBeDefined();
        // This file left breaches of each behind.
        expect(result?.violations, id).toBeGreaterThan(0);
      }
      const metrics = renderInvariantMetricsPrometheus(results, new Date());
      for (const id of [
        'I-G1',
        'I-G2',
        'I-G5',
        'I-G6',
        'I-G9',
        'I-G10',
        'I-G11',
        'I-G12',
        'I-G15',
        'I-G17',
        'I-G18',
      ]) {
        expect(metrics).toMatch(
          new RegExp(`^nexttime_invariant_violations\\{invariant="${id}"\\} [1-9]\\d*$`, 'm'),
        );
      }
      // Its breaches above were rolled back: the database makes them unrepresentable.
      expect(metrics).toMatch(/^nexttime_invariant_violations\{invariant="I-G19"\} 0$/m);
    });
  },
);
