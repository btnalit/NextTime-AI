import {
  COMPOSE_PROJECT_NAME_PATTERN,
  COMPOSE_SERVICE_NAME_PATTERN,
  GATE_CHANGE_SCOPE_LIMIT,
  GATE_LOG_SCOPE_LIMIT,
} from '@nexttime/shared';
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type ContainerSummary,
  type DockerClient,
} from './docker-client.js';

/**
 * host-view: what this gate has to know of the host it runs on for its two scopes — what it may
 * change (`change-scope.ts`, legacy 1153) and which platform service's log it may read
 * (`log-scope.ts`, legacy 1164). Both turn on one fact, which compose project is the platform's
 * own, so there is one answer to it here; and a heartbeat reports the names either list could
 * hold, which takes one listing of the containers, not one for each.
 *
 * What a heartbeat reports is only what the console offers an administrator to choose from. No
 * call is decided by it: a scope goes by the target container's own labels, read from Docker for
 * that call, and by the list read from the platform for that call.
 */

/** How long a heartbeat waits for the Docker daemon to list the containers before it goes out with
 *  the last ones seen: a daemon that hangs must not make the gate itself look lost. */
const SCAN_TIMEOUT_MS = 5_000;

/** `docker compose run` leaves a container under its service's own project and service labels, and
 *  sets this one to `True`; a service's own containers carry `False`. */
const COMPOSE_ONEOFF_LABEL = 'com.docker.compose.oneoff';

/** The compose service whose container this is: `undefined` without the label, and for a one-off
 *  container, which runs whatever command it was started with. */
export function composeServiceOf(container: Pick<ContainerSummary, 'labels'>): string | undefined {
  const oneoff = container.labels[COMPOSE_ONEOFF_LABEL];
  if (oneoff !== undefined && oneoff.toLowerCase() !== 'false') return undefined;
  return container.labels[COMPOSE_SERVICE_LABEL];
}

export interface HostScan {
  /** The platform's own compose project; `null` while the gate cannot tell. */
  readonly platform: string | null;
  /** The other projects on this host. Sorted and once each, as `services` is, without a name a
   *  list could not hold: one odd name must not have the whole heartbeat refused. */
  readonly projects: readonly string[];
  /** The platform project's services; `null` while the gate cannot tell which project that is. */
  readonly services: readonly string[] | null;
}

export interface HostView {
  /** This gate's own container id — inside a container, its hostname (the id's first 12 digits). */
  readonly ownContainerId: string;
  /** The compose project this gate itself runs in, which is the platform's; `undefined` when Docker
   *  shows it none. */
  platformProject(): Promise<string | undefined>;
  /** What is on this host now, or the last of it seen when Docker does not answer in time. Callers
   *  asking at the same time share one listing. Never rejects. */
  scan(): Promise<HostScan>;
}

export interface HostViewOptions {
  readonly client: Pick<DockerClient, 'inspectContainer' | 'listContainers'>;
  readonly ownContainerId: string;
  readonly scanTimeoutMs?: number;
}

function names(found: Iterable<string>, pattern: RegExp, limit: number): string[] {
  return [...new Set(found)]
    .filter((name) => pattern.test(name))
    .sort()
    .slice(0, limit);
}

export function createHostView(options: HostViewOptions): HostView {
  const { client, ownContainerId } = options;
  const scanTimeoutMs = options.scanTimeoutMs ?? SCAN_TIMEOUT_MS;

  let ownProject: string | undefined;
  /** The project of the container this process runs in; it cannot change while the process lives,
   *  so it is read until it is known and then kept. The id must be the one asked for: the daemon
   *  also resolves names, and a container that merely carries this host name is not this gate. */
  async function platformProject(): Promise<string | undefined> {
    if (ownProject !== undefined) return ownProject;
    try {
      const own = await client.inspectContainer(ownContainerId);
      if (own.id.startsWith(ownContainerId)) ownProject = own.labels[COMPOSE_PROJECT_LABEL];
    } catch {
      return undefined;
    }
    return ownProject;
  }

  let last: HostScan = { platform: null, projects: [], services: null };
  async function list(): Promise<void> {
    const platform = await platformProject();
    const projects: string[] = [];
    const services: string[] = [];
    for (const container of await client.listContainers({ all: true })) {
      const project = container.labels[COMPOSE_PROJECT_LABEL];
      if (project === undefined) continue;
      if (project !== platform) {
        projects.push(project);
        continue;
      }
      const service = composeServiceOf(container);
      if (service !== undefined) services.push(service);
    }
    last = {
      platform: platform ?? null,
      projects: names(projects, COMPOSE_PROJECT_NAME_PATTERN, GATE_CHANGE_SCOPE_LIMIT),
      services:
        platform === undefined
          ? null
          : names(services, COMPOSE_SERVICE_NAME_PATTERN, GATE_LOG_SCOPE_LIMIT),
    };
  }

  async function listInTime(): Promise<HostScan> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, scanTimeoutMs);
      timer.unref();
    });
    await Promise.race([list().catch(() => undefined), timeout]);
    clearTimeout(timer);
    return last;
  }

  let scanning: Promise<HostScan> | undefined;
  return {
    ownContainerId,
    platformProject,
    scan() {
      scanning ??= listInTime().finally(() => {
        scanning = undefined;
      });
      return scanning;
    },
  };
}
