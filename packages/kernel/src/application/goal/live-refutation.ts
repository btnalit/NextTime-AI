/**
 * application/goal/live-refutation (RS3, I-G20): the one join by which a query that reads a goal's
 * outcome as "this worked" goes through the refutation in force — `<alias>.id is not null` then
 * says the requester has said since that the goal was not achieved. The unique index
 * `goal_refutations_live_uidx` holds it to one row a goal, so it never multiplies the goal's row.
 *
 * Imports nothing on purpose: `application/goal` imports `application/task`, whose statistics read
 * goal outcomes too, so this must be a file both may import.
 *
 * `goal` and `alias` are SQL aliases the calling query names — never a caller's value.
 */
export function liveRefutationJoinSql(goal: string, alias: string): string {
  return `left join goal_refutations ${alias}
         on ${alias}.workspace_id = ${goal}.workspace_id and ${alias}.goal_run_id = ${goal}.id
        and ${alias}.withdrawn_at is null`;
}
