import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_SOURCE_KIND,
  GATEKEEPER_SOURCE_KIND,
  PLATFORM_SOURCE_KINDS,
  type PlatformSourceKind,
  type PrincipalKind,
  type Role,
  WORKER_RUN_SOURCE_KIND,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  recordSourceObservation,
  registerSource,
  startActivity,
} from '../../substrate/epistemic/index.js';
import { type Fact, SqlGraphStore } from '../../substrate/graph/index.js';
import { CapabilityCallRefusedError, ForbiddenError } from './authorize.js';
import { callRefusalCount } from './call-refusals.js';
import { dispatchCapability } from './dispatch.js';
import { InvalidCapabilityParamsError } from './invalid-params.js';
import { MetaOntologyWriteForbiddenError } from './meta-ontology-guard.js';
import { writeObservedFacts } from './observed-facts.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/fact-retire-authority.integration.test: whose Facts `supersede_fact`,
 * `invalidate_fact` and `resolve_conflict` may retire (legacy 1127, I5), through
 * `dispatchCapability` on a real Postgres (DB-gated; auto-skip without DATABASE_URL). A Handle and
 * a service's API key retire Facts of their own origin only; a person's own call rules on any Fact
 * they can see, and on another origin's says why.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const LINK_TYPE = 'has_note';
const store = new SqlGraphStore();

interface AuditRow {
  readonly resource_type: string | null;
  readonly resource_id: string | null;
  readonly payload: Record<string, unknown>;
}

describe.runIf(DATABASE_URL !== undefined)(
  'whose Facts a caller may retire (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    const other = randomUUID();
    const collector = randomUUID();
    const workerAgent = randomUUID();

    function as<T>(principalId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    /** Reads and fixtures no caller's visibility should narrow. */
    function asAdmin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: owner }, fn, {
        skipRoleSwitch: true,
      });
    }

    // ---------------------------------------------------------------------------------------
    // Callers
    // ---------------------------------------------------------------------------------------

    /** A Handle's verified claims under a real session of `kind`; a `worker_run` one's session has
     *  its WorkerRun, one more run of the same definition's. */
    async function handle(
      kind: 'worker_run' | 'service',
      obo: string,
    ): Promise<ResolvedCaller & { channel: 'handle' }> {
      const sid = await asAdmin(async (client) => {
        const inserted = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $2, 'active') returning id`,
          [workspaceId, obo, kind],
        );
        const sessionId = inserted.rows[0]?.id ?? '';
        if (kind === 'worker_run') {
          await client.query(
            `with task as (
               insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                                  worker_definition_version, input)
               values ($1, 'running', $2, $3, 1, '{}'::jsonb) returning id
             )
             insert into worker_runs (workspace_id, status, task_id, session_id, agent_principal_id)
             select $1, 'running', task.id, $4, $5 from task`,
            [workspaceId, obo, randomUUID(), sessionId, workerAgent],
          );
        }
        return sessionId;
      });
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid,
          obo,
          scope: {
            capabilities: ['assert_fact', 'supersede_fact', 'invalidate_fact'],
            resources: {},
          },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }

    function ownCall(principalId: string, kind: PrincipalKind = 'human', role: Role = 'member') {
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
      } satisfies ResolvedCaller;
    }

    const callers = {
      worker: () => handle('worker_run', member),
      ownersWorker: () => handle('worker_run', owner),
      person: async () => ownCall(member),
      collectorHandle: () => handle('service', collector),
      collectorKey: async () => ownCall(collector, 'service'),
    } satisfies Record<string, () => Promise<ResolvedCaller>>;

    // ---------------------------------------------------------------------------------------
    // Facts, by who wrote them
    // ---------------------------------------------------------------------------------------

    function newObject(objectType = 'test.retire'): Promise<string> {
      return as(owner, async (client) => {
        const object = await store.upsertObject(client, workspaceId, {
          objectType,
          kernelAuthored: true,
          properties: {},
        });
        return object.id;
      });
    }

    /** An Activity of `principalId` that observed one new Source of theirs per given kind. */
    async function activityObserving(
      client: PoolClient,
      principalId: string,
      kinds: readonly string[],
      visibility: 'workspace' | 'private' = 'workspace',
    ): Promise<{ activityId: string; sourceIds: string[] }> {
      const activity = await startActivity(client, workspaceId, { kind: 'test', principalId });
      const sourceIds: string[] = [];
      for (const kind of kinds) {
        const source = await registerSource(client, workspaceId, {
          kind,
          name: randomUUID(),
          ownerPrincipalId: principalId,
          visibility,
          metadata: {},
        });
        await recordSourceObservation(client, workspaceId, {
          sourceId: source.id,
          activityId: activity.id,
        });
        sourceIds.push(source.id);
      }
      return { activityId: activity.id, sourceIds };
    }

    /** A Fact whose Activity observed Sources of `kinds` (none: its origin is `assertedBy`). */
    async function factFrom(
      principalId: string,
      kinds: readonly string[],
      options: {
        readonly assertedBy?: string;
        readonly visibility?: 'workspace' | 'private';
        readonly sourceObjectId?: string;
        readonly targetObjectId?: string;
      } = {},
    ): Promise<Fact> {
      const sourceObjectId = options.sourceObjectId ?? (await newObject());
      const targetObjectId = options.targetObjectId ?? (await newObject());
      return as(principalId, async (client) => {
        const { activityId } = await activityObserving(
          client,
          principalId,
          kinds,
          options.visibility,
        );
        return store.assertFact(
          client,
          workspaceId,
          { id: options.assertedBy ?? principalId },
          { linkType: LINK_TYPE, sourceObjectId, targetObjectId, activityId, properties: { v: 1 } },
        );
      });
    }

    const facts = {
      'the member’s own': () => factFrom(member, []),
      'the member’s own Source': () => factFrom(member, ['document']),
      'a Worker run of the member’s': () =>
        factFrom(member, [WORKER_RUN_SOURCE_KIND], { assertedBy: workerAgent }),
      'an attachment of the member’s': () => factFrom(member, [ATTACHMENT_SOURCE_KIND]),
      'another member’s own': () => factFrom(other, []),
      'the collector’s Source': () => factFrom(collector, ['collector']),
      'a gate’s observation': async () => {
        const gate = await newObject('Gatekeeper');
        return as(owner, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'gatekeeper_observe',
            principalId: owner,
          });
          const { written } = await writeObservedFacts(
            client,
            workspaceId,
            gate,
            [{ objectType: 'test.retire', identity: { n: randomUUID() }, properties: {} }],
            activity.id,
          );
          const fact = written[0]?.fact;
          if (!fact) throw new Error('no observed Fact');
          return fact;
        });
      },
      'another member’s private Source': () =>
        factFrom(other, ['document'], { visibility: 'private' }),
    } satisfies Record<string, () => Promise<Fact>>;

    // ---------------------------------------------------------------------------------------
    // One attempt, and what it left
    // ---------------------------------------------------------------------------------------

    async function attempt(
      caller: ResolvedCaller,
      capability: 'invalidate_fact' | 'supersede_fact' | 'assert_fact' | 'resolve_conflict',
      params: Record<string, unknown>,
    ): Promise<unknown> {
      return dispatchCapability({ pool }, caller, capability, params).catch((err: unknown) => err);
    }

    function retireParams(
      capability: 'invalidate_fact' | 'supersede_fact',
      fact: Fact,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> {
      if (capability === 'invalidate_fact') return { factId: fact.id, ...extra };
      return {
        factId: fact.id,
        sourceObjectId: fact.sourceObjectId,
        targetObjectId: fact.targetObjectId,
        linkType: fact.linkType,
        properties: { v: 2 },
        ...extra,
      };
    }

    async function stateOf(factId: string): Promise<'active' | 'superseded' | 'invalidated'> {
      return asAdmin(async (client) => {
        const result = await client.query<{ superseded: boolean; invalidated: boolean }>(
          `select superseded_at is not null as superseded, invalidated_at is not null as invalidated
             from links where workspace_id = $1 and id = $2`,
          [workspaceId, factId],
        );
        const row = result.rows[0];
        if (row === undefined) throw new Error(`no Fact ${factId}`);
        return row.superseded ? 'superseded' : row.invalidated ? 'invalidated' : 'active';
      });
    }

    async function activeCount(fact: Fact): Promise<number> {
      return asAdmin(async (client) => {
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from links
            where workspace_id = $1 and source_object_id = $2 and target_object_id = $3
              and superseded_at is null and invalidated_at is null`,
          [workspaceId, fact.sourceObjectId, fact.targetObjectId],
        );
        return result.rows[0]?.n ?? 0;
      });
    }

    async function auditOf(action: string, factId: string): Promise<AuditRow[]> {
      return asAdmin(async (client) => {
        const result = await client.query<AuditRow>(
          `select resource_type, resource_id, payload from audit_records
            where workspace_id = $1 and action = $2
              and (resource_id = $3 or payload->'params'->>'factId' = $3::text)`,
          [workspaceId, action, factId],
        );
        return result.rows;
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await asAdmin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'fact-retire-authority-test',
        ]);
        const principals: readonly (readonly [string, PrincipalKind, Role])[] = [
          [owner, 'human', 'owner'],
          [member, 'human', 'member'],
          [other, 'human', 'member'],
          [collector, 'service', 'member'],
          [workerAgent, 'agent', 'member'],
        ];
        for (const [id, kind, role] of principals) {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, $3, $4, $5)`,
            [workspaceId, id, kind, role, `${kind}-${role}`],
          );
        }
      });
    });

    afterAll(async () => {
      await pool?.end();
    });

    /**
     * `own`: done, and nobody was overruled. `rules`: done, and the audit row names the origin
     * overruled. `refused`: 403 `not_fact_origin`. `meta`: 403 I16. `hidden`: 404.
     */
    type Expected = 'own' | 'rules' | 'refused' | 'meta' | 'hidden';
    const matrix: Record<
      keyof typeof facts,
      Record<keyof typeof callers, { readonly invalidate: Expected; readonly supersede: Expected }>
    > = (() => {
      const both = (expected: Expected) => ({ invalidate: expected, supersede: expected });
      const refusedForAgents = {
        worker: both('refused'),
        ownersWorker: both('refused'),
        person: both('rules'),
        collectorHandle: both('refused'),
        collectorKey: both('refused'),
      };
      return {
        // The person's Worker speaks for itself, not as the person (`fact-author.ts`).
        'the member’s own': { ...refusedForAgents, person: both('own') },
        'the member’s own Source': { ...refusedForAgents, person: both('own') },
        'a Worker run of the member’s': refusedForAgents,
        'an attachment of the member’s': refusedForAgents,
        'another member’s own': refusedForAgents,
        // A supersede is a re-assertion: with no Activity of its own Source named, the call's
        // origin is the caller, not that Source (I5), as `assert_fact` would have it.
        'the collector’s Source': {
          ...refusedForAgents,
          collectorHandle: { invalidate: 'own', supersede: 'refused' },
          collectorKey: { invalidate: 'own', supersede: 'refused' },
        },
        // One end is a Gatekeeper, a meta-ontology Object (I16).
        'a gate’s observation': {
          worker: both('meta'),
          ownersWorker: both('meta'),
          person: both('rules'),
          collectorHandle: both('meta'),
          collectorKey: both('meta'),
        },
        'another member’s private Source': {
          worker: both('hidden'),
          ownersWorker: both('hidden'),
          person: both('hidden'),
          collectorHandle: both('hidden'),
          collectorKey: both('hidden'),
        },
      };
    })();

    const cells = Object.entries(matrix).flatMap(([fact, byCaller]) =>
      Object.entries(byCaller).flatMap(([caller, expected]) => [
        [fact, caller, 'invalidate_fact', expected.invalidate] as const,
        [fact, caller, 'supersede_fact', expected.supersede] as const,
      ]),
    );

    it.each(cells)('%s, by %s, %s: %s', async (factName, callerName, capability, expected) => {
      const fact = await facts[factName as keyof typeof facts]();
      const caller = await callers[callerName as keyof typeof callers]();

      const outcome = await attempt(
        caller,
        capability,
        retireParams(capability, fact, { reason: 'checked by hand' }),
      );

      if (expected === 'own' || expected === 'rules') {
        expect(outcome).not.toBeInstanceOf(Error);
        expect(await stateOf(fact.id)).toBe(
          capability === 'invalidate_fact' ? 'invalidated' : 'superseded',
        );
        const [row] = await auditOf(capability, fact.id);
        if (expected === 'own') expect(row?.payload).not.toHaveProperty('overruledOrigin');
        else expect(row?.payload).toHaveProperty('overruledOrigin.id');
        return;
      }

      expect(await stateOf(fact.id)).toBe('active');
      expect(await activeCount(fact)).toBe(1);
      if (expected === 'hidden') {
        expect(outcome).toMatchObject({ name: 'FactNotFoundError' });
        return;
      }
      if (expected === 'meta') {
        expect(outcome).toBeInstanceOf(MetaOntologyWriteForbiddenError);
        return;
      }
      expect(outcome).toBeInstanceOf(CapabilityCallRefusedError);
      expect(outcome).toMatchObject({ reason: 'not_fact_origin', capabilityName: capability });
      expect((outcome as Error).message).toContain('assert_fact');
    });

    it('a refused Handle call leaves an audit row that names the Fact; a service’s own is counted', async () => {
      const fact = await facts['another member’s own']();
      for (const capability of ['invalidate_fact', 'supersede_fact'] as const) {
        await attempt(await callers.worker(), capability, retireParams(capability, fact));
        const rows = await auditOf(capability, fact.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          resource_type: 'fact',
          resource_id: fact.id,
          payload: {
            channel: 'handle',
            onBehalfOf: member,
            outcome: 'refused',
            refusal: { code: 'forbidden', status: 403, reason: 'not_fact_origin' },
          },
        });

        const counted = {
          channel: 'human',
          capability,
          reason: 'not_fact_origin',
          audit: 'none',
        } as const;
        const before = callRefusalCount(counted);
        await attempt(await callers.collectorKey(), capability, retireParams(capability, fact));
        expect(callRefusalCount(counted)).toBe(before + 1);
        expect(await auditOf(capability, fact.id)).toHaveLength(1);
      }
    });

    it('what a refused Worker may do instead opens a Conflict for a person', async () => {
      const fact = await facts['another member’s own']();
      const { factId: _factId, ...assertion } = retireParams('supersede_fact', fact);
      const asserted = await attempt(await callers.worker(), 'assert_fact', assertion);
      expect(asserted).not.toBeInstanceOf(Error);
      expect(await stateOf(fact.id)).toBe('active');
      const open = await asAdmin((client) =>
        client.query("select 1 from conflicts where link_a_id = $1 and status = 'open'", [fact.id]),
      );
      expect(open.rows).toHaveLength(1);
    });

    it('a collector supersedes what its Source said by observing through that Source again', async () => {
      const sourceObjectId = await newObject();
      const targetObjectId = await newObject();
      const { fact, again, elsewhere } = await as(collector, async (client) => {
        const first = await activityObserving(client, collector, ['collector']);
        const written = await store.assertFact(
          client,
          workspaceId,
          { id: collector },
          {
            linkType: LINK_TYPE,
            sourceObjectId,
            targetObjectId,
            activityId: first.activityId,
            properties: { v: 1 },
          },
        );
        const sameSource = await startActivity(client, workspaceId, {
          kind: 'test',
          principalId: collector,
        });
        await recordSourceObservation(client, workspaceId, {
          sourceId: first.sourceIds[0] ?? '',
          activityId: sameSource.id,
        });
        const otherSource = await activityObserving(client, collector, ['collector']);
        return { fact: written, again: sameSource.id, elsewhere: otherSource.activityId };
      });

      const caller = await callers.collectorHandle();
      expect(
        await attempt(
          caller,
          'supersede_fact',
          retireParams('supersede_fact', fact, { activityId: elsewhere }),
        ),
      ).toMatchObject({ reason: 'not_fact_origin' });
      expect(await stateOf(fact.id)).toBe('active');

      expect(
        await attempt(
          caller,
          'supersede_fact',
          retireParams('supersede_fact', fact, { activityId: again }),
        ),
      ).toMatchObject({ supersedesId: fact.id });
      expect(await stateOf(fact.id)).toBe('superseded');
    });

    // The Activity a call names decides its Fact's origin, and one that observed a platform Source
    // carries that Source's word: nobody speaks as a gate, a Worker run or a file by naming it.
    describe('an Activity that recorded what the platform observed', () => {
      const platformActivity = (principalId: string, kind: PlatformSourceKind) =>
        as(
          principalId,
          async (client) => (await activityObserving(client, principalId, [kind])).activityId,
        );

      it.each(PLATFORM_SOURCE_KINDS)(
        'of kind %s cannot be named by the person it was started for, nor by their Worker',
        async (kind) => {
          const fact = await facts['the member’s own']();
          const { factId: _factId, ...assertion } = retireParams('supersede_fact', fact);
          const observing = { activityId: await platformActivity(member, kind) };
          for (const caller of [await callers.worker(), ownCall(member)]) {
            for (const [capability, params] of [
              ['assert_fact', { ...assertion, ...observing }],
              ['supersede_fact', retireParams('supersede_fact', fact, observing)],
            ] as const) {
              const outcome = await attempt(caller, capability, params);
              expect(outcome).toBeInstanceOf(ForbiddenError);
              expect((outcome as Error).message).toContain('activityId');
              expect(await stateOf(fact.id)).toBe('active');
              expect(await activeCount(fact)).toBe(1);
            }
          }
        },
      );

      it('one that observed the caller’s own Source as well is refused too', async () => {
        const fact = await facts['the member’s own']();
        const activityId = await as(
          member,
          async (client) =>
            (await activityObserving(client, member, ['document', GATEKEEPER_SOURCE_KIND]))
              .activityId,
        );
        expect(
          await attempt(
            ownCall(member),
            'supersede_fact',
            retireParams('supersede_fact', fact, { activityId }),
          ),
        ).toBeInstanceOf(ForbiddenError);
      });
    });

    describe('a person ruling on another origin’s Fact', () => {
      it.each(['invalidate_fact', 'supersede_fact'] as const)(
        '%s asks why, and the audit row names who was overruled',
        async (capability) => {
          const fact = await facts['the collector’s Source']();
          for (const extra of [{}, { reason: '' }, { reason: ' \n' }]) {
            const outcome = await attempt(
              ownCall(member),
              capability,
              retireParams(capability, fact, extra),
            );
            expect(outcome).toBeInstanceOf(InvalidCapabilityParamsError);
            expect(outcome).toMatchObject({ issues: [{ path: ['reason'] }] });
            expect((outcome as Error).message).toContain('reason');
            expect(await stateOf(fact.id)).toBe('active');
          }

          expect(
            await attempt(
              ownCall(member),
              capability,
              retireParams(capability, fact, { reason: 'the switch was replaced' }),
            ),
          ).not.toBeInstanceOf(Error);
          const sourceId = await asAdmin(async (client) => {
            const result = await client.query<{ source_id: string }>(
              'select source_id from observations where workspace_id = $1 and activity_id = $2',
              [workspaceId, fact.activityId],
            );
            return result.rows[0]?.source_id;
          });
          const rows = await auditOf(capability, fact.id);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.payload).toMatchObject({
            overruledOrigin: { kind: 'source', id: sourceId, sourceKind: 'collector' },
            params: { factId: fact.id, reason: 'the switch was replaced' },
          });
        },
      );

      it('names a member overruled by their Principal', async () => {
        const fact = await facts['another member’s own']();
        await attempt(ownCall(member), 'invalidate_fact', { factId: fact.id, reason: 'typo' });
        const [row] = await auditOf('invalidate_fact', fact.id);
        expect(row?.payload.overruledOrigin).toEqual({ kind: 'principal', id: other });
      });

      it('a Fact retired already is that, whoever it was from', async () => {
        const fact = await facts['the collector’s Source']();
        await attempt(ownCall(member), 'invalidate_fact', { factId: fact.id, reason: 'typo' });
        for (const caller of [await callers.worker(), ownCall(member)]) {
          for (const capability of ['invalidate_fact', 'supersede_fact'] as const) {
            expect(await attempt(caller, capability, retireParams(capability, fact))).toMatchObject(
              {
                name: 'IllegalTransition',
              },
            );
          }
        }
      });

      it('needs no reason for what the person said themselves', async () => {
        for (const capability of ['invalidate_fact', 'supersede_fact'] as const) {
          for (const mine of ['the member’s own', 'the member’s own Source'] as const) {
            const fact = await facts[mine]();
            expect(
              await attempt(ownCall(member), capability, retireParams(capability, fact)),
            ).not.toBeInstanceOf(Error);
          }
        }
      });
    });

    describe('a replacement fewer people can see', () => {
      it('is refused, and one as widely seen is not', async () => {
        const fact = await facts['the collector’s Source']();
        const [hidden, shared] = await as(member, async (client) => [
          (await activityObserving(client, member, ['document'], 'private')).activityId,
          (await activityObserving(client, member, ['document'])).activityId,
        ]);
        const reason = 'measured again';

        const outcome = await attempt(
          ownCall(member),
          'supersede_fact',
          retireParams('supersede_fact', fact, { reason, activityId: hidden }),
        );
        expect(outcome).toBeInstanceOf(InvalidCapabilityParamsError);
        expect(outcome).toMatchObject({ issues: [{ path: ['activityId'] }] });
        expect(await stateOf(fact.id)).toBe('active');

        expect(
          await attempt(
            ownCall(member),
            'supersede_fact',
            retireParams('supersede_fact', fact, { reason, activityId: shared }),
          ),
        ).toMatchObject({ supersedesId: fact.id });
      });

      it('is fine when the Fact was private already', async () => {
        const fact = await factFrom(member, ['document'], { visibility: 'private' });
        const hidden = await as(
          member,
          async (client) =>
            (await activityObserving(client, member, ['document'], 'private')).activityId,
        );
        expect(
          await attempt(
            ownCall(member),
            'supersede_fact',
            retireParams('supersede_fact', fact, { activityId: hidden }),
          ),
        ).toMatchObject({ supersedesId: fact.id });
      });
    });

    describe('resolve_conflict', () => {
      /** The collector's Fact, contradicted by one of its own Handle's making. */
      async function openConflict(): Promise<{ conflictId: string; first: Fact; second: Fact }> {
        const first = await facts['another member’s own']();
        const second = (await attempt(await callers.collectorHandle(), 'assert_fact', {
          sourceObjectId: first.sourceObjectId,
          targetObjectId: first.targetObjectId,
          linkType: LINK_TYPE,
          properties: { v: 2 },
        })) as Fact;
        const conflictId = await asAdmin(async (client) => {
          const result = await client.query<{ id: string }>(
            'select id from conflicts where link_a_id = $1 and link_b_id = $2',
            [first.id, second.id],
          );
          return result.rows[0]?.id ?? '';
        });
        return { conflictId, first, second };
      }

      it('a person rules for either side; the audit row names who was overruled', async () => {
        for (const resolution of ['keep_a', 'keep_b', 'invalidate_both'] as const) {
          const { conflictId, first, second } = await openConflict();
          expect(
            await attempt(ownCall(member), 'resolve_conflict', {
              conflictId,
              resolution,
              reason: 'checked',
            }),
          ).toMatchObject({ status: 'resolved' });
          expect([await stateOf(first.id), await stateOf(second.id)]).toEqual([
            resolution === 'keep_a' ? 'active' : 'invalidated',
            resolution === 'keep_b' ? 'active' : 'invalidated',
          ]);
          const overruled = [
            ...(resolution === 'keep_a'
              ? []
              : [{ factId: first.id, kind: 'principal', id: other }]),
            ...(resolution === 'keep_b'
              ? []
              : [{ factId: second.id, kind: 'principal', id: collector }]),
          ];
          const [row] = await auditOf('resolve_conflict', conflictId);
          expect(row?.payload.overruledOrigins).toEqual(overruled);
        }
      });

      it('a person’s own side given up overrules nobody', async () => {
        const { conflictId } = await openConflict();
        await attempt(ownCall(other), 'resolve_conflict', {
          conflictId,
          resolution: 'keep_b',
          reason: 'mine was a typo',
        });
        const [row] = await auditOf('resolve_conflict', conflictId);
        expect(row?.payload).toMatchObject({ params: { conflictId } });
        expect(row?.payload).not.toHaveProperty('overruledOrigins');
      });

      it('a blank reason is refused, and nothing is retired', async () => {
        const { conflictId, first, second } = await openConflict();
        for (const reason of ['', ' \n']) {
          const outcome = await attempt(ownCall(member), 'resolve_conflict', {
            conflictId,
            resolution: 'invalidate_both',
            reason,
          });
          expect(outcome).toBeInstanceOf(InvalidCapabilityParamsError);
          expect(outcome).toMatchObject({ issues: [{ path: ['reason'] }] });
        }
        expect([await stateOf(first.id), await stateOf(second.id)]).toEqual(['active', 'active']);
      });

      it('a service’s key may withdraw its own side, never the other’s', async () => {
        const { conflictId, first, second } = await openConflict();
        for (const resolution of ['keep_b', 'invalidate_both'] as const) {
          expect(
            await attempt(ownCall(collector, 'service'), 'resolve_conflict', {
              conflictId,
              resolution,
              reason: 'mine is newer',
            }),
          ).toMatchObject({ reason: 'not_fact_origin', capabilityName: 'resolve_conflict' });
          expect([await stateOf(first.id), await stateOf(second.id)]).toEqual(['active', 'active']);
        }
        expect(
          await attempt(ownCall(collector, 'service'), 'resolve_conflict', {
            conflictId,
            resolution: 'keep_a',
            reason: 'read the wrong port',
          }),
        ).toMatchObject({ status: 'resolved' });
        expect([await stateOf(first.id), await stateOf(second.id)]).toEqual([
          'active',
          'invalidated',
        ]);
      });
    });
  },
);
