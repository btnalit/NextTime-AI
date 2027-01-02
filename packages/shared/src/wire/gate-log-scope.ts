import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// wire/gate-log-scope: which of the platform's own services a gate may read the log of (legacy
// 1164). Reading through a gate takes no grant — every member of a workspace that enabled it may —
// while what the platform's services log belongs to no workspace. So the gate instance carries a
// second list next to its change scope (`gate-change-scope.ts`), set by a platform administrator,
// and the gate hands out no other platform service's log:
//
//   gate -> kernel   the gate announces the services the platform runs (`GateAnnouncedLogScope`)
//   admin -> kernel  `update_gate_instance` `logScopeAllowed` sets the list
//   kernel -> gate   the gate reads the list before every such log (`GateLogScopeAnswer`) — never
//                    from the call itself, so no caller can widen it
//
// The two lists do not touch: each has its own field, its own read and its own refusals. A gate and
// a kernel of two versions meet during an upgrade, and the change scope's shapes are strict, so a
// field added there would take the change scope down with it.
// ---------------------------------------------------------------------------------------------

/** What a log scope lists. One kind today: services of the platform's own compose project, by the
 *  label `docker compose` puts on every container it creates. */
export const GATE_LOG_SCOPE_KINDS = ['compose_service'] as const;

/** A compose service name as a log scope takes it: an exact name, never a pattern. */
export const COMPOSE_SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** The most names a gate announces and a log scope holds. */
export const GATE_LOG_SCOPE_LIMIT = 500;

/** The names a log scope lists — `update_gate_instance`'s `logScopeAllowed`. */
export const GateLogScopeNamesSchema = z
  .array(z.string().regex(COMPOSE_SERVICE_NAME_PATTERN))
  .max(GATE_LOG_SCOPE_LIMIT);

/** What a gate announces about its log scope, with every heartbeat. */
export const GateAnnouncedLogScopeSchema = z
  .object({
    kind: z.enum(GATE_LOG_SCOPE_KINDS),
    /** The services of the platform's own project the gate sees on its host now, sorted. `null`:
     *  the gate could not tell which project is the platform's, and hands out no log until it can. */
    available: GateLogScopeNamesSchema.nullable(),
  })
  .strict();
export type GateAnnouncedLogScope = z.infer<typeof GateAnnouncedLogScopeSchema>;

/** A gate instance's log scope as the platform administrator sees it. */
export const GateLogScopeWireSchema = z
  .object({
    /** What the gate reported last. `null`: it reports none, which is a gate that checks no list —
     *  one from before this list, or put back to it. A list set earlier is kept and still shown:
     *  the administrator must see that nobody keeps to it, and be able to take names off it. */
    announced: GateAnnouncedLogScopeSchema.nullable(),
    /** The platform services whose log may be read. `null`: nobody has set it yet. The gate refuses
     *  either way when nothing is listed; `null` is what the console warns about. */
    allowed: GateLogScopeNamesSchema.nullable(),
  })
  .strict();
export type GateLogScopeWire = z.infer<typeof GateLogScopeWireSchema>;

/** `GET /internal/gates/:gateId/log-scope` — what the gate reads before it hands out a platform
 *  service's log. */
export const GateLogScopeAnswerSchema = z
  .object({ gateId: z.string(), allowed: GateLogScopeNamesSchema.nullable() })
  .strict();
export type GateLogScopeAnswer = z.infer<typeof GateLogScopeAnswerSchema>;

/** Which rule of its log scope stopped a read, in the order a gate checks them. */
export const GATE_LOG_REFUSAL_RULES = [
  /** The gate cannot tell which project is the platform's own, so it hands out no log at all. */
  'platform_unknown',
  /** The list could not be read from the platform. */
  'list_unavailable',
  /** Nobody has set a list yet. */
  'list_unset',
  /** The service is not on the list, or the container names no service a list could hold. */
  'not_listed',
] as const;
export type GateLogRefusalRule = (typeof GATE_LOG_REFUSAL_RULES)[number];

/** A log-scope refusal's message: the rule first, then the sentence — the same form as a change
 *  scope's (`gateChangeRefusalMessage`), for the same readers. */
export function gateLogRefusalMessage(rule: GateLogRefusalRule, sentence: string): string {
  return `log_scope_${rule}: ${sentence}`;
}

const GATE_LOG_REFUSAL = new RegExp(
  `(?:^|\\boperation_refused: )log_scope_(${GATE_LOG_REFUSAL_RULES.join('|')}): `,
);

/** The rule a refusal names — `text` is the gate's message, or what a failed read carries — or
 *  `null` when a log scope did not refuse it. */
export function gateLogRefusalRuleOf(text: string): GateLogRefusalRule | null {
  return (GATE_LOG_REFUSAL.exec(text)?.[1] as GateLogRefusalRule | undefined) ?? null;
}
