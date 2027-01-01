import { describe, expect, it } from 'vitest';
import {
  ACTION_REQUEST_FAILURE_KIND_VALUES,
  ACTION_REQUEST_STATUS_VALUES,
  ActionRequestFailureKindSchema,
  ActionRequestStatusSchema,
  BLAST_RADIUS_VALUES,
  BlastRadiusSchema,
  CAPABILITY_CHANNEL_VALUES,
  CONFLICT_STATUS_VALUES,
  CONFLICT_TYPE_VALUES,
  CapabilityChannelSchema,
  ConflictStatusSchema,
  ConflictTypeSchema,
  DECISION_STATUS_VALUES,
  DRAFT_ORIGIN_VALUES,
  DecisionStatusSchema,
  DraftOriginSchema,
  EPISTEMIC_STATUS_VALUES,
  EVALUATION_START_REFUSAL_VALUES,
  EXTENSION_MODE_VALUES,
  EpistemicStatusSchema,
  EvaluationStartRefusalSchema,
  ExtensionModeSchema,
  GATE_CREDENTIAL_MODE_VALUES,
  GOAL_ABSENCE_BASELINE_STATUS_VALUES,
  GOAL_ACCEPTANCE_CHECK_KIND_VALUES,
  GOAL_ACCEPTANCE_CHECK_STATUS_VALUES,
  GOAL_CHECK_BASELINE_STATUS_VALUES,
  GOAL_OUTCOME_BASIS_VALUES,
  GOAL_OUTCOME_VALUES,
  GOAL_RUN_PAUSE_AUTHORITY_VALUES,
  GOAL_RUN_PAUSE_REASON_VALUES,
  GOAL_RUN_STATUS_VALUES,
  GOAL_STEP_KIND_VALUES,
  GRANT_STATUS_VALUES,
  GateCredentialModeSchema,
  GoalAbsenceBaselineStatusSchema,
  GoalAcceptanceCheckKindSchema,
  GoalAcceptanceCheckStatusSchema,
  GoalCheckBaselineStatusSchema,
  GoalOutcomeBasisSchema,
  GoalOutcomeSchema,
  GoalRunPauseAuthoritySchema,
  GoalRunPauseReasonSchema,
  GoalRunStatusSchema,
  GoalStepKindSchema,
  GrantStatusSchema,
  META_ONTOLOGY_OBJECT_TYPE_VALUES,
  MetaOntologyObjectTypeSchema,
  OPERATION_MODE_VALUES,
  OPERATION_STATUS_VALUES,
  OperationModeSchema,
  OperationStatusSchema,
  PLAN_REVISION_STATUS_VALUES,
  POLICY_DECISION_VALUES,
  PRINCIPAL_KIND_VALUES,
  PRINCIPAL_REFUSAL_REASON_VALUES,
  PUBLISHABLE_STATUS_VALUES,
  PlanRevisionStatusSchema,
  PolicyDecisionSchema,
  PrincipalKindSchema,
  PrincipalRefusalReasonSchema,
  PublishableStatusSchema,
  ROLE_VALUES,
  RoleSchema,
  SESSION_KIND_VALUES,
  STEP_APPROVAL_STATUS_VALUES,
  STEP_RUN_FAILURE_CATEGORY_VALUES,
  STEP_RUN_STATUS_VALUES,
  STEP_RUN_WAITING_REASON_VALUES,
  SessionKindSchema,
  StepApprovalStatusSchema,
  StepRunFailureCategorySchema,
  StepRunStatusSchema,
  StepRunWaitingReasonSchema,
  TASK_FAILURE_CATEGORY_VALUES,
  TASK_FAILURE_REASON_VALUES,
  TASK_REFUSAL_VALUES,
  TASK_STATUS_VALUES,
  TURN_NOT_STARTED_REASON_VALUES,
  TURN_STATUS_VALUES,
  TaskFailureCategorySchema,
  TaskFailureReasonSchema,
  TaskRefusalSchema,
  TaskStatusSchema,
  TurnNotStartedReasonSchema,
  TurnStatusSchema,
  WORKER_DEFINITION_KIND_VALUES,
  WORKER_RUN_STATUS_VALUES,
  WorkerDefinitionKindSchema,
  WorkerRunStatusSchema,
  isGateCredentialMode,
  isMetaOntologyObjectType,
} from './enums.js';

const enumsUnderTest = [
  ['PrincipalKind', PRINCIPAL_KIND_VALUES, PrincipalKindSchema, ['human', 'agent', 'service']],
  [
    'PrincipalRefusalReason',
    PRINCIPAL_REFUSAL_REASON_VALUES,
    PrincipalRefusalReasonSchema,
    [
      'last_owner',
      'self_disable',
      'platform_managed',
      'human_api_key',
      'reserved_name',
      'disabled',
      'not_addable_back',
    ],
  ],
  ['Role', ROLE_VALUES, RoleSchema, ['owner', 'builder', 'operator', 'member', 'auditor']],
  [
    'SessionKind',
    SESSION_KIND_VALUES,
    SessionKindSchema,
    ['web', 'entry', 'worker_run', 'mcp_session', 'service', 'admin_agent'],
  ],
  [
    'EpistemicStatus',
    EPISTEMIC_STATUS_VALUES,
    EpistemicStatusSchema,
    ['observed', 'extracted', 'inferred', 'asserted', 'verified', 'contradicted'],
  ],
  [
    'ConflictType',
    CONFLICT_TYPE_VALUES,
    ConflictTypeSchema,
    ['value', 'type', 'relationship', 'temporal', 'logical'],
  ],
  [
    'ConflictStatus',
    CONFLICT_STATUS_VALUES,
    ConflictStatusSchema,
    ['open', 'resolved', 'accepted_both', 'dismissed'],
  ],
  [
    'DecisionStatus',
    DECISION_STATUS_VALUES,
    DecisionStatusSchema,
    [
      'proposed',
      'approved',
      'rejected',
      'executed',
      'verified',
      'failed',
      'superseded',
      'archived',
    ],
  ],
  [
    'ActionRequestStatus',
    ACTION_REQUEST_STATUS_VALUES,
    ActionRequestStatusSchema,
    [
      'proposed',
      'policy_evaluated',
      'auto_approved',
      'pending_approval',
      'approved',
      'rejected',
      'expired',
      'denied',
      'executing',
      'executed',
      'failed',
      'verified',
      'compensated',
      'withdrawn',
    ],
  ],
  [
    'ActionRequestFailureKind',
    ACTION_REQUEST_FAILURE_KIND_VALUES,
    ActionRequestFailureKindSchema,
    ['not_delivered', 'refused', 'outcome_unknown'],
  ],
  [
    'TaskStatus',
    TASK_STATUS_VALUES,
    TaskStatusSchema,
    ['created', 'queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled'],
  ],
  [
    'TaskFailureReason',
    TASK_FAILURE_REASON_VALUES,
    TaskFailureReasonSchema,
    [
      'timeout',
      'no_result',
      'worker_failed',
      'spawn_failed',
      'spawn_lost',
      'run_lost',
      'budget_exhausted',
      'terminated',
      'model_refused',
      'evaluation_withheld',
      'evaluation_paused',
    ],
  ],
  [
    'EvaluationStartRefusal',
    EVALUATION_START_REFUSAL_VALUES,
    EvaluationStartRefusalSchema,
    ['evaluation_withheld', 'evaluation_paused'],
  ],
  [
    'TurnNotStartedReason',
    TURN_NOT_STARTED_REASON_VALUES,
    TurnNotStartedReasonSchema,
    [
      'evaluation_withheld',
      'evaluation_paused',
      'not_allowed',
      'access_revoked',
      'agent_unavailable',
      'agent_busy',
      'waited_too_long',
      'agent_start_failed',
    ],
  ],
  [
    'TaskFailureCategory',
    TASK_FAILURE_CATEGORY_VALUES,
    TaskFailureCategorySchema,
    ['no_result', 'worker_error', 'limit_reached', 'platform', 'other'],
  ],
  [
    'TaskRefusal',
    TASK_REFUSAL_VALUES,
    TaskRefusalSchema,
    ['output_rejected', 'rejected', 'expired', 'denied', 'refused', 'none'],
  ],
  [
    'WorkerRunStatus',
    WORKER_RUN_STATUS_VALUES,
    WorkerRunStatusSchema,
    ['provisioning', 'running', 'suspended', 'terminated'],
  ],
  [
    'TurnStatus',
    TURN_STATUS_VALUES,
    TurnStatusSchema,
    ['queued', 'running', 'completed', 'interrupted', 'failed'],
  ],
  [
    'PublishableStatus',
    PUBLISHABLE_STATUS_VALUES,
    PublishableStatusSchema,
    ['draft', 'published', 'deprecated'],
  ],
  ['DraftOrigin', DRAFT_ORIGIN_VALUES, DraftOriginSchema, ['human', 'agent', 'platform']],
  [
    'OperationStatus',
    OPERATION_STATUS_VALUES,
    OperationStatusSchema,
    ['draft', 'published', 'deprecated', 'discarded'],
  ],
  ['GrantStatus', GRANT_STATUS_VALUES, GrantStatusSchema, ['active', 'revoked', 'expired']],
  ['OperationMode', OPERATION_MODE_VALUES, OperationModeSchema, ['observe', 'execute']],
  ['BlastRadius', BLAST_RADIUS_VALUES, BlastRadiusSchema, ['low', 'medium', 'high']],
  ['CapabilityChannel', CAPABILITY_CHANNEL_VALUES, CapabilityChannelSchema, ['human', 'handle']],
  [
    'WorkerDefinitionKind',
    WORKER_DEFINITION_KIND_VALUES,
    WorkerDefinitionKindSchema,
    ['entry', 'worker'],
  ],
  [
    'ExtensionMode',
    EXTENSION_MODE_VALUES,
    ExtensionModeSchema,
    ['entry', 'worker', 'interactive', 'admin'],
  ],
  [
    'GateCredentialMode',
    GATE_CREDENTIAL_MODE_VALUES,
    GateCredentialModeSchema,
    ['shared', 'connected_account'],
  ],
  [
    'MetaOntologyObjectType',
    META_ONTOLOGY_OBJECT_TYPE_VALUES,
    MetaOntologyObjectTypeSchema,
    ['WorkerDefinition', 'Gatekeeper', 'Operation', 'Capability', 'Skill', 'Procedure'],
  ],
  [
    'PolicyDecision',
    POLICY_DECISION_VALUES,
    PolicyDecisionSchema,
    ['allow', 'require_approval', 'deny'],
  ],
  [
    'GoalRunStatus',
    GOAL_RUN_STATUS_VALUES,
    GoalRunStatusSchema,
    [
      'proposed',
      'running',
      'paused',
      'verifying',
      'completed',
      'cancelling',
      'cancelled',
      'failed',
    ],
  ],
  [
    'GoalRunPauseReason',
    GOAL_RUN_PAUSE_REASON_VALUES,
    GoalRunPauseReasonSchema,
    [
      'requested',
      'budget_exhausted',
      'no_progress',
      'authority_lost',
      'needs_decision',
      'awaiting_reconcile',
      'model_refused',
    ],
  ],
  [
    'GoalRunPauseAuthority',
    GOAL_RUN_PAUSE_AUTHORITY_VALUES,
    GoalRunPauseAuthoritySchema,
    ['requester', 'owner'],
  ],
  ['GoalOutcome', GOAL_OUTCOME_VALUES, GoalOutcomeSchema, ['achieved', 'not_achieved', 'reported']],
  [
    'GoalOutcomeBasis',
    GOAL_OUTCOME_BASIS_VALUES,
    GoalOutcomeBasisSchema,
    ['verified_by_check', 'requester', 'reviewer_assessed'],
  ],
  [
    'GoalAcceptanceCheckKind',
    GOAL_ACCEPTANCE_CHECK_KIND_VALUES,
    GoalAcceptanceCheckKindSchema,
    [
      'observe_predicate',
      'observe_absent',
      'fact_predicate',
      'requester_confirm',
      'review',
      'observe_compare',
    ],
  ],
  [
    'GoalAcceptanceCheckStatus',
    GOAL_ACCEPTANCE_CHECK_STATUS_VALUES,
    GoalAcceptanceCheckStatusSchema,
    ['pending', 'passed', 'failed', 'unavailable', 'superseded'],
  ],
  [
    'GoalAbsenceBaselineStatus',
    GOAL_ABSENCE_BASELINE_STATUS_VALUES,
    GoalAbsenceBaselineStatusSchema,
    ['pending', 'seen_present', 'never_seen_present', 'unavailable', 'superseded'],
  ],
  [
    'GoalCheckBaselineStatus',
    GOAL_CHECK_BASELINE_STATUS_VALUES,
    GoalCheckBaselineStatusSchema,
    ['pending', 'satisfied', 'unsatisfied', 'unavailable', 'superseded'],
  ],
  [
    'PlanRevisionStatus',
    PLAN_REVISION_STATUS_VALUES,
    PlanRevisionStatusSchema,
    ['proposed', 'accepted', 'rejected'],
  ],
  [
    'StepRunStatus',
    STEP_RUN_STATUS_VALUES,
    StepRunStatusSchema,
    [
      'pending',
      'ready',
      'running',
      'waiting',
      'succeeded',
      'failed',
      'superseded',
      'cancelled',
      'skipped',
    ],
  ],
  [
    'StepRunWaitingReason',
    STEP_RUN_WAITING_REASON_VALUES,
    StepRunWaitingReasonSchema,
    ['approval', 'reconcile', 'external', 'acceptance', 'acceptance_unavailable', 'step_approval'],
  ],
  [
    'StepRunFailureCategory',
    STEP_RUN_FAILURE_CATEGORY_VALUES,
    StepRunFailureCategorySchema,
    [
      'transient',
      'authority_lost',
      'contract_violation',
      'verification_failed',
      'outcome_unknown',
      'action_refused',
      'not_approved',
    ],
  ],
  ['GoalStepKind', GOAL_STEP_KIND_VALUES, GoalStepKindSchema, ['worker', 'operation', 'approval']],
  [
    'StepApprovalStatus',
    STEP_APPROVAL_STATUS_VALUES,
    StepApprovalStatusSchema,
    ['pending', 'approved', 'rejected', 'expired', 'withdrawn'],
  ],
] as const;

describe('enums', () => {
  it('covers all 45 domain enums required by R4 + S2.2 + S2.6 + R-55 (TurnStatus) + legacy 278 (OperationStatus) + S11 GO1 (ActionRequestFailureKind and the GoalRun / PlanRevision / StepRun vocabulary) + legacy 324 (TaskFailureReason) + the member-management refusal reasons (PrincipalRefusalReason) + S11 GO3b (GoalRunPauseAuthority) + S11 GO4a (GoalAcceptanceCheckKind / Status) + S11 W1a E2-1 (TaskFailureCategory / TaskRefusal) + S11 「门确认不存在」 B-c (GoalAbsenceBaselineStatus) + S11 AA3a (DraftOrigin, legacy 293) + legacy 757 (GateCredentialMode) + legacy 515 (EvaluationStartRefusal) + legacy 1180 (TurnNotStartedReason) + C-006 TR3b (GoalOutcome) + GO19 (GoalStepKind / StepApprovalStatus) + RS2 (GoalCheckBaselineStatus)', () => {
    expect(enumsUnderTest).toHaveLength(45);
  });

  for (const [name, values, schema, expected] of enumsUnderTest) {
    describe(name, () => {
      it('matches the exact expected value list and order', () => {
        expect(values).toEqual(expected);
      });

      it('has no duplicate values', () => {
        expect(new Set(values).size).toBe(values.length);
      });

      it('accepts every value via its Zod schema', () => {
        for (const value of values) {
          expect(schema.parse(value)).toBe(value);
        }
      });

      it('rejects a value outside the enum', () => {
        expect(() => schema.parse('__not_a_real_value__')).toThrow();
      });
    });
  }
});

describe('isGateCredentialMode (legacy 757)', () => {
  it('accepts every gate credential mode and nothing else', () => {
    for (const value of GATE_CREDENTIAL_MODE_VALUES) {
      expect(isGateCredentialMode(value)).toBe(true);
    }
    for (const value of ['', 'Shared', 'per_member', null, undefined, 1, ['shared'], {}]) {
      expect(isGateCredentialMode(value)).toBe(false);
    }
  });
});

describe('isMetaOntologyObjectType', () => {
  it('accepts every meta-ontology ObjectType', () => {
    for (const value of META_ONTOLOGY_OBJECT_TYPE_VALUES) {
      expect(isMetaOntologyObjectType(value)).toBe(true);
    }
  });

  it('rejects a non-meta-ontology ObjectType', () => {
    expect(isMetaOntologyObjectType('SomeOtherObjectType')).toBe(false);
  });
});
