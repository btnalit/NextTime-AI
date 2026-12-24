import type { PoolClient } from 'pg';
import { adminAgentTurnSql } from '../../substrate/epistemic/index.js';

/**
 * application/host-bridge/turn-attribution: the single "which Turn does this happen to belong
 * to" rule, extracted out of `egress-observations.ts` (S1.10) so `governance/llm-usage/service.ts`
 * (S1.7's `turn_id` gap; docs/development-tasks.md S1.7 补注, 2026-09) can reuse the exact same
 * rule instead of inventing a second one — the task brief for that gap is explicit: "reuse this
 * rule, do not invent a second one".
 *
 * The rule: the principal's Turn that had begun last when the thing happened (`at`), if it is still
 * running, or had ended no more than `recentTurnWindowMinutes` before; else nothing. A person's agent
 * runs one Turn at a time (core 0072), so the last one begun is the only one that can be running, and
 * what is happening now — a call that omits `at` — belongs to the running Turn if there is one.
 *
 * `at` is the record's own time, not when its report arrived (legacy 1180). llm-proxy and egress-proxy
 * send theirs in batches, seconds later, and a queued Turn starts within a second of the end of the
 * one before it, usually in another Chat: attributed on arrival, the last model call of one
 * conversation would count as the next one's, and the hosts it reached be shown there.
 *
 * A Turn begins at `started_at`, not when its message was sent. One that is queued, or ended in the
 * queue, has none and is never the answer: it did nothing. `at` is in whole milliseconds and
 * `started_at` is not, so a Turn that began within `at`'s millisecond counts as begun.
 *
 * `findAttributableTurn` takes an already-resolved `principalId` (egress-observations.ts's own
 * call site parses one straight out of its `entry:<workspaceId>:<principalId>` sourceId).
 * `findAttributableTurnForSession` is the other shape a caller can start from: `llm-usage`'s usage
 * reports only ever carry a `sessionId` (design doc §9.2 `sessions`: `principal_id` is the column
 * that answers "whose Turn is this" — `on_behalf_of` is the I13 Handle-scoping anchor, a different
 * question), so this second function does the one extra `sessions` lookup and then delegates.
 *
 * Cross-module table access (same assumption egress-observations.ts's own doc comment already
 * makes and documents for `activities`): `sessions` is owned by `core`/identity, not
 * `application/host-bridge` — this file reads it directly with parameterized SQL rather than
 * adding a new `substrate`/`core` service method, matching the existing precedent.
 */

/** Default recency window (design doc S1.10 gap note default; docs/development-tasks.md S1.7
 *  补注 reuses the same default for `llm_usage.turn_id`). */
export const DEFAULT_RECENT_TURN_WINDOW_MINUTES = 5;

export interface AttributableTurn {
  readonly id: string;
  /** `true` when this was the principal's currently `running` Turn; `false` when it was the
   *  one that had just ended. */
  readonly wasRunning: boolean;
}

export interface FindAttributableTurnInput {
  readonly workspaceId: string;
  readonly principalId: string;
  /** When what is being attributed happened (module doc comment); omitted: it is happening now. */
  readonly at?: Date;
  /** See `DEFAULT_RECENT_TURN_WINDOW_MINUTES`. */
  readonly recentTurnWindowMinutes?: number;
  /**
   * S11 AA4c: which agent's Turns. Omitted: the entry agent's — every Turn but one an admin agent
   * runs (`metadata.sessionKind = 'admin_agent'`, written when the Turn starts, core 0052). An
   * admin session: only the Turns run under it (`metadata.sessionId`). A person can have both
   * running at once in a trial workspace; what each does is never attributed to the other's.
   */
  readonly adminSessionId?: string;
  /**
   * S11 AA4c-2: the admin agent's Turns under any of its sessions here — for what names the person's
   * admin agent but not its session: its container's egress (`admin:<workspaceId>:<principalId>`,
   * worker-supervisor `resident-kind.ts`). A person has one live admin session per trial workspace,
   * so this is its Turns, or a just-ended one's. Ignored when `adminSessionId` is set.
   */
  readonly agentKind?: 'admin_agent';
}

/**
 * Finds the Turn to attribute an observation/report to (module doc comment). Returns `undefined`
 * when there is none — callers decide for themselves whether that means "drop"
 * (egress-observations.ts) or "record with `turn_id = null`" (governance/llm-usage), never a thrown
 * error; this function's job is only to answer the attribution question, not to decide what "no
 * answer" means for a given caller.
 */
export async function findAttributableTurn(
  client: PoolClient,
  input: FindAttributableTurnInput,
): Promise<AttributableTurn | undefined> {
  const {
    workspaceId,
    principalId,
    at,
    recentTurnWindowMinutes = DEFAULT_RECENT_TURN_WINDOW_MINUTES,
  } = input;
  const adminSessionId = input.adminSessionId ?? null;
  const admin = adminSessionId !== null || input.agentKind === 'admin_agent';

  const result = await client.query<{ id: string; running: boolean; recent: boolean }>(
    `select a.id, a.status = 'running' as running,
            coalesce(a.ended_at, a.started_at)
              > coalesce($3::timestamptz, now()) - $4::double precision * interval '1 minute' as recent
     from activities a
     where a.workspace_id = $1 and a.started_by = $2 and a.kind = 'agent_turn'
       and a.started_at is not null
       and ($3::timestamptz is null or a.started_at < $3::timestamptz + interval '1 millisecond')
       and ${adminAgentTurnSql('a')} = $5
       and ($6::text is null or a.metadata ->> 'sessionId' = $6::text)
     order by a.started_at desc, a.id desc
     limit 1`,
    [
      workspaceId,
      principalId,
      at?.toISOString() ?? null,
      recentTurnWindowMinutes,
      admin,
      adminSessionId,
    ],
  );
  const turn = result.rows[0];
  if (turn === undefined || !(turn.running || turn.recent)) return undefined;
  return { id: turn.id, wasRunning: turn.running };
}

export interface FindAttributableTurnForSessionInput {
  readonly workspaceId: string;
  readonly sessionId: string;
  /** See {@link FindAttributableTurnInput.at}. */
  readonly at?: Date;
  readonly recentTurnWindowMinutes?: number;
}

/**
 * `sessionId` → `sessions.principal_id` → `findAttributableTurn`. Returns `undefined` both when
 * `sessionId` does not resolve to a session in this workspace (e.g. it was deleted, or belongs to
 * a different workspace than claimed — RLS plus the explicit `workspace_id = $1` bind below both
 * guard against the latter) and when `findAttributableTurn` itself finds nothing — the caller
 * cannot distinguish these, and (per this module's contract above) does not need to: either way
 * there is no Turn to attribute to.
 */
export async function findAttributableTurnForSession(
  client: PoolClient,
  input: FindAttributableTurnForSessionInput,
): Promise<AttributableTurn | undefined> {
  const { workspaceId, sessionId, at, recentTurnWindowMinutes } = input;

  const session = await client.query<{ principal_id: string; kind: string }>(
    'select principal_id, kind from sessions where workspace_id = $1 and id = $2',
    [workspaceId, sessionId],
  );
  const principalId = session.rows[0]?.principal_id;
  if (!principalId) return undefined;
  // S11 AA4c: an admin agent's model calls belong to the Turns of its own session only.
  const adminSessionId = session.rows[0]?.kind === 'admin_agent' ? sessionId : undefined;

  // RLS: `activities_visibility` (migrations/core/0003_chat.sql) restricts visible `activities`
  // rows to Chats the transaction's `app.principal_id` owns (or that are workspace-visible) — a
  // real restriction, unlike `sessions`'/`llm_usage`'s workspace-only policies above/in the
  // caller. `client` here may have been opened (`withWorkspace`) under a *different* principalId
  // than the one this function just resolved — `interfaces/http/internal/llm-usage.ts` opens one
  // transaction per report *batch* (which can span several sessions/principals in one workspace),
  // using the batch's first record's `sessionId` as an inert placeholder (see that file's own doc
  // comment) rather than any one record's real principal. `set_config(..., true)` is transaction-
  // scoped (same mechanism `adapters/db/pool.ts`'s `withWorkspace` itself uses, see its own doc
  // comment) — re-pointing it here to the principal actually resolved makes `findAttributableTurn`
  // below see what *that* principal can see, and is safe to call repeatedly (once per session
  // resolved) within one transaction: nothing else this module's callers write in the same
  // transaction (`llm_usage`, `outbox`) has a principal-scoped RLS predicate for this to disturb.
  await client.query("select set_config('app.principal_id', $1, true)", [principalId]);

  return findAttributableTurn(client, {
    workspaceId,
    principalId,
    ...(at === undefined ? {} : { at }),
    recentTurnWindowMinutes,
    ...(adminSessionId === undefined ? {} : { adminSessionId }),
  });
}
