import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Operation } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { entryScope } from '../../governance/capability/index.js';
import { importManifest, publishOperation } from '../../governance/gatekeepers/manifest.js';
import { registerGatekeeper } from '../../governance/gatekeepers/registry.js';
import { NO_OBSERVE_EXCLUSIONS } from '../gates/index.js';
import {
  deprecateProcedure,
  proposeProcedure,
  proposeWorkerDefinition,
  publishProcedure,
  publishWorkerDefinition,
} from '../worker/index.js';
import { findProcedures } from './service.js';

/**
 * application/task/find-procedures.integration.test: DB-gated (real Postgres; auto-skip without
 * DATABASE_URL) tests for `find_procedures`'s Grant-intersection half (S2.14; design doc §9.3
 * "find_* 与调用者 Grant 取交集", mirroring reaper.integration.test.ts's own `find_workers` describe
 * block for `findWorkers`). Split into its own file rather than added to that one — a Procedure
 * needs a real Gatekeeper + Operation fixture `find_workers`'s tests do not, and reaper.
 * integration.test.ts's own scope is the ActionRequest routing consumer, not `find_*`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** A Procedure name that is also a collision-free `need`: ONE keyword token. `find_*` splits a
 *  need on punctuation and matches ANY token as a substring (`substrate/graph/find-means.ts`'s
 *  `tokenizeNeed`), so a hyphenated `prefix-<uuid>` became five short tokens — a 4-hex UUID
 *  group occasionally occurs inside another test's Procedure name in this shared workspace and
 *  the "excludes …" tests then saw an unrelated published Procedure (flaky CI, 2026-09-26). */
function uniqueNeed(prefix: string): string {
  return `${prefix.replace(/[^a-z0-9]/gi, '')}${randomUUID().replace(/-/g, '')}`;
}

function testOperation(overrides: Partial<Operation> = {}): Operation {
  return {
    name: `test.op.${randomUUID()}`,
    binding: { kind: 'http', method: 'GET', path: '/stock' },
    params_schema: {},
    mode: 'observe',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
    ...overrides,
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/task find_procedures (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let gatekeeperId: string;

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

    async function adminInsertPrincipal(displayName: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', $3)",
            [workspaceId, id, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function inTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn);
    }

    async function newActivity(): Promise<string> {
      return inTx(async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, status, started_by) values ($1, 'test.find-procedures', 'running', $2) returning id`,
          [workspaceId, ownerId],
        );
        const row = result.rows[0];
        if (!row) throw new Error('failed to insert test activity');
        return row.id;
      });
    }

    async function publishedOperation(mode: 'observe' | 'execute'): Promise<string> {
      const op = testOperation({ mode });
      const act = await newActivity();
      await inTx((client) =>
        importManifest(client, workspaceId, {
          gatekeeperId,
          operations: [op],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: act,
        }),
      );
      await inTx((client) =>
        publishOperation(client, workspaceId, { gatekeeperId, name: op.name }),
      );
      return op.name;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('find-procedures-test-workspace');
      ownerId = await adminInsertPrincipal('owner');

      const act = await newActivity();
      const gate = await inTx((client) =>
        registerGatekeeper(client, workspaceId, {
          name: 'find-procedures-test-gate',
          transportKind: 'http',
          target: 'example-system',
          endpoint: 'https://gate.example.invalid',
          activityId: act,
          registeredBy: { id: ownerId, kind: 'human' },
        }),
      );
      gatekeeperId = gate.gatekeeperId;
    });

    afterAll(async () => {
      await pool.end();
    });

    it('finds a published Procedure by need matching its name/description', async () => {
      const opName = await publishedOperation('observe');
      const unique = uniqueNeed('restock-alert');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Checks stock levels and alerts when low.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      // A caller whose gate scope covers the step's gate — usable on either channel's rule.
      const matches = await inTx((client) =>
        findProcedures(
          client,
          workspaceId,
          { parentAuthority: entryScope({ resources: { gatekeeper: [gatekeeperId] } }) },
          unique,
        ),
      );
      expect(matches.some((m) => m.procedureId === draft.id)).toBe(true);
    });

    it('excludes a draft Procedure (never published)', async () => {
      const opName = await publishedOperation('observe');
      const unique = uniqueNeed('draft-only');
      await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Never published.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );

      const matches = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(matches).toEqual([]);
    });

    it('excludes a deprecated Procedure', async () => {
      const opName = await publishedOperation('observe');
      const unique = uniqueNeed('deprecated');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Will be deprecated.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));
      const found = () =>
        inTx((client) =>
          findProcedures(client, workspaceId, { parentAuthority: 'unconstrained' }, unique),
        );
      expect(await found()).toHaveLength(1);

      await inTx((client) => deprecateProcedure(client, workspaceId, draft.id));
      expect(await found()).toEqual([]);
    });

    it('an observe-mode step is usable by a Handle caller with no gate scope, unless its member excluded the gate (D4 revoked)', async () => {
      const opName = await publishedOperation('observe');
      const unique = uniqueNeed('observe-only');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Read-only.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      // Design doc §11 "门上的观察" (D4 revoked 2026-09-27): a Handle caller's observe step goes
      // through `observeRefusal` — no Grant / gate scope needed (entryScope() holds none) …
      const handleNoGate = await inTx((client) =>
        findProcedures(
          client,
          workspaceId,
          { parentAuthority: entryScope(), observeExclusions: NO_OBSERVE_EXCLUSIONS },
          unique,
        ),
      );
      expect(handleNoGate.some((m) => m.procedureId === draft.id)).toBe(true);
      // … but the member's own AgentProfile exclusion still makes the step unusable,
      const excluded = await inTx((client) =>
        findProcedures(
          client,
          workspaceId,
          {
            parentAuthority: entryScope(),
            observeExclusions: {
              policyAllowedGatekeepers: [],
              profileExcludedGatekeepers: [gatekeeperId],
              taskScope: null,
            },
          },
          unique,
        ),
      );
      expect(excluded.some((m) => m.procedureId === draft.id)).toBe(false);
      // … and a non-owner human caller (no Handle, no exclusions passed) keeps the human
      // channel's unchanged gate-scope rule.
      const humanNoGate = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(humanNoGate.some((m) => m.procedureId === draft.id)).toBe(false);
    });

    it('excludes a Procedure whose step is an execute-mode Operation, for a caller whose scope does not cover that Gatekeeper', async () => {
      const opName = await publishedOperation('execute');
      const unique = uniqueNeed('execute-ungranted');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Writes something.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      const matches = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(matches.some((m) => m.procedureId === draft.id)).toBe(false);
    });

    it('includes a Procedure whose step is an execute-mode Operation, for a caller whose scope already covers that Gatekeeper', async () => {
      const opName = await publishedOperation('execute');
      const unique = uniqueNeed('execute-granted');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Writes something the caller may actually do.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      const grantedScope = {
        capabilities: ['request_action'],
        resources: { gatekeeper: [gatekeeperId] },
      };
      const matches = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: grantedScope }, unique),
      );
      expect(matches.some((m) => m.procedureId === draft.id)).toBe(true);
    });

    it('excludes a Procedure whose worker step the caller could never invoke (execute-class need it does not hold)', async () => {
      const workerDraft = await inTx((client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: {
            systemPrompt: 'You need real gate access.',
            capabilities: ['<gate>.<op>:execute'],
            gates: [gatekeeperId],
          },
        }),
      );
      const workerDef = await inTx((client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: workerDraft.id,
          version: workerDraft.version,
        }),
      );

      const unique = uniqueNeed('worker-step-ungranted');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'A worker step the caller cannot invoke.',
          steps: [{ kind: 'worker', definitionId: workerDef.id, version: workerDef.version }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      const matches = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(matches.some((m) => m.procedureId === draft.id)).toBe(false);
    });

    it("S8 W2-K1 (audit B4): excludes a Procedure whose worker step names a WorkerDefinition that exists, is published, and is otherwise invocable, but is outside the caller's own enabledWorkerDefinitionIds whitelist", async () => {
      const workerDraft = await inTx((client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'A plain worker needing no gate access.' },
        }),
      );
      const workerDef = await inTx((client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: workerDraft.id,
          version: workerDraft.version,
        }),
      );

      const unique = uniqueNeed('worker-step-not-enabled');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'A worker step invocable in principle, but not enabled for this caller.',
          steps: [{ kind: 'worker', definitionId: workerDef.id, version: workerDef.version }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      // Without the whitelist, this worker step is fully usable (same shape as the plain-worker
      // find_workers case) — the whitelist is what must exclude it, not attenuation/scope.
      const includedWithoutWhitelist = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(includedWithoutWhitelist.some((m) => m.procedureId === draft.id)).toBe(true);

      // A caller whose AgentProfile.excludedWorkerDefinitions names this WorkerDefinition must not
      // see the Procedure as usable — invoke_worker would itself reject it
      // (InvokeWorkerDefinitionNotEnabledError), so find_procedures must not report it usable.
      const excludedWithWhitelist = await inTx((client) =>
        findProcedures(
          client,
          workspaceId,
          {
            parentAuthority: entryScope(),
            excludedWorkerDefinitionIds: [workerDef.id],
          },
          unique,
        ),
      );
      expect(excludedWithWhitelist.some((m) => m.procedureId === draft.id)).toBe(false);
    });

    it('legacy 486: excludes a Procedure published before publish checked a worker step’s kind, whose step names an entry definition — for every caller', async () => {
      const definitionOf = async (kind: 'worker' | 'entry') => {
        const proposed = await inTx((client) =>
          proposeWorkerDefinition(client, workspaceId, ownerId, {
            origin: 'human',
            kind,
            definition: {
              systemPrompt: `A ${kind} definition.`,
              ...(kind === 'entry' ? { capabilities: ['get_object'] } : {}),
            },
          }),
        );
        return inTx((client) =>
          publishWorkerDefinition(client, workspaceId, ownerId, {
            definitionId: proposed.id,
            version: proposed.version,
          }),
        );
      };
      const worker = await definitionOf('worker');
      const entry = await definitionOf('entry');
      const unique = uniqueNeed('entry-step-legacy');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Published with a Worker step, then made to name the entry definition.',
          steps: [{ kind: 'worker', definitionId: worker.id, version: worker.version }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));
      const found = () =>
        inTx((client) =>
          findProcedures(client, workspaceId, { parentAuthority: 'unconstrained' }, unique),
        );
      expect((await found()).some((m) => m.procedureId === draft.id)).toBe(true);

      // What a Procedure published before the check could hold: the same step on an entry
      // definition. Written past the I12 immutability trigger, as such a row was written by the
      // publish of its day.
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          await client.query(
            'update procedures set steps = $3::jsonb where workspace_id = $1 and id = $2',
            [
              workspaceId,
              draft.id,
              JSON.stringify([{ kind: 'worker', definitionId: entry.id, version: entry.version }]),
            ],
          );
        },
        { skipRoleSwitch: true },
      );
      expect((await found()).some((m) => m.procedureId === draft.id)).toBe(false);
      const forHandle = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: entryScope() }, unique),
      );
      expect(forHandle.some((m) => m.procedureId === draft.id)).toBe(false);
    });

    it('is unconstrained (includes everything usable) for an "unconstrained" caller (owner, human channel)', async () => {
      const opName = await publishedOperation('execute');
      const unique = uniqueNeed('unconstrained');
      const draft = await inTx((client) =>
        proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: unique,
          description: 'Only an unconstrained caller sees this without an explicit grant.',
          steps: [{ kind: 'operation', gatekeeperId, operationName: opName }],
        }),
      );
      await inTx((client) => publishProcedure(client, workspaceId, ownerId, draft.id));

      const matches = await inTx((client) =>
        findProcedures(client, workspaceId, { parentAuthority: 'unconstrained' }, unique),
      );
      expect(matches.some((m) => m.procedureId === draft.id)).toBe(true);
    });
  },
);
