import { z } from 'zod';
import { ObjectiveOutcomeSchema, TurnStatusSchema } from '../enums.js';
import { UsedAttachmentWireSchema } from './attachment.js';

/**
 * wire/attribution: S10 E1 结果归因 (docs/s10-evolution-plan-2026-10-04.md §3.1 / §5.3) — what a
 * piece of work used and whether it achieved its goal. Shared by the Task read model
 * (`wire/task.ts`) and the per-Turn read of a Chat (`list_chat_turns`, `mark_turn_outcome`).
 *
 * Every field that may be unknown is `null`, never omitted: an old row and a row nobody has marked
 * read the same ("未记录" / "unknown"), and a client never has to guess which.
 */

/** Whose judgement an outcome is: `requester` — the human who asked, on a Turn
 *  (`mark_turn_outcome`); `agent_reported` — the delegating entry agent's verify step, on a Task
 *  (`report_task_outcome`). Derived from the subject, which has exactly one write path each. */
export const OBJECTIVE_OUTCOME_BASIS_VALUES = ['requester', 'agent_reported'] as const;
export const ObjectiveOutcomeBasisSchema = z.enum(OBJECTIVE_OUTCOME_BASIS_VALUES);
export type ObjectiveOutcomeBasis = z.infer<typeof ObjectiveOutcomeBasisSchema>;

/** An objective outcome on record — whose judgement (`basis`), given by whom and when. For
 *  `agent_reported`, `givenBy` is the principal the agent acted on behalf of — not that human's own
 *  judgement. `revision` 2 means the giver corrected it once (from `previousOutcome`); there is no
 *  third revision. */
export const ObjectiveOutcomeWireSchema = z
  .object({
    basis: ObjectiveOutcomeBasisSchema,
    outcome: ObjectiveOutcomeSchema,
    givenBy: z.string(),
    givenAt: z.string(),
    revision: z.number().int().min(1).max(2),
    previousOutcome: ObjectiveOutcomeSchema.nullable(),
  })
  .strict();
export type ObjectiveOutcomeWire = z.infer<typeof ObjectiveOutcomeWireSchema>;

/** Whether a loaded Skill's text reached the Worker (legacy 1238). `in_prompt`: the kernel put it in
 *  the system prompt the run started with. Otherwise the Worker saw the Skill's name and
 *  description, and the text only if it opened the file. `read`: a tool call its runtime reported
 *  showed it: a `read` of the file, or an answer holding the start of the text. `not_read`: the run
 *  ended and none of the calls it reported did, so a look at a later part of it by another tool
 *  (`tail`) counts as not read. `unknown`: it has not started or not ended, or its calls are not
 *  all on record. */
export const SKILL_TEXT_REACH_VALUES = ['in_prompt', 'read', 'not_read', 'unknown'] as const;
export const SkillTextReachSchema = z.enum(SKILL_TEXT_REACH_VALUES);
export type SkillTextReach = z.infer<typeof SkillTextReachSchema>;

/** A Skill version a WorkerRun loaded (`worker_run_skills`, recorded by the kernel when it created
 *  the run — authoritative). `name` is the Skill's own name at that version. `text`: whether its
 *  text reached the Worker — `in_prompt` is the kernel's own record, the rest the runtime's account
 *  of its run. `overPromptLimit`: it was left out of the system prompt because the run's Skills
 *  together are too long for it, so reading it was left to the Worker. */
export const SkillLoadWireSchema = z
  .object({
    skillId: z.string(),
    version: z.number().int().positive(),
    name: z.string(),
    text: SkillTextReachSchema,
    overPromptLimit: z.boolean(),
  })
  .strict();
export type SkillLoadWire = z.infer<typeof SkillLoadWireSchema>;

/** The Procedure version a Turn's entry agent said it followed (`turn_procedure_claims`).
 *  `basis` is always `claimed`: the agent's own report, not something the kernel observed. */
export const ProcedureClaimWireSchema = z
  .object({
    procedureId: z.string(),
    version: z.number().int().positive(),
    name: z.string(),
    basis: z.literal('claimed'),
    claimedAt: z.string(),
  })
  .strict();
export type ProcedureClaimWire = z.infer<typeof ProcedureClaimWireSchema>;

/** One Turn with its attribution: execution status, the Procedure it claimed to follow, and the
 *  requester's objective outcome. `startedBy` is the requester — the only principal who may give
 *  that outcome (`mark_turn_outcome`). `usedAttachments` (C-005): the attachments the Turn read and
 *  which parts, as the platform recorded the reads — an observation, beside `procedure`, which is
 *  the agent's own claim; `[]` for a Turn that read none (every Turn before AT2). `startedAt` is
 *  when the agent was given the message (legacy 1180): null while it waits in the queue, and for a
 *  Turn that ended there. */
export const TurnAttributionWireSchema = z
  .object({
    id: z.string(),
    chatId: z.string().nullable(),
    startedBy: z.string().nullable(),
    status: TurnStatusSchema,
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    procedure: ProcedureClaimWireSchema.nullable(),
    outcome: ObjectiveOutcomeWireSchema.nullable(),
    usedAttachments: z.array(UsedAttachmentWireSchema),
  })
  .strict();
export type TurnAttributionWire = z.infer<typeof TurnAttributionWireSchema>;
