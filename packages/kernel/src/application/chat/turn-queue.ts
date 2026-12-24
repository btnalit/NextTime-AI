import type { TurnStatus } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { adminAgentTurnSql } from '../../substrate/epistemic/index.js';
import { enqueue } from '../../substrate/outbox/index.js';

/**
 * application/chat/turn-queue: a person's agent answers one message at a time, and the others wait
 * (legacy 1180). The entry agent and the admin agent are each one resident process per person
 * (packages/agent-host/src/host.ts), shared by all of that person's Chats with it. A message sent
 * while the agent is on another Chat used to begin a second `running` Turn, which agent-host
 * refused: the Turn ended `failed` and the Chat said nothing. Its Turn is now inserted `queued`
 * (`sendChatMessage`) and started from here.
 *
 * The wait is a row, not a timer or an outbox retry: `TurnStarted` is enqueued only in the
 * transaction that moves a Turn to `running`, so a queued Turn has nothing in flight. It outlives a
 * restart of the kernel or of agent-host. The startup scan (`recovery.ts`) interrupts `running`
 * Turns only.
 *
 * It is given to the agent once. Every start has a number, `metadata.startAttempt` (1 for the
 * first; 0 while none has been made), which its `TurnStarted` carries, and the consumer starts a Turn only for the event of its
 * current start (`isTurnRunning`, packages/kernel/src/index.ts). Without it, a kernel that stopped
 * between putting a refused Turn back (`requeueTurn`) and marking the first event delivered would
 * deliver both, each to a Turn that reads `running`.
 *
 * `activities.started_at` (core 0072) is when the current start was, and null for a Turn in the
 * queue or one that ended there: it never ran, and nothing is credited to it
 * (application/host-bridge/turn-attribution.ts).
 *
 * What may be `running` is held by the database (`activities_one_running_turn_per_agent_uidx`, over
 * the Turns whose starts are numbered: the previous release begins several at once).
 * `lockAgentTurns` only orders the two writers that decide, `sendChatMessage` and
 * `startNextQueuedTurn`, so neither runs into the index: always taken before the Chat's own sequence
 * lock (`insertChatMessage`).
 *
 * What starts it, and what ends one nobody else would, is turn-queue-runner.ts.
 *
 * Nothing is authorized here. `AgentRuntime.startTurn` reads the person, the session the message
 * was sent under, the admin agent's switch, the Handle and the evaluation seal afresh for every Turn
 * as it starts
 * (application/host-bridge/agent-host-runtime.ts), however long it waited, and a refusal ends the
 * Turn with the reason in its Chat (`system.turn_not_started`).
 */

/** Which of a person's two agents. `metadata.sessionKind` is written with the Turn and never
 *  changes (core 0052). */
export type TurnAgentKind = 'entry' | 'admin_agent';

/** One agent: whose, and which of the two. */
export interface TurnAgent {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly agentKind: TurnAgentKind;
}

/** How many times a Turn is handed to an agent-host that is still busy with another one, which the
 *  kernel no longer counts as running. With a sweep every 15 s, about five minutes: each refusal
 *  also stops that other Turn, so more than a few means its process does not answer. */
export const MAX_TURN_STARTS = 20;

/** The start `alias`'s Turn is on, as its `TurnStarted` carries it. */
export function startAttemptSql(alias: string): string {
  return `coalesce((${alias}.metadata ->> 'startAttempt')::int, 1)`;
}

/** Serializes, until the transaction ends, the decision whether the agent is free. */
export async function lockAgentTurns(client: PoolClient, agent: TurnAgent): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [
    `agent-turns:${agent.workspaceId}:${agent.principalId}:${agent.agentKind}`,
  ]);
}

/** The status a new Turn of `agent` begins with: `queued` behind a running one, or behind one that
 *  is already waiting (first sent, first answered). Under `lockAgentTurns`. */
export async function initialTurnStatus(
  client: PoolClient,
  agent: TurnAgent,
): Promise<Extract<TurnStatus, 'queued' | 'running'>> {
  const result = await client.query(
    `select 1 from activities t
     where t.workspace_id = $1 and t.started_by = $2 and t.kind = 'agent_turn'
       and t.status in ('running', 'queued') and ${adminAgentTurnSql('t')} = $3
     limit 1`,
    [agent.workspaceId, agent.principalId, agent.agentKind === 'admin_agent'],
  );
  return result.rows.length > 0 ? 'queued' : 'running';
}

/** Enqueues the `TurnStarted` that hands a Turn to the runtime — with the Turn's `running` status,
 *  in one transaction. */
export async function enqueueTurnStarted(
  client: PoolClient,
  turn: {
    readonly workspaceId: string;
    readonly chatId: string;
    readonly turnId: string;
    readonly principalId: string;
    readonly chatMessageId: string;
    /** `metadata.startAttempt`, as the Turn has it now. */
    readonly startAttempt: number;
    /** An admin agent's Turn: the `admin_agent` session it was sent under. */
    readonly adminSessionId?: string;
  },
): Promise<void> {
  await enqueue(client, {
    type: 'TurnStarted',
    workspaceId: turn.workspaceId,
    chatId: turn.chatId,
    turnId: turn.turnId,
    principalId: turn.principalId,
    // lane-1 P2 fix: a reference into chat_messages (RLS-scoped), not the message text inline —
    // see shared/src/events.ts's TurnStartedEvent doc comment.
    chatMessageId: turn.chatMessageId,
    startAttempt: turn.startAttempt,
    ...(turn.adminSessionId === undefined
      ? {}
      : { agentKind: 'admin_agent', sessionId: turn.adminSessionId }),
  });
}

/** A Turn that left the queue, for the caller to push once its transaction has committed. */
export interface StartedTurn {
  readonly turnId: string;
  readonly chatId: string;
  readonly waitedMs: number;
}

/**
 * Starts `agent`'s oldest queued Turn if nothing of it is running: `queued → running`, the moment
 * (`started_at`) and the number of the start recorded, and its `TurnStarted` enqueued. `undefined`
 * when the agent is still busy or nothing waits. `client`'s transaction is the person's own
 * (`withWorkspace`), like every other write to a Turn.
 */
export async function startNextQueuedTurn(
  client: PoolClient,
  agent: TurnAgent,
): Promise<StartedTurn | undefined> {
  await lockAgentTurns(client, agent);
  const result = await client.query<{
    id: string;
    chat_id: string;
    session_id: string | null;
    chat_message_id: string | null;
    start_attempt: number;
    waited_ms: string;
  }>(
    `with next as (
       select q.id from activities q
       where q.workspace_id = $1 and q.started_by = $2 and q.kind = 'agent_turn'
         and q.status = 'queued' and ${adminAgentTurnSql('q')} = $3
         and not exists (
           select 1 from activities busy
           where busy.workspace_id = $1 and busy.started_by = $2 and busy.kind = 'agent_turn'
             and busy.status = 'running' and ${adminAgentTurnSql('busy')} = $3
         )
       order by q.created_at, q.id
       limit 1
       for update
     )
     update activities a
     set status = 'running', started_at = clock_timestamp(),
         metadata = a.metadata || jsonb_build_object('startAttempt',
           coalesce((a.metadata ->> 'startAttempt')::int, 0) + 1)
     from next
     where a.workspace_id = $1 and a.id = next.id and a.status = 'queued'
     returning a.id, a.chat_id, a.metadata ->> 'sessionId' as session_id,
       (select m.id from chat_messages m
         where m.workspace_id = a.workspace_id and m.chat_id = a.chat_id and m.turn_id = a.id
           and m.role = 'user'
         order by m.sequence limit 1) as chat_message_id,
       (a.metadata ->> 'startAttempt')::int as start_attempt,
       (extract(epoch from a.started_at - a.created_at) * 1000)::bigint as waited_ms`,
    [agent.workspaceId, agent.principalId, agent.agentKind === 'admin_agent'],
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  if (row.chat_message_id === null) {
    // `sendChatMessage` writes both in one transaction, and a transcript is append-only.
    throw new Error(`startNextQueuedTurn: Turn ${row.id} has no message`);
  }
  await enqueueTurnStarted(client, {
    workspaceId: agent.workspaceId,
    chatId: row.chat_id,
    turnId: row.id,
    principalId: agent.principalId,
    chatMessageId: row.chat_message_id,
    startAttempt: row.start_attempt,
    ...(row.session_id === null ? {} : { adminSessionId: row.session_id }),
  });
  return { turnId: row.id, chatId: row.chat_id, waitedMs: Number(row.waited_ms) };
}

/** Why a Turn agent-host refused as busy did not go back to the queue. `not_running`: it is not on
 *  the start that was refused any more, so there is nothing to put back. */
export type RequeueRefusal = 'stop_requested' | 'too_many' | 'not_running';

/**
 * Puts back a Turn that agent-host refused because its process is still on another Turn — one the
 * kernel had already ended (its own restart, an accept timeout). `running → queued`, at its old
 * place (`created_at` does not change). The agent was never given the message, so starting it again
 * repeats nothing. Only the start that was refused (`startAttempt`); not a Turn the person asked to
 * stop, nor one on its `MAX_TURN_STARTS`th start: the caller ends those.
 */
export async function requeueTurn(
  client: PoolClient,
  workspaceId: string,
  turnId: string,
  startAttempt: number,
): Promise<'queued' | RequeueRefusal> {
  const found = await client.query<{ stopping: boolean }>(
    `select t.metadata ? 'stopRequestedAt' as stopping from activities t
     where t.workspace_id = $1 and t.id = $2 and t.kind = 'agent_turn' and t.status = 'running'
       and ${startAttemptSql('t')} = $3
     for update`,
    [workspaceId, turnId, startAttempt],
  );
  const row = found.rows[0];
  if (row === undefined) return 'not_running';
  if (row.stopping) return 'stop_requested';
  if (startAttempt >= MAX_TURN_STARTS) return 'too_many';
  await client.query(
    `update activities set status = 'queued', started_at = null
     where workspace_id = $1 and id = $2 and status = 'running'`,
    [workspaceId, turnId],
  );
  return 'queued';
}

/** Whether `turnId` is running, on the start its `TurnStarted` is about (module doc comment): what
 *  the consumer asks before it gives the agent the message. An event written before starts were
 *  numbered carries none, and is about the first. */
export async function isTurnOnStart(
  client: PoolClient,
  workspaceId: string,
  turnId: string,
  startAttempt: number | undefined,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from activities t
     where t.workspace_id = $1 and t.id = $2 and t.kind = 'agent_turn' and t.status = 'running'
       and ${startAttemptSql('t')} = $3`,
    [workspaceId, turnId, startAttempt ?? 1],
  );
  return result.rows.length > 0;
}

/** The Chat's Turn that has not ended, as `chat.metadata` carries it (`openTurn`) to a socket that
 *  subscribes to the Chat (interfaces/ws/server.ts): the pushes before that are gone, and a Turn can
 *  wait in the queue, run and end while nobody listens (legacy 1180). `null` when there is none. */
export async function readOpenTurn(
  pool: PoolLike,
  reader: { readonly workspaceId: string; readonly principalId: string },
  chatId: string,
): Promise<{ readonly turnId: string; readonly turnStatus: 'queued' | 'running' } | null> {
  const result = await withWorkspace(pool, reader, (client) =>
    client.query<{ id: string; status: 'queued' | 'running' }>(
      `select id, status from activities
       where workspace_id = $1 and chat_id = $2 and kind = 'agent_turn'
         and status in ('running', 'queued')`,
      [reader.workspaceId, chatId],
    ),
  );
  const row = result.rows[0];
  return row === undefined ? null : { turnId: row.id, turnStatus: row.status };
}
