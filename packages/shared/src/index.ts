/**
 * @nexttime/shared — the domain layer (design doc §7.10): enums, transition tables, the
 * capability registry, the platform event vocabulary, ActionDescription/Operation schemas, and
 * the Handle-token wire primitive (claims schema + local EdDSA verification, S1.7) shared by
 * every verifier — the kernel and `llm-proxy` alike.
 * Depends on nothing else in this monorepo (enforced by .dependency-cruiser.cjs).
 */

export * from './enums.js';
export * from './transitions.js';
export * from './capabilities.js';
export * from './envelope.js';
export * from './events.js';
export * from './action-description.js';
export * from './action-failure-reason.js';
export * from './echoed-text.js';
export * from './gate-tool-name.js';
export * from './storable-text.js';
export * from './http.js';
export * from './redirect.js';
export * from './handle-token.js';
export * from './handle-binding.js';
export * from './gate-host-token.js';
export * from './llm-admin-token.js';
export * from './internal-token.js';
export * from './agent-host-protocol.js';
export * from './worker-definition.js';
export * from './chat-message-content.js';
export * from './skill.js';
export * from './name-limits.js';
export * from './procedure.js';
export * from './predicate.js';
export * from './draft-evaluation.js';
export * from './eval-case.js';
export * from './output-schema.js';
export * from './json-schema.js';
export * from './outcome-basis.js';
export * from './skill-stats.js';
export * from './goal-stats.js';
export * from './goal-plan.js';
export * from './trigger.js';
export * from './attachment.js';
export * from './attachment-parser.js';
export * from './source-kinds.js';
export * from './combination.js';
export * from './goal-planner.js';
export * from './goal-review.js';
export * from './goal-precedents.js';
export * from './ontology-definition.js';
export * from './worker-result.js';
export * from './worker-tool-calls.js';
export * from './tool-result-text.js';
export * from './tool-call-secrets.js';
export * from './token-budget.js';
export * from './model-limits.js';
export * from './effective-model-limits.js';
export * from './image-ref.js';
export * from './correlation.js';
export * from './model-call-purpose.js';
export * from './metrics.js';
export * from './net-address.js';
export * from './outbound-target.js';
export * from './packaged-gate.js';
export * from './release-channel.js';
export * from './provider-health.js';
export * from './secret-field-name.js';
export * from './address-credential.js';
export * from './roles.js';
export * from './wire/index.js';

export const VERSION = '0.1.0';
