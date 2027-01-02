import type {
  EvalCaseContent,
  EvalCaseKind,
  EvalRunKind,
  EvalSealHoldStatus,
  GoalStatsWire,
  PublishEvaluationReview,
  SkillDetailWire,
  SkillStatsWire,
} from '@nexttime/shared';
import {
  type DraftEvaluationActor,
  type EvalSuiteActor,
  addEvalCase,
  addEvalFixtureGate,
  afterDraftEvaluationCancel,
  afterDraftEvaluationStart,
  cancelDraftEvaluation,
  checkPublishEvidence,
  createEvalSuite,
  dispatchEvalTrials,
  editEvalCase,
  evalBudgetWire,
  getDraftEvaluation,
  getEvalCase,
  getEvalRun,
  getEvalSuite,
  listDraftEvaluations,
  listEvalRuns,
  listEvalSuites,
  listSealHolds,
  readEvalBudget,
  readSkillPublishEvidence,
  readSkillPublishRecord,
  readSkillPublishStats,
  readSkillPublishVerdicts,
  releaseSealHold,
  removeEvalFixtureGate,
  repinEvalSuite,
  retireEvalCase,
  startCaseTrial,
  startCaseTrialTask,
  startDraftEvaluation,
  syncEvalFixtureGate,
} from '../eval/index.js';
import {
  readActionApprovalTimes,
  readCheckpointTimes,
  readGoalOutcomeStats,
} from '../goal/index.js';
import { type StatsPeriod, readDelegationStats } from '../task/index.js';
import { ForbiddenError } from './authorize.js';
import {
  type CapabilityHandler,
  type CapabilityHandlerContext,
  publishActorOf,
} from './capability-handler.js';

/**
 * application/gateway/eval-handlers: the `evaluation` capabilities (S10 E3-1a, cases E3-1b) — an
 * evaluation suite's reads and the changes that make its versions (`application/eval`, which holds
 * every rule). The only gateway file allowed to import `application/eval` (`.dependency-cruiser.cjs`):
 * every capability here is human-channel and made for a person (I-E4), so the registry and dispatch
 * have already refused a Handle, an agent and a service Principal before a handler runs. dispatch's
 * per-call AuditRecord carries the params (a reason redacted like every audited param) but for a
 * case's content, which it withholds (`auditWithheldParamKeys`: a case is read through
 * `get_eval_case` only); the suite's own history is `eval_suite_changes`. E3-2a: a run is started
 * here (`start_eval_case_trial`, its Task started after the commit) and read here; its trials are
 * scored by `application/eval`'s runner, which the composition root ticks. E3-2b: a draft
 * evaluation is started (its first trials started after the commit), read and cancelled (its
 * running Tasks terminated after the commit) here; who may see one is `application/eval`'s rule,
 * by the caller's role. E3-2c: the evaluation seal's pauses are listed (the owner and auditors, by
 * the registry's minRole) and released (the owner) here. E3-3: a Skill draft's evaluations are
 * read as the evidence for its publish (`get_skill_publish_evidence`), and `publish_skill` — not
 * an evaluation capability, so open to a service Principal too — is wrapped here
 * (`withPublishEvidence`) to check what its caller reviewed against them. RS4: `get_goal_stats` is
 * here too, for the publishes it counts by what their evaluation had found.
 */

function personOf(capability: string, ctx: CapabilityHandlerContext | undefined): EvalSuiteActor {
  if (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human') {
    // The registry makes every evaluation capability human-channel and `actsForPerson`; reaching
    // here without a person is a wiring bug, not a caller to serve.
    throw new Error(
      `${capability}: no person in context (an evaluation capability is for people only)`,
    );
  }
  return { principalId: ctx.principal.id };
}

/** The person, with their role — who may see a draft evaluation depends on it. */
function viewerOf(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): DraftEvaluationActor {
  const person = personOf(capability, ctx);
  const role = ctx?.principal?.role;
  if (!role) throw new Error(`${capability}: no role in context`);
  return { principalId: person.principalId, role };
}

function suiteResult(suite: { readonly id: string }, result: unknown) {
  return { result, resourceType: 'eval_suite', resourceId: suite.id };
}

export const listEvalSuitesHandler: CapabilityHandler = async (
  client,
  workspaceId,
  _params,
  ctx,
) => {
  personOf('list_eval_suites', ctx);
  return { result: { items: await listEvalSuites(client, workspaceId) } };
};

export const getEvalSuiteHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  personOf('get_eval_suite', ctx);
  const { suiteId } = params as { suiteId: string };
  const suite = await getEvalSuite(client, workspaceId, suiteId);
  return suiteResult(suite, suite);
};

export const createEvalSuiteHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    name: string;
    description?: string;
    workerDefinitionId: string;
    workerDefinitionVersion: number;
  };
  const suite = await createEvalSuite(
    client,
    workspaceId,
    personOf('create_eval_suite', ctx),
    input,
  );
  return suiteResult(suite, suite);
};

export const repinEvalSuiteHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const target = params as {
    suiteId: string;
    suiteVersion: number;
    workerDefinitionVersion: number;
    reason?: string;
  };
  const suite = await repinEvalSuite(
    client,
    workspaceId,
    personOf('repin_eval_suite', ctx),
    target,
  );
  return suiteResult(suite, suite);
};

export const addEvalFixtureGateHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const target = params as { suiteId: string; suiteVersion: number; gatekeeperId: string };
  const suite = await addEvalFixtureGate(
    client,
    workspaceId,
    personOf('add_eval_fixture_gate', ctx),
    target,
  );
  return suiteResult(suite, suite);
};

export const syncEvalFixtureGateHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const target = params as { suiteId: string; suiteVersion: number; gatekeeperId: string };
  const suite = await syncEvalFixtureGate(
    client,
    workspaceId,
    personOf('sync_eval_fixture_gate', ctx),
    target,
  );
  return suiteResult(suite, suite);
};

export const removeEvalFixtureGateHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const target = params as {
    suiteId: string;
    suiteVersion: number;
    gatekeeperId: string;
    reason: string;
  };
  const suite = await removeEvalFixtureGate(
    client,
    workspaceId,
    personOf('remove_eval_fixture_gate', ctx),
    target,
  );
  return suiteResult(suite, suite);
};

export const getEvalCaseHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  personOf('get_eval_case', ctx);
  const { suiteId, caseId } = params as { suiteId: string; caseId: string };
  const evalCase = await getEvalCase(client, workspaceId, suiteId, caseId);
  return { result: evalCase, resourceType: 'eval_case', resourceId: evalCase.id };
};

export const addEvalCaseHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const target = params as { suiteId: string; suiteVersion: number } & EvalCaseKind &
    EvalCaseContent;
  const suite = await addEvalCase(client, workspaceId, personOf('add_eval_case', ctx), target);
  return suiteResult(suite, suite);
};

export const editEvalCaseHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const target = params as {
    suiteId: string;
    suiteVersion: number;
    caseId: string;
    reason: string;
  } & EvalCaseContent;
  const suite = await editEvalCase(client, workspaceId, personOf('edit_eval_case', ctx), target);
  return suiteResult(suite, suite);
};

export const retireEvalCaseHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const target = params as {
    suiteId: string;
    suiteVersion: number;
    caseId: string;
    reason: string;
  };
  const suite = await retireEvalCase(
    client,
    workspaceId,
    personOf('retire_eval_case', ctx),
    target,
  );
  return suiteResult(suite, suite);
};

// ----- runs (E3-2a) ----------------------------------------------------------------------------

/** Starts the run in this call's transaction; its Task is started once that commits, and the run
 *  as it is then is the result. */
export const startEvalCaseTrialHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const actor = personOf('start_eval_case_trial', ctx);
  const target = params as { suiteId: string; suiteVersion: number; caseId: string };
  const started = await startCaseTrial(client, workspaceId, actor, target);
  return {
    result: started.run,
    resourceType: 'eval_run',
    resourceId: started.run.id,
    auditPayload: { taskId: started.task.task.id },
    afterCommit: (pool) => startCaseTrialTask(pool, workspaceId, actor, started),
  };
};

export const getEvalRunHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const viewer = viewerOf('get_eval_run', ctx);
  const { runId } = params as { runId: string };
  const run = await getEvalRun(client, workspaceId, runId, viewer);
  // The suite, so the console's audit row links to it.
  return {
    result: run,
    resourceType: 'eval_run',
    resourceId: run.id,
    auditPayload: { suiteId: run.suiteId },
  };
};

export const listEvalRunsHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const viewer = viewerOf('list_eval_runs', ctx);
  const filter = params as { suiteId: string; caseId?: string; kind?: EvalRunKind };
  return {
    result: { items: await listEvalRuns(client, workspaceId, viewer, filter) },
    resourceType: 'eval_suite',
    resourceId: filter.suiteId,
  };
};

export const getEvalBudgetHandler: CapabilityHandler = async (
  client,
  workspaceId,
  _params,
  ctx,
) => {
  personOf('get_eval_budget', ctx);
  return { result: evalBudgetWire(await readEvalBudget(client, workspaceId)) };
};

export const startDraftEvaluationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const actor = viewerOf('start_draft_evaluation', ctx);
  const target = params as {
    skillId: string;
    version: number;
    draftDigest: string;
    suiteId: string;
    suiteVersion: number;
    mechanism?: string;
  };
  const started = await startDraftEvaluation(client, workspaceId, actor, target);
  return {
    result: started.evaluation,
    resourceType: 'draft_evaluation',
    resourceId: started.evaluation.id,
    auditPayload: started.audit,
    afterCommit: (pool) =>
      afterDraftEvaluationStart(pool, workspaceId, actor, started.evaluation.id),
  };
};

export const getDraftEvaluationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const viewer = viewerOf('get_draft_evaluation', ctx);
  const { evaluationId } = params as { evaluationId: string };
  const evaluation = await getDraftEvaluation(client, workspaceId, viewer, evaluationId);
  return { result: evaluation, resourceType: 'draft_evaluation', resourceId: evaluation.id };
};

export const listDraftEvaluationsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const viewer = viewerOf('list_draft_evaluations', ctx);
  const { skillId, suiteId } = params as { skillId?: string; suiteId?: string };
  return {
    result: {
      items: await listDraftEvaluations(client, workspaceId, viewer, { skillId, suiteId }),
    },
  };
};

export const cancelDraftEvaluationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const actor = viewerOf('cancel_draft_evaluation', ctx);
  const { evaluationId } = params as { evaluationId: string };
  const cancelled = await cancelDraftEvaluation(client, workspaceId, actor, evaluationId);
  return {
    result: cancelled.evaluation,
    resourceType: 'draft_evaluation',
    resourceId: evaluationId,
    auditPayload: { runningTaskCount: cancelled.taskIds.length },
    afterCommit: (pool) => afterDraftEvaluationCancel(pool, workspaceId, actor, cancelled),
  };
};

export const listEvalSealHoldsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  personOf('list_eval_seal_holds', ctx);
  const filter = params as { status?: EvalSealHoldStatus };
  return { result: { items: await listSealHolds(client, workspaceId, filter) } };
};

export const releaseEvalSealHoldHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const actor = personOf('release_eval_seal_hold', ctx);
  const target = params as { holdId: string; reason: string };
  const hold = await releaseSealHold(client, workspaceId, actor, target);
  return {
    result: hold,
    resourceType: 'eval_seal_hold',
    resourceId: hold.id,
    auditPayload: { heldPrincipalId: hold.principal.id },
    // The evaluation Principal's queued trials wait for its release; start them now rather than at
    // the next tick.
    ...(hold.principal.evaluation
      ? {
          afterCommit: async (pool) => {
            await dispatchEvalTrials(pool, { workspaceId }).catch(() => 0);
            return hold;
          },
        }
      : {}),
  };
};

export const getSkillPublishEvidenceHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const viewer = viewerOf('get_skill_publish_evidence', ctx);
  const target = params as { skillId: string; version: number; draftDigest: string };
  return {
    result: await readSkillPublishEvidence(client, workspaceId, viewer, target),
    resourceType: 'skill',
    resourceId: target.skillId,
  };
};

/**
 * S10 E3-3 (§5.5 结果去哪, I-E3): `publish_skill` with the draft's evaluations as the evidence it
 * names. `publish` (skill-procedure-handlers.ts) publishes first — the draft's row locked, none of
 * its evaluations running (application/worker `publishSkill`) — then, in the same transaction,
 * what the caller reviewed (`evaluationReview`) is checked against the evidence now
 * (application/eval `checkPublishEvidence`): a throw rolls the publish back. Only a person
 * acknowledges an evaluation's failures — a service Principal's API key also authenticates on the
 * human channel (the `absentAnswersReviewed` rule, operation-manifest-handlers.ts). The audit
 * record adds the evidence (`evaluation`: its id, verdict, reason, how many failures were
 * acknowledged); the acknowledgements and their reasons are in its params.
 */
export function withPublishEvidence(publish: CapabilityHandler): CapabilityHandler {
  return async (client, workspaceId, params, ctx) => {
    const { skillId, version, draftDigest, evaluationReview } = params as {
      skillId: string;
      version: number;
      draftDigest: string;
      evaluationReview?: PublishEvaluationReview;
    };
    if (
      (evaluationReview?.acknowledgements?.length ?? 0) > 0 &&
      (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human')
    ) {
      throw new ForbiddenError(
        "publish_skill: only a person (a human Principal on the human channel) acknowledges an evaluation's failures (evaluationReview.acknowledgements)",
      );
    }
    const published = await publish(client, workspaceId, params, ctx);
    const publisher = publishActorOf('publish_skill', ctx);
    const audit = await checkPublishEvidence(
      client,
      workspaceId,
      { principalId: publisher.principalId, role: publisher.role },
      { skillId, version, draftDigest },
      evaluationReview,
    );
    return { ...published, auditPayload: { ...published.auditPayload, ...audit } };
  };
}

/**
 * Legacy 539: `get_skill` with what a published version was published on — the evaluation, the
 * failures acknowledged and their reasons, read back from that version's own `publish_skill`
 * audit record (application/eval `readSkillPublishRecord`; null for a draft, and for a version
 * published before E3-3 or by a path that records no evidence). `getSkill`
 * (skill-procedure-handlers.ts) reads the version first, under its own visibility rule; the record
 * is added for a person only — a human Principal on the human channel, as `withPublishEvidence`
 * and every `actsForPerson` capability judge one (review #501 on #1563: a service Principal's API
 * key also authenticates on the human channel, and `get_draft_evaluation` refuses it). A Handle's
 * or a service Principal's result is left as it was, with no `publishEvidence` at all: no one but
 * a person is told of an evaluation's cases or reasons (§3.3 I-E4, §5.5 封闭), which is also why
 * this lives here and not beside `getSkill`.
 */
export function withSkillPublishRecord(getSkill: CapabilityHandler): CapabilityHandler {
  return async (client, workspaceId, params, ctx) => {
    const read = await getSkill(client, workspaceId, params, ctx);
    const skill = read.result as SkillDetailWire | null;
    if (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human' || skill === null) return read;
    return {
      ...read,
      result: {
        ...skill,
        publishEvidence:
          skill.status === 'draft'
            ? null
            : await readSkillPublishRecord(client, workspaceId, skill.id, skill.version),
      },
    };
  };
}

/**
 * RS4-2 (docs/goal-stats-read-models-design-2027-01-01.md §3.3): `get_skill_stats` with what the
 * evaluation each version was published on had found, beside how the version did since. For a
 * person only, as {@link withSkillPublishRecord} and for its reason; anyone else's result has no
 * `publishEvidence`.
 */
export function withSkillPublishVerdicts(getSkillStats: CapabilityHandler): CapabilityHandler {
  return async (client, workspaceId, params, ctx) => {
    const read = await getSkillStats(client, workspaceId, params, ctx);
    const stats = read.result as SkillStatsWire | null;
    if (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human' || stats === null) return read;
    const verdicts = await readSkillPublishVerdicts(client, workspaceId, stats.skillId);
    const result: SkillStatsWire = {
      ...stats,
      versions: stats.versions.map((row) => ({
        ...row,
        publishEvidence: verdicts.get(row.version) ?? null,
      })),
    };
    return { ...read, result };
  };
}

/**
 * RS4 and AN5: `get_goal_stats` — each part counted when read by the module that owns its records,
 * over one period. `@nexttime/shared` `wire/goal-stats.ts` has the counting rules,
 * docs/goal-stats-read-models-design-2027-01-01.md why.
 */
export const getGoalStatsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const period = params as StatsPeriod;
  const goals = await readGoalOutcomeStats(client, workspaceId, period);
  const result: GoalStatsWire = {
    from: period.from ?? null,
    before: period.before ?? null,
    ...goals,
    actionApprovals: await readActionApprovalTimes(client, workspaceId, period),
    checkpoints: await readCheckpointTimes(client, workspaceId, period),
    skillPublishes: await readSkillPublishStats(client, workspaceId, period),
    delegation: await readDelegationStats(client, workspaceId, period),
  };
  return { result, resourceType: 'workspace', resourceId: workspaceId };
};
