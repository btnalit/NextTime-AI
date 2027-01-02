import type { PoolClient } from 'pg';
import type { ChatRow } from '../chat/index.js';
import {
  CHAT_AUTO_TITLE_MAX_CHARS,
  findChatIdForActionPending,
  listChats,
  newChat,
  normalizeChatTitle,
  requireChatAccess,
} from '../chat/index.js';
import { getGoalRun, getStepRun } from '../goal/index.js';
import { readTaskGoalStep, taskForWorkerRun } from '../task/index.js';

/**
 * application/linkage/chat-targets: "which Chat does this system message go into" — the rules
 * `application/linkage`'s consumers need (docs/development-tasks.md S2.11 deliverable 1: "a system
 * message into the on_behalf_of user's Chat that generated the Task (find the chat via the Task's
 * originating Turn)"; "into each holder's most recent (or a new) Chat"). The same Chat is the one
 * the matching `pending_context_items` row belongs to (R-57 / D-23), and an ActionRequest's
 * requester gets the Chat of the Task whose Worker raised it (`resolveRequesterChat`).
 *
 * Reads `activities.chat_id` directly with parameterized SQL rather than adding a new
 * `substrate/epistemic` read method — the same precedent `application/host-bridge/
 * turn-attribution.ts`'s own doc comment documents ("`activities` is owned by `core`... this file
 * reads it directly... matching the existing precedent") and `application/chat/service.ts`'s own
 * `findOpenTurn` already establishes for this exact table.
 */

/** The most recently created entry Chat `principalId` owns, or a newly created one if they have
 *  none yet. Used both as the ActionRequest-holder target and as the Task-chat fallback below.
 *  S11 AA4c: never an admin agent's Chat — what the entry agent's work leaves for the person (a
 *  Task's outcome, an approval) goes where the entry agent reads it. `titleIfNew` names the Chat
 *  only when one is created here (legacy 467); an existing Chat keeps its title. */
export async function resolveDefaultChat(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  titleIfNew?: string,
): Promise<ChatRow> {
  const chats = await listChats(client, workspaceId, principalId); // ordered created_at desc
  const mostRecent = chats.find((chat) => chat.agentKind === 'entry');
  if (mostRecent) return mostRecent;
  return newChat(
    client,
    workspaceId,
    principalId,
    titleIfNew === undefined ? {} : { title: titleIfNew },
  );
}

/**
 * The Chat an ActionRequest's `system.action_update` messages belong to (leftover 78,
 * docs/STATUS.md §4): pinned to whichever Chat already holds `principalId`'s own
 * `system.action_pending` message for `actionRequestId` (`findChatIdForActionPending`) — never
 * re-derived per event the way `resolveDefaultChat`'s "most recently created Chat" rule is, which
 * can drift to a different Chat if `principalId` creates a new one between the `pending` and
 * `updated` events. Falls back to `resolveRequesterChat` (the requester) / `resolveDefaultChat`
 * (anyone else: pass `madeBy: null`) only when no pending message is found (e.g. a
 * pre-fix ActionRequest that has no `system.action_pending` row to pin to).
 */
export async function resolveActionRequestChat(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  actionRequestId: string,
  madeBy: RequestOrigin | null,
): Promise<ChatRow> {
  const pinnedChatId = await findChatIdForActionPending(
    client,
    workspaceId,
    principalId,
    actionRequestId,
  );
  if (pinnedChatId) return requireChatAccess(client, workspaceId, pinnedChatId);
  return resolveRequesterChat(client, workspaceId, principalId, madeBy);
}

/** What an ActionRequest's row says of where it came from. */
export interface RequestOrigin {
  readonly parentWorkerRunId: string | null;
  readonly stepRunId: string | null;
}

/**
 * The Chat an ActionRequest belongs to for its requester (2026-10-02 review R-57, decision D-23:
 * "items belong to the chat that started them"): a Worker raises it (`parent_worker_run_id`), so it
 * is the Chat of that Worker's Task — `resolveTaskChat`, the Chat whose Turn invoked the Worker;
 * the platform raises it for an operation step of a goal (GO19b: `step_run_id` and no Worker), so it
 * is the goal's — `resolveGoalChat`. `resolveDefaultChat` when neither is behind it (a human-channel
 * `request_action`), when the Task or goal is not `principalId`'s own, or when `madeBy` is `null`
 * because the caller is resolving for a holder rather than the requester. Same caller contract as
 * `resolveTaskChat`.
 */
export async function resolveRequesterChat(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  madeBy: RequestOrigin | null,
): Promise<ChatRow> {
  if (madeBy?.parentWorkerRunId) {
    const task = await taskForWorkerRun(client, workspaceId, madeBy.parentWorkerRunId);
    if (task && task.onBehalfOf === principalId) return resolveTaskChat(client, workspaceId, task);
  } else if (madeBy?.stepRunId) {
    const step = await getStepRun(client, workspaceId, madeBy.stepRunId);
    const goal = step && (await getGoalRun(client, workspaceId, step.goalRunId));
    if (goal && goal.onBehalfOf === principalId) return resolveGoalChat(client, workspaceId, goal);
  }
  return resolveDefaultChat(client, workspaceId, principalId);
}

/**
 * The Chat a Task "belongs to" for chat-linkage purposes: the Chat of the Turn that invoked it
 * (`tasks.created_by_activity_id → activities.chat_id`); for a Task with no Turn attribution that
 * runs for a goal's step (S11 GO5e-2: its attempt, which the advancer creates outside any Turn, or
 * a Task its Worker invoked), the goal's Chat (`resolveGoalChat`) — so a goal's progress lands in
 * the conversation it was proposed from; otherwise `resolveDefaultChat` (e.g. invoked from the
 * human channel with no running Turn — `invoke.ts`'s own doc comment on when that column is null).
 *
 * Caller contract: `client`'s transaction must already be scoped to `onBehalfOf` (i.e. opened via
 * `withWorkspace(pool, {workspaceId, principalId: onBehalfOf}, ...)`) — both `activities` and
 * `chats` RLS require it to see the row at all.
 */
export async function resolveTaskChat(
  client: PoolClient,
  workspaceId: string,
  task: {
    readonly id: string;
    readonly onBehalfOf: string;
    readonly createdByActivityId: string | null;
  },
): Promise<ChatRow> {
  if (task.createdByActivityId) {
    const chatId = await activityChatId(client, workspaceId, task.createdByActivityId);
    if (chatId) return requireChatAccess(client, workspaceId, chatId);
  }
  const goalStep = await readTaskGoalStep(client, workspaceId, task.id);
  if (goalStep) {
    const goal = await getGoalRun(client, workspaceId, goalStep.goalRunId);
    // A step's Task runs for the goal's requester (`step-attempt.ts`, `invoke.ts`'s inheritance).
    if (goal && goal.onBehalfOf === task.onBehalfOf) {
      return resolveGoalChat(client, workspaceId, goal);
    }
  }
  return resolveDefaultChat(client, workspaceId, task.onBehalfOf);
}

/**
 * The Chat a GoalRun "belongs to" (S11 GO5e-2, plan §4.14 "发起目标的对话里，里程碑以系统消息出现"):
 * the Chat of the Turn it was proposed in (`goal_runs.originated_in_turn_id → activities.chat_id`),
 * or the requester's `resolveDefaultChat` for a goal proposed with no Turn behind it (the console,
 * or a Handle call outside any Turn). Same caller contract as `resolveTaskChat`, scoped to the
 * goal's requester (`onBehalfOf`).
 *
 * C-006 TR3 (§5.8 "结果去向"): a goal a scheduled task started belongs to that Trigger's own
 * conversation — made with it, its creator's, the goal's requester — so every run's goal card and
 * milestones land in one place, never in whichever chat the person used last.
 */
export async function resolveGoalChat(
  client: PoolClient,
  workspaceId: string,
  goal: {
    readonly onBehalfOf: string;
    readonly originatedInTurnId: string | null;
    readonly statement: string;
    readonly fromTrigger?: { readonly triggerId: string } | null;
  },
): Promise<ChatRow> {
  if (goal.fromTrigger) {
    const chatId = await triggerChatId(client, workspaceId, goal.fromTrigger.triggerId);
    if (chatId) return requireChatAccess(client, workspaceId, chatId);
  }
  if (goal.originatedInTurnId) {
    const chatId = await activityChatId(client, workspaceId, goal.originatedInTurnId);
    if (chatId) return requireChatAccess(client, workspaceId, chatId);
  }
  // Legacy 467: a requester with no conversation yet gets one named after the goal, by the rule a
  // first message's auto-title follows (`normalizeChatTitle`, the first 40 characters) — not an
  // untitled one the chat list shows as 「新对话」. A title set here is kept like any other: the
  // auto-title only fills a null one.
  const title = normalizeChatTitle(goal.statement, CHAT_AUTO_TITLE_MAX_CHARS) ?? undefined;
  return resolveDefaultChat(client, workspaceId, goal.onBehalfOf, title);
}

/** The conversation an ActionRequest came from, as its requester is shown it (C-017). */
export interface SourceChat {
  readonly id: string;
  readonly title: string | null;
}

/**
 * Of each of `workerRunIds` — the Workers that raised some of `principalId`'s ActionRequests — the
 * Chat its work was asked for in: the Turn that invoked the Task, else the goal's (its scheduled
 * task's conversation, or the Turn it was proposed in). The same origins as `resolveTaskChat` /
 * `resolveGoalChat` above, but a question rather than a delivery: no fallback to the person's
 * latest Chat, and nothing created — a run with no conversation behind it is not in the map. Only an
 * entry Chat `principalId` owns, of a Task that ran for them; a shared Chat of someone else's that
 * RLS would show is never named. One query, whatever the number of runs.
 */
export async function readSourceChatsOfWorkerRuns(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  workerRunIds: readonly string[],
): Promise<ReadonlyMap<string, SourceChat>> {
  if (workerRunIds.length === 0) return new Map();
  const result = await client.query<{ worker_run_id: string; id: string; title: string | null }>(
    `select r.id as worker_run_id, c.id, c.title
       from worker_runs r
       join tasks t on t.workspace_id = r.workspace_id and t.id = r.task_id
       left join activities invoked
         on invoked.workspace_id = t.workspace_id and invoked.id = t.created_by_activity_id
       left join goal_runs g on g.workspace_id = t.workspace_id and g.id = t.goal_run_id
       left join triggers s on s.workspace_id = g.workspace_id and s.id = g.trigger_id
       left join activities proposed
         on proposed.workspace_id = g.workspace_id and proposed.id = g.originated_in_turn_id
       join chats c
         on c.workspace_id = r.workspace_id
        and c.id = coalesce(invoked.chat_id, s.chat_id, proposed.chat_id)
      where r.workspace_id = $1 and r.id = any($2::uuid[])
        and t.on_behalf_of = $3::uuid and c.owner_principal_id = $3::uuid
        and c.agent_kind = 'entry'`,
    [workspaceId, [...new Set(workerRunIds)], principalId],
  );
  return new Map(result.rows.map((row) => [row.worker_run_id, { id: row.id, title: row.title }]));
}

/** {@link readSourceChatsOfWorkerRuns} for the requests the platform raised for an operation step of
 *  a goal (GO19b), by the step's StepRun: the goal's Chat, by the same origins as `resolveGoalChat`. */
export async function readSourceChatsOfGoalSteps(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  stepRunIds: readonly string[],
): Promise<ReadonlyMap<string, SourceChat>> {
  if (stepRunIds.length === 0) return new Map();
  const result = await client.query<{ step_run_id: string; id: string; title: string | null }>(
    `select p.id as step_run_id, c.id, c.title
       from step_runs p
       join goal_runs g on g.workspace_id = p.workspace_id and g.id = p.goal_run_id
       left join triggers s on s.workspace_id = g.workspace_id and s.id = g.trigger_id
       left join activities proposed
         on proposed.workspace_id = g.workspace_id and proposed.id = g.originated_in_turn_id
       join chats c
         on c.workspace_id = p.workspace_id and c.id = coalesce(s.chat_id, proposed.chat_id)
      where p.workspace_id = $1 and p.id = any($2::uuid[])
        and g.on_behalf_of = $3::uuid and c.owner_principal_id = $3::uuid
        and c.agent_kind = 'entry'`,
    [workspaceId, [...new Set(stepRunIds)], principalId],
  );
  return new Map(result.rows.map((row) => [row.step_run_id, { id: row.id, title: row.title }]));
}

async function triggerChatId(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<string | null> {
  const result = await client.query<{ chat_id: string | null }>(
    'select chat_id from triggers where workspace_id = $1 and id = $2',
    [workspaceId, triggerId],
  );
  return result.rows[0]?.chat_id ?? null;
}

async function activityChatId(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
): Promise<string | null> {
  const result = await client.query<{ chat_id: string | null }>(
    'select chat_id from activities where workspace_id = $1 and id = $2',
    [workspaceId, activityId],
  );
  return result.rows[0]?.chat_id ?? null;
}
