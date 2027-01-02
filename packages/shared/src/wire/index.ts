/**
 * wire/index: the wire-resource schema library (docs/wire-contract-conventions.md §5, S3.7 "使用
 * 共享的资源 schema... 一处定义，被结果与推送事件复用"). Every capability `resultSchema` in
 * `capabilities.ts` that returns a named platform resource, and every WS push event in
 * `events.ts` whose payload is that same resource (or an exact subset of it), imports from here —
 * never a second, independently-typed copy of the same shape.
 */

export * from './action-deciders.js';
export * from './attribution.js';
export * from './chat.js';
export * from './graph.js';
export * from './ontology.js';
export * from './governance.js';
export * from './connection.js';
export * from './gate-address-change.js';
export * from './gate-detachment.js';
export * from './gate-change-scope.js';
export * from './gate-log-scope.js';
export * from './task.js';
export * from './goal.js';
export * from './step-approval.js';
export * from './worker.js';
export * from './worker-discovery.js';
export * from './identity.js';
export * from './ingest.js';
export * from './provenance.js';
export * from './platform.js';
export * from './llm-admin.js';
export * from './readiness.js';
export * from './change-plan.js';
export * from './admin-proposal.js';
export * from './received-admin-proposal.js';
export * from './platform-change.js';
export * from './packs.js';
export * from './procedure-stats.js';
export * from './goal-costs.js';
export * from './goal-stats.js';
export * from './skill-stats.js';
export * from './worker-definition-stats.js';
export * from './combination-candidates.js';
export * from './eval.js';
export * from './platform-state.js';
export * from './admin-agent.js';
export * from './notification.js';
export * from './trigger.js';
export * from './attachment.js';
export * from './usage.js';
