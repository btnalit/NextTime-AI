import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { adminAgentTurnSql } from '../../substrate/epistemic/index.js';
import { type DomainEvent, OUTBOX_MAX_ATTEMPTS } from '../../substrate/outbox/index.js';
import { publishChatPushEvent } from './push.js';
import { type TurnAgent, startAttemptSql, startNextQueuedTurn } from './turn-queue.js';
import {
  type TurnEndReason,
  type TurnEndStatus,
  endTurn,
  publishTurnEnded,
} from './turn-recovery.js';

/**
 * application/chat/turn-queue-runner: what keeps the queue of turn-queue.ts moving (legacy 1180).
 *
 * A queued Turn starts on the `TurnCompleted` of the one before it (`onTurnCompleted`), and
 * from a sweep (`sweep`) that finds an agent with something queued and nothing running — every few
 * seconds and when agent-host connects: at kernel start, for a Turn agent-host refused as busy, and
 * for whatever an event missed. Never while no agent-host is connected (`runtimeReady`): a Turn
 * handed over then only fails, and the next one after it, so a restart would empty the queue into
 * failures.
 *
 * The sweep also ends what would hold the queue up or outlive its use:
 *   - a Turn queued longer than `MAX_TURN_WAIT_MS`: `failed`, `waited_too_long`. What a person asked
 *     hours ago is not carried out by surprise;
 *   - a `running` Turn nobody will end: its `TurnStarted` is dead-lettered (`failed`,
 *     `agent_start_failed`), or its end was reported and could not be stored — the runtime no longer
 *     carries it (`interrupted`, `metadata.endLost`, as after a kernel restart). Before, such a row
 *     held up one Chat; now it would hold up every Chat of the person. Only one found so for
 *     `LOST_TURN_AFTER_MS`, so as not to take a Turn that is just being handed over or back.
 */

/** How long a message may wait for its turn before it is not answered at all. */
export const MAX_TURN_WAIT_MS = 60 * 60 * 1000;

/** How long a `running` Turn that no one will end is left alone (module doc comment): longer than it
 *  takes to hand a Turn over, or to write one back. */
export const LOST_TURN_AFTER_MS = 10 * 1000;

export interface TurnQueueDeps {
  readonly pool: PoolLike;
  /** Whether a Turn handed to the runtime now can start at all (`AgentRuntime.ready`). */
  readonly runtimeReady: () => boolean;
  /** Whether the runtime will still report `turnId`'s end (`AgentRuntime.ownsTurnEnd`). `true` for a
   *  runtime that cannot say: no `running` Turn is then taken for lost. */
  readonly ownsTurnEnd: (turnId: string) => boolean;
  /** Default {@link MAX_TURN_WAIT_MS}. */
  readonly maxWaitMs?: number;
  /** Default {@link LOST_TURN_AFTER_MS}. */
  readonly lostTurnAfterMs?: number;
  readonly log?: (line: string) => void;
}

export interface TurnQueue {
  /** The `TurnCompleted` consumer: starts what waited for that Turn's agent. */
  onTurnCompleted(event: Extract<DomainEvent, { type: 'TurnCompleted' }>): Promise<void>;
  /** Ends what has waited too long and what is `running` with nobody to end it, then starts the next
   *  Turn of every agent that has one queued and none running. One Turn's or one agent's failure is
   *  logged and does not hold up the others. */
  sweep(): Promise<void>;
}

/** A Turn the sweep ends, and as what. */
interface TurnToEnd {
  readonly workspaceId: string;
  readonly turnId: string;
  readonly principalId: string;
}

export function createTurnQueue(deps: TurnQueueDeps): TurnQueue {
  const log = deps.log ?? ((line: string) => console.error(line));
  const maxWaitMs = deps.maxWaitMs ?? MAX_TURN_WAIT_MS;
  const lostTurnAfterMs = deps.lostTurnAfterMs ?? LOST_TURN_AFTER_MS;
  /** The `running` Turns the last sweep found nobody to end for, by Turn and start, and since when. */
  let suspectedLost: ReadonlyMap<string, number> = new Map();

  /** Reads across every workspace and person, so on the login role, like the startup scan
   *  (`recovery.ts`). */
  async function readAll<T extends object>(sql: string, params: unknown[]): Promise<T[]> {
    const client = await deps.pool.connect();
    try {
      return (await client.query<T>(sql, params)).rows;
    } finally {
      client.release();
    }
  }

  async function startNext(agent: TurnAgent): Promise<void> {
    const started = await withWorkspace(deps.pool, agent, (client) =>
      startNextQueuedTurn(client, agent),
    );
    if (started === undefined) return;
    log(
      JSON.stringify({
        level: 'info',
        msg: 'turn queue: a queued turn starts',
        workspaceId: agent.workspaceId,
        principalId: agent.principalId,
        agentKind: agent.agentKind,
        turnId: started.turnId,
        waitedMs: started.waitedMs,
      }),
    );
    publishChatPushEvent({
      type: 'chat.metadata',
      chatId: started.chatId,
      metadata: { turnId: started.turnId, turnStatus: 'running' },
    });
  }

  /** The agents with a queued Turn and none running — of everyone, or of the person who started
   *  `ended`. */
  async function waitingAgents(ended?: {
    readonly workspaceId: string;
    readonly turnId: string;
  }): Promise<TurnAgent[]> {
    const rows = await readAll<{ workspace_id: string; started_by: string; admin: boolean }>(
      `select distinct q.workspace_id, q.started_by, ${adminAgentTurnSql('q')} as admin
       from activities q
       where q.kind = 'agent_turn' and q.status = 'queued' and q.started_by is not null
         and not exists (
           select 1 from activities r
           where r.workspace_id = q.workspace_id and r.started_by = q.started_by
             and r.kind = 'agent_turn' and r.status = 'running'
             and ${adminAgentTurnSql('r')} = ${adminAgentTurnSql('q')}
         )
         and ($1::uuid is null or (q.workspace_id = $1 and q.started_by = (
           select t.started_by from activities t where t.workspace_id = $1 and t.id = $2
         )))`,
      [ended?.workspaceId ?? null, ended?.turnId ?? null],
    );
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      principalId: row.started_by,
      agentKind: row.admin ? 'admin_agent' : 'entry',
    }));
  }

  /** Ends one Turn, unless it started, was stopped or ended meanwhile. */
  async function end(
    turn: TurnToEnd,
    msg: string,
    status: TurnEndStatus,
    reason: TurnEndReason,
  ): Promise<void> {
    const ended = await withWorkspace(deps.pool, turn, (client) =>
      endTurn(client, turn.workspaceId, turn.turnId, status, reason),
    );
    if (ended === undefined) return;
    log(JSON.stringify({ level: 'warn', msg, ...turn, status: ended.status, reason }));
    publishTurnEnded(ended);
  }

  async function endWaitedTooLong(): Promise<void> {
    const rows = await readAll<{ workspace_id: string; id: string; started_by: string }>(
      `select q.workspace_id, q.id, q.started_by from activities q
       where q.kind = 'agent_turn' and q.status = 'queued' and q.started_by is not null
         and q.created_at < now() - $1::bigint * interval '1 millisecond'
       order by q.created_at, q.id`,
      [maxWaitMs],
    );
    for (const row of rows) {
      await attempt('could not end a turn that waited too long', { turnId: row.id }, () =>
        end(
          { workspaceId: row.workspace_id, turnId: row.id, principalId: row.started_by },
          'turn queue: a queued turn waited too long and is not started',
          'failed',
          { notStarted: 'waited_too_long' },
        ),
      );
    }
  }

  async function endLostTurns(): Promise<void> {
    const rows = await readAll<{
      workspace_id: string;
      id: string;
      started_by: string;
      start_attempt: number;
      never_handed_over: boolean;
    }>(
      // An event still to be delivered means the Turn is on its way to the runtime: not lost.
      `select a.workspace_id, a.id, a.started_by, ${startAttemptSql('a')} as start_attempt,
              coalesce(bool_or(o.attempts >= $1), false) as never_handed_over
       from activities a
       left join outbox o
         on o.workspace_id = a.workspace_id and o.dispatched_at is null
           and o.event_type = 'TurnStarted' and o.payload ->> 'turnId' = a.id::text
       where a.kind = 'agent_turn' and a.status = 'running' and a.started_by is not null
       group by a.workspace_id, a.id
       having not coalesce(bool_or(o.attempts < $1), false)
       order by a.workspace_id, a.id`,
      [OUTBOX_MAX_ATTEMPTS],
    );
    const now = Date.now();
    const suspected = new Map<string, number>();
    for (const row of rows) {
      if (deps.ownsTurnEnd(row.id)) continue;
      const key = `${row.id}:${row.start_attempt}`;
      const since = suspectedLost.get(key) ?? now;
      suspected.set(key, since);
      if (now - since < lostTurnAfterMs) continue;
      const turn = { workspaceId: row.workspace_id, turnId: row.id, principalId: row.started_by };
      await attempt('could not end a lost turn', { turnId: row.id }, () =>
        row.never_handed_over
          ? end(
              turn,
              'turn queue: a running turn was never handed to the agent (its TurnStarted is dead-lettered)',
              'failed',
              { notStarted: 'agent_start_failed' },
            )
          : end(turn, 'turn queue: a running turn has no runtime left to end it', 'interrupted', {
              endLost: true,
            }),
      );
    }
    suspectedLost = suspected;
  }

  /** Runs one step of the sweep; its failure is logged and the rest go on. */
  async function attempt(
    msg: string,
    about: Record<string, unknown>,
    step: () => Promise<void>,
  ): Promise<void> {
    try {
      await step();
    } catch (err) {
      log(
        JSON.stringify({ level: 'error', msg: `turn queue: ${msg}`, ...about, error: String(err) }),
      );
    }
  }

  return {
    async onTurnCompleted(event) {
      if (!deps.runtimeReady()) return; // the sweep comes back to it
      for (const agent of await waitingAgents(event)) await startNext(agent);
    },

    async sweep() {
      await attempt('could not look for turns that waited too long', {}, endWaitedTooLong);
      await attempt('could not look for lost turns', {}, endLostTurns);
      if (!deps.runtimeReady()) return;
      for (const agent of await waitingAgents()) {
        await attempt('could not start the next queued turn', { ...agent }, () => startNext(agent));
      }
    },
  };
}
