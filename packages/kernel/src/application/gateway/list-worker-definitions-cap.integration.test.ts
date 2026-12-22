import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Role, getCapability } from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { DEFAULT_QUOTA_VALUES } from '../task/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for legacy 1141:
 * `list_worker_definitions` gives the workspace's cap on a declared token budget
 * (`task.max_token_budget`) beside its rows, so a builder — who writes the definitions and cannot
 * read `list_quotas` — sees the cap on what it declares. Only that one quota, and only the reading
 * workspace's.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

function humanCaller(workspaceId: string, principalId: string, role: Role): ResolvedCaller {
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

describe.runIf(DATABASE_URL !== undefined)(
  'list_worker_definitions maxTokenBudget — legacy 1141 (integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const ownerId = randomUUID();
    const otherOwnerId = randomUUID();
    const builderId = randomUUID();
    const memberId = randomUUID();

    const owner = () => humanCaller(workspaceId, ownerId, 'owner');
    const otherOwner = () => humanCaller(otherWorkspaceId, otherOwnerId, 'owner');
    const builder = () => humanCaller(workspaceId, builderId, 'builder');
    const member = () => humanCaller(workspaceId, memberId, 'member');
    const call = (caller: ResolvedCaller, name: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, caller, name, params);
    const resultSchema = getCapability('list_worker_definitions')?.resultSchema;
    const capOf = async (caller: ResolvedCaller) => {
      const raw = await call(caller, 'list_worker_definitions', {});
      // Before the parse, which would drop another quota put beside this one.
      expect(Object.keys(raw as object).sort()).toEqual(['items', 'maxTokenBudget']);
      const result = resultSchema?.parse(raw) as { maxTokenBudget: number | null };
      return result.maxTokenBudget;
    };

    async function seedWorkspace(id: string, ownerOf: string, others: [string, Role][]) {
      await withWorkspace(
        pool,
        { workspaceId: id, principalId: ownerOf },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            id,
            `l1141-${id.slice(0, 8)}`,
          ]);
          for (const [principalId, role] of [[ownerOf, 'owner'] as [string, Role], ...others]) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'human', $3, $4)`,
              [id, principalId, role, `${role}-${principalId.slice(0, 8)}`],
            );
          }
        },
        { skipRoleSwitch: true },
      );
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await seedWorkspace(workspaceId, ownerId, [
        [builderId, 'builder'],
        [memberId, 'member'],
      ]);
      await seedWorkspace(otherWorkspaceId, otherOwnerId, []);
    });

    afterAll(async () => {
      await pool.end();
    });

    it('gives the default cap to every member who lists definitions, a builder that cannot read list_quotas included', async () => {
      await expect(call(builder(), 'list_quotas', {})).rejects.toThrow(ForbiddenError);
      for (const caller of [builder(), member(), owner()]) {
        expect(await capOf(caller)).toBe(DEFAULT_QUOTA_VALUES['task.max_token_budget']);
      }
    });

    it('follows set_quota: a set cap, then no cap', async () => {
      await call(owner(), 'set_quota', { key: 'task.max_token_budget', value: 5_000_000 });
      expect(await capOf(builder())).toBe(5_000_000);
      await call(owner(), 'set_quota', { key: 'task.max_token_budget', value: null });
      expect(await capOf(builder())).toBeNull();
    });

    it("is the reading workspace's own cap, never another workspace's", async () => {
      await call(owner(), 'set_quota', { key: 'task.max_token_budget', value: 4_000_000 });
      await call(otherOwner(), 'set_quota', { key: 'task.max_token_budget', value: 3_000_000 });
      expect(await capOf(builder())).toBe(4_000_000);
      expect(await capOf(otherOwner())).toBe(3_000_000);
    });
  },
);
