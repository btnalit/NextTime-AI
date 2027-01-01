import Docker from 'dockerode';

/**
 * docker-client: the narrow slice of the Docker Engine API this gate's transport needs (list/
 * inspect/restart/start/stop one or more containers, tail logs, ping) — expressed as a small
 * interface (`DockerClient`) so `transport.ts` and its tests never depend on a real socket, the
 * same pattern `packages/worker-supervisor/src/docker-client.ts` established for this repo
 * (dockerode wraps the low-level HTTP-over-unix-socket transport and the multiplexed-stream log
 * framing, rather than hand-rolling either).
 *
 * This gate never shells out to the `docker` CLI (task brief: "no docker CLI in the image") —
 * every Operation in `../manifest.json` is `binding.kind: 'cli'` for `params_schema`/wire-shape
 * consistency with the base package's `CliBindingSchema`, but the *implementation* backing it is
 * this dockerode client, not `@nexttime/gatekeeper-base`'s own shell-executing `CliTransport`
 * (`kinds/cli.ts`) — see `transport.ts`'s module doc for why `main()`'s env-driven bootstrap
 * cannot be reused here.
 *
 * Connection (fix/gate-docker-socket-proxy): `docker-compose.yml` no longer bind-mounts
 * `/var/run/docker.sock` into this gate's own container — this was the last direct docker.sock
 * consumer in the file (agent-host/worker-supervisor already went through their own
 * `docker-socket-proxy` instance, see that service's own compose comment). `createDockerClient`
 * now goes through a second, gate-dedicated proxy instance instead
 * (`DOCKER_HOST=tcp://docker-socket-proxy-gate:2375` on the `dockerapi-gate` network, parsed by
 * `parseDockerConnection` below — same contract as the other two consumers' own copies). The
 * `socket` variant survives as the fallback for tests and any non-compose run that never sets
 * `DOCKER_HOST`.
 */

export interface ContainerSummary {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  /** Docker's short state word (`running`/`exited`/`created`/`dead`/...). */
  readonly state: string;
  /** A human-readable status string (`Up 3 hours`, `Exited (0) 2 minutes ago`, ...). */
  readonly status: string;
  /** Every label. Read inside this gate (the agent-container check, compose grouping), and returned
   *  as is only by `container.inspect` (legacy 966, `transport.ts` `listItemOf`). */
  readonly labels: Readonly<Record<string, string>>;
}

export const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
export const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';

export interface ListContainersOptions {
  /** `false` restricts to running containers only; default (and docker ps's own default without
   *  `--all`) is running-only — this gate defaults to `all: true` in `transport.ts` so `simulate`/
   *  `compose.ls` see stopped containers too, matching `docker ps --all`. */
  readonly all?: boolean;
  /** Filters to containers labelled `com.docker.compose.project=<project>`. */
  readonly project?: string;
}

export interface TimedLog {
  readonly text: string;
  /** How many lines `text` holds, as Docker counts them for `tail`: one for every 16 KiB of a
   *  longer line. As many as were asked for means older ones may have been left out. */
  readonly lines: number;
}

export interface DockerClient {
  listContainers(options?: ListContainersOptions): Promise<ContainerSummary[]>;
  /** Throws if no container with this id/name exists (dockerode's own 404, not swallowed — a
   *  gate observe/simulate call for an unknown container should surface as an error, not a
   *  silently empty result). */
  inspectContainer(id: string): Promise<ContainerSummary>;
  /** The last `tail` lines of stdout and stderr, those from `since` on when it is given, each
   *  starting with the time Docker received it (`timedLogText` below). */
  logsTail(id: string, tail: number, since?: Date): Promise<TimedLog>;
  restart(id: string, timeoutSeconds: number): Promise<void>;
  start(id: string): Promise<void>;
  /** No-op if already stopped. */
  stop(id: string, timeoutSeconds?: number): Promise<void>;
  ping(): Promise<void>;
}

function stripLeadingSlash(name: string): string {
  return name.startsWith('/') ? name.slice(1) : name;
}

function summaryFromListEntry(entry: Docker.ContainerInfo): ContainerSummary {
  return {
    id: entry.Id,
    name: stripLeadingSlash(entry.Names[0] ?? entry.Id),
    image: entry.Image,
    state: entry.State,
    status: entry.Status,
    labels: entry.Labels ?? {},
  };
}

function summaryFromInspect(inspect: Docker.ContainerInspectInfo): ContainerSummary {
  const state = inspect.State;
  const status =
    state?.Running === true
      ? `Up since ${state.StartedAt ?? 'unknown'}`
      : `Exited (${state?.ExitCode ?? 'unknown'})`;
  return {
    id: inspect.Id,
    name: stripLeadingSlash(inspect.Name ?? inspect.Id),
    image: inspect.Config?.Image ?? '',
    state: state?.Status ?? 'unknown',
    status,
    labels: inspect.Config?.Labels ?? {},
  };
}

/**
 * Docker's `container.logs()` response for a non-TTY container multiplexes stdout/stderr as a
 * sequence of frames: 1-byte stream type (0=stdin, 1=stdout, 2=stderr), 3 reserved zero bytes, a
 * 4-byte big-endian payload length, then that many payload bytes. A `Tty: true` container's logs
 * are not framed at all — this returns the raw text whenever the buffer does not start
 * with a recognizable frame header, line by line, rather than misparsing it.
 */
function logFrames(buf: Buffer): string[] {
  if (buf.length < 8 || !isFrameHeader(buf, 0)) return buf.toString('utf8').split(/(?<=\n)/);
  const chunks: string[] = [];
  let offset = 0;
  while (offset + 8 <= buf.length && isFrameHeader(buf, offset)) {
    const size = buf.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buf.length) break;
    chunks.push(buf.subarray(start, end).toString('utf8'));
    offset = end;
  }
  return chunks;
}

/** What `timestamps: true` puts before each message: RFC 3339 with nanoseconds, and a space. */
const LOG_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d+(Z|[+-]\d{2}:\d{2}) /;

/**
 * The text of a log read with `timestamps: true` (legacy 1187): every line starts with the time
 * Docker received it, in UTC to the second — ten characters a line less in an answer the Worker
 * sees at most 16,000 characters of, and the one form the kernel reads as a line's time
 * (`LINE_TIME`, `substrate/redaction/tail-check.ts`). Docker splits a line longer than 16 KiB into
 * messages that carry one and the same time: they are one line here, its time at its start alone.
 * A message the container ended without a line break (a prompt, a crash) is ended here, so the next
 * one starts a line.
 */
export function timedLogText(buf: Buffer): TimedLog {
  const text: string[] = [];
  let lines = 0;
  let last = '';
  let open = false;
  for (const frame of logFrames(buf)) {
    if (frame === '') continue;
    const at = LOG_TIME.exec(frame);
    const time = at?.[0] ?? '';
    // Without frames, the pieces of a long line follow one another with the time still between them.
    const pieces = time === '' ? [frame] : frame.slice(time.length).split(time);
    const message = pieces.join('');
    if (open && time !== '' && time === last) {
      text.push(message);
    } else {
      if (open) text.push('\n');
      text.push(at ? `${utcSecond(`${at[1]}${at[2]}`)} ${message}` : message);
    }
    lines += pieces.length;
    last = time;
    open = !message.endsWith('\n');
  }
  return { text: text.join(''), lines };
}

/** `2026-01-31T16:00:00+08:00` as `2026-01-31T08:00:00Z`. */
const utcSecond = (time: string): string => `${new Date(time).toISOString().slice(0, 19)}Z`;

function isFrameHeader(buf: Buffer, offset: number): boolean {
  const streamType = buf[offset];
  return (
    (streamType === 0 || streamType === 1 || streamType === 2) &&
    buf[offset + 1] === 0 &&
    buf[offset + 2] === 0 &&
    buf[offset + 3] === 0
  );
}

function isNotModified(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'statusCode' in err && err.statusCode === 304;
}

/** How this module reaches the Docker Engine API — a plain Unix socket (`socketPath`, the pre-
 *  fix/gate-docker-socket-proxy default and what tests still use) or a `docker-socket-proxy`
 *  instance's HTTP listener (`tcp`, `DOCKER_HOST=tcp://docker-socket-proxy-gate:2375` —
 *  docker-compose.yml's `dockerapi-gate` network). Duplicated from `@nexttime/worker-supervisor`'s
 *  `config.ts` / `@nexttime/agent-host`'s `container-io.ts` identical type rather than shared:
 *  same reasoning both of those give on their own copy — each internal-plane client owns its own
 *  IO-free env parsing. */
export type DockerConnection =
  | { readonly kind: 'socket'; readonly socketPath: string }
  | { readonly kind: 'tcp'; readonly host: string; readonly port: number };

/** Parses `DOCKER_HOST` into a `DockerConnection` — same contract (and same reasoning: only
 *  `tcp://host:port` is recognized, everything else falls back to `fallbackSocketPath`) as
 *  `@nexttime/worker-supervisor`'s `config.ts` `parseDockerConnection` / `@nexttime/agent-host`'s
 *  `container-io.ts` `parseDockerConnection`, duplicated for the reason given on `DockerConnection`
 *  above. */
export function parseDockerConnection(
  dockerHost: string | undefined,
  fallbackSocketPath: string,
): DockerConnection {
  const fallback: DockerConnection = { kind: 'socket', socketPath: fallbackSocketPath };
  if (!dockerHost || !dockerHost.startsWith('tcp://')) return fallback;
  let url: URL;
  try {
    url = new URL(dockerHost);
  } catch {
    return fallback;
  }
  if (!url.hostname) return fallback;
  const port = url.port ? Number.parseInt(url.port, 10) : 2375;
  if (!Number.isFinite(port) || port <= 0) return fallback;
  return { kind: 'tcp', host: url.hostname, port };
}

export interface CreateDockerClientOptions {
  readonly connection: DockerConnection;
}

/** No API version is given to dockerode: the proxy's rules (`deploy/docker-proxy-gate/`) name each
 *  request by its whole path and know no `/vX.Y` in front of it, so with one every call is a 403. A
 *  request added here needs its rule there; `proxy-rules.test.ts` holds the two together. */
export function createDockerClient(options: CreateDockerClientOptions): DockerClient {
  const docker =
    options.connection.kind === 'tcp'
      ? new Docker({ host: options.connection.host, port: options.connection.port })
      : new Docker({ socketPath: options.connection.socketPath });

  return {
    async listContainers(listOptions: ListContainersOptions = {}): Promise<ContainerSummary[]> {
      const filters: Record<string, string[]> = {};
      if (listOptions.project) filters.label = [`${COMPOSE_PROJECT_LABEL}=${listOptions.project}`];
      const entries = await docker.listContainers({
        all: listOptions.all ?? true,
        filters: Object.keys(filters).length > 0 ? filters : undefined,
      });
      return entries.map(summaryFromListEntry);
    },

    async inspectContainer(id: string): Promise<ContainerSummary> {
      const inspect = await docker.getContainer(id).inspect();
      return summaryFromInspect(inspect);
    },

    async logsTail(id: string, tail: number, since?: Date): Promise<TimedLog> {
      const raw = await docker.getContainer(id).logs({
        stdout: true,
        stderr: true,
        tail,
        // Seconds since the epoch, with a fraction: the Engine takes no other form.
        ...(since !== undefined ? { since: (since.getTime() / 1000).toFixed(3) } : {}),
        follow: false,
        timestamps: true,
      });
      return timedLogText(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as unknown as string));
    },

    async restart(id: string, timeoutSeconds: number): Promise<void> {
      await docker.getContainer(id).restart({ t: timeoutSeconds });
    },

    async start(id: string): Promise<void> {
      await docker.getContainer(id).start();
    },

    async stop(id: string, timeoutSeconds?: number): Promise<void> {
      try {
        await docker
          .getContainer(id)
          .stop(timeoutSeconds !== undefined ? { t: timeoutSeconds } : {});
      } catch (err) {
        if (isNotModified(err)) return;
        throw err;
      }
    },

    async ping(): Promise<void> {
      await docker.ping();
    },
  };
}
