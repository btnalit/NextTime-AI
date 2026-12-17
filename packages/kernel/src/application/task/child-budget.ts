/**
 * The token budget of a Task a Worker starts with `invoke_worker`: lent by the caller's Task, given
 * back when the child ends (S11 GO3a inside goals; legacy 971 and 365 outside and inside,
 * docs/tool-result-and-budget-design-2026-11-27.md §4.6, stage 3 wave W3-0; task 0019).
 *
 * A caller lends at most half of what it has not spent: it still has to read the child's result
 * and finish, and an even split is the rule the goal advance uses between the attempts it starts.
 * Inside a goal the child draws on the goal's free headroom first and is lent only the rest.
 * Outside a goal there is no headroom: every child used to take a whole workspace default of its
 * own, so a Worker that started N children spent N defaults (legacy 971); now a caller and all it
 * starts, at any depth, spend no more than the caller's own budget. The child's own budget (what
 * its definition declares, held to the workspace's cap, else the workspace default — legacy 967
 * stage 4) still caps it. A caller with no budget (`token_budget` null) has none to lend: its
 * child takes that own budget, as a Task the entry agent starts does.
 *
 * Lock order: the caller's Task row is taken after the quota lock when lending
 * (`invoke.ts`'s order) and after the child's own row when giving back (the child's ending
 * transaction holds it). No transaction takes an ancestor's Task row and then a descendant's, so
 * the two cannot wait on each other.
 */

import type { TaskStatus } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { writeAudit } from '../../substrate/audit/index.js';
import { readGoalRunTokenHeadroom } from './goal-step.js';

const ENDED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

/** What a Worker's child Task may spend, and what its caller's Task lends it
 *  ({@link allotChildTokenBudget}). */
export interface ChildTokenBudget {
  /** `null` only for the child of a caller with no budget, when the workspace default is unlimited
   *  too. */
  readonly tokenBudget: number | null;
  /** The part of `tokenBudget` the caller lends: taken out of its own unspent budget by
   *  {@link takeChildBudgetFromCaller}, and what is left of it given back by
   *  {@link returnChildBudgetToCaller}. Inside a goal, what the goal's free headroom could not
   *  cover; outside one, all of `tokenBudget` (or 0 when the caller has no budget). */
  readonly fromCaller: number;
}

/**
 * The token budget of a child Task the Worker of `callerTaskId` invokes, or `null` when there is
 * nothing to give it. Inside a goal (`goalRunId`), the goal's free headroom plus at most half of
 * what the caller's Task has not spent (S11 GO3a; review #493 P2-1 on #626); outside one, at most
 * half of what the caller has not spent (legacy 971). The child's own budget caps it
 * (`defaultTokenBudget`: `quotas.ts`' `taskTokenBudget` for the invoked definition). The
 * caller is the invoking Worker's Task — a step attempt, a Task the entry agent started, or a child
 * one level down: the same rule at every depth.
 *
 * Takes the caller Task's row lock (`for no key update`) before reading, so what it has spent
 * cannot change underneath (the usage hook updates the same row). Lock order: the StepRun's share
 * lock (inside a goal), then the quota lock, then this — `invoke.ts`'s order; the goal advance
 * takes no existing Task's lock. An ended caller holds only what it used: it gives nothing.
 */
export async function allotChildTokenBudget(
  client: PoolClient,
  workspaceId: string,
  input: {
    readonly goalRunId: string | null;
    readonly callerTaskId: string;
    readonly defaultTokenBudget: number | null;
  },
): Promise<ChildTokenBudget | null> {
  const caller = await client.query<{
    status: TaskStatus;
    token_budget: string | null;
    tokens_counted: string;
  }>(
    `select status, token_budget, tokens_counted from tasks
      where workspace_id = $1 and id = $2
      for no key update`,
    [workspaceId, input.callerTaskId],
  );
  const row = caller.rows[0];
  const live = row !== undefined && !ENDED_TASK_STATUSES.has(row.status);
  if (input.goalRunId === null && live && row.token_budget === null) {
    return { tokenBudget: input.defaultTokenBudget, fromCaller: 0 };
  }
  const unspent =
    live && row.token_budget !== null
      ? Math.max(0, Number(row.token_budget) - Number(row.tokens_counted))
      : 0;
  const free =
    input.goalRunId === null
      ? 0
      : await readGoalRunTokenHeadroom(client, workspaceId, input.goalRunId);
  const cap = free + Math.floor(unspent / 2);
  if (cap < 1) return null;
  const tokenBudget =
    input.defaultTokenBudget === null ? cap : Math.min(input.defaultTokenBudget, cap);
  return { tokenBudget, fromCaller: Math.max(0, tokenBudget - free) };
}

/**
 * Lowers the caller Task's budget by what {@link allotChildTokenBudget} lent `childTaskId`, in the
 * transaction that inserted the child (still holding the caller's row lock; the child row names
 * its lender and the amount, task 0019), and audits it on the caller (`task.budget_handed_down`).
 * The usage hook reads the row's budget on every record, so the lower budget applies to the
 * caller's next model call.
 */
export async function takeChildBudgetFromCaller(
  client: PoolClient,
  workspaceId: string,
  input: {
    readonly callerTaskId: string;
    readonly childTaskId: string;
    readonly tokens: number;
    readonly actorPrincipalId: string;
  },
): Promise<void> {
  if (input.tokens < 1) return;
  const result = await client.query<{ token_budget: string }>(
    `update tasks set token_budget = token_budget - $3
      where workspace_id = $1 and id = $2 and token_budget >= $3
      returning token_budget`,
    [workspaceId, input.callerTaskId, input.tokens],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`task ${input.callerTaskId} cannot give ${input.tokens} tokens`);
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actorPrincipalId,
    action: 'task.budget_handed_down',
    resourceType: 'task',
    resourceId: input.callerTaskId,
    payload: {
      childTaskId: input.childTaskId,
      tokens: input.tokens,
      tokenBudget: Number(row.token_budget),
    },
  });
}

/**
 * Gives back to its caller what a child Task that just ended did not spend of what the caller lent
 * it (legacy 971 and 365): at most what was lent, and nothing of what the child spent past its
 * budget. Called by each path that ends a Task — `lifecycle.ts`'s `failTaskRow` and
 * `completeTaskWithResult`, `service.ts`'s `cancelTaskRow` — in the transaction that ended it, right
 * after its status-guarded update, so it runs once per Task; the child records what went back
 * (`budget_returned`, written once — task 0019's guard). A caller that has ended takes nothing
 * back: it could not spend it. What went back is audited on the caller (`task.budget_handed_back`).
 *
 * Inside a goal this keeps the goal's sum: the caller's budget grows by no more than the child's
 * unspent budget shrinks by when it ends, in one transaction, so the goal's headroom never counts
 * the same tokens twice. A model call recorded for the child after it ended (an answer still in
 * flight) is counted on the child after the give-back, as a caller's in-flight call is after a
 * hand-down (legacy 367): the caller and its children can overshoot by that one call.
 */
export async function returnChildBudgetToCaller(
  client: PoolClient,
  workspaceId: string,
  input: { readonly childTaskId: string; readonly actorPrincipalId: string },
): Promise<void> {
  const child = await client.query<{
    budget_lent_by: string | null;
    budget_lent: string;
    token_budget: string | null;
    tokens_counted: string;
  }>(
    `select budget_lent_by, budget_lent, token_budget, tokens_counted from tasks
      where workspace_id = $1 and id = $2 and budget_returned is null`,
    [workspaceId, input.childTaskId],
  );
  const row = child.rows[0];
  if (!row || row.budget_lent_by === null) return;
  const unspent =
    row.token_budget === null
      ? 0
      : Math.max(0, Number(row.token_budget) - Number(row.tokens_counted));
  const back = Math.min(Number(row.budget_lent), unspent);
  const caller =
    back > 0
      ? await client.query<{ token_budget: string }>(
          `update tasks set token_budget = token_budget + $3
            where workspace_id = $1 and id = $2 and token_budget is not null
              and status not in ('completed', 'failed', 'cancelled')
            returning token_budget`,
          [workspaceId, row.budget_lent_by, back],
        )
      : undefined;
  const callerBudget = caller?.rows[0]?.token_budget;
  const returned = callerBudget === undefined ? 0 : back;
  await client.query('update tasks set budget_returned = $3 where workspace_id = $1 and id = $2', [
    workspaceId,
    input.childTaskId,
    returned,
  ]);
  if (callerBudget === undefined) return;
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actorPrincipalId,
    action: 'task.budget_handed_back',
    resourceType: 'task',
    resourceId: row.budget_lent_by,
    payload: {
      childTaskId: input.childTaskId,
      tokens: returned,
      tokenBudget: Number(callerBudget),
    },
  });
}
