import { shownFreeTextIn } from '../../governance/redaction/index.js';

/**
 * application/task/as-read (legacy 192): what a Worker reported, as a read shows it. The stored
 * report is never rewritten for this — a goal step's bindings, a continuation and an evaluation
 * case's assertions work on it as reported — so every read that shows it to a person, or to an agent
 * other than the one working on from it, goes through here: `get_task`, `list_tasks`,
 * `invoke_worker`'s answer, a goal step's `output`, an evaluation trial's `result`, the summary a
 * chat's task line and the entry agent's next context carry (`linkage/task-consumer.ts`), what a
 * goal's reviewer and planner are given of its steps (`goal/review.ts`, `goal/planner.ts`,
 * legacy 1173).
 *
 * The rule is the one a Task's `input` reads with (`handlers.ts` `toWireTask`): a report fills
 * fields, so every value under a secret-named one is masked whatever it looks like, on top of the
 * rules it was scrubbed with when it was written (`worker-result-handler.ts` `scrubReport`: the value
 * rule, and JSON text by its field names, legacy 1172).
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Any part of a report that fills fields: a step's `output`, a refused one. */
export function reportedAsRead(value: unknown): unknown {
  return shownFreeTextIn(value, { secretFields: true });
}

/** `tasks.result` as read. The proposal half reads as the drafts it became do: a draft's field
 *  names are declarations (a `params_schema`'s `properties.password`), not values
 *  (`governance/redaction/credential-review.ts`). */
export function taskResultAsRead(result: unknown): unknown {
  if (!isRecord(result)) return reportedAsRead(result);
  const { proposedSkill, proposedOperations, ...report } = result;
  return {
    ...(reportedAsRead(report) as Record<string, unknown>),
    ...(proposedSkill !== undefined ? { proposedSkill: shownFreeTextIn(proposedSkill) } : {}),
    ...(proposedOperations !== undefined
      ? { proposedOperations: shownFreeTextIn(proposedOperations) }
      : {}),
  };
}
