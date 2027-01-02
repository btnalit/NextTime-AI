import { z } from 'zod';
import {
  DraftKindSchema,
  DraftOriginSchema,
  PublishableStatusSchema,
  RejectableDraftKindSchema,
  WorkerDefinitionKindSchema,
} from '../enums.js';
import { ProcedureStepSchema } from '../procedure.js';
import { SkillApplicableSchema } from '../skill.js';
import { WorkerDefinitionDerivationWireSchema } from './combination-candidates.js';
import { DraftEvaluationReasonSchema, DraftEvaluationVerdictSchema } from './eval.js';

/**
 * wire/worker: WorkerDefinition / Skill / Procedure wire shapes (docs/wire-contract-conventions.md
 * §5, S3.7) — mirror `application/gateway/handlers.ts`'s `toWireWorkerDefinition` and
 * `application/gateway/skill-procedure-handlers.ts`'s own inline projections (all already
 * ISO-string clean, no wire fix needed).
 */

export const WorkerDefinitionWireSchema = z
  .object({
    id: z.string(),
    version: z.number().int().positive(),
    kind: WorkerDefinitionKindSchema,
    status: PublishableStatusSchema,
    definition: z.record(z.string(), z.unknown()),
    proposedBy: z.string(),
    /** S11 AA3a (legacy 293): whether a person or an agent session wrote this version
     *  (`DRAFT_ORIGIN_VALUES`); absent on versions written before it was recorded. */
    origin: DraftOriginSchema.optional(),
    publishedBy: z.string().nullable(),
    createdAt: z.string(),
    publishedAt: z.string().nullable(),
    /** S11 GO9a: a version of the workspace's goal planner family — the platform's, run for a
     *  goal's planning rounds only; a plan does not run it as a step. */
    goalPlanner: z.boolean(),
    /** S11 GO18: a version of the workspace's goal reviewer family — the platform's, run for a
     *  goal's review checks only; a plan does not run it as a step. Absent for every other. */
    goalReviewer: z.literal(true).optional(),
    /** S11 GO16b: the combination a person derived this family from (every version of it says
     *  so); absent for a family written any other way. */
    derivedFrom: WorkerDefinitionDerivationWireSchema.optional(),
  })
  .strict();
export type WorkerDefinitionWire = z.infer<typeof WorkerDefinitionWireSchema>;

/** Legacy 145: the entry content fields the platform's entry template decides (the kernel's
 *  `application/worker/entry-template.ts`); the rest of the entry content is the workspace's. */
export const ENTRY_TEMPLATE_FIELD_VALUES = ['systemPrompt', 'capabilities'] as const;
export const EntryTemplateFieldSchema = z.enum(ENTRY_TEMPLATE_FIELD_VALUES);
export type EntryTemplateField = z.infer<typeof EntryTemplateFieldSchema>;

const EntryVersionRefWireSchema = z
  .object({ definitionId: z.string(), version: z.number().int().positive() })
  .strict();

/** `get_entry_template_status` (legacy 145): the entry template this kernel ships, and the entry
 *  definition the entry agent runs with now against it. `digest` is `sha256:<hex>` over the
 *  template fields (capabilities as a set); `current` is `null` when no entry definition is
 *  published; `differs` lists the template fields `current` has otherwise (both when `current` is
 *  `null`, none when it is up to date). */
export const EntryTemplateStatusWireSchema = z
  .object({
    template: z
      .object({
        digest: z.string(),
        systemPrompt: z.string(),
        capabilities: z.array(z.string()),
      })
      .strict(),
    current: EntryVersionRefWireSchema.extend({ digest: z.string() }).strict().nullable(),
    differs: z.array(EntryTemplateFieldSchema),
  })
  .strict();
export type EntryTemplateStatusWire = z.infer<typeof EntryTemplateStatusWireSchema>;

/** `propose_entry_template_upgrade` (legacy 145): the caller's private draft — the next version of
 *  the entry family `basedOn` names (a new family when it is `null`), with the template's fields
 *  over that version's own; `created: false` when the caller already had this very draft. */
export const EntryTemplateUpgradeWireSchema = z
  .object({
    draft: WorkerDefinitionWireSchema,
    templateDigest: z.string(),
    basedOn: EntryVersionRefWireSchema.nullable(),
    differs: z.array(EntryTemplateFieldSchema),
    created: z.boolean(),
  })
  .strict();
export type EntryTemplateUpgradeWire = z.infer<typeof EntryTemplateUpgradeWireSchema>;

/** `list_skills` item shape (skill-procedure-handlers.ts's `listSkillsHandler` — a hand-picked
 *  subset of `SkillRow`: no `markdown`/`createdAt`/`publishedAt`/`publishedBy`). `proposedBy` (the
 *  proposer's principal id) lets the owner and builders, who see every draft (D-26 rule,
 *  application/worker/draft-visibility.ts), tell whose draft they are reviewing. */
const SkillSummaryBaseWireSchema = z
  .object({
    id: z.string(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
    name: z.string(),
    description: z.string(),
    applicable: SkillApplicableSchema,
    proposedBy: z.string(),
    /** S11 AA3a (legacy 293): as `WorkerDefinitionWire.origin`. */
    origin: DraftOriginSchema.optional(),
    /** Review #493 on #764 (F1): on a `draft` only — the digest of everything this version says
     *  and who proposed it. A discarded draft is deleted and the family's next proposal takes its
     *  version again, so the version alone does not name what the reader looked at:
     *  `publish_skill` requires this back and refuses 409 `draft_changed` when the draft is no
     *  longer the one shown. Opaque to the console. */
    draftDigest: z.string().optional(),
  })
  .strict();

/** UX acceptance of #764 (P2-1): a `list_skills` row is the latest version the reader sees, so to
 *  the owner and builders a family with a pending draft lists as that draft. `inUse` is then the
 *  family's latest published version — the one Workers mount until the draft is published; absent
 *  when the row is itself published, or nothing earlier is. */
export const SkillSummaryWireSchema = SkillSummaryBaseWireSchema.extend({
  inUse: SkillSummaryBaseWireSchema.optional(),
}).strict();
export type SkillSummaryWire = z.infer<typeof SkillSummaryWireSchema>;

/**
 * Legacy 539: the evidence a published Skill version was published on — the version's own
 * provenance, as the audit record of its `publish_skill` keeps it (application/eval
 * `checkPublishEvidence` writes it, `readSkillPublishRecord` reads it back):
 *
 * - `evaluation`: the draft evaluation the publisher reviewed — the newest finished one of this
 *   content — with its verdict, why, and the graph's summary Observation of it (`observationId`;
 *   `null` for one that finished before it was kept); `null` when the content had none.
 * - `acknowledgedFailures`: how many failures the publish acknowledged, over every evaluation of
 *   this content that asks for them (review #493 on #842, O1) — so "published after acknowledging
 *   N failures" is `acknowledgedFailures > 0`.
 * - `acknowledgements`: each of them — its evaluation, its case, and the publisher's reason, shown
 *   as the kernel shows free text it keeps as written (legacy 420).
 *
 * Every evaluation named here is of the content published, so anyone who reads the version on the
 * human channel may also read it whole (`get_draft_evaluation`: "anyone once that draft is
 * published as it was evaluated").
 */
export const SkillPublishRecordWireSchema = z
  .object({
    evaluation: z
      .object({
        id: z.string(),
        verdict: DraftEvaluationVerdictSchema.nullable(),
        reason: DraftEvaluationReasonSchema.nullable(),
        observationId: z.string().nullable(),
      })
      .strict()
      .nullable(),
    acknowledgedFailures: z.number().int().nonnegative(),
    acknowledgements: z.array(
      z.object({ evaluationId: z.string(), caseId: z.string(), reason: z.string() }).strict(),
    ),
  })
  .strict();
export type SkillPublishRecordWire = z.infer<typeof SkillPublishRecordWireSchema>;

/** `get_skill`'s result (S8 W1-C, leftover 48 "无 get_skill" — Skill "编辑" needs the full body to
 *  prefill): the summary plus `markdown` and the lifecycle/authorship fields `list_skills` leaves
 *  out (`SkillRow`'s own shape, `application/worker/skills.ts`).
 *
 *  `publishEvidence` (legacy 539): for a person, what this version was published on
 *  ({@link SkillPublishRecordWireSchema}); `null` for a draft, and for a version whose publish
 *  recorded no evidence — published before S10 E3-3 kept it, or not through `publish_skill`.
 *  Absent for a Handle and for a service Principal (whose API key also authenticates on the human
 *  channel): only a person is told of an evaluation's cases or reasons (§3.3 I-E4), as
 *  `get_draft_evaluation` tells only a person. */
export const SkillDetailWireSchema = SkillSummaryWireSchema.extend({
  markdown: z.string(),
  publishedBy: z.string().nullable(),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
  publishEvidence: SkillPublishRecordWireSchema.nullable().optional(),
});
export type SkillDetailWire = z.infer<typeof SkillDetailWireSchema>;

/** `propose_skill`'s result — with the new draft's `draftDigest`, for publishing it as proposed. */
export const SkillProposeResultWireSchema = SkillSummaryWireSchema.pick({
  id: true,
  version: true,
  status: true,
  name: true,
}).extend({ draftDigest: z.string() });

/** `publish_skill`/`deprecate_skill`'s result. */
export const SkillPublishResultWireSchema = SkillSummaryWireSchema.pick({
  id: true,
  version: true,
  status: true,
});

/** Which version of its Operation an operation step of a Procedure was published with (GO19b). */
const ProcedurePinWireSchema = z
  .object({
    /** The step, counted from 0, as `invalid_step_reference`'s `details` name one. */
    stepIndex: z.number().int().nonnegative(),
    operationVersion: z.number().int().positive(),
  })
  .strict();

/** `list_procedures` item shape (skill-procedure-handlers.ts's `listProceduresHandler`).
 *  `proposedBy`: as on `SkillSummaryWireSchema`. */
const ProcedureSummaryBaseWireSchema = z
  .object({
    id: z.string(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
    name: z.string(),
    description: z.string(),
    steps: z.array(ProcedureStepSchema),
    /** S11 GO5d-2: the parameters schema a goal made from it is proposed with; `null` = none. */
    parameters: z.record(z.string(), z.unknown()).nullable(),
    proposedBy: z.string(),
    /** S11 AA3a (legacy 293): as `WorkerDefinitionWire.origin`. */
    origin: DraftOriginSchema.optional(),
    /** Review #493 on #764 (F1): as `SkillSummaryWire.draftDigest`, for `publish_procedure`. */
    draftDigest: z.string().optional(),
    /** GO19b (I-G13), on a published version with an operation step (absent otherwise): what each such
     *  step was published with, which is what a goal made from it calls. `null`: published before that
     *  was recorded; a step not listed: its definition could not be read then. No goal is made from
     *  either until a new version is published. */
    operations: z
      .array(
        ProcedurePinWireSchema.extend({
          /** Whether the Operation acts. One that only looks is no step of a goal. */
          acts: z.boolean(),
        }).strict(),
      )
      .nullable()
      .optional(),
  })
  .strict();

/** As `SkillSummaryWire.inUse`: on a draft row, the family's latest published version — the one a
 *  goal made from this Procedure uses until the draft is published. */
export const ProcedureSummaryWireSchema = ProcedureSummaryBaseWireSchema.extend({
  inUse: ProcedureSummaryBaseWireSchema.optional(),
}).strict();
export type ProcedureSummaryWire = z.infer<typeof ProcedureSummaryWireSchema>;

export const ProcedureProposeResultWireSchema = ProcedureSummaryWireSchema.pick({
  id: true,
  version: true,
  status: true,
  name: true,
}).extend({ draftDigest: z.string() });

/** `publish_procedure` / `deprecate_procedure`'s result. `operations` (GO19b, publishing only; absent
 *  when it has no operation step): which version of each operation step's Operation this version of
 *  the Procedure is published with (I-G13) — a goal made from it calls that definition, or stops. */
export const ProcedurePublishResultWireSchema = ProcedureSummaryWireSchema.pick({
  id: true,
  version: true,
  status: true,
}).extend({
  operations: z.array(ProcedurePinWireSchema).optional(),
});

/** `discard_draft`'s result (S8 W3 K2, leftover 82): echoes back what was deleted — never a
 *  `status` field (the row no longer exists; there is no fourth `PublishableStatus` value for
 *  this). */
export const DiscardDraftResultWireSchema = z
  .object({
    kind: DraftKindSchema,
    id: z.string(),
    version: z.number().int().positive(),
  })
  .strict();
export type DiscardDraftResultWire = z.infer<typeof DiscardDraftResultWireSchema>;

/** `reject_draft`'s result (E2-0b): echoes back the draft taken off its family — as
 *  `discard_draft`'s, never a `status` (the row is deleted). */
export const RejectDraftResultWireSchema = z
  .object({
    kind: RejectableDraftKindSchema,
    id: z.string(),
    version: z.number().int().positive(),
  })
  .strict();
export type RejectDraftResultWire = z.infer<typeof RejectDraftResultWireSchema>;

/** One rejection of a draft the caller proposed (legacy 491, `list_draft_rejections`): what was
 *  rejected — the family `id`, the `version` and the draft's `name` (`null` for a rejection made
 *  before the name was recorded) — who rejected it, when, and why. `reason` is the reviewer's text
 *  as shown (suspected secrets masked). */
export const DraftRejectionWireSchema = z
  .object({
    kind: RejectableDraftKindSchema,
    id: z.string(),
    version: z.number().int().positive(),
    name: z.string().nullable(),
    reason: z.string(),
    rejectedBy: z.string(),
    rejectedAt: z.string(),
  })
  .strict();
export type DraftRejectionWire = z.infer<typeof DraftRejectionWireSchema>;

/** `list_draft_rejections`'s result: the caller's own, newest first, at most
 *  {@link DRAFT_REJECTIONS_LIMIT}. */
export const ListDraftRejectionsResultWireSchema = z
  .object({ items: z.array(DraftRejectionWireSchema) })
  .strict();
export type ListDraftRejectionsResultWire = z.infer<typeof ListDraftRejectionsResultWireSchema>;

/** How many of a proposer's rejections `list_draft_rejections` returns, newest first. */
export const DRAFT_REJECTIONS_LIMIT = 50;
