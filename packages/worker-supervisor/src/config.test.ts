import { describe, expect, it } from 'vitest';
import {
  SpawnRequestSchema,
  StopRequestSchema,
  TaskSpawnRequestSchema,
  isImageAllowed,
  loadConfig,
  parseDockerConnection,
} from './config.js';

describe('loadConfig', () => {
  it('throws when NEXTTIME_DATA is not set', () => {
    expect(() => loadConfig({})).toThrow(/NEXTTIME_DATA/);
  });

  it('applies documented defaults', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/data-host' });
    expect(config.port).toBe(8081);
    expect(config.workerImage).toBe('nexttime-ai-worker-runtime');
    expect(config.workerRuntime).toBe('runc');
    expect(config.nextTimeData).toBe('/data-host');
    expect(config.localDataDir).toBe('/data');
    expect(config.networkWorkers).toBeUndefined();
    expect(config.kernelUrl).toBe('http://kernel:8080');
    expect(config.kernelLlmUrl).toBe('http://llm-proxy:8082');
    expect(config.httpProxyForWorkers).toBe('http://egress-proxy:3128');
    expect(config.noProxyForWorkers).toBe('kernel,llm-proxy,localhost,127.0.0.1');
    expect(config.workerMemoryMb).toBe(2048);
    expect(config.workerPidsLimit).toBe(512);
    expect(config.workerTmpfsMb).toBe(512);
    expect(config.workerCpus).toBe(2);
    expect(config.workerDnsSinkhole).toBeUndefined();
    expect(config.entryIdleTimeoutMs).toBe(30 * 60 * 1000);
    expect(config.egressSourceMapFile).toBe('/data/config/egress-sources.json');
    expect(config.dockerSocketPath).toBe('/var/run/docker.sock');
    expect(config.modelsJsonHostPath).toBe('/data-host/models/models.json');
    expect(config.dockerConnection).toEqual({
      kind: 'socket',
      socketPath: '/var/run/docker.sock',
    });
    // v0.16.2 (fix/supervisor-images-proxy): unset DOCKER_IMAGES_HOST and DOCKER_HOST both ->
    // the same plain-socket fallback dockerConnection above gets — dev/CI without either proxy
    // keeps working unchanged.
    expect(config.dockerImagesConnection).toEqual({
      kind: 'socket',
      socketPath: '/var/run/docker.sock',
    });
    expect(config.taskMaxRuntimeSec).toBe(3600);
    expect(config.taskWorkdirRetentionHours).toBe(72);
    expect(config.taskReapIntervalMs).toBe(10_000);
    // P1-a review follow-up (PR #233): normalized to Docker's own implicit :latest — see
    // buildTaskImageAllowlist's own doc comment.
    expect(config.taskImageAllowlist).toEqual(['nexttime-ai-worker-runtime:latest']);
  });

  it('honors every override', () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/data-host',
      LOCAL_DATA_DIR: '/local',
      SUPERVISOR_PORT: '9090',
      WORKER_IMAGE: 'custom-image',
      WORKER_RUNTIME: 'runsc',
      NETWORK_WORKERS: 'my_workers_net',
      KERNEL_URL: 'http://k:1',
      KERNEL_LLM_URL: 'http://l:2',
      HTTP_PROXY_FOR_WORKERS: 'http://p:3',
      NO_PROXY_FOR_WORKERS: 'a,b',
      WORKER_MEMORY_MB: '4096',
      WORKER_PIDS_LIMIT: '256',
      WORKER_TMPFS_MB: '128',
      WORKER_CPUS: '1.5',
      WORKER_DNS_SINKHOLE: '198.51.100.53, 198.51.100.54,',
      ENTRY_IDLE_TIMEOUT_MS: '1000',
      EGRESS_SOURCE_MAP_FILE: '/x/sources.json',
      DOCKER_SOCKET_PATH: '/tmp/docker.sock',
      DOCKER_HOST: 'tcp://docker-socket-proxy:2375',
      DOCKER_IMAGES_HOST: 'tcp://docker-socket-proxy-images:2375',
      TASK_MAX_RUNTIME_SEC: '600',
      TASK_WORKDIR_RETENTION_HOURS: '24',
      TASK_REAP_INTERVAL_MS: '5000',
      WORKER_IMAGE_ALLOWLIST: 'extra-image-a, extra-image-b',
      MODELS_JSON_HOST_PATH: '/x/accept/models.json',
    });
    expect(config).toMatchObject({
      port: 9090,
      workerImage: 'custom-image',
      workerRuntime: 'runsc',
      localDataDir: '/local',
      networkWorkers: 'my_workers_net',
      kernelUrl: 'http://k:1',
      kernelLlmUrl: 'http://l:2',
      httpProxyForWorkers: 'http://p:3',
      noProxyForWorkers: 'a,b',
      workerMemoryMb: 4096,
      workerPidsLimit: 256,
      workerTmpfsMb: 128,
      workerCpus: 1.5,
      workerDnsSinkhole: ['198.51.100.53', '198.51.100.54'],
      entryIdleTimeoutMs: 1000,
      egressSourceMapFile: '/x/sources.json',
      dockerSocketPath: '/tmp/docker.sock',
      dockerConnection: { kind: 'tcp', host: 'docker-socket-proxy', port: 2375 },
      dockerImagesConnection: { kind: 'tcp', host: 'docker-socket-proxy-images', port: 2375 },
      modelsJsonHostPath: '/x/accept/models.json',
      taskMaxRuntimeSec: 600,
      taskWorkdirRetentionHours: 24,
      taskReapIntervalMs: 5000,
    });
    expect(config.taskImageAllowlist).toEqual([
      'custom-image:latest',
      'extra-image-a:latest',
      'extra-image-b:latest',
    ]);
  });

  it('ignores non-numeric overrides and falls back to the default', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d', SUPERVISOR_PORT: 'not-a-number' });
    expect(config.port).toBe(8081);
  });

  // legacy 1071: the containers this process creates itself are not compose services, so the
  // compose `x-logging` caps never reach them; docker-compose.yml hands the same two values here.
  it('caps the logs of the containers it creates at 50m × 3 by default', () => {
    expect(loadConfig({ NEXTTIME_DATA: '/d' }).containerLog).toEqual({
      maxSize: '50m',
      maxFile: 3,
    });
  });

  it('takes the log caps from CONTAINER_LOG_MAX_SIZE and CONTAINER_LOG_MAX_FILE', () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/d',
      CONTAINER_LOG_MAX_SIZE: '200k',
      CONTAINER_LOG_MAX_FILE: '7',
    });
    expect(config.containerLog).toEqual({ maxSize: '200k', maxFile: 7 });
  });

  it('refuses to start on a log cap Docker would refuse at every create', () => {
    for (const bad of ['50', '50MB', '0m', '-1m', '1.5g', 'm']) {
      expect(() => loadConfig({ NEXTTIME_DATA: '/d', CONTAINER_LOG_MAX_SIZE: bad })).toThrow(
        /CONTAINER_LOG_MAX_SIZE/,
      );
    }
    for (const bad of ['0', '-3', 'three', '2.5']) {
      expect(() => loadConfig({ NEXTTIME_DATA: '/d', CONTAINER_LOG_MAX_FILE: bad })).toThrow(
        /CONTAINER_LOG_MAX_FILE/,
      );
    }
  });
});

// fix/socket-proxy-and-backup-user: DOCKER_HOST parsing — docker-socket-proxy sits between this
// service and /var/run/docker.sock (docker-compose.yml's `dockerapi` network); every non-`tcp://`
// or unparsable value must fall back to the plain socket path instead of being guessed at (see
// `parseDockerConnection`'s own doc comment in config.ts).
describe('parseDockerConnection', () => {
  it('falls back to the socket path when DOCKER_HOST is unset', () => {
    expect(parseDockerConnection(undefined, '/var/run/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/var/run/docker.sock',
    });
  });

  it('parses a tcp:// DOCKER_HOST into host/port', () => {
    expect(parseDockerConnection('tcp://docker-socket-proxy:2375', '/var/run/docker.sock')).toEqual(
      {
        kind: 'tcp',
        host: 'docker-socket-proxy',
        port: 2375,
      },
    );
  });

  it('defaults the port to 2375 when DOCKER_HOST omits one', () => {
    expect(parseDockerConnection('tcp://docker-socket-proxy', '/var/run/docker.sock')).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy',
      port: 2375,
    });
  });

  it('falls back to the socket path for a unix:// DOCKER_HOST (not produced by this repo)', () => {
    expect(parseDockerConnection('unix:///var/run/docker.sock', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
  });

  it('falls back to the socket path for an unparsable DOCKER_HOST', () => {
    expect(parseDockerConnection('tcp://', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
    expect(parseDockerConnection('not a url', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
  });
});

// v0.16.2 (fix/supervisor-images-proxy): DOCKER_IMAGES_HOST — a dedicated docker-socket-proxy
// instance (`docker-socket-proxy-images`, IMAGES=1 only) for GET /images's Docker reads, separate
// from DOCKER_HOST's own `docker-socket-proxy` (IMAGES=0 — turning it on would also need POST=1,
// already set for container lifecycle, which would then also grant image pull/delete). See
// config.ts's `dockerImagesConnection` doc comment.
describe('loadConfig — dockerImagesConnection (DOCKER_IMAGES_HOST)', () => {
  it('defaults to DOCKER_HOST when DOCKER_IMAGES_HOST is unset', () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/d',
      DOCKER_HOST: 'tcp://docker-socket-proxy:2375',
    });
    expect(config.dockerConnection).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy',
      port: 2375,
    });
    expect(config.dockerImagesConnection).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy',
      port: 2375,
    });
  });

  it('overrides DOCKER_HOST when DOCKER_IMAGES_HOST is set — the two connections can point at two different proxy instances', () => {
    const config = loadConfig({
      NEXTTIME_DATA: '/d',
      DOCKER_HOST: 'tcp://docker-socket-proxy:2375',
      DOCKER_IMAGES_HOST: 'tcp://docker-socket-proxy-images:2375',
    });
    expect(config.dockerConnection).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy',
      port: 2375,
    });
    expect(config.dockerImagesConnection).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy-images',
      port: 2375,
    });
  });

  it('falls back to the plain socket path when neither DOCKER_IMAGES_HOST nor DOCKER_HOST is set (dev/CI)', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d', DOCKER_SOCKET_PATH: '/tmp/docker.sock' });
    expect(config.dockerImagesConnection).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
  });
});

describe('SpawnRequestSchema', () => {
  it('accepts the required fields plus optional overrides', () => {
    expect(
      SpawnRequestSchema.safeParse({
        workspaceId: '55555555-5555-4555-8555-555555555555',
        principalId: '66666666-6666-4666-8666-666666666666',
        handle: 'h1',
      }).success,
    ).toBe(true);
    expect(
      SpawnRequestSchema.safeParse({
        workspaceId: '55555555-5555-4555-8555-555555555555',
        principalId: '66666666-6666-4666-8666-666666666666',
        handle: 'h1',
        kernelUrl: 'http://k',
        llmUrl: 'http://l',
      }).success,
    ).toBe(true);
  });

  it('rejects missing fields and unknown fields', () => {
    expect(
      SpawnRequestSchema.safeParse({ workspaceId: '55555555-5555-4555-8555-555555555555' }).success,
    ).toBe(false);
    expect(
      SpawnRequestSchema.safeParse({
        workspaceId: '55555555-5555-4555-8555-555555555555',
        principalId: '66666666-6666-4666-8666-666666666666',
        handle: 'h1',
        extra: 'nope',
      }).success,
    ).toBe(false);
  });

  it('accepts an optional egressDeny (feat/egress-definition-lists)', () => {
    expect(
      SpawnRequestSchema.safeParse({
        workspaceId: '55555555-5555-4555-8555-555555555555',
        principalId: '66666666-6666-4666-8666-666666666666',
        handle: 'h1',
        egressDeny: ['blocked.example.com'],
      }).success,
    ).toBe(true);
  });

  it('requires an admin agent’s own systemPrompt, and refuses Skills or an egress list for it (S11 AA4c-2)', () => {
    const admin = {
      workspaceId: '55555555-5555-4555-8555-555555555555',
      principalId: '66666666-6666-4666-8666-666666666666',
      handle: 'h1',
      agentKind: 'admin_agent',
    };
    const issuesOf = (body: Record<string, unknown>) =>
      SpawnRequestSchema.safeParse(body).error?.issues.map((issue) => ({
        path: issue.path,
        message: issue.message,
      }));

    expect(SpawnRequestSchema.safeParse({ ...admin, systemPrompt: 'admin' }).success).toBe(true);
    for (const systemPrompt of [undefined, '   ']) {
      expect(issuesOf({ ...admin, systemPrompt })).toEqual([
        {
          path: ['systemPrompt'],
          message:
            'an admin agent needs its own system prompt: the image’s default is the entry agent’s',
        },
      ]);
    }
    // Empty is refused by the field itself, for either kind.
    expect(SpawnRequestSchema.safeParse({ ...admin, systemPrompt: '' }).success).toBe(false);
    expect(
      issuesOf({
        ...admin,
        systemPrompt: 'admin',
        skillsInline: [{ name: 'notes', files: { 'SKILL.md': '# notes' } }],
        egressDeny: [],
      })?.map((issue) => issue.path),
    ).toEqual([['skillsInline'], ['egressDeny']]);
    // The entry agent's prompt stays optional.
    const { agentKind: _, ...entry } = admin;
    expect(SpawnRequestSchema.safeParse(entry).success).toBe(true);
  });
});

describe('StopRequestSchema', () => {
  it('requires exactly principalId', () => {
    expect(
      StopRequestSchema.safeParse({ principalId: '66666666-6666-4666-8666-666666666666' }).success,
    ).toBe(true);
    expect(StopRequestSchema.safeParse({}).success).toBe(false);
    // IdClaimSchema: a traversal-shaped id never validates (it would become a host path segment).
    expect(StopRequestSchema.safeParse({ principalId: '../../pgdata' }).success).toBe(false);
    expect(
      SpawnRequestSchema.safeParse({
        workspaceId: '55555555-5555-4555-8555-555555555555',
        principalId: '../../pgdata',
        handle: 'h1',
      }).success,
    ).toBe(false);
    expect(
      StopRequestSchema.safeParse({ principalId: '66666666-6666-4666-8666-666666666666', extra: 1 })
        .success,
    ).toBe(false);
  });
});

// taskId/workerRunId/workspaceId/onBehalfOf must be UUIDs (TaskSpawnRequestSchema's `idClaim`) —
// see the dedicated describe block below for the negative (non-UUID) cases.
const TASK_ID = '11111111-1111-1111-1111-111111111111';
const WORKER_RUN_ID = '22222222-2222-2222-2222-222222222222';
const WORKSPACE_ID = '33333333-3333-3333-3333-333333333333';
const ON_BEHALF_OF = '44444444-4444-4444-4444-444444444444';

const validTaskSpawnBody = {
  taskId: TASK_ID,
  workerRunId: WORKER_RUN_ID,
  workspaceId: WORKSPACE_ID,
  onBehalfOf: ON_BEHALF_OF,
  capabilityHandle: 'h1',
};

describe('TaskSpawnRequestSchema', () => {
  it('accepts the required fields alone', () => {
    expect(TaskSpawnRequestSchema.safeParse(validTaskSpawnBody).success).toBe(true);
  });

  it('accepts every optional field, including skillsInline', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({
        ...validTaskSpawnBody,
        image: 'custom-image',
        model: 'anthropic/claude-sonnet-5',
        systemPrompt: 'You are a Worker.',
        timeoutSec: 120,
        skillsInline: [{ name: 'inventory', files: { 'SKILL.md': '---\nname: x\n---\n\nbody\n' } }],
        egressDeny: ['blocked.example.com'],
        egressDenyAll: true,
      }).success,
    ).toBe(true);
  });

  it('takes egressDenyAll only as a boolean (S10 E3-2-0)', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, egressDenyAll: false }).success,
    ).toBe(true);
    for (const egressDenyAll of ['true', 1, null]) {
      expect(
        TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, egressDenyAll }).success,
      ).toBe(false);
    }
  });

  it('takes builtinTools only as read_only (S11 GO18a P3)', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, builtinTools: 'read_only' })
        .success,
    ).toBe(true);
    for (const builtinTools of ['all', 'READ_ONLY', '', true, null, ['read']]) {
      expect(
        TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, builtinTools }).success,
      ).toBe(false);
    }
  });

  it('rejects the removed skills[] host-path field (lane-6 review P1-3 — unknown field, strict schema)', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({
        ...validTaskSpawnBody,
        skills: [{ name: 'inventory', hostPath: '/host/data/ontology/skills/inventory' }],
      }).success,
    ).toBe(false);
  });

  it('rejects missing required fields and unknown fields (strict)', () => {
    expect(TaskSpawnRequestSchema.safeParse({ taskId: TASK_ID }).success).toBe(false);
    expect(TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, extra: 'x' }).success).toBe(
      false,
    );
  });

  it('rejects an empty systemPrompt (P-A2 — optional, but never the empty string)', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, systemPrompt: '' }).success,
    ).toBe(false);
  });

  it('rejects a non-positive or non-integer timeoutSec', () => {
    expect(TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, timeoutSec: 0 }).success).toBe(
      false,
    );
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, timeoutSec: -5 }).success,
    ).toBe(false);
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, timeoutSec: 1.5 }).success,
    ).toBe(false);
  });

  describe('skillsInline (S2.14)', () => {
    const withSkillsInline = (skillsInline: unknown) =>
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, skillsInline }).success;

    it('accepts a valid single-file entry', () => {
      expect(
        withSkillsInline([
          { name: 'diagnose-network', files: { 'SKILL.md': '---\nname: x\n---\n\nbody\n' } },
        ]),
      ).toBe(true);
    });

    it('accepts a nested reference file alongside SKILL.md', () => {
      expect(
        withSkillsInline([
          {
            name: 'diagnose-network',
            files: {
              'SKILL.md': '---\nname: x\n---\n\nbody\n',
              'references/notes.md': 'extra',
            },
          },
        ]),
      ).toBe(true);
    });

    it('rejects an entry with no files', () => {
      expect(withSkillsInline([{ name: 'x', files: {} }])).toBe(false);
    });

    it('rejects an entry missing SKILL.md', () => {
      expect(withSkillsInline([{ name: 'x', files: { 'other.md': 'y' } }])).toBe(false);
    });

    it('rejects an unsafe skill name (same safe-single-path-segment rule as every other name field in this schema)', () => {
      expect(withSkillsInline([{ name: '../../etc', files: { 'SKILL.md': 'y' } }])).toBe(false);
      expect(withSkillsInline([{ name: '..', files: { 'SKILL.md': 'y' } }])).toBe(false);
    });

    it('rejects a file name that escapes the skill directory', () => {
      expect(
        withSkillsInline([{ name: 'x', files: { 'SKILL.md': 'y', '../../etc/passwd': 'z' } }]),
      ).toBe(false);
      expect(
        withSkillsInline([{ name: 'x', files: { 'SKILL.md': 'y', '/etc/passwd': 'z' } }]),
      ).toBe(false);
    });

    it('rejects a file whose content exceeds the per-file byte cap', () => {
      expect(
        withSkillsInline([{ name: 'x', files: { 'SKILL.md': 'a'.repeat(512 * 1024 + 1) } }]),
      ).toBe(false);
    });

    it('rejects a set of files whose combined size exceeds the total byte cap', () => {
      const big = 'a'.repeat(500 * 1024);
      expect(
        withSkillsInline([
          {
            name: 'x',
            files: {
              'SKILL.md': big,
              'references/a.md': big,
              'references/b.md': big,
              'references/c.md': big,
              'references/d.md': big,
            },
          },
        ]),
      ).toBe(false);
    });
  });

  it('rejects a taskId that is not a UUID, including a path-traversal shape', () => {
    expect(TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, taskId: 't1' }).success).toBe(
      false,
    );
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, taskId: '../../pgdata' }).success,
    ).toBe(false);
  });

  it('rejects a workerRunId/workspaceId/onBehalfOf that is not a UUID', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, workerRunId: 'r1' }).success,
    ).toBe(false);
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, workspaceId: 'w1' }).success,
    ).toBe(false);
    expect(
      TaskSpawnRequestSchema.safeParse({ ...validTaskSpawnBody, onBehalfOf: 'alice' }).success,
    ).toBe(false);
  });

  it('does not restrict capabilityHandle to a UUID shape (it is a JWT, not an id)', () => {
    expect(
      TaskSpawnRequestSchema.safeParse({
        ...validTaskSpawnBody,
        capabilityHandle: 'not-a-uuid-and-thats-fine.header.payload.sig',
      }).success,
    ).toBe(true);
  });
});

describe('isImageAllowed', () => {
  it('allows the default workerImage', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d' });
    expect(isImageAllowed(config, 'nexttime-ai-worker-runtime')).toBe(true);
  });

  it('rejects an image not in the allowlist', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d' });
    expect(isImageAllowed(config, 'some-random-image')).toBe(false);
  });

  it('additionally allows images from WORKER_IMAGE_ALLOWLIST without dropping the default', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d', WORKER_IMAGE_ALLOWLIST: 'extra-image' });
    expect(isImageAllowed(config, 'nexttime-ai-worker-runtime')).toBe(true);
    expect(isImageAllowed(config, 'extra-image')).toBe(true);
    expect(isImageAllowed(config, 'still-not-allowed')).toBe(false);
  });

  // P1-a review follow-up (post-v0.16.0, PR #233): an allowlist entry with no explicit tag means
  // Docker's own implicit :latest (`name` ≡ `name:latest`) — permits both the bare name and the
  // explicit :latest form of the *same* image, but never a genuinely different tag.
  it('an untagged allowlist entry (Docker\'s own implicit :latest) permits both the bare name and ":latest", never a different tag', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d', WORKER_IMAGE: 'x' });
    expect(isImageAllowed(config, 'x')).toBe(true);
    expect(isImageAllowed(config, 'x:latest')).toBe(true);
    expect(isImageAllowed(config, 'x:v1')).toBe(false);
  });

  it('an allowlist entry with an explicit tag only permits that exact tag, not the bare name', () => {
    const config = loadConfig({ NEXTTIME_DATA: '/d', WORKER_IMAGE: 'x:v1' });
    expect(isImageAllowed(config, 'x:v1')).toBe(true);
    expect(isImageAllowed(config, 'x')).toBe(false);
    expect(isImageAllowed(config, 'x:latest')).toBe(false);
  });
});
