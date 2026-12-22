import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// wire/gate-change-scope: which targets a gate's change Operations may act on (legacy 1153).
//
// A gate that reaches a whole host — the Docker gate today — can name far more targets than anyone
// meant it to change, and approving one call says nothing about the next. So the gate instance
// carries a list of what may be changed, set by a platform administrator, and the gate refuses
// everything else before it touches the target:
//
//   gate -> kernel   the gate announces what it could be pointed at (`GateAnnouncedChangeScope`)
//   admin -> kernel  `update_gate_instance` `changeScopeAllowed` sets the list
//   kernel -> gate   the gate reads the list before every change (`GateChangeScopeAnswer`) — never
//                    from the call itself, so no caller can widen it
// ---------------------------------------------------------------------------------------------

/** What a change scope lists. One kind today: compose projects, by the label `docker compose`
 *  puts on every container it creates. */
export const GATE_CHANGE_SCOPE_KINDS = ['compose_project'] as const;

/** A compose project name as a change scope takes it. Compose's own rule is narrower (lower case,
 *  digits, `-`, `_`); this admits every label value another tool plausibly writes there and nothing
 *  that could be mistaken for a pattern — a scope is a list of exact names, never a wildcard. */
export const COMPOSE_PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** The most names a gate announces and a change scope holds. */
export const GATE_CHANGE_SCOPE_LIMIT = 500;

/** The names a change scope lists — `update_gate_instance`'s `changeScopeAllowed`. */
export const GateChangeScopeNamesSchema = z
  .array(z.string().regex(COMPOSE_PROJECT_NAME_PATTERN))
  .max(GATE_CHANGE_SCOPE_LIMIT);

/** What a gate announces about its change scope, with every heartbeat. */
export const GateAnnouncedChangeScopeSchema = z
  .object({
    kind: z.enum(GATE_CHANGE_SCOPE_KINDS),
    /** The project the platform itself runs in — never changeable through the gate, whatever the
     *  list says. `null`: the gate could not tell, and refuses every change until it can. */
    platform: z.string().regex(COMPOSE_PROJECT_NAME_PATTERN).nullable(),
    /** The other projects the gate sees on its host now, sorted. */
    available: GateChangeScopeNamesSchema,
  })
  .strict();
export type GateAnnouncedChangeScope = z.infer<typeof GateAnnouncedChangeScopeSchema>;

/** A gate instance's change scope as the platform administrator sees it. */
export const GateChangeScopeWireSchema = GateAnnouncedChangeScopeSchema.extend({
  /** The projects a change may act on. `null`: nobody has set it yet. The gate refuses every
   *  change either way when nothing is listed; `null` is what the console warns about. */
  allowed: GateChangeScopeNamesSchema.nullable(),
}).strict();
export type GateChangeScopeWire = z.infer<typeof GateChangeScopeWireSchema>;

/** `GET /internal/gates/:gateId/change-scope` — what the gate reads before a change. */
export const GateChangeScopeAnswerSchema = z
  .object({ gateId: z.string(), allowed: GateChangeScopeNamesSchema.nullable() })
  .strict();
export type GateChangeScopeAnswer = z.infer<typeof GateChangeScopeAnswerSchema>;

/** Which rule of its change scope stopped a call, in the order a gate checks them. */
export const GATE_CHANGE_REFUSAL_RULES = [
  /** The gate cannot tell which project is the platform's own, so it changes nothing. */
  'platform_unknown',
  /** The target is in the platform's own project. */
  'platform_project',
  /** The target is in no project, so no list could have named it. */
  'no_project',
  /** The list could not be read from the platform. */
  'list_unavailable',
  /** Nobody has set a list yet. */
  'list_unset',
  /** The target's project is not on the list. */
  'not_listed',
] as const;
export type GateChangeRefusalRule = (typeof GATE_CHANGE_REFUSAL_RULES)[number];

/** A change-scope refusal's message: the rule first, then the sentence. The kernel records it after
 *  the gate's code (`operation_refused: change_scope_not_listed: …`), so the audit names the rule
 *  and the console can say what to do in the reader's language without reading the sentence. */
export function gateChangeRefusalMessage(rule: GateChangeRefusalRule, sentence: string): string {
  return `change_scope_${rule}: ${sentence}`;
}

const GATE_CHANGE_REFUSAL = new RegExp(
  `(?:^|\\boperation_refused: )change_scope_(${GATE_CHANGE_REFUSAL_RULES.join('|')}): `,
);

/** The rule a refusal names — `text` is the gate's message, the reason a failed request carries,
 *  or a tool result holding that reason — or `null` when a change scope did not refuse it. */
export function gateChangeRefusalRuleOf(text: string): GateChangeRefusalRule | null {
  return (GATE_CHANGE_REFUSAL.exec(text)?.[1] as GateChangeRefusalRule | undefined) ?? null;
}
