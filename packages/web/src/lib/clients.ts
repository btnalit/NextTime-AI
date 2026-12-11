import type { CapabilityName } from '@nexttime/shared';
import type {
  ActionPendingPush,
  ActionUpdatedPush,
  NotificationCreatedPush,
  NotificationReadPush,
  TaskUpdatedPush,
  TriggerRunPush,
  TriggerUpdatedPush,
  Unsubscribe,
  WsConnectionStatus,
} from './ws-client.js';

/**
 * lib/clients: the two narrow interfaces every page depends on instead of the concrete
 * `HttpClient`/`WsClient` classes. `HttpClient` satisfies `CapabilityCaller`; `WsClient` satisfies
 * both `CapabilityCaller` (the `chat` group over WS) and `PushSource`. Component tests hand pages a
 * plain object with a `vi.fn()` `call` and no-op subscriptions — no socket, no fetch, no kernel.
 */
export interface CapabilityCaller {
  call<T = unknown>(capabilityName: CapabilityName, params?: unknown): Promise<T>;
}

export interface PushSource {
  onActionPending(handler: (event: ActionPendingPush) => void): Unsubscribe;
  onActionUpdated(handler: (event: ActionUpdatedPush) => void): Unsubscribe;
  onTaskUpdated(handler: (event: TaskUpdatedPush) => void): Unsubscribe;
  /** CB7: one of the reader's notifications was written (`WsClient.onNotificationCreated`). */
  onNotificationCreated(handler: (event: NotificationCreatedPush) => void): Unsubscribe;
  /** Legacy 1036: the platform marked some of the reader's notifications read
   *  (`WsClient.onNotificationRead`). */
  onNotificationRead(handler: (event: NotificationReadPush) => void): Unsubscribe;
  /** S11 TR2b: one of the reader's scheduled tasks changed (`WsClient.onTriggerUpdated`). */
  onTriggerUpdated(handler: (event: TriggerUpdatedPush) => void): Unsubscribe;
  /** S11 TR2b: a run of one of the reader's scheduled tasks was recorded (`WsClient.onTriggerRun`). */
  onTriggerRun(handler: (event: TriggerRunPush) => void): Unsubscribe;
  getStatus(): WsConnectionStatus;
  onStatusChange(handler: (status: WsConnectionStatus) => void): Unsubscribe;
  /** R-63: the socket reconnected and re-authenticated — pushes sent while it was down were lost,
   *  so reload whatever is derived from them (`WsClient.onResynced`). */
  onResynced(handler: () => void): Unsubscribe;
}

/** A `PushSource` that never pushes — for tests and for pages rendered without a socket. */
export const SILENT_PUSH_SOURCE: PushSource = {
  onActionPending: () => () => undefined,
  onActionUpdated: () => () => undefined,
  onTaskUpdated: () => () => undefined,
  onNotificationCreated: () => () => undefined,
  onNotificationRead: () => () => undefined,
  onTriggerUpdated: () => () => undefined,
  onTriggerRun: () => () => undefined,
  getStatus: () => 'closed',
  onStatusChange: () => () => undefined,
  onResynced: () => () => undefined,
};
