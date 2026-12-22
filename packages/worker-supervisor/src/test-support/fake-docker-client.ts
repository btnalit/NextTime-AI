/**
 * fake-docker-client: an in-memory `DockerClient` (docker-client.ts) for resident-service.test.ts
 * and server.test.ts — never touches a real socket. Assigns each created container a fake
 * sequential IP so tests can assert egress registration without a real Docker network.
 */

import type {
  ContainerSpec,
  ContainerState,
  DockerClient,
  RuntimeImageInfo,
} from '../docker-client.js';

export interface FakeDockerClient extends DockerClient {
  /** Every container this fake has ever created, keyed by name — includes stopped/removed ones
   *  removed from `containers` but still inspectable via history, for assertions. */
  readonly createCalls: ContainerSpec[];
  readonly stopCalls: Array<{ name: string; timeoutSeconds: number }>;
  readonly removeCalls: string[];
  /** Simulates an out-of-band `docker kill` (or a crash) — unlike `stop()`, this is never called
   *  by the code under test, only by a test setting up a "found existing but not running"
   *  scenario for the next `spawn()`. */
  simulateExternalKill(name: string): void;
  /** Simulates a container that exited **on its own** with a specific code — task-service.test.ts
   *  uses this to distinguish "the process finished" (`exited`/`failed`, depending on the code)
   *  from an out-of-band kill or this service's own `stop()`/`remove()` calls. */
  simulateExit(name: string, exitCode: number): void;
  /** What `outputTail` answers for a container; an `Error` makes the read fail. */
  setOutput(name: string, output: string | Error): void;
  /** S7-E: registers a fake host image `listImages`/`inspectImage` can find — tests never touch a
   *  real Docker image store. */
  registerImage(image: RuntimeImageInfo): void;
  /** The address the next created container gets — Docker handing a released address (or, for
   *  the shared-address case, one still in use) to a new container. */
  assignNextIp(ip: string): void;
}

let ipCounter = 10;
function nextIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
}

export function createFakeDockerClient(options: { networkName?: string } = {}): FakeDockerClient {
  const containers = new Map<string, ContainerState & { idCounter: number }>();
  const images: RuntimeImageInfo[] = [];
  const outputs = new Map<string, string | Error>();
  let idSeq = 0;
  const createCalls: ContainerSpec[] = [];
  const stopCalls: Array<{ name: string; timeoutSeconds: number }> = [];
  const removeCalls: string[] = [];
  let pendingIp: string | undefined;

  return {
    createCalls,
    stopCalls,
    removeCalls,

    async createAndStart(spec: ContainerSpec): Promise<ContainerState> {
      createCalls.push(spec);
      idSeq += 1;
      // Like Docker: a container is created from the image the name resolves to, and carries that
      // image's labels under its own.
      const image = images.find((i) => i.id === spec.image || i.tags.includes(spec.image));
      const state: ContainerState & { idCounter: number } = {
        id: `container-${idSeq}`,
        idCounter: idSeq,
        name: spec.name,
        running: true,
        status: 'running',
        startedAt: new Date().toISOString(),
        ip: pendingIp ?? nextIp(),
        labels: { ...image?.labels, ...spec.labels },
        exitCode: undefined,
        // A registered image's own id; otherwise deterministic per distinct `spec.image` — mirrors
        // real Docker's own "same content -> same image id" property closely enough for the
        // drift-comparison tests this fake exists for (resident-service.test.ts's own "image
        // changed forces a recreate" case).
        imageId: image?.id ?? `sha256:fake-${spec.image}`,
      };
      pendingIp = undefined;
      containers.set(spec.name, state);
      return state;
    },

    // Docker resolves a name or an id.
    async inspectByName(nameOrId: string): Promise<ContainerState | undefined> {
      return containers.get(nameOrId) ?? [...containers.values()].find((c) => c.id === nameOrId);
    },

    async stop(name: string, timeoutSeconds: number): Promise<void> {
      stopCalls.push({ name, timeoutSeconds });
      const existing = containers.get(name);
      if (existing) {
        containers.set(name, {
          ...existing,
          running: false,
          status: 'exited',
          ip: undefined,
          exitCode: 137,
        });
      }
    },

    async remove(name: string): Promise<void> {
      removeCalls.push(name);
      containers.delete(name);
    },

    async outputTail(name: string): Promise<string> {
      const output = outputs.get(name) ?? '';
      if (output instanceof Error) throw output;
      if (!containers.has(name)) throw new Error(`no such container: ${name}`);
      return output;
    },

    async listByLabel(label: string, value: string): Promise<ContainerState[]> {
      return [...containers.values()].filter((c) => c.labels[label] === value);
    },

    async resolveNetworkByComposeLabel(
      _networkLabel: string,
      explicitName?: string,
    ): Promise<string> {
      return explicitName ?? options.networkName ?? 'fake_workers';
    },

    async getContainerEvents(): Promise<NodeJS.ReadableStream> {
      // Not exercised by resident-service.test.ts / task-service.test.ts / server.test.ts — none
      // of them drive the Docker events stream. docker-events.test.ts uses its own minimal fake
      // (an EventEmitter it can `.emit()` on directly) instead of this shared fake, since
      // simulating a live stream's data/error/close events needs different machinery than the
      // request/response methods above — see that test file for why.
      throw new Error(
        'FakeDockerClient.getContainerEvents is not implemented — use a dedicated fake',
      );
    },

    simulateExternalKill(name: string): void {
      const existing = containers.get(name);
      if (existing) {
        containers.set(name, {
          ...existing,
          running: false,
          status: 'exited',
          ip: undefined,
          exitCode: 137,
        });
      }
    },

    simulateExit(name: string, exitCode: number): void {
      const existing = containers.get(name);
      if (existing) {
        containers.set(name, {
          ...existing,
          running: false,
          status: 'exited',
          ip: undefined,
          exitCode,
        });
      }
    },

    setOutput(name: string, output: string | Error): void {
      outputs.set(name, output);
    },

    async listImages(labelKey: string): Promise<RuntimeImageInfo[]> {
      return images.filter((image) => labelKey in image.labels);
    },

    async inspectImage(nameOrTag: string): Promise<RuntimeImageInfo | undefined> {
      return images.find((image) => image.id === nameOrTag || image.tags.includes(nameOrTag));
    },

    registerImage(image: RuntimeImageInfo): void {
      images.push(image);
    },

    assignNextIp(ip: string): void {
      pendingIp = ip;
    },
  };
}
