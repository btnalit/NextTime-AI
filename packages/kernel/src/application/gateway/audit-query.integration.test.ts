import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Role } from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { runWithActingContext } from '../../substrate/audit/acting-context.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { InvalidCapabilityParamsError, dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/audit-query.integration.test: DB-gated (auto-skip without DATABASE_URL)
 * wire-shape test for S6-A's `audit_query` keyset pagination (docs/console-completion-plan.md
 * §5.5): top-level `limit` / `cursor` → `{items, nextCursor?, truncated?}` in the same shape
 * `platform_audit_query` / `list_action_requests` use, the legacy `filter.limit` still honored,
 * and the registered `resultSchema` satisfied (`KERNEL_VALIDATE_RESULTS=1`). The same-millisecond
 * boundary property itself is proven at the substrate level (substrate/audit/writer.test.ts).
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

interface AuditPage {
  items: { id: string; action: string; createdAt: string }[];
  nextCursor?: string;
  truncated?: true;
}

describe.runIf(DATABASE_URL !== undefined)(
  'S6-A audit_query keyset pagination (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;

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
            'audit-query-test-workspace',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner')`,
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('pages newest-first with limit/cursor → nextCursor, honors the legacy filter.limit, and flags a clamped limit as truncated', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // Three dispatched calls → three `new_chat` audit rows for this actor.
      for (let i = 0; i < 3; i += 1) {
        await dispatchCapability({ pool }, owner, 'new_chat', { title: `audit-${i}` });
      }

      const first = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'new_chat', actorPrincipalId: ownerId },
        limit: 2,
      })) as AuditPage;
      expect(first.items).toHaveLength(2);
      expect(first.items.every((row) => row.action === 'new_chat')).toBe(true);
      expect(typeof first.nextCursor).toBe('string');
      expect(first.truncated).toBeUndefined();
      expect((first.items[0]?.createdAt ?? '') >= (first.items[1]?.createdAt ?? '')).toBe(true);

      const second = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'new_chat', actorPrincipalId: ownerId },
        limit: 2,
        cursor: first.nextCursor,
      })) as AuditPage;
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeUndefined();
      const allIds = [...first.items, ...second.items].map((row) => row.id);
      expect(new Set(allIds).size).toBe(3);

      // Legacy shape: `filter.limit` still paginates when no top-level `limit` is given.
      const legacy = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'new_chat', actorPrincipalId: ownerId, limit: 1 },
      })) as AuditPage;
      expect(legacy.items).toHaveLength(1);
      expect(typeof legacy.nextCursor).toBe('string');

      // Over the ceiling: clamped, reported.
      const huge = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'new_chat', actorPrincipalId: ownerId },
        limit: 5000,
      })) as AuditPage;
      expect(huge.truncated).toBe(true);
      expect(huge.items).toHaveLength(3);
      expect(huge.nextCursor).toBeUndefined();

      // No params at all is still a valid first page (default limit, no cursor).
      const bare = (await dispatchCapability({ pool }, owner, 'audit_query', {})) as AuditPage;
      expect(bare.items.length).toBeGreaterThanOrEqual(3);
    });

    it('legacy 420: a payload reads masked — params by field name, the rest by value — and keeps the kernel’s own fields', async () => {
      const fake = 'abcdefghijklmnopqrstuvwxyz0123'; // synthetic, Handle-shaped
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // A row written before its writer redacted the params copy, with a handler's own text.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        writeAudit(client, {
          workspaceId,
          actorPrincipalId: ownerId,
          action: 'test.legacy_payload',
          payload: {
            params: { name: 'x', apiKey: 'plain-looking-value' },
            before: 'old text',
            after: `call it with Authorization: Bearer ${fake}`,
            redactedValues: 1,
            credentialReview: { suspectedSecretValues: 1, confirmed: true },
          },
        }),
      );
      const page = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'test.legacy_payload' },
      })) as { items: { payload: Record<string, unknown> }[] };
      expect(page.items[0]?.payload).toMatchObject({
        params: { name: 'x', apiKey: '[redacted]' },
        before: 'old text',
        after: 'call it with Authorization: [redacted]',
        redactedValues: 1,
        credentialReview: { suspectedSecretValues: 1, confirmed: true },
      });
    });

    it('legacy 376: a gate address in a row from before the writers cut it reads as the connection rule shows it', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // A `create_connection` copy written before S11 AA3c-1: query parameters the value patterns
      // do not know as credentials, in the params and in the handler's own part.
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        writeAudit(client, {
          workspaceId,
          actorPrincipalId: ownerId,
          action: 'test.legacy_connection_address',
          payload: {
            params: {
              target: 'https://grafana.example.com/d?sig=abcdef0123',
              endpoint: 'https://gate.example.com:8090/?v=1',
              manifestSource: 'https://docs.example.com/openapi.json?X-Amz-Signature=abc123',
            },
            instance: { target: 'ssh://deploy@db-1.example', note: 'kept' },
          },
        }),
      );
      const page = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action: 'test.legacy_connection_address' },
      })) as { items: { payload: Record<string, unknown> }[] };
      expect(page.items[0]?.payload).toEqual({
        params: {
          target: 'https://grafana.example.com/d',
          endpoint: 'https://gate.example.com:8090/',
          manifestSource: 'https://docs.example.com/openapi.json',
        },
        // An address that carries nothing keeps saying where it points.
        instance: { target: 'ssh://deploy@db-1.example', note: 'kept' },
      });
    });

    it('legacy 666: filter.actingThrough keeps only the rows an act came through that way', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const action = 'test.acting_through_filter';
      // One row a Worker Handle wrote, one with no acting context (as before #1028), and a
      // dispatched call of the person's own.
      await runWithActingContext(
        { actingThrough: 'worker_handle', actingSessionId: randomUUID() },
        () =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            writeAudit(client, { workspaceId, actorPrincipalId: ownerId, action }),
          ),
      );
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        writeAudit(client, { workspaceId, actorPrincipalId: ownerId, action }),
      );
      await dispatchCapability({ pool }, owner, 'new_chat', { title: 'acting-through' });
      // An admin agent's act from before #1028: no `acting_through`, its session in the payload.
      const olderAgent = 'test.acting_through_older_agent';
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        writeAudit(client, {
          workspaceId,
          actorPrincipalId: ownerId,
          action: olderAgent,
          payload: { sessionKind: 'admin_agent', sessionId: randomUUID() },
        }),
      );
      // A recorded value decides: the same payload on a row recorded as platform work is not the agent's.
      const recordedSystem = 'test.acting_through_recorded_system';
      await runWithActingContext({ actingThrough: 'system' }, () =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          writeAudit(client, {
            workspaceId,
            actorPrincipalId: ownerId,
            action: recordedSystem,
            payload: { sessionKind: 'admin_agent', sessionId: randomUUID() },
          }),
        ),
      );

      const through = async (actingThrough: string) =>
        (
          (await dispatchCapability({ pool }, owner, 'audit_query', {
            filter: { actingThrough },
            limit: 1000,
          })) as { items: { action: string; actingThrough: string | null }[] }
        ).items;

      const worker = await through('worker_handle');
      expect(worker.map((row) => row.action)).toEqual([action]);
      const person = await through('person');
      expect(person.length).toBeGreaterThan(0);
      expect(person.every((row) => row.actingThrough === 'person')).toBe(true);
      expect(person.some((row) => row.action === 'new_chat')).toBe(true);
      expect(person.some((row) => row.action === action)).toBe(false);
      expect(person.some((row) => row.action === olderAgent)).toBe(false);
      // The admin agent's older act still answers 管理员智能体, as its payload says; no other
      // value takes an unrecorded row.
      const agent = await through('admin_agent_session');
      expect(agent.map((row) => row.action)).toContain(olderAgent);
      expect(agent.some((row) => row.action === action)).toBe(false);
      expect(agent.some((row) => row.action === recordedSystem)).toBe(false);
      expect((await through('worker_handle')).map((row) => row.action)).toEqual([action]);
      // Not one of the values: nothing, never the unfiltered stream.
      expect(await through('somebody')).toEqual([]);
    });

    it('legacy 666: a Worker run’s and a service Handle’s rows name the Worker and the service account', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const serviceId = randomUUID();
      const definitionId = randomUUID();
      const action = 'test.acting_name';
      const { workerSession, serviceSession, memberSession } = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'service', 'operator', 'nightly-sync')`,
            [workspaceId, serviceId],
          );
          await client.query(
            `insert into worker_definitions (workspace_id, id, version, kind, status, definition, proposed_by)
             values ($1, $2, 1, 'worker', 'published', $3, $4),
                    ($1, $2, 2, 'worker', 'published', $5, $4)`,
            [
              workspaceId,
              definitionId,
              JSON.stringify({ name: 'invoice-reader v1' }),
              ownerId,
              JSON.stringify({ name: 'invoice-reader' }),
            ],
          );
          const session = async (principalId: string, kind: string) =>
            (
              await client.query<{ id: string }>(
                `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
                 values ($1, $2, $3, $4, 'active') returning id`,
                [workspaceId, principalId, kind, kind === 'service' ? principalId : ownerId],
              )
            ).rows[0]?.id as string;
          const workerSession = await session(ownerId, 'worker_run');
          const serviceSession = await session(serviceId, 'service');
          const memberSession = await session(ownerId, 'mcp_session');
          const task = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
             values ($1, 'completed', $2, $3, 2) returning id`,
            [workspaceId, ownerId, definitionId],
          );
          await client.query(
            `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
             values ($1, 'terminated', $2, $3, 0, 1)`,
            [workspaceId, task.rows[0]?.id, workerSession],
          );
          return { workerSession, serviceSession, memberSession };
        },
        { skipRoleSwitch: true },
      );
      const entity = randomUUID();
      const write = (
        actingThrough: 'worker_handle' | 'service_handle' | 'member_handle',
        id: string,
      ) =>
        runWithActingContext({ actingThrough, actingSessionId: id }, () =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            writeAudit(client, {
              workspaceId,
              actorPrincipalId: ownerId,
              action,
              resourceType: 'object',
              resourceId: entity,
            }),
          ),
        );
      await write('worker_handle', workerSession);
      await write('service_handle', serviceSession);
      await write('member_handle', memberSession);

      const page = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action },
        limit: 10,
      })) as { items: { actingThrough: string; actingName: string | null }[] };
      const named = Object.fromEntries(
        page.items.map((row) => [row.actingThrough, row.actingName]),
      );
      // The Worker at the version its Task pinned; the service account by its name; a member's own
      // client names no one but the member, who is already the actor.
      expect(named).toEqual({
        worker_handle: 'invoice-reader',
        service_handle: 'nightly-sync',
        member_handle: null,
      });
      // `reconstruct` carries the same rows the same way.
      const rebuilt = (await dispatchCapability({ pool }, owner, 'reconstruct', {
        entityId: entity,
      })) as { auditRecords: { actingThrough: string; actingName: string | null }[] };
      expect(
        Object.fromEntries(rebuilt.auditRecords.map((row) => [row.actingThrough, row.actingName])),
      ).toEqual(named);
    });

    it('legacy 666 (review of #1038): a Task pinned to a draft WorkerDefinition names nothing', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      const definitionId = randomUUID();
      const action = 'test.acting_name_draft';
      const workerSession = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query(
            `insert into worker_definitions (workspace_id, id, version, kind, status, definition, proposed_by)
             values ($1, $2, 1, 'worker', 'draft', $3, $4)`,
            [workspaceId, definitionId, JSON.stringify({ name: 'unpublished-draft' }), ownerId],
          );
          const session = (
            await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, 'worker_run', $2, 'active') returning id`,
              [workspaceId, ownerId],
            )
          ).rows[0]?.id as string;
          const task = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
             values ($1, 'completed', $2, $3, 1) returning id`,
            [workspaceId, ownerId, definitionId],
          );
          await client.query(
            `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
             values ($1, 'terminated', $2, $3, 0, 1)`,
            [workspaceId, task.rows[0]?.id, session],
          );
          return session;
        },
        { skipRoleSwitch: true },
      );
      await runWithActingContext(
        { actingThrough: 'worker_handle', actingSessionId: workerSession },
        () =>
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            writeAudit(client, { workspaceId, actorPrincipalId: ownerId, action }),
          ),
      );
      const page = (await dispatchCapability({ pool }, owner, 'audit_query', {
        filter: { action },
        limit: 10,
      })) as { items: { actingThrough: string; actingName: string | null }[] };
      expect(page.items.map((row) => [row.actingThrough, row.actingName])).toEqual([
        ['worker_handle', null],
      ]);
    });

    it('legacy 669: filter.excludeReads leaves the reads out before paging, a refused read kept', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // One actor of its own, so the page holds only what this test wrote.
      const readerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'reader')`,
            [workspaceId, readerId],
          ),
        { skipRoleSwitch: true },
      );
      const write = (action: string, payload?: Record<string, unknown>) =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          writeAudit(client, {
            workspaceId,
            actorPrincipalId: readerId,
            action,
            ...(payload ? { payload } : {}),
          }),
        );
      // A write, an action the registry does not know (never a read), three reads newest, and a
      // refused read.
      await write('new_chat');
      await write('test.not_in_registry');
      await write('audit_query', { outcome: 'refused' });
      // Review of #1040: only a refusal keeps a read, not any recorded outcome.
      await write('search', { outcome: 'failed' });
      for (let i = 0; i < 3; i += 1) await write('search');

      const page = async (params: Record<string, unknown>) =>
        (await dispatchCapability({ pool }, owner, 'audit_query', params)) as AuditPage;

      const all = await page({ filter: { actorPrincipalId: readerId }, limit: 100 });
      expect(all.items).toHaveLength(7);
      const notExcluded = await page({
        filter: { actorPrincipalId: readerId, excludeReads: false },
        limit: 100,
      });
      expect(notExcluded.items).toHaveLength(7);

      // Two to a page: the first page is two writes, not the three newest reads.
      const first = await page({
        filter: { actorPrincipalId: readerId, excludeReads: true },
        limit: 2,
      });
      expect(first.items).toHaveLength(2);
      expect(typeof first.nextCursor).toBe('string');
      const second = await page({
        filter: { actorPrincipalId: readerId, excludeReads: true },
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeUndefined();
      expect([...first.items, ...second.items].map((row) => row.action).sort()).toEqual([
        'audit_query',
        'new_chat',
        'test.not_in_registry',
      ]);
      // It narrows alongside the other filters.
      const searches = await page({
        filter: { actorPrincipalId: readerId, action: 'search', excludeReads: true },
      });
      expect(searches.items).toEqual([]);
    });

    it('C-021: createdFrom (inclusive) and createdBefore (exclusive) narrow by when a row was recorded, across pages', async () => {
      const owner = humanCaller(workspaceId, ownerId, 'owner');
      // `created_at` is the database's own clock: the rows are written with the instants they need,
      // as the login role. One action of its own, so the pages hold these rows only.
      const action = 'test.time_range';
      const at = [
        '2026-03-06T14:59:59.999999Z',
        '2026-03-06T15:00:00Z',
        '2026-03-06T18:30:00.000500Z',
        '2026-03-07T02:59:59.999999Z',
        '2026-03-07T03:00:00Z',
      ];
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `insert into audit_records (workspace_id, actor_principal_id, action, payload, created_at)
             select $1, $2, $3, jsonb_build_object('n', n), at::timestamptz
               from unnest($4::text[]) with ordinality as rows(at, n)`,
            [workspaceId, ownerId, action, at],
          ),
        { skipRoleSwitch: true },
      );
      const page = async (params: Record<string, unknown>) =>
        (await dispatchCapability({ pool }, owner, 'audit_query', {
          filter: { action },
          ...params,
        })) as { items: { payload: { n: number } }[]; nextCursor?: string };
      const rows = async (params: Record<string, unknown>) =>
        (await page(params)).items.map((row) => row.payload.n);

      // "Last Friday night": 23:00 to 11:00 in a +08:00 zone, given with its offset.
      const night = {
        createdFrom: '2026-03-06T23:00:00+08:00',
        createdBefore: '2026-03-07T11:00:00+08:00',
      };
      expect(await rows(night)).toEqual([4, 3, 2]);
      // The next range starts where this one ends: no row in both, none in neither.
      expect(await rows({ createdFrom: night.createdBefore })).toEqual([5]);
      expect(await rows({ createdBefore: night.createdFrom })).toEqual([1]);
      expect(await rows({})).toEqual([5, 4, 3, 2, 1]);
      expect(
        await rows({ createdFrom: night.createdBefore, createdBefore: night.createdFrom }),
      ).toEqual([]);

      const first = await page({ ...night, limit: 2 });
      expect(first.items.map((row) => row.payload.n)).toEqual([4, 3]);
      const second = await page({ ...night, limit: 2, cursor: first.nextCursor });
      expect(second.items.map((row) => row.payload.n)).toEqual([2]);
      expect(second.nextCursor).toBeUndefined();

      // A time that cannot be read is refused, never dropped (every row would come back).
      // The last two are times by their format that the database does not read.
      for (const unreadable of [
        'yesterday',
        '2026-03-06',
        '2026-03-06T15:00:00',
        '',
        '2026-03-06T15:00:00+16:00',
        '0000-03-06T15:00:00Z',
      ]) {
        for (const key of ['createdFrom', 'createdBefore']) {
          await expect(page({ [key]: unreadable })).rejects.toThrow(InvalidCapabilityParamsError);
        }
      }
      // The widest offsets it does read, and the first year.
      expect(await rows({ createdFrom: '0001-01-01T00:00:00+15:59' })).toHaveLength(5);
      expect(await rows({ createdBefore: '9999-12-31T23:59:59-15:59' })).toHaveLength(5);
    });
  },
);
