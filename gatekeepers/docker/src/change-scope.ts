import {
  type ChangeScopeReader,
  ChangeScopeUnavailableError,
  OperationRefusedError,
} from '@nexttime/gatekeeper-base';
import {
  COMPOSE_PROJECT_NAME_PATTERN,
  GATE_CHANGE_SCOPE_LIMIT,
  type GateAnnouncedChangeScope,
  type GateChangeRefusalRule,
  gateChangeRefusalMessage,
} from '@nexttime/shared';
import { COMPOSE_PROJECT_LABEL, type DockerClient } from './docker-client.js';

/**
 * change-scope: which containers this gate may change (legacy 1153). The Docker Engine names every
 * container of the host, and the socket proxy in front of it cannot tell them apart — it filters by
 * path and method, so whatever may restart one container may restart any. What keeps an approved
 * `container.restart`, `compose.up` or `compose.down` off the platform's own kernel and database,
 * and off every other service on the host, is decided here, before anything is sent to change it:
 *
 *   1. the compose project this gate itself runs in — the platform's — is never changed, whatever
 *      the list says. The gate reads it off its own container; if it cannot, it changes nothing;
 *   2. a container in no compose project is never changed: a scope lists projects, so nothing could
 *      have allowed it;
 *   3. any other project is changed only while it is on the list a platform administrator set on
 *      this gate instance, read from the platform for this very call. A list nobody has set, or one
 *      that cannot be read, allows nothing.
 *
 * Every refusal is an `OperationRefusedError` (403 `operation_refused`): the kernel records its
 * message, which starts with the rule (shared `GATE_CHANGE_REFUSAL_RULES`), as the reason the
 * request failed, so the audit and the console say which rule stopped it.
 * Reading (`containers.list`, `container.inspect`, `compose.ls`, `container.logs_tail`) is not
 * scoped here.
 */

/** How long a heartbeat waits for the Docker daemon to list the projects before it goes out with
 *  the last ones seen: a daemon that hangs must not make the gate itself look lost. */
const ANNOUNCE_SCAN_TIMEOUT_MS = 5_000;

/** The most names a refusal spells out. */
const SHOWN_PROJECTS = 20;

export interface ChangeTarget {
  readonly operationName: string;
  /** The compose project acted on; `undefined` for a container that belongs to none. */
  readonly project: string | undefined;
  /** The container named by the call, for an Operation that takes one. */
  readonly container?: string;
}

export interface ChangeScope {
  /** Resolves when `target` may be changed now; otherwise refuses, naming the rule. */
  assertMayChange(target: ChangeTarget): Promise<void>;
  /** What a heartbeat reports: the platform's own project and the others on this host. Never
   *  rejects. */
  announced(): Promise<GateAnnouncedChangeScope>;
}

export interface ChangeScopeOptions {
  readonly client: Pick<DockerClient, 'inspectContainer' | 'listContainers'>;
  /** This gate's own container id — inside a container, its hostname (the id's first 12 digits). */
  readonly ownContainerId: string;
  readonly readAllowed: ChangeScopeReader;
  readonly announceScanTimeoutMs?: number;
}

function refusal(
  target: ChangeTarget,
  rule: GateChangeRefusalRule,
  why: string,
): OperationRefusedError {
  return new OperationRefusedError(
    gateChangeRefusalMessage(
      rule,
      `docker gate: operation "${target.operationName}" refused — ${why}; nothing was changed`,
    ),
  );
}

function subjectOf(target: ChangeTarget): string {
  if (target.container === undefined) return `compose project "${target.project}"`;
  return target.project === undefined
    ? `container "${target.container}"`
    : `container "${target.container}" (compose project "${target.project}")`;
}

function shownProjects(projects: readonly string[]): string {
  if (projects.length === 0) return 'none';
  const shown = projects.slice(0, SHOWN_PROJECTS).join(', ');
  const rest = projects.length - SHOWN_PROJECTS;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

export function createChangeScope(options: ChangeScopeOptions): ChangeScope {
  const { client, ownContainerId, readAllowed } = options;
  const scanTimeoutMs = options.announceScanTimeoutMs ?? ANNOUNCE_SCAN_TIMEOUT_MS;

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

  let lastAnnounced: GateAnnouncedChangeScope = {
    kind: 'compose_project',
    platform: null,
    available: [],
  };
  async function scan(): Promise<void> {
    const platform = await platformProject();
    const projects = new Set<string>();
    for (const container of await client.listContainers({ all: true })) {
      const project = container.labels[COMPOSE_PROJECT_LABEL];
      if (project !== undefined && project !== platform) projects.add(project);
    }
    lastAnnounced = {
      kind: 'compose_project',
      platform: platform ?? null,
      available: [...projects]
        .filter((project) => COMPOSE_PROJECT_NAME_PATTERN.test(project))
        .sort()
        .slice(0, GATE_CHANGE_SCOPE_LIMIT),
    };
  }

  return {
    async assertMayChange(target) {
      const subject = subjectOf(target);
      const platform = await platformProject();
      if (platform === undefined) {
        throw refusal(
          target,
          'platform_unknown',
          `this gate cannot tell which compose project the platform itself runs in (Docker shows it no compose project for its own container "${ownContainerId}"), so it changes no container`,
        );
      }
      if (target.project === platform) {
        throw refusal(
          target,
          'platform_project',
          `${subject} is part of the platform itself, which this gate never changes`,
        );
      }
      if (target.project === undefined) {
        throw refusal(
          target,
          'no_project',
          `${subject} belongs to no compose project, and this gate only changes containers of the compose projects a platform administrator allowed`,
        );
      }
      let allowed: readonly string[] | null;
      try {
        allowed = await readAllowed();
      } catch (err) {
        if (!(err instanceof ChangeScopeUnavailableError)) throw err;
        throw refusal(
          target,
          'list_unavailable',
          `the list of compose projects this gate may change could not be read: ${err.message}`,
        );
      }
      if (allowed === null) {
        throw refusal(
          target,
          'list_unset',
          `no platform administrator has set yet which compose projects this gate may change, so it cannot change ${subject}; they are set on this gate's instance in the platform console`,
        );
      }
      if (!allowed.includes(target.project)) {
        throw refusal(
          target,
          'not_listed',
          `${subject} is not among the compose projects a platform administrator allowed this gate to change (allowed: ${shownProjects(allowed)})`,
        );
      }
    },

    async announced() {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, scanTimeoutMs);
        timer.unref();
      });
      await Promise.race([scan().catch(() => undefined), timeout]);
      clearTimeout(timer);
      return lastAnnounced;
    },
  };
}
