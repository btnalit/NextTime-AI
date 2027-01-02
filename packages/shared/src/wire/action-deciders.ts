import { z } from 'zod';

/**
 * C-017: who could decide a request that waits, counted now — never who they are (`list_principals`
 * is an operator's read; the requester asks the workspace, by role). `owners`: every owner;
 * `operators`: the operators whose grant covers it (I14). People only, active only, and without the
 * requester, whom `requesterMayDecide` is about. Both 0 with `requesterMayDecide: false`: nobody can,
 * and the request waits until it expires. GO19b: a plan hint says the same of a request an operation
 * step has yet to make (`PlanHintSchema`).
 */
export const ActionRequestDecidersWireSchema = z
  .object({
    owners: z.number().int().nonnegative(),
    operators: z.number().int().nonnegative(),
    requesterMayDecide: z.boolean(),
  })
  .strict();
export type ActionRequestDecidersWire = z.infer<typeof ActionRequestDecidersWireSchema>;
