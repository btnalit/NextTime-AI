import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORM_META_ONTOLOGY_FAMILY } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { createBackgroundServices } from '../../index.js';
import {
  SYSTEM_ACTING_CONTEXT,
  runInvariantChecks,
  runWithStandingActingContext,
} from '../../substrate/audit/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { OntologyViolationError, SqlGraphStore } from '../../substrate/graph/index.js';
import {
  type OntologyDefinition,
  OntologyFamilyReservedError,
  loadOntologyFamilyId,
  loadPlatformMetaDefinition,
  loadPublishedOntologyHead,
  publishOntologyDomainPack,
  publishOntologyVersion,
  syncPlatformMetaOntology,
} from '../../substrate/ontology/index.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import { writeObservedFacts } from '../gateway/observed-facts.js';
import type { ResolvedCaller } from '../gateway/resolve-caller.js';
import { createWorkspaceWithOwner } from '../workspace/index.js';
import {
  PLATFORM_META_PUBLISHED_AUDIT_ACTION,
  PLATFORM_ONTOLOGY_PRINCIPAL_DISPLAY_NAME,
  syncPlatformOntologies,
} from './platform-ontology.js';

/**
 * application/platform/platform-ontology.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL). Legacy 530 / 304: a workspace created by a release whose platform-meta
 * ontology did not declare `observed` — every one older than S5.1 — gets it at the kernel's start,
 * so what a gate observes is written in `reject` mode, while a Worker's write is held to the
 * published ontology exactly as before.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const REPO_ROOT = path.resolve(KERNEL_ROOT, '..', '..');
const ONTOLOGY_DIR = path.join(REPO_ROOT, 'ontology');

const graphStore = new SqlGraphStore();

interface TestWorkspace {
  readonly workspaceId: string;
  readonly ownerId: string;
}

function handleCaller(ws: TestWorkspace): ResolvedCaller {
  const now = Math.floor(Date.now() / 1000);
  return {
    channel: 'handle',
    claims: {
      ws: ws.workspaceId,
      sid: randomUUID(),
      obo: ws.ownerId,
      scope: { capabilities: ['assert_fact', 'propose_ontology_change'], resources: {} },
      jti: randomUUID(),
      iat: now,
      exp: now + 600,
    },
  };
}

function humanCaller(ws: TestWorkspace): ResolvedCaller {
  return {
    channel: 'human',
    principal: {
      workspaceId: ws.workspaceId,
      id: ws.ownerId,
      kind: 'human',
      role: 'owner',
      displayName: null,
    },
    session: {
      workspaceId: ws.workspaceId,
      id: randomUUID(),
      principalId: ws.ownerId,
      kind: 'web',
      onBehalfOf: ws.ownerId,
      status: 'active',
      createdAt: new Date(),
      expiresAt: null,
    },
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/platform/platform-ontology — older workspaces get what a release adds (integration)',
  () => {
    let pool: Pool;
    let shipped: OntologyDefinition;
    /** The ontology directory of a release from before `observed` was declared. */
    let olderDir: string;

    const inTx = <T>(ws: TestWorkspace, fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId: ws.workspaceId, principalId: ws.ownerId }, fn);

    const asLogin = <T>(ws: TestWorkspace, fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      withWorkspace(pool, { workspaceId: ws.workspaceId, principalId: ws.ownerId }, fn, {
        skipRoleSwitch: true,
      });

    /** As the kernel's start runs it (`packages/kernel/src/index.ts`). */
    const sync = async () => {
      const { updated, failed } = await runWithStandingActingContext(SYSTEM_ACTING_CONTEXT, () =>
        syncPlatformOntologies(pool, { ontologyDir: ONTOLOGY_DIR }),
      );
      return { updated, failed: failed.filter((id) => !notOurs.includes(id)) };
    };
    /** Workspaces other files, or an earlier run of this one, left that cannot be updated. */
    let notOurs: readonly string[] = [];

    async function newWorkspace(ontologyDir: string): Promise<TestWorkspace> {
      const created = await createWorkspaceWithOwner(pool, {
        name: `platform-ontology-${randomUUID().slice(0, 8)}`,
        owner: { displayName: 'Owner' },
        ontologyDir,
      });
      return { workspaceId: created.workspaceId, ownerId: created.ownerPrincipalId };
    }

    async function bareWorkspace(): Promise<TestWorkspace> {
      const ws = { workspaceId: randomUUID(), ownerId: randomUUID() };
      await asLogin(ws, async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          ws.workspaceId,
          'platform-ontology-bare',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [ws.workspaceId, ws.ownerId],
        );
      });
      return ws;
    }

    const setEnforcement = (ws: TestWorkspace, mode: 'reject' | 'warn') =>
      asLogin(ws, (client) =>
        client.query('update workspaces set ontology_enforcement = $2 where id = $1', [
          ws.workspaceId,
          mode,
        ]),
      );

    const makeObject = (ws: TestWorkspace, objectType: string, identity: Record<string, unknown>) =>
      inTx(ws, async (client) => {
        const object = await graphStore.upsertObject(client, ws.workspaceId, {
          objectType,
          identity,
          properties: {},
          ...(objectType === 'Gatekeeper' ? { kernelAuthored: true } : {}),
        });
        return object.id;
      });

    /** One gate observation of a Host, written the way `observe_operation` and an executed action
     *  write theirs. */
    const gateObserves = (ws: TestWorkspace, gateObjectId: string, hostname: string) =>
      inTx(ws, async (client) => {
        const activity = await startActivity(client, ws.workspaceId, {
          kind: 'gatekeeper_observe',
          principalId: ws.ownerId,
        });
        const { written } = await writeObservedFacts(
          client,
          ws.workspaceId,
          gateObjectId,
          [{ objectType: 'Host', identity: { hostname }, properties: {} }],
          activity.id,
        );
        return written;
      });

    const metaHead = (ws: TestWorkspace) =>
      inTx(ws, async (client) => {
        const id = await loadOntologyFamilyId(
          client,
          ws.workspaceId,
          PLATFORM_META_ONTOLOGY_FAMILY,
        );
        return id === null ? null : loadPublishedOntologyHead(client, ws.workspaceId, id);
      });

    async function auditRows(ws: TestWorkspace, action: string) {
      const rows = await inTx(ws, (client) =>
        client.query<{
          actor_principal_id: string;
          resource_id: string;
          acting_through: string | null;
          payload: Record<string, unknown>;
        }>(
          `select actor_principal_id, resource_id, acting_through, payload from audit_records
            where workspace_id = $1 and action = $2 order by created_at`,
          [ws.workspaceId, action],
        ),
      );
      return rows.rows;
    }

    const undeclaredObserved = async (): Promise<number> => {
      const checks = await runInvariantChecks(pool);
      return checks.find((check) => check.invariant === 'I-S5-1')?.violations ?? Number.NaN;
    };

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      shipped = await loadPlatformMetaDefinition(ONTOLOGY_DIR);
      olderDir = await mkdtemp(path.join(tmpdir(), 'older-ontology-'));
      await cp(ONTOLOGY_DIR, olderDir, { recursive: true });
      const older: OntologyDefinition = {
        ...shipped,
        linkTypes: shipped.linkTypes.filter((linkType) => linkType.name !== 'observed'),
      };
      expect(older.linkTypes).toHaveLength(shipped.linkTypes.length - 1);
      // JSON is YAML: the loader reads it as it reads the shipped file.
      await writeFile(path.join(olderDir, 'platform-meta.yaml'), JSON.stringify(older));
      // Whatever other files left in this database is brought up first, so each case below counts
      // only its own workspaces.
      notOurs = (await sync()).failed;
    }, 120_000);

    afterAll(async () => {
      await rm(olderDir, { recursive: true, force: true });
      await pool.end();
    });

    describe('an older workspace', () => {
      let ws: TestWorkspace;
      let gateObjectId: string;

      beforeAll(async () => {
        ws = await newWorkspace(olderDir);
        await inTx(ws, (client) =>
          publishOntologyDomainPack(client, ws.workspaceId, {
            packName: 'ops-assets',
            fileName: 'ops-assets-v1.yaml',
            dir: ONTOLOGY_DIR,
            principalId: ws.ownerId,
          }),
        );
        gateObjectId = await makeObject(ws, 'Gatekeeper', { gatekeeperId: randomUUID() });
      });

      it('before the update: reject refuses what a gate observes, warn counts it', async () => {
        await setEnforcement(ws, 'reject');
        await expect(gateObserves(ws, gateObjectId, 'refused')).rejects.toBeInstanceOf(
          OntologyViolationError,
        );
        await setEnforcement(ws, 'warn');
        const before = await undeclaredObserved();
        expect(await gateObserves(ws, gateObjectId, 'counted')).toHaveLength(1);
        expect(await auditRows(ws, 'ontology_violation')).toMatchObject([
          { payload: { reason: 'undeclared_link_type', linkType: 'observed' } },
        ]);
        expect(await undeclaredObserved()).toBe(before + 1);
      });

      it('the update publishes the next platform-meta version, with an audit row naming what it added', async () => {
        const countedBefore = await undeclaredObserved();
        const older = await metaHead(ws);
        expect(older?.version).toBe(1);

        const result = await sync();
        expect(result).toEqual({ updated: [ws.workspaceId], failed: [] });

        const head = await metaHead(ws);
        expect(head).toMatchObject({ id: older?.id, version: 2, origin: 'platform' });
        expect(head?.definition.linkTypes.map((linkType) => linkType.name).sort()).toEqual(
          shipped.linkTypes.map((linkType) => linkType.name).sort(),
        );

        const audits = await auditRows(ws, PLATFORM_META_PUBLISHED_AUDIT_ACTION);
        expect(audits).toEqual([
          {
            actor_principal_id: head?.proposedBy,
            resource_id: head?.id,
            acting_through: 'system',
            payload: {
              version: 2,
              added: { objectTypes: [], linkTypes: ['observed'], actionTypes: [] },
            },
          },
        ]);
        const publisher = await inTx(ws, (client) =>
          client.query<{ kind: string; display_name: string }>(
            'select kind, display_name from principals where workspace_id = $1 and id = $2',
            [ws.workspaceId, head?.proposedBy],
          ),
        );
        expect(publisher.rows).toEqual([
          { kind: 'service', display_name: PLATFORM_ONTOLOGY_PRINCIPAL_DISPLAY_NAME },
        ]);

        // The Link written under `warn` before the update is declared now: I-S5-1 stops counting it.
        expect(await undeclaredObserved()).toBe(countedBefore - 1);
      });

      it('after the update: reject writes what a gate observes, and no violation is recorded', async () => {
        const violationsBefore = await auditRows(ws, 'ontology_violation');
        await setEnforcement(ws, 'reject');
        const written = await gateObserves(ws, gateObjectId, 'written');
        expect(written).toHaveLength(1);
        expect(written[0]?.fact).toMatchObject({
          linkType: 'observed',
          epistemicStatus: 'observed',
          sourceObjectId: gateObjectId,
        });
        expect(await auditRows(ws, 'ontology_violation')).toEqual(violationsBefore);
      });

      it("a Worker's write is held to the ontology as before: an undeclared relation, or a declared one the wrong way round, is refused", async () => {
        const containerId = await makeObject(ws, 'Container', { containerId: randomUUID() });
        const hostId = await makeObject(ws, 'Host', { hostname: 'worker-host' });
        const assert = (params: Record<string, unknown>) =>
          dispatchCapability({ pool }, handleCaller(ws), 'assert_fact', params);

        await expect(
          assert({ sourceObjectId: containerId, targetObjectId: hostId, linkType: 'runs_on' }),
        ).resolves.toMatchObject({ linkType: 'runs_on' });
        for (const [params, reason] of [
          [
            { sourceObjectId: containerId, targetObjectId: hostId, linkType: 'frobnicates' },
            'undeclared_link_type',
          ],
          [
            { sourceObjectId: hostId, targetObjectId: containerId, linkType: 'runs_on' },
            'domain_range_violation',
          ],
          // The relation the update declared is a gate's alone.
          [
            { sourceObjectId: hostId, targetObjectId: containerId, linkType: 'observed' },
            'domain_range_violation',
          ],
        ] as const) {
          await expect(assert(params)).rejects.toMatchObject({
            code: 'ontology_violation',
            details: { reason },
          });
        }
      });

      it('a second start publishes nothing', async () => {
        expect(await sync()).toEqual({ updated: [], failed: [] });
        expect((await metaHead(ws))?.version).toBe(2);
        expect(await auditRows(ws, PLATFORM_META_PUBLISHED_AUDIT_ACTION)).toHaveLength(1);
      });

      it('two kernels starting at once publish one version', async () => {
        const raced = await newWorkspace(olderDir);
        const results = await Promise.all([sync(), sync()]);
        expect(results.flatMap((result) => result.failed)).toEqual([]);
        expect(results.flatMap((result) => result.updated)).toEqual([raced.workspaceId]);
        expect((await metaHead(raced))?.version).toBe(2);
      });

      it('a kernel that finds another one part-way through waits, then looks again', async () => {
        const raced = await newWorkspace(olderDir);
        const syncOne = (client: PoolClient) =>
          syncPlatformMetaOntology(client, raced.workspaceId, shipped, async () => raced.ownerId);
        const first = await pool.connect();
        try {
          await first.query('begin');
          expect((await syncOne(first))?.row.version).toBe(2);
          // The first has published and not committed: the second still sees version 1.
          const second = asLogin(raced, syncOne);
          await expect
            .poll(async () => {
              const waiting = await pool.query(
                `select 1 from pg_locks where locktype = 'advisory' and not granted`,
              );
              return waiting.rows.length;
            })
            .toBeGreaterThan(0);
          await first.query('commit');
          expect(await second).toBeNull();
        } finally {
          await first.query('rollback');
          first.release();
        }
        expect((await metaHead(raced))?.version).toBe(2);
      });
    });

    it("the kernel's start runs it before anything it starts, as the kernel's own work", async () => {
      const ws = await newWorkspace(olderDir);
      const background = createBackgroundServices({ pool, kind: 'fake' });
      try {
        await background.start();
        expect((await metaHead(ws))?.version).toBe(2);
        expect(await auditRows(ws, PLATFORM_META_PUBLISHED_AUDIT_ACTION)).toMatchObject([
          { acting_through: 'system' },
        ]);
      } finally {
        background.stop();
      }
    });

    it('a workspace of this release has nothing to update', async () => {
      const ws = await newWorkspace(ONTOLOGY_DIR);
      expect(await sync()).toEqual({ updated: [], failed: [] });
      expect((await metaHead(ws))?.version).toBe(1);
    });

    it('keeps what a workspace added to its platform-meta ontology before that was refused', async () => {
      const ws = await newWorkspace(olderDir);
      const head = await metaHead(ws);
      if (!head) throw new Error('platform-meta was not seeded');
      const own = { name: 'OwnType', description: 'added by the workspace' };
      const reworded = head.definition.objectTypes.map((objectType) =>
        objectType.name === 'Skill' ? { ...objectType, description: 'reworded' } : objectType,
      );
      await inTx(ws, (client) =>
        publishOntologyVersion(client, ws.workspaceId, {
          id: head.id,
          definition: { ...head.definition, objectTypes: [...reworded, own] },
          principalId: ws.ownerId,
          origin: 'human',
        }),
      );

      expect((await sync()).updated).toEqual([ws.workspaceId]);
      const next = await metaHead(ws);
      expect(next?.version).toBe(3);
      expect(next?.definition.objectTypes).toEqual([...reworded, own]);
      expect(next?.definition.linkTypes.map((linkType) => linkType.name)).toContain('observed');
    });

    it('a workspace with no published ontology is left alone; one with an ontology but no platform-meta gets it', async () => {
      const bare = await bareWorkspace();
      const packOnly = await bareWorkspace();
      await inTx(packOnly, (client) =>
        publishOntologyVersion(client, packOnly.workspaceId, {
          definition: {
            objectTypes: [{ name: 'Host', description: 'a machine' }],
            linkTypes: [],
          },
          principalId: packOnly.ownerId,
          origin: 'human',
        }),
      );

      expect((await sync()).updated).toEqual([packOnly.workspaceId]);
      expect(await metaHead(bare)).toBeNull();
      const seeded = await metaHead(packOnly);
      expect(seeded?.version).toBe(1);
      expect(seeded?.definition).toEqual(shipped);
    });

    describe('a workspace that cannot be updated', () => {
      const errors = vi.spyOn(console, 'error');
      beforeEach(() => {
        errors.mockReset();
      });
      afterAll(() => {
        errors.mockRestore();
      });

      it('is logged, rolled back whole, and keeps no other from its update', async () => {
        const stuck = await bareWorkspace();
        // An ontology of its own already owns a platform type's name (I-P1), and no platform-meta.
        await inTx(stuck, (client) =>
          publishOntologyVersion(client, stuck.workspaceId, {
            definition: {
              objectTypes: [{ name: 'Gatekeeper', description: 'its own idea of one' }],
              linkTypes: [],
            },
            principalId: stuck.ownerId,
            origin: 'human',
          }),
        );
        const after = await newWorkspace(olderDir);

        expect(await sync()).toEqual({
          updated: [after.workspaceId],
          failed: [stuck.workspaceId],
        });
        expect(
          errors.mock.calls
            .map(([line]) => JSON.parse(String(line)) as { workspaceId?: string })
            .filter((line) => line.workspaceId === stuck.workspaceId),
        ).toEqual([
          expect.objectContaining({
            level: 'error',
            msg: 'platform ontology: workspace not updated',
            workspaceId: stuck.workspaceId,
            error: expect.stringContaining('Gatekeeper'),
          }),
        ]);
        expect(await metaHead(stuck)).toBeNull();
        const principals = await inTx(stuck, (client) =>
          client.query('select 1 from principals where workspace_id = $1 and display_name = $2', [
            stuck.workspaceId,
            PLATFORM_ONTOLOGY_PRINCIPAL_DISPLAY_NAME,
          ]),
        );
        expect(principals.rows).toHaveLength(0);
      });
    });

    describe('the platform-meta family takes no draft', () => {
      let ws: TestWorkspace;
      let familyId: string;
      let withoutObserved: OntologyDefinition;

      beforeAll(async () => {
        ws = await newWorkspace(ONTOLOGY_DIR);
        const head = await metaHead(ws);
        if (!head) throw new Error('platform-meta was not seeded');
        familyId = head.id;
        withoutObserved = {
          ...head.definition,
          linkTypes: head.definition.linkTypes.filter((linkType) => linkType.name !== 'observed'),
        };
      });

      it('propose_ontology_change with its id is refused and writes nothing; a family of its own is not', async () => {
        await expect(
          dispatchCapability({ pool }, handleCaller(ws), 'propose_ontology_change', {
            id: familyId,
            change: withoutObserved,
          }),
        ).rejects.toBeInstanceOf(OntologyFamilyReservedError);
        const versions = await inTx(ws, (client) =>
          client.query('select 1 from ontology_versions where workspace_id = $1 and id = $2', [
            ws.workspaceId,
            familyId,
          ]),
        );
        expect(versions.rows).toHaveLength(1);

        await expect(
          dispatchCapability({ pool }, handleCaller(ws), 'propose_ontology_change', {
            change: {
              objectTypes: [{ name: 'Rack', description: 'a rack' }],
              linkTypes: [
                { name: 'next_to', domain: 'Rack', range: 'Rack', description: 'a neighbour' },
              ],
            },
          }),
        ).resolves.toMatchObject({ version: 1, status: 'draft' });
      });

      // Postgres reads every one of these as the same uuid.
      const spellings: readonly [string, (id: string) => string][] = [
        ['in upper case', (id) => id.toUpperCase()],
        ['in braces', (id) => `{${id}}`],
        ['without hyphens', (id) => id.replaceAll('-', '')],
      ];

      it.each(spellings)('its id written %s is refused the same way', async (_name, spell) => {
        await expect(
          dispatchCapability({ pool }, handleCaller(ws), 'propose_ontology_change', {
            id: spell(familyId),
            change: withoutObserved,
          }),
        ).rejects.toBeInstanceOf(OntologyFamilyReservedError);
      });

      it('a draft of it proposed before that was refused is not published, however its id is written', async () => {
        await inTx(ws, (client) =>
          client.query(
            `insert into ontology_versions
               (workspace_id, id, version, status, definition, proposed_by, origin, base_version)
             values ($1, $2, 2, 'draft', $3::jsonb, $4, 'agent', 1)`,
            [ws.workspaceId, familyId, JSON.stringify(withoutObserved), ws.ownerId],
          ),
        );
        for (const id of [familyId, ...spellings.map(([, spell]) => spell(familyId))]) {
          await expect(
            dispatchCapability({ pool }, humanCaller(ws), 'publish_ontology_version', {
              id,
              version: 2,
            }),
          ).rejects.toBeInstanceOf(OntologyFamilyReservedError);
        }
        expect((await metaHead(ws))?.version).toBe(1);
      });
    });
  },
);
