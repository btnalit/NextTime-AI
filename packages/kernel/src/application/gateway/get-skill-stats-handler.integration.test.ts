import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Role,
  type SkillDetailWire,
  type SkillStatsWire,
  SkillStatsWireSchema,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/get-skill-stats-handler.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL) — who may call `get_skill_stats` (S11 W1a E2-1, fork 7 = a: builder floor,
 * human channel), and what each version was published on beside its numbers (RS4-2), which only a
 * person is told. How it counts is application/task/skill-stats.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'get_skill_stats capability (S11 W1a E2-1, integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    const principals: Record<'owner' | 'builder' | 'member', string> = {
      owner: randomUUID(),
      builder: randomUUID(),
      member: randomUUID(),
    };
    let skillId: string;

    function humanCaller(role: Role): ResolvedCaller {
      const principalId = principals[role as keyof typeof principals];
      return {
        channel: 'human',
        principal: { workspaceId, id: principalId, kind: 'human', role, displayName: null },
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

    /** A service Principal's API key: the human channel, and no person. */
    function serviceCaller(): ResolvedCaller {
      const caller = humanCaller('owner');
      return caller.channel === 'human'
        ? { ...caller, principal: { ...caller.principal, kind: 'service' } }
        : caller;
    }

    /** The owner's agent, its Handle scoped to the capability — the channel still refuses it. */
    function ownerAgent(): ResolvedCaller {
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: principals.owner,
          scope: { capabilities: ['get_skill_stats'], resources: {} },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      skillId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: principals.owner },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'e2-1-get-skill-stats',
          ]);
          for (const [role, id] of Object.entries(principals)) {
            await client.query(
              "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $3)",
              [workspaceId, id, role],
            );
          }
          await client.query(
            `insert into skills (workspace_id, id, version, status, name, description, markdown,
               proposed_by, published_by, published_at)
             values ($1, $2, 1, 'published', 'restart-web', 'd', '# m', $3, $3, now())`,
            [workspaceId, skillId, principals.builder],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it.each(['owner', 'builder'] as const)('%s reads it', async (role) => {
      const stats = (await dispatchCapability({ pool }, humanCaller(role), 'get_skill_stats', {
        skillId,
      })) as SkillStatsWire;
      expect(stats).toMatchObject({
        skillId,
        name: 'restart-web',
        reviewStreak: 3,
        versions: [{ version: 1, status: 'published', usage: { runs: 0 }, segments: [] }],
        failureGroups: [],
      });
    });

    describe('what each version was published on', () => {
      let evaluated: string;
      /** Version 1 has since been taken out of use. */
      const statusOf = (version: number) => (version === 1 ? 'deprecated' : 'published');
      const evaluation = (verdict: string) => ({ id: randomUUID(), verdict, reason: null });
      /** What the `publish_skill` of each version left, version 1 first; `null`: no record. */
      const published: readonly (readonly [Record<string, unknown> | null, unknown])[] = [
        [
          { acknowledgedFailures: 2, evaluation: evaluation('worse') },
          { evaluation: { verdict: 'worse' } },
        ],
        [null, null],
        [{ acknowledgedFailures: 0, evaluation: null }, { evaluation: null }],
        // A word of a later release, rolled back from.
        [
          { acknowledgedFailures: 0, evaluation: evaluation('splendid') },
          { evaluation: { verdict: null } },
        ],
        // Before evaluations were recorded: its params, and nothing of an evaluation.
        [{}, null],
      ];

      beforeAll(async () => {
        evaluated = randomUUID();
        await withWorkspace(
          pool,
          { workspaceId, principalId: principals.owner },
          async (client) => {
            const write = (version: number, payload: Record<string, unknown>, at: string) =>
              client.query(
                `insert into audit_records (workspace_id, actor_principal_id, action,
                   resource_type, resource_id, payload, created_at)
                 values ($1, $2, 'publish_skill', 'skill', $3, $4, $5)`,
                [
                  workspaceId,
                  principals.owner,
                  evaluated,
                  JSON.stringify({ params: { skillId: evaluated, version }, ...payload }),
                  at,
                ],
              );
            for (const [index, [payload]] of published.entries()) {
              const version = index + 1;
              await client.query(
                `insert into skills (workspace_id, id, version, status, name, description, markdown,
                   proposed_by, published_by, published_at)
                 values ($1, $2, $3, $5, 's', 'd', '# m', $4, $4, now())`,
                [workspaceId, evaluated, version, principals.builder, statusOf(version)],
              );
              if (payload) await write(version, payload, '2026-12-01T00:00:00Z');
            }
            // A call that failed after its commit names the version and adds nothing.
            await write(
              1,
              { afterCommit: true, acknowledgedFailures: 0, evaluation: evaluation('better') },
              '2026-12-02T00:00:00Z',
            );
            await client.query(
              `insert into skills (workspace_id, id, version, status, name, description, markdown,
                 proposed_by)
               values ($1, $2, $3, 'draft', 's', 'd', '# m', $4)`,
              [workspaceId, evaluated, published.length + 1, principals.builder],
            );
          },
          { skipRoleSwitch: true },
        );
      });

      it.each(['owner', 'builder'] as const)(
        'tells the %s the verdict alone, as `get_skill` reads it',
        async (role) => {
          const stats = SkillStatsWireSchema.parse(
            await dispatchCapability({ pool }, humanCaller(role), 'get_skill_stats', {
              skillId: evaluated,
            }),
          );
          const byVersion = new Map(
            stats.versions.map((row) => [row.version, row.publishEvidence] as const),
          );
          expect([...byVersion].sort(([a], [b]) => a - b)).toEqual([
            ...published.map(([, shown], index) => [index + 1, shown]),
            [published.length + 1, null],
          ]);
          // `get_skill` no longer reads a version taken out of use.
          for (const [version, verdict] of [...byVersion].filter(([version]) => version !== 1)) {
            const { publishEvidence: full } = (await dispatchCapability(
              { pool },
              humanCaller(role),
              'get_skill',
              { skillId: evaluated, version },
            )) as SkillDetailWire;
            expect(verdict).toEqual(
              full ? { evaluation: full.evaluation && { verdict: full.evaluation.verdict } } : null,
            );
          }
        },
      );

      it('is not told to a service Principal', async () => {
        const stats = (await dispatchCapability({ pool }, serviceCaller(), 'get_skill_stats', {
          skillId: evaluated,
        })) as SkillStatsWire;
        expect(stats.versions).toHaveLength(published.length + 1);
        for (const row of stats.versions) expect(row).not.toHaveProperty('publishEvidence');
      });
    });

    it('is null for an unknown Skill', async () => {
      expect(
        await dispatchCapability({ pool }, humanCaller('builder'), 'get_skill_stats', {
          skillId: randomUUID(),
        }),
      ).toBeNull();
    });

    it('a member and an agent cannot read it', async () => {
      await expect(
        dispatchCapability({ pool }, humanCaller('member'), 'get_skill_stats', { skillId }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        dispatchCapability({ pool }, ownerAgent(), 'get_skill_stats', { skillId }),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  },
);
