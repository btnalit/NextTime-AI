import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HandleClaims, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  type IssuedHandle,
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import { InvokeWorkerDefinitionNotEnabledError, terminateTask } from '../task/index.js';
import { configureTaskRuntime, resetTaskRuntimeForTests } from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * application/gateway/invoke-worker-handler.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL) proof that `invokeWorkerHandler`'s `wait:true` path is genuinely two-phase
 * (P1-4 fix, review job 652a4abc: "dispatch keeps the withWorkspace txn/pool connection open
 * through the wait (≤90s) → pool exhaustion blocks report_task_result").
 *
 * The proof mirrors `request-action.integration.test.ts`'s own `RecordingTransport` technique
 * (checking a governed effect's visibility from a *second* connection): a fake supervisor client's
 * `status()` — called only from inside `waitForOutcome`'s poll loop, i.e. only once phase 2
 * (`afterCommit`) has actually started — checks, via a wholly separate pool connection, whether
 * `dispatchCapability`'s own phase-1 audit row for this `invoke_worker` call is already visible.
 * Under the pre-fix single-phase handler, the whole `wait:true` poll (including this very first
 * tick) ran *inside* dispatch.ts's still-open transaction, so that audit row could never be
 * visible to a second connection at this point — the fixed two-phase handler commits phase 1
 * before entering the wait, so it always is.
 *
 * The caller must be a *real* issued Handle (`issueHandle`, not a hand-fabricated `claims` object)
 * — `invoke_worker` mints a child WorkerRun Handle whose `parent_jti` foreign-keys back to the
 * caller's own `capability_handles` row (`governance/capability/handles.ts`); a fabricated `jti`
 * with no such row fails that FK at spawn time (`invoke.integration.test.ts`'s own
 * `issueTestHandle` helper exists for exactly this reason).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Never reports a terminal status — `waitForOutcome` therefore polls at least once and then times
 *  out at `input.timeout`, which is exactly the window this test needs to observe. */
class NeverFinishingSupervisorClient implements TaskSupervisorClientPort {
  auditVisibleOnFirstPoll: boolean | undefined;
  private readonly pool: Pool;
  private readonly workspaceId: string;
  private polled = false;

  constructor(pool: Pool, workspaceId: string) {
    this.pool = pool;
    this.workspaceId = workspaceId;
  }

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.20' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    if (!this.polled) {
      this.polled = true;
      const client = await this.pool.connect();
      try {
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from audit_records
           where workspace_id = $1 and action = 'invoke_worker'`,
          [this.workspaceId],
        );
        this.auditVisibleOnFirstPoll = (result.rows[0]?.n ?? 0) >= 1;
      } finally {
        client.release();
      }
    }
    return {
      workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId: `container-${workerRunId}`,
      ip: '198.51.100.20',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    };
  }
}

/**
 * Legacy 1074 (sites 11 and 12, docs/kernel-transactions.md §3): `invoke_worker`'s spawn and
 * `cancel_task`'s terminate wait on worker-supervisor only after the call's own transaction has
 * committed. Each supervisor call checks, on a separate connection, whether the call's audit row —
 * written in that transaction — is already visible: it is only once the transaction committed.
 */
class CommitCheckingSupervisorClient implements TaskSupervisorClientPort {
  readonly seenAtSpawn: boolean[] = [];
  readonly seenAtTerminate: boolean[] = [];
  /** Whether the run's Handle was already revoked when its container was asked to stop. */
  readonly revokedAtTerminate: boolean[] = [];
  spawnError: Error | undefined;
  private readonly pool: Pool;
  private readonly workspaceId: string;
  private readonly actorPrincipalId: string;

  constructor(pool: Pool, workspaceId: string, actorPrincipalId: string) {
    this.pool = pool;
    this.workspaceId = workspaceId;
    this.actorPrincipalId = actorPrincipalId;
  }

  private async auditVisible(action: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ n: number }>(
        `select count(*)::int as n from audit_records
         where workspace_id = $1 and action = $2 and actor_principal_id = $3`,
        [this.workspaceId, action, this.actorPrincipalId],
      );
      return (result.rows[0]?.n ?? 0) >= 1;
    } finally {
      client.release();
    }
  }

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.seenAtSpawn.push(await this.auditVisible('invoke_worker'));
    if (this.spawnError) throw this.spawnError;
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.21' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    this.seenAtTerminate.push(await this.auditVisible('cancel_task'));
    this.revokedAtTerminate.push(await this.handleRevoked(workerRunId));
    return true;
  }

  private async handleRevoked(workerRunId: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ revoked: boolean }>(
        `select bool_and(h.revoked_at is not null) as revoked
           from worker_runs wr
           join capability_handles h
             on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
          where wr.workspace_id = $1 and wr.id = $2`,
        [this.workspaceId, workerRunId],
      );
      return result.rows[0]?.revoked === true;
    } finally {
      client.release();
    }
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return {
      workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId: `container-${workerRunId}`,
      ip: '198.51.100.21',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    };
  }
}

describe.runIf(DATABASE_URL !== undefined)(
  'invoke_worker handler — two-phase wait (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let workerDefinitionId: string;

    async function adminInsertWorkspace(name: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: id, principalId: randomUUID() },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function adminInsertPrincipal(role: string, displayName: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $4)",
            [workspaceId, id, role, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function inTx<T>(
      principalId: string,
      fn: (client: PoolClient) => Promise<T>,
    ): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    async function insertSession(
      kind: string,
      principalId: string,
      onBehalfOf: string,
    ): Promise<string> {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $4, 'active') returning id`,
          [workspaceId, principalId, kind, onBehalfOf],
        );
        const id = result.rows[0]?.id;
        if (!id) throw new Error('failed to insert session');
        return id;
      });
    }

    async function issueTestHandle(sessionId: string, role: Role): Promise<IssuedHandle> {
      return inTx(ownerId, (client) =>
        issueHandle(client, {
          sessionId,
          scope: entryScope(),
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role, credential: null },
        }),
      );
    }

    function claimsFromIssued(issued: IssuedHandle): HandleClaims {
      return {
        ws: issued.workspaceId,
        sid: issued.sessionId,
        obo: issued.onBehalfOf,
        scope: issued.scope,
        jti: issued.jti,
        iat: Math.floor(issued.issuedAt.getTime() / 1000),
        exp: Math.floor(issued.expiresAt.getTime() / 1000),
      };
    }

    /** `set_agent_profile` is `channel: 'human'`-only (capabilities.ts) — the one call in the S3.13
     *  runtime-consumer tests below that cannot go through a Handle. */
    function humanCaller(principalId: string, role: Role): ResolvedCaller {
      return {
        channel: 'human',
        apiKeyHash: fixtureApiKeyHash(principalId),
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

    /** find_workers/invoke_worker for `principalId`, over a fresh entry session/Handle (S3.13
     *  runtime-consumer tests below) — same shape the existing "two-phase wait" test above already
     *  establishes, generalized to any principal rather than the module's own `ownerId`. */
    async function entryHandleCallerFor(principalId: string, role: Role): Promise<ResolvedCaller> {
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, role);
      return { channel: 'handle', claims: claimsFromIssued(issued) };
    }

    /** Proposes and publishes one `kind: 'worker'` WorkerDefinition with a unique `name` — the
     *  S3.13 runtime-consumer tests below need two independently-invocable definitions per test to
     *  prove narrowing (one enabled, one not), never reusing the module-level `workerDefinitionId`
     *  the "two-phase wait" test above already exercises. */
    async function publishTestWorkerDefinition(name: string): Promise<string> {
      const proposed = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: `You are worker ${name}.`, name },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      return proposed.id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      const keyPair = await generateEphemeralHandleKeyPair();
      privateKey = keyPair.privateKey;

      workspaceId = await adminInsertWorkspace('invoke-worker-handler-integration-test');
      ownerId = await adminInsertPrincipal('owner', 'owner');

      const proposed = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You are a plain worker.' },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      workerDefinitionId = proposed.id;
    });

    afterAll(async () => {
      resetTaskRuntimeForTests();
      await pool.end();
    });

    it('commits the phase-1 audit row before the wait:true poll ever starts', async () => {
      const supervisorClient = new NeverFinishingSupervisorClient(pool, workspaceId);
      configureTaskRuntime({ pool, privateKey, supervisorClient });

      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner');
      const caller: ResolvedCaller = { channel: 'handle', claims: claimsFromIssued(issued) };

      const result = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
        definitionId: workerDefinitionId,
        version: 1,
        input: {},
        wait: true,
        timeout: 1,
      })) as { status: string; id: string; workerRunId: string };

      expect(result.status).toBe('running'); // timed out still-running, never hangs (§8.2)
      expect(supervisorClient.auditVisibleOnFirstPoll).toBe(true);
    });

    // R-54 (2026-10-02 review, decision D-12): the handler derives a default idempotency key from
    // (sid|principal, definition@version, input and gates) — `wait`/`timeout` left out — so a
    // retry after a client timeout returns the Task already running instead of a second Worker.
    // Each test uses its own principal, so its running Tasks stay within the default concurrency
    // quota (5).
    describe('R-54 — invoke_worker default idempotency key', () => {
      it('an identical call from the same session returns the running Task; a different input or session does not', async () => {
        configureTaskRuntime({
          pool,
          privateKey,
          supervisorClient: new NeverFinishingSupervisorClient(pool, workspaceId),
        });
        const principalId = await adminInsertPrincipal('owner', 'r54-derived-owner');
        const caller = await entryHandleCallerFor(principalId, 'owner');
        const call = (target: ResolvedCaller, params: Record<string, unknown>) =>
          dispatchCapability({ pool }, target, 'invoke_worker', {
            definitionId: workerDefinitionId,
            version: 1,
            ...params,
          }) as Promise<{ id: string; status: string }>;

        const first = await call(caller, { input: { job: 1 } });
        expect(first.status).toBe('running');

        const retry = await call(caller, { input: { job: 1 } });
        expect(retry.id).toBe(first.id);
        // Only how long it waits differs — still the same intent.
        const retryWaiting = await call(caller, { input: { job: 1 }, wait: true, timeout: 1 });
        expect(retryWaiting.id).toBe(first.id);

        const otherInput = await call(caller, { input: { job: 2 } });
        expect(otherInput.id).not.toBe(first.id);

        const otherSession = await call(await entryHandleCallerFor(principalId, 'owner'), {
          input: { job: 1 },
        });
        expect(otherSession.id).not.toBe(first.id);
      });

      it('once the Task is terminal an identical call starts a new one; a fresh explicit key starts one alongside', async () => {
        configureTaskRuntime({
          pool,
          privateKey,
          supervisorClient: new NeverFinishingSupervisorClient(pool, workspaceId),
        });
        const principalId = await adminInsertPrincipal('owner', 'r54-terminal-owner');
        const caller = await entryHandleCallerFor(principalId, 'owner');
        const call = (params: Record<string, unknown>) =>
          dispatchCapability({ pool }, caller, 'invoke_worker', {
            definitionId: workerDefinitionId,
            version: 1,
            input: { job: 'terminal' },
            ...params,
          }) as Promise<{ id: string; status: string }>;

        const first = await call({});
        const nonce = await call({ idempotencyKey: 'second-run' });
        expect(nonce.id).not.toBe(first.id);
        expect((await call({ idempotencyKey: 'second-run' })).id).toBe(nonce.id);

        await terminateTask(workspaceId, principalId, first.id);

        const repeat = await call({});
        expect(repeat.id).not.toBe(first.id);
        expect(repeat.id).not.toBe(nonce.id);
        expect(repeat.status).toBe('running');
      });
    });

    it('audits how many suspected credentials an input carries, and where, never their values (legacy 184)', async () => {
      configureTaskRuntime({
        pool,
        privateKey,
        supervisorClient: new NeverFinishingSupervisorClient(pool, workspaceId),
      });
      const principalId = await adminInsertPrincipal('owner', 'legacy-184-owner');
      const caller = await entryHandleCallerFor(principalId, 'owner');
      const invoke = (input: unknown) =>
        dispatchCapability({ pool }, caller, 'invoke_worker', {
          definitionId: workerDefinitionId,
          version: 1,
          input,
        }) as Promise<{ id: string }>;
      const auditOf = async (taskId: string) =>
        inTx(principalId, async (client) => {
          const { rows } = await client.query<{ payload: Record<string, unknown> }>(
            `select payload from audit_records
              where workspace_id = $1 and action = 'invoke_worker' and resource_id = $2`,
            [workspaceId, taskId],
          );
          expect(rows).toHaveLength(1);
          return rows[0]?.payload as Record<string, unknown>;
        });

      // Synthetic: one value only its field name gives away, one a value pattern finds.
      const withSecrets = await invoke({
        job: 'migrate',
        db: { password: 'hunter2-plain-word' },
        note: 'PGPASSWORD=abcdefghijklmnopqrstuvwxyz0123',
      });
      const audited = await auditOf(withSecrets.id);
      expect(JSON.stringify(audited)).not.toContain('hunter2-plain-word');
      expect(JSON.stringify(audited)).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
      expect(audited.credentialReview).toEqual({
        suspectedSecretValues: 2,
        suspectedSecretPaths: expect.arrayContaining(['db.password', 'note']),
      });
      // The Task keeps the input as given: it is what the Worker runs on.
      const stored = await inTx(principalId, async (client) => {
        const { rows } = await client.query<{ input: unknown }>(
          'select input from tasks where workspace_id = $1 and id = $2',
          [workspaceId, withSecrets.id],
        );
        return rows[0]?.input;
      });
      expect(stored).toMatchObject({ db: { password: 'hunter2-plain-word' } });

      const plain = await invoke({ job: 'plain' });
      expect(await auditOf(plain.id)).not.toHaveProperty('credentialReview');

      // Legacy 444: a credential written as a key is counted and masked like one written as a
      // value — in the audit copy and on every read of the Task — and the Task keeps it as given.
      const token = 'abcdefghijklmnopqrstuvwxyz0123';
      const keyed = await invoke({ job: 'keyed', headers: { [`Bearer ${token}`]: true } });
      const keyedAudit = await auditOf(keyed.id);
      expect(JSON.stringify(keyedAudit)).not.toContain(token);
      expect(keyedAudit.credentialReview).toEqual({
        suspectedSecretValues: 1,
        suspectedSecretPaths: ['headers.Bearer [redacted]'],
      });
      expect(keyedAudit.params).toMatchObject({
        input: { headers: { 'Bearer [redacted]': true } },
      });
      const read = (await dispatchCapability({ pool }, caller, 'get_task', {
        taskId: keyed.id,
      })) as { input: unknown };
      expect(read.input).toEqual({ job: 'keyed', headers: { 'Bearer [redacted]': true } });
      const keyedStored = await inTx(principalId, async (client) => {
        const { rows } = await client.query<{ input: unknown }>(
          'select input from tasks where workspace_id = $1 and id = $2',
          [workspaceId, keyed.id],
        );
        return rows[0]?.input;
      });
      expect(keyedStored).toEqual({ job: 'keyed', headers: { [`Bearer ${token}`]: true } });
    });

    describe('S3.13 runtime consumer — AgentProfile.excludedWorkerDefinitions', () => {
      it('a profile excluding B narrows find_workers to A and refuses invoke_worker(B) with 403', async () => {
        configureTaskRuntime({
          pool,
          privateKey,
          supervisorClient: new NeverFinishingSupervisorClient(pool, workspaceId),
        });

        const principalId = await adminInsertPrincipal('owner', 'profile-narrow-owner');
        const definitionA = await publishTestWorkerDefinition(
          'agent-profile-narrow-worker-a-unique',
        );
        const definitionB = await publishTestWorkerDefinition(
          'agent-profile-narrow-worker-b-unique',
        );

        // Owners are not exempt (a Profile is a preference the principal set for themselves) —
        // deliberately an `owner`-role principal here, not a `member`.
        await dispatchCapability({ pool }, humanCaller(principalId, 'owner'), 'set_agent_profile', {
          excludedWorkerDefinitions: [definitionB],
        });

        const caller = await entryHandleCallerFor(principalId, 'owner');

        const found = (await dispatchCapability({ pool }, caller, 'find_workers', {
          need: 'agent-profile-narrow-worker',
        })) as { items: readonly { definitionId: string }[] };
        const foundIds = found.items.map((item) => item.definitionId);
        expect(foundIds).toContain(definitionA);
        expect(foundIds).not.toContain(definitionB);

        await expect(
          dispatchCapability({ pool }, caller, 'invoke_worker', {
            definitionId: definitionB,
            version: 1,
            input: {},
          }),
        ).rejects.toBeInstanceOf(InvokeWorkerDefinitionNotEnabledError);

        // A itself stays invocable — the profile narrows, it does not additionally break the
        // enabled definition.
        const invokedA = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
          definitionId: definitionA,
          version: 1,
          input: {},
        })) as { status: string };
        expect(invokedA.status).toBe('running');
      });

      it('a principal with no AgentProfile row (null = inherit) sees and can invoke every published WorkerDefinition', async () => {
        configureTaskRuntime({
          pool,
          privateKey,
          supervisorClient: new NeverFinishingSupervisorClient(pool, workspaceId),
        });

        const principalId = await adminInsertPrincipal('member', 'profile-unset-member');
        const definitionA = await publishTestWorkerDefinition(
          'agent-profile-unset-worker-a-unique',
        );
        const definitionB = await publishTestWorkerDefinition(
          'agent-profile-unset-worker-b-unique',
        );

        const caller = await entryHandleCallerFor(principalId, 'member');

        const found = (await dispatchCapability({ pool }, caller, 'find_workers', {
          need: 'agent-profile-unset-worker',
        })) as { items: readonly { definitionId: string }[] };
        const foundIds = found.items.map((item) => item.definitionId);
        expect(foundIds).toContain(definitionA);
        expect(foundIds).toContain(definitionB);

        for (const definitionId of [definitionA, definitionB]) {
          const invoked = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
            definitionId,
            version: 1,
            input: {},
          })) as { status: string };
          expect(invoked.status).toBe('running');
        }
      });
    });

    it('legacy 712: a person’s own invoke_worker (the human channel) carries the credential it came with to the Worker’s Handle — refused (credential_revoked) while the Principal has no API key, started once it has one', async () => {
      const supervisorClient = new NeverFinishingSupervisorClient(pool, workspaceId);
      configureTaskRuntime({ pool, privateKey, supervisorClient });
      const personId = await adminInsertPrincipal('owner', 'owner-712');
      const call = () =>
        dispatchCapability({ pool }, humanCaller(personId, 'owner'), 'invoke_worker', {
          definitionId: workerDefinitionId,
          version: 1,
          input: {},
        });

      await expect(call()).rejects.toMatchObject({
        name: 'HandleIssuanceError',
        code: 'credential_revoked',
      });

      await withWorkspace(
        pool,
        { workspaceId, principalId: personId },
        (client) =>
          client.query(
            'update principals set api_key_hash = $3 where workspace_id = $1 and id = $2',
            [workspaceId, personId, fixtureApiKeyHash(personId)],
          ),
        { skipRoleSwitch: true },
      );
      await expect(call()).resolves.toMatchObject({ status: 'running' });
    });

    describe('legacy 1074 — supervisor calls wait until the call has committed', () => {
      it('invoke_worker spawns the WorkerRun after its transaction committed (site 11)', async () => {
        const principalId = await adminInsertPrincipal('owner', 'legacy-1074-invoke-owner');
        const supervisorClient = new CommitCheckingSupervisorClient(pool, workspaceId, principalId);
        configureTaskRuntime({ pool, privateKey, supervisorClient });
        const caller = await entryHandleCallerFor(principalId, 'owner');

        const result = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
          definitionId: workerDefinitionId,
          version: 1,
          input: { job: 'after-commit' },
        })) as { id: string; workerRunId: string; status: string };

        expect(supervisorClient.seenAtSpawn).toEqual([true]);
        expect(result).toMatchObject({ status: 'running' });
        expect(result.workerRunId).toEqual(expect.any(String));
        // A repeated call with the same intent returns the same Task and spawns nothing.
        const retry = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
          definitionId: workerDefinitionId,
          version: 1,
          input: { job: 'after-commit' },
        })) as { id: string; workerRunId: string };
        expect(retry).toMatchObject({ id: result.id, workerRunId: result.workerRunId });
        expect(supervisorClient.seenAtSpawn).toEqual([true]);
      });

      it('a spawn that fails after the commit fails the Task, and the call stays audited', async () => {
        const principalId = await adminInsertPrincipal('owner', 'legacy-1074-spawn-fails');
        const supervisorClient = new CommitCheckingSupervisorClient(pool, workspaceId, principalId);
        supervisorClient.spawnError = new Error('supervisor unavailable');
        configureTaskRuntime({ pool, privateKey, supervisorClient });
        const caller = await entryHandleCallerFor(principalId, 'owner');

        await expect(
          dispatchCapability({ pool }, caller, 'invoke_worker', {
            definitionId: workerDefinitionId,
            version: 1,
            input: { job: 'spawn-fails' },
          }),
        ).rejects.toThrow();

        expect(supervisorClient.seenAtSpawn).toEqual([true]);
        const rows = await inTx(principalId, async (client) => {
          const { rows: tasks } = await client.query<{
            id: string;
            status: string;
            failure_reason: string | null;
          }>(
            'select id, status, failure_reason from tasks where workspace_id = $1 and on_behalf_of = $2',
            [workspaceId, principalId],
          );
          const { rows: audits } = await client.query<{
            resource_id: string;
            outcome: string | null;
          }>(
            `select resource_id, payload->>'outcome' as outcome from audit_records
             where workspace_id = $1 and action = 'invoke_worker' and actor_principal_id = $2
             order by created_at, (payload ? 'afterCommit')`,
            [workspaceId, principalId],
          );
          return { tasks, audits };
        });
        expect(rows.tasks).toEqual([
          { id: expect.any(String), status: 'failed', failure_reason: 'spawn_failed' },
        ]);
        // The call's row, and (legacy 1089) a second one saying it failed after its commit.
        expect(rows.audits).toEqual([
          { resource_id: rows.tasks[0]?.id, outcome: null },
          { resource_id: rows.tasks[0]?.id, outcome: 'failed' },
        ]);
      });

      // Legacy 1087 (#1764 review `tx1074-invoke-prepare-orphan`): the queued Task is written in
      // the call's own transaction, so a call whose transaction does not commit leaves no Task —
      // before, the Task committed on its own connection and waited for the reaper's `spawn_lost`.
      it('a call whose transaction rolls back leaves no Task and starts nothing (legacy 1087)', async () => {
        const principalId = await adminInsertPrincipal('owner', 'legacy-1087-rolls-back');
        const supervisorClient = new CommitCheckingSupervisorClient(pool, workspaceId, principalId);
        configureTaskRuntime({ pool, privateKey, supervisorClient });
        const caller = await entryHandleCallerFor(principalId, 'owner');
        // The call's audit row, written in its transaction after the handler, is refused for this
        // one Principal: the transaction rolls back after the handler created the Task.
        const guard = `invoke_rolls_back_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        await withAdminClient(pool, async (client) => {
          await client.query(
            `create function ${guard}() returns trigger language plpgsql as $$
             begin
               raise exception 'refused for this test' using errcode = '23514';
             end;
             $$`,
          );
          await client.query(
            `create trigger ${guard} before insert on audit_records for each row
               when (new.action = 'invoke_worker' and new.actor_principal_id = '${principalId}')
               execute function ${guard}()`,
          );
        });
        let thrown: unknown;
        try {
          await dispatchCapability({ pool }, caller, 'invoke_worker', {
            definitionId: workerDefinitionId,
            version: 1,
            input: { job: 'rolls-back' },
          });
        } catch (err) {
          thrown = err;
        } finally {
          await withAdminClient(pool, async (client) => {
            await client.query(`drop trigger if exists ${guard} on audit_records`);
            await client.query(`drop function if exists ${guard}()`);
          });
        }

        expect((thrown as { code?: unknown } | undefined)?.code).toBe('23514');
        expect(supervisorClient.seenAtSpawn).toEqual([]);
        const tasks = await inTx(principalId, async (client) => {
          const { rows } = await client.query<{ id: string }>(
            'select id from tasks where workspace_id = $1 and on_behalf_of = $2',
            [workspaceId, principalId],
          );
          return rows;
        });
        expect(tasks).toEqual([]);

        // The same call once the refusal is gone starts its Worker: the rolled-back attempt left
        // no Task for the call's idempotency key to land on.
        const started = (await dispatchCapability({ pool }, caller, 'invoke_worker', {
          definitionId: workerDefinitionId,
          version: 1,
          input: { job: 'rolls-back' },
        })) as { id: string; status: string };
        expect(started).toMatchObject({ status: 'running' });
        expect(supervisorClient.seenAtSpawn).toEqual([true]);
      });

      it('cancel_task stops the Task’s WorkerRuns after its transaction committed (site 12)', async () => {
        const principalId = await adminInsertPrincipal('owner', 'legacy-1074-cancel-owner');
        const supervisorClient = new CommitCheckingSupervisorClient(pool, workspaceId, principalId);
        configureTaskRuntime({ pool, privateKey, supervisorClient });
        const started = (await dispatchCapability(
          { pool },
          await entryHandleCallerFor(principalId, 'owner'),
          'invoke_worker',
          { definitionId: workerDefinitionId, version: 1, input: { job: 'to-cancel' } },
        )) as { id: string; workerRunId: string };

        const cancelled = await dispatchCapability(
          { pool },
          humanCaller(principalId, 'owner'),
          'cancel_task',
          { taskId: started.id },
        );

        expect(cancelled).toEqual({ id: started.id, status: 'cancelled' });
        expect(supervisorClient.seenAtTerminate).toEqual([true]);
        // #1764 review (cancel-reap-revoke-order): the run's Handle is revoked before its container
        // is asked to stop, so the Worker can call nothing however long the stop takes.
        expect(supervisorClient.revokedAtTerminate).toEqual([true]);
        const run = await inTx(principalId, async (client) => {
          const { rows } = await client.query<{ status: string }>(
            'select status from worker_runs where workspace_id = $1 and id = $2',
            [workspaceId, started.workerRunId],
          );
          return rows[0];
        });
        expect(run).toEqual({ status: 'terminated' });

        // Cancelling again is not an error; nothing is left to stop.
        await expect(
          dispatchCapability({ pool }, humanCaller(principalId, 'owner'), 'cancel_task', {
            taskId: started.id,
          }),
        ).resolves.toEqual({ id: started.id, status: 'cancelled' });
        expect(supervisorClient.seenAtTerminate).toEqual([true]);
      });
    });
  },
);
