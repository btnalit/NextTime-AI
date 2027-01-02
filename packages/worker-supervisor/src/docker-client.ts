/**
 * docker-client: the narrow slice of the Docker Engine API this supervisor needs (create/start/
 * stop/kill/remove/inspect one container, list containers by label, resolve the `workers` network
 * by its Compose label) — expressed as a small interface (`DockerClient`) so `resident-service.ts`
 * and its tests never depend on a real socket. `dockerode` (design doc §10.1 "worker-supervisor/
 * # docker socket") backs the real implementation: a typed client over the Engine API that already
 * handles the low-level HTTP-over-unix-socket / TLS transport, rather than hand-rolling that plus
 * the multiplexed-stream framing `attach`/`logs` use — the container's own stdio is out of this
 * half's scope (docs/development-tasks.md S1.5a task brief: "keep your API to spawn/stop/status
 * ... the next half attaches via the Docker API"), but even create/inspect/list benefit from a
 * maintained client over the alternative of parsing raw JSON HTTP responses by hand.
 *
 * Fastify was already the natural HTTP-server choice here (docs/development-tasks.md S1.5a task
 * brief calls for `Fastify inject` route tests, and it matches `@nexttime/kernel`'s own stack) —
 * dockerode is the Docker-side analogue: a well-tested, actively maintained client, not a bespoke
 * one for a package whose actual job is the *policy* around container lifecycle, not a Docker API
 * client.
 */

import Docker from 'dockerode';
import type { ContainerLogCaps, DockerConnection } from './config.js';

/** S7-E (P-C §6.5): the platform labels `deploy/worker-runtime/Dockerfile` stamps on every
 *  runtime image build — `listImages` filters to images carrying `IMAGE_PI_VERSION_LABEL` (the
 *  platform's own signal for "this is a `nexttime-ai-worker-runtime` build", as opposed to any
 *  other image the host happens to have pulled/built). */
export const IMAGE_PI_VERSION_LABEL = 'ai.nexttime.pi-version';
export const IMAGE_PLATFORM_EXTENSION_VERSION_LABEL = 'ai.nexttime.platform-extension-version';
export const IMAGE_BUILT_FROM_LABEL = 'ai.nexttime.built-from';

/** One runtime image (`GET /images`) — never a registry digest (this platform never pushes
 *  `nexttime-ai-worker-runtime`; see `id`'s own doc comment). */
export interface RuntimeImageInfo {
  /** Docker's own image id (`sha256:...`) — the actual content identity; see `ContainerState.
   *  imageId`'s doc comment for why this, not a `RepoDigests` entry, is "the digest" here. */
  readonly id: string;
  readonly tags: readonly string[];
  readonly created: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface ContainerSpec {
  readonly name: string;
  readonly image: string;
  readonly env: readonly string[];
  readonly binds: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly networkName: string;
  readonly runtime: string;
  readonly memoryMb: number;
  readonly pidsLimit: number;
  readonly tmpfsMb: number;
  /** `--cpus` equivalent (fractional cores) — mapped to `HostConfig.NanoCpus`. Lane-6 review P3:
   *  previously unset, so a spawned container had no CPU ceiling at all. */
  readonly cpus: number;
  /** Container CMD, appended by `deploy/worker-runtime/entrypoint.sh`'s own `"$@"` after its
   *  fixed pi flags (e.g. `['--model', modelId]` — task-spawn-spec.ts). `undefined` runs the
   *  image's default CMD unmodified — resident mode's entry spec never sets this. */
  readonly cmd?: readonly string[];
  /** `HostConfig.Dns` — DNS server IPs for this container, overriding Docker's own embedded DNS
   *  (127.0.0.11). `undefined`/empty leaves Docker's default behavior unchanged. Lane-6 review P3
   *  / isolation checklist "LAN: P2-8 DNS": gives an operator the mechanism to route a spawned
   *  container's DNS through a monitoring/sinkhole resolver instead of Docker's own recursive
   *  default — see `config.ts`'s `SupervisorConfig.workerDnsSinkhole` doc comment for why this
   *  matters (a potential covert egress channel egress-proxy's HTTP(S)-only policy doesn't cover). */
  readonly dns?: readonly string[];
}

export interface ContainerState {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  /** Docker's own `State.Status` (`running`/`exited`/`created`/`dead`/...). */
  readonly status: string;
  readonly startedAt: string | undefined;
  /** IP on the `workers` network — `undefined` when not running (Docker only assigns one to a
   *  running container's network endpoint). */
  readonly ip: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  /** Docker's `State.ExitCode` — only meaningful (and only surfaced) once the container is no
   *  longer running; `undefined` while `running` is true (task-service.ts's status/reap logic). */
  readonly exitCode: number | undefined;
  /** S7-E (P-C §6.5 决定 E2): Docker's own top-level `Image` field — the resolved image id
   *  (`sha256:...`) this container was actually created from, immutable for the container's whole
   *  life even if the tag it was created with is later reassigned to different content. This, not
   *  `IMAGE_LABEL`'s tag/digest *string*, is what `runtime_inventory`'s "待重建" derivation compares
   *  against the active image's own resolved id (`inspectImage`) — a same-tag rebuild changes this
   *  even though the label string does not. */
  readonly imageId: string;
}

export interface DockerClient {
  /** Creates and starts a container from `spec`. Fails if a container with that name already
   *  exists — callers are expected to have already decided whether to reuse or recreate (see
   *  `resident-service.ts`'s spawn logic). */
  createAndStart(spec: ContainerSpec): Promise<ContainerState>;
  /** `undefined` when no container with that name exists. */
  inspectByName(name: string): Promise<ContainerState | undefined>;
  /** Graceful stop (SIGTERM, then SIGKILL after `timeoutSeconds`). No-op if already stopped. */
  stop(name: string, timeoutSeconds: number): Promise<void>;
  /** Force-removes a container (stops it first if still running). No-op if it doesn't exist. */
  remove(name: string): Promise<void>;
  /** The last `lines` entries of a container's output, its stdout followed by its stderr. Docker
   *  keeps an entry to 16 KB, so the size is bounded too. Rejects when they cannot be read within
   *  `timeoutMs`, or no container with that name exists. */
  outputTail(name: string, lines: number, timeoutMs: number): Promise<string>;
  /** Every container carrying `label=value`, running or not. */
  listByLabel(label: string, value: string): Promise<ContainerState[]>;
  /** Resolves the Docker network name to attach spawned containers to: `explicitName` verbatim
   *  when given (`NETWORK_WORKERS` env — config.ts), otherwise the one network Compose labelled
   *  `com.docker.compose.network=workers` (Compose stamps this label on every network/container/
   *  volume it creates, keyed by the network's name *inside* the compose file — `workers` — not
   *  the project-prefixed name Docker actually stores it under, e.g. `nexttime-ai_workers`; this
   *  is exactly why the label lookup exists instead of hardcoding the prefixed name). Throws if
   *  zero or more than one network matches and no explicit override was given. */
  resolveNetworkByComposeLabel(networkLabel: string, explicitName?: string): Promise<string>;
  /** Subscribes to the Docker Engine's container-lifecycle event stream (`GET /events?filters=
   *  {"type":["container"],"event":[...],"label":[...]}`) — feat/egress-docker-events, used by
   *  `docker-events.ts` for event-driven egress de-registration (see that module's own doc
   *  comment). `event`/`label` are passed through verbatim as Engine API filter values (a bare
   *  label key, no `=value`, matches the key regardless of value — `docker-events.ts` relies on
   *  this to match both resident mode's `nexttime.role=entry` and Task mode's
   *  `nexttime.role=worker` with one filter entry). Rejects if the connection cannot be
   *  established (e.g. `docker-socket-proxy` refuses `GET /events`, docker-compose.yml) — unlike
   *  every other method here, this is NOT translated into a resolved "not found" value; callers
   *  must catch it themselves (`docker-events.ts` does, per this task's fail-safe requirement:
   *  never crash the supervisor over a missing events subscription). */
  getContainerEvents(options: {
    readonly event: readonly string[];
    readonly label: readonly string[];
  }): Promise<NodeJS.ReadableStream>;
  /** S7-E (P-C §6.5 "GET /images（只列带平台 label 的镜像）"): every image carrying `labelKey`
   *  (bare key, matches any value — same `docker.listContainers`-style filter shape
   *  `getContainerEvents`'s own `label` option already uses). */
  listImages(labelKey: string): Promise<RuntimeImageInfo[]>;
  /** Resolves one image by tag/digest/id — `undefined` when the host has no such image (never
   *  filtered by label; used to resolve the *active* image even when it happens to carry none of
   *  the platform labels). */
  inspectImage(nameOrTag: string): Promise<RuntimeImageInfo | undefined>;
}

const COMPOSE_NETWORK_LABEL = 'com.docker.compose.network';

function toContainerState(inspect: Docker.ContainerInspectInfo): ContainerState {
  const networks = inspect.NetworkSettings?.Networks ?? {};
  const firstNetwork = Object.values(networks)[0];
  return {
    id: inspect.Id,
    name: inspect.Name.replace(/^\//, ''),
    running: inspect.State?.Running ?? false,
    status: inspect.State?.Status ?? 'unknown',
    startedAt:
      inspect.State?.StartedAt && inspect.State.StartedAt !== '0001-01-01T00:00:00Z'
        ? inspect.State.StartedAt
        : undefined,
    ip: firstNetwork?.IPAddress || undefined,
    labels: inspect.Config?.Labels ?? {},
    exitCode: inspect.State?.Running ? undefined : inspect.State?.ExitCode,
    // `inspect.Image` (top-level, NOT `inspect.Config.Image`) is the resolved image id Docker
    // actually created this container from — see `ContainerState.imageId`'s own doc comment.
    imageId: inspect.Image,
  };
}

/** `RepoDigests` entries look like `"repo@sha256:..."` — kept only for a possible future need;
 *  `toRuntimeImageInfo` below deliberately does not use it (see `RuntimeImageInfo.id`'s doc
 *  comment: a locally-built, never-pushed image has no meaningful registry digest). */
function toRuntimeImageInfo(image: Docker.ImageInfo): RuntimeImageInfo {
  return {
    id: image.Id,
    tags: (image.RepoTags ?? []).filter((tag) => tag !== '<none>:<none>'),
    created: new Date(image.Created * 1000).toISOString(),
    labels: image.Labels ?? {},
  };
}

/** `connection` (fix/socket-proxy-and-backup-user): `docker-compose.yml` no longer bind-mounts
 *  `/var/run/docker.sock` into this container — every Docker Engine API call now goes through
 *  `docker-socket-proxy` over the `dockerapi` network (`DOCKER_HOST=tcp://docker-socket-
 *  proxy:2375`, parsed by `config.ts`'s `parseDockerConnection`). The `socket` variant survives
 *  for tests and any non-compose run (e.g. a bare `node dist/index.js` against a local
 *  `/var/run/docker.sock`) that never sets `DOCKER_HOST`. The proxies let through the requests this
 *  client sends and nothing else (legacy 1281, `deploy/docker-proxy-runtime/`, `-images/`;
 *  `proxy-rules.test.ts` holds them together), so a call added here needs its rule there. No API
 *  version on the client: the rules know no /vX.Y prefix. */
export interface CreateDockerClientOptions {
  readonly connection: DockerConnection;
  /** legacy 1071: set as `HostConfig.LogConfig` on every container `createAndStart` makes — see
   *  `SupervisorConfig.containerLog`. Required, so a client that creates containers cannot be
   *  wired without it. */
  readonly containerLog: ContainerLogCaps;
}

export function createDockerClient(options: CreateDockerClientOptions): DockerClient {
  const docker =
    options.connection.kind === 'tcp'
      ? new Docker({ host: options.connection.host, port: options.connection.port })
      : new Docker({ socketPath: options.connection.socketPath });

  return {
    async createAndStart(spec: ContainerSpec): Promise<ContainerState> {
      const container = await docker.createContainer({
        name: spec.name,
        Image: spec.image,
        Cmd: spec.cmd ? [...spec.cmd] : undefined,
        Env: [...spec.env],
        Labels: { ...spec.labels },
        OpenStdin: true,
        StdinOnce: false,
        Tty: false,
        HostConfig: {
          Binds: [...spec.binds],
          CapDrop: ['ALL'],
          // `no-new-privileges` (S2.8 task brief) applies to every spawned container, entry and
          // Worker alike — it only blocks setuid/setgid privilege escalation, which neither mode
          // relies on (both already run as non-root `nexttime`, uid 10001), so this is a no-op
          // hardening addition for resident mode, not a behavior change.
          SecurityOpt: ['no-new-privileges'],
          ReadonlyRootfs: true,
          Tmpfs: { '/tmp': `size=${spec.tmpfsMb}m` },
          Memory: spec.memoryMb * 1024 * 1024,
          // Lane-6 review P3: without an explicit MemorySwap, Docker defaults it to 2x Memory —
          // a container could use up to twice its stated memory limit via swap. Setting it equal
          // to Memory caps total memory+swap at exactly the configured limit (no extra swap).
          MemorySwap: spec.memoryMb * 1024 * 1024,
          // Lane-6 review P3: previously no CPU ceiling at all — Memory/PidsLimit/Tmpfs were
          // already bounded, CPU was the one resource dimension left unlimited. NanoCpus (Docker's
          // simplified CPU-limit field, mutually exclusive with CpuQuota/CpuPeriod) avoids the
          // period/quota unit arithmetic for the same effect.
          NanoCpus: Math.round(spec.cpus * 1_000_000_000),
          PidsLimit: spec.pidsLimit,
          NetworkMode: spec.networkName,
          RestartPolicy: { Name: 'no' },
          Runtime: spec.runtime,
          Dns: spec.dns && spec.dns.length > 0 ? [...spec.dns] : undefined,
          // legacy 1071: rotated json-file logs. The driver is named, not left to the daemon's
          // default, because max-size / max-file are json-file options; the same caps as every
          // compose service's `x-logging` (docker-compose.yml).
          LogConfig: {
            Type: 'json-file',
            Config: {
              'max-size': options.containerLog.maxSize,
              'max-file': String(options.containerLog.maxFile),
            },
          },
        },
      });
      await container.start();
      const inspect = await container.inspect();
      return toContainerState(inspect);
    },

    async inspectByName(name: string): Promise<ContainerState | undefined> {
      try {
        const inspect = await docker.getContainer(name).inspect();
        return toContainerState(inspect);
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }
    },

    async stop(name: string, timeoutSeconds: number): Promise<void> {
      try {
        await docker.getContainer(name).stop({ t: timeoutSeconds });
      } catch (err) {
        if (isNotFound(err) || isNotModified(err)) return;
        throw err;
      }
    },

    async remove(name: string): Promise<void> {
      try {
        await docker.getContainer(name).remove({ force: true });
      } catch (err) {
        if (isNotFound(err)) return;
        throw err;
      }
    },

    async outputTail(name: string, lines: number, timeoutMs: number): Promise<string> {
      const signal = AbortSignal.timeout(timeoutMs);
      // docker-modem never settles when the connection drops partway through an answer, not even
      // on its own `abortSignal`: the limit is waited for here too.
      const frames = await Promise.race([
        docker
          .getContainer(name)
          .logs({ stdout: true, stderr: true, tail: lines, abortSignal: signal }),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      return demuxOutput(frames);
    },

    async listByLabel(label: string, value: string): Promise<ContainerState[]> {
      const containers = await docker.listContainers({
        all: true,
        filters: { label: [`${label}=${value}`] },
      });
      const states = await Promise.all(
        containers.map((c) => docker.getContainer(c.Id).inspect().then(toContainerState)),
      );
      return states;
    },

    async resolveNetworkByComposeLabel(
      networkLabel: string,
      explicitName?: string,
    ): Promise<string> {
      if (explicitName) return explicitName;
      const networks = await docker.listNetworks({
        filters: { label: [`${COMPOSE_NETWORK_LABEL}=${networkLabel}`] },
      });
      if (networks.length === 1) {
        const name = networks[0]?.Name;
        if (name) return name;
      }
      throw new Error(
        networks.length === 0
          ? `no Docker network found with label ${COMPOSE_NETWORK_LABEL}=${networkLabel} — set NETWORK_WORKERS explicitly if this is not running under docker compose`
          : `${networks.length} Docker networks found with label ${COMPOSE_NETWORK_LABEL}=${networkLabel} — set NETWORK_WORKERS explicitly to disambiguate`,
      );
    },

    async getContainerEvents(options: {
      readonly event: readonly string[];
      readonly label: readonly string[];
    }): Promise<NodeJS.ReadableStream> {
      return docker.getEvents({
        filters: {
          type: ['container'],
          event: [...options.event],
          label: [...options.label],
        },
      });
    },

    async listImages(labelKey: string): Promise<RuntimeImageInfo[]> {
      const images = await docker.listImages({ filters: { label: [labelKey] } });
      return images.map(toRuntimeImageInfo);
    },

    async inspectImage(nameOrTag: string): Promise<RuntimeImageInfo | undefined> {
      try {
        const inspect = await docker.getImage(nameOrTag).inspect();
        return {
          id: inspect.Id,
          // `ImageInspectInfo.Created` is already an ISO string (unlike `ImageInfo.Created`'s own
          // epoch-seconds number from `listImages` — @types/dockerode's two distinct shapes).
          tags: inspect.RepoTags.filter((tag) => tag !== '<none>:<none>'),
          created: inspect.Created,
          labels: inspect.Config.Labels,
        };
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }
    },
  };
}

/** Docker multiplexes the output of a container without a TTY: each frame is one byte for the
 *  stream (1 stdout, 2 stderr), three of padding, a big-endian length, then that many bytes. A long
 *  line spans several frames, and frames of the two streams alternate, so each is joined on its
 *  own. */
function demuxOutput(frames: Buffer): string {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  for (let at = 0; at + 8 <= frames.length; ) {
    const end = at + 8 + frames.readUInt32BE(at + 4);
    (frames[at] === 2 ? stderr : stdout).push(frames.subarray(at + 8, end));
    at = end;
  }
  return `${Buffer.concat(stdout).toString('utf8')}\n${Buffer.concat(stderr).toString('utf8')}`;
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'statusCode' in err && err.statusCode === 404;
}

function isNotModified(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'statusCode' in err && err.statusCode === 304;
}

/** v0.16.2 (fix/supervisor-images-proxy): duck-types the `.statusCode` `docker-modem` attaches to
 *  a rejected Engine API call (`Modem.prototype.buildPayload` — same property `isNotFound`/
 *  `isNotModified` above already rely on for 404/304). Exported so `server.ts`'s `GET /images`
 *  handler can distinguish "Docker/the proxy rejected this call" (e.g.
 *  `docker-socket-proxy-images` 403ing an unexpected verb) from an unrelated internal error and
 *  report the real upstream status instead of leaking whatever HTTP code the failed call happened
 *  to carry as if it were this service's own decision. */
export function dockerErrorStatusCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('statusCode' in err)) return undefined;
  const status = (err as { statusCode: unknown }).statusCode;
  return typeof status === 'number' ? status : undefined;
}
