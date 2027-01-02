import { createHash } from 'node:crypto';
import { canonicalJson } from '@nexttime/gatekeeper-base';
import {
  type GoalPlan,
  GoalPlanSchema,
  type Role,
  type StepApprovalPromptAuthor,
  type StepApprovalStatus,
  type StepApprovalView,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { approverHasScope } from '../../governance/approval/index.js';
import { GATEKEEPER_GRANT_CAPABILITY } from '../../governance/capability/index.js';
import { gatekeeperNamesShown } from '../../governance/gatekeepers/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import {
  findGoalPlannerPrincipal,
  listGoalRunStepAttempts,
  reportedAsRead,
} from '../task/index.js';
import { getGoalRun, getPlanRevision, listStepRuns } from './reads.js';
import { stepOutputPreview } from './review.js';
import { statementLine } from './statement-line.js';
import { type FollowingActions, readFollowingActions } from './step-approval-actions.js';
import {
  STEP_APPROVAL_ROW_COLUMNS,
  type StepApprovalDbRow,
  type StepApprovalRow,
  getStepApproval,
  listStepApprovalDeciders,
  mapStepApprovalRow,
  readStepApproval,
} from './step-approvals.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/step-approval-views (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §8.3, §8.4): what a person reads of a StepApproval, and whether they may decide it.
 *
 * Who reads one ({@link readStepApprovalVisibleTo}): the goal's requester and the workspace owner,
 * who read the goal; whoever may decide it now; whoever decided it. Row-level security lets a
 * holder of the gate's grant read the row whatever their role (goal/0028); the role half of "may
 * decide" is applied here, by the approval of an action's own predicate (`approverHasScope`, I14) —
 * a member who holds a grant so that their agent can use the gate gets not found.
 *
 * What they read is not the goal: its statement's first line, who requested it and who wrote the
 * question. What the steps before it reported is only for a reader of the goal; the actions that wait
 * for it, GO19b, for those and whoever may approve each (`step-approval-actions.ts`).
 *
 * What a person decides by is the card ({@link readStepApprovalCard}) as this reader gets it; its
 * digest covers the content — not who is reading, how long is left, or how many others may answer —
 * so a decision names what was read (I-G15).
 */

/** The authenticated person reading or deciding, with their role now. */
export interface StepApprovalPerson {
  readonly principalId: string;
  readonly role: Role;
}

export interface NamedPrincipal {
  readonly id: string;
  readonly displayName: string | null;
}

export type StepApprovalApproverView =
  | { readonly kind: 'requester' }
  | {
      readonly kind: 'gate';
      readonly gatekeeperId: string;
      readonly gatekeeperName: string | null;
      readonly requesterMayDecide: boolean;
    };

export interface StepApprovalReadView {
  readonly id: string;
  readonly status: StepApprovalStatus;
  /** `null`: the reader may not read the goal. */
  readonly goalRunId: string | null;
  readonly statement: string;
  readonly statementTruncated: boolean;
  readonly stepKey: string;
  readonly attempt: number;
  readonly prompt: string;
  readonly promptAuthor: StepApprovalPromptAuthor;
  readonly requester: NamedPrincipal;
  readonly approver: StepApprovalApproverView;
  readonly mayDecide: boolean;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly settledAt: Date | null;
  readonly decidedBy: NamedPrincipal | null;
  readonly decisionId: string | null;
  readonly rejectReason: string | null;
}

export interface StepApprovalCardView extends StepApprovalReadView {
  readonly previous: Pick<
    StepApprovalReadView,
    'status' | 'settledAt' | 'decidedBy' | 'rejectReason'
  > | null;
  readonly upstream:
    | readonly { readonly stepKey: string; readonly output: Record<string, unknown> | null }[]
    | null;
  /** GO19b: the actions that wait for it (`step-approval-actions.ts`); `null` once it is settled. */
  readonly following: FollowingActions | null;
  readonly deciderCount: number | null;
  readonly cardDigest: string;
}

/** A StepApproval the reader may not read, or none (404). */
export class StepApprovalNotFoundError extends Error {
  constructor(stepApprovalId: string) {
    super(`step approval ${stepApprovalId} not found`);
    this.name = 'StepApprovalNotFoundError';
  }
}

/** How much of one step's output the card shows, in characters of its JSON. */
export const STEP_APPROVAL_OUTPUT_PREVIEW_CHARS = 4000;

type Asked = Pick<StepApprovalRow, 'approver' | 'requesterId'>;

/** Whether `person` may answer what `asked` asks, now (design §8.3) — the one-person form of
 *  `listStepApprovalDeciders`, by the same predicate. It does not look at whether it still waits. */
export async function mayAnswerStepApproval(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  asked: Asked,
): Promise<boolean> {
  const { approver, requesterId } = asked;
  if (person.principalId === requesterId) {
    if (approver.kind === 'requester') return true;
    if (approver.requesterMayDecide !== true) return false;
  }
  if (approver.kind === 'requester') return false;
  return approverHasScope(client, workspaceId, person, {
    actionKind: GATEKEEPER_GRANT_CAPABILITY,
    resourceScope: approver.gatekeeperId,
  });
}

/** Whether it still waits: pending, and in time — one out of time waits for nobody, though the
 *  advancer has yet to expire it. */
const waits = (approval: StepApprovalRow): boolean =>
  approval.status === 'pending' && approval.expiresAt.getTime() > Date.now();

const readsGoalOf = (person: StepApprovalPerson, approval: StepApprovalRow): boolean =>
  person.role === 'owner' || person.principalId === approval.requesterId;

/**
 * `approvals` as `reader` reads them, in their order. `person` is `null` on a Handle — no agent
 * decides one — and `readsGoal` says whose goal the reader may open.
 */
export async function viewStepApprovals(
  client: PoolClient,
  workspaceId: string,
  approvals: readonly StepApprovalRow[],
  reader: {
    readonly person: StepApprovalPerson | null;
    readonly readsGoal: (approval: StepApprovalRow) => boolean;
  },
): Promise<readonly StepApprovalReadView[]> {
  if (approvals.length === 0) return [];
  const contexts = await readContexts(client, workspaceId, approvals);
  const names = await readNames(client, workspaceId, [
    ...approvals.map((approval) => approval.requesterId),
    ...approvals.flatMap((approval) => (approval.decidedBy ? [approval.decidedBy] : [])),
  ]);
  const named = (id: string): NamedPrincipal => ({ id, displayName: names.get(id) ?? null });
  const gateNames = approvals.some((approval) => approval.approver.kind === 'gate')
    ? await gatekeeperNamesShown(client, workspaceId)
    : {};
  // One question per approver and requester, however many rows ask it.
  const answers = new Map<string, boolean>();
  const mayDecide = async (approval: StepApprovalRow): Promise<boolean> => {
    if (reader.person === null || !waits(approval)) return false;
    const key = JSON.stringify([approval.approver, approval.requesterId]);
    const known = answers.get(key);
    if (known !== undefined) return known;
    const answer = await mayAnswerStepApproval(client, workspaceId, reader.person, approval);
    answers.set(key, answer);
    return answer;
  };
  const views: StepApprovalReadView[] = [];
  for (const approval of approvals) {
    const context = contexts.get(approval.id);
    if (!context) throw new Error(`step approval ${approval.id}: its goal's step did not read`);
    const line = statementLine(context.statement);
    views.push({
      id: approval.id,
      status: approval.status,
      goalRunId: reader.readsGoal(approval) ? approval.goalRunId : null,
      statement: line.text,
      statementTruncated: line.truncated,
      stepKey: context.stepKey,
      attempt: approval.stepAttempt,
      prompt: shownFreeText(approval.prompt),
      promptAuthor: context.promptAuthor,
      requester: named(approval.requesterId),
      approver:
        approval.approver.kind === 'gate'
          ? {
              kind: 'gate',
              gatekeeperId: approval.approver.gatekeeperId,
              gatekeeperName: gateNames[approval.approver.gatekeeperId] ?? null,
              requesterMayDecide: approval.approver.requesterMayDecide === true,
            }
          : { kind: 'requester' },
      mayDecide: await mayDecide(approval),
      createdAt: approval.createdAt,
      expiresAt: approval.expiresAt,
      settledAt: approval.settledAt,
      decidedBy: approval.decidedBy ? named(approval.decidedBy) : null,
      decisionId: approval.decisionId,
      rejectReason: approval.rejectReason === null ? null : shownFreeText(approval.rejectReason),
    });
  }
  return views;
}

/** One of them, as `person` — who may read it — does. */
export async function viewStepApproval(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  approval: StepApprovalRow,
): Promise<StepApprovalReadView> {
  const [view] = await viewStepApprovals(client, workspaceId, [approval], {
    person,
    readsGoal: (row) => readsGoalOf(person, row),
  });
  if (!view) throw new Error(`step approval ${approval.id} did not read`);
  return view;
}

/** What the current attempt of each approval step of `steps` — the goal's, whose reader this is —
 *  asked, by step; a step yet to ask is not in it. */
export async function readGoalStepApprovals(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  steps: readonly StepRunRow[],
  person: StepApprovalPerson | null,
): Promise<ReadonlyMap<string, StepApprovalReadView>> {
  if (!steps.some((step) => step.kind === 'approval')) return new Map();
  const result = await client.query<StepApprovalDbRow>(
    `select ${STEP_APPROVAL_ROW_COLUMNS} from step_approvals
      where workspace_id = $1 and goal_run_id = $2`,
    [workspaceId, goalRunId],
  );
  const rows = result.rows.map(mapStepApprovalRow);
  const current = steps.flatMap((step) =>
    rows.filter((row) => row.stepRunId === step.id && row.stepAttempt === step.attemptCount),
  );
  const views = await viewStepApprovals(client, workspaceId, current, {
    person,
    readsGoal: () => true,
  });
  return new Map(
    views.flatMap((view, index) => {
      const row = current[index];
      return row ? [[row.stepRunId, view] as const] : [];
    }),
  );
}

interface StepApprovalContext {
  readonly stepKey: string;
  readonly statement: string;
  readonly promptAuthor: StepApprovalPromptAuthor;
}

/** The goal and the step each of `approvals` belongs to, and who wrote its question: whoever
 *  proposed the revision that introduced the step — the goal planner, or the requester; for the plan
 *  the goal was proposed with in a Turn, their entry agent. */
async function readContexts(
  client: PoolClient,
  workspaceId: string,
  approvals: readonly StepApprovalRow[],
): Promise<ReadonlyMap<string, StepApprovalContext>> {
  const plannerId = await findGoalPlannerPrincipal(client, workspaceId);
  const result = await client.query<{
    id: string;
    step_key: string;
    statement: string;
    revision: number;
    proposed_by: string;
    in_turn: boolean;
  }>(
    `select a.id, s.step_key, g.statement, pr.revision, pr.proposed_by,
            g.originated_in_turn_id is not null as in_turn
       from step_approvals a
       join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
       join goal_runs g on g.workspace_id = a.workspace_id and g.id = a.goal_run_id
       join plan_revisions pr
         on pr.workspace_id = s.workspace_id and pr.goal_run_id = s.goal_run_id
        and pr.revision = s.introduced_in_revision
      where a.workspace_id = $1 and a.id = any($2::uuid[])`,
    [workspaceId, approvals.map((approval) => approval.id)],
  );
  return new Map(
    result.rows.map((row) => [
      row.id,
      {
        stepKey: row.step_key,
        statement: row.statement,
        promptAuthor:
          row.proposed_by === plannerId
            ? 'planner'
            : row.revision === 1 && row.in_turn
              ? 'entry_agent'
              : 'requester',
      },
    ]),
  );
}

/** The people's names as the members list shows them (`members-handlers.ts`). */
async function readNames(
  client: PoolClient,
  workspaceId: string,
  principalIds: readonly string[],
): Promise<ReadonlyMap<string, string | null>> {
  const result = await client.query<{ id: string; display_name: string | null }>(
    `select p.id, coalesce(u.display_name, p.display_name) as display_name
       from principals p left join users u on u.id = p.user_id
      where p.workspace_id = $1 and p.id = any($2::uuid[])`,
    [workspaceId, [...new Set(principalIds)]],
  );
  return new Map(result.rows.map((row) => [row.id, row.display_name]));
}

/** The request, when `person` may read it; {@link StepApprovalNotFoundError} otherwise. */
export async function readStepApprovalVisibleTo(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  stepApprovalId: string,
): Promise<StepApprovalRow> {
  const approval = await getStepApproval(client, workspaceId, stepApprovalId);
  if (
    approval &&
    (readsGoalOf(person, approval) ||
      approval.decidedBy === person.principalId ||
      (await mayAnswerStepApproval(client, workspaceId, person, approval)))
  ) {
    return approval;
  }
  throw new StepApprovalNotFoundError(stepApprovalId);
}

/** `get_step_approval`: the card `person` decides by, or {@link StepApprovalNotFoundError}. */
export async function getStepApprovalCard(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  stepApprovalId: string,
): Promise<StepApprovalCardView> {
  return readStepApprovalCard(
    client,
    workspaceId,
    person,
    await readStepApprovalVisibleTo(client, workspaceId, person, stepApprovalId),
  );
}

/** The card of `approval` — which `person` may read — as they get it. */
export async function readStepApprovalCard(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  approval: StepApprovalRow,
): Promise<StepApprovalCardView> {
  const before =
    approval.stepAttempt > 1
      ? await readStepApproval(client, workspaceId, approval.stepRunId, approval.stepAttempt - 1)
      : null;
  const [view, last] = await viewStepApprovals(
    client,
    workspaceId,
    before ? [approval, before] : [approval],
    { person, readsGoal: (row) => readsGoalOf(person, row) },
  );
  if (!view) throw new Error(`step approval ${approval.id} did not read`);
  const content = {
    ...view,
    previous: last
      ? {
          status: last.status,
          settledAt: last.settledAt,
          decidedBy: last.decidedBy,
          rejectReason: last.rejectReason,
        }
      : null,
    upstream: readsGoalOf(person, approval)
      ? await readUpstream(client, workspaceId, approval, view.stepKey)
      : null,
    following:
      approval.status === 'pending'
        ? await readFollowing(client, workspaceId, person, approval, view.stepKey)
        : null,
  };
  return {
    ...content,
    deciderCount: waits(approval)
      ? (
          await listStepApprovalDeciders(
            client,
            workspaceId,
            approval.approver,
            approval.requesterId,
          )
        ).length
      : null,
    cardDigest: cardDigest(content),
  };
}

/** What each Worker step the checkpoint directly depends on reported, in the plan's order. */
async function readUpstream(
  client: PoolClient,
  workspaceId: string,
  approval: StepApprovalRow,
  stepKey: string,
): Promise<NonNullable<StepApprovalCardView['upstream']>> {
  const steps = await listStepRuns(client, workspaceId, approval.goalRunId);
  const asking = steps.find((step) => step.id === approval.stepRunId);
  const plan = asking
    ? await storedPlan(client, workspaceId, approval.goalRunId, asking.introducedInRevision)
    : null;
  const dependsOn = plan?.steps.find((step) => step.key === stepKey)?.dependsOn ?? [];
  const attempts = await listGoalRunStepAttempts(client, workspaceId, approval.goalRunId);
  return dependsOn.flatMap((key) => {
    // The step that is in the plan now; for a request settled long ago, the last one under its key.
    const under = steps.filter((step) => step.stepKey === key && step.kind === 'worker');
    const step = under.find((row) => row.supersededInRevision === null) ?? under.at(-1);
    if (!step) return [];
    const output = attempts.find(
      (attempt) => attempt.stepRunId === step.id && attempt.attempt === step.attemptCount,
    )?.output;
    return [
      {
        stepKey: key,
        output: output
          ? (stepOutputPreview(
              reportedAsRead(output),
              STEP_APPROVAL_OUTPUT_PREVIEW_CHARS,
            ) as Record<string, unknown>)
          : null,
      },
    ];
  });
}

/** What the answer to `approval` lets happen, by the plan in force — a revision may have changed what
 *  waits for a checkpoint it kept. */
async function readFollowing(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  approval: StepApprovalRow,
  stepKey: string,
): Promise<FollowingActions> {
  const goal = await getGoalRun(client, workspaceId, approval.goalRunId);
  const plan = goal?.currentRevision
    ? await storedPlan(client, workspaceId, goal.id, goal.currentRevision)
    : null;
  if (!goal || !plan) {
    throw new Error(`step approval ${approval.id}: the plan in force did not read`);
  }
  return readFollowingActions(
    client,
    workspaceId,
    { person, readsGoal: readsGoalOf(person, approval) },
    approval.requesterId,
    plan,
    stepKey,
    await listStepRuns(client, workspaceId, goal.id),
  );
}

async function storedPlan(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  revision: number,
): Promise<GoalPlan | null> {
  const row = await getPlanRevision(client, workspaceId, goalRunId, revision);
  const parsed = GoalPlanSchema.safeParse(row?.plan);
  return parsed.success ? parsed.data : null;
}

/** What the reader is asked and on what grounds — see the module comment. Names are left out: a
 *  person renamed meanwhile asks nothing else. Params too long for the card are in it whole. */
function cardDigest(
  card: Pick<
    StepApprovalCardView,
    | 'id'
    | 'statement'
    | 'stepKey'
    | 'attempt'
    | 'prompt'
    | 'promptAuthor'
    | 'requester'
    | 'approver'
    | 'previous'
    | 'upstream'
    | 'following'
  >,
): string {
  const { approver, previous } = card;
  const content = {
    id: card.id,
    statement: card.statement,
    stepKey: card.stepKey,
    attempt: card.attempt,
    prompt: card.prompt,
    promptAuthor: card.promptAuthor,
    requester: card.requester.id,
    approver:
      approver.kind === 'gate'
        ? {
            kind: approver.kind,
            gatekeeperId: approver.gatekeeperId,
            requesterMayDecide: approver.requesterMayDecide,
          }
        : { kind: approver.kind },
    previous: previous
      ? {
          status: previous.status,
          decidedBy: previous.decidedBy?.id ?? null,
          rejectReason: previous.rejectReason,
        }
      : null,
    upstream: card.upstream,
    following: card.following && {
      actions: card.following.actions.map(({ gatekeeperName: _name, ...action }) => action),
      elsewhere: card.following.elsewhere,
      paramsDigests: card.following.paramsDigests,
    },
  };
  return `sha256:${createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex')}`;
}

// -------------------------------------------------------------------------------------------
// `list_step_approvals`
// -------------------------------------------------------------------------------------------

/** Same default and ceiling as `list_action_requests` (docs/wire-contract-conventions.md §3). */
export const DEFAULT_STEP_APPROVAL_LIST_LIMIT = 50;
export const MAX_STEP_APPROVAL_LIST_LIMIT = 200;

export interface StepApprovalsPage {
  readonly items: readonly StepApprovalReadView[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

/** A page of the requests `person` has to do with (`STEP_APPROVAL_VIEW_VALUES`), newest first. */
export async function listStepApprovals(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
  filter: {
    readonly view: StepApprovalView;
    readonly limit?: number;
    readonly cursor?: string;
  },
): Promise<StepApprovalsPage> {
  const requested = filter.limit ?? DEFAULT_STEP_APPROVAL_LIST_LIMIT;
  const limit = Math.min(requested, MAX_STEP_APPROVAL_LIST_LIMIT);
  const cursor = decodeCursor(filter.cursor);
  const mine = {
    requested: 'a.requester_id = $2 and $3::uuid[] is not null',
    decided: 'a.decided_by = $2 and $3::uuid[] is not null',
    // `mayAnswerStepApproval`, as a query: the gates are the ones it answers yes for.
    to_decide: `a.status = 'pending' and a.expires_at > clock_timestamp()
       and case a.approver_kind
             when 'requester' then a.requester_id = $2
             else a.gatekeeper_id = any($3::uuid[])
                  and (a.requester_id <> $2 or a.requester_may_decide) end`,
  }[filter.view];
  const result = await client.query<StepApprovalDbRow>(
    `select ${STEP_APPROVAL_ROW_COLUMNS} from step_approvals a
      where a.workspace_id = $1 and ${mine}
        and ($4::timestamptz is null or (a.created_at, a.id) < ($4::timestamptz, $5::uuid))
      order by a.created_at desc, a.id desc
      limit $6`,
    [
      workspaceId,
      person.principalId,
      filter.view === 'to_decide' ? await gatesDecidedBy(client, workspaceId, person) : [],
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      limit + 1,
    ],
  );
  const rows = result.rows.map(mapStepApprovalRow);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await viewStepApprovals(client, workspaceId, page, {
      person,
      readsGoal: (row) => readsGoalOf(person, row),
    }),
    ...(rows.length > limit && last ? { nextCursor: encodeCursor(last.createdAt, last.id) } : {}),
    ...(requested > MAX_STEP_APPROVAL_LIST_LIMIT ? { truncated: true as const } : {}),
  };
}

/** The gates something waits on that `person` may approve actions on. */
async function gatesDecidedBy(
  client: PoolClient,
  workspaceId: string,
  person: StepApprovalPerson,
): Promise<readonly string[]> {
  const asked = await client.query<{ gatekeeper_id: string }>(
    `select distinct gatekeeper_id from step_approvals
      where workspace_id = $1 and status = 'pending' and approver_kind = 'gate'`,
    [workspaceId],
  );
  const gates: string[] = [];
  for (const { gatekeeper_id: gatekeeperId } of asked.rows) {
    const scoped = await approverHasScope(client, workspaceId, person, {
      actionKind: GATEKEEPER_GRANT_CAPABILITY,
      resourceScope: gatekeeperId,
    });
    if (scoped) gates.push(gatekeeperId);
  }
  return gates;
}

// The keyset cursor `list_goals` uses, a private copy like the others: `created_at` is whole
// milliseconds here (`openStepApproval`), so the ISO string carries it exactly.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

/** One that does not parse reads as no cursor (the first page), never a 500 — as every list's. */
function decodeCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  const [createdAt = '', id = ''] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !UUID_PATTERN.test(id)) return null;
  return { createdAt, id };
}
