/**
 * application/trigger/errors (C-006 TR2): why an operation on a scheduled task (Trigger) is refused,
 * one class with the code each transport carries (`interfaces/http/capability-route.ts`,
 * `interfaces/ws/rpc.ts`). The codes are the TR1 contract's (`capabilities.ts`, the trigger rows):
 *
 *   - `not_found` (404): no Trigger of that id the caller may read — one they may not read is
 *     answered exactly like an unknown id, so a refusal never tells someone it exists.
 *   - `forbidden` (403): one they may read but may not change this way.
 *   - `invalid_params` (400): what was written cannot be a Trigger's (`details.problems`, each
 *     `<place>: <why>`, as a goal plan's problems are).
 *   - `illegal_transition` (409): its state does not allow this now (the console reloads).
 *   - `trigger_changed` (409): a change made on a revision that is no longer the one in force
 *     (`details.revision`, the one in force now).
 *   - `active_trigger_limit`, `daily_cost_cap_unset`, `triggers_disabled` (409): making it active is
 *     refused by a limit the platform or the workspace sets (`details.limit` / `details.active`
 *     for the first).
 *   - `no_read_only_worker` (409, TR3b): a `prompt` action, and the workspace has no published
 *     read-only Worker to carry it (`read-only-worker.ts`) — a workspace owner installs one.
 *   - `trigger_proposal_pending` (409, TR3c): `propose_trigger` on a Trigger that already has a
 *     proposal waiting for its person (`proposals.ts`).
 *
 * The Procedure checks a `procedure` action goes through are `propose_goal`'s and refuse as theirs
 * do (`GoalPlanValidationError`, `TextCarriesCredentialsError`, `RedactedTextSubmittedError`).
 */

export type TriggerErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'invalid_params'
  | 'illegal_transition'
  | 'trigger_changed'
  | 'active_trigger_limit'
  | 'daily_cost_cap_unset'
  | 'triggers_disabled'
  | 'no_read_only_worker'
  | 'trigger_proposal_pending';

const STATUS_OF: Readonly<Record<TriggerErrorCode, 400 | 403 | 404 | 409>> = {
  not_found: 404,
  forbidden: 403,
  invalid_params: 400,
  illegal_transition: 409,
  trigger_changed: 409,
  active_trigger_limit: 409,
  daily_cost_cap_unset: 409,
  triggers_disabled: 409,
  no_read_only_worker: 409,
  trigger_proposal_pending: 409,
};

export class TriggerError extends Error {
  readonly code: TriggerErrorCode;
  readonly status: 400 | 403 | 404 | 409;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  constructor(
    code: TriggerErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'TriggerError';
    this.code = code;
    this.status = STATUS_OF[code];
    this.details = details;
  }
}

/** One the caller cannot read: the answer an unknown id gets. */
export function triggerNotFound(triggerId: string): TriggerError {
  return new TriggerError('not_found', `scheduled task ${triggerId} not found`);
}
