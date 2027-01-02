import {
  type GoalBudget,
  type GoalFromProcedure,
  type Role,
  TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  type TriggerActionParams,
  type TriggerDefinitionParams,
  type TriggerSchedule,
  type TriggerWire,
  roleSatisfiesMinRole,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { refuseCredentialText, refuseRedactedText } from '../../governance/redaction/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { CHAT_TITLE_MAX_CHARS, newChat, normalizeChatTitle } from '../chat/index.js';
import {
  GoalPlanValidationError,
  planFromProcedure,
  planShape,
  refusePlanCredentials,
  refuseProcedureParameters,
  validatePlan,
} from '../goal/index.js';
import { type PlatformSettings, readPlatformSettings } from '../platform/index.js';
import { resolveQuotas } from '../task/index.js';
import { TriggerError, triggerNotFound } from './errors.js';
import {
  type ReadOnlyWorkerRef,
  isReadOnlyWorkerNow,
  pinReadOnlyWorker,
  promptPlan,
} from './read-only-worker.js';
import { nextRunTimes } from './schedule.js';
import {
  type StoredTriggerAction,
  type TriggerDefinition,
  type TriggerRow,
  countActiveTriggers,
  decideProposal,
  insertConfirmedRevision,
  lockTrigger,
  nextRevisionNumber,
  readRevision,
  readWaitingProposal,
} from './store.js';
import { assertScheduleAllowed, toWireTrigger, triggerVisibleTo } from './views.js';

/**
 * application/trigger/service (C-006 TR2; docs/console-backend-followup-design-2026-12-03.md §5):
 * a person's changes to their scheduled tasks (Triggers) — create, revise, pause (and a workspace
 * owner's hold), lift the hold, resume, delete — each in the dispatch transaction, with its audit
 * row (`trigger.<change>`). Every one is the human channel's (I-T1); the gateway passes the
 * authenticated person, role included.
 *
 * Who may (the TR1 contract): making one active or changing what it does — creating, revising,
 * resuming — is its creator's alone, a `procedure` one as builder or above (D2), a `prompt` one as
 * a member or above (the capabilities' own role); stopping it —
 * pausing, deleting — its creator's or a workspace owner's. An owner's pause of someone else's
 * holds it, as a goal's does (§5.6): its creator cannot resume it until an owner lifts the hold,
 * which leaves it paused. One the person may not read is not found, like an unknown id.
 *
 * Making one active — creating it, resuming it — is checked as if it were made now, in this
 * order: the person's role for its action (403), scheduled tasks turned on for the platform (409
 * `triggers_disabled`), the schedule (400), the Procedure, its parameters and the plan they make,
 * as `propose_goal`'s `fromProcedure` checks them — the pinned version still published (400) — or
 * a `prompt` one's budget (the platform's `triggerPromptBudget` when it names none, never above it
 * field by field: 400), its read-only Worker (`read-only-worker.ts`: pinned on each revision
 * written, 409 `no_read_only_worker` when the workspace has none; on resume the pinned version
 * still one, 400) and the one-step plan they make; then the
 * workspace's daily cost cap set (409 `daily_cost_cap_unset`, I-T8), and the person's active
 * Triggers under the platform's limit (409 `active_trigger_limit`), counted under a lock so two
 * activations at once cannot both take the last place. A revision is checked whole the same way,
 * the activation limits aside (it makes nothing active); scheduled tasks turned off refuse one of
 * an active Trigger only.
 *
 * TR2 stores when a Trigger next fires (`next_run_at`); firing it — the timer, the runs, missed
 * times and overlap — is TR3's, as is the platform's own pausing. A `prompt` action is TR3b's: a
 * sentence handed to the workspace's read-only Worker as a one-step, read-only GoalRun (§5.4).
 * An entry agent's proposals, and their person's confirming or turning one down, are TR3c's
 * (`proposals.ts`, which checks with the helpers exported here); revising or deleting a Trigger
 * expires the proposal waiting beside it first.
 */

export interface TriggerActor {
  readonly principalId: string;
  readonly role: Role;
}

export interface TriggerChangeResult {
  readonly trigger: TriggerWire;
  /** `false`: the Trigger already was as asked — nothing written, no audit row. */
  readonly changed: boolean;
}

export interface TriggerWriteOptions {
  /** The instant the change is made at (tests pass one); now when absent. */
  readonly now?: Date;
  /** The models a step's WorkerSpec may set (`validatePlan`'s); unchecked when absent. */
  readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
}

/** What `update_trigger` changes: each field given replaces the revision in force's, whole. */
export interface TriggerChange {
  readonly name?: string;
  readonly schedule?: TriggerSchedule;
  readonly action?: TriggerActionParams;
  readonly readOnly?: boolean;
  readonly budget?: TriggerDefinitionParams['budget'];
  readonly pauseAfterFailures?: number;
}

// -------------------------------------------------------------------------------------------
// Checks
// -------------------------------------------------------------------------------------------

/** The text the call writes carries no credential and no `[redacted]` mark copied from a read. */
export function refuseCredentials(
  name: string | undefined,
  action: TriggerActionParams | undefined,
): void {
  if (name !== undefined) {
    refuseRedactedText('name', name);
    refuseCredentialText('name', name);
  }
  if (action?.kind === 'procedure') refuseProcedureParameters(action.parameters, 'action');
  if (action?.kind === 'prompt') {
    refuseRedactedText('action.text', action.text);
    refuseCredentialText('action.text', action.text);
  }
}

/** A `procedure` action needs the builder role or above; a `prompt` one, the member role the
 *  capabilities themselves ask for. */
export function assertRoleFor(actor: TriggerActor, action: { readonly kind: string }): void {
  if (action.kind === 'procedure' && !roleSatisfiesMinRole(actor.role, 'builder')) {
    throw new TriggerError(
      'forbidden',
      'a scheduled task that runs a Procedure needs the builder role or above',
    );
  }
}

export async function platformSettings(client: PoolClient): Promise<PlatformSettings> {
  return (await readPlatformSettings(client)).settings;
}

export function assertTriggersEnabled(settings: PlatformSettings): void {
  if (!settings.triggersEnabled) {
    throw new TriggerError(
      'triggers_disabled',
      'scheduled tasks are turned off for this platform; a platform administrator turns them on',
    );
  }
}

/**
 * A `prompt` revision's budget for each run (§5.4 "预算不用人填"): the one it names, else the
 * platform's `triggerPromptBudget` — which it may lower, never raise, field by field (400
 * `invalid_params`, each field over named). Checked whenever the revision is written or made active
 * again, so a ceiling an administrator lowered holds the next change and the next resume; the runs
 * of a Trigger already active keep theirs.
 */
export function promptBudget(given: GoalBudget | undefined, ceiling: GoalBudget): GoalBudget {
  if (given === undefined) return { ...ceiling };
  const over = (Object.keys(ceiling) as (keyof GoalBudget)[]).filter(
    (field) => given[field] > ceiling[field],
  );
  if (over.length > 0) {
    throw new GoalPlanValidationError(
      over.map(
        (field) =>
          `budget.${field}: at most ${ceiling[field]} for a scheduled task that hands a sentence to the read-only Worker (the platform's ceiling)`,
      ),
    );
  }
  return { ...given };
}

/** What a stored `prompt` action pins (`null`: none — a `procedure` one, or a `prompt` row with no
 *  Worker, which goal/0021 allows and nothing writes). */
export function promptPin(action: StoredTriggerAction): ReadOnlyWorkerRef | null {
  if (action.kind !== 'prompt' || action.workerDefinitionId === null) return null;
  if (action.workerVersion === null) return null;
  return { definitionId: action.workerDefinitionId, version: action.workerVersion };
}

/**
 * The `prompt` action as a run would start it: the read-only Worker pinned — the one `current`
 * pins while it still is one, else as `pinReadOnlyWorker` picks (409 `no_read_only_worker`: none)
 * — and the one-step plan it and the sentence make held to everything a written plan is.
 */
export async function resolvePromptAction(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  text: string,
  current: ReadOnlyWorkerRef | null,
  options: TriggerWriteOptions,
): Promise<StoredTriggerAction> {
  const worker = await pinReadOnlyWorker(client, workspaceId, requester, current);
  await validatePlan(client, workspaceId, promptPlan(text, worker), requester, {
    ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
  });
  return {
    kind: 'prompt',
    text,
    workerDefinitionId: worker.definitionId,
    workerVersion: worker.version,
  };
}

/**
 * The Procedure action as a run would start it: the version it names (else the latest published
 * one) expanded with its parameters, the plan that makes held to everything a written plan is —
 * `propose_goal`'s `fromProcedure` checks, with each problem placed under `action`. `readOnly`: its
 * runs only observe, which a plan's checks are judged by (RS2, `validatePlan`) — and a Procedure
 * with an operation step cannot be one's (GO19b-3).
 */
export async function resolveProcedureAction(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  action: GoalFromProcedure,
  options: TriggerWriteOptions & { readonly readOnly: boolean },
): Promise<StoredTriggerAction> {
  const made = await planFromProcedure(
    client,
    workspaceId,
    {
      procedureId: action.procedureId,
      ...(action.version !== undefined ? { version: action.version } : {}),
      ...(action.parameters !== undefined ? { parameters: action.parameters } : {}),
    },
    'action',
  );
  refusePlanCredentials(planShape(made.plan));
  await validatePlan(client, workspaceId, made.plan, requester, {
    ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
    readOnly: options.readOnly,
    fromProcedure: true,
  });
  return {
    kind: 'procedure',
    procedureId: made.source.procedureId,
    version: made.source.version,
    parameters: made.source.parameters,
  };
}

/** A stored action checked again, as if it were written now: a `procedure` one's pinned version. */
function pinnedActionParams(action: StoredTriggerAction): TriggerActionParams {
  if (action.kind === 'prompt') return { kind: 'prompt', text: action.text };
  return {
    kind: 'procedure',
    procedureId: action.procedureId,
    version: action.version,
    // Stored as given, once checked as plain JSON (`GoalFromProcedureSchema`).
    ...(action.parameters !== null
      ? { parameters: { ...action.parameters } as GoalFromProcedure['parameters'] }
      : {}),
  };
}

/**
 * A stored revision's action checked again as if it were written now, the version it pinned kept
 * (I-T4: what the person confirmed) — what resuming (`resume_trigger`) and confirming a proposal
 * (`confirm_trigger`) check: a `procedure` one's pinned version still published and the plan it
 * makes still one; a `prompt` one's budget within the platform's ceiling now (400) and its pinned
 * Worker still a read-only one the requester may use (400, `remedy` saying what to do instead),
 * the one-step plan it makes still one.
 */
export async function recheckStoredAction(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  revision: Pick<TriggerDefinition, 'action' | 'budget' | 'readOnly'>,
  settings: PlatformSettings,
  options: TriggerWriteOptions,
  remedy: string,
): Promise<void> {
  const pinned = pinnedActionParams(revision.action);
  if (pinned.kind === 'procedure') {
    await resolveProcedureAction(client, workspaceId, requester, pinned, {
      ...options,
      readOnly: revision.readOnly,
    });
    return;
  }
  promptBudget(revision.budget, settings.triggerPromptBudget);
  const pin = promptPin(revision.action);
  if (pin === null || !(await isReadOnlyWorkerNow(client, workspaceId, requester, pin))) {
    throw new GoalPlanValidationError([
      `action: the read-only Worker this scheduled task pinned${pin ? ` (${pin.definitionId}@${pin.version})` : ''} is not one this workspace has published now; ${remedy}`,
    ]);
  }
  await validatePlan(client, workspaceId, promptPlan(pinned.text, pin), requester, {
    ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
  });
}

export async function assertDailyCostCap(client: PoolClient, workspaceId: string): Promise<void> {
  const quotas = await resolveQuotas(client, workspaceId);
  if (quotas.dailyCostBudgetUsd === null) {
    throw new TriggerError(
      'daily_cost_cap_unset',
      'this workspace has no daily cost cap; a workspace owner sets one before a scheduled task can run',
    );
  }
}

/** The person's activations, one at a time: the count and the activation it allows are one step. */
export async function assertBelowActiveLimit(
  client: PoolClient,
  workspaceId: string,
  createdBy: string,
  settings: PlatformSettings,
): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [
    `trigger-activations:${workspaceId}:${createdBy}`,
  ]);
  const active = await countActiveTriggers(client, workspaceId, createdBy);
  const limit = settings.triggerActiveLimitPerPerson;
  if (active >= limit) {
    throw new TriggerError(
      'active_trigger_limit',
      `you already have ${active} active scheduled task(s), as many as the platform allows each person (${limit}); pause or delete one first`,
      { limit, active },
    );
  }
}

export function firstRunAfter(schedule: TriggerSchedule, now: Date): Date {
  const [next] = nextRunTimes(schedule, now, 1);
  // `assertScheduleAllowed` refused a schedule with no time left; this is its other side.
  if (!next) {
    throw new TriggerError('invalid_params', 'the schedule has no time left to run', {
      problems: ['schedule: no time left to run'],
    });
  }
  return next;
}

/** The Trigger `actor` acts on, locked — not found unless they may read it. */
export async function lockVisible(
  client: PoolClient,
  workspaceId: string,
  actor: TriggerActor,
  triggerId: string,
): Promise<TriggerRow> {
  const trigger = await lockTrigger(client, workspaceId, triggerId);
  const viewer = {
    principalId: actor.principalId,
    seesEveryTrigger: roleSatisfiesMinRole(actor.role, 'operator'),
  };
  if (!trigger || !triggerVisibleTo(viewer, trigger)) throw triggerNotFound(triggerId);
  return trigger;
}

export function assertCreator(actor: TriggerActor, trigger: TriggerRow, doing: string): void {
  if (trigger.createdBy !== actor.principalId) {
    throw new TriggerError('forbidden', `only its creator ${doing} a scheduled task`);
  }
}

function assertCreatorOrOwner(actor: TriggerActor, trigger: TriggerRow, doing: string): void {
  if (trigger.createdBy !== actor.principalId && actor.role !== 'owner') {
    throw new TriggerError(
      'forbidden',
      `only its creator or a workspace owner ${doing} a scheduled task`,
    );
  }
}

export function illegal(trigger: TriggerRow, doing: string): TriggerError {
  return new TriggerError(
    'illegal_transition',
    `scheduled task ${trigger.id} is ${trigger.status}; it cannot be ${doing}`,
  );
}

export async function recordChange(
  client: PoolClient,
  workspaceId: string,
  actor: TriggerActor,
  change: string,
  triggerId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: actor.principalId,
    action: `trigger.${change}`,
    resourceType: 'trigger',
    resourceId: triggerId,
    payload,
  });
}

/**
 * TR3c: the proposal waiting beside `triggerId`, if any, marked expired because its person
 * changed the Trigger first (`because`) — its own audit row (`trigger.expire`), theirs.
 */
async function expireWaitingProposal(
  client: PoolClient,
  workspaceId: string,
  actor: TriggerActor,
  triggerId: string,
  because: 'revised' | 'deleted',
): Promise<void> {
  const waiting = await readWaitingProposal(client, workspaceId, triggerId);
  if (!waiting) return;
  await decideProposal(client, workspaceId, triggerId, waiting.revision, 'expired');
  await recordChange(client, workspaceId, actor, 'expire', triggerId, {
    revision: waiting.revision,
    reason: because,
  });
}

export async function answer(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  changed: boolean,
): Promise<TriggerChangeResult> {
  const trigger = await lockTrigger(client, workspaceId, triggerId);
  if (!trigger) throw triggerNotFound(triggerId);
  return { trigger: await toWireTrigger(client, workspaceId, trigger), changed };
}

// -------------------------------------------------------------------------------------------
// create_trigger
// -------------------------------------------------------------------------------------------

export interface CreateTriggerInput extends TriggerWriteOptions {
  readonly actor: TriggerActor;
  readonly definition: TriggerDefinitionParams;
}

export async function createTrigger(
  client: PoolClient,
  workspaceId: string,
  input: CreateTriggerInput,
): Promise<TriggerWire> {
  const { actor, definition } = input;
  const now = input.now ?? new Date();
  refuseCredentials(definition.name, definition.action);
  assertRoleFor(actor, definition.action);
  const settings = await platformSettings(client);
  assertTriggersEnabled(settings);
  assertScheduleAllowed(definition.schedule, now, settings.triggerMinIntervalMinutes);
  let action: StoredTriggerAction;
  let budget: GoalBudget;
  if (definition.action.kind === 'procedure') {
    if (definition.budget === undefined) {
      // The registry's schema already holds a procedure action to a budget (`checkTriggerDefinition`).
      throw new GoalPlanValidationError(['budget: a procedure trigger needs a budget']);
    }
    budget = { ...definition.budget };
    action = await resolveProcedureAction(
      client,
      workspaceId,
      actor.principalId,
      definition.action,
      { ...input, readOnly: definition.readOnly ?? false },
    );
  } else {
    budget = promptBudget(definition.budget, settings.triggerPromptBudget);
    action = await resolvePromptAction(
      client,
      workspaceId,
      actor.principalId,
      definition.action.text,
      null,
      input,
    );
  }
  await assertDailyCostCap(client, workspaceId);
  await assertBelowActiveLimit(client, workspaceId, actor.principalId, settings);

  const stored: TriggerDefinition = {
    name: definition.name,
    schedule: definition.schedule,
    action,
    // A prompt one only ever observes (§5.4; `trigger_revisions_prompt_read_only`).
    readOnly: action.kind === 'prompt' ? true : (definition.readOnly ?? false),
    budget,
    pauseAfterFailures: definition.pauseAfterFailures ?? TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  };
  // §5.8 "结果去向": its runs' goal cards and reports are written in a conversation of its
  // creator's, named after it.
  const chat = await newChat(client, workspaceId, actor.principalId, {
    title: normalizeChatTitle(definition.name, CHAT_TITLE_MAX_CHARS) ?? undefined,
  });
  const inserted = await client.query<{ id: string }>(
    `insert into triggers (workspace_id, created_by, status, revision, chat_id, next_run_at)
     values ($1, $2, 'active', 1, $3, $4)
     returning id`,
    [workspaceId, actor.principalId, chat.id, firstRunAfter(definition.schedule, now)],
  );
  const triggerId = inserted.rows[0]?.id;
  if (!triggerId) throw new Error('createTrigger: triggers INSERT ... RETURNING produced no row');
  await insertConfirmedRevision(client, workspaceId, triggerId, 1, stored);
  await recordChange(client, workspaceId, actor, 'create', triggerId, {
    resultingStatus: 'active',
    revision: 1,
    chatId: chat.id,
  });
  return (await answer(client, workspaceId, triggerId, true)).trigger;
}

// -------------------------------------------------------------------------------------------
// update_trigger
// -------------------------------------------------------------------------------------------

export interface UpdateTriggerInput extends TriggerWriteOptions {
  readonly actor: TriggerActor;
  readonly triggerId: string;
  /** The revision in force the change was made on. */
  readonly revision: number;
  readonly change: TriggerChange;
}

export async function updateTrigger(
  client: PoolClient,
  workspaceId: string,
  input: UpdateTriggerInput,
): Promise<TriggerWire> {
  const { actor, change } = input;
  const now = input.now ?? new Date();
  refuseCredentials(change.name, change.action);
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  assertCreator(actor, trigger, 'changes');
  if (trigger.status !== 'active' && trigger.status !== 'paused') {
    throw illegal(trigger, 'changed');
  }
  const inForce = trigger.revision;
  if (inForce !== input.revision) {
    throw new TriggerError(
      'trigger_changed',
      `scheduled task ${trigger.id} is at revision ${inForce} now, not ${input.revision}; read it again`,
      { revision: inForce },
    );
  }
  const current = await readRevision(client, workspaceId, trigger.id, inForce);
  if (!current) throw new Error(`updateTrigger: revision ${inForce} of ${trigger.id} not found`);

  const actionParams = change.action ?? pinnedActionParams(current.action);
  // A change from a prompt action to a procedure one names its budget in the same call: the
  // prompt one's was the platform's default, not one the person chose for a Procedure.
  if (
    change.action?.kind === 'procedure' &&
    current.action.kind === 'prompt' &&
    change.budget === undefined
  ) {
    throw new GoalPlanValidationError([
      'budget: a change to a procedure action names its budget in the same call',
    ]);
  }
  assertRoleFor(actor, actionParams);
  const settings = await platformSettings(client);
  if (trigger.status === 'active') assertTriggersEnabled(settings);
  const schedule = change.schedule ?? current.schedule;
  assertScheduleAllowed(schedule, now, settings.triggerMinIntervalMinutes);
  let action: StoredTriggerAction;
  let budget: GoalBudget;
  let readOnly: boolean;
  if (actionParams.kind === 'procedure') {
    budget = change.budget ? { ...change.budget } : current.budget;
    readOnly = change.readOnly ?? current.readOnly;
    action = await resolveProcedureAction(client, workspaceId, actor.principalId, actionParams, {
      ...input,
      readOnly,
    });
  } else {
    // `update_trigger`'s schema refuses `readOnly: false` given with a prompt action; this is the
    // same rule for one given alone, on a prompt Trigger.
    if (change.readOnly === false) {
      throw new GoalPlanValidationError(['readOnly: a prompt trigger is always read-only']);
    }
    readOnly = true;
    // A change to a prompt action from a procedure one takes the platform's budget unless it names
    // one; the Procedure's was chosen for the Procedure.
    budget = promptBudget(
      change.budget ?? (current.action.kind === 'prompt' ? current.budget : undefined),
      settings.triggerPromptBudget,
    );
    action = await resolvePromptAction(
      client,
      workspaceId,
      actor.principalId,
      actionParams.text,
      promptPin(current.action),
      input,
    );
  }
  const revised: TriggerDefinition = {
    name: change.name ?? current.name,
    schedule,
    action,
    readOnly,
    budget,
    pauseAfterFailures: change.pauseAfterFailures ?? current.pauseAfterFailures,
  };
  // TR3c: a proposal waiting beside it was written against the revision this replaces —
  // confirming it now would undo this change (goal/0024 refuses the revision until it is decided).
  await expireWaitingProposal(client, workspaceId, actor, trigger.id, 'revised');
  const revision = await nextRevisionNumber(client, workspaceId, trigger.id);
  await insertConfirmedRevision(client, workspaceId, trigger.id, revision, revised);
  // Failures in a row are counted under the revision in force (`fire.ts`'s `failureStreak`): the
  // new one has none yet.
  await client.query(
    `update triggers
        set revision = $3, updated_at = now(), consecutive_failures = 0,
            next_run_at = case when status = 'active' then $4::timestamptz else null end
      where workspace_id = $1 and id = $2`,
    [
      workspaceId,
      trigger.id,
      revision,
      trigger.status === 'active' ? firstRunAfter(schedule, now) : null,
    ],
  );
  await recordChange(client, workspaceId, actor, 'revise', trigger.id, {
    resultingStatus: trigger.status,
    revision,
    basedOnRevision: inForce,
    fields: Object.keys(change).sort(),
  });
  return (await answer(client, workspaceId, trigger.id, true)).trigger;
}

// -------------------------------------------------------------------------------------------
// pause_trigger / release_trigger_hold
// -------------------------------------------------------------------------------------------

export interface TriggerOperationInput {
  readonly actor: TriggerActor;
  readonly triggerId: string;
}

/**
 * An active Trigger becomes paused (`requested`, by the caller — with an owner's authority when
 * the caller is a workspace owner who did not create it: a hold). A paused one an owner who did
 * not create it pauses is held from then on, whatever paused it, its reason kept. Any other pause
 * changes nothing.
 */
export async function pauseTrigger(
  client: PoolClient,
  workspaceId: string,
  input: TriggerOperationInput,
): Promise<TriggerChangeResult> {
  const { actor } = input;
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  assertCreatorOrOwner(actor, trigger, 'pauses');
  const authority = trigger.createdBy === actor.principalId ? 'creator' : 'owner';
  if (trigger.status === 'active') {
    await client.query(
      `update triggers
          set status = 'paused', pause_reason = 'requested', paused_by = $3,
              paused_by_authority = $4, next_run_at = null, updated_at = now()
        where workspace_id = $1 and id = $2`,
      [workspaceId, trigger.id, actor.principalId, authority],
    );
    await recordChange(client, workspaceId, actor, 'pause', trigger.id, {
      resultingStatus: 'paused',
      pauseReason: 'requested',
      pausedByAuthority: authority,
    });
    return answer(client, workspaceId, trigger.id, true);
  }
  if (trigger.status !== 'paused') throw illegal(trigger, 'paused');
  if (authority === 'owner' && trigger.pausedByAuthority !== 'owner') {
    await client.query(
      `update triggers
          set paused_by = $3, paused_by_authority = 'owner', updated_at = now()
        where workspace_id = $1 and id = $2`,
      [workspaceId, trigger.id, actor.principalId],
    );
    await recordChange(client, workspaceId, actor, 'hold', trigger.id, {
      resultingStatus: 'paused',
      pauseReason: trigger.pauseReason,
      pausedByAuthority: 'owner',
      previouslyPausedBy: trigger.pausedBy,
    });
    return answer(client, workspaceId, trigger.id, true);
  }
  return answer(client, workspaceId, trigger.id, false);
}

/** A workspace owner lifts the hold: still paused, for its creator (I-T1); nobody's pause now. */
export async function releaseTriggerHold(
  client: PoolClient,
  workspaceId: string,
  input: TriggerOperationInput,
): Promise<TriggerChangeResult> {
  const { actor } = input;
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  if (actor.role !== 'owner') {
    throw new TriggerError('forbidden', 'only a workspace owner lifts a hold on a scheduled task');
  }
  if (trigger.status !== 'paused' || trigger.pausedByAuthority !== 'owner') {
    return answer(client, workspaceId, trigger.id, false);
  }
  await client.query(
    `update triggers
        set paused_by = null, paused_by_authority = null, updated_at = now()
      where workspace_id = $1 and id = $2`,
    [workspaceId, trigger.id],
  );
  await recordChange(client, workspaceId, actor, 'release_hold', trigger.id, {
    resultingStatus: 'paused',
    pauseReason: trigger.pauseReason,
    heldBy: trigger.pausedBy,
  });
  return answer(client, workspaceId, trigger.id, true);
}

// -------------------------------------------------------------------------------------------
// resume_trigger
// -------------------------------------------------------------------------------------------

/** Its creator makes a paused Trigger active again from its next time — checked as if it were
 *  made now (the module comment). Already active: changes nothing. */
export async function resumeTrigger(
  client: PoolClient,
  workspaceId: string,
  input: TriggerOperationInput & TriggerWriteOptions,
): Promise<TriggerChangeResult> {
  const { actor } = input;
  const now = input.now ?? new Date();
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  assertCreator(actor, trigger, 'resumes');
  if (trigger.status === 'active') return answer(client, workspaceId, trigger.id, false);
  if (trigger.status !== 'paused') throw illegal(trigger, 'resumed');
  if (trigger.pausedByAuthority === 'owner') {
    throw new TriggerError(
      'illegal_transition',
      `a workspace owner holds scheduled task ${trigger.id}; it can be resumed once an owner lifts the hold`,
    );
  }
  const inForce = trigger.revision;
  const current =
    inForce === null ? null : await readRevision(client, workspaceId, trigger.id, inForce);
  if (!current) throw new Error(`resumeTrigger: ${trigger.id} has no revision in force`);
  assertRoleFor(actor, current.action);
  const settings = await platformSettings(client);
  assertTriggersEnabled(settings);
  assertScheduleAllowed(current.schedule, now, settings.triggerMinIntervalMinutes);
  // The revision pins the Worker its runs had (I-T4): resuming does not choose another — a
  // revision does (`update_trigger` pins the current one).
  await recheckStoredAction(
    client,
    workspaceId,
    actor.principalId,
    current,
    settings,
    input,
    'revise the scheduled task to pin the current one',
  );
  await assertDailyCostCap(client, workspaceId);
  await assertBelowActiveLimit(client, workspaceId, actor.principalId, settings);
  await client.query(
    `update triggers
        set status = 'active', pause_reason = null, paused_by = null, paused_by_authority = null,
            next_run_at = $3, updated_at = now()
      where workspace_id = $1 and id = $2`,
    [workspaceId, trigger.id, firstRunAfter(current.schedule, now)],
  );
  await recordChange(client, workspaceId, actor, 'resume', trigger.id, {
    resultingStatus: 'active',
    previousPauseReason: trigger.pauseReason,
  });
  return answer(client, workspaceId, trigger.id, true);
}

// -------------------------------------------------------------------------------------------
// delete_trigger
// -------------------------------------------------------------------------------------------

/** Its creator or a workspace owner deletes it: it never fires again; what it did stays. A
 *  proposed one is rejected, not deleted; one already deleted changes nothing. */
export async function deleteTrigger(
  client: PoolClient,
  workspaceId: string,
  input: TriggerOperationInput,
): Promise<TriggerChangeResult> {
  const { actor } = input;
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  assertCreatorOrOwner(actor, trigger, 'deletes');
  if (trigger.status === 'deleted') return answer(client, workspaceId, trigger.id, false);
  if (trigger.status === 'proposed' || trigger.status === 'discarded') {
    throw illegal(
      trigger,
      trigger.status === 'proposed' ? 'deleted (reject the proposal instead)' : 'deleted',
    );
  }
  // TR3c: a deleted one takes no new revision; a proposal waiting beside it would wait for nothing.
  await expireWaitingProposal(client, workspaceId, actor, trigger.id, 'deleted');
  await client.query(
    `update triggers
        set status = 'deleted', pause_reason = null, paused_by = null, paused_by_authority = null,
            next_run_at = null, ended_at = coalesce(ended_at, now()), updated_at = now()
      where workspace_id = $1 and id = $2`,
    [workspaceId, trigger.id],
  );
  await recordChange(client, workspaceId, actor, 'delete', trigger.id, {
    resultingStatus: 'deleted',
    previousStatus: trigger.status,
  });
  return answer(client, workspaceId, trigger.id, true);
}
