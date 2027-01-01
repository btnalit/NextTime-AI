import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_WITHHELD_VALUE,
  type CapabilityScope,
  MAX_WORKER_RUN_TOOL_CALL_RECORDS,
  ReportToolCallsParamsSchema,
  type ReportedToolCall,
  type Role,
  type ToolCallMessageContent,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type FieldPath,
  probe,
  probesFor,
  textFields,
  withField,
} from '../chat/text-field-probes.js';
import {
  TOOL_CALL_ARGS_PREVIEW_CHARS,
  TOOL_CALL_RESULT_PREVIEW_CHARS,
} from '../chat/tool-call-record.js';
import { storeWorkerToolCalls } from '../task/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/worker-tool-calls.integration.test (legacy 155): DB-gated (auto-skip without
 * DATABASE_URL) coverage of a Worker's tool-call records — `report_tool_calls` (a WorkerRun's
 * Handle writes its own run's records, redacted, the first record of an id kept, at most 200) and
 * `get_task_tool_calls` (read back as `get_task` is: the owner, the requester; anyone else gets the
 * 404 an unknown Task gets). Tasks / WorkerRuns / sessions are seeded directly under the admin login
 * role (no Worker runtime here), as task-operation-visibility.integration.test.ts does.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Synthetic values only: one a value pattern finds (a GitHub token's shape), one only its field
 *  name gives away. */
const FAKE_TOKEN = `ghp_${'F'.repeat(36)}`;
const FAKE_PASSWORD = 'FAKE-plain-word-7531';

const WORKER_SCOPE: CapabilityScope = {
  capabilities: ['get_task', 'report_task_result', 'report_tool_calls'],
  resources: {},
};

interface TaskToolCallsPage {
  readonly taskId: string;
  readonly items: readonly {
    readonly workerRunId: string;
    readonly sequence: number;
    readonly reportedAt: string;
    readonly content: ToolCallMessageContent;
  }[];
  readonly nextCursor?: string;
}

interface Counts {
  readonly workerRunId: string;
  readonly stored: number;
  readonly alreadyStored: number;
  readonly overLimit: number;
}

function call(toolCallId: string, extra: Partial<ReportedToolCall> = {}): ReportedToolCall {
  return {
    toolCallId,
    name: 'bash',
    outcome: 'done',
    args: { command: 'uptime' },
    result: { content: [{ type: 'text', text: 'up 3 days' }] },
    startedAt: '2026-11-20T08:00:00.000Z',
    endedAt: '2026-11-20T08:00:01.000Z',
    ...extra,
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'legacy 155 — a Worker run’s tool calls are recorded and read back (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let builderId: string;
    let requesterId: string;
    let otherMemberId: string;

    function humanCaller(principalId: string, role: Role): ResolvedCaller {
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

    function handleCaller(obo: string, sid: string, scope = WORKER_SCOPE): ResolvedCaller {
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: { ws: workspaceId, sid, obo, scope, jti: randomUUID(), iat: now, exp: now + 600 },
      };
    }

    async function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    async function insertPrincipal(role: Role, name: string): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, name],
        ),
      );
      return id;
    }

    /** One WorkerRun of `taskId`, its `worker_run` session acting for `onBehalfOf`. */
    async function seedRun(
      taskId: string,
      onBehalfOf: string,
      options: { readonly status?: string; readonly startedAt?: Date; readonly id?: string } = {},
    ): Promise<{ sessionId: string; workerRunId: string }> {
      return admin(async (client) => {
        const session = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'worker_run', $2, 'active') returning id`,
          [workspaceId, onBehalfOf],
        );
        const sessionId = session.rows[0]?.id as string;
        const run = await client.query<{ id: string }>(
          `insert into worker_runs (id, workspace_id, status, task_id, session_id, started_at)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [
            options.id ?? randomUUID(),
            workspaceId,
            options.status ?? 'running',
            taskId,
            sessionId,
            options.startedAt ?? new Date(),
          ],
        );
        return { sessionId, workerRunId: run.rows[0]?.id as string };
      });
    }

    /** A running Task on behalf of `onBehalfOf` with one running WorkerRun. */
    async function seedTask(
      onBehalfOf: string,
      runId?: string,
    ): Promise<{ taskId: string; sessionId: string; workerRunId: string }> {
      const taskId = await admin(async (client) => {
        const task = await client.query<{ id: string }>(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                              worker_definition_version, input)
           values ($1, 'running', $2, $3, 1, '{}'::jsonb) returning id`,
          [workspaceId, onBehalfOf, randomUUID()],
        );
        return task.rows[0]?.id as string;
      });
      return { taskId, ...(await seedRun(taskId, onBehalfOf, runId ? { id: runId } : {})) };
    }

    function report(caller: ResolvedCaller, calls: readonly ReportedToolCall[]): Promise<Counts> {
      return dispatchCapability({ pool }, caller, 'report_tool_calls', {
        calls,
      }) as Promise<Counts>;
    }

    function read(
      caller: ResolvedCaller,
      params: { taskId: string; limit?: number; cursor?: string },
    ): Promise<TaskToolCallsPage> {
      return dispatchCapability(
        { pool },
        caller,
        'get_task_tool_calls',
        params,
      ) as Promise<TaskToolCallsPage>;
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
            'worker-tool-calls-test-workspace',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner')`,
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      builderId = await insertPrincipal('builder', 'builder');
      requesterId = await insertPrincipal('member', 'requester');
      otherMemberId = await insertPrincipal('member', 'other-member');
    });

    afterAll(async () => {
      await pool.end();
    });

    it("records the run's calls, redacted as a chat Turn's, and reads them back in order", async () => {
      const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
      const worker = handleCaller(requesterId, sessionId);

      const counts = await report(worker, [
        call('call-1', {
          args: {
            command: `curl -H 'token: ${FAKE_TOKEN}' https://example.invalid/`,
            password: FAKE_PASSWORD,
          },
          // The result repeats the hidden argument: hidden there too (legacy 185).
          result: { content: [{ type: 'text', text: `login as admin:${FAKE_PASSWORD} ok` }] },
        }),
        call('call-2', {
          outcome: 'failed',
          result: { content: [{ type: 'text', text: 'exit 1' }] },
        }),
        // An unfinished call keeps no result, whatever was sent.
        call('call-3', {
          outcome: 'not_finished',
          result: { content: [{ type: 'text', text: 'x' }] },
          endedAt: null,
        }),
      ]);
      expect(counts).toEqual({ workerRunId, stored: 3, alreadyStored: 0, overLimit: 0 });

      const page = await read(humanCaller(requesterId, 'member'), { taskId });
      expect(page.taskId).toBe(taskId);
      expect(page.nextCursor).toBeUndefined();
      expect(
        page.items.map((item) => [item.workerRunId, item.sequence, item.content.toolCallId]),
      ).toEqual([
        [workerRunId, 1, 'call-1'],
        [workerRunId, 2, 'call-2'],
        [workerRunId, 3, 'call-3'],
      ]);
      const [first, second, third] = page.items.map((item) => item.content);
      expect(first).toMatchObject({ kind: 'tool_call', name: 'bash', outcome: 'done' });
      expect(first?.args?.text).not.toContain(FAKE_TOKEN);
      expect(first?.args?.text).not.toContain(FAKE_PASSWORD);
      expect(first?.args?.text).toContain('[redacted]');
      expect(first?.result?.text).toBe('login as admin:[redacted] ok');
      expect(first?.redactedValues).toBeGreaterThanOrEqual(3);
      expect(first?.startedAt).toBe('2026-11-20T08:00:00.000Z');
      expect(second?.outcome).toBe('failed');
      expect(third).toMatchObject({ outcome: 'not_finished', endedAt: null });
      expect(third?.result).toBeUndefined();
      expect(JSON.stringify(page)).not.toContain(FAKE_TOKEN);
      expect(JSON.stringify(page)).not.toContain(FAKE_PASSWORD);
    });

    it('keeps the first record of a call id: a second report of it stores nothing', async () => {
      const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
      const worker = handleCaller(requesterId, sessionId);

      await report(worker, [call('call-1', { args: { command: 'first' } })]);
      const again = await report(worker, [
        call('call-1', { args: { command: 'second' } }),
        call('call-2'),
        // Twice in one report: the first is kept.
        call('call-2', { args: { command: 'third' } }),
      ]);
      expect(again).toEqual({ workerRunId, stored: 1, alreadyStored: 2, overLimit: 0 });

      const page = await read(humanCaller(ownerId, 'owner'), { taskId });
      expect(page.items.map((item) => [item.sequence, item.content.args?.text])).toEqual([
        [1, '{"command":"first"}'],
        [2, '{"command":"uptime"}'],
      ]);
    });

    it(`keeps at most ${MAX_WORKER_RUN_TOOL_CALL_RECORDS} records for a run and counts the rest`, async () => {
      const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
      const worker = handleCaller(requesterId, sessionId);
      for (let batch = 0; batch < MAX_WORKER_RUN_TOOL_CALL_RECORDS / 50; batch += 1) {
        const counts = await report(
          worker,
          Array.from({ length: 50 }, (_, i) => call(`call-${batch * 50 + i}`)),
        );
        expect(counts.stored).toBe(50);
      }
      const over = await report(worker, [call('call-0'), call('one-more'), call('and-another')]);
      expect(over).toEqual({ workerRunId, stored: 0, alreadyStored: 1, overLimit: 2 });

      const sequences = await admin(async (client) => {
        const result = await client.query<{ max: number; count: number }>(
          `select max(sequence)::int as max, count(*)::int as count from worker_run_tool_calls
            where workspace_id = $1 and worker_run_id = $2`,
          [workspaceId, workerRunId],
        );
        return result.rows[0];
      });
      expect(sequences).toEqual({
        max: MAX_WORKER_RUN_TOOL_CALL_RECORDS,
        count: MAX_WORKER_RUN_TOOL_CALL_RECORDS,
      });
      const firstPage = await read(humanCaller(requesterId, 'member'), { taskId });
      expect(firstPage.items).toHaveLength(100);
    });

    it('stores U+0000 and half a surrogate pair visibly instead of refusing calls already made', async () => {
      const { taskId, sessionId } = await seedTask(requesterId);
      await report(handleCaller(requesterId, sessionId), [
        call('call\u0000nul', { args: { command: 'printf a\u0000b' }, name: 'half\ud83d' }),
      ]);
      const page = await read(humanCaller(requesterId, 'member'), { taskId });
      const content = page.items[0]?.content;
      expect(content?.toolCallId).toBe('call\\u{0}nul');
      expect(content?.name).toBe('half�');
      // The arguments' text is JSON: U+0000 in it is already written `\u0000`.
      expect(content?.args?.text).toBe('{"command":"printf a\\u0000b"}');
    });

    it('is refused to any session that is no running WorkerRun’s, and changes nothing', async () => {
      const { taskId, sessionId } = await seedTask(requesterId);
      // An entry agent's Handle holds the name too (its ceiling, for the Workers it starts).
      await expect(
        report(handleCaller(requesterId, randomUUID()), [call('call-1')]),
      ).rejects.toMatchObject({ name: 'ForbiddenError' });

      // A run that has ended keeps what it has.
      const ended = await seedRun(taskId, requesterId, { status: 'terminated' });
      await expect(
        report(handleCaller(requesterId, ended.sessionId), [call('call-1')]),
      ).rejects.toMatchObject({ name: 'ForbiddenError' });

      // A Handle without the capability is refused at the door.
      await expect(
        report(
          handleCaller(requesterId, sessionId, { capabilities: ['get_task'], resources: {} }),
          [call('call-1')],
        ),
      ).rejects.toMatchObject({ name: 'ForbiddenError' });
      expect((await read(humanCaller(ownerId, 'owner'), { taskId })).items).toEqual([]);
    });

    it('audits each report without the calls: the run, the counts and what was redacted', async () => {
      const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
      await report(handleCaller(requesterId, sessionId), [
        call('call-1\u0000', { args: { password: FAKE_PASSWORD } }),
      ]);
      const rows = await admin(async (client) => {
        const result = await client.query<{
          actor_principal_id: string;
          resource_type: string;
          resource_id: string;
          payload: Record<string, unknown>;
        }>(
          `select actor_principal_id, resource_type, resource_id, payload from audit_records
            where workspace_id = $1 and action = 'report_tool_calls' and payload->>'workerRunId' = $2`,
          [workspaceId, workerRunId],
        );
        return result.rows;
      });
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row?.actor_principal_id).toBe(requesterId);
      expect(row?.resource_type).toBe('task');
      expect(row?.resource_id).toBe(taskId);
      expect(row?.payload).toMatchObject({
        workerRunId,
        callCount: 1,
        stored: 1,
        alreadyStored: 0,
        overLimit: 0,
        recordRedactedValues: 1,
        recordUnstorableEscaped: 1,
        params: { calls: AUDIT_WITHHELD_VALUE },
        withheldParams: ['calls'],
      });
      expect(JSON.stringify(row?.payload)).not.toContain('bash');
      expect(JSON.stringify(row?.payload)).not.toContain(FAKE_PASSWORD);
    });

    it('is read by whoever may read the Task; anyone else gets the 404 an unknown Task gets', async () => {
      const { taskId, sessionId } = await seedTask(requesterId);
      await report(handleCaller(requesterId, sessionId), [call('call-1')]);

      expect((await read(humanCaller(ownerId, 'owner'), { taskId })).items).toHaveLength(1);
      expect((await read(humanCaller(requesterId, 'member'), { taskId })).items).toHaveLength(1);
      for (const caller of [
        humanCaller(otherMemberId, 'member'),
        // A builder is not a reviewer of Tasks: only the owner overrides (D-21).
        humanCaller(builderId, 'builder'),
      ]) {
        await expect(read(caller, { taskId })).rejects.toMatchObject({ name: 'TaskNotFoundError' });
      }
      await expect(
        read(humanCaller(ownerId, 'owner'), { taskId: randomUUID() }),
      ).rejects.toMatchObject({ name: 'TaskNotFoundError' });
      // People only: an agent's Handle never holds it.
      await expect(
        dispatchCapability(
          { pool },
          handleCaller(requesterId, sessionId, {
            capabilities: ['get_task_tool_calls'],
            resources: {},
          }),
          'get_task_tool_calls',
          { taskId },
        ),
      ).rejects.toMatchObject({ name: 'ForbiddenError' });
    });

    it('pages through every run of the Task, the runs in the order they started', async () => {
      // The run started first has the larger id, so only the start times give this order.
      const { taskId, sessionId, workerRunId } = await seedTask(
        requesterId,
        `ffffffff${randomUUID().slice(8)}`,
      );
      // A retry's run, started after the first.
      const retry = await seedRun(taskId, requesterId, {
        startedAt: new Date(Date.now() + 60_000),
        id: `00000000${randomUUID().slice(8)}`,
      });
      await report(handleCaller(requesterId, retry.sessionId), [call('r-1'), call('r-2')]);
      await report(handleCaller(requesterId, sessionId), [call('a-1'), call('a-2'), call('a-3')]);

      const reader = humanCaller(requesterId, 'member');
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await read(reader, { taskId, limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(
          ...page.items.map(
            (item) => `${item.workerRunId === workerRunId ? 'a' : 'r'}:${item.sequence}`,
          ),
        );
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      expect(seen).toEqual(['a:1', 'a:2', 'a:3', 'r:1', 'r:2']);
      expect(pages).toBe(3);

      // A cursor the kernel did not make reads from the first record, and so does a well-formed
      // one whose run is another Task's or no run at all.
      const elsewhere = await seedTask(requesterId);
      for (const cursor of [
        'not-a-cursor',
        Buffer.from(`${elsewhere.workerRunId}|1`, 'utf8').toString('base64url'),
        Buffer.from(`${randomUUID()}|1`, 'utf8').toString('base64url'),
      ]) {
        const fromStart = await read(reader, { taskId, limit: 1, cursor });
        expect(fromStart.items[0]?.content.toolCallId).toBe('a-1');
      }
    });

    it('numbers overlapping reports of one run one after the other', async () => {
      const { sessionId, workerRunId } = await seedTask(requesterId);
      const held = (toolCallId: string) =>
        ({ kind: 'tool_call', toolCallId, text: toolCallId }) as unknown as ToolCallMessageContent;
      let stored!: () => void;
      const firstStored = new Promise<void>((resolve) => {
        stored = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      // One report holds its transaction open after storing; a second starts meanwhile.
      const first = withWorkspace(
        pool,
        { workspaceId, principalId: requesterId },
        async (client) => {
          const counts = await storeWorkerToolCalls(client, workspaceId, workerRunId, [
            held('first-1'),
            held('first-2'),
          ]);
          stored();
          await released;
          return counts;
        },
      );
      await firstStored;
      const second = report(handleCaller(requesterId, sessionId), [
        call('second-1'),
        call('second-2'),
      ]);
      // The second waits on a lock until the first commits.
      let waiting = false;
      for (let tries = 0; tries < 100 && !waiting; tries += 1) {
        const seen = await pool.query<{ count: string }>(
          `select count(*)::text as count from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        );
        waiting = Number(seen.rows[0]?.count) > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      release();
      expect(await first).toEqual({ stored: 2, alreadyStored: 0, overLimit: 0 });
      expect(await second).toMatchObject({ stored: 2, alreadyStored: 0, overLimit: 0 });

      const rows = await admin((client) =>
        client.query<{ tool_call_id: string; sequence: number }>(
          `select tool_call_id, sequence from worker_run_tool_calls
            where worker_run_id = $1 order by sequence`,
          [workerRunId],
        ),
      );
      expect(rows.rows.map((row) => `${row.tool_call_id}:${row.sequence}`)).toEqual([
        'first-1:1',
        'first-2:2',
        'second-1:3',
        'second-2:4',
      ]);
    });

    it('is written once: the application role may not change or remove a record', async () => {
      const { sessionId, workerRunId } = await seedTask(requesterId);
      await report(handleCaller(requesterId, sessionId), [call('call-1')]);
      for (const statement of [
        `update worker_run_tool_calls set content = '{}'::jsonb where worker_run_id = '${workerRunId}'`,
        `delete from worker_run_tool_calls where worker_run_id = '${workerRunId}'`,
      ]) {
        await expect(
          withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
            client.query(statement),
          ),
        ).rejects.toThrow(/permission denied/);
      }
    });

    describe('which loaded Skills the run read (legacy 1238)', () => {
      const TEXT = `# Triage\n\n${'Look at the restart count before anything else. '.repeat(8)}`;
      const file = (name: string) => `/opt/nexttime/platform/skills/${name}/SKILL.md`;
      const textResult = (text: string) => ({ content: [{ type: 'text', text }] });

      /** Loads one published Skill per name into the run; its text names it. */
      async function load(workerRunId: string, names: readonly string[]): Promise<void> {
        await admin(async (client) => {
          await client.query(
            'update worker_runs set skills_recorded = true where workspace_id = $1 and id = $2',
            [workspaceId, workerRunId],
          );
          for (const name of names) {
            const skillId = randomUUID();
            await client.query(
              `insert into skills (workspace_id, id, version, status, name, description, markdown,
                 proposed_by)
               values ($1, $2, 1, 'published', $3, 'd', $4, $5)`,
              [workspaceId, skillId, name, `${name}: ${TEXT}`, ownerId],
            );
            await client.query(
              `insert into worker_run_skills (workspace_id, worker_run_id, skill_id, skill_version)
               values ($1, $2, $3, 1)`,
              [workspaceId, workerRunId, skillId],
            );
          }
        });
      }

      const reach = async (taskId: string): Promise<Record<string, string>> => {
        const task = (await dispatchCapability(
          { pool },
          humanCaller(ownerId, 'owner'),
          'get_task',
          { taskId },
        )) as { workerRuns: { skills: { name: string; text: string }[] }[] };
        return Object.fromEntries(
          (task.workerRuns[0]?.skills ?? []).map((skill) => [skill.name, skill.text]),
        );
      };

      const end = (workerRunId: string) =>
        admin((client) =>
          client.query(
            `update worker_runs set status = 'terminated', terminated_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, workerRunId],
          ),
        );

      it('a Skill is read when a finished call showed its text; the others are unknown until the run ends, then not read', async () => {
        const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
        const worker = handleCaller(requesterId, sessionId);
        await load(workerRunId, ['opened', 'printed', 'exited', 'named', 'missing', 'unfinished']);

        await report(worker, [
          call('r1', { name: 'read', args: { path: file('opened'), limit: 5 } }),
          call('r2', {
            args: { command: 'cd /opt/nexttime/platform/skills/printed && cat SKILL.md' },
            result: textResult(`---\nname: printed\n---\n\nprinted: ${TEXT}`),
          }),
          call('r3', {
            args: { command: `ls -l ${file('named')}` },
            result: textResult(`-rw-r--r-- 1 root root 900 ${file('named')}`),
          }),
          call('r4', {
            name: 'read',
            args: { path: file('missing') },
            outcome: 'failed',
            result: textResult('ENOENT'),
          }),
          call('r5', {
            name: 'read',
            args: { path: file('unfinished') },
            outcome: 'not_finished',
            result: undefined,
          }),
          // The command after `cat` failed the call; its answer still holds what `cat` printed.
          call('r7', {
            args: { command: `cat ${file('exited')}; ls /no/such/place` },
            outcome: 'failed',
            result: textResult(`exited: ${TEXT}\n\nCommand exited with code 2`),
          }),
        ]);
        expect(await reach(taskId)).toEqual({
          opened: 'read',
          printed: 'read',
          exited: 'read',
          named: 'unknown',
          missing: 'unknown',
          unfinished: 'unknown',
        });

        // A second report naming one already read changes nothing; the run then ends.
        await report(worker, [call('r6', { name: 'read', args: { path: file('opened') } })]);
        const kept = await admin((client) =>
          client.query<{ tool_call_id: string }>(
            'select tool_call_id from worker_run_skill_reads where worker_run_id = $1 order by 1',
            [workerRunId],
          ),
        );
        expect(kept.rows.map((row) => row.tool_call_id)).toEqual(['r1', 'r2', 'r7']);
        await end(workerRunId);
        expect(await reach(taskId)).toEqual({
          opened: 'read',
          printed: 'read',
          exited: 'read',
          named: 'not_read',
          missing: 'not_read',
          unfinished: 'not_read',
        });
      });

      it('a run that reported no call, or as many as it keeps, is unknown', async () => {
        const silent = await seedTask(requesterId);
        await load(silent.workerRunId, ['silent']);
        await end(silent.workerRunId);
        expect(await reach(silent.taskId)).toEqual({ silent: 'unknown' });

        const full = await seedTask(requesterId);
        await load(full.workerRunId, ['full', 'late']);
        const worker = handleCaller(requesterId, full.sessionId);
        for (let start = 0; start < MAX_WORKER_RUN_TOOL_CALL_RECORDS; start += 50) {
          await report(
            worker,
            Array.from({ length: 50 }, (_, index) => call(`c${start + index}`)),
          );
        }
        // Past the bound no record is kept, yet the read happened and is.
        const late = await report(worker, [
          call('late', { name: 'read', args: { path: file('late') } }),
        ]);
        expect(late.overLimit).toBe(1);
        await end(full.workerRunId);
        expect(await reach(full.taskId)).toEqual({ full: 'unknown', late: 'read' });
      });

      it('the runs recorded before it are filled in from their calls, by the file they name', async () => {
        const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
        await load(workerRunId, ['old-read', 'old-cat', 'old-failed', 'old']);
        await report(handleCaller(requesterId, sessionId), [
          call('o1', { name: 'read', args: { path: file('old-read') } }),
          call('o2', { args: { command: `cat ${file('old-cat')}` } }),
          call('o3', { name: 'read', args: { path: file('old-failed') }, outcome: 'failed' }),
        ]);
        await end(workerRunId);
        const migration = readFileSync(
          path.join(MIGRATIONS_DIR, 'worker/0016_worker_run_skill_reads.sql'),
          'utf8',
        );
        await admin(async (client) => {
          await client.query('delete from worker_run_skill_reads where worker_run_id = $1', [
            workerRunId,
          ]);
          await client.query(migration);
        });
        expect(await reach(taskId)).toEqual({
          'old-read': 'read',
          'old-cat': 'read',
          'old-failed': 'not_read',
          old: 'not_read',
        });
      });

      it('a read is recorded whatever the call’s id is, and only for the Skill whose file it is', async () => {
        const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
        const worker = handleCaller(requesterId, sessionId);
        await load(workerRunId, ['taken', 'escaped', 'triage']);
        // The Worker's shell holds the same Handle: an id it reported first hides no later read.
        await report(worker, [call('t1')]);
        await report(worker, [
          call('t1', { name: 'read', args: { path: file('taken') } }),
          call('t\u0000', { name: 'read', args: { path: file('escaped') } }),
          call('t2', { name: 'read', args: { path: file('my-triage') } }),
        ]);
        expect(await reach(taskId)).toEqual({ taken: 'read', escaped: 'read', triage: 'unknown' });
      });

      it('a read names the call as its record does', async () => {
        const { taskId, sessionId, workerRunId } = await seedTask(requesterId);
        await load(workerRunId, ['hidden-id']);
        await report(handleCaller(requesterId, sessionId), [
          call(`call ${FAKE_TOKEN}`, { name: 'read', args: { path: file('hidden-id') } }),
        ]);
        expect(await reach(taskId)).toEqual({ 'hidden-id': 'read' });
        const named = await admin((client) =>
          client.query<{ read_id: string; record_id: string }>(
            `select s.tool_call_id as read_id, c.tool_call_id as record_id
               from worker_run_skill_reads s
               join worker_run_tool_calls c using (workspace_id, worker_run_id)
              where s.workspace_id = $1 and s.worker_run_id = $2`,
            [workspaceId, workerRunId],
          ),
        );
        expect(named.rows).toEqual([
          { read_id: named.rows[0]?.record_id, record_id: expect.stringMatching(/^redacted-/) },
        ]);
      });

      it('get_task says which Skill had no room in the prompt', async () => {
        const { taskId, workerRunId } = await seedTask(requesterId);
        await load(workerRunId, ['fitted', 'too-long']);
        await admin((client) =>
          client.query(
            `update worker_run_skills w
                set prompt_placement = case s.name when 'too-long' then 'over_limit' else 'in_prompt' end
               from skills s
              where s.workspace_id = w.workspace_id and s.id = w.skill_id and w.worker_run_id = $1`,
            [workerRunId],
          ),
        );
        const task = (await dispatchCapability(
          { pool },
          humanCaller(ownerId, 'owner'),
          'get_task',
          { taskId },
        )) as { workerRuns: { skills: { name: string; overPromptLimit: boolean }[] }[] };
        expect(
          task.workerRuns[0]?.skills.map((skill) => [skill.name, skill.overPromptLimit]),
        ).toEqual([
          ['fitted', false],
          ['too-long', true],
        ]);
      });

      it('is written once, and another workspace’s to neither read nor write', async () => {
        const { sessionId, workerRunId } = await seedTask(requesterId);
        await load(workerRunId, ['kept', 'unread']);
        await report(handleCaller(requesterId, sessionId), [
          call('k1', { name: 'read', args: { path: file('kept') } }),
        ]);
        const as = (inWorkspace: string, statement: string) =>
          withWorkspace(pool, { workspaceId: inWorkspace, principalId: ownerId }, (client) =>
            client.query(statement),
          );
        const mine = `where worker_run_id = '${workerRunId}'`;
        for (const statement of [
          `update worker_run_skill_reads set tool_call_id = 'x' ${mine}`,
          `delete from worker_run_skill_reads ${mine}`,
        ]) {
          await expect(as(workspaceId, statement)).rejects.toThrow(/permission denied/);
        }
        const other = randomUUID();
        const seen = await as(other, `select 1 from worker_run_skill_reads ${mine}`);
        expect(seen.rowCount).toBe(0);
        const unread = await admin((client) =>
          client.query<{ id: string }>(`select id from skills where name = 'unread'`),
        );
        await expect(
          as(
            other,
            `insert into worker_run_skill_reads (workspace_id, worker_run_id, skill_id, tool_call_id)
             values ('${workspaceId}', '${workerRunId}', '${unread.rows[0]?.id}', 'planted')`,
          ),
        ).rejects.toThrow(/row-level security/);
      });
    });

    describe('legacy 1239 — every field of a report, in turn', () => {
      const CONSOLE = ['debug', 'info', 'log', 'warn', 'error'] as const;
      // In every probe of this file's run, so a row of another run is never taken for one.
      const TAG = randomUUID().replaceAll('-', '').slice(0, 12);

      afterEach(() => {
        vi.restoreAllMocks();
      });

      /** The tables of this workspace with a row that holds the tag anywhere. */
      async function tablesHolding(tag: string): Promise<string[]> {
        return admin(async (client) => {
          const tables = await client.query<{ name: string }>(
            `select quote_ident(table_name) as name from information_schema.columns
              where table_schema = 'public' and column_name = 'workspace_id'
                and table_name in (select tablename from pg_tables where schemaname = 'public')`,
          );
          expect(tables.rows.map((row) => row.name)).toEqual(
            expect.arrayContaining([
              'audit_records',
              'worker_run_skill_reads',
              'worker_run_tool_calls',
            ]),
          );
          const found = await client.query<{ name: string }>(
            tables.rows
              .map(
                ({ name }) =>
                  `select '${name}' as name where exists
                     (select 1 from ${name} t where t.workspace_id = $1 and t::text like '%' || $2 || '%')`,
              )
              .join(' union all '),
            [workspaceId, tag],
          );
          return found.rows.map((row) => row.name);
        });
      }

      /** How much of a payload its record shows; any other field is at most 256. */
      const SHOWN: Record<string, number> = {
        args: TOOL_CALL_ARGS_PREVIEW_CHARS,
        result: TOOL_CALL_RESULT_PREVIEW_CHARS,
      };
      const cases = textFields(ReportToolCallsParamsSchema).flatMap(({ path: at, takes }) =>
        probesFor(takes, probe(TAG), SHOWN[String(at.at(-1))]).map(
          ([name, given]): [string, FieldPath, unknown] => [`${at.join('.')}, ${name}`, at, given],
        ),
      );

      it('the probe is found where it is', async () => {
        const planted = probe(`${TAG.slice(0, 11)}z`);
        await admin((client) =>
          client.query(
            'update principals set display_name = $3 where workspace_id = $1 and id = $2',
            [workspaceId, builderId, planted],
          ),
        );
        expect(await tablesHolding(`${TAG.slice(0, 11)}z`)).toEqual(['principals']);
      });

      it.each(cases)('%s', async (_title, at, given) => {
        const logged = CONSOLE.map((level) =>
          vi.spyOn(console, level).mockImplementation(() => {}),
        );
        const { taskId, sessionId } = await seedTask(requesterId);
        const params = withField({ calls: [call('call-1')] }, at, given);
        const answer = dispatchCapability(
          { pool },
          handleCaller(requesterId, sessionId),
          'report_tool_calls',
          params,
        );
        const taken = ReportToolCallsParamsSchema.safeParse(params).success;
        // A time and an id past its bound are refused, and the refusal repeats nothing.
        const said = await answer.then(
          (counts) => ({ counts, stored: (counts as Counts).stored }),
          (error: Error) => ({ refused: `${error.name} ${error.message} ${error.stack}` }),
        );
        expect(said).toEqual(
          taken ? expect.objectContaining({ stored: 1 }) : { refused: expect.any(String) },
        );
        const page = await read(humanCaller(requesterId, 'member'), { taskId });
        expect(page.items).toHaveLength(taken ? 1 : 0);
        const out = JSON.stringify([said, page, logged.map((spy) => spy.mock.calls)]);
        expect(out).not.toContain(TAG);
        // Kept, with what stands for the value or the text before it: not a case that shows nothing.
        if (taken) expect(out).toMatch(/\[redacted\]|redacted-[0-9a-f]{12}|a{200}/);
        expect(await tablesHolding(TAG)).toEqual([]);
      });

      it('two calls of one report are two records, and a second report of one is known by its own id', async () => {
        const { sessionId, workerRunId } = await seedTask(requesterId);
        const worker = handleCaller(requesterId, sessionId);
        const [first, second] = [call(`a ${FAKE_TOKEN}`), call(`b ${FAKE_TOKEN}`)];
        expect(await report(worker, [first, second])).toEqual({
          workerRunId,
          stored: 2,
          alreadyStored: 0,
          overLimit: 0,
        });
        expect(await report(worker, [second])).toMatchObject({ stored: 0, alreadyStored: 1 });
      });
    });

    // #501 T1: the table's row-level security, as the application role of another workspace.
    it('is another workspace’s to neither read nor write', async () => {
      const { sessionId, workerRunId } = await seedTask(requesterId);
      await report(handleCaller(requesterId, sessionId), [call('call-1')]);
      const otherWorkspaceId = randomUUID();
      const otherOwnerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: otherWorkspaceId, principalId: otherOwnerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            otherWorkspaceId,
            'worker-tool-calls-other-workspace',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'other owner')`,
            [otherWorkspaceId, otherOwnerId],
          );
        },
        { skipRoleSwitch: true },
      );
      const asOther = <T>(fn: (client: PoolClient) => Promise<T>) =>
        withWorkspace(pool, { workspaceId: otherWorkspaceId, principalId: otherOwnerId }, fn);

      const seen = await asOther((client) =>
        client.query<{ count: string }>(
          'select count(*)::text as count from worker_run_tool_calls where worker_run_id = $1',
          [workerRunId],
        ),
      );
      expect(seen.rows[0]?.count).toBe('0');
      // Written into this workspace's run from the other one: the policy's check refuses it.
      await expect(
        asOther((client) =>
          client.query(
            `insert into worker_run_tool_calls
               (workspace_id, worker_run_id, tool_call_id, sequence, content)
             values ($1, $2, 'planted', 99, $3::jsonb)`,
            [
              workspaceId,
              workerRunId,
              JSON.stringify({ kind: 'tool_call', toolCallId: 'planted', text: 'planted' }),
            ],
          ),
        ),
      ).rejects.toThrow(/row-level security/);
      const kept = await admin((client) =>
        client.query<{ tool_call_id: string }>(
          'select tool_call_id from worker_run_tool_calls where worker_run_id = $1',
          [workerRunId],
        ),
      );
      expect(kept.rows.map((row) => row.tool_call_id)).toEqual(['call-1']);
    });
  },
);
