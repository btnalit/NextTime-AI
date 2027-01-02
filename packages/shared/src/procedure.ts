import { z } from 'zod';
import {
  ApprovalPlanStepSchema,
  GoalDeliverableSchema,
  GoalPlatformCheckSchema,
  MAX_PLAN_STEPS,
  MAX_STEP_ACCEPTANCE_CHECKS,
  MAX_STEP_ATTEMPTS,
  MAX_STEP_BINDINGS,
  OperationStepReconcileSchema,
  StepAcceptanceCheckSchema,
  StepApproverSchema,
  StepBindingSchema,
  StepKeySchema,
  WorkerStepAcceptanceCheckSchema,
} from './goal-plan.js';
import { OUTPUT_MAX_CHARS, StepOutputSchemaSchema, isOutputJsonValue } from './output-schema.js';

/**
 * procedure: the Zod shape of a Procedure's content (design doc §5.1.4 Procedure "有序步骤引用
 * Operation / WorkerDefinition，含审批步与验证步"; §9.2 procedures row sketch; docs/development-
 * tasks.md S2.14). `procedures.name`/`.description`/`.steps` are first-class relational columns
 * (`migrations/worker/0002_skills_procedures.sql`), mirroring `skill.ts`'s own split from a single
 * opaque jsonb blob.
 *
 * Four step kinds (design doc §5.1.4 "含审批步与验证步" — approval/verify steps are procedural
 * markers with no external reference, distinct from the two step kinds that name a concrete thing
 * to invoke):
 *   - `operation` — a Gatekeeper Operation, addressed by its `{gatekeeperId, name}` identity
 *     (`governance/gatekeepers/manifest.ts`'s own `OperationIdentity` — same two fields, same
 *     names, reused rather than re-derived).
 *   - `worker` — a worker-kind WorkerDefinition, addressed by its `{definitionId, version}`
 *     identity (`application/worker/definitions.ts`'s `WorkerDefinitionVersionRef`); an entry
 *     definition is never a step (legacy 486).
 *   - `approval` — a human-decision checkpoint the Procedure's own runner must honor (P5:
 *     "Workflow 引擎持久执行" territory; S2.14 only distills and validates the shape).
 *   - `verify` — a post-condition check the Procedure's own runner must honor.
 *
 * S11 GO5d-2 (plan §4.3 "Procedure 成为计划模板"): a published Procedure is also a template a goal's
 * plan is made from (`propose_goal`'s `fromProcedure`). Its `worker` steps may carry what a plan
 * step carries — `key`, `dependsOn`, `input`, `bindings`, `outputSchema`, `maxAttempts` — and a
 * binding may take its value from the parameters the goal is proposed with
 * ({@link PROCEDURE_PARAMS_SOURCE}, declared by the Procedure's `parameters` schema) instead of an
 * earlier step's output; a `verify` step may carry a structured `check` (an acceptance check the
 * platform makes). All optional: a Procedure without them makes a plan of its `worker` steps, each
 * after the one before ({@link procedureDefaultDependsOn}), and its `verify` steps become checks the
 * requester confirms. GO19 (docs/procedure-steps-in-goals-design-2026-12-22.md §11): an `operation`
 * or `approval` step carries what the same kind of plan step does, all optional too. Nobody can write those fields yet
 * ({@link ProposedProcedureStepSchema}), and no entry makes a plan of such a Procedure yet: both open
 * with GO19b-4. What a Procedure expands to, and what it cannot, is the kernel's
 * `application/goal/from-procedure.ts`.
 *
 * Two validation tiers, mirroring `skill.ts`'s own split ("propose is permissive, publish is the
 * gate"): {@link ProposeProcedureContentSchema} accepts any step list (structurally valid, but
 * `operation`/`worker` references are not resolved against the graph yet); publish-time reference
 * resolution (`getPublishedOperation`/`requirePublishedWorkerDefinition`) is
 * `application/worker/procedures.ts`'s job — it needs a database round trip per step, which a pure
 * Zod schema cannot perform.
 */

/** S11 GO5d-2: where a template binding takes its value from the parameters a goal is proposed
 *  with, not from an earlier step's output. A step key starts with a letter or digit, so it never
 *  reads as this. */
export const PROCEDURE_PARAMS_SOURCE = '$params';

/** S11 GO5d-2: a binding of a Procedure's `worker` step — a plan step's (`StepBindingSchema`), or
 *  one whose `from` is {@link PROCEDURE_PARAMS_SOURCE}: its `path` reads the goal's parameters, and
 *  the value is put in the step's input when the plan is made. */
export const ProcedureBindingSchema = StepBindingSchema.extend({
  from: z.union([StepKeySchema, z.literal(PROCEDURE_PARAMS_SOURCE)]),
});
export type ProcedureBinding = z.infer<typeof ProcedureBindingSchema>;

export const ProcedureOperationStepSchema = z
  .object({
    kind: z.literal('operation'),
    gatekeeperId: z.string().min(1),
    operationName: z.string().min(1),
    description: z.string().optional(),
    // GO19 (design §11): as the plan step it becomes (`goal-plan.ts` `OperationPlanStepSchema`).
    key: StepKeySchema.optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    bindings: z.array(ProcedureBindingSchema).min(1).max(MAX_STEP_BINDINGS).optional(),
    reconcile: OperationStepReconcileSchema.optional(),
    acceptance: z
      .array(StepAcceptanceCheckSchema)
      .min(1)
      .max(MAX_STEP_ACCEPTANCE_CHECKS)
      .optional(),
    maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS).optional(),
  })
  .strict();
export type ProcedureOperationStep = z.infer<typeof ProcedureOperationStepSchema>;

export const ProcedureWorkerStepSchema = z
  .object({
    kind: z.literal('worker'),
    definitionId: z.string().min(1),
    version: z.number().int().positive(),
    description: z.string().optional(),
    // S11 GO5d-2: as the plan step it becomes (`goal-plan.ts` `PlanStepSchema`); see the module
    // comment for what each defaults to.
    key: StepKeySchema.optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
    input: z.unknown().optional(),
    bindings: z.array(ProcedureBindingSchema).min(1).max(MAX_STEP_BINDINGS).optional(),
    outputSchema: StepOutputSchemaSchema.optional(),
    /** OC-0 (design D7): as the plan step's. Read here so a Procedure a later version stored still
     *  parses; this version takes none ({@link ProposedProcedureStepSchema}) and makes no plan of a
     *  Procedure that says one (the kernel's `from-procedure.ts`). */
    acceptance: z
      .array(WorkerStepAcceptanceCheckSchema)
      .min(1)
      .max(MAX_STEP_ACCEPTANCE_CHECKS)
      .optional(),
    maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS).optional(),
    /** A3: the goal's deliverable is this step's `field` — said on the step, which need not have a
     *  `key`. At most one step of a Procedure says it. */
    deliverable: GoalDeliverableSchema.pick({ field: true }).optional(),
  })
  .strict();
export type ProcedureWorkerStep = z.infer<typeof ProcedureWorkerStepSchema>;

export const ProcedureApprovalStepSchema = z
  .object({
    kind: z.literal('approval'),
    description: z.string().min(1),
    // GO19 (design §11): as the plan step it becomes (`goal-plan.ts` `ApprovalPlanStepSchema`),
    // `description` its prompt; the requester decides when no `approver` is named.
    key: StepKeySchema.optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
    approver: StepApproverSchema.optional(),
    timeoutSeconds: ApprovalPlanStepSchema.shape.timeoutSeconds,
  })
  .strict();
export type ProcedureApprovalStep = z.infer<typeof ProcedureApprovalStepSchema>;

export const ProcedureVerifyStepSchema = z
  .object({
    kind: z.literal('verify'),
    description: z.string().min(1),
    /** S11 GO5d-2: the check the platform makes for it in a goal made from the Procedure — one of
     *  the goal's acceptance checks. Without one, the goal's requester confirms `description`. */
    check: GoalPlatformCheckSchema.optional(),
  })
  .strict();
export type ProcedureVerifyStep = z.infer<typeof ProcedureVerifyStepSchema>;

export const ProcedureStepSchema = z.discriminatedUnion('kind', [
  ProcedureOperationStepSchema,
  ProcedureWorkerStepSchema,
  ProcedureApprovalStepSchema,
  ProcedureVerifyStepSchema,
]);
export type ProcedureStep = z.infer<typeof ProcedureStepSchema>;

/** GO19: a step as `propose_procedure` takes it — without what an `operation` or `approval` step
 *  would say of a goal's plan, nor (OC-0) a `worker` step's `acceptance`, which this version does not
 *  act on: such a Procedure still makes no plan (the kernel's `from-procedure.ts`).
 *  {@link ProcedureStepSchema} knows those fields, so a Procedure a later version stored still
 *  reads. */
export const ProposedProcedureStepSchema = z.discriminatedUnion('kind', [
  ProcedureOperationStepSchema.pick({
    kind: true,
    gatekeeperId: true,
    operationName: true,
    description: true,
  }),
  ProcedureWorkerStepSchema.omit({ acceptance: true }),
  ProcedureApprovalStepSchema.pick({ kind: true, description: true }),
  ProcedureVerifyStepSchema,
]);

/** Propose-time content (permissive — see this module's doc comment). */
export const ProposeProcedureContentSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    steps: z.array(ProposedProcedureStepSchema),
    /** S11 GO5d-2: the parameters a goal made from the Procedure is proposed with — the same
     *  bounded schema subset as a step's output (`output-schema.ts`); what its `$params` bindings
     *  read. */
    parameters: StepOutputSchemaSchema.optional(),
  })
  .strict();
export type ProposeProcedureContent = z.infer<typeof ProposeProcedureContentSchema>;

/** By the step's kind, its fields that say something of the plan step it becomes. */
const TEMPLATE_FIELDS = {
  worker: [
    'key',
    'dependsOn',
    'input',
    'bindings',
    'outputSchema',
    'acceptance',
    'maxAttempts',
    'deliverable',
  ],
  operation: ['key', 'dependsOn', 'params', 'bindings', 'reconcile', 'acceptance', 'maxAttempts'],
  approval: ['key', 'dependsOn', 'approver', 'timeoutSeconds'],
  verify: ['check'],
} as const satisfies { readonly [K in ProcedureStep['kind']]: readonly FieldsOf<K>[] };

type FieldsOf<K extends ProcedureStep['kind']> = Exclude<
  keyof Extract<ProcedureStep, { kind: K }>,
  'kind' | 'description'
>;

/** Whether a step says anything of the plan step (a `verify` step: of the check) it becomes. */
export function saysPlanFields(step: ProcedureStep): boolean {
  const fields: readonly string[] = TEMPLATE_FIELDS[step.kind];
  return fields.some((field) => (step as Record<string, unknown>)[field] !== undefined);
}

/** What the plan step a Procedure step becomes (`key`, with its `bindings`) waits for when the step
 *  says no `dependsOn`: the plan step before it, then the earlier ones its bindings take from, in
 *  their order — so a step that takes from one before a checkpoint waits for the checkpoint too,
 *  without its author writing both. `earlier`: the keys of the plan steps made before it, in order;
 *  a binding from any other step adds nothing, and the plan's check says what is wrong with it. The
 *  kernel makes the plan by it, and the console shows it. */
export function procedureDefaultDependsOn(
  step: {
    readonly key: string;
    readonly bindings?: readonly { readonly from: string }[] | undefined;
  },
  earlier: readonly string[],
): string[] {
  const from = (step.bindings ?? [])
    .map((binding) => binding.from)
    .filter((key) => key !== step.key && earlier.includes(key));
  return [...new Set([...earlier.slice(-1), ...from])];
}

/** S11 GO5d-2: whether a Procedure says anything of the goal plan it makes — parameters, or a step
 *  with a plan step's field ({@link saysPlanFields}). Publishing such a Procedure checks the plan it
 *  would make (the kernel's `publishProcedure`). */
export function usesPlanTemplateFields(content: {
  readonly steps: readonly ProcedureStep[];
  readonly parameters?: unknown;
}): boolean {
  if (content.parameters !== undefined && content.parameters !== null) return true;
  return content.steps.some(saysPlanFields);
}

/** S11 GO5d-2: `propose_goal`'s `fromProcedure` — make the goal's plan from a published Procedure
 *  (its latest published version unless `version` names one) with `parameters`, which the
 *  Procedure's `parameters` schema checks and its `$params` bindings read. A JSON object of at most
 *  {@link OUTPUT_MAX_CHARS} characters, like a step's output. */
export const GoalFromProcedureSchema = z
  .object({
    procedureId: z.guid(),
    version: z.number().int().positive().optional(),
    parameters: z
      .record(z.string(), z.unknown())
      .refine((parameters) => isOutputJsonValue(parameters), { message: 'must be plain JSON' })
      .refine((parameters) => JSON.stringify(parameters).length <= OUTPUT_MAX_CHARS, {
        message: `is longer than ${OUTPUT_MAX_CHARS} characters as JSON`,
      })
      .optional(),
  })
  .strict();
export type GoalFromProcedure = z.infer<typeof GoalFromProcedureSchema>;
