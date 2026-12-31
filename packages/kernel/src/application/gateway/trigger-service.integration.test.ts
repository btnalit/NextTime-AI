import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type OutputSchema,
  type PlatformEvent,
  type PrincipalKind,
  type ProcedureStep,
  ProposeTriggerResultWireSchema,
  type Role,
  SECRET_FIELD_MASK,
  TRIGGER_PROMPT_BUDGET_DEFAULT,
  TRIGGER_PROPOSAL_TTL_DAYS,
  TriggerDefinitionParamsSchema,
  TriggerDetailWireSchema,
  TriggerSchedulePreviewWireSchema,
  type TriggerWire,
  TriggerWireSchema,
  listEnvelope,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { setAgentProfile } from '../../governance/agent-profile/index.js';
import { isExecuteClassCapability } from '../../governance/capability/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { WS_ERROR_CODES, mapDispatchError } from '../../interfaces/ws/rpc.js';
import { subscribeToChatPushEvents, subscribeToPrincipalPushEvents } from '../chat/index.js';
import {
  type PlatformSettings,
  readPlatformSettings,
  updatePlatformSettings,
} from '../platform/index.js';
import {
  ensurePlannerDefinition,
  ensureReviewerDefinition,
  loadPlannerTemplate,
  loadReviewerTemplate,
  readDefinitionContent,
} from '../task/index.js';
import {
  TriggerError,
  claimExpiredProposals,
  expireTriggerProposal,
  nextRunTimes,
  proposeTrigger,
} from '../trigger/index.js';
import {
  deprecateProcedure,
  deprecateWorkerDefinition,
  procedureDraftDigest,
  proposeProcedure,
  proposeWorkerDefinition,
  publishWorkerDefinition,
} from '../worker/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for C-006 TR2: a person's
 * scheduled tasks (Triggers) through `dispatchCapability`, as the console calls them — the reads
 * (`list_triggers`, `get_trigger`, `list_trigger_runs`, `preview_trigger_schedule`) and the changes
 * (`create_trigger`, `update_trigger`, `pause_trigger`, `resume_trigger`, `release_trigger_hold`,
 * `delete_trigger`). Who reads what: an operator or an owner every Trigger, anyone else their own,
 * one they may not read is 404. Who changes what: making one active or changing what it does is its
 * creator's alone (a procedure one as builder or above), stopping it its creator's or an owner's;
 * an owner's pause of someone else's holds it until an owner lifts the hold. Making one active is
 * checked in a fixed order, each refusal writing nothing. Each change is audited
 * (`trigger.<change>`) and pushed to its creator after commit; one that changed nothing is neither.
 * What the database itself refuses is trigger-schema.integration.test.ts's. TR3c: an entry agent's
 * proposals (`propose_trigger`), its person's decision on them (`confirm_trigger`,
 * `reject_trigger`), and their expiry.
 *
 * The platform settings are one global row: this file turns scheduled tasks on and raises the
 * per-person limit for its run, and puts both back after.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };
/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const NIGHTLY = { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' } as const;

const SITE: OutputSchema = {
  type: 'object',
  properties: { site: { type: 'string', minLength: 1 } },
  required: ['site'],
};

const TriggerListSchema = listEnvelope(TriggerWireSchema);

function humanCaller(
  workspaceId: string,
  principalId: string,
  role: Role,
  kind: PrincipalKind = 'human',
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

/** A Handle acting for `obo` — the agent channel, which reads only `obo`'s own Triggers. */
function handleCaller(
  workspaceId: string,
  obo: string,
  capabilities: readonly string[],
): ResolvedCaller {
  const now = Math.floor(Date.now() / 1000);
  return {
    channel: 'handle',
    claims: {
      ws: workspaceId,
      sid: randomUUID(),
      obo,
      scope: { capabilities: [...capabilities], resources: {} },
      jti: randomUUID(),
      iat: now,
      exp: now + 600,
    },
  };
}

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
  'scheduled tasks — C-006 TR2 reads and a person’s changes (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    const ids = {
      owner: randomUUID(),
      operator: randomUUID(),
      alice: randomUUID(), // builder: the creator in most cases
      bob: randomUUID(), // builder
      carol: randomUUID(), // member
    };
    const roles: Record<keyof typeof ids, Role> = {
      owner: 'owner',
      operator: 'operator',
      alice: 'builder',
      bob: 'builder',
      carol: 'member',
    };
    let worker: { definitionId: string; version: number };
    let procedure: { procedureId: string; version: number };
    let keptSettings: PlatformSettings;

    const as = (who: keyof typeof ids) => humanCaller(workspaceId, ids[who], roles[who]);

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ids.owner }, fn, { skipRoleSwitch: true });
    const rows = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => (await client.query(sql, [...params])).rows as T[]);

    const call = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, as(who), name, params);
    const trigger = async (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      TriggerWireSchema.parse(await call(who, name, params));
    const refused = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
      refusal(call(who, name, params));

    const setPlatform = (patch: Partial<PlatformSettings>) =>
      withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));

    /** The workspace's daily cost cap; `null` stored as such is "no cap" (a missing row is the
     *  platform's default for a new workspace, not "none"). */
    const setDailyCap = (usd: number | null) =>
      admin(async (client) => {
        await client.query(
          "delete from quotas where workspace_id = $1 and key = 'task.daily_cost_budget_usd'",
          [workspaceId],
        );
        await client.query(
          `insert into quotas (workspace_id, key, value, updated_by)
           values ($1, 'task.daily_cost_budget_usd', $2::jsonb, $3)`,
          [workspaceId, JSON.stringify(usd), ids.owner],
        );
      });

    /** A published Procedure with one worker step, its `site` parameter bound into the input. */
    async function publishedProcedure(): Promise<{ procedureId: string; version: number }> {
      const row = await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
        proposeProcedure(client, workspaceId, ids.owner, {
          origin: 'human',
          name: `check-${randomUUID().slice(0, 8)}`,
          description: 'Check a site.',
          steps: [
            {
              kind: 'worker',
              ...worker,
              key: 'check',
              input: { mode: 'read' },
              bindings: [{ to: 'target.site', from: '$params', path: 'site' }],
            } as ProcedureStep,
          ],
          parameters: SITE,
        }),
      );
      await call('owner', 'publish_procedure', {
        procedureId: row.id,
        version: row.version,
        draftDigest: procedureDraftDigest(row),
        credentialsReviewed: true,
      });
      return { procedureId: row.id, version: row.version };
    }

    const definition = (fields: Record<string, unknown> = {}) => ({
      name: 'Nightly site check',
      schedule: NIGHTLY,
      action: { kind: 'procedure', ...procedure, parameters: { site: 'main' } },
      budget: BUDGET,
      ...fields,
    });

    const create = (who: keyof typeof ids = 'alice', fields: Record<string, unknown> = {}) =>
      trigger(who, 'create_trigger', definition(fields));

    const triggerCount = async () =>
      (
        await rows<{ count: number }>(
          'select count(*)::int as count from triggers where workspace_id = $1',
          [workspaceId],
        )
      )[0]?.count ?? 0;

    /** How many active Triggers `who` has — what the per-person limit counts. */
    const activeOf = async (who: keyof typeof ids) =>
      (
        await rows<{ active: number }>(
          `select count(*)::int as active from triggers
            where workspace_id = $1 and created_by = $2 and status = 'active'`,
          [workspaceId, ids[who]],
        )
      )[0]?.active ?? 0;

    const changes = (triggerId: string) =>
      rows<{ action: string; actor_principal_id: string; payload: Record<string, unknown> }>(
        `select action, actor_principal_id, payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action like 'trigger.%'
          order by created_at, id`,
        [workspaceId, triggerId],
      );

    /** Every `trigger.updated` pushed to `who` while `fn` runs. */
    async function pushedTo<T>(
      who: keyof typeof ids,
      fn: () => Promise<T>,
    ): Promise<{ result: T; pushed: TriggerWire[] }> {
      const pushed: TriggerWire[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(ids[who], (event: PlatformEvent) => {
        if (event.type === 'trigger.updated') pushed.push(event.trigger);
      });
      try {
        return { result: await fn(), pushed };
      } finally {
        unsubscribe();
      }
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'tr2-triggers',
          ]);
          for (const who of Object.keys(ids) as (keyof typeof ids)[]) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'human', $3, $4)`,
              [workspaceId, ids[who], roles[who], who],
            );
          }
        },
        { skipRoleSwitch: true },
      );
      const proposed = await withWorkspace(
        pool,
        { workspaceId, principalId: ids.owner },
        (client) =>
          proposeWorkerDefinition(client, workspaceId, ids.owner, {
            origin: 'human',
            kind: 'worker',
            definition: { systemPrompt: 'You check a site.' },
          }),
      );
      await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
        publishWorkerDefinition(client, workspaceId, ids.owner, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      worker = { definitionId: proposed.id, version: proposed.version };
      procedure = await publishedProcedure();
      await setDailyCap(10);
      keptSettings = (await withAdminClient(pool, readPlatformSettings)).settings;
      await setPlatform({ triggersEnabled: true, triggerActiveLimitPerPerson: 100 });
    });

    afterAll(async () => {
      // One global row on the shared test database: never leave it changed for the next file.
      await setPlatform({
        triggersEnabled: keptSettings.triggersEnabled,
        triggerActiveLimitPerPerson: keptSettings.triggerActiveLimitPerPerson,
        triggerMinIntervalMinutes: keptSettings.triggerMinIntervalMinutes,
        triggerPromptBudget: keptSettings.triggerPromptBudget,
      });
      await pool.end();
    });

    describe('preview_trigger_schedule', () => {
      it('the next times a schedule fires, the shortest interval allowed and a prompt one’s budget', async () => {
        const preview = TriggerSchedulePreviewWireSchema.parse(
          await call('carol', 'preview_trigger_schedule', { schedule: NIGHTLY, count: 3 }),
        );
        expect(preview.minIntervalMinutes).toBe(15);
        expect(preview.promptBudget).toEqual(TRIGGER_PROMPT_BUDGET_DEFAULT);
        expect(preview.nextRunsAt).toHaveLength(3);
        for (const at of preview.nextRunsAt) expect(at).toMatch(/T03:00:00\.000Z$/);
      });

      it('a schedule create_trigger would refuse is refused the same way (400, the place named)', async () => {
        const mapped = await refused('carol', 'preview_trigger_schedule', {
          schedule: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' },
        });
        expect(mapped).toMatchObject({ status: 400, code: 'invalid_params' });
        const problems = (mapped.details as { problems: string[] }).problems;
        expect(problems.length).toBeGreaterThan(0);
        for (const problem of problems) expect(problem).toMatch(/^schedule\b/);
      });
    });

    describe('create_trigger', () => {
      it('makes an active Trigger at revision 1 with a conversation of its creator’s — audited, and pushed to them after commit', async () => {
        const before = new Date();
        const { result: made, pushed } = await pushedTo('alice', () => create());
        expect(made).toMatchObject({
          status: 'active',
          createdBy: ids.alice,
          revision: 1,
          pendingRevision: null,
          name: 'Nightly site check',
          schedule: NIGHTLY,
          action: {
            kind: 'procedure',
            procedureId: procedure.procedureId,
            version: procedure.version,
            parameters: { site: 'main' },
          },
          readOnly: false,
          budget: BUDGET,
          pauseAfterFailures: 3,
          pauseReason: null,
          pausedBy: null,
          lastRun: null,
          consecutiveFailures: 0,
          endedAt: null,
        });
        expect(made.nextRunAt).toBe(nextRunTimes(NIGHTLY, before, 1)[0]?.toISOString());
        expect(pushed).toEqual([made]);

        const [chat] = await rows<{ owner_principal_id: string; title: string }>(
          'select owner_principal_id, title from chats where workspace_id = $1 and id = $2',
          [workspaceId, made.chatId],
        );
        expect(chat).toEqual({ owner_principal_id: ids.alice, title: 'Nightly site check' });
        expect(await changes(made.id)).toEqual([
          {
            action: 'trigger.create',
            actor_principal_id: ids.alice,
            payload: { resultingStatus: 'active', revision: 1, chatId: made.chatId },
          },
        ]);
      });

      it('pins the latest published version when none is named', async () => {
        const made = await create('alice', {
          action: {
            kind: 'procedure',
            procedureId: procedure.procedureId,
            parameters: { site: 'a' },
          },
        });
        expect(made.action).toMatchObject({ version: procedure.version });
      });

      it('RS2 (I-BL3): a plan that can act and only has checks that are to hold runs read-only or not at all — made or changed', async () => {
        const by = { workspaceId, principalId: ids.owner };
        const acting = await withWorkspace(pool, by, async (client) => {
          const { id: definitionId, version } = await proposeWorkerDefinition(
            client,
            workspaceId,
            ids.owner,
            {
              origin: 'human',
              kind: 'worker',
              definition: { systemPrompt: 'You act.', capabilities: ['request_action'] },
            },
          );
          await publishWorkerDefinition(client, workspaceId, ids.owner, { definitionId, version });
          return { definitionId, version };
        });
        const [a, b] = await rows<{ id: string }>(
          `insert into objects (workspace_id, object_type, identity_key)
           select $1, 'test.rs2.Thing', jsonb_build_object('name', gen_random_uuid())
             from generate_series(1, 2) returning id`,
          [workspaceId],
        );
        const held = await withWorkspace(pool, by, (client) =>
          proposeProcedure(client, workspaceId, ids.owner, {
            origin: 'human',
            name: `held-${randomUUID().slice(0, 8)}`,
            description: 'Check that it still holds.',
            steps: [
              { kind: 'worker', ...acting, key: 'check' } as ProcedureStep,
              {
                kind: 'verify',
                description: 'Still so.',
                check: {
                  kind: 'fact_predicate',
                  key: 'still',
                  intent: 'hold',
                  fact: {
                    linkType: 'test.rs2.runs_on',
                    source: { objectId: a?.id },
                    target: { objectId: b?.id },
                  },
                },
              } as ProcedureStep,
            ],
          }),
        );
        await call('owner', 'publish_procedure', {
          procedureId: held.id,
          version: held.version,
          draftDigest: procedureDraftDigest(held),
          credentialsReviewed: true,
        });
        const action = { kind: 'procedure', procedureId: held.id, version: held.version };
        const refusedFor = {
          status: 400,
          details: {
            problems: [
              expect.stringContaining('every check the platform makes says intent "hold"'),
            ],
          },
        };
        expect(await refused('alice', 'create_trigger', definition({ action }))).toMatchObject(
          refusedFor,
        );
        const made = await create('alice', { action, readOnly: true });
        expect(
          await refused('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 1,
            readOnly: false,
          }),
        ).toMatchObject(refusedFor);
        await call('alice', 'pause_trigger', { triggerId: made.id });
        expect(await call('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
          status: 'active',
        });
      });

      it('refuses in order — credentials, the role, the switch, the schedule, the Procedure, the daily cap, the limit — writing nothing', async () => {
        const count = await triggerCount();
        // A credential in the name, before anything else (even a prompt action).
        const named = await refused('carol', 'create_trigger', {
          ...definition({ name: `Check with Bearer ${FAKE}` }),
          action: { kind: 'prompt', text: 'Is it up?' },
          budget: undefined,
        });
        expect(named).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(named.message).not.toContain(FAKE);
        // A credential in the parameters.
        const params = await refused('alice', 'create_trigger', {
          ...definition(),
          action: {
            kind: 'procedure',
            ...procedure,
            parameters: { site: 'main', auth: { token: FAKE } },
          },
        });
        expect(params).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(params.message).not.toContain(FAKE);
        // A procedure action needs builder or above.
        expect(await refused('carol', 'create_trigger', definition())).toMatchObject({
          status: 403,
          code: 'forbidden',
        });
        // Scheduled tasks turned off — before the schedule.
        await setPlatform({ triggersEnabled: false });
        try {
          expect(
            await refused('alice', 'create_trigger', {
              ...definition(),
              schedule: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
            }),
          ).toMatchObject({ status: 409, code: 'triggers_disabled' });
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        // The schedule.
        const schedule = await refused('alice', 'create_trigger', {
          ...definition(),
          schedule: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' },
        });
        expect(schedule).toMatchObject({ status: 400, code: 'invalid_params' });
        // A Procedure that is not published, and parameters its schema refuses — under `action`.
        const unknown = await refused('alice', 'create_trigger', {
          ...definition(),
          action: { kind: 'procedure', procedureId: randomUUID() },
        });
        expect(unknown).toMatchObject({ status: 400, code: 'invalid_params' });
        expect((unknown.details as { problems: string[] }).problems[0]).toMatch(
          /^action: no published Procedure/,
        );
        const missing = await refused('alice', 'create_trigger', {
          ...definition(),
          action: { kind: 'procedure', ...procedure, parameters: {} },
        });
        expect(missing).toMatchObject({ status: 400, code: 'invalid_params' });
        expect((missing.details as { problems: string[] }).problems.join(' ')).toMatch(
          /action\.parameters/,
        );
        // No daily cost cap (I-T8).
        await setDailyCap(null);
        try {
          expect(await refused('alice', 'create_trigger', definition())).toMatchObject({
            status: 409,
            code: 'daily_cost_cap_unset',
          });
        } finally {
          await setDailyCap(10);
        }
        // As many active as the platform allows each person.
        const active = await activeOf('alice');
        await setPlatform({ triggerActiveLimitPerPerson: active });
        try {
          expect(await refused('alice', 'create_trigger', definition())).toMatchObject({
            status: 409,
            code: 'active_trigger_limit',
            details: { limit: active, active },
          });
        } finally {
          await setPlatform({ triggerActiveLimitPerPerson: 100 });
        }
        expect(await triggerCount()).toBe(count);
      });
    });

    describe('a prompt action — a sentence for the read-only Worker (C-006 TR3b)', () => {
      const TEXT = 'Is the main site up? Say what you saw.';
      const prompt = (fields: Record<string, unknown> = {}) => ({
        name: 'Is the site up?',
        schedule: NIGHTLY,
        action: { kind: 'prompt', text: TEXT },
        ...fields,
      });
      const withCeiling = async <T>(ceiling: typeof BUDGET, fn: () => Promise<T>): Promise<T> => {
        await setPlatform({ triggerPromptBudget: ceiling });
        try {
          return await fn();
        } finally {
          await setPlatform({ triggerPromptBudget: TRIGGER_PROMPT_BUDGET_DEFAULT });
        }
      };

      it('a member makes one: the workspace’s read-only Worker pinned, read-only, on the platform’s budget unless it names a lower one', async () => {
        await setPlatform({ triggerPromptBudget: TRIGGER_PROMPT_BUDGET_DEFAULT });
        const made = await trigger('carol', 'create_trigger', prompt());
        expect(made).toMatchObject({
          status: 'active',
          readOnly: true,
          budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
          action: {
            kind: 'prompt',
            text: TEXT,
            workerDefinitionId: worker.definitionId,
            workerVersion: worker.version,
          },
        });
        expect((await changes(made.id)).map((row) => row.action)).toEqual(['trigger.create']);
        const lower = await trigger(
          'carol',
          'create_trigger',
          prompt({ budget: { ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxTokens: 1000 } }),
        );
        expect(lower.budget).toEqual({ ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxTokens: 1000 });
      });

      it('refuses a budget above the platform’s ceiling field by field, a credential or a read’s mask in the sentence, and readOnly false — writing nothing', async () => {
        const count = await triggerCount();
        const over = await refused(
          'carol',
          'create_trigger',
          prompt({
            budget: { ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxTokens: 10_000_000, maxRevisions: 1 },
          }),
        );
        expect(over).toMatchObject({ status: 400, code: 'invalid_params' });
        expect((over.details as { problems: string[] }).problems).toEqual([
          expect.stringMatching(/^budget\.maxTokens: at most 200000 /),
          expect.stringMatching(/^budget\.maxRevisions: at most 0 /),
        ]);
        const secret = await refused('carol', 'create_trigger', {
          ...prompt(),
          action: { kind: 'prompt', text: `Check with Bearer ${FAKE}` },
        });
        expect(secret).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(secret.message).not.toContain(FAKE);
        // The mask a read shows where a suspected credential stood, sent back as the sentence.
        const masked = await refused('carol', 'create_trigger', {
          ...prompt(),
          action: { kind: 'prompt', text: `Check with ${SECRET_FIELD_MASK} first.` },
        });
        expect(masked).toMatchObject({
          status: 400,
          code: 'redacted_text_submitted',
          details: { field: 'action.text' },
        });
        expect(await refused('carol', 'create_trigger', prompt({ readOnly: false }))).toMatchObject(
          { status: 400, code: 'invalid_params' },
        );
        expect(await triggerCount()).toBe(count);
      });

      it('409 no_read_only_worker when the workspace has none for its creator (their AgentProfile excludes the only one)', async () => {
        const dave = randomUUID();
        await admin(async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'dave')`,
            [workspaceId, dave],
          );
          await setAgentProfile(client, workspaceId, dave, ids.owner, {
            excludedWorkerDefinitions: [worker.definitionId],
          });
        });
        const count = await triggerCount();
        const none = await refusal(
          dispatchCapability(
            { pool },
            humanCaller(workspaceId, dave, 'member'),
            'create_trigger',
            prompt(),
          ),
        );
        expect(none).toMatchObject({ status: 409, code: 'no_read_only_worker' });
        expect(await triggerCount()).toBe(count);
      });

      it('409 no_read_only_worker when the only Worker its creator may use declares an execute-class capability — it is never pinned', async () => {
        const acting = await withWorkspace(
          pool,
          { workspaceId, principalId: ids.owner },
          async (client) => {
            const proposed = await proposeWorkerDefinition(client, workspaceId, ids.owner, {
              origin: 'human',
              kind: 'worker',
              definition: {
                systemPrompt: 'You fix the site.',
                capabilities: ['request_action', 'observe_operation'],
              },
            });
            const ref = { definitionId: proposed.id, version: proposed.version };
            await publishWorkerDefinition(client, workspaceId, ids.owner, ref);
            return ref;
          },
        );
        const erin = randomUUID();
        await admin(async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'erin')`,
            [workspaceId, erin],
          );
          // Every other published Worker excluded: erin may use the acting one only.
          const others = await client.query<{ id: string }>(
            `select distinct id from worker_definitions
              where workspace_id = $1 and kind = 'worker' and status = 'published' and id <> $2`,
            [workspaceId, acting.definitionId],
          );
          expect(others.rows.map((row) => row.id)).toContain(worker.definitionId);
          await setAgentProfile(client, workspaceId, erin, ids.owner, {
            excludedWorkerDefinitions: others.rows.map((row) => row.id),
          });
        });
        try {
          const count = await triggerCount();
          const none = await refusal(
            dispatchCapability(
              { pool },
              humanCaller(workspaceId, erin, 'member'),
              'create_trigger',
              prompt(),
            ),
          );
          expect(none).toMatchObject({ status: 409, code: 'no_read_only_worker' });
          expect(await triggerCount()).toBe(count);
        } finally {
          await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
            deprecateWorkerDefinition(client, workspaceId, acting),
          );
        }
      });

      it('pins no Worker of the goal planner’s or the goal reviewer’s family: 409 when those are all its creator may use', async () => {
        const families = await admin(async (client) => {
          const planner = await ensurePlannerDefinition(
            client,
            workspaceId,
            await loadPlannerTemplate(),
          );
          const reviewer = await ensureReviewerDefinition(
            client,
            workspaceId,
            await loadReviewerTemplate(),
          );
          if (!planner || !reviewer) throw new Error('no planner or reviewer definition');
          // Neither declares an execute-class capability: only the family rule keeps them out.
          for (const row of [planner, reviewer]) {
            const { capabilities } = readDefinitionContent(row.definition);
            expect(capabilities?.some(isExecuteClassCapability) ?? false).toBe(false);
          }
          return [planner.id, reviewer.id];
        });
        const frank = randomUUID();
        await admin(async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'frank')`,
            [workspaceId, frank],
          );
          const others = await client.query<{ id: string }>(
            `select distinct id from worker_definitions
              where workspace_id = $1 and kind = 'worker' and status = 'published'
                and not (id = any($2::uuid[]))`,
            [workspaceId, families],
          );
          await setAgentProfile(client, workspaceId, frank, ids.owner, {
            excludedWorkerDefinitions: others.rows.map((row) => row.id),
          });
        });
        const count = await triggerCount();
        const none = await refusal(
          dispatchCapability(
            { pool },
            humanCaller(workspaceId, frank, 'member'),
            'create_trigger',
            prompt(),
          ),
        );
        expect(none).toMatchObject({ status: 409, code: 'no_read_only_worker' });
        expect(await triggerCount()).toBe(count);
      });

      it('a new one pins the newest published version of the Worker; a change keeps the version its runs have had (#493 on #1723)', async () => {
        const made = await trigger('carol', 'create_trigger', prompt());
        expect(made.action).toMatchObject({
          workerDefinitionId: worker.definitionId,
          workerVersion: worker.version,
        });
        // A newer version of the same Worker, published: the one before stays published.
        const next = await withWorkspace(
          pool,
          { workspaceId, principalId: ids.owner },
          async (client) => {
            const proposed = await proposeWorkerDefinition(client, workspaceId, ids.owner, {
              definitionId: worker.definitionId,
              origin: 'human',
              kind: 'worker',
              definition: { systemPrompt: 'You check a site, and say how fast it answered.' },
            });
            const ref = { definitionId: proposed.id, version: proposed.version };
            await publishWorkerDefinition(client, workspaceId, ids.owner, ref);
            return ref;
          },
        );
        try {
          expect(next.version).toBeGreaterThan(worker.version);
          const [before] = (
            await admin((client) =>
              client.query<{ status: string }>(
                'select status from worker_definitions where workspace_id = $1 and id = $2 and version = $3',
                [workspaceId, worker.definitionId, worker.version],
              ),
            )
          ).rows;
          expect(before?.status).toBe('published');
          const changed = await trigger('carol', 'update_trigger', {
            triggerId: made.id,
            revision: 1,
            name: 'Is the site up, and fast?',
          });
          expect(changed.action).toMatchObject({
            workerDefinitionId: worker.definitionId,
            workerVersion: worker.version,
          });
          const fresh = await trigger('carol', 'create_trigger', prompt());
          expect(fresh.action).toMatchObject({
            workerDefinitionId: worker.definitionId,
            workerVersion: next.version,
          });
        } finally {
          await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
            deprecateWorkerDefinition(client, workspaceId, next),
          );
        }
      });

      it('a revision keeps the pin, takes the platform’s budget when it turns a Procedure into a sentence, and holds a lowered ceiling; resume holds it too', async () => {
        const made = await create('alice');
        const turned = await trigger('alice', 'update_trigger', {
          triggerId: made.id,
          revision: 1,
          action: { kind: 'prompt', text: TEXT },
        });
        expect(turned).toMatchObject({
          revision: 2,
          readOnly: true,
          budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
          action: { kind: 'prompt', workerDefinitionId: worker.definitionId },
        });
        expect(
          await refused('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 2,
            readOnly: false,
          }),
        ).toMatchObject({ status: 400, code: 'invalid_params' });
        // Back to a Procedure: it names its budget in the same call.
        expect(
          await refused('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 2,
            action: { kind: 'procedure', ...procedure, parameters: { site: 'main' } },
          }),
        ).toMatchObject({ status: 400, code: 'invalid_params' });

        await call('alice', 'pause_trigger', { triggerId: made.id });
        await withCeiling({ ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxTokens: 50_000 }, async () => {
          const renamed = await refused('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 2,
            name: 'Renamed',
          });
          expect(renamed).toMatchObject({ status: 400, code: 'invalid_params' });
          expect((renamed.details as { problems: string[] }).problems).toEqual([
            expect.stringMatching(/^budget\.maxTokens: at most 50000 /),
          ]);
          expect(await refused('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 400,
            code: 'invalid_params',
          });
          const lowered = await trigger('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 2,
            budget: { ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxTokens: 50_000 },
          });
          expect(lowered).toMatchObject({ revision: 3, status: 'paused' });
          expect(await trigger('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 'active',
          });
        });
      });

      it('resume refuses a pin that is no longer a read-only Worker for its creator — a revision pins one that is', async () => {
        const made = await trigger('carol', 'create_trigger', prompt());
        await call('carol', 'pause_trigger', { triggerId: made.id });
        // Another read-only Worker in the workspace, and the pinned one excluded by carol's
        // AgentProfile: her runs could not start on it any more.
        const other = await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          proposeWorkerDefinition(client, workspaceId, ids.owner, {
            origin: 'human',
            kind: 'worker',
            definition: { systemPrompt: 'You read and report.' },
          }),
        );
        await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          publishWorkerDefinition(client, workspaceId, ids.owner, {
            definitionId: other.id,
            version: other.version,
          }),
        );
        const exclude = (excluded: string[]) =>
          admin((client) =>
            setAgentProfile(client, workspaceId, ids.carol, ids.owner, {
              excludedWorkerDefinitions: excluded,
            }),
          );
        await exclude([worker.definitionId]);
        try {
          const stale = await refused('carol', 'resume_trigger', { triggerId: made.id });
          expect(stale).toMatchObject({ status: 400, code: 'invalid_params' });
          expect((stale.details as { problems: string[] }).problems[0]).toMatch(
            /^action: the read-only Worker this scheduled task pinned .* revise the scheduled task/,
          );
          const revised = await trigger('carol', 'update_trigger', {
            triggerId: made.id,
            revision: 1,
            name: 'Is the site up, still?',
          });
          expect(revised.action).toMatchObject({
            kind: 'prompt',
            workerDefinitionId: other.id,
            workerVersion: other.version,
          });
          expect(await trigger('carol', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 'active',
          });
        } finally {
          await exclude([]);
        }
      });
    });

    describe('who reads what', () => {
      it('an operator and an owner read every Trigger; anyone else only their own, and one they may not read is not found', async () => {
        const alices = await create('alice');
        const bobs = await create('bob');
        const listed = async (who: keyof typeof ids, params: Record<string, unknown> = {}) =>
          TriggerListSchema.parse(
            await call(who, 'list_triggers', { limit: 200, ...params }),
          ).items.map((item) => item.id);

        for (const who of ['operator', 'owner'] as const) {
          expect(await listed(who)).toEqual(expect.arrayContaining([alices.id, bobs.id]));
          expect(await listed(who, { createdBy: ids.bob })).toContain(bobs.id);
          expect(await listed(who, { createdBy: ids.bob })).not.toContain(alices.id);
        }
        expect(await listed('alice')).toContain(alices.id);
        expect(await listed('alice')).not.toContain(bobs.id);
        // A filter narrows what one may see, never widens it.
        expect(await listed('alice', { createdBy: ids.bob })).toEqual([]);

        const detail = TriggerDetailWireSchema.parse(
          await call('operator', 'get_trigger', { triggerId: alices.id }),
        );
        expect(detail.revisions.map((revision) => revision.revision)).toEqual([1]);
        for (const [who, name, params] of [
          ['bob', 'get_trigger', { triggerId: alices.id }],
          ['carol', 'list_trigger_runs', { triggerId: alices.id }],
          ['carol', 'get_trigger', { triggerId: randomUUID() }],
        ] as const) {
          expect(await refused(who, name, params), `${who} ${name}`).toMatchObject({
            status: 404,
            code: 'not_found',
          });
        }
        expect(
          TriggerListSchema.parse(
            await call('alice', 'list_trigger_runs', { triggerId: alices.id }),
          ).items,
        ).toEqual([]);
      });

      it('on the handle channel an agent reads only its person’s own, even an owner’s or an operator’s (review #501 on #1707)', async () => {
        const alices = await create('alice');
        const owners = await create('owner');
        const viaHandle = (who: keyof typeof ids, name: string, params: Record<string, unknown>) =>
          dispatchCapability({ pool }, handleCaller(workspaceId, ids[who], [name]), name, params);
        for (const who of ['owner', 'operator'] as const) {
          const listed = TriggerListSchema.parse(
            await viaHandle(who, 'list_triggers', { limit: 200 }),
          ).items;
          expect(listed.map((item) => item.createdBy)).toEqual(listed.map(() => ids[who]));
          expect(listed.map((item) => item.id)).not.toContain(alices.id);
          expect(
            await refusal(viaHandle(who, 'get_trigger', { triggerId: alices.id })),
          ).toMatchObject({ status: 404, code: 'not_found' });
          expect(
            await refusal(viaHandle(who, 'list_trigger_runs', { triggerId: alices.id })),
          ).toMatchObject({ status: 404, code: 'not_found' });
        }
        expect(
          TriggerListSchema.parse(
            await viaHandle('owner', 'list_triggers', { limit: 200 }),
          ).items.map((item) => item.id),
        ).toContain(owners.id);
        expect(
          TriggerDetailWireSchema.parse(
            await viaHandle('alice', 'get_trigger', { triggerId: alices.id }),
          ),
        ).toMatchObject({ id: alices.id });
      });

      it('pages newest first by cursor', async () => {
        const first = await create('bob');
        const second = await create('bob');
        const page = TriggerListSchema.parse(
          await call('bob', 'list_triggers', { createdBy: ids.bob, limit: 1 }),
        );
        expect(page.items.map((item) => item.id)).toEqual([second.id]);
        const next = TriggerListSchema.parse(
          await call('bob', 'list_triggers', {
            createdBy: ids.bob,
            limit: 1,
            cursor: page.nextCursor,
          }),
        );
        expect(next.items.map((item) => item.id)).toEqual([first.id]);
      });
    });

    describe('update_trigger', () => {
      it('its creator makes a new revision on the one in force; a stale one is 409 trigger_changed', async () => {
        const made = await create();
        const { result: renamed, pushed } = await pushedTo('alice', () =>
          trigger('alice', 'update_trigger', {
            triggerId: made.id,
            revision: 1,
            name: 'Renamed',
            schedule: { kind: 'cron', expression: '30 4 * * 1', timezone: 'Asia/Shanghai' },
          }),
        );
        expect(renamed).toMatchObject({ revision: 2, name: 'Renamed', status: 'active' });
        expect(renamed.nextRunAt).toMatch(/T20:30:00\.000Z$/);
        expect(pushed).toEqual([renamed]);
        expect(renamed.action).toEqual(made.action);

        const stale = await refused('alice', 'update_trigger', {
          triggerId: made.id,
          revision: 1,
          name: 'Again',
        });
        expect(stale).toMatchObject({
          status: 409,
          code: 'trigger_changed',
          details: { revision: 2 },
        });
        const detail = TriggerDetailWireSchema.parse(
          await call('alice', 'get_trigger', { triggerId: made.id }),
        );
        expect(detail.revisions.map((revision) => [revision.revision, revision.name])).toEqual([
          [2, 'Renamed'],
          [1, 'Nightly site check'],
        ]);
        expect((await changes(made.id)).at(-1)).toMatchObject({
          action: 'trigger.revise',
          payload: { revision: 2, basedOnRevision: 1, fields: ['name', 'schedule'] },
        });
      });

      it('is its creator’s alone', async () => {
        const made = await create();
        expect(
          await refused('owner', 'update_trigger', { triggerId: made.id, revision: 1, name: 'x' }),
        ).toMatchObject({ status: 403, code: 'forbidden' });
        expect(
          await refused('bob', 'update_trigger', { triggerId: made.id, revision: 1, name: 'x' }),
        ).toMatchObject({ status: 404, code: 'not_found' });
      });

      it('refuses a credential in the new name or the new parameters first, writing no revision (review #501 on #1707)', async () => {
        const made = await create();
        const named = await refused('alice', 'update_trigger', {
          triggerId: made.id,
          revision: 1,
          name: `Check with Bearer ${FAKE}`,
        });
        expect(named).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(named.message).not.toContain(FAKE);
        const params = await refused('alice', 'update_trigger', {
          triggerId: made.id,
          revision: 1,
          action: {
            kind: 'procedure',
            ...procedure,
            parameters: { site: 'main', auth: { token: FAKE } },
          },
        });
        expect(params).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(params.message).not.toContain(FAKE);
        const detail = TriggerDetailWireSchema.parse(
          await call('alice', 'get_trigger', { triggerId: made.id }),
        );
        expect(detail).toMatchObject({ revision: 1, name: 'Nightly site check' });
        expect(detail.revisions.map((revision) => revision.revision)).toEqual([1]);
        expect((await changes(made.id)).map((row) => row.action)).toEqual(['trigger.create']);
      });

      it('a paused one stays paused; with scheduled tasks off only an active one is refused', async () => {
        const active = await create();
        const paused = await create();
        await trigger('alice', 'pause_trigger', { triggerId: paused.id });
        await setPlatform({ triggersEnabled: false });
        try {
          expect(
            await refused('alice', 'update_trigger', {
              triggerId: active.id,
              revision: 1,
              name: 'x',
            }),
          ).toMatchObject({ status: 409, code: 'triggers_disabled' });
          expect(
            await trigger('alice', 'update_trigger', {
              triggerId: paused.id,
              revision: 1,
              name: 'Still paused',
            }),
          ).toMatchObject({ status: 'paused', revision: 2, nextRunAt: null, name: 'Still paused' });
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
      });
    });

    describe('pause, hold, release, resume', () => {
      it('its creator pauses and resumes it; the same call again changes nothing, and is neither audited nor pushed', async () => {
        const made = await create();
        const paused = await trigger('alice', 'pause_trigger', { triggerId: made.id });
        expect(paused).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: ids.alice,
          pausedByAuthority: 'creator',
          nextRunAt: null,
        });
        const { result: again, pushed } = await pushedTo('alice', () =>
          trigger('alice', 'pause_trigger', { triggerId: made.id }),
        );
        expect(again).toEqual(paused);
        expect(pushed).toEqual([]);

        const resumed = await trigger('alice', 'resume_trigger', { triggerId: made.id });
        expect(resumed).toMatchObject({ status: 'active', pauseReason: null, pausedBy: null });
        expect(resumed.nextRunAt).not.toBeNull();
        expect(await trigger('alice', 'resume_trigger', { triggerId: made.id })).toEqual(resumed);
        expect((await changes(made.id)).map((row) => row.action)).toEqual([
          'trigger.create',
          'trigger.pause',
          'trigger.resume',
        ]);
      });

      it('an owner’s pause of someone else’s holds it — its creator cannot resume until an owner lifts the hold, which leaves it paused', async () => {
        const made = await create();
        await trigger('alice', 'pause_trigger', { triggerId: made.id });
        const { result: held, pushed } = await pushedTo('alice', () =>
          trigger('owner', 'pause_trigger', { triggerId: made.id }),
        );
        expect(held).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: ids.owner,
          pausedByAuthority: 'owner',
        });
        expect(pushed).toEqual([held]);
        expect(await refused('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
          status: 409,
          code: 'illegal_transition',
        });
        // Lifting a hold is an owner's: an operator who may read it is refused by its row.
        expect(
          await refused('operator', 'release_trigger_hold', { triggerId: made.id }),
        ).toMatchObject({ status: 403 });
        const released = await trigger('owner', 'release_trigger_hold', { triggerId: made.id });
        expect(released).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: null,
          pausedByAuthority: null,
        });
        expect(await trigger('owner', 'release_trigger_hold', { triggerId: made.id })).toEqual(
          released,
        );
        expect(await trigger('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
          status: 'active',
        });
        expect((await changes(made.id)).map((row) => [row.action, row.actor_principal_id])).toEqual(
          [
            ['trigger.create', ids.alice],
            ['trigger.pause', ids.alice],
            ['trigger.hold', ids.owner],
            ['trigger.release_hold', ids.owner],
            ['trigger.resume', ids.alice],
          ],
        );
      });

      it('resuming is its creator’s alone: an owner or an operator who may read someone else’s paused one is refused, and it stays paused (I-T1; review #501 on #1707)', async () => {
        const made = await create();
        await trigger('alice', 'pause_trigger', { triggerId: made.id });
        for (const who of ['owner', 'operator'] as const) {
          expect(await refused(who, 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 403,
            code: 'forbidden',
          });
        }
        expect(
          TriggerDetailWireSchema.parse(await call('alice', 'get_trigger', { triggerId: made.id })),
        ).toMatchObject({ status: 'paused', pausedBy: ids.alice, nextRunAt: null });
        expect((await changes(made.id)).map((row) => row.action)).toEqual([
          'trigger.create',
          'trigger.pause',
        ]);
      });

      it('an owner pausing an active one of someone else’s holds it at once; an operator may read it but not pause it', async () => {
        const made = await create();
        expect(await refused('operator', 'pause_trigger', { triggerId: made.id })).toMatchObject({
          status: 403,
          code: 'forbidden',
        });
        expect(await refused('bob', 'pause_trigger', { triggerId: made.id })).toMatchObject({
          status: 404,
        });
        expect(await trigger('owner', 'pause_trigger', { triggerId: made.id })).toMatchObject({
          status: 'paused',
          pausedBy: ids.owner,
          pausedByAuthority: 'owner',
        });
      });

      it('resuming is checked as if it were made now: the pinned version still published, scheduled tasks on', async () => {
        const own = await publishedProcedure();
        const made = await create('alice', {
          action: { kind: 'procedure', ...own, parameters: { site: 'main' } },
        });
        await trigger('alice', 'pause_trigger', { triggerId: made.id });
        await setPlatform({ triggersEnabled: false });
        try {
          expect(await refused('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 409,
            code: 'triggers_disabled',
          });
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        // No daily cost cap (I-T8).
        await setDailyCap(null);
        try {
          expect(await refused('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 409,
            code: 'daily_cost_cap_unset',
          });
        } finally {
          await setDailyCap(10);
        }
        // As many active as the platform allows each person: this one would be one more.
        const active = await activeOf('alice');
        await setPlatform({ triggerActiveLimitPerPerson: active });
        try {
          expect(await refused('alice', 'resume_trigger', { triggerId: made.id })).toMatchObject({
            status: 409,
            code: 'active_trigger_limit',
            details: { limit: active, active },
          });
        } finally {
          await setPlatform({ triggerActiveLimitPerPerson: 100 });
        }
        await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          deprecateProcedure(client, workspaceId, own.procedureId),
        );
        const deprecated = await refused('alice', 'resume_trigger', { triggerId: made.id });
        expect(deprecated).toMatchObject({ status: 400, code: 'invalid_params' });
        expect((deprecated.details as { problems: string[] }).problems[0]).toMatch(
          /^action: no published Procedure/,
        );
        // Still paused, as its creator left it.
        expect(
          TriggerDetailWireSchema.parse(await call('alice', 'get_trigger', { triggerId: made.id })),
        ).toMatchObject({ status: 'paused', pausedBy: ids.alice });
      });
    });

    describe('the per-person limit', () => {
      /** Six calls at once, with one place left under the limit: exactly one makes a Trigger
       *  active, the rest are 409 `active_trigger_limit` — the count and the activation are one
       *  step under the person's lock (review #493 on #1707). */
      async function oneOfSix(calls: () => Promise<unknown>[]): Promise<void> {
        await setPlatform({ triggerActiveLimitPerPerson: (await activeOf('bob')) + 1 });
        try {
          const settled = await Promise.allSettled(calls());
          expect(settled.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
          for (const one of settled) {
            if (one.status === 'rejected') {
              expect(mapCapabilityError(one.reason)).toMatchObject({
                status: 409,
                code: 'active_trigger_limit',
              });
            }
          }
        } finally {
          await setPlatform({ triggerActiveLimitPerPerson: 100 });
        }
      }

      it('six creates at once with one place left make exactly one', async () => {
        const before = await activeOf('bob');
        await oneOfSix(() =>
          Array.from({ length: 6 }, () => call('bob', 'create_trigger', definition())),
        );
        expect(await activeOf('bob')).toBe(before + 1);
      });

      it('six resumes at once with one place left make exactly one active', async () => {
        const paused: string[] = [];
        for (let i = 0; i < 6; i += 1) {
          const made = await create('bob');
          await trigger('bob', 'pause_trigger', { triggerId: made.id });
          paused.push(made.id);
        }
        const before = await activeOf('bob');
        await oneOfSix(() =>
          paused.map((triggerId) => call('bob', 'resume_trigger', { triggerId })),
        );
        expect(await activeOf('bob')).toBe(before + 1);
      });
    });

    describe('delete_trigger', () => {
      it('its creator or an owner deletes it: final, listed only when asked for, again changes nothing', async () => {
        const made = await create();
        const deleted = await trigger('owner', 'delete_trigger', { triggerId: made.id });
        expect(deleted).toMatchObject({ status: 'deleted', nextRunAt: null });
        expect(deleted.endedAt).not.toBeNull();
        expect(await trigger('alice', 'delete_trigger', { triggerId: made.id })).toEqual(deleted);

        const listed = async (params: Record<string, unknown>) =>
          TriggerListSchema.parse(
            await call('alice', 'list_triggers', { limit: 200, ...params }),
          ).items.map((item) => item.id);
        expect(await listed({})).not.toContain(made.id);
        expect(await listed({ status: ['deleted'] })).toContain(made.id);
        for (const name of ['update_trigger', 'pause_trigger', 'resume_trigger'] as const) {
          expect(
            await refused('alice', name, {
              triggerId: made.id,
              ...(name === 'update_trigger' ? { revision: 1, name: 'x' } : {}),
            }),
            name,
          ).toMatchObject({ status: 409, code: 'illegal_transition' });
        }
        expect(await refused('operator', 'delete_trigger', { triggerId: made.id })).toMatchObject({
          status: 403,
        });
      });
    });

    describe('proposals — an entry agent proposes, its person decides (C-006 TR3c)', () => {
      const SENTENCE = 'Is the main site up? Say what you saw.';
      const sentence = (fields: Record<string, unknown> = {}) => ({
        name: 'Is the site up?',
        schedule: NIGHTLY,
        action: { kind: 'prompt', text: SENTENCE },
        ...fields,
      });

      /** `who`'s entry agent: a Handle for them. A Handle of a session this workspace knows is
       *  from that session (`sid`), otherwise from none. */
      const agentOf = (who: keyof typeof ids, sid?: string): ResolvedCaller => {
        const caller = handleCaller(workspaceId, ids[who], [
          'propose_trigger',
          'confirm_trigger',
          'reject_trigger',
          'get_trigger',
        ]);
        if (caller.channel !== 'handle' || sid === undefined) return caller;
        return { ...caller, claims: { ...caller.claims, sid } };
      };
      const propose = async (
        who: keyof typeof ids,
        params: Record<string, unknown>,
        sid?: string,
      ) =>
        ProposeTriggerResultWireSchema.parse(
          await dispatchCapability({ pool }, agentOf(who, sid), 'propose_trigger', params),
        );
      const proposedBy = (who: keyof typeof ids, params: Record<string, unknown>) =>
        refusal(dispatchCapability({ pool }, agentOf(who), 'propose_trigger', params));

      const revisionRow = async (triggerId: string, revision: number) =>
        (
          await rows<{ status: string; author: string; decided_at: Date | null }>(
            `select status, author, decided_at from trigger_revisions
              where workspace_id = $1 and trigger_id = $2 and revision = $3`,
            [workspaceId, triggerId, revision],
          )
        )[0];

      it('a new one, for its person: proposed and never due, its card in the conversation of the entry Turn it came from — audited, and pushed to them after commit', async () => {
        const [session] = await rows<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'active') returning id`,
          [workspaceId, ids.carol],
        );
        const [chat] = await rows<{ id: string }>(
          `insert into chats (workspace_id, owner_principal_id, visibility)
           values ($1, $2, 'private') returning id`,
          [workspaceId, ids.carol],
        );
        const [turn] = await rows<{ id: string }>(
          `insert into activities (workspace_id, kind, chat_id, sequence, status, started_by)
           values ($1, 'agent_turn', $2, 1, 'running', $3) returning id`,
          [workspaceId, chat?.id, ids.carol],
        );
        const chatId = chat?.id as string;
        const messages: { kind?: string; content?: unknown }[] = [];
        const unsubscribe = subscribeToChatPushEvents(chatId, (event) => {
          if (event.type === 'chat.message') messages.push(event.message);
        });
        try {
          const before = Date.now();
          const { result: proposed, pushed } = await pushedTo('carol', () =>
            propose('carol', sentence(), session?.id),
          );
          const made = proposed.trigger;
          expect(made).toMatchObject({
            status: 'proposed',
            createdBy: ids.carol,
            revision: null,
            chatId: null,
            nextRunAt: null,
            name: 'Is the site up?',
            readOnly: true,
            // The workspace's read-only Worker for her, pinned now (TR3b): which one is the
            // earlier tests' business.
            action: { kind: 'prompt', text: SENTENCE, workerDefinitionId: expect.any(String) },
            pendingRevision: 1,
          });
          expect(proposed.proposal).toMatchObject({
            revision: 1,
            status: 'proposed',
            author: 'entry_agent',
            budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
            decidedAt: null,
          });
          const expires = Date.parse(proposed.proposal.expiresAt ?? '');
          expect(expires - before).toBeGreaterThanOrEqual(TRIGGER_PROPOSAL_TTL_DAYS * 86_400_000);
          expect(expires - Date.now()).toBeLessThanOrEqual(TRIGGER_PROPOSAL_TTL_DAYS * 86_400_000);
          expect(pushed).toEqual([made]);

          const card = {
            kind: 'system.trigger_proposal',
            text: 'Your entry agent proposed a scheduled task for you. It runs only once you confirm it.',
            triggerId: made.id,
            revision: 1,
            status: 'proposed',
          };
          expect(
            await rows(
              'select role, content from chat_messages where workspace_id = $1 and chat_id = $2',
              [workspaceId, chatId],
            ),
          ).toEqual([{ role: 'system', content: card }]);
          expect(messages).toEqual([
            expect.objectContaining({
              role: 'system',
              kind: 'system.trigger_proposal',
              content: card,
            }),
          ]);
          expect(await changes(made.id)).toEqual([
            {
              action: 'trigger.propose',
              actor_principal_id: ids.carol,
              payload: {
                resultingStatus: 'proposed',
                revision: 1,
                expiresAt: proposed.proposal.expiresAt,
              },
            },
          ]);
          // Never due, and not to be run by hand either: nothing of it is in force yet.
          expect(await refused('carol', 'run_trigger_now', { triggerId: made.id })).toMatchObject({
            status: 409,
            code: 'illegal_transition',
          });
          // From a Handle of no session this workspace knows: the proposal, and no card.
          const quiet = await propose('carol', sentence({ name: 'Quiet one' }));
          expect(quiet.trigger.status).toBe('proposed');
          expect(
            await rows('select 1 from chat_messages where workspace_id = $1 and chat_id = $2', [
              workspaceId,
              chatId,
            ]),
          ).toHaveLength(1);
        } finally {
          unsubscribe();
          await rows(
            `update activities set status = 'completed', ended_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, turn?.id],
          );
        }
      });

      it('writes its card only into its person’s own conversation: their running Turn in someone else’s gets none (#1725 credentials seat)', async () => {
        const [session] = await rows<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'active') returning id`,
          [workspaceId, ids.carol],
        );
        // Shared with the workspace, so she reads it and her Turn there is found: it is still
        // not hers to write a card into.
        const [chat] = await rows<{ id: string }>(
          `insert into chats (workspace_id, owner_principal_id, visibility)
           values ($1, $2, 'workspace') returning id`,
          [workspaceId, ids.alice],
        );
        const [turn] = await rows<{ id: string }>(
          `insert into activities (workspace_id, kind, chat_id, sequence, status, started_by)
           values ($1, 'agent_turn', $2, 1, 'running', $3) returning id`,
          [workspaceId, chat?.id, ids.carol],
        );
        try {
          const { trigger: made } = await propose(
            'carol',
            sentence({ name: 'Not in her conversation' }),
            session?.id,
          );
          expect(made.status).toBe('proposed');
          expect(
            await rows(
              `select chat_id from chat_messages
                where workspace_id = $1 and content->>'kind' = 'system.trigger_proposal'
                  and content->>'triggerId' = $2`,
              [workspaceId, made.id],
            ),
          ).toEqual([]);
        } finally {
          await rows(
            `update activities set status = 'completed', ended_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, turn?.id],
          );
        }
      });

      it('refused, writing nothing: from the human channel, a member’s agent proposing a Procedure, a credential, scheduled tasks off', async () => {
        const count = await triggerCount();
        // The person makes one themselves (create_trigger); proposing is their agent’s.
        expect(await refused('carol', 'propose_trigger', sentence())).toMatchObject({
          status: 403,
          code: 'forbidden',
        });
        // Only what they could create themselves: a member's agent no procedure one.
        expect(await proposedBy('carol', definition())).toMatchObject({
          status: 403,
          code: 'forbidden',
        });
        const secret = await proposedBy('carol', sentence({ name: `Check with Bearer ${FAKE}` }));
        expect(secret).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(secret.message).not.toContain(FAKE);
        await setPlatform({ triggersEnabled: false });
        try {
          expect(await proposedBy('alice', definition())).toMatchObject({
            status: 409,
            code: 'triggers_disabled',
          });
        } finally {
          await setPlatform({ triggersEnabled: true });
        }
        expect(await triggerCount()).toBe(count);
      });

      it('only its person decides — not their agent, not an owner who may read it — and confirmed, it is active with a conversation of its own; again changes nothing', async () => {
        const { trigger: made } = await propose('alice', definition());
        const decide = { triggerId: made.id, revision: 1 };
        // Confirming and turning down are the person's own, in the console: never a Handle's.
        for (const name of ['confirm_trigger', 'reject_trigger'] as const) {
          expect(
            await refusal(dispatchCapability({ pool }, agentOf('alice'), name, decide)),
            name,
          ).toMatchObject({ status: 403 });
          expect(await refused('owner', name, decide), name).toMatchObject({
            status: 403,
            code: 'forbidden',
          });
          // Someone who may not read it does not find it.
          expect(await refused('carol', name, decide), name).toMatchObject({
            status: 404,
            code: 'not_found',
          });
        }
        expect(await revisionRow(made.id, 1)).toMatchObject({ status: 'proposed' });

        const before = new Date();
        const { result: confirmed, pushed } = await pushedTo('alice', () =>
          trigger('alice', 'confirm_trigger', decide),
        );
        expect(confirmed).toMatchObject({
          status: 'active',
          revision: 1,
          pendingRevision: null,
          name: 'Nightly site check',
        });
        expect(confirmed.nextRunAt).toBe(nextRunTimes(NIGHTLY, before, 1)[0]?.toISOString());
        expect(pushed).toEqual([confirmed]);
        const [chat] = await rows<{ owner_principal_id: string; title: string }>(
          'select owner_principal_id, title from chats where workspace_id = $1 and id = $2',
          [workspaceId, confirmed.chatId],
        );
        expect(chat).toEqual({ owner_principal_id: ids.alice, title: 'Nightly site check' });
        expect(await revisionRow(made.id, 1)).toMatchObject({
          status: 'confirmed',
          author: 'entry_agent',
          decided_at: expect.any(Date),
        });

        // Again: nothing changes, nothing is audited or pushed.
        const { result: again, pushed: none } = await pushedTo('alice', () =>
          trigger('alice', 'confirm_trigger', decide),
        );
        expect(again).toEqual(confirmed);
        expect(none).toEqual([]);
        expect((await changes(made.id)).map((row) => [row.action, row.payload])).toEqual([
          [
            'trigger.propose',
            expect.objectContaining({ resultingStatus: 'proposed', revision: 1 }),
          ],
          ['trigger.confirm', { resultingStatus: 'active', revision: 1, chatId: confirmed.chatId }],
        ]);
        // Confirmed is not turned down, nor is a revision that is not there a proposal.
        expect(await refused('alice', 'reject_trigger', decide)).toMatchObject({
          status: 409,
          code: 'illegal_transition',
        });
        expect(
          await refused('alice', 'confirm_trigger', { triggerId: made.id, revision: 2 }),
        ).toMatchObject({ status: 409, code: 'illegal_transition' });
      });

      it('turned down, a new one is discarded — it never ran; again changes nothing, and it cannot be confirmed after', async () => {
        const { trigger: made } = await propose('carol', sentence());
        const decide = { triggerId: made.id, revision: 1 };
        const rejected = await trigger('carol', 'reject_trigger', decide);
        expect(rejected).toMatchObject({
          status: 'discarded',
          revision: null,
          pendingRevision: null,
          nextRunAt: null,
        });
        expect(rejected.endedAt).not.toBeNull();
        expect(await revisionRow(made.id, 1)).toMatchObject({ status: 'rejected' });
        expect(await trigger('carol', 'reject_trigger', decide)).toEqual(rejected);
        expect(await refused('carol', 'confirm_trigger', decide)).toMatchObject({
          status: 409,
          code: 'illegal_transition',
        });
        expect((await changes(made.id)).map((row) => [row.action, row.payload])).toEqual([
          ['trigger.propose', expect.objectContaining({ resultingStatus: 'proposed' })],
          ['trigger.reject', { resultingStatus: 'discarded', revision: 1 }],
        ]);
        const listed = async (params: Record<string, unknown>) =>
          TriggerListSchema.parse(
            await call('carol', 'list_triggers', { limit: 200, ...params }),
          ).items.map((item) => item.id);
        expect(await listed({})).not.toContain(made.id);
        expect(await listed({ status: ['discarded'] })).toContain(made.id);
      });

      it('a change waits beside the revision in force, which keeps running; one waits at a time; confirmed, it is the revision in force', async () => {
        const made = await create('alice');
        const { trigger: waiting, proposal } = await propose('alice', {
          triggerId: made.id,
          ...definition({ name: 'Renamed nightly' }),
        });
        expect(waiting).toMatchObject({
          status: 'active',
          revision: 1,
          name: 'Nightly site check',
          nextRunAt: made.nextRunAt,
          pendingRevision: 2,
        });
        expect(proposal).toMatchObject({ revision: 2, status: 'proposed' });
        // A second while the first waits: 409, the waiting one named.
        expect(
          await proposedBy('alice', { triggerId: made.id, ...definition({ name: 'Third' }) }),
        ).toMatchObject({
          status: 409,
          code: 'trigger_proposal_pending',
          details: { revision: 2 },
        });
        // An agent changes only its person's own: someone else's is not found.
        expect(await proposedBy('bob', { triggerId: made.id, ...definition() })).toMatchObject({
          status: 404,
          code: 'not_found',
        });

        const confirmed = await trigger('alice', 'confirm_trigger', {
          triggerId: made.id,
          revision: 2,
        });
        expect(confirmed).toMatchObject({
          status: 'active',
          revision: 2,
          name: 'Renamed nightly',
          pendingRevision: null,
          chatId: made.chatId,
        });
        expect((await changes(made.id)).map((row) => [row.action, row.payload])).toEqual([
          ['trigger.create', expect.anything()],
          [
            'trigger.propose',
            expect.objectContaining({ resultingStatus: 'active', revision: 2, basedOnRevision: 1 }),
          ],
          ['trigger.confirm', { resultingStatus: 'active', revision: 2, basedOnRevision: 1 }],
        ]);
      });

      it('its person changing or deleting the Trigger first expires the proposal: it can no longer be confirmed (#1707 kernel seat)', async () => {
        const made = await create('alice');
        await propose('alice', { triggerId: made.id, ...definition({ name: 'Proposed name' }) });
        const revised = await trigger('alice', 'update_trigger', {
          triggerId: made.id,
          revision: 1,
          name: 'My name',
        });
        expect(revised).toMatchObject({ revision: 3, name: 'My name', pendingRevision: null });
        expect(await revisionRow(made.id, 2)).toMatchObject({ status: 'expired' });
        expect(
          await refused('alice', 'confirm_trigger', { triggerId: made.id, revision: 2 }),
        ).toMatchObject({ status: 409, code: 'illegal_transition' });
        const audited = (await changes(made.id)).map((row) => [row.action, row.payload]);
        expect(audited.slice(0, 2)).toEqual([
          ['trigger.create', expect.anything()],
          ['trigger.propose', expect.objectContaining({ revision: 2 })],
        ]);
        // The expiry and the person's revision are one transaction, one `created_at`: either order.
        expect(audited.slice(2)).toHaveLength(2);
        expect(audited.slice(2)).toEqual(
          expect.arrayContaining([
            ['trigger.expire', { revision: 2, reason: 'revised' }],
            ['trigger.revise', expect.objectContaining({ revision: 3, basedOnRevision: 1 })],
          ]),
        );

        const other = await create('alice');
        await propose('alice', { triggerId: other.id, ...definition() });
        expect(await trigger('alice', 'delete_trigger', { triggerId: other.id })).toMatchObject({
          status: 'deleted',
          pendingRevision: null,
        });
        expect(await revisionRow(other.id, 2)).toMatchObject({ status: 'expired' });
        const deleted = (await changes(other.id)).map((row) => [row.action, row.payload]);
        expect(deleted.slice(0, 2).map(([action]) => action)).toEqual([
          'trigger.create',
          'trigger.propose',
        ]);
        expect(deleted.slice(2)).toHaveLength(2);
        expect(deleted.slice(2)).toEqual(
          expect.arrayContaining([
            ['trigger.expire', { revision: 2, reason: 'deleted' }],
            ['trigger.delete', expect.anything()],
          ]),
        );
      });

      it('checked again when confirmed, as if made now — a Procedure no longer published, no daily cost cap, the active limit reached — and nothing changes', async () => {
        const own = await publishedProcedure();
        const { trigger: made } = await propose(
          'alice',
          definition({ action: { kind: 'procedure', ...own, parameters: { site: 'main' } } }),
        );
        const decide = { triggerId: made.id, revision: 1 };
        await setDailyCap(null);
        try {
          expect(await refused('alice', 'confirm_trigger', decide)).toMatchObject({
            status: 409,
            code: 'daily_cost_cap_unset',
          });
        } finally {
          await setDailyCap(10);
        }
        // As many active as the platform allows each person: a new one confirmed would be one
        // more (#1725 kernel seat).
        const active = await activeOf('alice');
        await setPlatform({ triggerActiveLimitPerPerson: active });
        try {
          expect(await refused('alice', 'confirm_trigger', decide)).toMatchObject({
            status: 409,
            code: 'active_trigger_limit',
            details: { limit: active, active },
          });
        } finally {
          await setPlatform({ triggerActiveLimitPerPerson: 100 });
        }
        await withWorkspace(pool, { workspaceId, principalId: ids.owner }, (client) =>
          deprecateProcedure(client, workspaceId, own.procedureId),
        );
        const deprecated = await refused('alice', 'confirm_trigger', decide);
        expect(deprecated).toMatchObject({ status: 400, code: 'invalid_params' });
        expect((deprecated.details as { problems: string[] }).problems[0]).toMatch(
          /^action: no published Procedure/,
        );
        expect(await revisionRow(made.id, 1)).toMatchObject({ status: 'proposed' });
        expect(
          TriggerDetailWireSchema.parse(await call('alice', 'get_trigger', { triggerId: made.id })),
        ).toMatchObject({ status: 'proposed', revision: null });
      });

      it('expires from the timer’s sweep once past its time — a new one discarded — or once its Trigger has ended; written as its person’s', async () => {
        // Proposed eight days ago: past its time a day since.
        const now = new Date(Date.now() - (TRIGGER_PROPOSAL_TTL_DAYS + 1) * 86_400_000);
        const old = await withWorkspace(pool, { workspaceId, principalId: ids.carol }, (client) =>
          proposeTrigger(client, workspaceId, {
            person: { principalId: ids.carol, role: 'member' },
            definition: TriggerDefinitionParamsSchema.parse(sentence()),
            now,
          }),
        );
        const stale = old.result.trigger.id;
        // Past its time and not swept yet: expired all the same — neither confirmed nor turned
        // down, and nothing is written (#1725 kernel seat).
        for (const name of ['confirm_trigger', 'reject_trigger']) {
          const late = await refused('carol', name, { triggerId: stale, revision: 1 });
          expect(late, name).toMatchObject({ status: 409, code: 'illegal_transition' });
          expect(late.message, name).toContain(
            `, unconfirmed for ${TRIGGER_PROPOSAL_TTL_DAYS} days;`,
          );
        }
        expect(await revisionRow(stale, 1)).toMatchObject({ status: 'proposed', decided_at: null });
        expect((await changes(stale)).map((row) => row.action)).toEqual(['trigger.propose']);
        expect(
          TriggerDetailWireSchema.parse(await call('carol', 'get_trigger', { triggerId: stale })),
        ).toMatchObject({ status: 'proposed', revision: null });
        const due = async () =>
          (await claimExpiredProposals(pool, { limit: 1000 })).filter(
            (target) => target.workspaceId === workspaceId,
          );
        expect((await due()).map((target) => target.triggerId)).toContain(stale);
        const swept = await expireTriggerProposal(pool, {
          workspaceId,
          triggerId: stale,
          createdBy: ids.carol,
        });
        expect(swept?.trigger).toMatchObject({ id: stale, status: 'discarded' });
        expect(await revisionRow(stale, 1)).toMatchObject({ status: 'expired' });
        expect((await changes(stale)).at(-1)).toEqual({
          action: 'trigger.expire',
          actor_principal_id: ids.carol,
          payload: { revision: 1, reason: 'timed_out', resultingStatus: 'discarded' },
        });
        // Decided meanwhile: nothing to do.
        expect(
          await expireTriggerProposal(pool, {
            workspaceId,
            triggerId: stale,
            createdBy: ids.carol,
          }),
        ).toBeNull();

        // Beside a Trigger that ended (its end date passed) while the proposal waited.
        const made = await create('alice');
        await propose('alice', { triggerId: made.id, ...definition({ name: 'Too late' }) });
        expect((await due()).map((target) => target.triggerId)).not.toContain(made.id);
        await rows(
          `update triggers set status = 'ended', ended_at = now(), next_run_at = null
            where workspace_id = $1 and id = $2`,
          [workspaceId, made.id],
        );
        expect((await due()).map((target) => target.triggerId)).toContain(made.id);
        const ended = await expireTriggerProposal(pool, {
          workspaceId,
          triggerId: made.id,
          createdBy: ids.alice,
        });
        expect(ended?.trigger).toMatchObject({
          status: 'ended',
          revision: 1,
          pendingRevision: null,
        });
        expect((await changes(made.id)).at(-1)?.payload).toEqual({
          revision: 2,
          reason: 'trigger_ended',
          resultingStatus: 'ended',
        });
      });
    });
  },
);

describe('a refused operation on a scheduled task over WS (C-006 TR2, unit)', () => {
  it('maps each status to its WS code; a 409 other than illegal_transition carries its own code in front', () => {
    const cases: readonly [TriggerError, number, string][] = [
      [new TriggerError('not_found', 'gone'), WS_ERROR_CODES.NOT_FOUND, 'gone'],
      [new TriggerError('forbidden', 'no'), WS_ERROR_CODES.FORBIDDEN, 'no'],
      [new TriggerError('invalid_params', 'bad'), WS_ERROR_CODES.INVALID_PARAMS, 'bad'],
      [new TriggerError('illegal_transition', 'held'), WS_ERROR_CODES.ILLEGAL_TRANSITION, 'held'],
      [
        new TriggerError('active_trigger_limit', 'full', { limit: 5, active: 5 }),
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'active_trigger_limit: full',
      ],
      [
        new TriggerError('trigger_changed', 'moved', { revision: 2 }),
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'trigger_changed: moved',
      ],
      [
        new TriggerError('no_read_only_worker', 'none'),
        WS_ERROR_CODES.ILLEGAL_TRANSITION,
        'no_read_only_worker: none',
      ],
    ];
    for (const [err, code, message] of cases) {
      expect(mapDispatchError(err), err.code).toEqual({ code, message });
    }
  });
});
