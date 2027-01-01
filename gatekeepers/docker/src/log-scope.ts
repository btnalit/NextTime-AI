import {
  type LogScopeReader,
  LogScopeUnavailableError,
  OperationRefusedError,
} from '@nexttime/gatekeeper-base';
import {
  type GateAnnouncedLogScope,
  type GateLogRefusalRule,
  gateLogRefusalMessage,
} from '@nexttime/shared';
import { COMPOSE_PROJECT_LABEL, type ContainerSummary } from './docker-client.js';
import { type HostView, composeServiceOf } from './host-view.js';

/**
 * log-scope: whose log this gate hands out (legacy 1164). Reading through a gate takes no grant:
 * every member of a workspace that enabled it may. For a container of some other project that is
 * the connected system's own data. What the platform's services log is not any workspace's, so
 * which of them may be read is a platform administrator's decision, held here before Docker is
 * asked for the log:
 *
 *   1. a gate that cannot tell which compose project is the platform's hands out no log at all: it
 *      could not tell a platform service's log from any other;
 *   2. a container outside the platform's project is not held to the list;
 *   3. a container of the platform's project is read only while its compose service is on the list
 *      a platform administrator set on this gate instance, read from the platform for this very
 *      call. A list nobody has set, or one that cannot be read, names none; neither does any list
 *      name a container without a service label, or a one-off one (`docker compose run`).
 *
 * The platform's agent containers never get this far (`transport.ts` `resolveServedContainer`).
 * A refusal is an `OperationRefusedError` (403 `operation_refused`) whose message starts with the
 * rule (shared `GATE_LOG_REFUSAL_RULES`), as a change scope's does. What the gate may change is
 * `change-scope.ts`'s alone: a service on this list is no more changeable for it.
 */

/** The most names a refusal spells out. */
const SHOWN_SERVICES = 20;

export interface LogScope {
  /** Resolves when `container`'s log may be read now; otherwise refuses, naming the rule. */
  assertMayReadLog(
    operationName: string,
    container: Pick<ContainerSummary, 'name' | 'labels'>,
  ): Promise<void>;
  /** What a heartbeat reports: the platform's own services. Never rejects. */
  announced(): Promise<GateAnnouncedLogScope>;
}

export interface LogScopeOptions {
  readonly host: HostView;
  readonly readAllowed: LogScopeReader;
}

const WHO_NAMES_IT =
  'a platform administrator names the services whose log may be read on this gate’s instance in the platform console';

function shownServices(services: readonly string[]): string {
  if (services.length === 0) return 'none';
  const shown = services.slice(0, SHOWN_SERVICES).join(', ');
  const rest = services.length - SHOWN_SERVICES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

export function createLogScope(options: LogScopeOptions): LogScope {
  const { host, readAllowed } = options;

  return {
    async assertMayReadLog(operationName, container) {
      const refusal = (rule: GateLogRefusalRule, why: string): OperationRefusedError =>
        new OperationRefusedError(
          gateLogRefusalMessage(
            rule,
            `docker gate: operation "${operationName}" refused — ${why}; no log was read`,
          ),
        );

      const platform = await host.platformProject();
      if (platform === undefined) {
        throw refusal(
          'platform_unknown',
          `this gate cannot tell which compose project the platform itself runs in (Docker shows it no compose project for its own container "${host.ownContainerId}"), so it cannot tell a platform service's log from any other and reads none`,
        );
      }
      if (container.labels[COMPOSE_PROJECT_LABEL] !== platform) return;

      const service = composeServiceOf(container);
      const subject =
        service === undefined
          ? `container "${container.name}" belongs to the platform itself, to none of its standing services`
          : `container "${container.name}" is the platform's own service "${service}"`;
      let allowed: readonly string[] | null;
      try {
        allowed = await readAllowed();
      } catch (err) {
        if (!(err instanceof LogScopeUnavailableError)) throw err;
        throw refusal(
          'list_unavailable',
          `${subject}, and the list of platform services whose log may be read could not be read: ${err.message}`,
        );
      }
      if (allowed === null) {
        throw refusal(
          'list_unset',
          `${subject}, and no service has been named yet; ${WHO_NAMES_IT}`,
        );
      }
      if (service === undefined || !allowed.includes(service)) {
        throw refusal(
          'not_listed',
          `${subject}, which is not among the services named so far (named: ${shownServices(allowed)}); ${WHO_NAMES_IT}`,
        );
      }
    },

    async announced() {
      const { services } = await host.scan();
      return { kind: 'compose_service', available: services === null ? null : [...services] };
    },
  };
}
