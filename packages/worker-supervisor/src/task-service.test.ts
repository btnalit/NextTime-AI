import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { DENY_ALL_FALLBACK_ALLOW, createEgressMapStore } from './egress-map.js';
import type { EgressMapStore } from './egress-map.js';
import {
  IMAGE_RUNTIME_CONTRACT_LABEL,
  RUNTIME_CONTRACT_VERSION,
  RuntimeImageIncompatibleError,
} from './runtime-contract.js';
import { createTaskService } from './task-service.js';
import {
  type FakeDockerClient,
  createFakeDockerClient,
} from './test-support/fake-docker-client.js';
import { memoryHandleBindings } from './test-support/memory-handle-bindings.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'worker-supervisor-task-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    NEXTTIME_DATA: '/host/data',
    LOCAL_DATA_DIR: dir,
    EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
    TASK_MAX_RUNTIME_SEC: '3600',
    ...overrides,
  });
  const docker = createFakeDockerClient();
  const egressMap = createEgressMapStore(config.egressSourceMapFile);
  const handleBindings = memoryHandleBindings();
  let clock = 0;
  const service = createTaskService({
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

/** This container's own view of task-1's platform directory (host-paths.ts). */
function platformDir(localDataDir: string): string {
  return join(localDataDir, 'workspaces', '.platform', 'tasks', 'task-1');
}

const spawnInput = {
  taskId: 'task-1',
  workerRunId: 'run-1',
  workspaceId: 'ws-1',
  onBehalfOf: 'alice',
  capabilityHandle: 'h',
  image: 'nexttime-ai-worker-runtime',
};

describe('task-service spawn', () => {
  it('creates a container and returns exactly {containerId, ip, runtime}', async () => {
    const { service, docker } = setup();
    const outcome = await service.spawn(spawnInput);
    expect(outcome.containerId).toBeDefined();
    expect(outcome.ip).toBeDefined();
    expect(Object.keys(outcome).sort()).toEqual(['containerId', 'ip', 'runtime']);
    expect(docker.createCalls).toHaveLength(1);
    expect(docker.createCalls[0]?.name).toBe('nexttime-task-run-1');
  });

  it('pre-creates the Task workspace and its platform directory before asking Docker to create the container', async () => {
    const { service, config } = setup();
    await service.spawn(spawnInput);
    expect(statSync(join(config.localDataDir, 'workspaces', 'tasks', 'task-1')).isDirectory()).toBe(
      true,
    );
    expect(statSync(platformDir(config.localDataDir)).isDirectory()).toBe(true);
    // Nothing pi loads is written into the workspace any more (STATUS leftover 422).
    expect(existsSync(join(config.localDataDir, 'workspaces', 'tasks', 'task-1', '.pi'))).toBe(
      false,
    );
  });

  it('writes systemPrompt to the platform directory before creating the container (P-A2)', async () => {
    const { service, config, docker } = setup();
    await service.spawn({ ...spawnInput, systemPrompt: 'You are a one-shot Worker.' });
    expect(readFileSync(join(platformDir(config.localDataDir), 'system-prompt.md'), 'utf8')).toBe(
      'You are a one-shot Worker.',
    );
    // Written *before* Docker is asked to create the container, not after.
    expect(docker.createCalls).toHaveLength(1);
  });

  it('spawns without a systemPrompt just as before (no prompt file — entrypoint.sh’s static default applies)', async () => {
    const { service, config } = setup();
    await service.spawn(spawnInput);
    expect(existsSync(join(platformDir(config.localDataDir), 'system-prompt.md'))).toBe(false);
  });

  it('writes skillsInline files under skills/<name>/ in the platform directory before creating the container', async () => {
    const { service, config, docker } = setup();
    await service.spawn({
      ...spawnInput,
      skillsInline: [
        {
          name: 'diagnose-network',
          files: {
            'SKILL.md': '---\nname: diagnose-network\n---\n\nRun `ss -tnp`.\n',
            'references/notes.md': 'extra notes',
          },
        },
      ],
    });
    const skillDir = join(platformDir(config.localDataDir), 'skills', 'diagnose-network');
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('diagnose-network');
    expect(readFileSync(join(skillDir, 'references', 'notes.md'), 'utf8')).toBe('extra notes');
    // The files are written *before* Docker is asked to create the container, not after.
    expect(docker.createCalls).toHaveLength(1);
  });

  it('spawns without any skillsInline entries just as before (no Skill directory)', async () => {
    const { service, config } = setup();
    await service.spawn(spawnInput);
    expect(existsSync(join(platformDir(config.localDataDir), 'skills'))).toBe(false);
  });

  it('never carries an earlier WorkerRun’s prompt or Skills over to the next one of the same Task', async () => {
    const { service, config } = setup();
    await service.spawn({
      ...spawnInput,
      systemPrompt: 'first run',
      skillsInline: [{ name: 'old-skill', files: { 'SKILL.md': '---\nname: old-skill\n---\n' } }],
    });
    await service.spawn({ ...spawnInput, workerRunId: 'run-2' });
    expect(existsSync(join(platformDir(config.localDataDir), 'system-prompt.md'))).toBe(false);
    expect(existsSync(join(platformDir(config.localDataDir), 'skills', 'old-skill'))).toBe(false);
  });

  it('refuses an image that does not speak this supervisor’s mount layout, before writing or creating anything', async () => {
    const { service, config, docker } = setup();
    docker.registerImage({
      id: 'sha256:old',
      tags: ['nexttime-ai-worker-runtime:before-422'],
      created: '2026-10-01T00:00:00Z',
      labels: { 'ai.nexttime.pi-version': '1.1.0' },
    });
    await expect(
      service.spawn({
        ...spawnInput,
        image: 'nexttime-ai-worker-runtime:before-422',
        systemPrompt: 'never written',
      }),
    ).rejects.toBeInstanceOf(RuntimeImageIncompatibleError);
    expect(docker.createCalls).toHaveLength(0);
    expect(existsSync(platformDir(config.localDataDir))).toBe(false);
  });

  it('starts an image carrying the current runtime contract label', async () => {
    const { service, docker } = setup();
    docker.registerImage({
      id: 'sha256:new',
      tags: ['nexttime-ai-worker-runtime:after-422'],
      created: '2026-10-23T00:00:00Z',
      labels: { [IMAGE_RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT_VERSION },
    });
    await service.spawn({ ...spawnInput, image: 'nexttime-ai-worker-runtime:after-422' });
    expect(docker.createCalls).toHaveLength(1);
  });

  it('reports the image id and version labels of the container it created, and the digest of the models.json it mounts (S11 W1a)', async () => {
    const { service, docker, config } = setup();
    docker.registerImage({
      id: `sha256:${'a'.repeat(64)}`,
      tags: ['nexttime-ai-worker-runtime:v0.50.0'],
      created: '2026-10-23T00:00:00Z',
      labels: {
        [IMAGE_RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT_VERSION,
        'ai.nexttime.pi-version': '1.2.3',
        'ai.nexttime.platform-extension-version': '0.50.0',
        'ai.nexttime.built-from': 'v0.50.0 (abc1234)',
      },
    });
    mkdirSync(join(config.localDataDir, 'models'), { recursive: true });
    writeFileSync(join(config.localDataDir, 'models', 'models.json'), '{"providers":{}}');

    const outcome = await service.spawn({
      ...spawnInput,
      image: 'nexttime-ai-worker-runtime:v0.50.0',
    });

    expect(outcome.runtime).toEqual({
      imageRef: 'nexttime-ai-worker-runtime:v0.50.0',
      imageId: `sha256:${'a'.repeat(64)}`,
      piVersion: '1.2.3',
      platformExtensionVersion: '0.50.0',
      builtFrom: 'v0.50.0 (abc1234)',
      // sha256 of '{"providers":{}}'
      modelsConfigDigest: 'sha256:9aecf438c3f923ce02f488be25cae648068d632535d5ec4d38b0fa6abb6b055f',
    });
  });

  it('reports no models.json digest when the containers mount another file, or the file cannot be read (S11 W1a)', async () => {
    const unreadable = setup();
    const first = await unreadable.service.spawn(spawnInput);
    expect(first.runtime.imageRef).toBe('nexttime-ai-worker-runtime');
    expect(first.runtime.imageId).toBe('sha256:fake-nexttime-ai-worker-runtime');
    expect(first.runtime.modelsConfigDigest).toBeUndefined();
    expect(first.runtime.piVersion).toBeUndefined();

    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'worker-supervisor-task-'));
    const elsewhere = setup({ MODELS_JSON_HOST_PATH: '/host/data/accept/models.json' });
    mkdirSync(join(elsewhere.config.localDataDir, 'models'), { recursive: true });
    writeFileSync(join(elsewhere.config.localDataDir, 'models', 'models.json'), '{}');
    const second = await elsewhere.service.spawn(spawnInput);
    expect(second.runtime.modelsConfigDigest).toBeUndefined();
  });

  it('registers the spawned container IP in the egress source map as worker:<ws>:<workerRunId>', async () => {
    const { service, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-1' });
  });

  it('registers egressDeny alongside sourceId when the invoked WorkerDefinition declares one (feat/egress-definition-lists)', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ ...spawnInput, egressDeny: ['blocked.example.com'] });
    expect(egressMap.read()[outcome.ip as string]).toEqual({
      sourceId: 'worker:ws-1:run-1',
      deny: ['blocked.example.com'],
    });
    expect(docker.createCalls[0]?.labels['nexttime.egress-deny']).toBe('blocked.example.com');
  });

  it('passes builtinTools to the container: a Worker limited to reading files (S11 GO18a P3)', async () => {
    const { service, docker } = setup();
    await service.spawn({ ...spawnInput, builtinTools: 'read_only' });
    expect(docker.createCalls[0]?.env).toContain('NEXTTIME_BUILTIN_TOOLS=read_only');
    expect(docker.createCalls[0]?.labels['nexttime.builtin-tools']).toBe('read_only');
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
    const service = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap: throwingEgressMap,
    });
    await expect(service.spawn(spawnInput)).resolves.toBeDefined();
  });

  it('keeps separate containers and workspaces per Task, even for the same workspace', async () => {
    const { service, docker } = setup();
    const first = await service.spawn(spawnInput);
    const second = await service.spawn({
      ...spawnInput,
      taskId: 'task-2',
      workerRunId: 'run-2',
    });
    expect(first.containerId).not.toBe(second.containerId);
    expect(docker.createCalls[0]?.binds[0]).toBe('/host/data/workspaces/tasks/task-1:/workspace');
    expect(docker.createCalls[1]?.binds[0]).toBe('/host/data/workspaces/tasks/task-2:/workspace');
  });

  it('arms the timeout deadline from timeoutSec when given, else config.taskMaxRuntimeSec', async () => {
    const { service, docker, advanceClock } = setup({ TASK_MAX_RUNTIME_SEC: '100' });
    await service.spawn({ ...spawnInput, timeoutSec: 10 });
    advanceClock(10_001);
    await service.reap();
    expect(docker.stopCalls.map((c) => c.name)).toEqual(['nexttime-task-run-1']);
  });

  it('removes the container and registers nothing when the start fails after the create (L6-18)', async () => {
    const { service, docker, egressMap } = setup();
    docker.createAndStart = async () => {
      throw new Error('start failed');
    };
    await expect(service.spawn(spawnInput)).rejects.toThrow('start failed');
    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
    expect(await service.status('run-1')).toBeUndefined();
    expect(egressMap.read()).toEqual({});
  });

  it('still surfaces the original spawn error when the cleanup removal itself fails', async () => {
    const { service, docker } = setup();
    docker.createAndStart = async () => {
      throw new Error('start failed');
    };
    docker.remove = async () => {
      throw new Error('remove failed');
    };
    await expect(service.spawn(spawnInput)).rejects.toThrow('start failed');
  });
});

describe('task-service terminate', () => {
  it('returns false for an unknown workerRunId', async () => {
    const { service } = setup();
    expect(await service.terminate('nobody')).toBe(false);
  });

  it('stops the container, unregisters egress, and marks status terminated with reason requested', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    const terminated = await service.terminate('run-1');

    expect(terminated).toBe(true);
    expect(docker.stopCalls).toEqual([{ name: 'nexttime-task-run-1', timeoutSeconds: 5 }]);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();

    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'terminated', reason: 'requested' });
    expect(status?.finishedAt).toBeDefined();
  });

  it('removes the container after terminating', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    await service.terminate('run-1');
    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
  });

  it('is idempotent: terminating an already-terminated Task is a no-op success', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    await service.terminate('run-1');
    const again = await service.terminate('run-1');
    expect(again).toBe(true);
    expect(docker.stopCalls).toHaveLength(1); // not called a second time
  });
});

describe('task-service status transitions', () => {
  it('returns undefined for an unknown workerRunId', async () => {
    const { service } = setup();
    expect(await service.status('nobody')).toBeUndefined();
  });

  it('reports running right after spawn', async () => {
    const { service } = setup();
    const outcome = await service.spawn(spawnInput);
    const status = await service.status('run-1');
    expect(status).toMatchObject({
      workerRunId: 'run-1',
      status: 'running',
      containerId: outcome.containerId,
      ip: outcome.ip,
    });
    expect(status?.exitCode).toBeUndefined();
    expect(status?.finishedAt).toBeUndefined();
  });

  it('transitions to exited (exit code 0) when the container exits on its own, noticed on status()', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);

    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'exited', exitCode: 0 });
    expect(status?.finishedAt).toBeDefined();
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
  });

  it('transitions to failed (non-zero exit code) when the container exits on its own', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 1);

    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'failed', exitCode: 1 });
  });

  it('a SIGKILL-style non-zero exit after an explicit terminate is still classified terminated, not failed', async () => {
    const { service } = setup();
    await service.spawn(spawnInput);
    // fake docker's stop() sets exitCode 137 (SIGKILL) — terminate() must not read that as "failed".
    await service.terminate('run-1');
    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'terminated', exitCode: 137 });
  });

  it('a terminal status is stable across repeated status() calls (no double-remove, no re-inspect churn)', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);
    await service.status('run-1');
    const again = await service.status('run-1');
    expect(again).toMatchObject({ status: 'exited', exitCode: 0 });
    expect(docker.removeCalls).toHaveLength(1);
  });
});

describe('task-service finished line (legacy 1163)', () => {
  const name = 'nexttime-task-run-1';

  /** What the service logged as `task container finished`, parsed. */
  async function finishedLines(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await run();
      return log.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .filter((line) => line.msg === 'task container finished');
    } finally {
      log.mockRestore();
    }
  }

  it('names the platform checks that failed, read before the container is removed', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    docker.setOutput(
      name,
      [
        'nexttime-selfcheck check=models_json result=ok',
        '{"type":"message_end","text":"SYNTHETIC conversation"}',
        'nexttime-runtime check=model_address result=fail reason=not_the_platform_address',
      ].join('\n'),
    );
    docker.simulateExit(name, 1);

    const lines = await finishedLines(() => service.status('run-1'));
    expect(lines).toEqual([
      expect.objectContaining({
        workerRunId: 'run-1',
        state: 'failed',
        exitCode: 1,
        checks: [
          'nexttime-runtime check=model_address result=fail reason=not_the_platform_address',
        ],
      }),
    ]);
    expect(JSON.stringify(lines)).not.toContain('SYNTHETIC');
    expect(docker.removeCalls).toEqual([name]);
  });

  it('says so when no check failed', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    docker.simulateExit(name, 0);
    const [line] = await finishedLines(() => service.status('run-1'));
    expect(line?.checks).toEqual([]);
  });

  it('still finishes the run and removes the container when the output cannot be read', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    docker.setOutput(name, new Error('the read timed out'));
    docker.simulateExit(name, 1);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const [line] = await finishedLines(() => service.status('run-1'));
      expect(line).toMatchObject({ state: 'failed', exitCode: 1 });
      expect(line).not.toHaveProperty('checks');
      expect(warn.mock.calls.join()).toContain(
        'task container output could not be read after exit',
      );
    } finally {
      warn.mockRestore();
    }
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
    expect(docker.removeCalls).toEqual([name]);
  });

  it('gives up the egress registration and the Handle binding before it waits for the output', async () => {
    const { service, docker, egressMap, handleBindings } = setup();
    const { ip } = await service.spawn(spawnInput);
    expect(egressMap.read()).toHaveProperty([ip as string]);
    expect(handleBindings.snapshot().has(ip as string)).toBe(true);
    docker.simulateExit(name, 0);
    const read = vi.spyOn(docker, 'outputTail').mockImplementation(async () => {
      expect(egressMap.read()).not.toHaveProperty([ip as string]);
      expect(handleBindings.snapshot().has(ip as string)).toBe(false);
      return '';
    });
    const [line] = await finishedLines(() => service.status('run-1'));
    expect(read).toHaveBeenCalledOnce();
    // A failed expectation above would have been caught as an unreadable output: no `checks`.
    expect(line?.checks).toEqual([]);
  });

  it('is written once when two callers notice the same exit together', async () => {
    const { service, docker } = setup();
    const { containerId } = await service.spawn(spawnInput);
    docker.simulateExit(name, 0);
    const lines = await finishedLines(() =>
      Promise.all([service.status('run-1'), service.notifyContainerExited(containerId, 'die')]),
    );
    expect(lines).toHaveLength(1);
    expect(docker.removeCalls).toEqual([name]);
  });
});

describe('task-service reap', () => {
  it('terminates (with reason timeout) a Task past its deadline', async () => {
    const { service, docker, advanceClock } = setup({ TASK_MAX_RUNTIME_SEC: '10' });
    await service.spawn(spawnInput);
    advanceClock(10_001);
    await service.reap();

    expect(docker.stopCalls).toEqual([{ name: 'nexttime-task-run-1', timeoutSeconds: 5 }]);
    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'terminated', reason: 'timeout' });
  });

  it('leaves a Task under its deadline running and untouched', async () => {
    const { service, docker, advanceClock } = setup({ TASK_MAX_RUNTIME_SEC: '10' });
    await service.spawn(spawnInput);
    advanceClock(5_000);
    await service.reap();

    expect(docker.stopCalls).toHaveLength(0);
    expect((await service.status('run-1'))?.status).toBe('running');
  });

  it('reaps a Task that exited on its own before its deadline, without status() being polled first', async () => {
    const { service, docker } = setup({ TASK_MAX_RUNTIME_SEC: '3600' });
    await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);

    await service.reap();

    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'exited', exitCode: 0 });
  });
});

describe('task-service reconcile', () => {
  it('re-registers a still-running container found by label after a simulated supervisor restart', async () => {
    const { config, docker, egressMap } = setup();
    const first = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const outcome = await first.spawn(spawnInput);

    egressMap.unregister(outcome.ip as string, undefined); // pretend the file was also reset/lost
    const second = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();

    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-1' });
    const status = await second.status('run-1');
    expect(status).toMatchObject({ status: 'running', containerId: outcome.containerId });
  });

  it('restores egressDeny from the container label after a simulated supervisor restart (feat/egress-definition-lists)', async () => {
    const { config, docker, egressMap } = setup();
    const first = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const outcome = await first.spawn({ ...spawnInput, egressDeny: ['blocked.example.com'] });

    egressMap.unregister(outcome.ip as string, undefined); // pretend the file was also reset/lost
    const second = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();

    expect(egressMap.read()[outcome.ip as string]).toEqual({
      sourceId: 'worker:ws-1:run-1',
      deny: ['blocked.example.com'],
    });
  });

  it('reconciles an already-exited container into exited/failed by its recorded exit code', async () => {
    const { config, docker, egressMap } = setup();
    const first = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await first.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 1);

    const second = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();
    const status = await second.status('run-1');
    expect(status).toMatchObject({ status: 'failed', exitCode: 1 });
  });

  it('does not clobber a workerRunId this instance already knows about', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);
    await expect(service.reconcile()).resolves.toBeUndefined();
    expect(docker.createCalls).toHaveLength(1);
    expect((await service.status('run-1'))?.status).toBe('running');
  });
});

describe('task-service notifyContainerExited (feat/egress-docker-events)', () => {
  it('reconciles a known running Task the moment its container exits, without waiting for reap()', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);

    const handled = await service.notifyContainerExited(outcome.containerId, 'die');

    expect(handled).toBe(true);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
    const status = await service.status('run-1');
    expect(status).toMatchObject({ status: 'exited', exitCode: 0 });
  });

  it('does not treat a still-running Task as exited (Docker’s kill fires on signal-sent, not on exit)', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);

    // No simulateExit — the fake container is still "running".
    const handled = await service.notifyContainerExited(outcome.containerId, 'kill');

    expect(handled).toBe(false);
    expect(egressMap.read()[outcome.ip as string]).toBeDefined();
    expect(docker.removeCalls).toHaveLength(0);
    expect((await service.status('run-1'))?.status).toBe('running');
  });

  it('is idempotent — a second event for the same already-reconciled container is a no-op', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);

    expect(await service.notifyContainerExited(outcome.containerId, 'die')).toBe(true);
    expect(await service.notifyContainerExited(outcome.containerId, 'destroy')).toBe(false);
    expect(egressMap.read()[outcome.ip as string]).toBeUndefined();
  });

  it('is a no-op for an unrecognized containerId', async () => {
    const { service, docker } = setup();
    await service.spawn(spawnInput);

    const handled = await service.notifyContainerExited('not-a-known-container-id', 'die');

    expect(handled).toBe(false);
    expect(docker.removeCalls).toHaveLength(0);
  });
});

describe('task-service sweepRetention', () => {
  // Retention compares each directory's real filesystem mtime against `now()` — unlike the other
  // describe blocks here, this one deliberately does NOT inject the virtual `clock` (it would
  // never line up with a real mtime), so `now` falls back to createTaskService's own real
  // `Date.now`.
  function setupRealClock(overrides: Record<string, string> = {}) {
    const config = loadConfig({
      NEXTTIME_DATA: '/host/data',
      LOCAL_DATA_DIR: dir,
      EGRESS_SOURCE_MAP_FILE: join(dir, 'egress-sources.json'),
      ...overrides,
    });
    const docker = createFakeDockerClient();
    const egressMap = createEgressMapStore(config.egressSourceMapFile);
    const service = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    return { config, docker, egressMap, service };
  }

  function taskDir(config: { localDataDir: string }, taskId: string): string {
    return join(config.localDataDir, 'workspaces', 'tasks', taskId);
  }

  it('does nothing (no throw) when workspaces/tasks does not exist yet', async () => {
    const { service } = setupRealClock();
    await expect(service.sweepRetention()).resolves.toBeUndefined();
  });

  it('deletes a finished Task directory older than the retention window', async () => {
    const { service, config } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    const old = taskDir(config, 'old-task');
    mkdirSync(old, { recursive: true });
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(old, threeHoursAgo, threeHoursAgo);

    await service.sweepRetention();
    expect(existsSync(old)).toBe(false);
  });

  it('keeps a Task directory younger than the retention window', async () => {
    const { service, config } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    const recent = taskDir(config, 'recent-task');
    mkdirSync(recent, { recursive: true });

    await service.sweepRetention();
    expect(existsSync(recent)).toBe(true);
  });

  it('a spawn marks both of the Task’s directories as used, even when it only rewrites what is there', async () => {
    const { service, config } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    const workspace = taskDir(config, 'task-1');
    const platform = join(config.localDataDir, 'workspaces', '.platform', 'tasks', 'task-1');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(platform, { recursive: true });
    writeFileSync(join(platform, 'system-prompt.md'), 'earlier run');
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(workspace, threeHoursAgo, threeHoursAgo);
    utimesSync(platform, threeHoursAgo, threeHoursAgo);

    await service.spawn({ ...spawnInput, systemPrompt: 'this run' });
    const hourAgo = Date.now() - 60 * 60 * 1000;
    expect(statSync(workspace).mtimeMs).toBeGreaterThan(hourAgo);
    expect(statSync(platform).mtimeMs).toBeGreaterThan(hourAgo);
  });

  it('never deletes the workdir of a Task the registry still marks running, even if old', async () => {
    const { service, config } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    await service.spawn(spawnInput); // taskId: 'task-1', still running
    const dirPath = taskDir(config, 'task-1');
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(dirPath, threeHoursAgo, threeHoursAgo);

    await service.sweepRetention();
    expect(existsSync(dirPath)).toBe(true);
  });

  it('sweeps a Task’s platform directory by the same rule, never a running Task’s', async () => {
    const { service, config } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    await service.spawn({ ...spawnInput, systemPrompt: 'running' }); // task-1, still running
    const old = join(config.localDataDir, 'workspaces', '.platform', 'tasks', 'old-task');
    mkdirSync(old, { recursive: true });
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(old, threeHoursAgo, threeHoursAgo);
    const running = platformDir(config.localDataDir);
    utimesSync(running, threeHoursAgo, threeHoursAgo);

    await service.sweepRetention();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(running)).toBe(true);
  });

  /** Holds every spawn at its image check (its first wait on Docker) after the first `passing`
   *  calls, until `release()`. */
  function holdImageChecks(
    docker: { inspectImage: FakeDockerClient['inspectImage'] },
    passing = 0,
  ) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inspectImage = docker.inspectImage.bind(docker);
    let calls = 0;
    docker.inspectImage = async (image) => {
      calls += 1;
      if (calls > passing) await released;
      return inspectImage(image);
    };
    return { release };
  }

  function makeOld(path: string): void {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(path, threeHoursAgo, threeHoursAgo);
  }

  it('never deletes the directories of a Task being spawned, even if old (legacy 791)', async () => {
    const { service, config, docker } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    // A re-spawn finds the files of the Task's earlier run.
    const workspace = taskDir(config, 'task-1');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'notes.md'), 'earlier run');
    makeOld(workspace);
    const held = holdImageChecks(docker);

    const spawned = service.spawn(spawnInput);
    await service.sweepRetention();
    held.release();
    await spawned;

    expect(readFileSync(join(workspace, 'notes.md'), 'utf8')).toBe('earlier run');
  });

  it('counts a Task as being spawned until its spawn ends, whichever way, per call (legacy 791)', async () => {
    const { service, config, docker } = setupRealClock({ TASK_WORKDIR_RETENTION_HOURS: '2' });
    const createAndStart = docker.createAndStart.bind(docker);
    let creates = 0;
    docker.createAndStart = async (spec) => {
      creates += 1;
      if (creates === 1) throw new Error('start failed');
      return createAndStart(spec);
    };
    const held = holdImageChecks(docker, 1);

    // Two spawns of the same Task: the first fails while the second still waits.
    const failed = service.spawn(spawnInput);
    const second = service.spawn({ ...spawnInput, workerRunId: 'run-2' });
    await expect(failed).rejects.toThrow('start failed');
    const workspace = taskDir(config, 'task-1');
    makeOld(workspace);
    await service.sweepRetention();
    expect(existsSync(workspace)).toBe(true);

    held.release();
    await second;
    await service.terminate('run-2');
    makeOld(workspace);
    await service.sweepRetention();
    expect(existsSync(workspace)).toBe(false);
  });
});

describe('task-service Handle binding (the Handle never enters the container)', () => {
  const token = 'header.payload.signature-of-the-worker-handle';

  it('binds the Worker Handle to its container address and keeps it out of the container spec', async () => {
    const { service, docker, handleBindings } = setup();
    const outcome = await service.spawn({ ...spawnInput, capabilityHandle: token });
    expect(handleBindings.snapshot().get(outcome.ip as string)).toMatchObject({
      handle: token,
      sourceId: 'worker:ws-1:run-1',
      containerId: outcome.containerId,
    });
    const spec = docker.createCalls[0];
    expect(spec?.env).toContain('CAPABILITY_HANDLE=source-bound');
    expect(JSON.stringify(spec)).not.toContain(token);
  });

  it('unbinds when the Worker is terminated or exits on its own', async () => {
    const { service, docker, handleBindings } = setup();
    await service.spawn(spawnInput);
    await service.terminate('run-1');
    expect(handleBindings.snapshot().size).toBe(0);

    await service.spawn({ ...spawnInput, taskId: 'task-2', workerRunId: 'run-2' });
    expect(handleBindings.snapshot().size).toBe(1);
    docker.simulateExit('nexttime-task-run-2', 0);
    await service.reap();
    expect(handleBindings.snapshot().size).toBe(0);
  });

  it('removes the container and fails the spawn when the Handle cannot be bound', async () => {
    const config = loadConfig({ NEXTTIME_DATA: '/host/data', LOCAL_DATA_DIR: dir });
    const docker = createFakeDockerClient();
    const service = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings({ failBind: true }),
      egressMap: createEgressMapStore(join(dir, 'egress-sources.json')),
    });
    await expect(service.spawn(spawnInput)).rejects.toThrow(/binding the Worker's Handle failed/);
    expect(docker.removeCalls).toContain('nexttime-task-run-1');
    expect(await service.status('run-1')).toBeUndefined();
  });

  it('address reuse: a Worker at the address of one that exited unseen replaces its stale binding', async () => {
    const { service, docker, handleBindings } = setup();
    const first = await service.spawn({ ...spawnInput, capabilityHandle: 'h1' });
    // Exits on its own; Docker releases the address before reap() runs.
    docker.simulateExit('nexttime-task-run-1', 0);
    docker.assignNextIp(first.ip as string);
    const second = await service.spawn({
      ...spawnInput,
      taskId: 'task-2',
      workerRunId: 'run-2',
      capabilityHandle: 'h2',
    });
    expect(second.ip).toBe(first.ip);
    expect(handleBindings.snapshot().get(second.ip as string)).toMatchObject({
      handle: 'h2',
      containerId: second.containerId,
    });

    // reap() finds the first Worker exited only now; its unbind must leave the second's binding.
    await service.reap();
    expect((await service.status('run-1'))?.status).toBe('exited');
    expect(handleBindings.snapshot().get(second.ip as string)).toMatchObject({
      handle: 'h2',
      containerId: second.containerId,
    });
  });

  it('address reuse: the exited Worker’s egress unregistration leaves the next one’s entry (legacy 169)', async () => {
    const { service, docker, egressMap } = setup();
    const first = await service.spawn(spawnInput);
    docker.simulateExit('nexttime-task-run-1', 0);
    docker.assignNextIp(first.ip as string);
    const second = await service.spawn({ ...spawnInput, taskId: 'task-2', workerRunId: 'run-2' });
    expect(second.ip).toBe(first.ip);

    // reap() finds the first Worker exited only now.
    await service.reap();
    expect((await service.status('run-1'))?.status).toBe('exited');
    expect(egressMap.read()[second.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-2' });
  });

  it('shared address: refuses a Worker at an address another running container holds, and removes it', async () => {
    const { service, docker, handleBindings } = setup();
    const first = await service.spawn({ ...spawnInput, capabilityHandle: 'h1' });
    docker.assignNextIp(first.ip as string);
    await expect(
      service.spawn({
        ...spawnInput,
        taskId: 'task-2',
        workerRunId: 'run-2',
        capabilityHandle: 'h2',
      }),
    ).rejects.toThrow(/still running there/);
    expect(docker.removeCalls).toContain('nexttime-task-run-2');
    expect(handleBindings.snapshot().get(first.ip as string)?.handle).toBe('h1');
  });

  it('a terminate unbinds before it stops the Worker — while it still holds its address', async () => {
    const { service, docker, handleBindings } = setup();
    const outcome = await service.spawn(spawnInput);
    const stop = docker.stop.bind(docker);
    let boundAtStop: boolean | undefined;
    docker.stop = async (name, timeout) => {
      boundAtStop = handleBindings.snapshot().has(outcome.ip as string);
      return stop(name, timeout);
    };
    await service.terminate('run-1');
    expect(boundAtStop).toBe(false);
  });
});

describe('task-service deny-all egress (S10 E3-2-0: evaluation runs; legacy 1050: scheduled ones)', () => {
  /** An egress map whose writes fail (EACCES-style) while its reads still work. */
  function failingWrites(inner: EgressMapStore): EgressMapStore {
    return {
      register: () => {
        throw new Error('EACCES: permission denied');
      },
      unregister: (ip, sourceId) => inner.unregister(ip, sourceId),
      read: () => inner.read(),
    };
  }

  it('registers the run deny-all, with the fallback allow name, and labels the container', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({
      ...spawnInput,
      egressDenyAll: true,
      egressDeny: ['blocked.example.com'],
    });
    expect(egressMap.read()[outcome.ip as string]).toEqual({
      sourceId: 'worker:ws-1:run-1',
      allow: [DENY_ALL_FALLBACK_ALLOW],
      denyAll: true,
      deny: ['blocked.example.com'],
    });
    expect(docker.createCalls[0]?.labels['nexttime.egress-deny-all']).toBe('true');
  });

  it('egressDenyAll false registers the run exactly as before', async () => {
    const { service, docker, egressMap } = setup();
    const outcome = await service.spawn({ ...spawnInput, egressDenyAll: false });
    expect(egressMap.read()[outcome.ip as string]).toEqual({ sourceId: 'worker:ws-1:run-1' });
    expect(docker.createCalls[0]?.labels).not.toHaveProperty('nexttime.egress-deny-all');
  });

  it('is only the source entry and the label: the container still reaches the kernel and llm-proxy without the proxy', async () => {
    const denied = setup();
    await denied.service.spawn({ ...spawnInput, egressDenyAll: true });
    const usual = setup();
    await usual.service.spawn(spawnInput);
    const container = denied.docker.createCalls[0];
    expect(container?.env).toContain('NO_PROXY=kernel,llm-proxy,localhost,127.0.0.1');
    const { 'nexttime.egress-deny-all': label, ...labels } = container?.labels ?? {};
    expect(label).toBe('true');
    expect({ ...container, labels }).toEqual(usual.docker.createCalls[0]);
  });

  it('fails the spawn, unbinds the Handle and removes the container when the entry cannot be written', async () => {
    const { config, docker, egressMap } = setup();
    const handleBindings = memoryHandleBindings();
    const service = createTaskService({
      config,
      docker,
      handleBindings,
      egressMap: failingWrites(egressMap),
    });
    await expect(service.spawn({ ...spawnInput, egressDenyAll: true })).rejects.toThrow(
      /deny-all egress entry/,
    );
    expect(docker.removeCalls).toEqual(['nexttime-task-run-1']);
    expect(handleBindings.snapshot().size).toBe(0);
    expect(await service.status('run-1')).toBeUndefined();
    expect(egressMap.read()).toEqual({});
  });

  it('restores the deny-all entry from the container label after a supervisor restart', async () => {
    const { config, docker, egressMap } = setup();
    const first = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const outcome = await first.spawn({ ...spawnInput, egressDenyAll: true });

    egressMap.unregister(outcome.ip as string, undefined); // pretend the file was also reset/lost
    const second = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    await second.reconcile();

    expect(egressMap.read()[outcome.ip as string]).toEqual({
      sourceId: 'worker:ws-1:run-1',
      allow: [DENY_ALL_FALLBACK_ALLOW],
      denyAll: true,
    });
    expect((await second.status('run-1'))?.status).toBe('running');
  });

  it('terminates a still-running deny-all run whose entry cannot be re-written after a restart; other runs keep running', async () => {
    const { config, docker, egressMap } = setup();
    const first = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap,
    });
    const evalRun = await first.spawn({ ...spawnInput, egressDenyAll: true });
    await first.spawn({ ...spawnInput, taskId: 'task-2', workerRunId: 'run-2' });

    egressMap.unregister(evalRun.ip as string, undefined);
    const second = createTaskService({
      config,
      docker,
      handleBindings: memoryHandleBindings(),
      egressMap: failingWrites(egressMap),
    });
    await second.reconcile();

    expect(docker.stopCalls.map((c) => c.name)).toEqual(['nexttime-task-run-1']);
    expect(await second.status('run-1')).toMatchObject({
      status: 'terminated',
      reason: 'egress_registration_failed',
    });
    expect((await second.status('run-2'))?.status).toBe('running');
  });
});
