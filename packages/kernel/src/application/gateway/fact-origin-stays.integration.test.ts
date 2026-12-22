import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrincipalKind } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  openConflict,
  ownsFactOrigin,
  recordSourceObservation,
  registerSource,
  startActivity,
} from '../../substrate/epistemic/index.js';
import { type Fact, SqlGraphStore } from '../../substrate/graph/index.js';
import { publishOntologyDomainPack } from '../../substrate/ontology/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import { assertFactHandler } from './fact-handlers.js';
import { submitObservationsHandler } from './ingest-handlers.js';
import { MetaOntologyWriteForbiddenError } from './meta-ontology-guard.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/fact-origin-stays.integration.test: a Fact keeps the origin and the readers
 * it was written with, through `dispatchCapability` on a real Postgres (DB-gated; auto-skip
 * without DATABASE_URL). Both are read from what its Activity observed (I5, §5.6), so nothing a
 * caller does later may add a Source there, and no path may supersede a Fact with one fewer people
 * see. With it, I16 for every caller that is not a person.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const ONTOLOGY_DIR = path.join(path.resolve(KERNEL_ROOT, '..', '..'), 'ontology');

const store = new SqlGraphStore();

describe.runIf(DATABASE_URL !== undefined)(
  'a Fact keeps its origin and its readers (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const member = randomUUID();
    const other = randomUUID();
    const service = randomUUID();
    let host: string;
    let edge: { sourceObjectId: string; targetObjectId: string; linkType: string };

    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    function caller(principalId: string, kind: PrincipalKind = 'human'): ResolvedCaller {
      return {
        channel: 'human',
        principal: { workspaceId, id: principalId, kind, role: 'member', displayName: null },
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

    const attempt = (who: ResolvedCaller, capability: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, who, capability, params).catch((err: unknown) => err);

    /** The member's own Source. */
    const newSource = (visibility: 'workspace' | 'private') =>
      as(
        member,
        async (client) =>
          (
            await registerSource(client, workspaceId, {
              kind: 'test.document',
              name: randomUUID(),
              ownerPrincipalId: member,
              visibility,
              metadata: {},
            })
          ).id,
      );

    /** The member's own Activity, having observed `sourceIds`. */
    const newActivity = (sourceIds: readonly string[] = [], kind = 'test') =>
      as(member, async (client) => {
        const activity = await startActivity(client, workspaceId, { kind, principalId: member });
        for (const sourceId of sourceIds) {
          await recordSourceObservation(client, workspaceId, { sourceId, activityId: activity.id });
        }
        return activity.id;
      });

    /** Observes `edge` through `sourceId`: the Container, running on the Host. */
    const observing = (sourceId: string, activityId?: string, replicas = 1) => ({
      sourceId,
      ...(activityId === undefined ? {} : { activityId }),
      observations: [
        {
          objectType: 'Container',
          identity: { composeProjectId: host, serviceName: 'web' },
          links: [
            {
              linkType: 'runs_on',
              target: { objectType: 'Host', identity: { hostname: host } },
              properties: { replicas },
            },
          ],
        },
      ],
    });

    const asserted = async (params: Record<string, unknown> = {}): Promise<Fact> => {
      const fact = await attempt(caller(member), 'assert_fact', {
        ...edge,
        properties: { replicas: 1 },
        ...params,
      });
      if (fact instanceof Error) throw fact;
      return fact as Fact;
    };

    /** The active Facts of `edge` another member sees. */
    const seenByOthers = () =>
      as(other, async (client) => {
        const result = await client.query<{ id: string }>(
          `select id from links where workspace_id = $1 and source_object_id = $2
              and superseded_at is null and invalidated_at is null`,
          [workspaceId, edge.sourceObjectId],
        );
        return result.rows.map((row) => row.id);
      });

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await withWorkspace(
        pool,
        { workspaceId, principalId: member },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'fact-origin-stays-test',
          ]);
          for (const [id, kind] of [
            [member, 'human'],
            [other, 'human'],
            [service, 'service'],
          ]) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, $3, 'member', $3)`,
              [workspaceId, id, kind],
            );
          }
        },
        { skipRoleSwitch: true },
      );
      await as(member, (client) =>
        publishOntologyDomainPack(client, workspaceId, {
          packName: 'ops-assets',
          fileName: 'ops-assets-v1.yaml',
          dir: ONTOLOGY_DIR,
          principalId: member,
        }),
      );
    });

    beforeEach(async () => {
      host = `host-${randomUUID()}`;
      edge = await as(member, async (client) => {
        const container = await store.upsertObject(client, workspaceId, {
          objectType: 'Container',
          identity: { composeProjectId: host, serviceName: 'web' },
        });
        const target = await store.upsertObject(client, workspaceId, {
          objectType: 'Host',
          identity: { hostname: host },
        });
        return { sourceObjectId: container.id, targetObjectId: target.id, linkType: 'runs_on' };
      });
    });

    afterAll(async () => {
      await pool?.end();
    });

    it('no other Source is observed on an Activity that carries a Fact; the one it had is, again', async () => {
      const source = await newSource('workspace');
      const direct = await asserted();
      const observed = await asserted({
        properties: { replicas: 2 },
        activityId: await newActivity([source]),
      });
      for (const fact of [direct, observed]) {
        for (const visibility of ['private', 'workspace'] as const) {
          const outcome = await attempt(
            caller(member),
            'submit_observations',
            observing(await newSource(visibility), fact.activityId),
          );
          expect(outcome).toBeInstanceOf(ForbiddenError);
          expect((outcome as Error).message).toContain('omit activityId');
        }
      }
      expect((await seenByOthers()).sort()).toEqual([direct.id, observed.id].sort());

      expect(
        await attempt(
          caller(member),
          'submit_observations',
          observing(source, observed.activityId, 2),
        ),
      ).toMatchObject({ factsUnchanged: 1 });
    });

    it.each([
      ['assert_fact', 'submit_observations'],
      ['submit_observations', 'assert_fact'],
    ] as const)(
      'the same when both calls are under way: %s first, and %s waits for it',
      async (first, second) => {
        await asserted();
        const activityId = await newActivity();
        const params = {
          assert_fact: { ...edge, properties: { replicas: 2 }, activityId },
          // The Container alone: the two calls meet on the Activity, not on the Fact's row.
          submit_observations: {
            sourceId: await newSource('private'),
            activityId,
            observations: [
              {
                objectType: 'Container',
                identity: { composeProjectId: host, serviceName: 'web' },
              },
            ],
          },
        };
        const handlers = {
          assert_fact: assertFactHandler,
          submit_observations: submitObservationsHandler,
        };
        let later: Promise<unknown> = Promise.resolve();
        await as(member, async (client) => {
          const ctx = { channel: 'human', principalId: member } as const;
          await handlers[first](client, workspaceId, params[first], ctx);
          const holder = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
          let done = false;
          later = attempt(caller(member), second, params[second]).finally(() => {
            done = true;
          });
          const waits = async () => {
            const waiting = await pool.query(
              'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
              [holder.rows[0]?.pid],
            );
            return waiting.rows.length > 0;
          };
          while (!done && !(await waits())) await new Promise((next) => setTimeout(next, 10));
        });
        const outcome = await later;
        if (second === 'submit_observations') expect(outcome).toBeInstanceOf(ForbiddenError);
        else expect(outcome).not.toBeInstanceOf(Error);
        expect(await seenByOthers()).toHaveLength(1);
      },
    );

    it('an Activity with no Fact yet takes the caller’s Source', async () => {
      expect(
        await attempt(
          caller(member),
          'submit_observations',
          observing(await newSource('workspace'), await newActivity()),
        ),
      ).toMatchObject({ factsAsserted: 1 });
    });

    it('a Fact the caller’s own newer value replaces is replaced for everyone who saw it', async () => {
      const fact = await asserted();
      const [first, second] = [await newSource('private'), await newSource('private')];
      const attempts = [
        [
          'assert_fact',
          { ...edge, properties: { replicas: 2 } },
          await newActivity([first, second]),
        ],
        ['submit_observations', observing(first, undefined, 2), await newActivity([second])],
      ] as const;
      for (const [capability, params, activityId] of attempts) {
        expect(await attempt(caller(member), capability, { ...params, activityId })).toMatchObject({
          issues: [{ path: ['activityId'] }],
        });
        expect(await seenByOthers()).toEqual([fact.id]);
      }

      const shared = await newActivity([
        await newSource('workspace'),
        await newSource('workspace'),
      ]);
      const newer = await asserted({ properties: { replicas: 2 }, activityId: shared });
      expect(newer.supersedesId).toBe(fact.id);
      expect(await seenByOthers()).toEqual([newer.id]);
    });

    it('nothing is written on a Turn, which the platform records on', async () => {
      const fact = await asserted();
      const activityId = await newActivity([], 'agent_turn');
      const write = { ...edge, properties: { replicas: 2 }, activityId };
      for (const [capability, params] of [
        ['assert_fact', write],
        ['supersede_fact', { ...write, factId: fact.id }],
        ['submit_observations', observing(await newSource('workspace'), activityId)],
      ] as const) {
        const outcome = await attempt(caller(member), capability, params);
        expect(outcome).toBeInstanceOf(ForbiddenError);
        expect((outcome as Error).message).toContain('is a Turn');
      }
      expect(await seenByOthers()).toEqual([fact.id]);
    });

    it('an origin whose Source cannot be read is not the caller’s', async () => {
      expect(
        await as(member, (client) =>
          ownsFactOrigin(client, workspaceId, { id: member }, { kind: 'source', id: randomUUID() }),
        ),
      ).toMatchObject({ own: false });
    });

    it.each(['sourceObjectId', 'targetObjectId'] as const)(
      'I16: a service’s key neither writes nor retires a Fact whose %s is a platform definition; a person retires it',
      async (end) => {
        const definition = await as(member, (client) =>
          store.upsertObject(client, workspaceId, {
            objectType: 'Skill',
            kernelAuthored: true,
            properties: {},
          }),
        );
        const touching = { ...edge, [end]: definition.id, properties: {} };
        expect(await attempt(caller(service, 'service'), 'assert_fact', touching)).toBeInstanceOf(
          MetaOntologyWriteForbiddenError,
        );

        // One the service already has, from before: written past the capability.
        const { id: factId, activity_id: activityId } = await as(service, async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test',
            principalId: service,
          });
          const inserted = await client.query<{ id: string; activity_id: string }>(
            `insert into links (workspace_id, link_type, source_object_id, target_object_id,
                                properties, epistemic_status, activity_id, asserted_by)
             values ($1, 'runs_on', $2, $3, '{}'::jsonb, 'observed', $4, $5) returning id, activity_id`,
            [workspaceId, touching.sourceObjectId, touching.targetObjectId, activity.id, service],
          );
          const [row] = inserted.rows;
          if (row === undefined) throw new Error('no Fact');
          return row;
        });
        const own = { factId };
        for (const [capability, params] of [
          ['invalidate_fact', own],
          ['supersede_fact', { ...touching, ...own }],
        ] as const) {
          expect(await attempt(caller(service, 'service'), capability, params)).toBeInstanceOf(
            MetaOntologyWriteForbiddenError,
          );
        }
        const { id: conflictId } = await as(service, async (client) =>
          openConflict(client, workspaceId, {
            factAId: (await asserted()).id,
            factBId: factId,
            activityId,
          }),
        );
        const ruling = { conflictId, resolution: 'keep_a', reason: 'not ours' };
        expect(
          await attempt(caller(service, 'service'), 'resolve_conflict', ruling),
        ).toBeInstanceOf(MetaOntologyWriteForbiddenError);

        expect(await attempt(caller(member), 'resolve_conflict', ruling)).toMatchObject({
          status: 'resolved',
        });
      },
    );
  },
);
