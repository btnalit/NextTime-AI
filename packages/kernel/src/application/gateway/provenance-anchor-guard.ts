import { PLATFORM_SOURCE_KINDS } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { ForbiddenError } from './authorize.js';

/**
 * application/gateway/provenance-anchor-guard: the ownership half of the two provenance anchors a
 * caller can name on the graph write path (review 2026-10-02 R-02, maintainer decision D-03).
 *
 * A Fact's origin (`resolveFactOrigin`, substrate/epistemic/conflicts.ts) and its visibility
 * (`link_visible_to_caller`, migrations/core/0013) are both derived from the Activity it traces
 * to and the Sources observed on that Activity. Naming someone else's Activity therefore borrows
 * their origin — an `assert_fact` that supersedes their Fact without a Conflict (I5) and that
 * `explain` attributes to them — and observing a private Source on it hides every Fact of that
 * Activity from everyone. So the handlers that accept these anchors from a caller
 * (`submit_observations`'s `sourceId` and `activityId`, `assert_fact`/`supersede_fact`'s
 * `activityId`) require them to be the caller's own:
 *
 * - a Source's `owner_principal_id` is the caller (checked inline in `submit_observations`, which
 *   already reads the row for its 404);
 * - a caller-supplied Activity's `started_by` is the caller (`assertActivityStartedByCaller`);
 * - and that Activity observed no Source of the platform's own kinds (legacy 1127, same function):
 *   a gate's observe is an Activity the person who asked started, and a Fact written on it would
 *   carry the gate's word — as `submit_observations` refuses such a Source itself;
 * - nor is it a Turn, on which the platform goes on recording (an attachment read later in it).
 *
 * Both derivations are read each time from what the Activity has observed, so a Source added after
 * a Fact was written on it would change that Fact's origin and who sees it. `submit_observations`
 * therefore adds none to an Activity that carries Facts ({@link assertObservingKeepsFacts}). Two
 * calls naming one Activity take turns on its row, so neither misses what the other wrote.
 *
 * "The caller" is the handler's `principalId`: the human Principal on the human channel and the
 * Handle's `obo` on the handle channel (dispatch.ts's `callerContext`, I13) — so an agent acting
 * for a person may use that person's Sources and Activities, and nobody else's. The check lives in
 * the handlers only, not in RLS: kernel-internal flows legitimately pair a Source of one owner with
 * an Activity of another (gatekeeper observe/apply, worker_result / worker_session) and never go
 * through these handlers. Refusals are a plain `ForbiddenError` (403 `forbidden` on HTTP and WS).
 */

/** A Turn's Activity (`application/chat`). */
const TURN_ACTIVITY_KIND = 'agent_turn';

/** Refuses a caller-supplied `activityId` unless the caller started that Activity, it is no Turn
 *  and it recorded nothing of the platform's own (`PLATFORM_SOURCE_KINDS`). One message for "no
 *  such Activity", "one RLS hides from you" (a private chat's turn) and "someone else's", so the
 *  refusal does not reveal whether a hidden Activity exists. A `started_by` of `null` (a system
 *  Activity) is never the caller's. */
export async function assertActivityStartedByCaller(
  client: PoolClient,
  workspaceId: string,
  capability: string,
  principalId: string,
  activityId: string,
): Promise<void> {
  const result = await client.query<{
    started_by: string | null;
    kind: string;
    platform_source_kind: string | null;
  }>(
    `select a.started_by, a.kind,
            (select min(s.kind)
               from observations o
               join sources s on s.workspace_id = o.workspace_id and s.id = o.source_id
              where o.workspace_id = a.workspace_id and o.activity_id = a.id
                and s.kind = any($3::text[])) as platform_source_kind
       from activities a
      where a.workspace_id = $1 and a.id = $2
        for no key update of a`,
    [workspaceId, activityId, PLATFORM_SOURCE_KINDS],
  );
  const activity = result.rows[0];
  if (activity?.started_by !== principalId) {
    throw new ForbiddenError(
      `${capability}: activityId ${activityId} is not an Activity the caller started — a caller-supplied activityId must name one started by the calling principal (for a Handle, the principal it acts for); omit it to have this call start its own`,
    );
  }
  if (activity.kind === TURN_ACTIVITY_KIND) {
    throw new ForbiddenError(
      `${capability}: activityId ${activityId} is a Turn, which the platform records on — what is written on it could come to read as another Source's word; omit it to have this call start its own`,
    );
  }
  if (activity.platform_source_kind) {
    throw new ForbiddenError(
      `${capability}: activityId ${activityId} is an Activity in which the platform recorded a "${activity.platform_source_kind}" Source — what is written on it would read as that Source's word, not the caller's; omit it to have this call start its own`,
    );
  }
}

/** Refuses to observe `sourceId` on an Activity that already carries Facts and has not observed it:
 *  their origin and visibility would change after the fact. A collector that submits one run in
 *  several calls names the same Source on the same Activity, and passes. */
export async function assertObservingKeepsFacts(
  client: PoolClient,
  workspaceId: string,
  capability: string,
  activityId: string,
  sourceId: string,
): Promise<void> {
  const result = await client.query<{ changes_facts: boolean }>(
    `select not exists (select 1 from observations o
                         where o.workspace_id = $1 and o.activity_id = $2 and o.source_id = $3)
            and exists (select 1 from links l
                         where l.workspace_id = $1 and l.activity_id = $2) as changes_facts`,
    [workspaceId, activityId, sourceId],
  );
  if (result.rows[0]?.changes_facts) {
    throw new ForbiddenError(
      `${capability}: Facts were already written on activityId ${activityId} before it observed Source ${sourceId} — observing it now would change where they come from; omit activityId to have this call start its own`,
    );
  }
}
