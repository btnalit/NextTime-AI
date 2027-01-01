import { z } from 'zod';
import { ToolCallMessageContentSchema } from '../chat-message-content.js';
import {
  ActionRequestFailureKindSchema,
  ActionRequestStatusSchema,
  HandoffJudgmentReasonSchema,
  TaskNotContinuedReasonSchema,
  TaskPurposeSchema,
  TaskStatusSchema,
  WorkerRunStatusSchema,
} from '../enums.js';
import { OutputProblemSchema } from '../output-schema.js';
import {
  ObjectiveOutcomeWireSchema,
  SkillLoadWireSchema,
  TurnAttributionWireSchema,
} from './attribution.js';
import {
  ActionRequestReconciliationWireSchema,
  ActionRequestTargetWireSchema,
} from './governance.js';
import { FromTriggerWireSchema } from './trigger.js';

/**
 * wire/task: Task / WorkerRun wire shapes (docs/wire-contract-conventions.md §5, S3.7) — mirrors
 * `application/gateway/handlers.ts`'s `toWireTask`/`toWireWorkerRun`/`toWireInvokeWorkerResult`
 * (already ISO-string clean, no wire fix needed). Reused by `get_task`/`list_tasks`/`invoke_worker`
 * result schemas and by the `task.updated` WS push event (`packages/shared/src/events.ts`), a
 * same-shape subset per §3.
 */

/** S11 W1a: what worker-supervisor reported about the container it started for a WorkerRun —
 *  the image reference it used, the image id that resolved to, the image's own version labels
 *  (`null` when the image carries none) and the digest of the `models.json` the container mounted
 *  (`null` when the supervisor could not read it). */
export const RunRuntimeReportWireSchema = z
  .object({
    imageRef: z.string(),
    imageId: z.string(),
    piVersion: z.string().nullable(),
    platformExtensionVersion: z.string().nullable(),
    builtFrom: z.string().nullable(),
    modelsConfigDigest: z.string().nullable(),
  })
  .strict();
export type RunRuntimeReportWire = z.infer<typeof RunRuntimeReportWireSchema>;

/**
 * S11 W1a 运行指纹: what a WorkerRun ran with, recorded once and never changed (the kernel's half
 * when it created the run, the supervisor's half when the run started).
 *   - `model`: `null` when neither the WorkerDefinition nor the requester named one — pi then took
 *     its default from the `models.json` in `runtime.modelsConfigDigest`.
 *   - `image`: the runtime image the kernel asked for; `null` = worker-supervisor's default.
 *   - `systemPromptDigest`: sha256 of the composed system prompt (never the prompt itself); `null`
 *     = none composed, the image's default prompt.
 *   - `kernelVersion`: the platform build that started the run (`KERNEL_VERSION`).
 *   - `runtime`: `null` when the supervisor reported nothing — the run never started.
 *   - `environmentDigest`: the key runs are grouped by when their outcomes are compared (`v1:`
 *     sha256 over the WorkerDefinition version, the effective model, the image id, the platform
 *     build and the prompt digest). `null` when one of those is unknown.
 */
export const RunEnvironmentWireSchema = z
  .object({
    definition: z.object({ id: z.string(), version: z.number().int().positive() }).strict(),
    model: z.string().nullable(),
    image: z.string().nullable(),
    systemPromptDigest: z.string().nullable(),
    kernelVersion: z.string(),
    runtime: RunRuntimeReportWireSchema.nullable(),
    environmentDigest: z.string().nullable(),
  })
  .strict();
export type RunEnvironmentWire = z.infer<typeof RunEnvironmentWireSchema>;

export const WorkerRunWireSchema = z
  .object({
    id: z.string(),
    status: WorkerRunStatusSchema,
    containerId: z.string().nullable(),
    depth: z.number().int().nonnegative(),
    attempt: z.number().int().nonnegative(),
    startedAt: z.string(),
    terminatedAt: z.string().nullable(),
    /** S10 E1: the Skill versions this run loaded (`worker_run_skills`). `null` = not recorded (a
     *  run from before E1); `[]` = recorded, no Skill loaded. */
    skills: z.array(SkillLoadWireSchema).nullable(),
    /** S11 W1a: `null` = not recorded (a run from before W1a). */
    environment: RunEnvironmentWireSchema.nullable(),
  })
  .strict();
export type WorkerRunWire = z.infer<typeof WorkerRunWireSchema>;

/** S11 GO5d-1: a report a goal step's attempt made that its output contract refused
 *  (`report_task_result` 400) — the output as sent (`null` when the report carried none), where it
 *  did not match (at most `MAX_OUTPUT_PROBLEMS`, `problemCount` exact) and when. The last one is
 *  kept on the Task; an attempt that never reports an accepted result ends `no_result`. */
export const RejectedOutputWireSchema = z
  .object({
    output: z.record(z.string(), z.unknown()).nullable(),
    problems: z.array(OutputProblemSchema),
    problemCount: z.number().int().nonnegative(),
    at: z.string(),
  })
  .strict();
export type RejectedOutputWire = z.infer<typeof RejectedOutputWireSchema>;

/** Legacy 968: one ObjectType of a Worker's vocabulary (`TaskWireSchema.ontologyVocabulary`). */
export const VocabularyObjectTypeWireSchema = z
  .object({
    name: z.string(),
    /** `null` when the ObjectType declares no identity key. */
    identityKey: z.array(z.string()).nullable(),
    relevant: z.boolean(),
  })
  .strict();

/** Legacy 968: one LinkType signature of a Worker's vocabulary; `*` at an end accepts any type. */
export const VocabularyLinkTypeWireSchema = z
  .object({
    name: z.string(),
    domain: z.string(),
    range: z.string(),
    relevant: z.boolean(),
  })
  .strict();

export const WorkerVocabularyWireSchema = z
  .object({
    objectTypes: z.array(VocabularyObjectTypeWireSchema),
    linkTypes: z.array(VocabularyLinkTypeWireSchema),
    omittedObjectTypes: z.number().int().nonnegative(),
    omittedLinkTypes: z.number().int().nonnegative(),
  })
  .strict();
export type WorkerVocabularyWire = z.infer<typeof WorkerVocabularyWireSchema>;

/** S11 GO5d-1: the attempt of the same goal step this one redoes — one that ended without an
 *  accepted result (`no_result`): its Task, its number and the last report its output contract
 *  refused (`null` when it reported none). Recorded when the attempt starts, so the Worker reads
 *  what to fix. */
export const ReworkOfWireSchema = z
  .object({
    taskId: z.string(),
    attempt: z.number().int().positive(),
    rejectedOutput: RejectedOutputWireSchema.nullable(),
  })
  .strict();
export type ReworkOfWire = z.infer<typeof ReworkOfWireSchema>;

/** Legacy 967 stage 3 (W3-3d): how many of its chain's execute requests a continuation is shown,
 *  the newest. */
export const CHAIN_ACTION_REQUESTS_SHOWN = 50;

/** Legacy 967 stage 3 (W3-3d, design §4.6 「执行类请求」): an execute request a segment of the chain
 *  raised (`request_action`) — its Task's Worker or a Worker of a Task it started; `taskId` is the
 *  Task that raised it — and where it stands. The target as the request records it
 *  (`ActionRequestTargetWireSchema`); never its params. */
export const ChainActionRequestWireSchema = z
  .object({
    id: z.string(),
    taskId: z.string(),
    gatekeeperId: z.string(),
    operation: z.string(),
    status: ActionRequestStatusSchema,
    failureKind: ActionRequestFailureKindSchema.nullable(),
    target: ActionRequestTargetWireSchema.nullable(),
    /** Present once a `failed` + `outcome_unknown` request was reconciled. */
    reconciliation: ActionRequestReconciliationWireSchema.optional(),
  })
  .strict();
export type ChainActionRequestWire = z.infer<typeof ChainActionRequestWireSchema>;

/** Legacy 967 stage 3 (W3-2, `docs/tool-result-and-budget-design-2026-11-27.md` §4.6): the Task
 *  this one continues and what it handed off — its report's `summary`, `findings` and the
 *  `unfinished` items it listed — as its result stores them (scrubbed at write). A continuation
 *  is a fresh run on the same input; this is where it picks up. W3-3d: and the `output` that report
 *  gave, if any, and the execute requests the chain raised (`actionRequests`: the newest
 *  {@link CHAIN_ACTION_REQUESTS_SHOWN}, oldest first; `moreActionRequests`, how many older ones are
 *  left out, only when some are) — so the continuation does not ask again for what already ran,
 *  waits on or was refused. */
export const ContinuationOfWireSchema = z
  .object({
    taskId: z.string(),
    summary: z.string(),
    findings: z.array(z.string()).optional(),
    unfinished: z.array(z.string()),
    output: z.record(z.string(), z.unknown()).optional(),
    actionRequests: z.array(ChainActionRequestWireSchema),
    moreActionRequests: z.number().int().positive().optional(),
  })
  .strict();
export type ContinuationOfWire = z.infer<typeof ContinuationOfWireSchema>;

/** Legacy 967 stage 3 (W3-4, design §4.6 「能看见」): one segment of a chain — a Task that handed
 *  off near its budget, the Tasks that continued it, and so on (`tasks.continued_from`). What it
 *  used, counted and was given; the kernel's judgment of its handoff; and what came after it. */
export const TaskChainSegmentWireSchema = z
  .object({
    taskId: z.string(),
    status: TaskStatusSchema,
    tokenBudget: z.number().nullable(),
    tokensUsed: z.number(),
    tokensCounted: z.number(),
    createdAt: z.string(),
    /** The kernel's judgment of the handoff it reported (task/0020): `pending` until the judgment
     *  is written, then `judged` with its verdict. Absent while it has reported no unfinished
     *  items. */
    handoff: z
      .discriminatedUnion('state', [
        z.object({ state: z.literal('pending') }).strict(),
        z
          .object({
            state: z.literal('judged'),
            nearLine: z.boolean(),
            reason: HandoffJudgmentReasonSchema,
          })
          .strict(),
      ])
      .optional(),
    /** What came after it: the segment that continues it (`continued`), or the platform's decision
     *  not to and why (`not_continued`, the `task.not_continued` audit's reason). Absent while
     *  nothing is decided after it — it is still running, handed nothing off, was judged not near
     *  its line, or is a goal step's attempt, whose goal decides (on the goal's page). */
    next: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('continued'), taskId: z.string() }).strict(),
        z
          .object({
            kind: z.literal('not_continued'),
            reason: TaskNotContinuedReasonSchema,
            /** For `continuations`: the limit it ran into, as the `task.not_continued` audit
             *  recorded it — 0 is continuations turned off for the workspace. */
            maxContinuations: z.number().int().nonnegative().optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();
export type TaskChainSegmentWire = z.infer<typeof TaskChainSegmentWireSchema>;

/** Legacy 967 stage 3 (W3-4): the most segments a chain is read with — `task.max_continuations`
 *  is at most 10, so a chain has at most 11. */
export const TASK_CHAIN_SEGMENTS_READ = 20;

/** Legacy 967 stage 3 (W3-4): the chain a Task belongs to, first segment to last — the same from
 *  whichever segment it is read. One person's work (task/0021): whoever may read one segment may
 *  read them all. */
export const TaskChainWireSchema = z
  .object({ segments: z.array(TaskChainSegmentWireSchema).min(1) })
  .strict();
export type TaskChainWire = z.infer<typeof TaskChainWireSchema>;

/**
 * C-038: the GoalRun a Task works for, and its place in it — so a reader gets from the Task back to
 * the goal. `planRevision` is the revision the Task runs under. A Task of a goal is exactly one of
 * three (task/0014), told apart by the Task's `purpose`:
 *   - a step's (`purpose` `null`): `stepKey`, the step's key in that revision — an attempt of it, or
 *     a child Task its Worker started;
 *   - a planning Task (`planning`): neither of the below;
 *   - a review Task (`review`): `checkKey` and `round`, the acceptance check it scores for and that
 *     check's verification round.
 * A reference only: whether the acceptance passed is the goal's to say (`get_goal`).
 */
export const TaskGoalRunWireSchema = z
  .object({
    goalRunId: z.string(),
    planRevision: z.number().int().positive(),
    stepKey: z.string().optional(),
    checkKey: z.string().optional(),
    round: z.number().int().positive().optional(),
  })
  .strict();
export type TaskGoalRunWire = z.infer<typeof TaskGoalRunWireSchema>;

export const TaskWireSchema = z
  .object({
    id: z.string(),
    status: TaskStatusSchema,
    onBehalfOf: z.string(),
    workerDefinitionId: z.string(),
    workerDefinitionVersion: z.number().int().positive(),
    input: z.unknown().optional(),
    result: z.unknown().optional(),
    tokenBudget: z.number().nullable(),
    /** What the Task's calls used, in full: input, output, cache read and cache write. */
    tokensUsed: z.number(),
    /** Legacy 967 stage 2: what they counted against `tokenBudget` — a cache re-read at
     *  `cacheReadPermille` thousandths, rounded up per call (`countedTokens`). The budget's 80%
     *  warning and its stop read this amount, never more than `tokensUsed`. */
    tokensCounted: z.number(),
    /** The weight a cache re-read counts at, in thousandths (`CACHE_READ_PERMILLE`), so a Worker
     *  counts its own calls as the kernel does. */
    cacheReadPermille: z.number().int().min(0).max(1000),
    durationLimitSec: z.number().nullable(),
    failureReason: z.string().nullable(),
    createdAt: z.string(),
    completedAt: z.string().nullable(),
    failedAt: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    workerRuns: z.array(WorkerRunWireSchema),
    /** S10 E1: `Turn --generated--> Task` (`tasks.created_by_activity_id`). A nested Worker's Task
     *  carries its root Task's Turn. `null` = no Turn (human channel, a call outside any Turn, or
     *  a nested Task from before E1). */
    turnId: z.string().nullable(),
    /** That Turn's attribution — the Procedure its entry agent claimed to follow and the
     *  requester's objective outcome. `null` when `turnId` is null or the Turn's Chat is not
     *  visible to the caller (a private Chat of someone else). */
    turn: TurnAttributionWireSchema.nullable(),
    /** S10 E1: the Task's own objective outcome, reported from a Procedure's `verify` step by the
     *  entry agent (`report_task_outcome`). `null` = unknown. */
    objectiveOutcome: ObjectiveOutcomeWireSchema.nullable(),
    /** S11 GO5d-1: the output schema of the goal step this Task is an attempt of — what its
     *  result's `output` is held to (`output-schema.ts`). `null` = none asked (not a step's attempt,
     *  or a step that declares none). */
    outputSchema: z.record(z.string(), z.unknown()).nullable(),
    /** S11 GO5d-1: the last report of this Task its output contract refused, if any. */
    rejectedOutput: RejectedOutputWireSchema.nullable(),
    /** S11 GO5d-1: the earlier attempt of the step this one redoes, if it is a rework. */
    reworkOf: ReworkOfWireSchema.nullable(),
    /** Legacy 967 stage 3 (W3-2): only in `get_task`'s answer — the Task this one continues and its
     *  handoff (`tasks.continued_from`, task/0021). Absent for a Task that continues nothing, and
     *  from `list_tasks`. */
    continuationOf: ContinuationOfWireSchema.optional(),
    /** Legacy 967 stage 3 (W3-4): the Task this one continues (`tasks.continued_from`), in
     *  `get_task` and `list_tasks` alike. Absent for a Task that continues nothing. */
    continuedFrom: z.string().optional(),
    /** Legacy 967 stage 3 (W3-3): the Task that continues this one (its `continuationOf` names
     *  this one back). Absent while nothing continues it. W3-4: in `list_tasks` too, so a reader
     *  shows a chain as one piece of work. */
    continuedBy: z.string().optional(),
    /** Legacy 967 stage 3 (W3-4): only in `get_task`'s answer — the chain this Task belongs to,
     *  when it continues one, is continued, or reported a handoff. Absent otherwise, and from
     *  `list_tasks`. */
    chain: TaskChainWireSchema.optional(),
    /** S11 GO11: the only Gatekeepers this Task's Workers may observe through, fixed when the Task
     *  was created — `[]` = none at all. `null` = the Task sets no scope: its Workers observe what
     *  the member's agent may. */
    observeScope: z.array(z.string()).nullable(),
    /** S10 E3-2a: `evaluation` — a run of an evaluation case (the console shows its result under
     *  治理 → 评测); `null` — ordinary work. */
    purpose: TaskPurposeSchema.nullable(),
    /** S11 AA5a-1 (plan §5.2 I-A7, the AA5 plan's F2): the admin agent session that started this
     *  Task through `invoke_worker` in its trial workspace — the Task's `onBehalfOf` is the
     *  administrator's own Principal, so this is what says the agent started it, not the person.
     *  Fixed when the Task is created (task 0013). Absent for every other Task. */
    adminAgentSessionId: z.string().optional(),
    /** Legacy 761: only in `get_task`'s answer to one of this Task's own WorkerRun Handles — the
     *  capability names that Handle's verified scope holds, so the Worker skips a call the kernel
     *  would refuse as `not_in_scope` (its `search` for context, when its definition grants none).
     *  It describes the grant, never widens it: every call is still authorized against the same
     *  scope. Absent for every other caller, from `list_tasks` (which shares this shape), and
     *  from kernels before legacy 761. */
    callerCapabilities: z.array(z.string()).optional(),
    /** Legacy 968: likewise only for one of this Task's own WorkerRun Handles — the vocabulary its
     *  `factsToAssert` are written with: the workspace's published ObjectTypes (with the identity
     *  key an `{objectType, identity}` ref names an Object by) and LinkType signatures, less the
     *  platform meta-ontology a Handle may not write; `relevant` ones first, those an Operation the
     *  Handle may call reads or writes (`*`, any type, counts as one); at most 100 ObjectTypes and
     *  200 signatures, the rest counted in `omitted*`. `null` when the workspace has published no
     *  ontology, so no Link it writes is checked. Empty, ontology or not, for a Worker not declared
     *  to write Facts (legacy 1186): its report's are all refused. Absent for an evaluation trial's
     *  Worker, whose world is the suite's fixtures (review #501 on #1633). */
    ontologyVocabulary: WorkerVocabularyWireSchema.nullable().optional(),
    /** C-006 (TR1 contract): the scheduled task (Trigger) run whose goal this Task works for.
     *  Absent on every other Task. Set from TR4 on. */
    fromTrigger: FromTriggerWireSchema.optional(),
    /** C-038: the goal this Task works for. Absent on a Task of no goal, and for a reader who may not
     *  read that goal (`get_goal`'s own rule) — the two are not told apart. A Worker's Handle holds
     *  no goal read, so a Worker never gets it, on its own Task either. */
    goalRun: TaskGoalRunWireSchema.optional(),
  })
  .strict();
export type TaskWire = z.infer<typeof TaskWireSchema>;

/** `invoke_worker`'s result (`toWireInvokeWorkerResult`) — a created-resource projection of
 *  `InvokeWorkerResult` (application/task/invoke.ts), not a full `TaskWireSchema`: `id` (not a
 *  full Task row — the Task/WorkerRun have just been created and `wait:false` returns immediately,
 *  §2 "创建/提议类 capability 的结果 = 被创建的资源对象"), `workerRunId` a `<resource>Id` reference
 *  to the sibling WorkerRun, plus (once `wait:true` resolves) the terminal `result`/
 *  `failureReason`. */
export const InvokeWorkerResultWireSchema = z
  .object({
    id: z.string(),
    workerRunId: z.string(),
    status: TaskStatusSchema,
    result: z.unknown().optional(),
    // `toWireInvokeWorkerResult` (handlers.ts) only omits this key when the internal
    // `InvokeWorkerResult.failureReason` is `undefined` — an explicit `null` (its type is
    // `string | null | undefined`) still spreads through as a literal `null` value.
    failureReason: z.string().nullable().optional(),
  })
  .strict();
export type InvokeWorkerResultWire = z.infer<typeof InvokeWorkerResultWireSchema>;

/** `cancel_task`'s result — `{id, status}` only (handlers.ts's `cancelTaskHandler`). */
export const CancelTaskResultWireSchema = TaskWireSchema.pick({ id: true, status: true });

/** One `factsToAssert[]` entry the kernel refused and recorded instead of writing
 *  (application/task/result.ts `RejectedResultFact`): `index` is its position in the contract,
 *  `reason` the kernel's own reason (the ontology guard's, `meta_ontology_type`, `object_not_found`,
 *  `assert_fact_not_declared`), the ontology fields present for the guard's reasons, `detail` a
 *  sentence. Every string is the bounded, visible echo `tasks.result` stores (legacy 232). */
export const ReportedFactRejectionWireSchema = z
  .object({
    index: z.number().int().nonnegative(),
    linkType: z.string(),
    reason: z.string(),
    sourceType: z.string().optional(),
    targetType: z.string().optional(),
    expected: z.array(z.string()).optional(),
    /** Legacy 968, `undeclared_link_type` only: the LinkType signatures the workspace's published
     *  ontology declares between the two endpoint types, either way round, as
     *  `name: domain -> range` (at most 20) — what the entry could have named instead. */
    declaredBetween: z.array(z.string()).optional(),
    detail: z.string().optional(),
  })
  .strict();

/** One `proposedOperations[]` entry the kernel refused and recorded (application/task/result.ts
 *  `RejectedResultProposal`): `problem` is the broken name rule, `existingStatus` the draft in the
 *  way, `detail` a sentence. */
export const ReportedProposalRejectionWireSchema = z
  .object({
    index: z.number().int().nonnegative(),
    gatekeeperId: z.string(),
    reason: z.string(),
    problem: z.string().optional(),
    existingStatus: z.string().optional(),
    detail: z.string().optional(),
  })
  .strict();

/** `report_task_result`'s result (worker-result-handler.ts's `reportTaskResultHandler`).
 *
 *  Legacy 650: the per-entry refusals (`factsRejected` / `proposedOperationsRejected` /
 *  `evidenceDropped`, the same lists `tasks.result` records) come back in this answer, because the
 *  Worker cannot read them afterwards: the report completes the Task and revokes the WorkerRun's
 *  Handle in the same transaction, so a `get_task` after it is refused (401). */
export const ReportTaskResultWireSchema = z
  .object({
    id: z.string(),
    status: TaskStatusSchema,
    activityId: z.string(),
    factIds: z.array(z.string()),
    factsRejected: z.array(ReportedFactRejectionWireSchema),
    proposedOperationsRejected: z.array(ReportedProposalRejectionWireSchema),
    /** `evidence[]` indices whose `factIndex` named no entry of `factsToAssert`. */
    evidenceDropped: z.array(z.number().int().nonnegative()),
  })
  .strict();

/** Legacy 155: `report_tool_calls`'s result — the WorkerRun the calling Handle's session is (the
 *  records are its), how many of the sent calls were stored now, how many it already held (a
 *  `toolCallId` already stored is kept as first written), and how many were not stored because the
 *  run already holds `MAX_WORKER_RUN_TOOL_CALL_RECORDS`. */
export const ReportToolCallsWireSchema = z
  .object({
    workerRunId: z.string(),
    stored: z.number().int().nonnegative(),
    alreadyStored: z.number().int().nonnegative(),
    overLimit: z.number().int().nonnegative(),
  })
  .strict();
export type ReportToolCallsWire = z.infer<typeof ReportToolCallsWireSchema>;

/** Legacy 155: one tool call a Worker reported for one of the Task's WorkerRuns, as stored —
 *  redacted and cut when the kernel received it (`content`, the shape a chat Turn's tool call is
 *  kept in). `sequence` is its place among its run's records (1 = first reported); `reportedAt` is
 *  when the kernel received it. `content.startedAt` / `endedAt` are the Worker's own clock. */
export const WorkerToolCallWireSchema = z
  .object({
    workerRunId: z.string(),
    sequence: z.number().int().positive(),
    reportedAt: z.string(),
    content: ToolCallMessageContentSchema,
  })
  .strict();
export type WorkerToolCallWire = z.infer<typeof WorkerToolCallWireSchema>;

/** Legacy 155: `get_task_tool_calls`'s result — a page of the Task's tool-call records, its runs
 *  in the order they started and each run's records in the order reported; `nextCursor` when
 *  there are more. */
export const TaskToolCallsWireSchema = z
  .object({
    taskId: z.string(),
    items: z.array(WorkerToolCallWireSchema),
    nextCursor: z.string().optional(),
  })
  .strict();
export type TaskToolCallsWire = z.infer<typeof TaskToolCallsWireSchema>;
