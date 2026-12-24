import type { PoolLike } from '../../adapters/db/pool.js';
import { inTransactionScope } from '../../substrate/tx-external-call/index.js';
import { publishChatPushEvent } from './push.js';

/**
 * application/chat/recovery: kernel-restart Turn recovery (design doc §13 "内核重启：无内存态；扫描
 * executing 超时项与 running Turn"; docs/development-tasks.md S1.4 deliverable 7). On startup,
 * marks *every* `agent_turn` Activity still `status = 'running'` — left running by a kernel
 * process that died or was killed mid-Turn, since the only writers that ever set `status =
 * 'running'` (`application/chat`'s `sendChatMessage` and `startNextQueuedTurn`) and the only
 * writers that ever move it out of `running` (`application/chat/turn-recovery.ts`'s `endTurn`,
 * called by the event sink's `turnEnded` handler, `stop_agent` and `report_turn`; `requeueTurn`)
 * are all this same kernel process — as
 * `interrupted` (`TURN_TRANSITIONS`' `interrupt` edge, the one this bulk UPDATE takes), and pushes
 * `chat.metadata` so a client with that chat open right now finds out
 * immediately rather than only on its next `get_chat_history` read.
 *
 * Lane-4 P1 fix (docs/development-tasks.md): this used to only touch rows older than a configurable
 * timeout (default 15 minutes), on the theory that a Turn less than 15 minutes old "might still be
 * legitimately in progress". That reasoning does not hold at *startup* specifically — this function
 * is called once, from `packages/kernel/src/index.ts`'s `createBackgroundServices().start()`,
 * strictly *before* the outbox dispatcher starts, so *this* process has not handed a single Turn to
 * its runtime by the time this function runs: every `running` row it finds was either left behind
 * by a now-dead prior process (none of them will ever receive a `turnEnded` from anywhere) or
 * created by a `send_chat_message` that reached this process before the scan. The HTTP/WS port is
 * already open by then — `main()` calls `app.listen` before it builds and starts the background
 * services (2026-10-02 review R-55 corrected the earlier claim that no request is served first;
 * `GET /api/health` answers 503 `starting` until `start()` returns). Such a Turn is interrupted
 * here with the rest; its `TurnStarted` is delivered only after this scan, and the consumer skips a
 * Turn that is no longer running (`application/host-bridge/turn-started-consumer.ts`), so the agent
 * never runs for it and the Chat accepts the user's next message. Age-gating a subset left the Chat
 * wedged behind `activities_one_running_turn_per_chat_uidx` (`send_chat_message` →
 * `TurnAlreadyRunningError` forever) for up to the configured timeout after every kernel restart —
 * the exact P1 this fix closes. There is exactly one call site in this codebase (`index.ts`'s `start()`); a periodic
 * re-scan mid-lifetime, which *would* need an age threshold to avoid touching a Turn its own,
 * still-live process is legitimately running, is not implemented (design doc §13's "扫描 executing
 * 超时项" covers ActionRequest/Gatekeeper `executing` rows via a separate mechanism, not this one).
 *
 * Cross-workspace scan, same reasoning as `application/outbox/dispatcher.ts`: exactly one kernel
 * process, not one per workspace, so this deliberately never calls `withWorkspace()` — see that
 * module's own doc comment for the "superuser bypasses RLS by design" pattern this reuses.
 *
 * A Turn still `queued` (legacy 1180) is left as it is: nothing had started it, so nothing was cut
 * short, and it starts once the agent can take it (`turn-queue.ts`).
 *
 * What "interrupted" means for the next Turn (documented per this task's deliverable — the
 * *injection* itself is S1.5+ scope): §13 says the next Turn's `context` should tell the entry
 * agent "the previous Turn was interrupted" so it can recover gracefully (e.g. re-check whether a
 * half-finished action actually completed) rather than silently continuing as if nothing happened.
 * S1's `get_entry_context` (application/gateway/handlers.ts) does not yet surface this — its S1
 * scope is `{pendingApprovals: [], tasks: [], facts, precedents: []}`, with no per-Turn
 * continuity field. Wiring "was my last Turn interrupted" into that context read (most naturally:
 * one more field alongside `facts`, populated by looking up the caller's most recent `agent_turn`
 * Activity and checking `status = 'interrupted'`) is left for S1.5, alongside the rest of the
 * "上轮中断" injection story described in §7.2.
 */

export interface InterruptStaleRunningTurnsOptions {
  readonly pool: PoolLike;
}

interface InterruptedTurnRow {
  id: string;
  workspace_id: string;
  chat_id: string | null;
}

/**
 * Marks every `running` `agent_turn` Activity as `interrupted` (regardless of age — see this
 * module's own doc comment for why that is correct specifically for the one call site this
 * function has) and pushes `chat.metadata` for each one that has a `chat_id` (every Turn does, in
 * practice — see migrations/core/0008_chat_messages.sql's own note on why `chat_id` is
 * nonetheless nullable on `activities` in general). Resolves with the number of Turns interrupted.
 * Intended to run once, at kernel startup, before the outbox dispatcher and any request traffic
 * begin — see `packages/kernel/src/index.ts`'s `createBackgroundServices`.
 */
export async function interruptStaleRunningTurns(
  options: InterruptStaleRunningTurnsOptions,
): Promise<number> {
  const client = await options.pool.connect();
  try {
    await client.query('BEGIN');
    // Legacy 1074: a transaction opened by hand is scoped like `withWorkspace`'s.
    const result = await inTransactionScope('turn recovery', () =>
      client.query<InterruptedTurnRow>(
        `update activities
         set status = 'interrupted', ended_at = now()
         where kind = 'agent_turn' and status = 'running'
         returning id, workspace_id, chat_id`,
      ),
    );
    await client.query('COMMIT');

    for (const row of result.rows) {
      if (row.chat_id) {
        publishChatPushEvent({
          type: 'chat.metadata',
          chatId: row.chat_id,
          metadata: { turnId: row.id, turnStatus: 'interrupted' },
        });
      }
    }

    return result.rows.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      // Best-effort: the connection may already be unusable. The original error is what matters.
    });
    throw err;
  } finally {
    client.release();
  }
}
