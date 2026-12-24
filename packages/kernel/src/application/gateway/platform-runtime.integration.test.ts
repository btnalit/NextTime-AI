import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PiDriftWire,
  PlatformSettingsWire,
  PlatformStatusWire,
  PlatformUpdatesWire,
  RollEntryContainersResultWire,
  RuntimeImageWire,
  RuntimeInventoryWire,
  ServiceHealthWire,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  ResidentInventoryEntry,
  RuntimeImageInfo,
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import {
  ATTACHMENT_PARSER_SERVICE,
  type AttachmentProcessor,
  setAttachmentProcessor,
  unsetAttachmentProcessor,
} from '../attachment/index.js';
import { endUnknownRuntimeTurn, newChat, requestTurnStop, sendChatMessage } from '../chat/index.js';
import {
  type AgentRuntime,
  EntryContainerRollingError,
  registerTurnStartedConsumer,
} from '../host-bridge/index.js';
import { createPlatformAdmin } from '../identity/index.js';
import type { UserRow } from '../identity/index.js';
import { OutboxDeliveryError, OutboxDispatcher } from '../outbox/index.js';
import { isEntryContainerRolling } from '../platform/entry-container-rolling.js';
import { configureTaskRuntime, resetTaskRuntimeForTests } from '../task/runtime.js';
import { dispatchCapability } from './dispatch.js';
import { PlatformAdminError } from './platform-handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/platform-runtime.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL) coverage of the S7-E runtime-layer capabilities
 * (application/platform/runtime.ts — `runtime_inventory` / `list_runtime_images` /
 * `set_active_runtime_image` / `rollback_runtime_image` / `roll_entry_containers` / `pi_drift` /
 * `platform_status`), docs/development-tasks.md §5d S7-E 决定 E1–E4.
 *
 * A fake, in-memory `TaskSupervisorClientPort` stands in for worker-supervisor (no real Docker) —
 * the same "unit with fakes (supervisor client)" convention `task/invoke.integration.test.ts`
 * already uses. `platform_status`'s two live `fetch('.../healthz')` probes (llm-proxy,
 * worker-supervisor) are asserted structurally only (a valid `ServiceHealthWire.status`, not a
 * specific value) — this file's own database has no such services reachable, in CI or locally, and
 * `application/platform/runtime.ts`'s own module doc comment documents that this is a live probe,
 * not something this test double can control.
 *
 * Private database per file (review fix, 2026-09-22 — same `createIsolatedDatabase` this suite's
 * sibling `platform-workspaces.integration.test.ts` already uses, and for the identical reason:
 * `platform_settings`/`platform_settings_history` are global singletons, not workspace-scoped, so
 * sharing CI's one `nexttime_test` database with every other integration test file would make
 * `rollback_runtime_image`'s `no_previous_settings_version` case (which needs to observe a
 * genuinely empty history table) depend on what other files happened to run first.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Polls `pg_stat_activity` until no backend is connected to `name` — same rationale and
 *  implementation as `platform-workspaces.integration.test.ts`'s own `waitForNoConnections`
 *  (`pool.end()` only *schedules* each idle client's close, so without this wait `drop database …
 *  with (force)` can race a connection of this file's own still shutting down). */
async function waitForNoConnections(cluster: Pool, name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await cluster.query<{ n: string }>(
      'select count(*)::text as n from pg_stat_activity where datname = $1',
      [name],
    );
    if (rows[0]?.n === '0') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createIsolatedDatabase(): Promise<{
  readonly pool: Pool;
  readonly drop: () => Promise<void>;
}> {
  if (DATABASE_URL === undefined) throw new Error('createIsolatedDatabase needs DATABASE_URL');
  const cluster = createPool();
  const name = `nexttime_platform_runtime_${randomUUID().replace(/-/g, '')}`;
  try {
    await cluster.query(`create database "${name}"`);
  } catch (err) {
    await cluster.end();
    throw err;
  }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const pool = createPool({ connectionString: url.toString() });
  return {
    pool,
    drop: async () => {
      await pool.end();
      await waitForNoConnections(cluster, name);
      await cluster.query(`drop database if exists "${name}" with (force)`);
      await cluster.end();
    },
  };
}

const IMAGE_V1: RuntimeImageInfo = {
  id: 'sha256:v1000000000000000000000000000000000000000000000000000000000000',
  tags: ['nexttime-ai-worker-runtime:v1'],
  created: '2026-09-01T00:00:00.000Z',
  labels: { 'ai.nexttime.pi-version': '0.84.4', 'ai.nexttime.platform-extension-version': '1.0.0' },
};
const IMAGE_V2: RuntimeImageInfo = {
  id: 'sha256:v2000000000000000000000000000000000000000000000000000000000000',
  tags: ['nexttime-ai-worker-runtime:v2'],
  created: '2026-09-20T00:00:00.000Z',
  labels: { 'ai.nexttime.pi-version': '0.85.0', 'ai.nexttime.platform-extension-version': '1.1.0' },
};

/** In-memory `TaskSupervisorClientPort` — `images`/`residents` are set directly by each test;
 *  `stoppedPrincipalIds` records every `stopResident` call for `roll_entry_containers` assertions.
 *  `defaultImage` mirrors worker-supervisor's own `config.workerImage` (S7-E review fix: the
 *  kernel must never guess this — see `application/platform/runtime.ts`'s own doc comment);
 *  `imagesShouldThrow` simulates worker-supervisor being unreachable for `listImages()`.
 *
 *  `allowedImages` (P1-a hotfix, post-v0.16.0 review): `undefined` (the default) means "allow
 *  every image currently registered in `images`, plus `defaultImage`" — a reasonable stand-in for
 *  real worker-supervisor's own `config.taskImageAllowlist` always including `config.workerImage`
 *  (`config.ts`'s `buildTaskImageAllowlist`) that lets every existing test in this file keep
 *  exercising `set_active_runtime_image`'s *inventory* check without separately wiring up an
 *  allowlist for each one. Tests that exercise the allowlist itself (the "allowlist (P1-a hotfix)"
 *  describe block below) set this explicitly, including to a strict subset of `images`. */
class FakeRuntimeSupervisorClient implements TaskSupervisorClientPort {
  images: RuntimeImageInfo[] = [];
  residents: ResidentInventoryEntry[] = [];
  defaultImage = 'nexttime-ai-worker-runtime';
  imagesShouldThrow = false;
  allowedImages: string[] | undefined = undefined;
  /** Leftover 422: the runtime contract worker-supervisor requires; `undefined` (the default) is a
   *  worker-supervisor that predates it, so every existing test here sees no compatibility verdict. */
  runtimeContract: string | undefined = undefined;
  readonly stoppedPrincipalIds: string[] = [];
  /** S11 AA4c-2: every `stopResident` call's kind (`entry` when it named none), in call order. */
  readonly stoppedAgentKinds: string[] = [];

  async spawn(): Promise<TaskSpawnOutcome> {
    throw new Error('FakeRuntimeSupervisorClient.spawn is not exercised by this test file');
  }
  async terminate(): Promise<boolean> {
    throw new Error('FakeRuntimeSupervisorClient.terminate is not exercised by this test file');
  }
  async status(): Promise<TaskSupervisorStatus | undefined> {
    throw new Error('FakeRuntimeSupervisorClient.status is not exercised by this test file');
  }
  async stopResident(principalId: string, agentKind?: 'admin_agent'): Promise<boolean> {
    this.stoppedPrincipalIds.push(principalId);
    this.stoppedAgentKinds.push(agentKind ?? 'entry');
    return true;
  }
  async listImages(): Promise<{
    defaultImage: string;
    images: RuntimeImageInfo[];
    allowedImages: readonly string[];
    runtimeContract?: string;
  }> {
    if (this.imagesShouldThrow) {
      throw new Error('simulated: worker-supervisor unreachable');
    }
    const allowedImages = this.allowedImages ?? [
      this.defaultImage,
      ...this.images.flatMap((image) => image.tags),
    ];
    return {
      defaultImage: this.defaultImage,
      images: this.images,
      allowedImages,
      runtimeContract: this.runtimeContract,
    };
  }
  async listResidents(): Promise<ResidentInventoryEntry[]> {
    return this.residents;
  }
}

function residentEntry(overrides: Partial<ResidentInventoryEntry>): ResidentInventoryEntry {
  return {
    principalId: randomUUID(),
    workspaceId: randomUUID(),
    containerId: `container-${randomUUID()}`,
    running: true,
    status: 'running',
    image: IMAGE_V1.tags[0],
    imageId: IMAGE_V1.id,
    startedAt: new Date().toISOString(),
    lastTouchedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe.runIf(DATABASE_URL !== undefined)(
  'S7-E platform runtime capabilities (integration, real Postgres)',
  () => {
    let pool: Pool;
    let dropDatabase: (() => Promise<void>) | undefined;
    let admin: UserRow;
    let supervisor: FakeRuntimeSupervisorClient;
    let workspaceId: string;
    /** `set_platform_default_model` (E5) validates against the same `readModelCatalog()`
     *  `list_platform_models`/`create_workspace` read — the same temp models.json convention
     *  `platform-workspaces.integration.test.ts` uses. */
    let modelsJsonDir: string | undefined;
    const originalModelsJsonFile = process.env.MODELS_JSON_FILE;
    const MODEL_A = 'anthropic/claude-sonnet-5';
    const MODEL_UNKNOWN = 'anthropic/claude-not-in-the-catalog';

    function platformCaller(user: UserRow): ResolvedCaller {
      return {
        channel: 'platform',
        user: {
          id: user.id,
          login: user.login,
          displayName: user.displayName,
          platformRole: 'admin',
          mustChangePassword: false,
          consoleSessionId: randomUUID(),
        },
      };
    }

    function callAsAdmin<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
      return dispatchCapability({ pool }, platformCaller(admin), name, params) as Promise<T>;
    }

    async function expectPlatformError(call: () => Promise<unknown>, code: string): Promise<void> {
      const thrown = await call().then(
        () => {
          throw new Error(`expected PlatformAdminError("${code}"), but the call resolved`);
        },
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(PlatformAdminError);
      expect((thrown as PlatformAdminError).code).toBe(code);
    }

    async function insertBareWorkspace(name: string): Promise<string> {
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

    /** A real principal row, for a resident that must own a Chat and start a Turn
     *  (`newChat`/`sendChatMessage` FK to `principals (workspace_id, id)`) — a fake resident's
     *  `principalId` from `residentEntry()` is otherwise unconstrained, since worker-supervisor is
     *  faked here and the kernel never validates a resident's principal against `principals` for
     *  `runtime_inventory`/`roll_entry_containers`. */
    async function insertHumanPrincipal(
      workspaceIdArg: string,
      displayName: string,
    ): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: workspaceIdArg, principalId: id },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', $3)`,
            [workspaceIdArg, id, displayName],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    /** Test-only cleanup, outside any capability — `set_active_runtime_image` can only ever set a
     *  real, inventory-validated image, so a test that needs the setting genuinely *unset* (to
     *  exercise `activeImageSource: 'env_default' | 'unknown'`) has no capability-level way to get
     *  there once an earlier test in this shared-workspace file has set it. Bypasses
     *  `platform_settings_history` on purpose — this is test setup, not a rollback exercise. */
    async function resetActiveRuntimeImageSetting(): Promise<void> {
      await pool.query(
        `update platform_settings set settings = settings - 'activeRuntimeImage' where singleton`,
      );
    }

    beforeAll(async () => {
      if (DATABASE_URL === undefined) return;
      const isolated = await createIsolatedDatabase();
      pool = isolated.pool;
      dropDatabase = isolated.drop;
      await runMigrations(pool, MIGRATIONS_DIR);

      admin = await createPlatformAdmin(pool, {
        login: `runtime-admin-${randomUUID().slice(0, 8)}`,
        displayName: 'Runtime Admin',
        password: 'correct horse battery staple',
      });
      workspaceId = await insertBareWorkspace('platform-runtime-test-workspace');

      modelsJsonDir = await mkdtemp(path.join(tmpdir(), 'platform-runtime-models-json-'));
      const modelsFile = path.join(modelsJsonDir, 'models.json');
      await writeFile(
        modelsFile,
        JSON.stringify({
          providers: {
            anthropic: {
              baseUrl: 'http://llm-proxy:8082/anthropic',
              apiKey: '$CAPABILITY_HANDLE',
              api: 'anthropic-messages',
              models: [{ id: 'claude-sonnet-5' }],
            },
          },
        }),
      );
      process.env.MODELS_JSON_FILE = modelsFile;
    }, 120_000);

    afterAll(async () => {
      if (modelsJsonDir) await rm(modelsJsonDir, { recursive: true, force: true });
      if (originalModelsJsonFile === undefined) {
        // biome-ignore lint/performance/noDelete: process.env coerces `= undefined` to the string "undefined" instead of unsetting the var; delete is the only way to make it actually absent.
        delete process.env.MODELS_JSON_FILE;
      } else {
        process.env.MODELS_JSON_FILE = originalModelsJsonFile;
      }
      if (dropDatabase) await dropDatabase();
    });

    beforeEach(async () => {
      supervisor = new FakeRuntimeSupervisorClient();
      const { privateKey } = await generateEphemeralHandleKeyPair();
      configureTaskRuntime({ pool, privateKey, supervisorClient: supervisor });
    });

    afterEach(() => {
      resetTaskRuntimeForTests();
    });

    describe('list_runtime_images', () => {
      it('returns every image the supervisor client reports, projected to the wire shape', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        const result = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        expect(result.items.map((i) => i.id).sort()).toEqual([IMAGE_V1.id, IMAGE_V2.id].sort());
        const v1 = result.items.find((i) => i.id === IMAGE_V1.id);
        expect(v1).toMatchObject({
          tags: IMAGE_V1.tags,
          piVersion: '0.84.4',
          platformExtensionVersion: '1.0.0',
        });
      });

      // P1-a hotfix (post-v0.16.0 review): each image's own `allowed` reflects worker-supervisor's
      // real allowlist, not merely "is it built" — the console needs this to disable "设为活动" for
      // a built-but-not-allowlisted image (e.g. an untagged rebuild) up front.
      it('flags each image’s own `allowed`/`activatableRef` from worker-supervisor’s allowlist (P1-a hotfix)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        supervisor.allowedImages = ['nexttime-ai-worker-runtime:v1'];
        const result = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        const v1 = result.items.find((i) => i.id === IMAGE_V1.id);
        const v2 = result.items.find((i) => i.id === IMAGE_V2.id);
        expect(v1?.allowed).toBe(true);
        expect(v1?.activatableRef).toBe('nexttime-ai-worker-runtime:v1');
        expect(v2?.allowed).toBe(false);
        expect(v2?.activatableRef).toBeNull();
      });
    });

    describe('set_active_runtime_image / rollback_runtime_image', () => {
      // Must run before any other test in this describe block mutates `platform_settings` —
      // `platform_settings_history` is genuinely empty only on this file's own freshly-migrated,
      // isolated database (see the module doc comment on why this file no longer shares CI's
      // single `nexttime_test` database with every other integration test file).
      it('rejects rollback on a fresh install — no platform_settings_history row exists yet (no_previous_settings_version)', async () => {
        await expectPlatformError(
          () => callAsAdmin('rollback_runtime_image'),
          'no_previous_settings_version',
        );
      });

      it('sets the active image when it is in the inventory, and reflects it in get_platform_settings', async () => {
        supervisor.images = [IMAGE_V1];
        const result = await callAsAdmin<PlatformSettingsWire>('set_active_runtime_image', {
          image: 'nexttime-ai-worker-runtime:v1',
        });
        expect(result.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');

        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');
      });

      it('rejects an image not in list_runtime_images (image_not_in_inventory)', async () => {
        supervisor.images = [IMAGE_V1];
        await expectPlatformError(
          () => callAsAdmin('set_active_runtime_image', { image: 'not-a-real-image:latest' }),
          'image_not_in_inventory',
        );
      });

      it('rolls back to A after set A → set B → an unrelated settings write (siteName) — review fix', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' });
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        // An unrelated settings write in between — the naive "one version ago" implementation
        // made rollback a no-op here (that version's activeRuntimeImage still reads "v2").
        await callAsAdmin('update_platform_settings', { siteName: `unrelated-${randomUUID()}` });

        const rolledBack = await callAsAdmin<PlatformSettingsWire>('rollback_runtime_image');
        expect(rolledBack.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');

        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');
      });

      it('repeated rollback toggles between the last two distinct images', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' });
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });

        const first = await callAsAdmin<PlatformSettingsWire>('rollback_runtime_image');
        expect(first.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');

        const second = await callAsAdmin<PlatformSettingsWire>('rollback_runtime_image');
        expect(second.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v2');
      });
    });

    // P1-a hotfix (post-v0.16.0 review): being in the image *inventory* (built) is not being in
    // worker-supervisor's own *allowlist* (`WORKER_IMAGE_ALLOWLIST`/`isImageAllowed`, the static
    // exact-string security boundary `/task/spawn` and `/resident/spawn` enforce) — setting or
    // rolling back to a non-allowlisted image used to silently 403 every future spawn
    // platform-wide the moment a Worker/entry container next tried to start.
    describe('set_active_runtime_image / rollback_runtime_image allowlist (P1-a hotfix)', () => {
      it('rejects a target that is in the inventory but not in the allowlist (image_not_allowed)', async () => {
        supervisor.images = [IMAGE_V1];
        supervisor.allowedImages = []; // built, but nothing allowlisted
        await expectPlatformError(
          () => callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' }),
          'image_not_allowed',
        );
      });

      it('accepts a target that is both in the inventory and the allowlist', async () => {
        supervisor.images = [IMAGE_V1];
        supervisor.allowedImages = ['nexttime-ai-worker-runtime:v1'];
        const result = await callAsAdmin<PlatformSettingsWire>('set_active_runtime_image', {
          image: 'nexttime-ai-worker-runtime:v1',
        });
        expect(result.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v1');
      });

      // Review follow-up (PR #233): the real-world host shape this whole hotfix exists for —
      // WORKER_IMAGE defaults to an *untagged* name, but Docker's own RepoTags always reports the
      // built image as `<name>:latest`. Deliberately a raw, unnormalized `allowedImages` entry
      // here (worker-supervisor's own config.ts now normalizes this too, but this test exercises
      // the kernel's own defensive normalization independently — it must not depend on the other
      // process having already done its half, e.g. during a rolling upgrade).
      it("an untagged allowlist entry (Docker's own implicit :latest) makes an image tagged only :latest activatable via that tag", async () => {
        const latestOnlyImage: RuntimeImageInfo = {
          id: 'sha256:latest0000000000000000000000000000000000000000000000000000',
          tags: ['nexttime-ai-worker-runtime:latest'],
          created: '2026-09-22T00:00:00.000Z',
          labels: {},
        };
        supervisor.images = [latestOnlyImage];
        supervisor.allowedImages = ['nexttime-ai-worker-runtime']; // raw, no explicit tag

        const list = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        const wireImage = list.items.find((i) => i.id === latestOnlyImage.id);
        expect(wireImage?.allowed).toBe(true);
        expect(wireImage?.activatableRef).toBe('nexttime-ai-worker-runtime:latest');

        // findImage still exact-matches tags — the console sends activatableRef, never the bare
        // untagged name (which would 409 image_not_in_inventory: no image's tags array literally
        // contains the untagged string).
        const result = await callAsAdmin<PlatformSettingsWire>('set_active_runtime_image', {
          image: wireImage?.activatableRef,
        });
        expect(result.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:latest');
      });

      it('a multi-tag image is activatable via whichever tag is allowlisted, not just tags[0]', async () => {
        const multiTagImage: RuntimeImageInfo = {
          id: 'sha256:multitag000000000000000000000000000000000000000000000000000',
          tags: ['nexttime-ai-worker-runtime:stale-alias', 'nexttime-ai-worker-runtime:v3'],
          created: '2026-09-22T00:00:00.000Z',
          labels: {},
        };
        supervisor.images = [multiTagImage];
        supervisor.allowedImages = ['nexttime-ai-worker-runtime:v3']; // only tags[1]

        const list = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        const wireImage = list.items.find((i) => i.id === multiTagImage.id);
        expect(wireImage?.allowed).toBe(true);
        expect(wireImage?.activatableRef).toBe('nexttime-ai-worker-runtime:v3');

        const result = await callAsAdmin<PlatformSettingsWire>('set_active_runtime_image', {
          image: wireImage?.activatableRef,
        });
        expect(result.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v3');
      });

      it('refuses to set the active image when worker-supervisor is unreachable (never guesses)', async () => {
        supervisor.imagesShouldThrow = true;
        await expectPlatformError(
          () => callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' }),
          'runtime_unreachable',
        );
      });

      it('refuses rollback to a previous value that has since been dropped from the allowlist (image_not_allowed)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        supervisor.allowedImages = [
          'nexttime-ai-worker-runtime:v1',
          'nexttime-ai-worker-runtime:v2',
        ];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' });
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        // An operator tightens WORKER_IMAGE_ALLOWLIST after the fact — v1 is no longer allowed.
        supervisor.allowedImages = ['nexttime-ai-worker-runtime:v2'];

        await expectPlatformError(() => callAsAdmin('rollback_runtime_image'), 'image_not_allowed');

        // The refused rollback must not have mutated the setting.
        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v2');
      });
    });

    // Leftover 422 (whitelist start): worker-supervisor refuses to start anything from an image
    // without its current `ai.nexttime.runtime-contract` label, so the kernel marks such an image
    // and refuses every action that would make it the one new containers start from.
    describe('runtime contract (leftover 422)', () => {
      const IMAGE_V3: RuntimeImageInfo = {
        id: 'sha256:v3000000000000000000000000000000000000000000000000000000000000',
        tags: ['nexttime-ai-worker-runtime:v3'],
        created: '2026-10-23T00:00:00.000Z',
        labels: { 'ai.nexttime.pi-version': '1.1.0', 'ai.nexttime.runtime-contract': '2' },
      };

      it('marks each image runtimeCompatible against what worker-supervisor requires, null when it says nothing', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V3];
        const unknown = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        expect(unknown.items.map((i) => i.runtimeCompatible)).toEqual([null, null]);

        supervisor.runtimeContract = '2';
        const known = await callAsAdmin<{ items: RuntimeImageWire[] }>('list_runtime_images');
        expect(known.items.find((i) => i.id === IMAGE_V1.id)?.runtimeCompatible).toBe(false);
        expect(known.items.find((i) => i.id === IMAGE_V3.id)?.runtimeCompatible).toBe(true);
      });

      it('refuses to set an incompatible image active and leaves the setting alone; a compatible one is set', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V3];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v3' });
        supervisor.runtimeContract = '2';

        await expectPlatformError(
          () => callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' }),
          'runtime_image_incompatible',
        );
        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v3');

        const result = await callAsAdmin<PlatformSettingsWire>('set_active_runtime_image', {
          image: 'nexttime-ai-worker-runtime:v3',
        });
        expect(result.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v3');
      });

      it('refuses to roll back to an incompatible image', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V3];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v1' });
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v3' });
        supervisor.runtimeContract = '2';

        await expectPlatformError(
          () => callAsAdmin('rollback_runtime_image'),
          'runtime_image_incompatible',
        );
        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.activeRuntimeImage).toBe('nexttime-ai-worker-runtime:v3');
      });

      it('shows the active image as incompatible in runtime_inventory', async () => {
        await resetActiveRuntimeImageSetting();
        supervisor.defaultImage = 'nexttime-ai-worker-runtime:v1';
        supervisor.images = [IMAGE_V1, IMAGE_V3];
        supervisor.residents = [];
        supervisor.runtimeContract = '2';

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImageInfo?.id).toBe(IMAGE_V1.id);
        expect(result.activeImageInfo?.runtimeCompatible).toBe(false);
      });

      it('refuses roll_entry_containers while the active image is incompatible, stopping nothing', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        supervisor.residents = [residentEntry({ workspaceId, imageId: IMAGE_V1.id })];
        supervisor.runtimeContract = '2';

        await expectPlatformError(
          () => callAsAdmin('roll_entry_containers'),
          'runtime_image_incompatible',
        );
        expect(supervisor.stoppedPrincipalIds).toEqual([]);
      });
    });

    describe('runtime_inventory', () => {
      it('derives needsRebuild from a mismatch between the container’s own image id and the active image’s', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });

        const upToDate = residentEntry({ imageId: IMAGE_V2.id });
        const stale = residentEntry({ imageId: IMAGE_V1.id });
        supervisor.residents = [upToDate, stale];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImage).toBe('nexttime-ai-worker-runtime:v2');
        expect(result.activeImageSource).toBe('setting');
        expect(result.activeImageInfo?.id).toBe(IMAGE_V2.id);

        const upToDateResult = result.residentContainers.find(
          (c) => c.principalId === upToDate.principalId,
        );
        const staleResult = result.residentContainers.find(
          (c) => c.principalId === stale.principalId,
        );
        expect(upToDateResult?.needsRebuild).toBe(false);
        expect(staleResult?.needsRebuild).toBe(true);
      });

      it('never guesses needsRebuild when the active image cannot be resolved', async () => {
        supervisor.images = []; // active image not found in the (empty) inventory
        supervisor.residents = [residentEntry({ imageId: 'sha256:unrelated' })];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImageInfo).toBeNull();
        expect(result.residentContainers.every((c) => c.needsRebuild === false)).toBe(true);
      });

      it('uses worker-supervisor’s own reported defaultImage when the setting is unset (never a kernel-side guess — review fix)', async () => {
        await resetActiveRuntimeImageSetting();
        supervisor.defaultImage = 'custom-host-image-name:latest';
        supervisor.images = [];
        supervisor.residents = [];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImage).toBe('custom-host-image-name:latest');
        expect(result.activeImageSource).toBe('env_default');
      });

      // Review follow-up (PR #233): the exact state of a freshly-deployed host that has never
      // called set_active_runtime_image — the platform setting is unset, so activeImage resolves
      // from worker-supervisor's own raw, un-normalized defaultImage. Before normalizing
      // resolveActiveImage/findImage, this never matched the built image's own fully-qualified
      // ":latest" tag, so activeImageInfo stayed null and every needsRebuild stayed false forever,
      // even on the maintainer's very first look at the 运行层 page.
      it('resolves activeImageInfo (and needsRebuild) from an untagged defaultImage against an image tagged only ":latest"', async () => {
        await resetActiveRuntimeImageSetting();
        supervisor.defaultImage = 'custom-host-image-name'; // no explicit tag — the real WORKER_IMAGE default shape
        const latestOnlyImage: RuntimeImageInfo = {
          id: 'sha256:defaultlatest000000000000000000000000000000000000000000000000',
          tags: ['custom-host-image-name:latest'],
          created: '2026-09-22T00:00:00.000Z',
          labels: {},
        };
        supervisor.images = [latestOnlyImage];
        const upToDate = residentEntry({ imageId: latestOnlyImage.id });
        const stale = residentEntry({
          imageId: 'sha256:stale00000000000000000000000000000000000000000000000000000000',
        });
        supervisor.residents = [upToDate, stale];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImage).toBe('custom-host-image-name:latest');
        expect(result.activeImageSource).toBe('env_default');
        expect(result.activeImageInfo?.id).toBe(latestOnlyImage.id);

        const upToDateResult = result.residentContainers.find(
          (c) => c.principalId === upToDate.principalId,
        );
        const staleResult = result.residentContainers.find(
          (c) => c.principalId === stale.principalId,
        );
        expect(upToDateResult?.needsRebuild).toBe(false);
        expect(staleResult?.needsRebuild).toBe(true);
      });

      it('lists entry containers only: an admin agent’s container is not one (S11 AA4c-2)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        const principalId = randomUUID();
        const entry = residentEntry({ principalId, imageId: IMAGE_V1.id });
        const legacy = residentEntry({ imageId: IMAGE_V1.id });
        supervisor.residents = [
          { ...entry, agentKind: 'entry' },
          legacy, // a worker-supervisor from before AA4c-2 names no kind: entry
          residentEntry({ principalId, agentKind: 'admin_agent', imageId: IMAGE_V1.id }),
        ];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.residentContainers.map((c) => c.containerId).sort()).toEqual(
          [entry.containerId, legacy.containerId].sort(),
        );
      });

      it('reports activeImageSource "unknown" (activeImage null) when the setting is unset and worker-supervisor is unreachable', async () => {
        await resetActiveRuntimeImageSetting();
        supervisor.imagesShouldThrow = true;
        supervisor.residents = [residentEntry({ imageId: 'sha256:unrelated' })];

        const result = await callAsAdmin<RuntimeInventoryWire>('runtime_inventory');
        expect(result.activeImage).toBeNull();
        expect(result.activeImageSource).toBe('unknown');
        expect(result.activeImageInfo).toBeNull();
        expect(result.residentContainers.every((c) => c.needsRebuild === false)).toBe(true);
      });
    });

    describe('roll_entry_containers (E2 — acceleration only)', () => {
      it('stops a container that needs rebuild and has no in-flight Turn, and skips one whose resident has a private-chat Turn running', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });

        const idleStale = residentEntry({ workspaceId, imageId: IMAGE_V1.id });
        const busyPrincipalId = await insertHumanPrincipal(workspaceId, 'Busy Principal');
        const busyStale = residentEntry({
          workspaceId,
          principalId: busyPrincipalId,
          imageId: IMAGE_V1.id,
        });
        supervisor.residents = [idleStale, busyStale];

        // R-59 (2026-10-02 review): a real private-chat Turn, started the way a user starts one.
        // `activities_visibility` hides it from every principal but the Chat's owner — the in-flight
        // check used to look under the nil principal and miss it.
        const busyChat = await withWorkspace(
          pool,
          { workspaceId, principalId: busyPrincipalId },
          (client) => newChat(client, workspaceId, busyPrincipalId, {}),
        );
        await withWorkspace(pool, { workspaceId, principalId: busyPrincipalId }, (client) =>
          sendChatMessage(client, workspaceId, busyPrincipalId, {
            chatId: busyChat.id,
            text: 'still working on it',
            sentWith: { webSessionId: randomUUID() },
          }),
        );

        const result = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers');
        const idleOutcome = result.outcomes.find((o) => o.principalId === idleStale.principalId);
        const busyOutcome = result.outcomes.find((o) => o.principalId === busyStale.principalId);
        expect(idleOutcome?.action).toBe('stopped');
        expect(busyOutcome?.action).toBe('skipped_in_flight');
        expect(supervisor.stoppedPrincipalIds).toEqual([idleStale.principalId]);
        expect(result.stoppedCount).toBe(1);
      });

      it('leaves admin agent containers alone, and an admin agent Turn does not hold the entry container back (S11 AA4c-2)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });

        const principalId = await insertHumanPrincipal(workspaceId, 'Admin Principal');
        const entry = residentEntry({ workspaceId, principalId, imageId: IMAGE_V1.id });
        const adminOnly = residentEntry({ agentKind: 'admin_agent', imageId: IMAGE_V1.id });
        supervisor.residents = [
          entry,
          residentEntry({
            workspaceId,
            principalId,
            agentKind: 'admin_agent',
            imageId: IMAGE_V1.id,
          }),
          adminOnly,
        ];
        // A running Turn of this person's admin agent (what `sendChatMessage` records for one, core
        // 0052): it runs in the admin container, which the roll does not touch.
        const chat = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
          newChat(client, workspaceId, principalId, {}),
        );
        await withWorkspace(pool, { workspaceId, principalId }, (client) =>
          startActivity(client, workspaceId, {
            kind: 'agent_turn',
            chatId: chat.id,
            principalId,
            metadata: { sessionKind: 'admin_agent', sessionId: randomUUID() },
          }),
        );

        const everyone = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers');
        expect(everyone.outcomes).toEqual([{ principalId, workspaceId, action: 'stopped' }]);
        expect(supervisor.stoppedPrincipalIds).toEqual([principalId]);
        expect(supervisor.stoppedAgentKinds).toEqual(['entry']);

        // Named outright, a person with only an admin agent container has no entry one to roll.
        const named = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers', {
          principalIds: [adminOnly.principalId],
        });
        expect(named.outcomes).toEqual([
          { principalId: adminOnly.principalId, workspaceId: '', action: 'skipped_not_found' },
        ]);
        expect(supervisor.stoppedPrincipalIds).toEqual([principalId]);
      });

      it('skips a container that is already up to date', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        const upToDate = residentEntry({ workspaceId, imageId: IMAGE_V2.id });
        supervisor.residents = [upToDate];

        const result = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers');
        expect(result.outcomes).toEqual([
          { principalId: upToDate.principalId, workspaceId, action: 'skipped_up_to_date' },
        ]);
        expect(supervisor.stoppedPrincipalIds).toEqual([]);
      });

      it('reports skipped_not_found for a requested principalId the supervisor does not know', async () => {
        supervisor.images = [IMAGE_V1];
        supervisor.residents = [];
        const unknownId = randomUUID();

        const result = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers', {
          principalIds: [unknownId],
        });
        expect(result.outcomes).toEqual([
          { principalId: unknownId, workspaceId: '', action: 'skipped_not_found' },
        ]);
      });

      // P3 hotfix (post-v0.16.0 review): an unreachable worker-supervisor must surface as this
      // capability's own clean `runtime_unreachable` (409), the same as `set_active_runtime_image`
      // already does — not an unstructured error with no `interfaces/http` mapping.
      it('wraps an unreachable worker-supervisor into runtime_unreachable, like set_active_runtime_image', async () => {
        supervisor.imagesShouldThrow = true;
        await expectPlatformError(
          () => callAsAdmin('roll_entry_containers'),
          'runtime_unreachable',
        );
      });

      /** The kernel's TurnStarted delivery as `index.ts` wires it, over this file's database: a
       *  dispatcher with no retry wait, a runtime that records which Turns it was handed, R-55's
       *  running check, and the rolling-lock probe (legacy 1074 site 14). */
      function turnStartedDelivery(): {
        dispatcher: OutboxDispatcher;
        startedTurnIds: string[];
        unsubscribe: () => void;
      } {
        const dispatcher = new OutboxDispatcher(pool, { retryDelayMs: () => 0 });
        const startedTurnIds: string[] = [];
        const runtime: AgentRuntime = {
          startTurn: async (input) => {
            startedTurnIds.push(input.turnId);
          },
          stopTurn: async () => {},
        };
        const unsubscribe = registerTurnStartedConsumer(
          dispatcher,
          runtime,
          async () => ({ text: 'prompt', images: [] }),
          (event) =>
            withWorkspace(
              pool,
              { workspaceId: event.workspaceId, principalId: event.principalId },
              async (client) => {
                const { rows } = await client.query<{ status: string }>(
                  `select status from activities
                    where workspace_id = $1 and id = $2 and kind = 'agent_turn'`,
                  [event.workspaceId, event.turnId],
                );
                return rows[0]?.status === 'running';
              },
            ),
          (event) => isEntryContainerRolling(pool, event.principalId),
        );
        return { dispatcher, startedTurnIds, unsubscribe };
      }

      /** Delivers every outbox row there is (earlier tests' rows included). */
      async function deliverAll(dispatcher: OutboxDispatcher): Promise<void> {
        while ((await dispatcher.pollOnce()) > 0) {
          // keep going until a poll delivers nothing
        }
      }

      /** One poll while a stop is running: what it threw. */
      async function pollDuringStop(dispatcher: OutboxDispatcher): Promise<unknown> {
        return dispatcher.pollOnce().then(
          () => undefined,
          (err: unknown) => err,
        );
      }

      /** Sends a message as `principalId`, or says it is still waiting after a second — under the
       *  old shape (leftover 64's lock in `sendChatMessage`) it waited for the stop it runs in. */
      async function sendWithin(
        principalId: string,
        chatId: string,
        text: string,
      ): Promise<{ turnId: string } | 'still waiting'> {
        const send = withWorkspace(pool, { workspaceId, principalId }, (client) =>
          sendChatMessage(client, workspaceId, principalId, {
            chatId,
            text,
            sentWith: { webSessionId: randomUUID() },
          }),
        );
        return Promise.race([
          send,
          new Promise<'still waiting'>((resolve) =>
            setTimeout(() => resolve('still waiting'), 1000),
          ),
        ]);
      }

      async function staleResidentWithChat(
        displayName: string,
      ): Promise<{ principalId: string; chatId: string; resident: ResidentInventoryEntry }> {
        const principalId = await insertHumanPrincipal(workspaceId, displayName);
        const chat = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
          newChat(client, workspaceId, principalId, {}),
        );
        const resident = residentEntry({ workspaceId, principalId, imageId: IMAGE_V1.id });
        return { principalId, chatId: chat.id, resident };
      }

      // leftover 64 (docs/STATUS.md §4) kept without legacy 1074's wait (site 14,
      // docs/kernel-transactions.md §3): the stop runs once the call has committed, with no
      // transaction open (the guard, in throw mode here, would report a supervisor call inside one).
      // A message sent while it runs is not held back: it returns at once. What waits is its Turn's
      // delivery to agent-host, which finds the person's rolling lock taken and goes back to the
      // outbox until the stop is over — so the Turn never reaches the container being stopped.
      it('a message sent while the entry container is being stopped returns at once; its Turn reaches agent-host only after the stop (leftover 64, legacy 1074 site 14)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        const racing = await staleResidentWithChat('Racing Principal');
        supervisor.residents = [racing.resident];
        const { dispatcher, startedTurnIds, unsubscribe } = turnStartedDelivery();
        await deliverAll(dispatcher);

        const events: string[] = [];
        let turnId: string | undefined;
        let deferral: unknown;
        let startedDuringStop: string[] = [];
        supervisor.stopResident = async () => {
          events.push('stopResident:start');
          const sent = await sendWithin(racing.principalId, racing.chatId, 'hello during the roll');
          events.push(sent === 'still waiting' ? 'send:still waiting' : 'send:returned');
          if (sent !== 'still waiting') turnId = sent.turnId;
          deferral = await pollDuringStop(dispatcher);
          startedDuringStop = [...startedTurnIds];
          events.push('stopResident:end');
          return true;
        };

        try {
          const result = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers');
          expect(result.outcomes).toEqual([
            { principalId: racing.principalId, workspaceId, action: 'stopped' },
          ]);
          expect(events).toEqual(['stopResident:start', 'send:returned', 'stopResident:end']);
          expect(deferral).toBeInstanceOf(OutboxDeliveryError);
          expect((deferral as OutboxDeliveryError).cause).toBeInstanceOf(
            EntryContainerRollingError,
          );
          expect(startedDuringStop).not.toContain(turnId);

          await deliverAll(dispatcher);
          expect(startedTurnIds).toContain(turnId);
        } finally {
          unsubscribe();
        }
      });

      it('Stop pressed while a Turn waits on the stop: the delivery after it starts nothing (R-55, legacy 1074 site 14)', async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        const racing = await staleResidentWithChat('Stopping Principal');
        supervisor.residents = [racing.resident];
        const { dispatcher, startedTurnIds, unsubscribe } = turnStartedDelivery();
        await deliverAll(dispatcher);

        let turnId: string | undefined;
        let deferral: unknown;
        supervisor.stopResident = async () => {
          const sent = await sendWithin(racing.principalId, racing.chatId, 'never mind');
          if (sent === 'still waiting') return true;
          turnId = sent.turnId;
          deferral = await pollDuringStop(dispatcher);
          // What `stop_agent` does for a Turn the runtime has never heard of.
          await withWorkspace(
            pool,
            { workspaceId, principalId: racing.principalId },
            async (client) => {
              await requestTurnStop(client, workspaceId, sent.turnId);
              await endUnknownRuntimeTurn(client, workspaceId, racing.chatId, sent.turnId);
            },
          );
          return true;
        };

        try {
          await callAsAdmin('roll_entry_containers');
          expect(turnId).toBeDefined();
          expect((deferral as OutboxDeliveryError | undefined)?.cause).toBeInstanceOf(
            EntryContainerRollingError,
          );

          await deliverAll(dispatcher);
          expect(startedTurnIds).not.toContain(turnId);
          const { rows } = await pool.query<{ undelivered: string }>(
            `select count(*)::text as undelivered from outbox
              where event_type = 'TurnStarted' and dispatched_at is null
                and payload ->> 'turnId' = $1`,
            [turnId],
          );
          expect(rows[0]?.undelivered).toBe('0');
        } finally {
          unsubscribe();
        }
      });

      it("checks each person's in-flight Turns when it comes to them, after the call committed: a Turn sent meanwhile keeps that person's container (legacy 1074 site 14)", async () => {
        supervisor.images = [IMAGE_V1, IMAGE_V2];
        await callAsAdmin('set_active_runtime_image', { image: 'nexttime-ai-worker-runtime:v2' });
        const first = await staleResidentWithChat('First Principal');
        const second = await staleResidentWithChat('Second Principal');
        supervisor.residents = [first.resident, second.resident];

        supervisor.stopResident = async (principalId: string) => {
          supervisor.stoppedPrincipalIds.push(principalId);
          if (principalId === first.principalId) {
            const sent = await sendWithin(second.principalId, second.chatId, 'just in time');
            expect(sent).not.toBe('still waiting');
          }
          return true;
        };

        const result = await callAsAdmin<RollEntryContainersResultWire>('roll_entry_containers');
        expect(result.outcomes).toEqual([
          { principalId: first.principalId, workspaceId, action: 'stopped' },
          { principalId: second.principalId, workspaceId, action: 'skipped_in_flight' },
        ]);
        expect(result.stoppedCount).toBe(1);
        expect(supervisor.stoppedPrincipalIds).toEqual([first.principalId]);
      });
    });

    // The expected pi version is the build's own pi.version (baked into the kernel image and read
    // through PI_VERSION_FILE) — no CI artifact to copy onto the host any more.
    describe('pi_drift', () => {
      let versionDir: string;

      beforeEach(async () => {
        versionDir = await mkdtemp(path.join(tmpdir(), 'pi-version-'));
        // Earlier tests in this file set an active image; these cases resolve the active image
        // through worker-supervisor's own default instead.
        await pool.query(
          `update platform_settings set settings = settings - 'activeRuntimeImage' where singleton`,
        );
      });

      afterEach(async () => {
        Reflect.deleteProperty(process.env, 'PI_VERSION_FILE');
        supervisor.defaultImage = 'nexttime-ai-worker-runtime';
        await rm(versionDir, { recursive: true, force: true });
      });

      async function pinPiVersion(version: string): Promise<void> {
        const file = path.join(versionDir, 'pi.version');
        await writeFile(file, `${version}\n`);
        process.env.PI_VERSION_FILE = file;
      }

      it('is consistent when the active image was built with the expected pi', async () => {
        await pinPiVersion('0.84.4');
        supervisor.images = [IMAGE_V1];
        supervisor.defaultImage = 'nexttime-ai-worker-runtime:v1';
        const result = await callAsAdmin<PiDriftWire>('pi_drift');
        expect(result).toMatchObject({
          status: 'consistent',
          pinnedPiVersion: '0.84.4',
          activeImagePiVersion: '0.84.4',
          checkedAt: null,
        });
      });

      it('is drifted when the active image carries a different pi, and says how to rebuild', async () => {
        await pinPiVersion('0.87.1');
        supervisor.images = [IMAGE_V1];
        supervisor.defaultImage = 'nexttime-ai-worker-runtime:v1';
        const result = await callAsAdmin<PiDriftWire>('pi_drift');
        expect(result.status).toBe('drifted');
        expect(result.detail).toContain('scripts/build-images.sh');
      });

      it('is unknown when the image was built without real labels ("dev")', async () => {
        await pinPiVersion('0.84.4');
        supervisor.images = [{ ...IMAGE_V1, labels: { 'ai.nexttime.pi-version': 'dev' } }];
        supervisor.defaultImage = 'nexttime-ai-worker-runtime:v1';
        const result = await callAsAdmin<PiDriftWire>('pi_drift');
        expect(result.status).toBe('unknown');
        expect(result.detail).toContain('scripts/build-images.sh');
      });

      it('is unknown when this build carries no pi.version', async () => {
        process.env.PI_VERSION_FILE = path.join(versionDir, 'missing');
        supervisor.images = [IMAGE_V1];
        const result = await callAsAdmin<PiDriftWire>('pi_drift');
        expect(result.status).toBe('unknown');
        expect(result.pinnedPiVersion).toBeNull();
      });
    });

    // S10 U1: the ReleaseChannel record the host's update-feed service downloads.
    describe('platform_updates', () => {
      let feedDir: string;
      const repo = 'https://github.com/example/nexttime-ai';

      beforeEach(async () => {
        feedDir = await mkdtemp(path.join(tmpdir(), 'update-feed-'));
        await pool.query(
          `update platform_settings set settings = settings - 'activeRuntimeImage' where singleton`,
        );
      });

      afterEach(async () => {
        for (const name of [
          'UPDATE_FEED_FILE',
          'UPDATE_FEED_URL',
          'KERNEL_VERSION',
          'PI_VERSION_FILE',
        ]) {
          Reflect.deleteProperty(process.env, name);
        }
        supervisor.defaultImage = 'nexttime-ai-worker-runtime';
        await rm(feedDir, { recursive: true, force: true });
      });

      it('reports the newer release, its migrations and command, and the upstream pi it bundles', async () => {
        const piFile = path.join(feedDir, 'pi.version');
        await writeFile(piFile, '0.84.4\n');
        process.env.PI_VERSION_FILE = piFile;
        process.env.KERNEL_VERSION = 'v0.42.0 (abc1234)';
        supervisor.images = [IMAGE_V1];
        supervisor.defaultImage = 'nexttime-ai-worker-runtime:v1';
        const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        const feedFile = path.join(feedDir, 'channel.json');
        await writeFile(
          feedFile,
          JSON.stringify({
            schema: 1,
            generatedAt,
            platform: {
              latest: 'v0.43.0',
              releases: [
                {
                  version: 'v0.43.0',
                  previousVersion: 'v0.42.0',
                  publishedAt: generatedAt,
                  pi: '1.0.2',
                  migrations: ['core 0041'],
                  breaking: false,
                  notesUrl: `${repo}/releases/tag/v0.43.0`,
                },
              ],
            },
            piUpstream: {
              latest: '1.0.2',
              checkedAt: generatedAt,
              sdkSuite: 'pass',
              failureSummary: null,
              bundledIn: 'v0.43.0',
              runUrl: null,
            },
          }),
        );
        process.env.UPDATE_FEED_FILE = feedFile;
        process.env.UPDATE_FEED_URL = `${repo}/releases/download/channel/channel.json`;

        const result = await callAsAdmin<PlatformUpdatesWire>('platform_updates');
        expect(result.feedFreshness.status).toBe('fresh');
        expect(result.platformUpdate).toMatchObject({
          currentVersion: 'v0.42.0',
          available: true,
          migrations: ['core 0041'],
          prefetchCommands: [
            'git fetch -q origin --tags',
            'git show v0.43.0:scripts/apply-release.sh > /tmp/apply-release-v0.43.0.sh',
            'sh /tmp/apply-release-v0.43.0.sh --prefetch v0.43.0',
          ],
          applyCommand: 'sh /tmp/apply-release-v0.43.0.sh --pull v0.43.0',
          rollbackVersion: 'v0.42.0',
        });
        expect(result.piUpdate).toMatchObject({
          state: 'released',
          bundledVersion: '0.84.4',
          activeImageVersion: '0.84.4',
          upstreamLatest: '1.0.2',
        });
      });

      it('a missing record is an explicit missing, and the call still succeeds', async () => {
        process.env.UPDATE_FEED_FILE = path.join(feedDir, 'channel.json');
        const result = await callAsAdmin<PlatformUpdatesWire>('platform_updates');
        expect(result.feedFreshness.status).toBe('missing');
        expect(result.platformUpdate).toBeNull();
        expect(result.piUpdate.state).toBe('unknown');
      });

      it('a malformed record is rejected as invalid', async () => {
        const feedFile = path.join(feedDir, 'channel.json');
        await writeFile(feedFile, JSON.stringify({ schema: 1, platform: 'v9.9.9' }));
        process.env.UPDATE_FEED_FILE = feedFile;
        const result = await callAsAdmin<PlatformUpdatesWire>('platform_updates');
        expect(result.feedFreshness.status).toBe('invalid');
        expect(result.platformUpdate).toBeNull();
      });
    });

    describe('platform_status', () => {
      let backupDir: string;

      beforeEach(async () => {
        backupDir = await mkdtemp(path.join(tmpdir(), 'backup-marker-'));
      });

      afterEach(async () => {
        Reflect.deleteProperty(process.env, 'BACKUP_LAST_SUCCESS_FILE');
        await rm(backupDir, { recursive: true, force: true });
      });

      it('returns a well-formed status: known services, backup freshness, llmUsage30d shape', async () => {
        // D-28: the marker the backup service writes (deploy/backup/backup.sh), an hour old.
        const marker = path.join(backupDir, 'last-success');
        const stamp = new Date(Date.now() - 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        await writeFile(
          marker,
          `timestamp=${stamp}\ndb_dump=/data/backups/db/nexttime-x.dump size=1\nfiles_tar=/data/backups/files/files-x.tgz size=1\n`,
        );
        process.env.BACKUP_LAST_SUCCESS_FILE = marker;

        const result = await callAsAdmin<PlatformStatusWire>('platform_status');

        const byService = new Map(result.health.map((h) => [h.service, h]));
        expect(byService.has('kernel')).toBe(true);
        expect(byService.get('kernel')?.status).toBe('ok');
        expect(byService.get('postgres')?.status).toBe('ok');
        expect(byService.has('llm-proxy')).toBe(true);
        expect(byService.has('worker-supervisor')).toBe(true);
        // Loopback-only by design (packages/egress-proxy/src/index.ts) — never probed.
        expect(byService.get('egress-proxy')).toMatchObject({ status: 'unknown' });
        for (const entry of result.health) {
          expect(['ok', 'degraded', 'down', 'unknown']).toContain(entry.status);
        }

        expect(result.backup).toMatchObject({
          status: 'fresh',
          lastSuccessAt: new Date(stamp).toISOString(),
          stale: false,
          maxAgeHours: 26,
        });
        expect(result.llmUsage30d.windowDays).toBe(30);
        expect(result.llmUsage30d.totalInputTokens).toBeGreaterThanOrEqual(0);
        expect(result.llmUsage30d.totalOutputTokens).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(result.recentAudit)).toBe(true);
      }, 15_000);

      it('legacy 589: llmUsage30d counts the calls a provider was asked, not the ones llm-proxy refused', async () => {
        const principalId = await insertHumanPrincipal(workspaceId, 'usage-caller');
        const before = (await callAsAdmin<PlatformStatusWire>('platform_status')).llmUsage30d;
        await withWorkspace(
          pool,
          { workspaceId, principalId },
          async (client) => {
            const session = await client.query<{ id: string }>(
              `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
               values ($1, $2, 'entry', $2, 'active') returning id`,
              [workspaceId, principalId],
            );
            const sessionId = session.rows[0]?.id as string;
            const { privateKey } = await generateEphemeralHandleKeyPair();
            const issued = await issueHandle(client, {
              sessionId,
              scope: entryScope(),
              ttlSeconds: 3600,
              privateKey,
              basis: { kind: 'role', role: 'member', credential: null },
            });
            // Two refusals (no tokens, no cost) and one answered call.
            for (const [secondsAgo, status, scope, input, output, cost] of [
              [30, 'refused', 'workspace_daily_tokens', 0, 0, 0],
              [20, 'refused', 'workspace_daily_cost', 0, 0, 0],
              [10, 'completed', null, 100, 20, 0.001],
            ] as const) {
              await client.query(
                `insert into llm_usage (
                   workspace_id, session_id, jti, provider, model, input_tokens, output_tokens,
                   cost_usd, started_at, finished_at, status, request_id, refusal_scope
                 ) values ($1, $2, $3, 'example-provider', 'example-model', $4, $5, $6,
                           now() - make_interval(secs => $7), now(), $8, $9, $10)`,
                [
                  workspaceId,
                  sessionId,
                  issued.jti,
                  input,
                  output,
                  cost,
                  secondsAgo,
                  status,
                  randomUUID(),
                  scope,
                ],
              );
            }
          },
          { skipRoleSwitch: true },
        );

        const after = (await callAsAdmin<PlatformStatusWire>('platform_status')).llmUsage30d;
        expect(after.callCount).toBe(before.callCount + 1);
        expect(after.totalInputTokens).toBe(before.totalInputTokens + 100);
        expect(after.totalOutputTokens).toBe(before.totalOutputTokens + 20);
      }, 15_000);

      it('attachmentProcessing (AT4a, design 7.6): what the installed processor last found waiting, and nothing with none', async () => {
        // No background services in this file: no processor, so nothing was looked at.
        expect(
          (await callAsAdmin<PlatformStatusWire>('platform_status')).attachmentProcessing,
        ).toBe(null);
        const found = {
          processing: 2,
          oldestCreatedAt: '2026-12-11T00:00:00.000Z',
          observedAt: '2026-12-11T00:30:00.000Z',
        };
        // Only its last look is read: no sweep, no queue, no connection of the platform's own.
        const processor: AttachmentProcessor = {
          kick: () => {
            throw new Error('platform_status queued an attachment');
          },
          sweep: () => Promise.reject(new Error('platform_status swept')),
          idle: () => Promise.resolve(),
          lastSweep: () => found,
          parserConfigured: () => false,
          probeParser: () => Promise.reject(new Error('platform_status probed the parser')),
          parserHealth: () => null,
        };
        setAttachmentProcessor(processor);
        try {
          const status = await callAsAdmin<PlatformStatusWire>('platform_status');
          expect(status.attachmentProcessing).toEqual(found);
        } finally {
          unsetAttachmentProcessor(processor);
        }
      }, 15_000);

      it('health (AT4c, design 7.6): the attachment parser as last probed, read from memory, and absent with no parser', async () => {
        const before = await callAsAdmin<PlatformStatusWire>('platform_status');
        expect(before.health.map((h) => h.service)).not.toContain(ATTACHMENT_PARSER_SERVICE);
        let health: ServiceHealthWire | null = {
          service: ATTACHMENT_PARSER_SERVICE,
          status: 'down',
          detail: 'did not answer its health check at 2026-12-11T00:30:00.000Z: synthetic',
        };
        const processor: AttachmentProcessor = {
          kick: () => {
            throw new Error('platform_status queued an attachment');
          },
          sweep: () => Promise.reject(new Error('platform_status swept')),
          idle: () => Promise.resolve(),
          lastSweep: () => null,
          parserConfigured: () => health !== null,
          // platform_status reads the last probe; it never asks the parser itself.
          probeParser: () => {
            throw new Error('platform_status probed the parser');
          },
          parserHealth: () => health,
        };
        setAttachmentProcessor(processor);
        try {
          const listed = (await callAsAdmin<PlatformStatusWire>('platform_status')).health.filter(
            (h) => h.service === ATTACHMENT_PARSER_SERVICE,
          );
          expect(listed).toEqual([health]);
          // A kernel with no parser configured lists none: not "down", not "unknown".
          health = null;
          expect(
            (await callAsAdmin<PlatformStatusWire>('platform_status')).health.map((h) => h.service),
          ).not.toContain(ATTACHMENT_PARSER_SERVICE);
        } finally {
          unsetAttachmentProcessor(processor);
        }
      }, 15_000);

      it('a missing marker is an explicit unknown, and the call still succeeds', async () => {
        process.env.BACKUP_LAST_SUCCESS_FILE = path.join(backupDir, 'missing');
        const result = await callAsAdmin<PlatformStatusWire>('platform_status');
        expect(result.backup).toMatchObject({
          status: 'unknown',
          lastSuccessAt: null,
          stale: null,
        });
        expect(result.backup.detail).toContain('no backup marker');
      }, 15_000);
    });

    // S7-E E5 (P-D 剩余): `set_platform_default_model` — validated against the same catalog
    // `list_platform_models`/`create_workspace` read, deliberately its own capability rather than
    // part of `update_platform_settings`'s generic patch (E1's `activeRuntimeImage` precedent).
    describe('set_platform_default_model', () => {
      afterEach(async () => {
        // Global singleton — never leak a set default into a later test in this file.
        await pool.query(
          `update platform_settings set settings = settings - 'defaultEntryModel' where singleton`,
        );
      });

      it('rejects a model that is not in the llm-proxy catalog', async () => {
        await expectPlatformError(
          () => callAsAdmin('set_platform_default_model', { model: MODEL_UNKNOWN }),
          'unknown_model',
        );
      });

      it('sets the default and reflects it in get_platform_settings', async () => {
        const result = await callAsAdmin<PlatformSettingsWire>('set_platform_default_model', {
          model: MODEL_A,
        });
        expect(result.defaultEntryModel).toBe(MODEL_A);

        const settings = await callAsAdmin<PlatformSettingsWire>('get_platform_settings');
        expect(settings.defaultEntryModel).toBe(MODEL_A);
      });

      it('clears the default back to null (pi’s own default)', async () => {
        await callAsAdmin('set_platform_default_model', { model: MODEL_A });
        const cleared = await callAsAdmin<PlatformSettingsWire>('set_platform_default_model', {
          model: null,
        });
        expect(cleared.defaultEntryModel).toBeNull();
      });

      it('is audited like other settings writes', async () => {
        await callAsAdmin('set_platform_default_model', { model: MODEL_A });
        const audit = await pool.query<{ actor_user_id: string }>(
          `select actor_user_id from audit_records
             where action = 'set_platform_default_model' and workspace_id is null
             order by created_at desc limit 1`,
        );
        expect(audit.rows[0]?.actor_user_id).toBe(admin.id);
      });

      it('update_platform_settings no longer accepts defaultEntryModel', async () => {
        await expect(
          callAsAdmin('update_platform_settings', { defaultEntryModel: MODEL_A }),
        ).rejects.toMatchObject({ name: 'InvalidCapabilityParamsError' });
      });
    });
  },
);
