import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { DENY_ALL_FALLBACK_ALLOW, createEgressMapStore } from './egress-map.js';
import type { EgressMapStore } from './egress-map.js';
import { createResidentService } from './resident-service.js';
import {
  IMAGE_RUNTIME_CONTRACT_LABEL,
  RUNTIME_CONTRACT_VERSION,
  RuntimeImageIncompatibleError,
} from './runtime-contract.js';
import {
  type FakeDockerClient,
  createFakeDockerClient,
} from './test-support/fake-docker-client.js';
import { memoryHandleBindings } from './test-support/memory-handle-bindings.js';

/** A JWT-*shaped* (but unsigned/fake) Handle carrying only the `jti` claim `decodeHandleJtiUnsafe`
 *  reads — resident-service.ts never verifies the Handle's signature, only decodes `jti` for
 *  rotation detection (P2-5), so a real signed token isn't needed for these tests. */
function fakeHandle(jti: string): string {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'EdDSA' })}.${encode({ jti })}.fake-signature`;
}

/** Restamps alice's running container the way an older supervisor left it (`undefined`: no
 *  layout label at all). */
async function stampLayout(docker: FakeDockerClient, layout: string | undefined): Promise<void> {
  const state = await docker.inspectByName('nexttime-entry-alice');
  if (!state) throw new Error('container missing');
  const labels = state.labels as Record<string, string>;
  if (layout === undefined) Reflect.deleteProperty(labels, 'nexttime.runtime-contract');
  else labels['nexttime.runtime-contract'] = layout;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'worker-supervisor-resident-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** This container's own view of a principal's platform directory (host-paths.ts). */
function platformDir(principalId: string): string {
  return join(dir, 'workspaces', '.platform', 'principals', principalId);
}

function setup(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    NEXTTIME_DATA: '/host/data',
    LOCAL_DATA_DIR: dir,
    EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    ENTRY_IDLE_TIMEOUT_MS: '1000',
    ...overrides,
  });
  const docker = createFakeDockerClient();
  const egressMap = createEgressMapStore(config.egressSourceMapFile);
  const handleBindings = memoryHandleBindings();
  let clock = 0;
  const service = createResidentService({
    config,
    docker,
    handleBindings,
    egressMap,
    now: () => clock,
  });
  return {
    config,
    docker,
    egressMap,
    handleBindings,
    service,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe('resident-service spawn', () => {
  it('creates a fresh container on first spawn, restarts=0', async () => {
    const { service, docker } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(outcome.created).toBe(true);
    expect(outcome.restarts).toBe(0);
    expect(outcome.status).toBe('running');
    expect(docker.createCalls).toHaveLength(1);
    expect(docker.createCalls[0]?.name).toBe('nexttime-entry-alice');
  });

  it('creates the per-user workspace directory (I15) before spawning', async () => {
    const { service } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    // mkdirSync inside spawn() must not throw and must create the dir; a second spawn (which
    // hits the "already exists" path since mkdir is `recursive: true`) must not throw either.
    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' }),
    ).resolves.toBeDefined();
  });

  it('writes systemPrompt to the principal’s platform directory before spawning (S2.6)', async () => {
    const { service } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      systemPrompt: 'you are the entry agent',
    });

    const filePath = join(platformDir('alice'), 'system-prompt.md');
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toBe('you are the entry agent');
  });

  it('overwrites system-prompt.md when the content differs, leaves it alone when unchanged', async () => {
    const { service } = setup();
    const filePath = join(platformDir('alice'), 'system-prompt.md');

    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      systemPrompt: 'v1 prompt',
    });
    expect(readFileSync(filePath, 'utf8')).toBe('v1 prompt');

    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      systemPrompt: 'v2 prompt',
    });
    expect(readFileSync(filePath, 'utf8')).toBe('v2 prompt');
  });

  it('never writes system-prompt.md when systemPrompt is omitted — entrypoint.sh’s fallback applies', async () => {
    const { service } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    const filePath = join(platformDir('alice'), 'system-prompt.md');
    expect(existsSync(filePath)).toBe(false);
  });

  it('passes model through to the container spec as CMD (S2.6)', async () => {
    const { service, docker } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      model: 'example-provider/example-model',
    });

    expect(docker.createCalls[0]?.cmd).toEqual(['--model', 'example-provider/example-model']);
  });

  it('reuses a running container on the next spawn (idempotent, created=false)', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(second.restarts).toBe(0);
    expect(docker.createCalls).toHaveLength(1);
  });

  it('recreates and increments restarts when the previous container was killed', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    docker.simulateExternalKill('nexttime-entry-alice');

    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(true);
    expect(second.restarts).toBe(1);
    expect(second.containerId).not.toBe(first.containerId);
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice']);
    expect(docker.createCalls).toHaveLength(2);

    docker.simulateExternalKill('nexttime-entry-alice');
    const third = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(third.restarts).toBe(2);
  });

  it('unregisters the crashed container’s last-known egress IP promptly, from the in-memory registry (P2-7)', async () => {
    const { service, docker, egressMap } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(first.ip).toBeDefined();
    expect(egressMap.read()[first.ip as string]).toBeDefined();

    docker.simulateExternalKill('nexttime-entry-alice');
    // Docker itself has already cleared the crashed container's `ip` (ContainerState's own
    // contract) — this only works if resident-service.ts falls back to its own in-memory registry
    // for the last-known ip, not the (now-undefined) inspect result.
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    expect(egressMap.read()[first.ip as string]).toBeUndefined();
  });

  it('leaves the crashed container’s address alone once another container is registered there (legacy 169)', async () => {
    const { service, docker, egressMap } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    docker.simulateExternalKill('nexttime-entry-alice');
    // Docker gave the freed address to a Worker, registered before alice's next spawn.
    egressMap.register(first.ip as string, { sourceId: 'worker:ws-1:run-9' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    expect(egressMap.read()[first.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-9' });
  });

  it('does not recreate when the same jti-bearing Handle is presented again (P2-5)', async () => {
    const { service, docker } = setup();
    const handle = fakeHandle('jti-alpha');
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle });
    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(docker.createCalls).toHaveLength(1);
    expect(docker.stopCalls).toHaveLength(0);
  });

  it('recreates (does not reuse) a running container when the incoming Handle jti differs from the label (P2-5 rotation)', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-old'),
    });
    expect(first.created).toBe(true);
    expect(docker.createCalls[0]?.labels['nexttime.handle-jti']).toBe('jti-old');

    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-new'),
    });
    expect(second.created).toBe(true);
    expect(second.containerId).not.toBe(first.containerId);
    expect(second.restarts).toBe(1);
    // Gracefully stopped (not force-killed) before being removed and recreated.
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-alice', timeoutSeconds: 10 }]);
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice']);
    expect(docker.createCalls).toHaveLength(2);
    expect(docker.createCalls[1]?.labels['nexttime.handle-jti']).toBe('jti-new');
  });

  it('unregisters the old container’s egress IP when recreating due to rotation', async () => {
    const { service, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-old'),
    });
    expect(first.ip).toBeDefined();
    expect(egressMap.read()[first.ip as string]).toBeDefined();

    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-new'),
    });
    // The old IP must no longer be registered — it belonged to the now-removed container.
    expect(egressMap.read()[first.ip as string]).toBeUndefined();
  });

  it('a rotation leaves the old address to a container registered there since (legacy 169)', async () => {
    const { service, docker, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-old'),
    });
    const stop = docker.stop.bind(docker);
    docker.stop = async (name, timeout) => {
      await stop(name, timeout);
      // Docker hands the released address to a Worker before the rotation unregisters.
      egressMap.register(first.ip as string, { sourceId: 'worker:ws-1:run-9' });
    };

    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-new'),
    });

    expect(egressMap.read()[first.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-9' });
  });

  it('does not force a recreation when the Handle is not a decodable JWT (plain string, e.g. "h")', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(docker.createCalls).toHaveLength(1);
  });

  it('does not force a recreation on first spawn (no existing label to compare against)', async () => {
    const { service, docker } = setup();
    const outcome = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: fakeHandle('jti-first'),
    });
    expect(outcome.created).toBe(true);
    expect(docker.stopCalls).toHaveLength(0);
  });

  it('keeps separate containers and workspaces per principal', async () => {
    const { service, docker } = setup();
    const alice = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const bob = await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'h' });
    expect(alice.containerId).not.toBe(bob.containerId);
    expect(docker.createCalls[0]?.binds[0]).toBe('/host/data/workspaces/alice:/workspace');
    expect(docker.createCalls[1]?.binds[0]).toBe('/host/data/workspaces/bob:/workspace');
  });

  it('registers the spawned container IP in the egress source map as entry:<ws>:<principal>', async () => {
    const { service, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const map = egressMap.read();
    expect(outcome.ip).toBeDefined();
    expect(map[outcome.ip as string]).toEqual({ sourceId: 'entry:ws-1:alice' });
  });

  it('registers egressDeny alongside sourceId when the definition declares one (feat/egress-definition-lists)', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['blocked.example.com'],
    });
    const map = egressMap.read();
    expect(map[outcome.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['blocked.example.com'],
    });
    expect(docker.createCalls[0]?.labels['nexttime.egress-deny']).toBe('blocked.example.com');
  });

  it('refreshes egressDeny on every reuse spawn, not just on (re)create', async () => {
    const { service, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['first.example.com'],
    });
    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['first.example.com'],
    });

    // Same still-running container (reuse path) — a newly published definition version's list
    // must still take effect without a container restart.
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['second.example.com'],
    });
    expect(second.created).toBe(false);
    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['second.example.com'],
    });
  });

  it('pre-creates the workspace and platform directories before asking Docker to create the container', async () => {
    // Both are bind sources; Docker would create a missing one as root (host verification S1.5a
    // found that blocking the non-root entry container). Created as this process's own uid.
    const { service, config } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(statSync(join(config.localDataDir, 'workspaces', 'alice')).isDirectory()).toBe(true);
    expect(statSync(platformDir('alice')).isDirectory()).toBe(true);
    // Nothing pi loads is written into the workspace any more (STATUS leftover 422).
    expect(existsSync(join(config.localDataDir, 'workspaces', 'alice', '.pi'))).toBe(false);
    expect(existsSync(join(config.localDataDir, 'workspaces', 'alice', '.nexttime'))).toBe(false);
  });

  it('refuses an image that does not speak this supervisor’s mount layout and leaves the running container alone', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    docker.registerImage({
      id: 'sha256:old',
      tags: ['nexttime-ai-worker-runtime:before-422'],
      created: '2026-10-01T00:00:00Z',
      labels: { 'ai.nexttime.pi-version': '1.1.0' },
    });
    await expect(
      service.spawn({
        workspaceId: 'ws-1',
        principalId: 'alice',
        handle: 'h',
        image: 'nexttime-ai-worker-runtime:before-422',
      }),
    ).rejects.toBeInstanceOf(RuntimeImageIncompatibleError);
    // The image change would have forced a recreate; refused before anything was torn down.
    expect(docker.stopCalls).toEqual([]);
    expect(docker.removeCalls).toEqual([]);
    expect(docker.createCalls).toHaveLength(1);
    expect((await service.status('alice'))?.containerId).toBe(first.containerId);
  });

  it('recreates a running container an older supervisor started (old mount layout), even on the same image', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(docker.createCalls[0]?.labels['nexttime.runtime-contract']).toBe(
      RUNTIME_CONTRACT_VERSION,
    );
    // What a container from before the whitelist start looks like: no layout label at all.
    await stampLayout(docker, undefined);

    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(true);
    expect(second.containerId).not.toBe(first.containerId);
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-alice', timeoutSeconds: 10 }]);
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice']);
    expect(docker.createCalls[1]?.labels['nexttime.runtime-contract']).toBe(
      RUNTIME_CONTRACT_VERSION,
    );

    // Any other value is just as stale.
    await stampLayout(docker, '1');
    const third = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(third.created).toBe(true);
    expect(docker.createCalls).toHaveLength(3);
  });

  it('drops a withdrawn entry prompt when the container is recreated, never under a running one', async () => {
    const { service, docker } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      systemPrompt: 'published prompt',
    });
    const promptFile = join(platformDir('alice'), 'system-prompt.md');
    expect(readFileSync(promptFile, 'utf8')).toBe('published prompt');

    // The entry definition is withdrawn: the reused container was started on that file.
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(docker.createCalls).toHaveLength(1);
    expect(existsSync(promptFile)).toBe(true);

    // The next container starts on the image's default prompt.
    await stampLayout(docker, undefined);
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(docker.createCalls).toHaveLength(2);
    expect(existsSync(promptFile)).toBe(false);
  });

  it('keeps reusing an old-layout container when the requested image could not replace it', async () => {
    const { service, docker, config } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await stampLayout(docker, undefined);
    // The active image is itself from before the whitelist start.
    docker.registerImage({
      id: 'sha256:old',
      tags: [config.workerImage],
      created: '2026-10-01T00:00:00Z',
      labels: { 'ai.nexttime.pi-version': '1.1.0' },
    });

    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(docker.stopCalls).toEqual([]);
    expect(docker.removeCalls).toEqual([]);
    expect(docker.createCalls).toHaveLength(1);
    expect((await service.status('alice'))?.containerId).toBe(first.containerId);

    // Not when something else also asks for the recreate: the new Skills set must not be skipped.
    await expect(
      service.spawn({
        workspaceId: 'ws-1',
        principalId: 'alice',
        handle: 'h',
        skillsInline: [{ name: 'demo', files: { 'SKILL.md': '# demo' } }],
      }),
    ).rejects.toBeInstanceOf(RuntimeImageIncompatibleError);
    expect(docker.stopCalls).toEqual([]);
    expect(docker.removeCalls).toEqual([]);
  });

  it('reads the image through the images connection, and spawns anyway when that read fails', async () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/host/data',
      LOCAL_DATA_DIR: dir,
      EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    });
    const docker = createFakeDockerClient();
    const imagesDocker = createFakeDockerClient();
    imagesDocker.registerImage({
      id: 'sha256:new',
      tags: ['nexttime-ai-worker-runtime:after-422'],
      created: '2026-10-23T00:00:00Z',
      labels: { [IMAGE_RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT_VERSION },
    });
    // The container connection cannot read images (docker-socket-proxy refuses them).
    docker.inspectImage = async () => {
      throw new Error('403 Forbidden');
    };
    const service = createResidentService({
      config,
      docker,
      imagesDocker,
      handleBindings: memoryHandleBindings(),
      egressMap: createEgressMapStore(config.egressSourceMapFile),
    });
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:after-422',
    });
    expect(docker.createCalls).toHaveLength(1);

    imagesDocker.inspectImage = async () => {
      throw new Error('images proxy unreachable');
    };
    await service.reclaim('alice');
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:after-422',
    });
    expect(docker.createCalls).toHaveLength(2);
  });

  it('spawn still succeeds when the egress map store throws (best-effort registration)', async () => {
    const { config, docker } = setup();
    const throwingEgressMap: EgressMapStore = {
      register: () => {
        throw new Error('EACCES: permission denied');
      },
      unregister: () => {
        throw new Error('EACCES: permission denied');
      },
      read: () => ({}),
    };
    const service = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap: throwingEgressMap,
    });
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(outcome.created).toBe(true);
    expect(outcome.status).toBe('running');
  });
});

describe('resident-service spawn — S7-E active runtime image (E1/E2)', () => {
  it('creates the container with the given image, stamped onto the image label', async () => {
    const { service, docker } = setup();
    const outcome = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v2',
    });
    expect(outcome.created).toBe(true);
    expect(docker.createCalls[0]?.image).toBe('nexttime-ai-worker-runtime:v2');
    expect(docker.createCalls[0]?.labels['nexttime.image']).toBe('nexttime-ai-worker-runtime:v2');
  });

  it('falls back to config.workerImage when no image is given', async () => {
    const { service, docker, config } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(docker.createCalls[0]?.image).toBe(config.workerImage);
    expect(docker.createCalls[0]?.labels['nexttime.image']).toBe(config.workerImage);
  });

  it('reuses a running container when the image is unchanged across spawns', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v2',
    });
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v2',
    });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(docker.createCalls).toHaveLength(1);
  });

  it('recreates (does not reuse) a running container when the active image changes (E2 spec-drift rebuild)', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v1',
    });
    expect(first.created).toBe(true);
    expect(docker.createCalls[0]?.image).toBe('nexttime-ai-worker-runtime:v1');

    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v2',
    });
    expect(second.created).toBe(true);
    expect(second.containerId).not.toBe(first.containerId);
    expect(second.restarts).toBe(1);
    // Gracefully stopped (not force-killed) before being removed and recreated — same shape the
    // Handle-rotation/skillsInline-change recreate paths already use.
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-alice', timeoutSeconds: 10 }]);
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice']);
    expect(docker.createCalls).toHaveLength(2);
    expect(docker.createCalls[1]?.image).toBe('nexttime-ai-worker-runtime:v2');
    expect(docker.createCalls[1]?.labels['nexttime.image']).toBe('nexttime-ai-worker-runtime:v2');
  });

  it('does not force a recreation on first spawn (no existing label to compare against)', async () => {
    const { service, docker } = setup();
    const outcome = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v1',
    });
    expect(outcome.created).toBe(true);
    expect(docker.createCalls).toHaveLength(1);
  });
});

describe('resident-service list / listImages (S7-E inventory)', () => {
  it('list() returns every entry container with its principal/workspace/image/imageId', async () => {
    const { service } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      image: 'nexttime-ai-worker-runtime:v1',
    });
    const inventory = await service.list();
    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toMatchObject({
      principalId: 'alice',
      workspaceId: 'ws-1',
      running: true,
      status: 'running',
      image: 'nexttime-ai-worker-runtime:v1',
    });
    expect(inventory[0]?.imageId).toBe('sha256:fake-nexttime-ai-worker-runtime:v1');
  });

  it('list() reports imageId undefined for a stopped container', async () => {
    const { service, docker } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await service.stop('alice');
    const inventory = await service.list();
    expect(inventory[0]?.running).toBe(false);
    expect(inventory[0]?.imageId).toBeUndefined();
    // sanity: the fake actually recorded the stop
    expect(docker.stopCalls).toHaveLength(1);
  });

  it('listImages() forwards to docker.listImages filtered by the pi-version label, plus this process’s own config.workerImage as defaultImage (S7-E)', async () => {
    const { service, docker, config } = setup();
    docker.registerImage({
      id: 'sha256:abc',
      tags: ['nexttime-ai-worker-runtime:v1'],
      created: '2026-09-22T00:00:00.000Z',
      labels: { 'ai.nexttime.pi-version': '0.84.4' },
    });
    docker.registerImage({
      id: 'sha256:def',
      tags: ['some-unrelated-image:latest'],
      created: '2026-09-22T00:00:00.000Z',
      labels: {},
    });
    const result = await service.listImages();
    expect(result.defaultImage).toBe(config.workerImage);
    expect(result.images).toEqual([
      {
        id: 'sha256:abc',
        tags: ['nexttime-ai-worker-runtime:v1'],
        created: '2026-09-22T00:00:00.000Z',
        labels: { 'ai.nexttime.pi-version': '0.84.4' },
      },
    ]);
    // P1-a hotfix (post-v0.16.0 review): `allowedImages` is `config.taskImageAllowlist` verbatim
    // — the same static list `isImageAllowed`/`/task/spawn`/`/resident/spawn` already enforce, so
    // the kernel can reject a `set_active_runtime_image` target that would 403 at spawn time
    // instead of only discovering it later.
    expect(result.allowedImages).toEqual(config.taskImageAllowlist);
    // Leftover 422: the contract label value this supervisor requires, so the kernel can refuse to
    // make an image active that every spawn would then 409.
    expect(result.runtimeContract).toBe(RUNTIME_CONTRACT_VERSION);
  });

  it('listImages() reports allowedImages additively from WORKER_IMAGE_ALLOWLIST, not just config.workerImage (P1-a hotfix)', async () => {
    const { service, config } = setup({ WORKER_IMAGE_ALLOWLIST: 'nexttime-ai-worker-runtime:v1' });
    const result = await service.listImages();
    // P1-a review follow-up (PR #233): config.workerImage itself stays raw — `taskImageAllowlist`
    // (what listImages() actually reports) is the normalized form, Docker's own implicit :latest.
    expect(config.workerImage).toBe('nexttime-ai-worker-runtime');
    expect(result.allowedImages).toEqual([
      'nexttime-ai-worker-runtime:latest',
      'nexttime-ai-worker-runtime:v1',
    ]);
  });

  // v0.16.2 (fix/supervisor-images-proxy): listImages() must read through the dedicated
  // `imagesDocker` dependency (docker-socket-proxy-images), never the container-lifecycle
  // `docker` client (docker-socket-proxy, which refuses them) — see `ResidentServiceDeps.imagesDocker`'s
  // own doc comment. Two distinct fakes here (not `setup()`'s shared one) so a passing assertion
  // can only mean the images call actually went through the second client.
  it('listImages() reads from imagesDocker, not docker, when the two are distinct clients (S7-E / v0.16.2)', async () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/host/data',
      LOCAL_DATA_DIR: dir,
      EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    });
    const docker = createFakeDockerClient();
    const imagesDocker = createFakeDockerClient();
    imagesDocker.registerImage({
      id: 'sha256:only-on-images-client',
      tags: ['nexttime-ai-worker-runtime:v9'],
      created: '2026-09-23T00:00:00.000Z',
      labels: { 'ai.nexttime.pi-version': '0.84.4' },
    });
    // Registered on the *wrong* (container-lifecycle) client — must never show up below.
    docker.registerImage({
      id: 'sha256:only-on-container-client',
      tags: ['nexttime-ai-worker-runtime:v-wrong'],
      created: '2026-09-23T00:00:00.000Z',
      labels: { 'ai.nexttime.pi-version': '0.84.4' },
    });
    const egressMap = createEgressMapStore(config.egressSourceMapFile);
    const service = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      imagesDocker,
      egressMap,
    });

    const result = await service.listImages();

    expect(result.images).toEqual([
      {
        id: 'sha256:only-on-images-client',
        tags: ['nexttime-ai-worker-runtime:v9'],
        created: '2026-09-23T00:00:00.000Z',
        labels: { 'ai.nexttime.pi-version': '0.84.4' },
      },
    ]);
  });

  it('listImages() falls back to docker when imagesDocker is not provided (backward compatible with a single-connection caller)', async () => {
    const { service, docker } = setup();
    docker.registerImage({
      id: 'sha256:shared-client',
      tags: ['nexttime-ai-worker-runtime:v1'],
      created: '2026-09-23T00:00:00.000Z',
      labels: { 'ai.nexttime.pi-version': '0.84.4' },
    });
    const result = await service.listImages();
    expect(result.images).toEqual([
      {
        id: 'sha256:shared-client',
        tags: ['nexttime-ai-worker-runtime:v1'],
        created: '2026-09-23T00:00:00.000Z',
        labels: { 'ai.nexttime.pi-version': '0.84.4' },
      },
    ]);
  });
});

describe('resident-service spawn — S3.13 skillsInline', () => {
  const SKILL = { name: 'writing-tips', files: { 'SKILL.md': '# writing tips\n\nbody' } };

  it('writes skillsInline[] under skills/<name>/ in the platform directory on first spawn', async () => {
    const { service } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });

    const filePath = join(platformDir('alice'), 'skills', 'writing-tips', 'SKILL.md');
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toBe('# writing tips\n\nbody');
  });

  it('stamps hashSkillsInline(skillsInline) onto the skills-hash label', async () => {
    const { docker } = setup();
    const service = createResidentService({
      handleBindings: memoryHandleBindings(),
      config: loadConfig({
        NEXTTIME_DATA: '/host/data',
        LOCAL_DATA_DIR: dir,
        EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
      }),
      docker,
      egressMap: createEgressMapStore(join(dir, 'egress-sources.json')),
    });
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });
    const label = docker.createCalls[0]?.labels['nexttime.skills-hash'];
    expect(label).toBeDefined();
    expect(label).not.toBe('');
  });

  it('stamps the empty-string skills-hash label when no Skill is given', async () => {
    const { service, docker } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(docker.createCalls[0]?.labels['nexttime.skills-hash']).toBe('');
  });

  it('reuses a running container when skillsInline is unchanged across spawns', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });
    expect(second.created).toBe(false);
    expect(second.containerId).toBe(first.containerId);
    expect(docker.createCalls).toHaveLength(1);
  });

  it('recreates (does not reuse) a running container when skillsInline changes — the gate scope stays identical', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });
    expect(first.created).toBe(true);

    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL, { name: 'other-skill', files: { 'SKILL.md': '# other' } }],
    });
    expect(second.created).toBe(true);
    expect(second.containerId).not.toBe(first.containerId);
    expect(second.restarts).toBe(1);
    expect(docker.createCalls).toHaveLength(2);
  });

  it('recreates when a Skill is removed (skillsInline becomes empty) — never leaves a stale Skill mounted', async () => {
    const { service, docker } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      skillsInline: [SKILL],
    });
    const filePath = join(platformDir('alice'), 'skills', 'writing-tips', 'SKILL.md');
    expect(existsSync(filePath)).toBe(true);

    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(second.created).toBe(true); // recreated — the running container's Skill mount was stale
    expect(docker.createCalls).toHaveLength(2);
    // The stale Skill directory is gone — a removed Skill must never linger on disk.
    expect(existsSync(filePath)).toBe(false);
  });
});

describe('resident-service stop', () => {
  it('stops the container and unregisters its egress IP', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await service.stop('alice');

    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-alice', timeoutSeconds: 10 }]);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
  });

  it('a stop after a restart leaves the address to a container registered there since (legacy 169)', async () => {
    const { config, docker, egressMap, service } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    // A restarted supervisor that has not reconciled yet knows the container only from Docker,
    // its workspace only from the container's label.
    const restarted = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const stop = docker.stop.bind(docker);
    docker.stop = async (name, timeout) => {
      await stop(name, timeout);
      // Docker hands the released address to a Worker before the stop unregisters.
      egressMap.register(outcome.ip as string, { sourceId: 'worker:ws-1:run-9' });
    };

    await restarted.stop('alice');

    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-9' });
  });

  it('is a no-op when nothing is running for that principal', async () => {
    const { service, docker } = setup();
    await expect(service.stop('nobody')).resolves.toBeUndefined();
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-nobody', timeoutSeconds: 10 }]);
  });

  it('stop still succeeds when the egress map store throws (best-effort unregistration)', async () => {
    const { config, docker } = setup();
    const throwingEgressMap: EgressMapStore = {
      register: () => {},
      unregister: () => {
        throw new Error('EACCES: permission denied');
      },
      read: () => ({}),
    };
    const service = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap: throwingEgressMap,
    });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await expect(service.stop('alice')).resolves.toBeUndefined();
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-entry-alice', timeoutSeconds: 10 }]);
  });
});

describe('resident-service reclaim (S8 W5 leftover 77)', () => {
  it('force-removes the container (not just stop) and deletes the workspace and platform directories', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const workspaceDir = join(dir, 'workspaces', 'alice');
    expect(existsSync(workspaceDir)).toBe(true);
    expect(existsSync(platformDir('alice'))).toBe(true);

    await service.reclaim('alice');

    // S11 AA4c-2: every kind of resident container the Principal may have.
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice', 'nexttime-admin-alice']);
    expect(docker.stopCalls).toEqual([]); // reclaim never calls stop() — remove() force-stops
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
    expect(existsSync(workspaceDir)).toBe(false);
    expect(existsSync(platformDir('alice'))).toBe(false);
    expect(await service.status('alice')).toBeUndefined();
  });

  it('a reclaim after a restart leaves the address to a container registered there since (legacy 169)', async () => {
    const { config, docker, egressMap, service } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    // A restarted supervisor that has not reconciled yet knows the container's workspace only
    // from its label.
    const restarted = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const remove = docker.remove.bind(docker);
    docker.remove = async (name) => {
      await remove(name);
      if (name === 'nexttime-entry-alice') {
        // Docker hands the released address to a Worker before the reclaim unregisters.
        egressMap.register(outcome.ip as string, { sourceId: 'worker:ws-1:run-9' });
      }
    };

    await restarted.reclaim('alice');

    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-9' });
  });

  it('is a no-op when nothing was ever spawned for that principal (no container, no directory)', async () => {
    const { service, docker } = setup();
    await expect(service.reclaim('nobody')).resolves.toBeUndefined();
    expect(docker.removeCalls).toEqual(['nexttime-entry-nobody', 'nexttime-admin-nobody']);
  });

  it('still removes the container when the workspace directory was already gone', async () => {
    const { service, docker } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    rmSync(join(dir, 'workspaces', 'alice'), { recursive: true, force: true });

    await expect(service.reclaim('alice')).resolves.toBeUndefined();
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice', 'nexttime-admin-alice']);
  });
});

describe('resident-service status', () => {
  it('returns undefined when nothing has been spawned', async () => {
    const { service } = setup();
    expect(await service.status('nobody')).toBeUndefined();
  });

  it('reports running/status/restarts/ip after spawn', async () => {
    const { service } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const status = await service.status('alice');
    expect(status).toMatchObject({
      principalId: 'alice',
      containerId: outcome.containerId,
      ip: outcome.ip,
      running: true,
      status: 'running',
      restarts: 0,
    });
  });
});

describe('resident-service touch / idle sweep', () => {
  it('touch refreshes the idle clock and returns true; false for an unknown principal', async () => {
    const { service } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(await service.touch('alice')).toBe(true);
    expect(await service.touch('nobody')).toBe(false);
  });

  it('sweepIdle stops containers untouched past ENTRY_IDLE_TIMEOUT_MS and leaves recent ones', async () => {
    const { service, docker, advanceClock } = setup({ ENTRY_IDLE_TIMEOUT_MS: '1000' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    advanceClock(500);
    await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'h' }); // touches bob at t=500

    advanceClock(600); // t=1100: alice idle 1100ms (>1000), bob idle 600ms (<1000)
    await service.sweepIdle();

    expect(docker.stopCalls.map((c) => c.name)).toEqual(['nexttime-entry-alice']);
    expect((await service.status('alice'))?.running).toBe(false);
    expect((await service.status('bob'))?.running).toBe(true);
  });

  it('touch after a sweepIdle stop re-registers the principal via the recovery path is not needed — spawn recreates it', async () => {
    const { service, docker, advanceClock } = setup({ ENTRY_IDLE_TIMEOUT_MS: '1000' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    advanceClock(1100);
    await service.sweepIdle();
    expect(docker.stopCalls).toHaveLength(1);

    const respawned = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
    });
    expect(respawned.created).toBe(true);
    expect(respawned.restarts).toBe(1);
  });
});

describe('resident-service reconcile', () => {
  it('re-registers running containers found by label after a simulated supervisor restart', async () => {
    const { config, docker, egressMap } = setup();
    const first = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const outcome = await first.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    // Simulate this supervisor process restarting: a brand new service instance, same docker +
    // egress-map backends, empty in-memory registry.
    egressMap.unregister(outcome.ip as string, undefined); // pretend the file was also reset/lost
    const second = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();

    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'entry:ws-1:alice' });
    // reconcile() also seeds the idle-timeout registry for every running container it finds, not
    // just the egress map — so touch() finds it directly, no recovery-path inspectByName needed.
    expect(await second.touch('alice')).toBe(true);
  });

  it('touch recovers a principal via inspectByName even without calling reconcile first', async () => {
    const { config, docker, egressMap } = setup();
    const first = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await first.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    const second = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    expect(await second.touch('alice')).toBe(true);
  });

  it('does not register anything for a stopped container', async () => {
    const { config, docker, egressMap } = setup();
    const first = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await first.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await first.stop('alice');

    const second = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await expect(second.reconcile()).resolves.toBeUndefined();
    expect(await second.touch('alice')).toBe(false);
  });

  it('restores egressDeny from the container label after a simulated supervisor restart (feat/egress-definition-lists)', async () => {
    const { config, docker, egressMap } = setup();
    const first = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const outcome = await first.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['blocked.example.com'],
    });

    // Simulate a supervisor restart: fresh service instance, and pretend the source-map file
    // itself was also lost — reconcile() must restore the deny list from the container's own
    // label, not merely re-register a bare sourceId (which would silently widen egress).
    egressMap.unregister(outcome.ip as string, undefined);
    const second = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();

    expect(egressMap.read()[outcome.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['blocked.example.com'],
    });
  });

  it('reconcile() unions the label with a tightening a reuse already applied, instead of reverting to it (遗留22 / code-review-2026-09-10.md §3.5)', async () => {
    const { service, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['old.example.com'],
    });

    // Reuse: the definition now publishes a wider (more restrictive) list. It applies live to
    // SOURCE_MAP_FILE without a restart (created: false) — the container's own
    // EGRESS_DENY_LABEL still only says 'old.example.com', it was never able to catch up.
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['old.example.com', 'new.example.com'],
    });
    expect(second.created).toBe(false);
    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['old.example.com', 'new.example.com'],
    });

    // A docker-events reconnect (docker-events.ts's own doc comment: reconcile() re-runs after
    // every reconnect) must not revert SOURCE_MAP_FILE back to the label's own, narrower list.
    await service.reconcile();

    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['old.example.com', 'new.example.com'],
    });
  });

  it('spawn() folds an earlier reuse’s untracked egressDeny tightening into the recreate decision on the next reuse, re-stamping the label (遗留22)', async () => {
    const { service, docker } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com'],
    });
    expect(first.created).toBe(true);
    expect(docker.createCalls[0]?.labels['nexttime.egress-deny']).toBe('a.example.com');

    // First reuse: applies live, no restart — same "refreshes egressDeny on every reuse spawn"
    // guarantee the earlier feat/egress-definition-lists tests above already cover.
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com', 'b.example.com'],
    });
    expect(second.created).toBe(false);
    expect(docker.createCalls).toHaveLength(1);

    // Second reuse: the label is now stale relative to what the *previous* reuse already
    // applied ('b.example.com' isn't on it) — this call detects that drift and folds it into
    // the recreate decision so the label gets re-stamped, converging label and reality.
    const third = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com', 'b.example.com'],
    });
    expect(third.created).toBe(true);
    expect(third.containerId).not.toBe(second.containerId);
    expect(docker.createCalls).toHaveLength(2);
    expect(docker.createCalls[1]?.labels['nexttime.egress-deny']).toBe(
      'a.example.com,b.example.com',
    );
  });

  it('spawn() also converges a legitimate loosening — reconcile()’s own union alone never would (遗留22, symmetric drift)', async () => {
    const { service, docker, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com', 'b.example.com'],
    });
    expect(first.created).toBe(true);
    expect(docker.createCalls[0]?.labels['nexttime.egress-deny']).toBe(
      'a.example.com,b.example.com',
    );

    // A legitimate loosening: the definition drops 'b.example.com'. Applies live, no restart —
    // the same "refreshes egressDeny on every reuse spawn" guarantee a tightening gets.
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com'],
    });
    expect(second.created).toBe(false);
    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['a.example.com'],
    });

    // A docker-events reconnect lands in between: reconcile()'s own union (label ∪ file) is
    // safety-biased toward denial, so on its own it re-adds 'b.example.com' back — the documented
    // trade-off (reconcile() can only ever add, never converge a loosening by itself).
    await service.reconcile();
    expect(egressMap.read()[first.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['a.example.com', 'b.example.com'],
    });

    // Republishing the same loosened list again: this reuse's own drift check compares against
    // what the *previous reuse* actually applied ('a.example.com' only — RegistryEntry, not
    // SOURCE_MAP_FILE, so reconcile()'s intervening write above never touched it), which the
    // label ('a.example.com,b.example.com') still disagrees with — folds into the recreate
    // decision, re-stamping the label with the currently published (loosened) list.
    const third = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      egressDeny: ['a.example.com'],
    });
    expect(third.created).toBe(true);
    expect(third.containerId).not.toBe(second.containerId);
    expect(docker.createCalls).toHaveLength(2);
    expect(docker.createCalls[1]?.labels['nexttime.egress-deny']).toBe('a.example.com');

    // The label now matches reality — a further reconnect no longer resurrects 'b.example.com'.
    await service.reconcile();
    expect(egressMap.read()[third.ip as string]).toEqual({
      sourceId: 'entry:ws-1:alice',
      deny: ['a.example.com'],
    });
  });

  it('does not reset an already-known principal’s idle clock on a repeated reconcile (feat/egress-docker-events)', async () => {
    // docker-events.ts re-runs reconcile() after every reconnect — a flapping proxy connection
    // must not keep resetting lastTouchedAt to "now", which would silently disable sweepIdle for
    // as long as the flapping continues.
    const { service, docker, advanceClock } = setup({ ENTRY_IDLE_TIMEOUT_MS: '1000' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' }); // touched at t=0

    advanceClock(600);
    await service.reconcile(); // simulates a docker-events reconnect's reconcile pass at t=600 —
    // must NOT bump alice's lastTouchedAt from 0 to 600

    advanceClock(500); // t=1100: 1100ms since the real (t=0) touch, only 500ms since t=600
    await service.sweepIdle();

    // Before the fix, reconcile() would have reset lastTouchedAt to 600, making alice look only
    // 500ms idle (< 1000ms timeout) and survive the sweep — this asserts she doesn't.
    expect(docker.stopCalls.map((c) => c.name)).toEqual(['nexttime-entry-alice']);
  });
});

describe('resident-service notifyContainerExited (feat/egress-docker-events)', () => {
  it('unregisters egress and drops the registry entry once the container is confirmed not running', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(egressMap.read()[outcome.ip as string]).toBeDefined();

    docker.simulateExternalKill('nexttime-entry-alice'); // the container has actually died
    const handled = await service.notifyContainerExited(outcome.containerId, 'die');

    expect(handled).toBe(true);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
    // The registry entry is gone — touch()'s recovery path re-inspects Docker directly and finds
    // it not running.
    expect(await service.touch('alice')).toBe(false);
  });

  it('does not unregister a container that is still running (Docker’s kill fires on signal-sent, not on exit)', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    // No simulateExternalKill — the fake container is still "running", mirroring a `docker stop`
    // whose SIGTERM was just sent but hasn't taken effect yet.
    const handled = await service.notifyContainerExited(outcome.containerId, 'kill');

    expect(handled).toBe(false);
    expect(egressMap.read()[outcome.ip as string]).toBeDefined();
    expect(await service.touch('alice')).toBe(true);
  });

  it('is idempotent — a second event for the same already-unregistered container is a no-op', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    docker.simulateExternalKill('nexttime-entry-alice');

    expect(await service.notifyContainerExited(outcome.containerId, 'die')).toBe(true);
    expect(await service.notifyContainerExited(outcome.containerId, 'destroy')).toBe(false);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
  });

  it('is a no-op for an unrecognized containerId', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });

    const handled = await service.notifyContainerExited('not-a-known-container-id', 'die');

    expect(handled).toBe(false);
    expect(egressMap.read()[outcome.ip as string]).toBeDefined();
    expect(await service.touch('alice')).toBe(true);
  });
});

describe('resident-service Handle binding (the Handle never enters the container)', () => {
  const tokenA = fakeHandle('jti-a');
  const tokenB = fakeHandle('jti-b');

  it('binds the Handle to the new container address and keeps it out of the container spec', async () => {
    const { service, docker, handleBindings } = setup();
    const outcome = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: tokenA,
    });
    expect(handleBindings.snapshot().get(outcome.ip as string)).toMatchObject({
      handle: tokenA,
      sourceId: 'entry:ws-1:alice',
      containerId: outcome.containerId,
    });
    const spec = docker.createCalls[0];
    expect(spec?.env).toContain('CAPABILITY_HANDLE=source-bound');
    expect(JSON.stringify(spec)).not.toContain(tokenA);
  });

  it('rebinds a reused container to the incoming Handle', async () => {
    const { service, handleBindings } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h1' });
    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h2' });
    expect(second.created).toBe(false);
    expect(handleBindings.snapshot().get(first.ip as string)?.handle).toBe('h2');
  });

  it('moves the binding to the new address when a rotated Handle recreates the container', async () => {
    const { service, handleBindings } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: tokenA,
    });
    const second = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: tokenB,
    });
    expect(second.created).toBe(true);
    const bindings = handleBindings.snapshot();
    expect(bindings.has(first.ip as string)).toBe(false);
    expect(bindings.get(second.ip as string)?.handle).toBe(tokenB);
  });

  it('unbinds on stop and on a confirmed container exit', async () => {
    const { service, docker, handleBindings } = setup();
    const first = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await service.stop('alice');
    expect(handleBindings.snapshot().size).toBe(0);

    const second = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    expect(handleBindings.snapshot().has(second.ip as string)).toBe(true);
    docker.simulateExternalKill('nexttime-entry-alice');
    await service.notifyContainerExited(second.containerId, 'die');
    expect(handleBindings.snapshot().size).toBe(0);
    expect(first.ip).not.toBe(second.ip);
  });

  it('unbinds on the idle sweep', async () => {
    const { service, handleBindings, advanceClock } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    advanceClock(2000);
    await service.sweepIdle();
    expect(handleBindings.snapshot().size).toBe(0);
  });

  it('fails the spawn when the Handle cannot be bound — a container without its binding is unusable, and is removed', async () => {
    const config = loadConfig({ NEXTTIME_DATA: '/host/data', LOCAL_DATA_DIR: dir });
    const docker = createFakeDockerClient();
    const service = createResidentService({
      config,
      docker,
      handleBindings: memoryHandleBindings({ failBind: true }),
      egressMap: createEgressMapStore(join(dir, 'egress-sources.json')),
    });
    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' }),
    ).rejects.toThrow(/EACCES/);
    expect(docker.removeCalls).toEqual(['nexttime-entry-alice']);
    expect(await docker.inspectByName('nexttime-entry-alice')).toBeUndefined();
  });

  it('address reuse: a new container at a crashed container’s address replaces its stale binding', async () => {
    const { service, docker, handleBindings } = setup();
    const alice = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'hA' });
    // Alice's container crashes; Docker releases the address before this process hears of it,
    // so her binding is still there when Docker hands the address to Bob's new container.
    docker.simulateExternalKill('nexttime-entry-alice');
    docker.assignNextIp(alice.ip as string);
    const bob = await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'hB' });
    expect(bob.ip).toBe(alice.ip);
    expect(handleBindings.snapshot().get(bob.ip as string)).toMatchObject({
      handle: 'hB',
      containerId: bob.containerId,
      sourceId: 'entry:ws-1:bob',
    });
  });

  it('address reuse: a late unbind for the exited container leaves the new container’s binding alone', async () => {
    const { service, docker, handleBindings } = setup();
    const alice = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'hA' });
    docker.simulateExternalKill('nexttime-entry-alice');
    docker.assignNextIp(alice.ip as string);
    const bob = await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'hB' });
    expect(bob.ip).toBe(alice.ip);
    // The exit event for Alice's container arrives only now.
    expect(await service.notifyContainerExited(alice.containerId, 'die')).toBe(true);
    expect(handleBindings.snapshot().get(bob.ip as string)).toMatchObject({
      handle: 'hB',
      containerId: bob.containerId,
    });
  });

  it('address reuse: a stop whose container exits and loses its address mid-stop leaves the next binding alone', async () => {
    const { service, docker, handleBindings } = setup();
    const alice = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'hA' });
    const stop = docker.stop.bind(docker);
    let bob: Awaited<ReturnType<typeof service.spawn>> | undefined;
    docker.stop = async (name, timeout) => {
      await stop(name, timeout);
      // While the stop is still awaited, Docker hands Alice's released address to Bob's spawn.
      if (name === 'nexttime-entry-alice') {
        docker.assignNextIp(alice.ip as string);
        bob = await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'hB' });
      }
    };
    await service.stop('alice');
    expect(bob?.ip).toBe(alice.ip);
    expect(handleBindings.snapshot().get(alice.ip as string)).toMatchObject({
      handle: 'hB',
      containerId: bob?.containerId,
    });
  });

  it('shared address: refuses to bind over a container still running at that address, and removes the new one', async () => {
    const { service, docker, handleBindings, egressMap } = setup();
    const alice = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'hA' });
    // A topology where two running containers share one address (a host-network runtime,
    // containers sharing a network namespace) — source binding cannot tell them apart.
    docker.assignNextIp(alice.ip as string);
    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'hB' }),
    ).rejects.toThrow(/still running there/);
    expect(docker.removeCalls).toContain('nexttime-entry-bob');
    expect(handleBindings.snapshot().get(alice.ip as string)).toMatchObject({
      handle: 'hA',
      containerId: alice.containerId,
    });
    expect(egressMap.read()[alice.ip as string]?.sourceId).toBe('entry:ws-1:alice');
  });

  it('unbinds before stopping or removing a container — while it still holds its address', async () => {
    const { service, docker, handleBindings, advanceClock } = setup();
    const boundAtStop: boolean[] = [];
    const stop = docker.stop.bind(docker);
    const remove = docker.remove.bind(docker);
    let ip: string | undefined;
    docker.stop = async (name, timeout) => {
      boundAtStop.push(handleBindings.snapshot().has(ip as string));
      return stop(name, timeout);
    };
    docker.remove = async (name) => {
      boundAtStop.push(handleBindings.snapshot().has(ip as string));
      return remove(name);
    };

    ip = (await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h1' })).ip;
    await service.stop('alice'); // stop
    ip = (await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h1' })).ip;
    advanceClock(2000);
    await service.sweepIdle(); // idle sweep
    ip = (await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h1' })).ip;
    await service.reclaim('alice'); // reclaim
    ip = (
      await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: fakeHandle('j1') })
    ).ip;
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: fakeHandle('j2') }); // rotation
    // stop, idle sweep, reclaim's remove, rotation's stop and remove (and the removes of stopped
    // containers a later spawn recreates)
    expect(boundAtStop.length).toBeGreaterThanOrEqual(5);
    expect(boundAtStop).not.toContain(true);
  });
});

describe('resident-service: an admin agent beside the entry agent (S11 AA4c-2)', () => {
  const ADMIN = { agentKind: 'admin_agent' as const };

  function envOf(docker: FakeDockerClient, name: string): readonly string[] {
    const spec = docker.createCalls.find((call) => call.name === name);
    if (!spec) throw new Error(`no container ${name} created`);
    return spec.env;
  }

  it('gives the same person a container of each kind, with their own name, role, mode and directories', async () => {
    const { service, docker } = setup();
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
      systemPrompt: 'entry',
    });
    await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      systemPrompt: 'admin',
      ...ADMIN,
    });

    expect(docker.createCalls.map((call) => call.name)).toEqual([
      'nexttime-entry-alice',
      'nexttime-admin-alice',
    ]);
    // The second spawn never touched the entry agent's container.
    expect(docker.stopCalls).toEqual([]);
    expect(docker.removeCalls).toEqual([]);
    const admin = docker.createCalls[1];
    expect(admin?.labels['nexttime.role']).toBe('admin');
    expect(envOf(docker, 'nexttime-admin-alice')).toContain('NEXTTIME_MODE=admin');
    expect(envOf(docker, 'nexttime-entry-alice')).toContain('NEXTTIME_MODE=entry');
    expect(admin?.binds).toEqual([
      '/host/data/workspaces/.admin/alice:/workspace',
      '/host/data/workspaces/.platform/admin-agents/alice:/opt/nexttime/platform:ro',
      expect.stringMatching(/:\/opt\/nexttime\/models\.json:ro$/),
    ]);
    // Each prompt in its own platform directory.
    expect(readFileSync(join(platformDir('alice'), 'system-prompt.md'), 'utf8')).toBe('entry');
    expect(
      readFileSync(
        join(dir, 'workspaces', '.platform', 'admin-agents', 'alice', 'system-prompt.md'),
        'utf8',
      ),
    ).toBe('admin');
    expect(existsSync(join(dir, 'workspaces', '.admin', 'alice'))).toBe(true);
  });

  it('registers the admin agent’s source deny-all and binds its Handle under that source', async () => {
    const { service, egressMap, handleBindings } = setup();
    const entry = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const admin = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });

    const map = egressMap.read();
    expect(map[entry.ip as string]).toEqual({ sourceId: 'entry:ws-1:alice' });
    expect(map[admin.ip as string]).toEqual({
      sourceId: 'admin:ws-1:alice',
      allow: [DENY_ALL_FALLBACK_ALLOW],
      denyAll: true,
    });
    const bindings = handleBindings.snapshot();
    expect(bindings.get(admin.ip as string)).toMatchObject({
      handle: 'h-admin',
      sourceId: 'admin:ws-1:alice',
      containerId: admin.containerId,
    });
    expect(bindings.get(entry.ip as string)).toMatchObject({
      handle: 'h',
      sourceId: 'entry:ws-1:alice',
    });
  });

  it('keeps the admin agent’s source deny-all on a reuse too', async () => {
    const { service, egressMap } = setup();
    const first = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });
    const again = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });
    expect(again.created).toBe(false);
    expect(again.containerId).toBe(first.containerId);
    expect(egressMap.read()[again.ip as string]).toMatchObject({ denyAll: true });
  });

  it('removes an admin agent’s container whose deny-all registration failed, and the spawn fails', async () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/host/data',
      LOCAL_DATA_DIR: dir,
      EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    });
    const docker = createFakeDockerClient();
    const handleBindings = memoryHandleBindings();
    const throwingEgressMap: EgressMapStore = {
      register: () => {
        throw new Error('EACCES: permission denied');
      },
      unregister: () => {},
      read: () => ({}),
    };
    const service = createResidentService({
      config,
      docker,
      handleBindings,
      egressMap: throwingEgressMap,
    });

    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h-admin', ...ADMIN }),
    ).rejects.toThrow(
      /nexttime-admin-alice was not started: its deny-all egress registration failed/,
    );
    expect(docker.removeCalls).toEqual(['nexttime-admin-alice']);
    expect(await docker.inspectByName('nexttime-admin-alice')).toBeUndefined();
    expect(handleBindings.snapshot().size).toBe(0);
    expect(await service.touch('alice', 'admin_agent')).toBe(false);

    // The entry agent's registration stays best-effort, as before.
    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' }),
    ).resolves.toMatchObject({ created: true });
  });

  it('registers the admin agent’s deny-all before its Handle is bound, and takes it back when the binding fails', async () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/host/data',
      LOCAL_DATA_DIR: dir,
      EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    });
    const real = createEgressMapStore(config.egressSourceMapFile);
    const order: string[] = [];
    let handleBindings = memoryHandleBindings();
    const recordingEgressMap: EgressMapStore = {
      register: (ip, entry) => {
        order.push(`egress:${entry.sourceId}:bound=${handleBindings.snapshot().has(ip)}`);
        real.register(ip, entry);
      },
      unregister: (ip, sourceId) => {
        order.push('unregister');
        real.unregister(ip, sourceId);
      },
      read: () => real.read(),
    };
    const service = createResidentService({
      config,
      docker: createFakeDockerClient(),
      handleBindings: {
        bind: (ip, binding) => handleBindings.bind(ip, binding),
        unbind: (ip, containerId) => handleBindings.unbind(ip, containerId),
        retainLive: (isLive) => handleBindings.retainLive(isLive),
        snapshot: () => handleBindings.snapshot(),
      },
      egressMap: recordingEgressMap,
    });

    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h-admin', ...ADMIN });
    // The entry agent keeps its order: bound first, then registered.
    await service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'h' });
    expect(order).toEqual([
      'egress:admin:ws-1:alice:bound=false',
      'egress:entry:ws-1:bob:bound=true',
    ]);

    // A binding that fails after the deny-all went in leaves no registration behind.
    handleBindings = memoryHandleBindings({ failBind: true });
    order.length = 0;
    await expect(
      service.spawn({ workspaceId: 'ws-1', principalId: 'carol', handle: 'h-admin', ...ADMIN }),
    ).rejects.toThrow();
    expect(order).toEqual(['egress:admin:ws-1:carol:bound=false', 'unregister']);
    expect(Object.values(real.read()).map((entry) => entry.sourceId)).not.toContain(
      'admin:ws-1:carol',
    );
  });

  it('stops, touches and reports one kind without the other', async () => {
    const { service, docker } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h-admin', ...ADMIN });

    expect(await service.status('alice', 'admin_agent')).toMatchObject({
      agentKind: 'admin_agent',
      running: true,
    });
    expect(await service.status('alice')).toMatchObject({ agentKind: 'entry', running: true });

    await service.stop('alice', 'admin_agent');
    expect(docker.stopCalls.map((call) => call.name)).toEqual(['nexttime-admin-alice']);
    expect(await service.status('alice', 'admin_agent')).toMatchObject({ running: false });
    expect(await service.status('alice')).toMatchObject({ running: true });
    expect(await service.touch('alice', 'admin_agent')).toBe(false);
    expect(await service.touch('alice')).toBe(true);

    await service.stop('alice');
    expect(docker.stopCalls.map((call) => call.name)).toEqual([
      'nexttime-admin-alice',
      'nexttime-entry-alice',
    ]);
  });

  it('sweeps each kind on its own idle clock', async () => {
    const { service, docker, advanceClock } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    advanceClock(600);
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h-admin', ...ADMIN });
    advanceClock(600);

    await service.sweepIdle();
    expect(docker.stopCalls.map((call) => call.name)).toEqual(['nexttime-entry-alice']);

    advanceClock(600);
    await service.sweepIdle();
    expect(docker.stopCalls.map((call) => call.name)).toEqual([
      'nexttime-entry-alice',
      'nexttime-admin-alice',
    ]);
  });

  it('lists both kinds with their kind, and reconcile restores the admin agent’s deny-all source', async () => {
    const first = setup();
    await first.service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const admin = await first.service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });

    const listed = await first.service.list();
    expect(listed.map((item) => [item.agentKind, item.principalId])).toEqual([
      ['entry', 'alice'],
      ['admin_agent', 'alice'],
    ]);

    // A restarted supervisor over the same containers and an emptied source map.
    rmSync(first.config.egressSourceMapFile, { force: true });
    const egressMap = createEgressMapStore(first.config.egressSourceMapFile);
    const restarted = createResidentService({
      config: first.config,
      docker: first.docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
      now: () => 0,
    });
    await restarted.reconcile();
    expect(egressMap.read()[admin.ip as string]).toEqual({
      sourceId: 'admin:ws-1:alice',
      allow: [DENY_ALL_FALLBACK_ALLOW],
      denyAll: true,
    });
    expect(await restarted.touch('alice', 'admin_agent')).toBe(true);
    expect(await restarted.touch('alice')).toBe(true);
  });

  /** A supervisor restarted over `first`'s containers and Handle bindings, whose source map
   *  cannot be written. */
  function restartedWithBrokenEgressMap(
    first: ReturnType<typeof setup>,
    docker: FakeDockerClient = first.docker,
  ) {
    const throwingEgressMap: EgressMapStore = {
      register: () => {
        throw new Error('EACCES: permission denied');
      },
      unregister: () => {},
      read: () => ({}),
    };
    return createResidentService({
      config: first.config,
      docker,
      handleBindings: first.handleBindings,
      egressMap: throwingEgressMap,
      now: () => 0,
    });
  }

  it('reconcile removes an admin agent’s container whose deny-all registration fails, and leaves the entry agent’s as before', async () => {
    const first = setup();
    const entry = await first.service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h',
    });
    const admin = await first.service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });

    const restarted = restartedWithBrokenEgressMap(first);
    await restarted.reconcile();

    expect(first.docker.removeCalls).toEqual(['nexttime-admin-alice']);
    expect(first.docker.stopCalls).toEqual([]);
    expect(await first.docker.inspectByName('nexttime-admin-alice')).toBeUndefined();
    const bindings = first.handleBindings.snapshot();
    expect(bindings.has(admin.ip as string)).toBe(false);
    expect(await restarted.touch('alice', 'admin_agent')).toBe(false);
    expect((await restarted.list()).map((item) => item.agentKind)).toEqual(['entry']);
    // The entry agent's registration stays best-effort: still running, still bound, still known.
    expect(bindings.get(entry.ip as string)).toMatchObject({ containerId: entry.containerId });
    expect(await restarted.status('alice')).toMatchObject({ running: true });
    expect(await restarted.touch('alice')).toBe(true);
  });

  it('reconcile goes on past an admin agent container Docker refuses to remove', async () => {
    const first = setup();
    await first.service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'a', ...ADMIN });
    await first.service.spawn({ workspaceId: 'ws-1', principalId: 'bob', handle: 'b', ...ADMIN });
    const refusing: FakeDockerClient = {
      ...first.docker,
      remove: async (name) => {
        if (name === 'nexttime-admin-alice') throw new Error('docker said no');
        await first.docker.remove(name);
      },
    };

    await expect(
      restartedWithBrokenEgressMap(first, refusing).reconcile(),
    ).resolves.toBeUndefined();
    expect(first.docker.removeCalls).toEqual(['nexttime-admin-bob']);
    // Both lost their Handle binding first, the one Docker kept included.
    expect(first.handleBindings.snapshot().size).toBe(0);
    expect(await first.docker.inspectByName('nexttime-admin-bob')).toBeUndefined();
  });

  it('a docker event for the admin agent’s container unregisters it alone', async () => {
    const { service, docker, egressMap } = setup();
    const entry = await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    const admin = await service.spawn({
      workspaceId: 'ws-1',
      principalId: 'alice',
      handle: 'h-admin',
      ...ADMIN,
    });

    docker.simulateExternalKill('nexttime-admin-alice');
    expect(await service.notifyContainerExited(admin.containerId, 'die')).toBe(true);
    expect(egressMap.read()[admin.ip as string]).toBeUndefined();
    expect(egressMap.read()[entry.ip as string]).toEqual({ sourceId: 'entry:ws-1:alice' });
    expect(await service.touch('alice')).toBe(true);
  });

  it('reclaims the admin agent’s directories with the entry agent’s', async () => {
    const { service } = setup();
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h' });
    await service.spawn({ workspaceId: 'ws-1', principalId: 'alice', handle: 'h-admin', ...ADMIN });
    const adminWorkspace = join(dir, 'workspaces', '.admin', 'alice');
    const adminPlatform = join(dir, 'workspaces', '.platform', 'admin-agents', 'alice');
    expect(existsSync(adminWorkspace)).toBe(true);
    expect(existsSync(adminPlatform)).toBe(true);

    await service.reclaim('alice');
    expect(existsSync(adminWorkspace)).toBe(false);
    expect(existsSync(adminPlatform)).toBe(false);
    expect(await service.status('alice', 'admin_agent')).toBeUndefined();
  });
});
