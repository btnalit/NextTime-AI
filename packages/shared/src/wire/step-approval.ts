import { z } from 'zod';
import { StepApprovalPromptAuthorSchema, StepApprovalStatusSchema } from '../enums.js';

/**
 * wire/step-approval (GO19a; docs/procedure-steps-in-goals-design-2026-12-22.md §8.4): one request
 * for a person's decision at a checkpoint of a goal — an approval step's attempt — as
 * `list_step_approvals`, `get_step_approval` and `decide_step_approval` return it, and as `get_goal`
 * shows it on its step.
 *
 * Whoever may decide one need not be able to read its goal, so this is all they get of it: what is
 * asked and who wrote it, a line of the goal's statement, who requested the goal. What only a reader
 * of the goal gets says so. Free text is shown as every read shows it, a suspected credential
 * masked.
 *
 * It decides whether the plan goes on, never an action: an action behind it is approved on its own
 * (`approve`), and the two share no field.
 */

/** A person named on a StepApproval (`displayName` null when they have none). */
export const StepApprovalPersonWireSchema = z
  .object({ id: z.string(), displayName: z.string().nullable() })
  .strict();
export type StepApprovalPersonWire = z.infer<typeof StepApprovalPersonWireSchema>;

/** Whom it asks (`StepApproverSchema`): the goal's requester, or whoever may approve actions on the
 *  gate — then the requester themselves only when the plan says so. */
export const StepApprovalApproverWireSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('requester') }).strict(),
  z
    .object({
      kind: z.literal('gate'),
      gatekeeperId: z.string(),
      /** `null`: the gate has no name, or is gone. */
      gatekeeperName: z.string().nullable(),
      requesterMayDecide: z.boolean(),
    })
    .strict(),
]);
export type StepApprovalApproverWire = z.infer<typeof StepApprovalApproverWireSchema>;

export const StepApprovalWireSchema = z
  .object({
    id: z.string(),
    status: StepApprovalStatusSchema,
    /** `null` for a reader who may not open the goal: there is nothing to link to. */
    goalRunId: z.string().nullable(),
    /** The first line of what the goal is for (`GOAL_STEP_STATEMENT_MAX_CHARS`), as an action
     *  request of a goal's step names it. */
    statement: z.string(),
    statementTruncated: z.boolean(),
    stepKey: z.string(),
    /** Which attempt of the step asks: asking again after a no is a new StepApproval. */
    attempt: z.number().int().positive(),
    prompt: z.string(),
    promptAuthor: StepApprovalPromptAuthorSchema,
    requester: StepApprovalPersonWireSchema,
    approver: StepApprovalApproverWireSchema,
    /** Whether the reader may decide it now: it waits, its time has not run out, and they may
     *  answer for its approver. Never true on a Handle: no agent decides one. */
    mayDecide: z.boolean(),
    createdAt: z.string(),
    /** When it stops waiting. Running out is never a yes. */
    expiresAt: z.string(),
    settledAt: z.string().nullable(),
    decidedBy: StepApprovalPersonWireSchema.nullable(),
    decisionId: z.string().nullable(),
    /** Why it was rejected; `null` unless it was. */
    rejectReason: z.string().nullable(),
  })
  .strict();
export type StepApprovalWire = z.infer<typeof StepApprovalWireSchema>;

/** What the step's attempt before this one came to, for whoever is asked again. */
export const PreviousStepApprovalWireSchema = StepApprovalWireSchema.pick({
  status: true,
  settledAt: true,
  decidedBy: true,
  rejectReason: true,
}).strict();
export type PreviousStepApprovalWire = z.infer<typeof PreviousStepApprovalWireSchema>;

/** A step the checkpoint waited for, with what it reported. */
export const StepApprovalUpstreamWireSchema = z
  .object({
    stepKey: z.string(),
    /** The output of its accepted result, or `null` when it reported none. One too long to show is
     *  `{ cutShort: true, json }`, its JSON up to the cut. */
    output: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();
export type StepApprovalUpstreamWire = z.infer<typeof StepApprovalUpstreamWireSchema>;

/** GO19b: an action the answer lets happen: an operation step behind the checkpoint, directly or
 *  through other steps, with no other checkpoint still to ask in between. */
export const StepApprovalActionWireSchema = z
  .object({
    stepKey: z.string(),
    gatekeeperId: z.string(),
    /** `null`: the gate has no name, or is gone. */
    gatekeeperName: z.string().nullable(),
    operationName: z.string(),
    /** Other steps, not yet ended, come between the answer and the action. */
    afterOthers: z.boolean(),
    /** What it will be called with as far as that is known: what the plan writes, and the values
     *  taken from steps that have ended. */
    params: z.record(z.string(), z.unknown()),
    /** When `params` is too long to show: its JSON up to the cut — `params` is then empty. `null`
     *  otherwise. */
    paramsCutShort: z.string().nullable(),
    /** The values it takes from earlier steps: `known` — in `params`; `later` — nobody sees it
     *  before the step runs, unless the action itself is approved; `unavailable` — the step it comes
     *  from gives none, and the action's step would not start; `unread` — the card takes too many
     *  values to read this one, and says nothing of it. */
    bindings: z.array(
      z
        .object({
          to: z.string(),
          from: z.string(),
          path: z.string(),
          value: z.enum(['known', 'later', 'unavailable', 'unread']),
        })
        .strict(),
    ),
    /** Whom the platform would ask about the action itself, by the rules in force now: a person
     *  approves it on its own, `nobody` is asked again — answering the checkpoint is the last word —
     *  or its step would not start at all. `null`: the step asks for nothing more. */
    asks: z.enum(['approval', 'nobody', 'would_not_start']).nullable(),
  })
  .strict();
export type StepApprovalActionWire = z.infer<typeof StepApprovalActionWireSchema>;

export const StepApprovalFollowingWireSchema = z
  .object({
    actions: z.array(StepApprovalActionWireSchema),
    /** How many more there are, on gates whose actions this reader may not approve: nothing else is
     *  said of them. */
    elsewhere: z.number().int().nonnegative(),
  })
  .strict();
export type StepApprovalFollowingWire = z.infer<typeof StepApprovalFollowingWireSchema>;

/** `get_step_approval`: the card a person decides by. */
export const StepApprovalDetailWireSchema = StepApprovalWireSchema.extend({
  previous: PreviousStepApprovalWireSchema.nullable(),
  /** The steps it directly depends on. `null` for a reader who may not open the goal: what the
   *  steps before it found is not theirs to see, and the card says so. */
  upstream: z.array(StepApprovalUpstreamWireSchema).nullable(),
  /** GO19b: what the answer lets happen — the actions that wait for it. `null` once it is no longer
   *  pending. */
  following: StepApprovalFollowingWireSchema.nullable(),
  /** How many people may decide it now, whoever is reading; `null` once it no longer waits. */
  deciderCount: z.number().int().nonnegative().nullable(),
  /** The digest of what this reader sees on the card. `decide_step_approval` takes it back: a card
   *  that reads otherwise by then is refused, so what was decided is what was read. */
  cardDigest: z.string(),
}).strict();
export type StepApprovalDetailWire = z.infer<typeof StepApprovalDetailWireSchema>;

/** `decide_step_approval`: as it now stands. `changed: false`: the same person had already given the
 *  same answer. */
export const DecideStepApprovalResultWireSchema = z
  .object({ stepApproval: StepApprovalWireSchema, changed: z.boolean() })
  .strict();
export type DecideStepApprovalResultWire = z.infer<typeof DecideStepApprovalResultWireSchema>;
