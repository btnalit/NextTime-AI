import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { GateAnnouncedChangeScope, GateAnnouncedLogScope, Operation } from '@nexttime/shared';
import {
  DEFAULT_INTERNAL_TOKEN_FILE,
  internalAuthorizationHeader,
  normalizeInternalToken,
} from '@nexttime/shared';

/**
 * announce: P-B1 gate self-registration (docs/platform-admin-design.md §6.3 "打包门自注册";
 * docs/development-tasks.md P-B 决定 ⑤). On start, and then every `GATE_ANNOUNCE_INTERVAL_SEC`
 * as a heartbeat, a gate tells the kernel who it is — its stable `GATE_ID`, connector, transport
 * kind, human-readable target, the URL the kernel should call it at, and the manifest it serves
 * from `describe_operations` — via `POST /internal/gates/announce` on the internal plane, with
 * the gate's own credential (R-03: compose mounts `internal_gate_to_kernel` — gate-host:
 * `internal_gate_host_to_kernel` — at `/run/secrets/internal_token`; the kernel admits it on
 * announce, plus a packaged gate's reads of its two lists (`scope-list.ts`) and gate-host's
 * instance pull, never on another service's route).
 *
 * Opt-in: without `GATE_ID`, `GATE_CONNECTOR` and `KERNEL_URL` this is a no-op (accept fixtures,
 * ad-hoc gates and P-B2's host mode keep working unchanged). Never a credential: the body has no
 * field for one and the token is never logged. A failure is a warning, never a crash — a gate is
 * useful to the workspaces that already enabled it even while the kernel is unreachable.
 *
 * Env:
 *   GATE_ID                     stable identity, `^[a-z0-9][a-z0-9-]{1,63}$` (compose config)
 *   GATE_CONNECTOR              接入包 name, `^[a-z0-9][a-z0-9-]{0,63}$` (`docker`, `ragflow`, …)
 *   KERNEL_URL                  kernel base URL, e.g. http://kernel:8080
 *   GATE_INTERNAL_TOKEN_FILE    default /run/secrets/internal_token
 *   GATE_ANNOUNCE_INTERVAL_SEC  default 60
 *   GATE_PUBLIC_ENDPOINT        URL the kernel calls this gate at; default http://<GATE_SERVICE_NAME|hostname>:<GATE_PORT>
 *   GATE_SERVICE_NAME           compose service name for the default endpoint
 *   GATE_TARGET                 human-readable target; default RAGFLOW_BASE_URL, else DOCKER_HOST, else ''
 *   GATE_DISPLAY_NAME           default GATE_ID
 */

export const GATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const CONNECTOR_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_INTERVAL_SEC = 60;
const REQUEST_TIMEOUT_MS = 5_000;
const BACKOFF_CAP_MS = 30_000;

export interface Announcer {
  start(): void;
  stop(): void;
  /** One announce now; resolves `true` on HTTP 200. Exposed for tests and for `start()`. */
  announceOnce(): Promise<boolean>;
}

export interface AnnouncerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly manifest: readonly Operation[];
  /** Legacy 1153: what this gate's change Operations could act on, asked before every
   *  announcement (`docker compose` projects come and go). A gate that holds its changes to no
   *  list leaves it out. It must settle promptly and never reject: the heartbeat waits for it. */
  readonly changeScope?: () => Promise<GateAnnouncedChangeScope>;
  /** Legacy 1164: the platform's own services this gate could read the log of, asked together with
   *  `changeScope` and held to the same terms. A kernel from before it refuses the field; the
   *  heartbeat then goes out without it (`postAnnouncement`). */
  readonly logScope?: () => Promise<GateAnnouncedLogScope>;
  /** Legacy 1185: the Operations of `manifest` the gate's own configuration refuses whatever their
   *  params are (`GatekeeperBase.unusableOperations`). Sent only when there are some: the kernel
   *  then shows the gate as misconfigured, and one from before 1185 refuses a field it does not
   *  know, so a gate with nothing to report still registers with it. */
  readonly unusableOperations?: readonly string[];
  readonly log?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly setTimeoutImpl?: typeof setTimeout;
  readonly clearTimeoutImpl?: typeof clearTimeout;
}

export interface AnnounceBody {
  readonly gateId: string;
  readonly connector: string;
  readonly transportKind: 'http' | 'mcp' | 'cli' | 'ssh';
  readonly target: string;
  readonly endpoint: string;
  readonly healthEndpoint: string;
  readonly displayName: string;
  readonly operations: readonly Operation[];
  /** Legacy 1153: only a gate that holds its changes to a list of targets sends it. */
  readonly changeScope?: GateAnnouncedChangeScope;
  /** Legacy 1164: only a gate that holds its log reads to a list of platform services sends it. */
  readonly logScope?: GateAnnouncedLogScope;
  /** Legacy 1185: only a gate with some sends it. */
  readonly unusableOperations?: readonly string[];
}

function transportKindOf(env: NodeJS.ProcessEnv): AnnounceBody['transportKind'] {
  const kind = env.GATE_TRANSPORT_KIND ?? 'http';
  if (kind === 'http' || kind === 'mcp' || kind === 'cli' || kind === 'ssh') return kind;
  throw new Error(`announce: GATE_TRANSPORT_KIND must be http/mcp/cli/ssh (got "${kind}")`);
}

/** The body this gate would announce, or `null` when self-registration is not configured. */
export function buildAnnounceBody(
  env: NodeJS.ProcessEnv,
  manifest: readonly Operation[],
): AnnounceBody | null {
  const gateId = env.GATE_ID?.trim();
  const connector = env.GATE_CONNECTOR?.trim();
  const kernelUrl = env.KERNEL_URL?.trim();
  if (!gateId && !connector) return null;
  if (!gateId || !connector || !kernelUrl) {
    throw new Error(
      'announce: GATE_ID, GATE_CONNECTOR and KERNEL_URL must all be set for self-registration (or none of them)',
    );
  }
  if (!GATE_ID_PATTERN.test(gateId)) {
    throw new Error(`announce: GATE_ID "${gateId}" must match ${GATE_ID_PATTERN}`);
  }
  if (!CONNECTOR_NAME_PATTERN.test(connector)) {
    throw new Error(`announce: GATE_CONNECTOR "${connector}" must match ${CONNECTOR_NAME_PATTERN}`);
  }
  const port = env.GATE_PORT ?? '8090';
  const endpoint = (
    env.GATE_PUBLIC_ENDPOINT ?? `http://${env.GATE_SERVICE_NAME ?? hostname()}:${port}`
  ).replace(/\/$/, '');
  return {
    gateId,
    connector,
    transportKind: transportKindOf(env),
    target: env.GATE_TARGET ?? env.RAGFLOW_BASE_URL ?? env.DOCKER_HOST ?? '',
    endpoint,
    healthEndpoint: `${endpoint}/gate/health`,
    displayName: env.GATE_DISPLAY_NAME ?? gateId,
    operations: manifest,
  };
}

export function loadInternalToken(env: NodeJS.ProcessEnv): string {
  const file = env.GATE_INTERNAL_TOKEN_FILE ?? DEFAULT_INTERNAL_TOKEN_FILE;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
    throw new Error(
      `announce: cannot read the internal token file "${file}" (GATE_INTERNAL_TOKEN_FILE; ${code}) — mount the compose secret internal_gate_to_kernel there (target internal_token; scripts/gen-handle-keys.sh derives it) or unset GATE_ID to disable self-registration`,
    );
  }
  return normalizeInternalToken(raw, file);
}

/** One `POST /internal/gates/announce`. `true` on 2xx; every failure is a warn line (never the
 *  token) and `false`. Shared by the single-gate announcer and the gate host (host.ts).
 *
 *  An announcement with a log scope that is refused 400 goes out once more without it (legacy
 *  1164). The body is strict at the kernel, so one from before that field refuses the whole
 *  heartbeat: health, manifest and change scope would stop with it while the two run side by side.
 *  Only this field, only for a 400, only once — and never silently: the first refusal is a warn
 *  line too, which is also where a log scope refused for its own content shows. */
export async function postAnnouncement(options: {
  readonly url: string;
  readonly token: string;
  readonly body: AnnounceBody;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly setTimer?: typeof setTimeout;
  readonly clearTimer?: typeof clearTimeout;
}): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line: string) => console.error(line));
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const announceBody = options.body;
  const controller = new AbortController();
  const timeout = setTimer(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: internalAuthorizationHeader(options.token),
      },
      body: JSON.stringify(announceBody),
      signal: controller.signal,
    });
    if (response.ok) return true;
    let code: string | undefined;
    try {
      const parsed = (await response.json()) as { error?: { code?: string; message?: string } };
      code = parsed.error?.code ?? parsed.error?.message;
    } catch {
      code = undefined;
    }
    const withoutLogScope = response.status === 400 && announceBody.logScope !== undefined;
    log(
      JSON.stringify({
        level: 'warn',
        msg: withoutLogScope
          ? 'announce: kernel refused the announcement with its log scope — sent once more without it'
          : 'announce: kernel refused the announcement',
        gateId: announceBody.gateId,
        status: response.status,
        code,
        ...(withoutLogScope ? { leftOut: 'logScope' } : {}),
      }),
    );
    if (withoutLogScope) {
      const { logScope: _refused, ...body } = announceBody;
      return postAnnouncement({ ...options, body });
    }
    return false;
  } catch (err) {
    log(
      JSON.stringify({
        level: 'warn',
        msg: 'announce: kernel unreachable',
        gateId: announceBody.gateId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return false;
  } finally {
    clearTimer(timeout);
  }
}

const NOOP_ANNOUNCER: Announcer = {
  start() {},
  stop() {},
  announceOnce: async () => false,
};

export function createAnnouncer(options: AnnouncerOptions): Announcer {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.error(line));
  const fetchImpl = options.fetchImpl ?? fetch;
  const setTimer = options.setTimeoutImpl ?? setTimeout;
  const clearTimer = options.clearTimeoutImpl ?? clearTimeout;

  const body = buildAnnounceBody(env, options.manifest);
  if (!body) {
    log(
      JSON.stringify({
        level: 'info',
        msg: 'announce: self-registration off (GATE_ID / GATE_CONNECTOR / KERNEL_URL not set)',
      }),
    );
    return NOOP_ANNOUNCER;
  }
  const unusableOperations = options.unusableOperations ?? [];
  const announceBody: AnnounceBody = {
    ...body,
    ...(unusableOperations.length > 0 ? { unusableOperations } : {}),
  };
  const token = loadInternalToken(env);
  const url = `${(env.KERNEL_URL as string).replace(/\/$/, '')}/internal/gates/announce`;
  const intervalMs =
    Math.max(5, Number(env.GATE_ANNOUNCE_INTERVAL_SEC ?? DEFAULT_INTERVAL_SEC)) * 1000;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let backoffMs = 1_000;

  async function announceOnce(): Promise<boolean> {
    const [changeScope, logScope] = await Promise.all([
      options.changeScope?.(),
      options.logScope?.(),
    ]);
    return postAnnouncement({
      url,
      token,
      body: {
        ...announceBody,
        ...(changeScope === undefined ? {} : { changeScope }),
        ...(logScope === undefined ? {} : { logScope }),
      },
      fetchImpl,
      log,
      setTimer,
      clearTimer,
    });
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    timer = setTimer(() => {
      void tick();
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  }

  let registered = false;
  async function tick(): Promise<void> {
    const ok = await announceOnce();
    if (stopped) return;
    if (ok) {
      if (!registered) {
        registered = true;
        log(
          JSON.stringify({
            level: 'info',
            msg: 'announce: registered with the kernel',
            gateId: announceBody.gateId,
            connector: announceBody.connector,
            endpoint: announceBody.endpoint,
          }),
        );
      }
      backoffMs = 1_000;
      schedule(intervalMs);
      return;
    }
    // Until the first success: exponential backoff (1 s → 30 s). After it: keep the heartbeat
    // interval — a rejected heartbeat must not turn into a tight loop either way.
    if (!registered) {
      schedule(backoffMs);
      backoffMs = Math.min(backoffMs * 2, BACKOFF_CAP_MS);
    } else {
      schedule(intervalMs);
    }
  }

  return {
    start() {
      if (timer !== undefined || stopped) return;
      void tick();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
    announceOnce,
  };
}
