import {
  type LlmRefusalScope,
  type ModelCallFailure,
  type SystemMessageContent,
  TURN_TRANSITIONS,
  type TurnModelRefusal,
  type TurnNotStartedReason,
  type TurnStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type RefusedOnlyUsage,
  entryTurnRefusedOnly,
  nextUtcMidnight,
} from '../../governance/llm-usage/index.js';
import { enqueue } from '../../substrate/outbox/index.js';
import { publishChatPushEvent } from './push.js';
import { insertChatMessage } from './service.js';

/**
 * application/chat/turn-recovery: the Turn-end primitives. `endTurn` is the one writer of a Turn's
 * terminal status (2026-10-02 review R-55) — `application/chat/event-sink.ts`'s `turnEnded`
 * handler, `endUnknownRuntimeTurn` below and `application/gateway/handlers.ts`'s `report_turn` all
 * end a Turn through it, so every move follows `@nexttime/shared`'s `TURN_TRANSITIONS` and carries
 * the same two effects: enqueue `TurnCompleted` (in the transaction) and push `chat.metadata`
 * (`publishTurnEnded`, after the commit — see below). Before R-55 each writer
 * had its own UPDATE and the runtime's was unguarded: a `completed` that arrived after a Stop
 * (`interrupted`) or an accept timeout (`failed`) overwrote it. `application/chat/recovery.ts`'s
 * startup scan is the one other writer — a bulk `running → interrupted`, the same `interrupt`
 * edge — and keeps its own statement because it runs before anything can push to a client.
 *
 * `endUnknownRuntimeTurn` is used when a caller learns — via `AgentRuntime.stopTurn`'s boolean
 * return (`application/host-bridge/agent-runtime.ts`) — that the runtime has no record of a Turn
 * it was asked to stop (lane-4 P1/P2 fix, docs/development-tasks.md: "`stop_agent` on a Turn the
 * runtime does not know ends the Activity `interrupted` + enqueues `TurnCompleted`"). Before that
 * fix `stop_agent` reported `{stopped: true}` while the Activity stayed `running` forever, wedging
 * the Chat behind `activities_one_running_turn_per_chat_uidx` (`send_chat_message` →
 * `TurnAlreadyRunningError`).
 *
 * Stop intent (R-55): `requestTurnStop` records `metadata.stopRequestedAt` on the running Turn
 * before `stop_agent` signals the runtime, and `endTurn` reads a later `completed` on such a Turn
 * as `interrupted` — the same rule agent-host already applies to its own report (`stopRequested ?
 * 'interrupted' : 'completed'`), held here too because the entry extension's `report_turn` races
 * agent-host's `turnEnded` after an abort and the first writer now wins.
 *
 * Lost messages (STATUS legacy 128): a `message` the runtime handed over — its frame already
 * acknowledged, so agent-host will not send it again — that the kernel could not store is
 * recorded on the Turn (`recordMessagePersistFailure`, `metadata.messagePersistFailure`), and
 * `endTurn` reads a later `completed` on such a Turn as `failed`: `completed` would claim an answer
 * the history does not have. Stop intent still comes first (a stopped Turn ends `interrupted`, as
 * before); the record stays on the Turn whatever it ends as.
 *
 * Refused model calls (legacy 589): when llm-proxy refused every model call the entry agent made
 * in a Turn because a workspace budget ran out (`entryTurnRefusedOnly`, from llm-proxy's own
 * `refused` usage records), the agent never answered, and `endTurn` reads a `completed` on such a
 * Turn as `failed` and writes a `system.model_refused` message into its Chat: which budget, and
 * when it resets. Stop intent still comes first. llm-proxy hands each refusal to the kernel before
 * it answers the call 402, so the record is in when the Turn ends; when that hand-off timed out
 * (llm-proxy's `nexttime_llm_proxy_refusal_delivery_timeouts_total`) the Turn ends `completed`
 * with no reply, as before.
 *
 * A Turn whose agent never got the message — the evaluation seal kept it from starting (legacy
 * 515), the person may not run the admin agent now, no agent host is connected, the container did
 * not start (legacy 1180): the runtime ends it `failed` and says why (`turnEnded.notStarted`);
 * `endTurn` records that on the Turn and writes a `system.turn_not_started` message into its Chat —
 * which kind, never what was withheld nor the error's text. Before legacy 1180 only the seal's two
 * were told, and any other such Turn read as an agent that did not answer.
 *
 * A Turn whose last model call llm-proxy refused because no Handle was bound to the agent
 * container's address (legacy 168): the platform is reconnecting the agent — a new container, or
 * its binding not yet written. pi records the refusal as an error answer with no text, which the
 * chat never shows, so the Turn used to end `completed` with nothing in it. agent-host now says so
 * (`turnEnded.modelRefusal`), and `endTurn` reads a `completed` on such a Turn as `failed`, records
 * `metadata.modelRefusal`, and writes a `system.agent_reconnecting` message into its Chat. Stop
 * intent and a budget refusal (above) come first: a stopped Turn says nothing more, and a Turn the
 * budget refused says that.
 *
 * A Turn whose last model call ended in any other error (legacy 1066): refused for another reason
 * (a model the agent may not use, a request llm-proxy would not take), rate-limited, or with no
 * answer from the model at all (a 5xx, a dropped connection). It too used to end `completed` with
 * nothing in it. agent-host says which of those kinds (`turnEnded.modelRefusal`, a closed set,
 * never pi's text or the provider's body), and `endTurn` ends it the same way — `failed`,
 * `metadata.modelRefusal` — and writes a `system.model_call_failed` message naming the kind.
 * The same precedence holds: a budget refusal is answered 402 and so also reaches agent-host as a
 * refused call, but llm-proxy's own record of it wins and the Chat is told which budget. That record
 * wins only for a Turn whose model never answered (`entryTurnRefusedOnly`, legacy 589): a Turn the
 * model answered before the budget ran out ends `refused` here, and its last `llm_usage` row names
 * the budget.
 *
 * Where `metadata.modelRefusal` comes from (legacy 901): pi's record of the call, made in the agent
 * container and read by agent-host from pi's error text — not checked against llm-proxy's records
 * of its own refusals (only the budget refusal above is). Read it as what the agent saw, not as a verified
 * fact about the platform: a container that misreports it can only end its own Turn failed.
 *
 * Push after commit: `endTurn` only writes; the caller pushes the returned `EndedTurn` with
 * `publishTurnEnded` once its transaction has committed (the event sink after `withWorkspace`, a
 * capability handler from `afterCommit`). A push from inside the transaction told a connected client
 * the Turn had ended while the row — and a reader of `get_chat_history` — still said `running`, or
 * said nothing at all if the transaction then rolled back.
 *
 * Caller contract: `client`'s transaction must already be scoped to a principal with visibility
 * into `turnId`'s Activity (i.e. opened via `withWorkspace(pool, {workspaceId, principalId}, ...)`
 * for a principal `activities_visibility` (migrations/core/0003_chat.sql) admits) — the same
 * contract every other write in this module already assumes.
 */

/** A Turn's terminal statuses — every `TurnStatus` but `queued` and `running`. */
export type TurnEndStatus = Exclude<TurnStatus, 'queued' | 'running'>;

/** What `endTurn` moved: the status the Turn landed in and its Chat (`null` for a Turn without
 *  one) — the input `publishTurnEnded` needs once the caller's transaction has committed. */
export interface EndedTurn {
  readonly turnId: string;
  readonly status: TurnEndStatus;
  readonly chatId: string | null;
  /** The system message written into the Chat with the end, to push with it: why the Turn has no
   *  reply — `system.model_refused` (legacy 589), `system.turn_not_started` (legacy 515),
   *  `system.agent_reconnecting` (legacy 168) or `system.model_call_failed` (legacy 1066). */
  readonly systemMessage?: {
    readonly id: string;
    readonly createdAt: Date;
    readonly sequence: number;
    readonly content:
      | SystemModelRefusedMessage
      | SystemTurnNotStartedMessage
      | SystemAgentReconnectingMessage
      | SystemModelCallFailedMessage;
  };
}

type SystemModelRefusedMessage = Extract<SystemMessageContent, { kind: 'system.model_refused' }>;
type SystemTurnNotStartedMessage = Extract<
  SystemMessageContent,
  { kind: 'system.turn_not_started' }
>;
type SystemAgentReconnectingMessage = Extract<
  SystemMessageContent,
  { kind: 'system.agent_reconnecting' }
>;
type SystemModelCallFailedMessage = Extract<
  SystemMessageContent,
  { kind: 'system.model_call_failed' }
>;

/** Why a Turn ended, as its runtime said (`turnEnded`): what `endTurn` records beyond the status. */
export interface TurnEndReason {
  /** Legacy 515, 1180: the agent never got the message, and why. Read on a `failed` end only. */
  readonly notStarted?: TurnNotStartedReason;
  /** Legacy 168 / 1066: the Turn's last model call was refused or ended in another error, as pi in
   *  the agent container recorded it (module doc comment: not checked against llm-proxy). Read on a
   *  `completed` or `failed` end. */
  readonly modelRefusal?: TurnModelRefusal;
  /** Legacy 1180: nobody reported how the Turn ended — its end could not be stored and the runtime
   *  has let go of it (turn-queue-runner.ts). Recorded on the Turn (`metadata.endLost`), whose
   *  status is then the platform's own word, not the agent's. */
  readonly endLost?: true;
}

/** The `system.model_refused` content for a Turn the platform refused (legacy 589). The `text` is
 *  the fallback a client without the kind's own rendering shows. */
export function modelRefusedContent(
  turnId: string,
  refusal: RefusedOnlyUsage<LlmRefusalScope>,
): SystemModelRefusedMessage {
  const resetsAt = nextUtcMidnight(refusal.lastRefusedAt).toISOString();
  const budget =
    refusal.scope === 'workspace_daily_cost'
      ? "the workspace's daily model cost budget"
      : "the workspace's daily model token budget";
  return {
    kind: 'system.model_refused',
    text: `The platform refused the model calls for this message: ${budget} is spent. It resets at ${resetsAt}, or an administrator can raise it.`,
    turnId,
    scope: refusal.scope,
    resetsAt,
  };
}

/** The fallback text of `system.turn_not_started`, per reason. */
const TURN_NOT_STARTED_TEXT: Readonly<Record<TurnNotStartedReason, string>> = {
  evaluation_paused:
    'The agent was not started for this message: the evaluation seal has paused the agents acting for you. A workspace owner can review and release the pause under Govern → Evaluation.',
  evaluation_withheld:
    'The agent was not started for this message: what it starts with (your message, its system prompt, the platform’s appended instructions or a Skill it mounts) carries content reserved for evaluation. Your own prompt addendum and the Skills you exclude are yours to change under My Agent; the platform’s appended instructions are a platform administrator’s, under Platform settings; for anything else, ask a workspace owner or builder.',
  not_allowed:
    'The agent was not started for this message: you may not run the admin agent here now. It is switched off, your administrator rights ended, or its session was stopped after you sent this. A platform administrator can check it; then send the message again.',
  access_revoked:
    'The agent was not started for this message: your access was reset after you sent it (a password reset or change, a replaced API key, or an account, membership or workspace that was disabled for a while). Send the message again if you still need it.',
  agent_unavailable:
    'The agent was not started for this message: the platform is not connected to the service that runs agents. Send the message again in a moment; if it keeps failing, an administrator can check that service.',
  waited_too_long:
    'The agent was not started for this message: it waited over an hour behind your other messages, or for the agent service to come back, and an answer that late may no longer be what you want. Send the message again if you still need it.',
  agent_busy:
    'The agent was not started for this message: it stayed busy with an earlier one that never finished. Send the message again; if it keeps failing, an administrator can restart your agent.',
  agent_start_failed:
    'The agent was not started for this message: it could not be started, or did not take the message in time. Send the message again; if it keeps failing, an administrator can check the platform’s logs.',
};

/** The `system.turn_not_started` content for a Turn whose agent never got the message (legacy 515,
 *  1180). Says which kind, never what was withheld nor the error's text; the `text` is the fallback
 *  a client without the kind's own rendering shows. */
export function turnNotStartedContent(
  turnId: string,
  reason: TurnNotStartedReason,
): SystemTurnNotStartedMessage {
  return {
    kind: 'system.turn_not_started',
    text: TURN_NOT_STARTED_TEXT[reason],
    turnId,
    reason,
  };
}

/** The `system.agent_reconnecting` content for a Turn whose last model call was refused while the
 *  platform reconnects the agent (legacy 168). Says nothing about any Handle or address; the
 *  `text` is the fallback a client without the kind's own rendering shows. */
export function agentReconnectingContent(turnId: string): SystemAgentReconnectingMessage {
  return {
    kind: 'system.agent_reconnecting',
    text: 'The agent could not finish this message: the platform is reconnecting it. Send the message again in a moment.',
    turnId,
  };
}

/** The fallback text of `system.model_call_failed`, per kind (legacy 1066). */
const MODEL_CALL_FAILED_TEXT: Readonly<Record<ModelCallFailure, string>> = {
  refused:
    'The agent could not finish this message: its model call was refused. Sending the same message again will likely be refused too. The model may not accept this request (the conversation may be too long; a new chat can help), or the agent may not be allowed this model or its model budget may be used up, which an administrator can check.',
  rate_limited:
    'The agent could not finish this message: the model service is limiting how often it can be called. Send the message again in a little while.',
  upstream_error:
    'The agent could not finish this message: its model call failed before the model answered. Send the message again; if it keeps failing, an administrator can check the platform’s model service.',
};

/** The `system.model_call_failed` content for a Turn whose last model call ended in an error other
 *  than an unbound address (legacy 1066): which kind, never pi's text or the provider's body. The
 *  `text` is the fallback a client without the kind's own rendering shows. */
export function modelCallFailedContent(
  turnId: string,
  reason: ModelCallFailure,
): SystemModelCallFailedMessage {
  return { kind: 'system.model_call_failed', text: MODEL_CALL_FAILED_TEXT[reason], turnId, reason };
}

/** The states `TURN_TRANSITIONS` lets a Turn reach `status` from. */
function sourceStatesFor(status: TurnEndStatus): string[] {
  return TURN_TRANSITIONS.edges.filter((edge) => edge.to === status).map((edge) => edge.from);
}

/**
 * Moves `turnId` to `status` if `TURN_TRANSITIONS` allows it from the Turn's current state — from
 * `running`, and from `queued` as `interrupted`, or as `failed` when it is said why it never
 * started — and, when this call moved it, enqueues
 * `TurnCompleted` in the same transaction. A `completed` on a Turn whose stop was requested lands as
 * `interrupted`, and otherwise on a Turn that lost a message as `failed` (module doc comment).
 * Resolves with what moved, for the caller to `publishTurnEnded` after its commit, or `undefined`
 * when it did not move (already ended — by any writer, for any reason — or not visible): a duplicate
 * or late report is a no-op, with no second `TurnCompleted` and nothing to push.
 *
 * Legacy 515, 1180: `reason.notStarted` — the agent never got the message — on a `failed` end is
 * recorded on the Turn (`metadata.notStarted`) and told to its Chat (`system.turn_not_started`).
 *
 * Legacy 168 / 1066: `reason.modelRefusal` on a `completed` or `failed` end of a Turn nobody asked
 * to stop and the budget did not refuse ends it `failed`, is recorded on the Turn
 * (`metadata.modelRefusal`) and told to its Chat — `system.agent_reconnecting` for an unbound
 * address, `system.model_call_failed` naming the kind for any other error.
 */
export async function endTurn(
  client: PoolClient,
  workspaceId: string,
  turnId: string,
  status: TurnEndStatus,
  reason: TurnEndReason = {},
): Promise<EndedTurn | undefined> {
  const notStarted =
    status === 'failed' && reason.notStarted !== undefined ? reason.notStarted : null;
  // A Turn that never started made no model call to refuse.
  const modelRefusal =
    notStarted === null && (status === 'completed' || status === 'failed') && reason.modelRefusal
      ? reason.modelRefusal
      : null;
  // Only a `completed` can turn out to be a refused Turn; any other end keeps what it reports.
  const refusal =
    status === 'completed' ? await entryTurnRefusedOnly(client, workspaceId, turnId) : null;
  const result = await client.query<{
    chat_id: string | null;
    status: TurnEndStatus;
    model_refused: boolean;
    not_started: boolean;
    model_call_ended_in_error: boolean;
  }>(
    `update activities
     set status = case when $3::text = 'completed' and metadata ? 'stopRequestedAt'
                       then 'interrupted'
                       when $3::text = 'completed' and metadata ? 'messagePersistFailure'
                       then 'failed'
                       when $3::text = 'completed' and $5::boolean
                       then 'failed'
                       when $3::text = 'completed' and $8::text is not null
                       then 'failed'
                       else $3::text end,
         metadata = case when $3::text = 'completed' and $5::boolean
                              and not metadata ? 'stopRequestedAt'
                         then metadata || jsonb_build_object('modelRefused', $6::jsonb)
                         when $7::text is not null
                         then metadata || jsonb_build_object('notStarted', $7::text)
                         when $8::text is not null and not ($3::text = 'completed' and $5::boolean)
                              and not metadata ? 'stopRequestedAt'
                         then metadata || jsonb_build_object('modelRefusal', $8::text)
                         when $9::boolean
                         then metadata || jsonb_build_object('endLost', true)
                         else metadata end,
         ended_at = now()
     where workspace_id = $1 and id = $2 and kind = 'agent_turn' and status = any($4::text[])
     returning chat_id, status, metadata ? 'modelRefused' as model_refused,
               metadata ? 'notStarted' as not_started,
               metadata ? 'modelRefusal' as model_call_ended_in_error`,
    [
      workspaceId,
      turnId,
      status,
      // Only `expire` ends a queued Turn `failed`, and it says why.
      sourceStatesFor(status).filter(
        (from) => from !== 'queued' || status === 'interrupted' || notStarted !== null,
      ),
      refusal !== null,
      refusal ? JSON.stringify({ scope: refusal.scope, refusedCalls: refusal.refusedCalls }) : null,
      notStarted,
      modelRefusal,
      reason.endLost === true,
    ],
  );
  const row = result.rows[0];
  if (!row) return undefined;

  if (row.chat_id !== null) {
    await enqueue(client, {
      type: 'TurnCompleted',
      workspaceId,
      chatId: row.chat_id,
      turnId,
      status: row.status,
    });
  }
  const content =
    refusal && row.model_refused
      ? modelRefusedContent(turnId, refusal)
      : notStarted !== null && row.not_started
        ? turnNotStartedContent(turnId, notStarted)
        : modelRefusal !== null && row.model_call_ended_in_error
          ? modelRefusal === 'unbound_source'
            ? agentReconnectingContent(turnId)
            : modelCallFailedContent(turnId, modelRefusal)
          : null;
  if (content !== null && row.chat_id !== null) {
    // Like every system message (application/linkage), not one of the Turn's own messages: the
    // Turn is named in the content.
    const message = await insertChatMessage(client, workspaceId, {
      chatId: row.chat_id,
      turnId: null,
      role: 'system',
      content: content as unknown as Record<string, unknown>,
    });
    return {
      turnId,
      status: row.status,
      chatId: row.chat_id,
      systemMessage: {
        id: message.id,
        createdAt: message.createdAt,
        sequence: message.sequence,
        content,
      },
    };
  }
  return { turnId, status: row.status, chatId: row.chat_id };
}

/**
 * Tells connected clients a Turn ended (`chat.metadata`) — call only once the transaction that
 * `endTurn` wrote in has committed (module doc comment). A no-op for `undefined` (nothing moved) and
 * for a Turn without a Chat.
 */
export function publishTurnEnded(ended: EndedTurn | undefined): void {
  if (!ended || ended.chatId === null) return;
  const system = ended.systemMessage;
  if (system) {
    publishChatPushEvent({
      type: 'chat.message',
      chatId: ended.chatId,
      message: {
        id: system.id,
        role: 'system',
        text: system.content.text,
        createdAt: system.createdAt.toISOString(),
        sequence: system.sequence,
        kind: system.content.kind,
        content: system.content as unknown as Record<string, unknown>,
      },
    });
  }
  publishChatPushEvent({
    type: 'chat.metadata',
    chatId: ended.chatId,
    metadata: { turnId: ended.turnId, turnStatus: ended.status },
  });
}

/**
 * Records that the user asked `turnId` to stop (`metadata.stopRequestedAt`) — a no-op unless the
 * Turn is still running. `stop_agent` calls it before signalling the runtime, so the row lock it
 * takes orders it ahead of any `report_turn` the resulting abort produces. A second stop of the same
 * Turn keeps the first request's time: the Turn was asked to stop then, and `stop_agent` is
 * declared idempotent (docs/contracts/capability-matrix.yaml, batch D4).
 */
export async function requestTurnStop(
  client: PoolClient,
  workspaceId: string,
  turnId: string,
): Promise<void> {
  await client.query(
    `update activities
     set metadata = metadata || jsonb_build_object('stopRequestedAt', now())
     where workspace_id = $1 and id = $2 and kind = 'agent_turn' and status = 'running'
       and not metadata ? 'stopRequestedAt'`,
    [workspaceId, turnId],
  );
}

/** Messages the kernel received for a Turn and could not store (legacy 128) — see
 *  `recordMessagePersistFailure`. */
export interface MessagePersistFailure {
  /** When the first of them failed. */
  readonly firstAt: Date;
  readonly count: number;
  /** The first failure's SQLSTATE (`22P05` for text `jsonb` cannot hold), or `null` for an error
   *  that carries none. The full error goes to the log only. */
  readonly errorCode: string | null;
}

/**
 * Records on `turnId` (`metadata.messagePersistFailure`) that `failure.count` more of its messages
 * could not be stored — merged into what is already there (earliest `firstAt`, summed `count`,
 * first `errorCode`), whatever the Turn's status. `endTurn` then reads a `completed` on the Turn
 * as `failed` (module doc comment).
 */
export async function recordMessagePersistFailure(
  client: PoolClient,
  workspaceId: string,
  turnId: string,
  failure: MessagePersistFailure,
): Promise<void> {
  await client.query(
    `update activities
     set metadata = metadata || jsonb_build_object('messagePersistFailure', jsonb_build_object(
           'firstAt', least((metadata->'messagePersistFailure'->>'firstAt')::timestamptz,
                            $3::timestamptz),
           'count', coalesce((metadata->'messagePersistFailure'->>'count')::int, 0) + $4::int,
           'errorCode', coalesce(metadata->'messagePersistFailure'->'errorCode', to_jsonb($5::text))))
     where workspace_id = $1 and id = $2 and kind = 'agent_turn'`,
    [workspaceId, turnId, failure.firstAt.toISOString(), failure.count, failure.errorCode],
  );
}

/**
 * Ends `turnId` as `interrupted` through `endTurn` — idempotent: calling this for a Turn that has
 * (or concurrently does) already end for a real reason (a genuine runtime `turnEnded` racing in,
 * or a second `stop_agent` call) is a safe no-op — no duplicate `TurnCompleted`, nothing to push.
 * Resolves with what it ended (for `publishTurnEnded` after the caller's commit), or `undefined`.
 * `_chatId` is the caller's own view of the Turn's chat; the row's `chat_id` is what the effects
 * use.
 */
export async function endUnknownRuntimeTurn(
  client: PoolClient,
  workspaceId: string,
  _chatId: string,
  turnId: string,
): Promise<EndedTurn | undefined> {
  return endTurn(client, workspaceId, turnId, 'interrupted');
}
