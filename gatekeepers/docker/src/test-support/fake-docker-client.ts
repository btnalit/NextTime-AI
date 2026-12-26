import type {
  ContainerSummary,
  DockerClient,
  ListContainersOptions,
  TimedLog,
} from '../docker-client.js';

/**
 * fake-docker-client: an in-memory `DockerClient` for `transport.test.ts` — never touches a real
 * socket. Mirrors `packages/worker-supervisor/src/test-support/fake-docker-client.ts`'s pattern
 * (call-recording fakes over a narrow port interface) for this package's own narrower port.
 */

export interface FakeContainerSeed {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly running?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  /** Docker's status line while running (default `Up 1 minute`). */
  readonly status?: string;
}

export interface FakeDockerClient extends DockerClient {
  readonly inspectCalls: string[];
  readonly logsTailCalls: string[];
  /** Each `logsTail` call's `since`. */
  readonly logsSince: Array<Date | undefined>;
  readonly restartCalls: Array<{ id: string; timeoutSeconds: number }>;
  readonly startCalls: string[];
  readonly stopCalls: string[];
  readonly pingCalls: number;
  setRunning(id: string, running: boolean): void;
}

interface FakeContainer {
  id: string;
  name: string;
  image: string;
  running: boolean;
  labels: Record<string, string>;
  status: string | undefined;
}

function toSummary(state: FakeContainer): ContainerSummary {
  return {
    id: state.id,
    name: state.name,
    image: state.image,
    state: state.running ? 'running' : 'exited',
    status: state.running ? (state.status ?? 'Up 1 minute') : 'Exited (0) 1 minute ago',
    labels: state.labels,
  };
}

export function createFakeDockerClient(seeds: readonly FakeContainerSeed[] = []): FakeDockerClient {
  const containers = new Map<string, FakeContainer>();
  for (const seed of seeds) {
    containers.set(seed.id, {
      id: seed.id,
      name: seed.name,
      image: seed.image,
      running: seed.running ?? true,
      labels: { ...(seed.labels ?? {}) },
      status: seed.status,
    });
  }

  const inspectCalls: string[] = [];
  const logsTailCalls: string[] = [];
  const logsSince: Array<Date | undefined> = [];
  const restartCalls: Array<{ id: string; timeoutSeconds: number }> = [];
  const startCalls: string[] = [];
  const stopCalls: string[] = [];
  let pingCalls = 0;

  /** Docker's own lookup order: full id, then name, then an unambiguous id prefix. */
  function findByIdOrName(idOrName: string) {
    const byId = containers.get(idOrName);
    if (byId) return byId;
    for (const c of containers.values()) {
      if (c.name === idOrName) return c;
    }
    const byPrefix = [...containers.values()].filter((c) => c.id.startsWith(idOrName));
    return byPrefix.length === 1 ? byPrefix[0] : undefined;
  }

  return {
    inspectCalls,
    logsTailCalls,
    logsSince,
    restartCalls,
    startCalls,
    stopCalls,
    get pingCalls() {
      return pingCalls;
    },

    async listContainers(options: ListContainersOptions = {}): Promise<ContainerSummary[]> {
      let items = [...containers.values()];
      if (options.project !== undefined) {
        items = items.filter((c) => c.labels['com.docker.compose.project'] === options.project);
      }
      if (options.all === false) {
        items = items.filter((c) => c.running);
      }
      return items.map(toSummary);
    },

    async inspectContainer(id: string): Promise<ContainerSummary> {
      inspectCalls.push(id);
      const found = findByIdOrName(id);
      if (!found) {
        const err = new Error(`no such container: ${id}`) as Error & { statusCode: number };
        err.statusCode = 404;
        throw err;
      }
      return toSummary(found);
    },

    async logsTail(id: string, tail: number, since?: Date): Promise<TimedLog> {
      logsTailCalls.push(id);
      logsSince.push(since);
      const found = findByIdOrName(id);
      if (!found) throw new Error(`no such container: ${id}`);
      return {
        text: `2026-12-25T07:00:00Z fake logs for ${found.name} (tail=${tail})\n`,
        lines: 1,
      };
    },

    async restart(id: string, timeoutSeconds: number): Promise<void> {
      restartCalls.push({ id, timeoutSeconds });
      const found = findByIdOrName(id);
      if (!found) throw new Error(`no such container: ${id}`);
      found.running = true;
    },

    async start(id: string): Promise<void> {
      startCalls.push(id);
      const found = findByIdOrName(id);
      if (!found) throw new Error(`no such container: ${id}`);
      found.running = true;
    },

    async stop(id: string): Promise<void> {
      stopCalls.push(id);
      const found = findByIdOrName(id);
      if (!found) return;
      found.running = false;
    },

    async ping(): Promise<void> {
      pingCalls += 1;
    },

    setRunning(id: string, running: boolean): void {
      const found = findByIdOrName(id);
      if (found) found.running = running;
    },
  };
}
