import {
  type GoalBudget,
  type ProposeTriggerResultWire,
  type SystemMessageContent,
  TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  TRIGGER_PROPOSAL_TTL_DAYS,
  type TriggerDefinitionParams,
  type TriggerRevisionStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { writeAudit } from '../../substrate/audit/index.js';
import {
  CHAT_TITLE_MAX_CHARS,
  type ChatMessageRow,
  insertChatMessage,
  newChat,
  normalizeChatTitle,
} from '../chat/index.js';
import { GoalPlanValidationError } from '../goal/index.js';
import { TriggerError, triggerNotFound } from './errors.js';
import type { TriggerPushes } from './fire.js';
import {
  type TriggerActor,
  type TriggerChangeResult,
  type TriggerWriteOptions,
  answer,
  assertBelowActiveLimit,
  assertDailyCostCap,
  assertRoleFor,
  assertTriggersEnabled,
  firstRunAfter,
  lockVisible,
  platformSettings,
  promptBudget,
  promptPin,
  recheckStoredAction,
  recordChange,
  refuseCredentials,
  resolveProcedureAction,
  resolvePromptAction,
} from './service.js';
import {
  type StoredTriggerAction,
  type TriggerDefinition,
  type TriggerRevisionRow,
  type TriggerRow,
  decideProposal,
  discardTrigger,
  insertProposedRevision,
  lockTrigger,
  nextRevisionNumber,
  readRevision,
  readWaitingProposal,
} from './store.js';
import { assertScheduleAllowed, readRevisionWire, toWireTrigger } from './views.js';

/**
 * application/trigger/proposals (C-006 TR3c; docs/console-backend-followup-design-2026-12-03.md
 * §5.5): an entry agent proposes a scheduled task (Trigger) for its person, or a change to one of
 * theirs; only that person makes it take effect.
 *
 *   - `propose_trigger` (the Handle channel, for the Handle's person): a revision `proposed` by
 *     `entry_agent`, which waits for them for {@link TRIGGER_PROPOSAL_TTL_DAYS} days — of a new
 *     Trigger, `proposed` (it never fires: it has no revision in force, so no next time), or beside
 *     the revision in force of one of theirs, which keeps running. The whole definition, checked as
 *     `create_trigger` checks one — what the person may create themselves (a member's agent a
 *     `prompt` one, a builder's a `procedure` one too), the schedule, the Procedure and its plan,
 *     or a `prompt` one's budget and its read-only Worker, pinned now so that the person confirms
 *     the Worker with the rest (I-T4). One waits at a time (409 `trigger_proposal_pending`;
 *     goal/0024). From a running entry Turn, a card (`system.trigger_proposal`) goes into that
 *     Turn's conversation — ids and the revision's status only, nothing the agent wrote.
 *   - `confirm_trigger` (the human channel, that person alone): checked again as if they made it
 *     now (`recheckStoredAction`; for a new one, the activation limits), then it is the revision
 *     in force — a new Trigger active with its own conversation, a change in place of the revision
 *     it was written against. Already confirmed: changes nothing.
 *   - `reject_trigger`: turned down — a new Trigger discarded, a change dropped. Already rejected:
 *     changes nothing.
 *   - {@link expireTriggerProposal}, from the timer's tick: a proposal past its time, or waiting
 *     beside a Trigger that has ended, expires — a new Trigger with it is discarded. Revising or
 *     deleting a Trigger expires the one waiting beside it at once (`service.ts`).
 *
 * Each decision is its own audit row (`trigger.propose` / `confirm` / `reject` / `expire`); the
 * platform's expiry is written as the Trigger's creator's, as the platform's other changes to a
 * Trigger are (`fire.ts`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A revision's id within its Trigger, as the card and the refusals name it. */
function revisionOf(triggerId: string, revision: number): string {
  return `revision ${revision} of scheduled task ${triggerId}`;
}

/** The person a proposal was made for: its Trigger's creator — a new one is created theirs. */
function assertProposalFor(actor: TriggerActor, trigger: TriggerRow, doing: string): void {
  if (trigger.createdBy !== actor.principalId) {
    throw new TriggerError('forbidden', `only the person a proposal was made for ${doing} it`);
  }
}

// -------------------------------------------------------------------------------------------
// propose_trigger
// -------------------------------------------------------------------------------------------

export interface ProposeTriggerInput extends TriggerWriteOptions {
  /** The person the agent acts for (the Handle's `obo`), with their role now. */
  readonly person: TriggerActor;
  /** The running entry Turn the call comes from (`callingTurnId`): its conversation gets the card. */
  readonly turnId?: string;
  /** A change to this Trigger of theirs, instead of a new one. */
  readonly triggerId?: string;
  readonly definition: TriggerDefinitionParams;
}

/** The card written, for the push once the proposal commits. */
export interface TriggerProposalCard {
  readonly chatId: string;
  readonly message: ChatMessageRow;
  readonly content: Extract<SystemMessageContent, { kind: 'system.trigger_proposal' }>;
}

export interface ProposeTriggerOutcome {
  readonly result: ProposeTriggerResultWire;
  /** `null`: the call came from no running entry Turn, so no conversation to put a card in. */
  readonly card: TriggerProposalCard | null;
}

/** The Trigger the change is proposed for — the person's own (one they may not change, like one
 *  that is not there: an agent sees only its person's), with nothing waiting beside it. */
async function lockChanged(
  client: PoolClient,
  workspaceId: string,
  person: TriggerActor,
  triggerId: string,
): Promise<{ readonly trigger: TriggerRow; readonly current: TriggerRevisionRow }> {
  const trigger = await lockTrigger(client, workspaceId, triggerId);
  if (!trigger || trigger.createdBy !== person.principalId) throw triggerNotFound(triggerId);
  const waiting = await readWaitingProposal(client, workspaceId, triggerId);
  if (waiting) {
    throw new TriggerError(
      'trigger_proposal_pending',
      `scheduled task ${triggerId} already has a proposal waiting for its person (revision ${waiting.revision}); they confirm or turn it down first`,
      { revision: waiting.revision },
    );
  }
  if (trigger.status !== 'active' && trigger.status !== 'paused') {
    throw new TriggerError(
      'illegal_transition',
      `scheduled task ${triggerId} is ${trigger.status}; no change to it can be proposed`,
    );
  }
  const current =
    trigger.revision === null
      ? null
      : await readRevision(client, workspaceId, triggerId, trigger.revision);
  if (!current) throw new Error(`proposeTrigger: ${triggerId} has no revision in force`);
  return { trigger, current };
}

export async function proposeTrigger(
  client: PoolClient,
  workspaceId: string,
  input: ProposeTriggerInput,
): Promise<ProposeTriggerOutcome> {
  const { person, definition } = input;
  const now = input.now ?? new Date();
  refuseCredentials(definition.name, definition.action);
  const changing =
    input.triggerId === undefined
      ? null
      : await lockChanged(client, workspaceId, person, input.triggerId);
  assertRoleFor(person, definition.action);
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
      person.principalId,
      definition.action,
      { ...input, readOnly: definition.readOnly ?? false },
    );
  } else {
    budget = promptBudget(definition.budget, settings.triggerPromptBudget);
    // A change keeps the Worker the revision in force pins while it still is one, as
    // `update_trigger` does.
    action = await resolvePromptAction(
      client,
      workspaceId,
      person.principalId,
      definition.action.text,
      changing ? promptPin(changing.current.action) : null,
      input,
    );
  }
  const proposed: TriggerDefinition = {
    name: definition.name,
    schedule: definition.schedule,
    action,
    // A prompt one only ever observes (§5.4; `trigger_revisions_prompt_read_only`).
    readOnly: action.kind === 'prompt' ? true : (definition.readOnly ?? false),
    budget,
    pauseAfterFailures: definition.pauseAfterFailures ?? TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  };

  let triggerId: string;
  let revision: number;
  if (changing) {
    triggerId = changing.trigger.id;
    revision = await nextRevisionNumber(client, workspaceId, triggerId);
  } else {
    // No revision in force, no conversation, no next time: it never fires (goal/0021).
    const inserted = await client.query<{ id: string }>(
      `insert into triggers (workspace_id, created_by, status)
       values ($1, $2, 'proposed')
       returning id`,
      [workspaceId, person.principalId],
    );
    const id = inserted.rows[0]?.id;
    if (!id) throw new Error('proposeTrigger: triggers INSERT ... RETURNING produced no row');
    triggerId = id;
    revision = 1;
  }
  const expiresAt = new Date(now.getTime() + TRIGGER_PROPOSAL_TTL_DAYS * DAY_MS);
  await insertProposedRevision(client, workspaceId, triggerId, revision, proposed, expiresAt);
  await recordChange(client, workspaceId, person, 'propose', triggerId, {
    resultingStatus: changing ? changing.trigger.status : 'proposed',
    revision,
    ...(changing ? { basedOnRevision: changing.current.revision } : {}),
    expiresAt: expiresAt.toISOString(),
  });

  const card =
    input.turnId === undefined
      ? null
      : await writeProposalCard(client, workspaceId, person.principalId, input.turnId, {
          triggerId,
          revision,
          status: 'proposed',
          change: changing !== null,
        });
  const trigger = await lockTrigger(client, workspaceId, triggerId);
  const proposal = await readRevisionWire(client, workspaceId, triggerId, revision);
  if (!trigger || !proposal) throw new Error(`proposeTrigger: ${triggerId} not read back`);
  return { result: { trigger: await toWireTrigger(client, workspaceId, trigger), proposal }, card };
}

/**
 * The card in the conversation of the entry Turn the proposal came from — the person's own
 * (`null`: that Turn has none of theirs). What it shows the console reads from the Trigger
 * (`get_trigger`); the text says only what kind of proposal it is, in the kernel's words.
 */
async function writeProposalCard(
  client: PoolClient,
  workspaceId: string,
  personId: string,
  turnId: string,
  proposal: {
    readonly triggerId: string;
    readonly revision: number;
    readonly status: TriggerRevisionStatus;
    readonly change: boolean;
  },
): Promise<TriggerProposalCard | null> {
  const turn = await client.query<{ chat_id: string }>(
    `select a.chat_id from activities a
       join chats c on c.workspace_id = a.workspace_id and c.id = a.chat_id
      where a.workspace_id = $1 and a.id = $2 and c.owner_principal_id = $3`,
    [workspaceId, turnId, personId],
  );
  const chatId = turn.rows[0]?.chat_id;
  if (!chatId) return null;
  const content: TriggerProposalCard['content'] = {
    kind: 'system.trigger_proposal',
    text: proposal.change
      ? 'Your entry agent proposed a change to one of your scheduled tasks. It takes effect only once you confirm it.'
      : 'Your entry agent proposed a scheduled task for you. It runs only once you confirm it.',
    triggerId: proposal.triggerId,
    revision: proposal.revision,
    status: proposal.status,
  };
  const message = await insertChatMessage(client, workspaceId, {
    chatId,
    turnId: null,
    role: 'system',
    content: content as unknown as Record<string, unknown>,
  });
  return { chatId, message, content };
}

// -------------------------------------------------------------------------------------------
// confirm_trigger / reject_trigger
// -------------------------------------------------------------------------------------------

export interface DecideProposalInput extends TriggerWriteOptions {
  readonly actor: TriggerActor;
  readonly triggerId: string;
  /** The proposed revision, as the person read it. */
  readonly revision: number;
}

/** The proposal `input.revision` names, or the answer when it is already as asked (`settled`) —
 *  a proposal only: a revision the person wrote themselves was never one to confirm or turn down,
 *  and one past its time is expired whether or not the timer's sweep has reached it yet. */
async function lockProposal(
  client: PoolClient,
  workspaceId: string,
  input: DecideProposalInput,
  doing: { readonly verb: string; readonly settled: TriggerRevisionStatus },
): Promise<{ readonly trigger: TriggerRow; readonly proposal: TriggerRevisionRow | null }> {
  const trigger = await lockVisible(client, workspaceId, input.actor, input.triggerId);
  assertProposalFor(input.actor, trigger, doing.verb);
  const proposal = await readRevision(client, workspaceId, trigger.id, input.revision);
  const wasProposed = proposal?.author === 'entry_agent';
  if (wasProposed && proposal?.status === doing.settled) return { trigger, proposal: null };
  if (!proposal || !wasProposed || proposal.status !== 'proposed') {
    const what = !proposal
      ? 'not one of its revisions'
      : wasProposed
        ? proposal.status
        : 'one its person wrote';
    throw new TriggerError(
      'illegal_transition',
      `${revisionOf(trigger.id, input.revision)} is ${what}, not a proposal waiting; it cannot be ${doing.verb === 'confirms' ? 'confirmed' : 'turned down'}`,
    );
  }
  // Past its time (TRIGGER_PROPOSAL_TTL_DAYS) and not swept yet: expired all the same — the sweep
  // writes it so on its next tick (#1725 kernel seat).
  const now = input.now ?? new Date();
  if (proposal.expiresAt !== null && proposal.expiresAt.getTime() <= now.getTime()) {
    throw new TriggerError(
      'illegal_transition',
      `${revisionOf(trigger.id, input.revision)} expired at ${proposal.expiresAt.toISOString()}, unconfirmed for ${TRIGGER_PROPOSAL_TTL_DAYS} days; it cannot be ${doing.verb === 'confirms' ? 'confirmed' : 'turned down'}`,
    );
  }
  return { trigger, proposal };
}

/** Its person confirms a proposal — see the module comment. */
export async function confirmTrigger(
  client: PoolClient,
  workspaceId: string,
  input: DecideProposalInput,
): Promise<TriggerChangeResult> {
  const { actor } = input;
  const now = input.now ?? new Date();
  const { trigger, proposal } = await lockProposal(client, workspaceId, input, {
    verb: 'confirms',
    settled: 'confirmed',
  });
  if (!proposal) return answer(client, workspaceId, trigger.id, false);
  const isNew = trigger.status === 'proposed';
  if (!isNew && trigger.status !== 'active' && trigger.status !== 'paused') {
    throw new TriggerError(
      'illegal_transition',
      `scheduled task ${trigger.id} is ${trigger.status}; a change to it cannot be confirmed`,
    );
  }
  assertRoleFor(actor, proposal.action);
  const settings = await platformSettings(client);
  if (trigger.status !== 'paused') assertTriggersEnabled(settings);
  assertScheduleAllowed(proposal.schedule, now, settings.triggerMinIntervalMinutes);
  await recheckStoredAction(
    client,
    workspaceId,
    actor.principalId,
    proposal,
    settings,
    input,
    'turn this proposal down and ask for a new one',
  );

  if (isNew) {
    await assertDailyCostCap(client, workspaceId);
    await assertBelowActiveLimit(client, workspaceId, actor.principalId, settings);
    // §5.8 "结果去向": its runs report in a conversation of its creator's, named after it.
    const chat = await newChat(client, workspaceId, actor.principalId, {
      title: normalizeChatTitle(proposal.name, CHAT_TITLE_MAX_CHARS) ?? undefined,
    });
    await client.query(
      `update triggers
          set status = 'active', revision = $3, chat_id = $4, next_run_at = $5, updated_at = now()
        where workspace_id = $1 and id = $2`,
      [workspaceId, trigger.id, proposal.revision, chat.id, firstRunAfter(proposal.schedule, now)],
    );
    await decideProposal(client, workspaceId, trigger.id, proposal.revision, 'confirmed');
    await recordChange(client, workspaceId, actor, 'confirm', trigger.id, {
      resultingStatus: 'active',
      revision: proposal.revision,
      chatId: chat.id,
    });
    return answer(client, workspaceId, trigger.id, true);
  }
  // A change: the revision in force from now, as `update_trigger` makes one — its failures in a
  // row counted afresh, its next time from its own schedule while active.
  await client.query(
    `update triggers
        set revision = $3, updated_at = now(), consecutive_failures = 0,
            next_run_at = case when status = 'active' then $4::timestamptz else null end
      where workspace_id = $1 and id = $2`,
    [
      workspaceId,
      trigger.id,
      proposal.revision,
      trigger.status === 'active' ? firstRunAfter(proposal.schedule, now) : null,
    ],
  );
  await decideProposal(client, workspaceId, trigger.id, proposal.revision, 'confirmed');
  await recordChange(client, workspaceId, actor, 'confirm', trigger.id, {
    resultingStatus: trigger.status,
    revision: proposal.revision,
    basedOnRevision: trigger.revision,
  });
  return answer(client, workspaceId, trigger.id, true);
}

/** Its person turns a proposal down — see the module comment. */
export async function rejectTrigger(
  client: PoolClient,
  workspaceId: string,
  input: DecideProposalInput,
): Promise<TriggerChangeResult> {
  const { trigger, proposal } = await lockProposal(client, workspaceId, input, {
    verb: 'turns down',
    settled: 'rejected',
  });
  if (!proposal) return answer(client, workspaceId, trigger.id, false);
  await decideProposal(client, workspaceId, trigger.id, proposal.revision, 'rejected');
  if (trigger.status === 'proposed') await discardTrigger(client, workspaceId, trigger.id);
  await recordChange(client, workspaceId, input.actor, 'reject', trigger.id, {
    resultingStatus: trigger.status === 'proposed' ? 'discarded' : trigger.status,
    revision: proposal.revision,
  });
  return answer(client, workspaceId, trigger.id, true);
}

// -------------------------------------------------------------------------------------------
// Expiry (the timer's tick)
// -------------------------------------------------------------------------------------------

/** One proposal the sweep found expired. */
interface ExpiredProposal {
  readonly workspaceId: string;
  readonly triggerId: string;
  readonly createdBy: string;
}

/** Triggers whose waiting proposal has expired: past its time, or beside a Trigger now final. */
const EXPIRED_WHERE = `r.status = 'proposed'
   and (r.expires_at <= now() or t.status in ('ended', 'deleted', 'discarded'))`;

/** Reads up to `limit` Triggers with a proposal expired, the longest past its time first — a raw
 *  cross-workspace read on a pooled connection, the posture of `claimDueTriggers`. */
export async function claimExpiredProposals(
  pool: PoolLike,
  options: { readonly limit: number },
): Promise<readonly ExpiredProposal[]> {
  const client = await pool.connect();
  try {
    const result = await client.query<{
      workspace_id: string;
      trigger_id: string;
      created_by: string;
    }>(
      `select r.workspace_id, r.trigger_id, t.created_by
         from trigger_revisions r
         join triggers t on t.workspace_id = r.workspace_id and t.id = r.trigger_id
        where ${EXPIRED_WHERE}
        order by r.expires_at, r.trigger_id
        limit $1`,
      [options.limit],
    );
    return result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      triggerId: row.trigger_id,
      createdBy: row.created_by,
    }));
  } finally {
    client.release();
  }
}

/** Expires one Trigger's waiting proposal, read again under its lock (`null`: decided meanwhile). */
export async function expireTriggerProposal(
  pool: PoolLike,
  target: ExpiredProposal,
): Promise<TriggerPushes | null> {
  const { workspaceId, triggerId } = target;
  return withWorkspace(
    pool,
    { workspaceId, principalId: target.createdBy },
    async (client): Promise<TriggerPushes | null> => {
      const trigger = await lockTrigger(client, workspaceId, triggerId);
      if (!trigger) return null;
      const expired = await client.query<{ revision: number }>(
        `select r.revision from trigger_revisions r
           join triggers t on t.workspace_id = r.workspace_id and t.id = r.trigger_id
          where r.workspace_id = $1 and r.trigger_id = $2 and ${EXPIRED_WHERE}`,
        [workspaceId, triggerId],
      );
      const revision = expired.rows[0]?.revision;
      if (revision === undefined) return null;
      await decideProposal(client, workspaceId, triggerId, revision, 'expired');
      if (trigger.status === 'proposed') await discardTrigger(client, workspaceId, triggerId);
      const final =
        trigger.status !== 'proposed' && trigger.status !== 'active' && trigger.status !== 'paused';
      await writeAudit(client, {
        workspaceId,
        actorPrincipalId: trigger.createdBy,
        action: 'trigger.expire',
        resourceType: 'trigger',
        resourceId: triggerId,
        payload: {
          revision,
          // `trigger_ended`: it ended (its one time ran, or its end date passed) while this waited.
          reason: final ? `trigger_${trigger.status}` : 'timed_out',
          resultingStatus: trigger.status === 'proposed' ? 'discarded' : trigger.status,
        },
      });
      const after = await lockTrigger(client, workspaceId, triggerId);
      if (!after) return null;
      return {
        createdBy: after.createdBy,
        trigger: await toWireTrigger(client, workspaceId, after),
        run: null,
      };
    },
  );
}
