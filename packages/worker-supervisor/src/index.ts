import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createDockerClient } from './docker-client.js';
import type { ContainerLifecycleEvent } from './docker-events.js';
import { subscribeToContainerEvents } from './docker-events.js';
import { createEgressMapStore } from './egress-map.js';
import { containerAtAddress, createHandleBindingStore } from './handle-bindings.js';
import { loadAgentHostToken, loadInternalToken } from './internal-auth.js';
import { createSupervisorMetrics } from './metrics.js';
import { createResidentService } from './resident-service.js';
import { createServer } from './server.js';
import { createTaskService } from './task-service.js';

export {
  isImageAllowed,
  loadConfig,
  parseDockerConnection,
  ReclaimRequestSchema,
  SpawnRequestSchema,
  StopRequestSchema,
  TaskSpawnRequestSchema,
} from './config.js';
export type {
  DockerConnection,
  SpawnRequest,
  StopRequest,
  SupervisorConfig,
  TaskSpawnRequest,
} from './config.js';
export { createDockerClient } from './docker-client.js';
export type { ContainerSpec, ContainerState, DockerClient } from './docker-client.js';
export { subscribeToContainerEvents } from './docker-events.js';
export type { ContainerEventsSubscriber, ContainerLifecycleEvent } from './docker-events.js';
export {
  adminSourceId,
  createEgressMapStore,
  entrySourceId,
  taskSourceId,
} from './egress-map.js';
export { createHandleBindingStore } from './handle-bindings.js';
export type { HandleBindingStore } from './handle-bindings.js';
export type { EgressMapStore, SourceMapEntry, SourceMapFile } from './egress-map.js';
export { loadAgentHostToken, loadInternalToken, requireInternalCaller } from './internal-auth.js';
export type { SupervisorCaller, SupervisorCallerTokens } from './internal-auth.js';
export {
  RESIDENT_AGENT_KINDS,
  residentContainerName,
  residentSourceId,
} from './resident-kind.js';
export type { ResidentAgentKind } from './resident-kind.js';
export { createResidentService } from './resident-service.js';
export type {
  ResidentInventoryEntry,
  ResidentService,
  ResidentStatus,
  SpawnOutcome,
} from './resident-service.js';
export { buildSpawnSpec, entryContainerName } from './spawn-spec.js';
export { buildTaskSpawnSpec, taskContainerName } from './task-spawn-spec.js';
export { createTaskService } from './task-service.js';
export type {
  TaskService,
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskState,
  TaskStatus,
} from './task-service.js';
export { createServer } from './server.js';

/**
 * @nexttime/worker-supervisor — docker-socket supervisor for entry and Worker containers (design
 * doc §7.2, §7.3, §7.9, §10.1, §10.2; docs/development-tasks.md S1.5, S2.8). Resident mode
 * (`/resident/*`, S1.5a) and one-shot Task mode (`/task/*`, S2.8) share this one process, one
 * Fastify server, and one Docker socket — see `server.ts`'s own doc comment for the route list.
 *
 * IDLE_SWEEP_INTERVAL_MS is deliberately not `ENTRY_IDLE_TIMEOUT_MS` itself — the sweep runs far
 * more often than the timeout so an idle container is stopped within roughly a minute of crossing
 * the threshold, not up to a whole timeout period late. `config.taskReapIntervalMs`
 * (`TASK_REAP_INTERVAL_MS`, config.ts) follows the same reasoning for Task mode's timeout kill +
 * spontaneous-exit reap — configurable (unlike the two constants below) since lane-6 review P2-7
 * flags its interval as the bound on how stale an exited Task's egress-map registration can get
 * before an operator might want to tune it further; see that field's own doc comment.
 * TASK_RETENTION_SWEEP_INTERVAL_MS is deliberately much coarser — deleting finished Task workdirs
 * is "small, boring" housekeeping (S2.8 task brief), not latency-sensitive the way noticing a
 * container exited is.
 *
 * feat/egress-docker-events: `subscribeToContainerEvents` (docker-events.ts) is started here too,
 * after both startup `reconcile()` calls (its own "startup: reconcile first, then subscribe"
 * ordering) and before `app.listen` — a faster, best-effort path to the same egress
 * de-registration `sweepIdle`/`reap` already perform on their own intervals, which stay exactly as
 * they were as the fail-open-bounding fallback (see that module's own doc comment). Each matched
 * event is routed to whichever service's registry recognizes the containerId — `handleContainerEvent`
 * below tries resident mode first, then Task mode, since a containerId belongs to at most one.
 */
export const VERSION = '0.1.0';

const IDLE_SWEEP_INTERVAL_MS = 60_000;
const TASK_RETENTION_SWEEP_INTERVAL_MS = 60 * 60_000;

export async function main(): Promise<void> {
  const config = loadConfig();
  // Fail-fast, before opening the Docker socket or binding a port — this process cannot serve
  // POST /task/spawn or any /resident/* route without its two callers' credentials (the kernel's,
  // agent-host's — internal-auth.ts's own doc comment).
  const internalToken = loadInternalToken();
  const agentHostToken = loadAgentHostToken();
  const docker = createDockerClient({
    connection: config.dockerConnection,
    containerLog: config.containerLog,
  });
  // v0.16.2 (fix/supervisor-images-proxy): a second, read-only client for GET /images
  // (listImages/inspectImage) and the runtime contract check before every spawn
  // (runtime-contract.ts) — see `config.ts`'s `dockerImagesConnection` doc comment for why
  // this is a genuinely different Docker Engine API target, not just a second handle onto the
  // same one.
  // Never creates a container; the caps are passed only because every client takes them.
  const imagesDocker = createDockerClient({
    connection: config.dockerImagesConnection,
    containerLog: config.containerLog,
  });
  const egressMap = createEgressMapStore(config.egressSourceMapFile);
  // Agent containers' Handles (handle-bindings.ts): loaded from the file, which outlives a restart
  // of this process, then pruned to the containers still running below.
  const handleBindings = createHandleBindingStore(config.handleBindingsFile, {
    onLoadError: (reason) =>
      console.error(
        JSON.stringify({ level: 'error', msg: `handle bindings file ${reason}; starting empty` }),
      ),
  });
  const residentService = createResidentService({
    config,
    docker,
    imagesDocker,
    egressMap,
    handleBindings,
  });
  const metrics = createSupervisorMetrics();
  const taskService = createTaskService({
    config,
    docker,
    imagesDocker,
    egressMap,
    handleBindings,
    onTaskFinished: (event) => metrics.recordTaskFinished(event),
  });

  // A binding is live while its container is running at that address; this process cannot
  // re-create one (it never sees a Handle except in a spawn request), only drop the stale ones.
  async function reconcileHandleBindings(): Promise<void> {
    try {
      const isAt = containerAtAddress(docker);
      const dropped = await handleBindings.retainLive(async (ip, binding) =>
        binding.containerId ? isAt(binding.containerId, ip) : false,
      );
      if (dropped.length > 0) {
        console.log(
          JSON.stringify({
            level: 'info',
            msg: 'handle bindings dropped for containers no longer running at their address',
            addresses: dropped,
          }),
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'handle binding reconcile failed (kept as they were)',
          error: String(err),
        }),
      );
    }
  }

  await residentService.reconcile();
  await taskService.reconcile();
  await reconcileHandleBindings();

  // feat/egress-docker-events: a containerId belongs to at most one of the two registries — try
  // resident mode first (arbitrary but fixed order), fall through to Task mode only if resident
  // mode doesn't recognize it. Errors from either are caught here (not left to reject inside
  // docker-events.ts's own `onContainerEvent` callback, which is synchronous) so a bug in this
  // routing can never take down the events subscription itself.
  async function handleContainerEvent(event: ContainerLifecycleEvent): Promise<void> {
    try {
      const handledByResident = await residentService.notifyContainerExited(
        event.containerId,
        event.action,
      );
      if (handledByResident) return;
      await taskService.notifyContainerExited(event.containerId, event.action);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'container event handling failed',
          containerId: event.containerId,
          action: event.action,
          error: String(err),
        }),
      );
    }
  }

  const eventsSubscriber = subscribeToContainerEvents({
    docker,
    onContainerEvent: (event) => void handleContainerEvent(event),
    reconcile: async () => {
      await residentService.reconcile();
      await taskService.reconcile();
      await reconcileHandleBindings();
    },
  });

  const sweepTimer = setInterval(() => {
    residentService.sweepIdle().catch((err) => {
      console.error(
        JSON.stringify({ level: 'error', msg: 'idle sweep failed', error: String(err) }),
      );
    });
  }, IDLE_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const taskReapTimer = setInterval(() => {
    taskService.reap().catch((err) => {
      console.error(
        JSON.stringify({ level: 'error', msg: 'task reap failed', error: String(err) }),
      );
    });
  }, config.taskReapIntervalMs);
  taskReapTimer.unref();

  const taskRetentionTimer = setInterval(() => {
    taskService.sweepRetention().catch((err) => {
      console.error(
        JSON.stringify({ level: 'error', msg: 'task retention sweep failed', error: String(err) }),
      );
    });
  }, TASK_RETENTION_SWEEP_INTERVAL_MS);
  taskRetentionTimer.unref();

  const app = createServer({
    residentService,
    taskService,
    config,
    internalToken,
    agentHostToken,
    logger: true,
    metrics,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const shutdown = async (): Promise<void> => {
    clearInterval(sweepTimer);
    clearInterval(taskReapTimer);
    clearInterval(taskRetentionTimer);
    eventsSubscriber.stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main().catch((err) => {
    console.error('@nexttime/worker-supervisor: fatal error during startup', err);
    process.exit(1);
  });
}
