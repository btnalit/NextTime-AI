import { z } from 'zod';

/**
 * C-011: a workspace owner detaches a gate the workspace no longer needs, and can reattach it
 * (`workspace_gate_detachments`, kernel core 0075). While it is detached every call to it is
 * refused; the gate itself, and the credentials it holds, are not touched.
 */

const NamedVersionSchema = z
  .object({ id: z.string(), version: z.number().int().positive(), name: z.string() })
  .strict();

/** How a Skill depends on the gate. A Skill names no gate, so neither is a declared relation:
 *  `worker` — a published Worker that declares the gate mounts it; `text` — its text names one of
 *  the gate's published Operations, which may be another gate's of the same name. */
export const GATE_SKILL_RELATION_VALUES = ['worker', 'text'] as const;
export const GateSkillRelationSchema = z.enum(GATE_SKILL_RELATION_VALUES);
export type GateSkillRelation = z.infer<typeof GateSkillRelationSchema>;

/** `preview_gatekeeper_detach`'s result: what detaching ends, and what keeps naming the gate and
 *  fails on it afterwards. Writes nothing. */
export const GatekeeperDetachPreviewWireSchema = z
  .object({
    gatekeeperId: z.string(),
    /** The system's name as every read shows it — what `detach_gatekeeper`'s `confirmName` must be. */
    name: z.string(),
    /** Published Operations of this gate, by name. They stay published and are refused. */
    operations: z.array(z.string()),
    /** Members this gate is granted to. Detaching revokes each; reattaching brings none back. */
    grants: z.array(z.object({ principalId: z.string(), name: z.string() }).strict()),
    /** Operations of this gate approved automatically. Detaching turns each off; reattaching turns
     *  none back on. */
    autoApprovedOperations: z.array(z.string()),
    /** Published Workers that declare this gate. */
    workers: z.array(NamedVersionSchema),
    skills: z.array(NamedVersionSchema.extend({ relation: GateSkillRelationSchema }).strict()),
    /** Published Procedures with a step on this gate, or on a Worker that declares it. */
    procedures: z.array(NamedVersionSchema),
    /** Scheduled tasks, active or paused, whose revision in force starts one of those. They are not
     *  paused: a run that needs the gate fails. */
    scheduledTasks: z.array(
      z.object({ id: z.string(), name: z.string(), status: z.enum(['active', 'paused']) }).strict(),
    ),
    /** Goals not ended whose plan in force has a step on this gate, or on a Worker that declares
     *  it. Such a step fails once it is reached. */
    goals: z.array(z.object({ id: z.string(), statement: z.string() }).strict()),
    /** Requests of this gate not finished yet. */
    actionRequests: z
      .object({
        /** Awaiting a decision: detaching rejects each. The oldest 20 are listed. */
        pendingCount: z.number().int().nonnegative(),
        pending: z.array(
          z
            .object({
              id: z.string(),
              /** The Operation asked for. */
              operationName: z.string(),
              requestedByName: z.string(),
              requestedAt: z.string(),
            })
            .strict(),
        ),
        /** Approved and not started: refused when its turn comes, also once the gate is reattached;
         *  nothing is sent to the gate. */
        approvedCount: z.number().int().nonnegative(),
        /** Already running at the gate: it ends as it would have. */
        executingCount: z.number().int().nonnegative(),
      })
      .strict(),
    /** An open proposal to move this gate to a new address, which detaching withdraws. */
    addressChangePending: z.boolean(),
    /** Pass to `detach_gatekeeper`: it binds the detach to everything above except the goals and
     *  the requests, which move on by themselves (the detach counts them again). */
    previewDigest: z.string(),
  })
  .strict();
export type GatekeeperDetachPreviewWire = z.infer<typeof GatekeeperDetachPreviewWireSchema>;

/** `detach_gatekeeper`'s result: what it ended. */
export const GatekeeperDetachResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    detachedAt: z.string(),
    revokedGrantCount: z.number().int().nonnegative(),
    autoApprovalsTurnedOff: z.array(z.string()),
    rejectedActionRequestCount: z.number().int().nonnegative(),
    addressChangeWithdrawn: z.boolean(),
  })
  .strict();
export type GatekeeperDetachResultWire = z.infer<typeof GatekeeperDetachResultWireSchema>;

/** `reattach_gatekeeper`'s result. */
export const GatekeeperReattachResultWireSchema = z
  .object({ gatekeeperId: z.string(), reattachedAt: z.string() })
  .strict();
export type GatekeeperReattachResultWire = z.infer<typeof GatekeeperReattachResultWireSchema>;

/** The reason `detach_gatekeeper` records on each request it rejects, where a person's decision has
 *  the words they typed: the code, then a sentence naming the system. */
export function gateDetachedDecisionReason(systemName: string): string {
  return `gatekeeper_detached: "${systemName}" was detached from the workspace`;
}

/** The system {@link gateDetachedDecisionReason} names; `null` for any other reason. */
export function gateDetachedReasonSystem(reason: string): string | null {
  return /^gatekeeper_detached: "(.*)" was detached from the workspace$/s.exec(reason)?.[1] ?? null;
}
