import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRINCIPAL_REFUSAL_REASON_VALUES, UnstorableTextError } from '@nexttime/shared';
import { generateKeyPair } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import {
  GateConnectionSecretsUnavailableError,
  GatekeeperClientError,
  GatekeeperTimeoutError,
  HttpGatekeeperClient,
  platformGateTarget,
} from '../../adapters/gatekeeper-client/index.js';
import { OutboundTargetRefusedError } from '../../adapters/outbound-target/index.js';
import {
  ChangeRollbackConflictError,
  ChangeSegmentNotFoundError,
  ChangeSegmentRolledBackError,
  ChangeVerificationChangedError,
} from '../../application/change-plan/index.js';
import {
  ChatNotFoundError,
  IdempotencyKeyReusedError,
  TurnAlreadyRunningError,
} from '../../application/chat/index.js';
import { ChatArchivedError } from '../../application/chat/index.js';
import {
  EvaluationContentWithheldError,
  EvaluationProbeHoldError,
} from '../../application/eval-seal/index.js';
import {
  EvalFixtureGateInUseError,
  EvalRunNotFoundError,
  EvaluationBudgetExhaustedError,
} from '../../application/eval/index.js';
import { GatekeeperLandingRefusedError } from '../../application/gates/index.js';
import { NoActiveTurnError, TurnNotFoundError } from '../../application/gateway/handlers.js';
import {
  CapabilityNotImplementedError,
  ConflictNotFoundError,
  ConnectionCredentialRequiredError,
  ConnectionEndpointIsPlatformGateError,
  ConnectionManifestFetchError,
  ConnectionSecretConflictError,
  ConnectionSecretInUseError,
  ConnectionSecretInvalidError,
  ConnectorNotSelfServeError,
  DecisionNotFoundError,
  DecisionQuerySinceInvalidError,
  DecisionReferenceError,
  ExplainNodeNotFoundError,
  FactHasNoEvidenceError,
  FactNotFoundError,
  GateAddressChangeError,
  OntologyBaseMovedError,
  OntologyChangeValidationError,
  OntologyDraftNotFoundError,
  OntologyFamilyReservedError,
  OntologyLinkEndpointError,
  OntologyNameInvalidError,
  OntologyViolationError,
  PrincipalOperationRefusedError,
  SupersedeIdentityMismatchError,
  WorkerResultValidationError,
  generateApiKey,
  hashApiKey,
  markCredentialLeftOnGate,
} from '../../application/gateway/index.js';
import {
  OperationDisabledError,
  RETIRED_API_KEY_MESSAGE,
  RetiredApiKeyFormat,
  UnauthorizedError,
  UnknownOperationError,
} from '../../application/gateway/index.js';
import { NameTooLongError } from '../../application/gateway/name-length.js';
import {
  GoalPlanValidationError,
  GoalRunForbiddenError,
  GoalRunInputError,
  GoalRunStateError,
} from '../../application/goal/index.js';
import { PackNotFoundError } from '../../application/packs/index.js';
import { TaskRuntimeNotConfiguredError } from '../../application/task/index.js';
import {
  DraftNotRejectableError,
  FamilyDraftPendingError,
  ProcedureStepReferenceError,
  SkillFamilyNameChangedError,
  SkillNameConflictError,
  SkillValidationError,
  WorkerDefinitionNotFoundError,
  WorkerDefinitionNotPublishedError,
  WorkerDefinitionReferenceError,
  WorkerDefinitionSupersededError,
} from '../../application/worker/index.js';
import { ApprovalReasonRequiredError } from '../../governance/approval/index.js';
import {
  HANDLE_SIGNING_ALG,
  HandleIssuanceError,
  HandleRevoked,
  NotProposerError,
  ReviewedDraftChangedError,
  ScopeValidationError,
  issueHandle,
} from '../../governance/capability/index.js';
import {
  ConnectionRequestNotFoundError,
  GatekeeperNotFoundError,
} from '../../governance/connections/index.js';
import { ConnectionParamsCarryCredentialsError } from '../../governance/connections/index.js';
import {
  OperationDefinitionUnreadableError,
  OperationNameInvalidError,
} from '../../governance/gatekeepers/index.js';
import {
  OperationDeclaresGateOwnedParamsError,
  OperationIdentityConflictError,
} from '../../governance/gatekeepers/index.js';
import {
  ObserveParamsCarryCredentialsError,
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
} from '../../governance/redaction/index.js';
import { createServer } from '../../index.js';
import { AUTHORITY_CHANGED_MESSAGE, mapCapabilityError } from './capability-route.js';

/**
 * interfaces/http/capability-route.test: HTTP-level tests through Fastify `inject` (no real
 * listener — docs/development-tasks.md S1.3 item 8 "Test HTTP through Fastify inject"). Two
 * suites:
 *
 *   - Unit (no DB): the Authorization-header short-circuit — "无 key 401" never touches the
 *     database.
 *   - Integration (DATABASE_URL, auto-skip otherwise): the full auth → authorize → dispatch →
 *     audit path end-to-end, including the S1.3 acceptance criterion "member 调 grant_capability
 *     403".
 */

const neverConnectPool: PoolLike = {
  connect(): Promise<PoolClient> {
    throw new Error('should not touch the database for this request');
  },
};

describe('mapCapabilityError — legacy 906: a key minted before the ntk_ prefix (unit)', () => {
  it('says why, still as unauthorized; any other refused credential is told nothing more', () => {
    expect(
      mapCapabilityError(
        new UnauthorizedError('invalid credentials', { cause: new RetiredApiKeyFormat() }),
      ),
    ).toEqual({ status: 401, code: 'unauthorized', message: RETIRED_API_KEY_MESSAGE });
    expect(
      mapCapabilityError(
        new UnauthorizedError('invalid credentials', { cause: new Error('bad jwt') }),
      ),
    ).toEqual({ status: 401, code: 'unauthorized', message: 'unauthorized' });
  });
});

describe('mapCapabilityError — a credential left on the gate (P2, UX review of #1769) (unit)', () => {
  it('a create_connection refusal whose credential stayed on the gate says so in details, beside its own; any other says nothing', () => {
    const landing = new GatekeeperLandingRefusedError(
      'endpoint_already_connected',
      '00000000-0000-4000-8000-000000000001',
      'synthetic: already connected',
      'Synthetic gate',
    );
    expect(mapCapabilityError(landing).details).toEqual({
      gatekeeperId: '00000000-0000-4000-8000-000000000001',
      gatekeeperName: 'Synthetic gate',
    });
    markCredentialLeftOnGate(landing, 'stored');
    expect(mapCapabilityError(landing)).toEqual({
      status: 409,
      code: 'endpoint_already_connected',
      message: 'synthetic: already connected',
      details: {
        gatekeeperId: '00000000-0000-4000-8000-000000000001',
        gatekeeperName: 'Synthetic gate',
        credentialLeftOnGate: 'stored',
      },
    });
    // A refusal with no details of its own, and one the caller is told nothing about (500).
    const notSelfServe = new ConnectorNotSelfServeError('http', 'disabled');
    markCredentialLeftOnGate(notSelfServe, 'possibly_stored');
    expect(mapCapabilityError(notSelfServe).details).toEqual({
      credentialLeftOnGate: 'possibly_stored',
    });
    const unexpected = new Error('synthetic: connection lost');
    markCredentialLeftOnGate(unexpected, 'stored');
    expect(mapCapabilityError(unexpected)).toMatchObject({
      status: 500,
      code: 'internal_error',
      details: { credentialLeftOnGate: 'stored' },
    });
    expect(mapCapabilityError(unexpected).message).not.toContain('synthetic');
    expect(mapCapabilityError(new Error('synthetic: other')).details).toBeUndefined();
  });
});

describe('mapCapabilityError — S10 E3-1b fixture gate in use (unit)', () => {
  it('names the cases still using the gate in details, beside the 409 code', () => {
    const cases = [
      { id: 'case-1', title: 'Finds a missing host' },
      { id: 'case-2', title: 'Restarts web-1' },
    ];
    expect(mapCapabilityError(new EvalFixtureGateInUseError('hosts', cases))).toEqual({
      status: 409,
      code: 'fixture_gate_in_use',
      message: expect.stringMatching(/answers calls in 2 case\(s\)/),
      details: { caseCount: 2, cases },
    });
  });

  it('names at most 50 cases, and counts them all', () => {
    const cases = Array.from({ length: 60 }, (_, i) => ({ id: `case-${i}`, title: `Case ${i}` }));
    const mapped = mapCapabilityError(new EvalFixtureGateInUseError('hosts', cases));
    expect(mapped.details).toMatchObject({ caseCount: 60 });
    expect((mapped.details as { cases: unknown[] }).cases).toHaveLength(50);
  });
});

describe('mapCapabilityError — S10 E3-2a evaluation runs (unit)', () => {
  it('a spent evaluation budget is 429 evaluation_budget_exhausted, with the budget and what was spent', () => {
    expect(mapCapabilityError(new EvaluationBudgetExhaustedError(10, 10.25))).toEqual({
      status: 429,
      code: 'evaluation_budget_exhausted',
      message: expect.stringMatching(/evaluation\.monthly_cost_budget_usd/),
      details: { budgetUsd: 10, spentUsd: 10.25 },
    });
  });

  it('an unknown run is 404 not_found', () => {
    expect(mapCapabilityError(new EvalRunNotFoundError('run-1'))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });
});

describe('mapCapabilityError — S6-A chat lifecycle (unit)', () => {
  it('ChatArchivedError maps to 409 chat_archived', () => {
    expect(mapCapabilityError(new ChatArchivedError('chat-1'))).toMatchObject({
      status: 409,
      code: 'chat_archived',
    });
  });
});

describe('mapCapabilityError — S6-A / C25 approve.reason (unit)', () => {
  it('ApprovalReasonRequiredError maps to 400 with its own code reason_required', () => {
    expect(mapCapabilityError(new ApprovalReasonRequiredError('ar-1'))).toMatchObject({
      status: 400,
      code: 'reason_required',
    });
  });
});

describe('mapCapabilityError — S11 P1-C packs (unit)', () => {
  it('PackNotFoundError → 404 pack_not_found', () => {
    expect(mapCapabilityError(new PackNotFoundError('no-such-pack'))).toMatchObject({
      status: 404,
      code: 'pack_not_found',
    });
  });
});

describe('mapCapabilityError — S11 P1-B change segment rollback (unit)', () => {
  it('ChangeSegmentNotFoundError → 404 change_segment_not_found', () => {
    expect(mapCapabilityError(new ChangeSegmentNotFoundError('seg-1'))).toMatchObject({
      status: 404,
      code: 'change_segment_not_found',
    });
  });

  it('ChangeSegmentRolledBackError → 409 change_segment_rolled_back', () => {
    expect(mapCapabilityError(new ChangeSegmentRolledBackError('seg-1'))).toMatchObject({
      status: 409,
      code: 'change_segment_rolled_back',
    });
  });

  it('ChangeRollbackConflictError → 409 change_rollback_conflict with each blocked item in details', () => {
    const item = {
      ordinal: 1,
      kind: 'ontology_version' as const,
      target: { family: 'ops-assets', ontologyId: 'o-1' },
      blocker: 'replaced' as const,
      blockedBy: { segmentId: 'seg-2' },
      conflicts: [],
      linkEnds: [],
    };
    const mapped = mapCapabilityError(new ChangeRollbackConflictError('seg-1', [item]));
    expect(mapped).toMatchObject({
      status: 409,
      code: 'change_rollback_conflict',
      details: { items: [item] },
    });
    expect(mapped.message).toContain('seg-2');
  });

  it('ChangeVerificationChangedError (legacy 1074) → 409 change_plan_changed', () => {
    const mapped = mapCapabilityError(new ChangeVerificationChangedError('seg-1'));
    expect(mapped).toMatchObject({ status: 409, code: 'change_plan_changed' });
    expect(mapped.message).toContain('verify it again');
  });
});

describe('mapCapabilityError — P0b landing refusals (unit)', () => {
  it('endpoint_already_connected maps to 409 with the Gatekeeper at that address and its name (UX acceptance of #620, P2-3)', () => {
    expect(
      mapCapabilityError(
        new GatekeeperLandingRefusedError('endpoint_already_connected', 'gk-1', 'taken', 'Billing'),
      ),
    ).toEqual({
      status: 409,
      code: 'endpoint_already_connected',
      message: 'taken',
      details: { gatekeeperId: 'gk-1', gatekeeperName: 'Billing' },
    });
  });

  it('self_connection_suspended maps to 409 with the Gatekeeper only', () => {
    expect(
      mapCapabilityError(
        new GatekeeperLandingRefusedError('self_connection_suspended', 'gk-2', 'suspended'),
      ),
    ).toEqual({
      status: 409,
      code: 'self_connection_suspended',
      message: 'suspended',
      details: { gatekeeperId: 'gk-2' },
    });
  });
});

describe('mapCapabilityError — legacy 232 unknown operation (unit)', () => {
  it('UnknownOperationError maps to 404 unknown_operation with its details, never the requested name', () => {
    expect(mapCapabilityError(new UnknownOperationError('gk-1', 'none'))).toMatchObject({
      status: 404,
      code: 'unknown_operation',
      details: { gatekeeperId: 'gk-1', operationStatus: 'none' },
    });
  });

  it('WorkerDefinitionReferenceError (legacy 302) maps to 400 unresolved_references with each field it names', () => {
    const mapped = mapCapabilityError(
      new WorkerDefinitionReferenceError('WorkerDefinition wd-1@2', {
        capabilities: ['no_such_capability'],
        skills: ['draft-only', 'gone'],
        model: ['fake/gone'],
      }),
    );
    expect(mapped).toEqual({
      status: 400,
      code: 'unresolved_references',
      message: expect.stringContaining('"no_such_capability"'),
      details: {
        unresolved: {
          capabilities: ['no_such_capability'],
          skills: ['draft-only', 'gone'],
          model: ['fake/gone'],
        },
      },
    });
  });

  it('DecisionReferenceError (legacy 308) maps to 400 unresolved_references with every id it refuses', () => {
    const ids = Array.from(
      { length: 12 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    const mapped = mapCapabilityError(
      new DecisionReferenceError('record_decision', { relatedFactIds: ids }),
    );
    expect(mapped).toEqual({
      status: 400,
      code: 'unresolved_references',
      message: expect.stringContaining('names 12 Facts that are not there or not readable to you'),
      details: { unresolved: { relatedFactIds: ids } },
    });
    // The message names the first ten and counts the rest; `details` carries all twelve.
    expect(mapped.message).toContain(`"${ids[9]}", and 2 more), so nothing was recorded`);
    expect(mapped.message).not.toContain(ids[10] as string);
    expect(
      new DecisionReferenceError('record_decision', { relatedFactIds: [ids[0] as string] }).message,
    ).toContain(
      `names 1 Fact that is not there or not readable to you ("${ids[0]}"), so nothing was recorded`,
    );
  });

  it('DecisionReferenceError (legacy 783) names a Task or Decisions too, and only the fields that refuse', () => {
    const factId = '00000000-0000-4000-8000-000000000001';
    const taskId = '00000000-0000-4000-8000-000000000002';
    const both = mapCapabilityError(
      new DecisionReferenceError('record_decision', {
        relatedFactIds: [factId],
        relatedTaskId: [taskId],
      }),
    );
    expect(both).toEqual({
      status: 400,
      code: 'unresolved_references',
      message: `record_decision: relatedFactIds names 1 Fact that is not there or not readable to you ("${factId}"); relatedTaskId names 1 Task that is not there or not readable to you ("${taskId}"), so nothing was recorded. Pass only ids of Facts the graph tools returned (list_facts, traverse, state_at); the id of a Task you can read (get_task, list_tasks), or leave them out.`,
      details: { unresolved: { relatedFactIds: [factId], relatedTaskId: [taskId] } },
    });
    const taskOnly = mapCapabilityError(
      new DecisionReferenceError('record_decision', { relatedTaskId: [taskId] }),
    );
    expect(taskOnly.details).toEqual({ unresolved: { relatedTaskId: [taskId] } });
    expect(taskOnly.message).toBe(
      `record_decision: relatedTaskId names 1 Task that is not there or not readable to you ("${taskId}"), so nothing was recorded. Pass only the id of a Task you can read (get_task, list_tasks), or leave it out.`,
    );
    const decisions = mapCapabilityError(
      new DecisionReferenceError('report_turn', { decisions: [factId, taskId] }),
    );
    expect(decisions).toEqual({
      status: 400,
      code: 'unresolved_references',
      message: `report_turn: decisions names 2 Decisions that are not there or not readable to you ("${factId}", "${taskId}"), so nothing was recorded. Pass only ids of Decisions you can read (record_decision returned them), or leave them out.`,
      details: { unresolved: { decisions: [factId, taskId] } },
    });
  });

  it('OperationNameInvalidError maps to 400 invalid_operation_name with its details', () => {
    expect(
      mapCapabilityError(
        new OperationNameInvalidError('a\u202Eb', 'invisible_or_control_characters'),
      ),
    ).toMatchObject({
      status: 400,
      code: 'invalid_operation_name',
      details: { problem: 'invisible_or_control_characters', maxLength: 128 },
      message: expect.stringContaining('"a\\u{202E}b"'),
    });
  });

  it('NameTooLongError (legacy 309) maps to 400 invalid_params with where and the cap', () => {
    expect(mapCapabilityError(new NameTooLongError('skill.name', 128))).toEqual({
      status: 400,
      code: 'invalid_params',
      message:
        'skill.name is longer than 128 characters — nothing was written. Use a name of at most 128 characters.',
      details: { path: 'skill.name', maxLength: 128 },
    });
  });

  it('OntologyNameInvalidError (legacy 938) maps to 400 invalid_ontology_name with each path and problem', () => {
    const err = new OntologyNameInvalidError(
      [
        { path: 'objectTypes.0.name', problem: 'invisible_or_control_characters' },
        { path: 'objectTypes.1.name', problem: 'reserved' },
      ],
      'change.',
    );
    expect(mapCapabilityError(err)).toEqual({
      status: 400,
      code: 'invalid_ontology_name',
      message: err.message,
      details: {
        problems: [
          { path: 'change.objectTypes.0.name', problem: 'invisible_or_control_characters' },
          { path: 'change.objectTypes.1.name', problem: 'reserved' },
        ],
      },
    });
  });

  it('UnstorableTextError (legacy 320) maps to 400 unstorable_text with where', () => {
    expect(
      mapCapabilityError(
        new UnstorableTextError('capability "create_chat"', {
          path: ['title'],
          in: 'value',
          character: 'nul',
        }),
      ),
    ).toMatchObject({
      status: 400,
      code: 'unstorable_text',
      details: { path: ['title'], in: 'value' },
      message: expect.stringContaining('params "title" holds U+0000'),
    });
  });
});

describe('mapCapabilityError — legacy 175 observe params (unit)', () => {
  it('ObserveParamsCarryCredentialsError maps to 400 credentials_in_observe_params with its details', () => {
    expect(
      mapCapabilityError(
        new ObserveParamsCarryCredentialsError('inventory', 'list_items', {
          count: 2,
          paths: ['q', 'filter.key'],
        }),
      ),
    ).toMatchObject({
      status: 400,
      code: 'credentials_in_observe_params',
      details: { suspectedSecretValues: 2, suspectedSecretPaths: ['q', 'filter.key'] },
    });
  });
});

describe('mapCapabilityError — legacy 220 platform refusals of a gate call (unit)', () => {
  it('OperationDefinitionUnreadableError maps to 409 operation_definition_unavailable (it was a 500)', () => {
    const err = new OperationDefinitionUnreadableError('gk-1', 'list_items', new Error('bad'));
    expect(mapCapabilityError(err)).toEqual({
      status: 409,
      code: 'operation_definition_unavailable',
      message: err.message,
    });
  });

  it('OperationDisabledError keeps the 403 forbidden it always answered, its text unchanged', () => {
    const err = new OperationDisabledError(
      'operation_disabled: "list_items" on gatekeeper gk-1 is disabled by the platform for connector "c"',
      'gk-1',
      'list_items',
      'connector_deny_list',
    );
    expect(mapCapabilityError(err)).toMatchObject({
      status: 403,
      code: 'forbidden',
      message: err.message,
    });
  });
});

describe('mapCapabilityError — S11 GO5b goal operations (unit)', () => {
  it('a refused operation: 403 forbidden, 409 illegal_transition, 400 invalid_params', () => {
    expect(mapCapabilityError(new GoalRunForbiddenError('only the requester'))).toMatchObject({
      status: 403,
      code: 'forbidden',
    });
    expect(mapCapabilityError(new GoalRunStateError('not paused'))).toMatchObject({
      status: 409,
      code: 'illegal_transition',
    });
    expect(mapCapabilityError(new GoalRunInputError('a note is too long'))).toMatchObject({
      status: 400,
      code: 'invalid_params',
    });
  });

  it('a plan that does not pass: 400 invalid_params with every problem in details', () => {
    expect(
      mapCapabilityError(new GoalPlanValidationError(['step a: unknown worker', 'cycle'])),
    ).toMatchObject({
      status: 400,
      code: 'invalid_params',
      details: { problems: ['step a: unknown worker', 'cycle'] },
    });
  });

  it('TextCarriesCredentialsError maps to 400 credentials_in_text naming the field', () => {
    expect(mapCapabilityError(new TextCarriesCredentialsError('reason', 2))).toMatchObject({
      status: 400,
      code: 'credentials_in_text',
      details: { field: 'reason', suspectedSecretValues: 2 },
    });
  });

  it('RedactedTextSubmittedError maps to 400 redacted_text_submitted naming the field (legacy 420)', () => {
    expect(mapCapabilityError(new RedactedTextSubmittedError('description'))).toMatchObject({
      status: 400,
      code: 'redacted_text_submitted',
      details: { field: 'description' },
    });
  });
});

describe('mapCapabilityError — legacy 186 connection params (unit)', () => {
  it('ConnectionParamsCarryCredentialsError maps to 400 credentials_in_connection_params naming the field', () => {
    const err = new ConnectionParamsCarryCredentialsError(
      'create_connection',
      'endpoint',
      'must not contain a query string (?)',
    );
    expect(mapCapabilityError(err)).toEqual({
      status: 400,
      code: 'credentials_in_connection_params',
      message: err.message,
      details: { field: 'endpoint' },
    });
  });
});

describe('mapCapabilityError — legacy J gate-owned params (unit)', () => {
  it('OperationDeclaresGateOwnedParamsError maps to 400 gate_owned_params naming each param', () => {
    expect(
      mapCapabilityError(
        new OperationDeclaresGateOwnedParamsError('gk-1/stock.list@1', [
          { param: 'Authorization', location: 'header' },
          { param: 'api-version', location: 'binding' },
        ]),
      ),
    ).toMatchObject({
      status: 400,
      code: 'gate_owned_params',
      message: expect.stringContaining('"Authorization" (header), "api-version" (binding)'),
      details: {
        params: [
          { param: 'Authorization', location: 'header' },
          { param: 'api-version', location: 'binding' },
        ],
      },
    });
  });
});

describe('mapCapabilityError — S2.13 create_connection errors (unit)', () => {
  it('maps the connection-flow not-found classes to 404 not_found', () => {
    expect(mapCapabilityError(new ConnectionRequestNotFoundError('ws-1', 'cr-1'))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
    // The same class `request_action` throws — governance/gatekeepers owns it, so both consumers
    // hit this one branch.
    expect(mapCapabilityError(new GatekeeperNotFoundError('gk-1'))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('maps a missing credential to 400 and the inline network legs to 502/504', () => {
    expect(mapCapabilityError(new ConnectionCredentialRequiredError())).toMatchObject({
      status: 400,
      code: 'invalid_params',
    });
    expect(
      mapCapabilityError(new ConnectionManifestFetchError('http://example.invalid/openapi.json')),
    ).toMatchObject({ status: 502, code: 'manifest_fetch_failed' });
    // S5.1: a Link write the published ontology does not license — its own code, and the
    // structured details an agent corrects itself from.
    const violation = mapCapabilityError(
      new OntologyViolationError({
        reason: 'domain_range_violation',
        linkType: 'runs_on',
        sourceType: 'Host',
        targetType: 'Container',
        expected: ['Container -> Host'],
      }),
    );
    expect(violation).toMatchObject({ status: 400, code: 'ontology_violation' });
    expect(violation.details).toEqual({
      reason: 'domain_range_violation',
      linkType: 'runs_on',
      sourceType: 'Host',
      targetType: 'Container',
      expected: ['Container -> Host'],
    });
    // STATUS leftover 36: a platform-catalog address is the caller's mistake to fix (use
    // enable_gate_instance), so 400 with its own code — not a 5xx, nothing was contacted.
    expect(
      mapCapabilityError(
        new ConnectionEndpointIsPlatformGateError('http://gate-host:8083/i/x', 'hosted-x'),
      ),
    ).toMatchObject({ status: 400, code: 'endpoint_is_platform_gate' });
    // R-40 (D-19): the platform keeps the kind's connector out of self_serve — a 409 state refusal.
    expect(mapCapabilityError(new ConnectorNotSelfServeError('ssh', 'disabled'))).toMatchObject({
      status: 409,
      code: 'connector_not_self_serve',
    });
    // R-27: an owner-supplied URL aimed at the platform — the caller's to fix, nothing contacted.
    const refused = mapCapabilityError(
      new OutboundTargetRefusedError(
        'http://worker-supervisor:8081/task/x/terminate',
        'bare-hostname',
        'worker-supervisor',
        'manifestSource',
      ),
    );
    expect(refused).toMatchObject({
      status: 400,
      code: 'connection_target_refused',
      details: { reason: 'bare-hostname', field: 'manifestSource' },
    });
    expect(refused.message).toContain('manifestSource "worker-supervisor"');
    // Legacy 413: the console tells "use https://" apart from "points at the platform" by the reason.
    expect(
      mapCapabilityError(
        new OutboundTargetRefusedError(
          'http://gate.owner.example:8090',
          'plaintext-public',
          'gate.owner.example',
          'endpoint',
        ),
      ),
    ).toEqual({
      status: 400,
      code: 'connection_target_refused',
      message:
        'create_connection: endpoint "gate.owner.example" is refused: it is a plain http:// URL to an address on the public internet — the connection secret and any credentials would cross the internet unencrypted; use https://',
      details: { reason: 'plaintext-public', field: 'endpoint' },
    });
    // A URL that came in no named field carries no `details.field`.
    expect(
      mapCapabilityError(
        new OutboundTargetRefusedError(
          'http://gate.owner.example',
          'plaintext-public',
          'gate.owner.example',
        ),
      ).details,
    ).toEqual({ reason: 'plaintext-public' });
    // R-01 (D-01) connection secrets.
    expect(mapCapabilityError(new ConnectionSecretInvalidError(true))).toMatchObject({
      status: 400,
      code: 'invalid_params',
    });
    expect(mapCapabilityError(new ConnectionSecretConflictError('in use'))).toMatchObject({
      status: 409,
      code: 'conflict',
    });
    // Legacy 701: a secret another Gatekeeper holds, or that already served an address change —
    // one code, "get a new one".
    expect(mapCapabilityError(new ConnectionSecretInUseError('in use'))).toEqual({
      status: 409,
      code: 'connection_secret_in_use',
      message: 'in use',
    });
    // Legacy 701: each address-change refusal keeps its own status and code; a refused URL names
    // the capability it came in.
    expect(
      mapCapabilityError(new GateAddressChangeError('gate_address_change_not_found', 'gone')),
    ).toEqual({ status: 404, code: 'gate_address_change_not_found', message: 'gone' });
    expect(
      mapCapabilityError(new GateAddressChangeError('gate_address_manifest_mismatch', 'differs')),
    ).toMatchObject({ status: 409, code: 'gate_address_manifest_mismatch' });
    expect(
      mapCapabilityError(new GateAddressChangeError('manifest_fetch_failed', 'down')),
    ).toMatchObject({ status: 502, code: 'manifest_fetch_failed' });
    expect(
      mapCapabilityError(
        new OutboundTargetRefusedError('http://127.0.0.1', 'loopback', '127.0.0.1', 'endpoint'),
        'preview_gate_address_change',
      ).message,
    ).toMatch(/^preview_gate_address_change: endpoint /);
    expect(mapCapabilityError(new GateConnectionSecretsUnavailableError())).toMatchObject({
      status: 503,
      code: 'service_unavailable',
    });
    expect(mapCapabilityError(new GatekeeperTimeoutError('gate timed out'))).toMatchObject({
      status: 504,
      code: 'gatekeeper_timeout',
    });
    const mapped = mapCapabilityError(
      new GatekeeperClientError('no store', {
        code: 'connected_account_store_not_configured',
        status: 501,
      }),
    );
    expect(mapped).toMatchObject({ status: 502, code: 'gatekeeper_error' });
    expect(mapped.message).toContain('connected_account_store_not_configured');
  });

  it.each([
    ['operation_refused', 403],
    ['invalid_params', 400],
    ['operation_not_found', 404],
    ['operation_definition_mismatch', 409],
    ['credential_unavailable', 424],
  ])(
    'passes a gate refusal %s through with its own status instead of 502 (review of #532)',
    (code, status) => {
      const mapped = mapCapabilityError(
        new GatekeeperClientError('param "Authorization" is set by the gate', { code, status }),
      );
      expect(mapped).toEqual({
        status,
        code,
        message: 'param "Authorization" is set by the gate',
      });
    },
  );

  it.each([
    ['operation_refused', 403],
    ['transport_error', 502],
  ])('hides a credential in what a gate answers with %s (review of #538)', async (code, status) => {
    // Synthetic, key-shaped — never a real credential.
    const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123';
    const client = new HttpGatekeeperClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false, error: { code, message: `bad key ${key}` } }), {
          status,
        }),
    });
    const err = await client
      .observe(platformGateTarget('https://gate.example.test'), {
        operation: 'list',
        operationDigest: undefined,
      })
      .catch((thrown: unknown) => thrown);
    const mapped = mapCapabilityError(err);
    expect(mapped.message).not.toContain(key);
    expect(mapped.message).toContain('bad key [redacted]');
  });

  // Legacy 700: the gate's endpoint is not an allowed target (since legacy 413, a plain http://
  // URL to the public internet) — nothing was sent, and only the gate's set-up can change that.
  it('passes the client’s target_refused through as 424 with the rule in details.reason', () => {
    const message =
      'gatekeeper client: gate/observe not sent — gate endpoint "gate.owner.example" is refused: it is a plain http:// URL to an address on the public internet';
    expect(
      mapCapabilityError(
        new GatekeeperClientError(message, {
          code: 'target_refused',
          status: 0,
          targetRefusal: 'plaintext-public',
        }),
      ),
    ).toEqual({
      status: 424,
      code: 'target_refused',
      message,
      details: { reason: 'plaintext-public' },
    });
    // A gate answering with that code is still the gate's error.
    expect(
      mapCapabilityError(new GatekeeperClientError('m', { code: 'target_refused', status: 424 })),
    ).toMatchObject({ status: 502, code: 'gatekeeper_error' });
  });

  it.each([
    // Between the kernel and the gate, not the caller's to fix.
    ['unauthorized', 401],
    ['transport_error', 502],
    ['internal_error', 500],
    // A known code with a status the protocol never answers it with — a self-connected gate does
    // not pick the kernel's status.
    ['operation_refused', 401],
    ['operation_refused', 200],
    // Not a gate answer at all (legacy 287: not sent, or lost after it may have been sent).
    ['gate_unreachable', 0],
    ['gate_connection_lost', 0],
    ['redirect_refused', 307],
    // Unknown codes, including an own-property name of a plain object.
    ['forbidden', 403],
    ['constructor', 403],
  ])('keeps %s (status %i) an upstream failure', (code, status) => {
    expect(mapCapabilityError(new GatekeeperClientError('m', { code, status }))).toMatchObject({
      status: 502,
      code: 'gatekeeper_error',
      message: `${code}: m`,
    });
  });

  // Review 2026-09, P0 (docs/development-tasks.md S2.4 "实现说明补充") — `propose_operation` over an
  // identity that already exists and is not the caller's own draft (a published/deprecated
  // Operation, another Principal's draft, or an import draft, I16).
  it('OperationIdentityConflictError → 409 conflict', () => {
    const mapped = mapCapabilityError(
      new OperationIdentityConflictError('gk-1', 'container.restart', 'published'),
    );
    expect(mapped).toMatchObject({ status: 409, code: 'conflict' });
    expect(mapped.message).toContain('container.restart');
  });

  // A member-management refusal keeps the 409 `conflict` code every client already handles, and
  // says which refusal it was in `details.reason` (additive) so the console can explain it.
  it.each(PRINCIPAL_REFUSAL_REASON_VALUES)(
    'PrincipalOperationRefusedError(%s) → 409 conflict with details.reason',
    (reason) => {
      const mapped = mapCapabilityError(new PrincipalOperationRefusedError(reason, 'refused'));
      expect(mapped).toEqual({
        status: 409,
        code: 'conflict',
        message: 'refused',
        details: { reason },
      });
    },
  );

  it('maps a Postgres 22P02 (malformed uuid from the caller) to 400 invalid_params, not 500', () => {
    const pgError = Object.assign(new Error('invalid input syntax for type uuid: "d54af0"'), {
      code: '22P02',
    });
    expect(mapCapabilityError(pgError)).toMatchObject({ status: 400, code: 'invalid_params' });
    // Other SQLSTATEs stay internal errors — never leak a DB message.
    const other = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    expect(mapCapabilityError(other)).toMatchObject({ status: 500 });
  });

  // W4 closeout: this used to be an integration test ('a registered but unimplemented capability
  // → 501') that dispatched the real `create_task` capability end-to-end through a live server —
  // `create_task` was, at the time, the one remaining registry entry with no wired handler (a swap
  // chain going back to S2.3: `request_action` → `cancel_task` → `set_quota` → `issue_handle` →
  // `export_prov` → `create_task`, each retired once that capability got a real handler — see
  // `application/gateway/dispatch.test.ts`'s own comment on the identical chain for its sibling
  // unit test). `create_task` now has a real handler (`application/task/invoke.ts`'s `createTask`)
  // — grepping the registry against `CAPABILITY_HANDLERS` (`packages/shared/src/capabilities.ts`
  // vs. `application/gateway/handlers.ts`) confirms zero remaining registered-but-unimplemented
  // capabilities, so there is no real fixture left to swap to and none is expected (the registry
  // does not grow new unimplemented entries on its own — same reasoning `dispatch.test.ts`'s
  // sibling comment already gives for its own now-removed human-channel variant). Rather than swap
  // to a fake registry entry (the registry is a real, shared, module-level singleton — mutating it
  // for one test would leak into every other test in this file/process) or delete this coverage
  // outright, this now directly unit-tests the mapping `dispatch.ts`'s `if (!handler) throw new
  // CapabilityNotImplementedError(name)` feeds into — the actual thing this test ever verified —
  // with a synthetic capability name that dispatch.ts would only ever see if a *future* capability
  // really were left unwired again.
  it('CapabilityNotImplementedError → 501 not_implemented', () => {
    const mapped = mapCapabilityError(new CapabilityNotImplementedError('some_future_capability'));
    expect(mapped.status).toBe(501);
    expect(mapped.code).toBe('not_implemented');
  });
});

describe('mapCapabilityError — application/chat domain errors (unit)', () => {
  it('TurnAlreadyRunningError → 409 turn_already_running (§9.4, HTTP twin of WS -32010)', () => {
    const mapped = mapCapabilityError(new TurnAlreadyRunningError('chat-1'));
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('turn_already_running');
  });

  it('ChatNotFoundError → 404 chat_not_found', () => {
    const mapped = mapCapabilityError(new ChatNotFoundError('ws-1', 'chat-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('chat_not_found');
  });

  it('IdempotencyKeyReusedError (legacy 673) → 409 idempotency_key_reused naming the message the key holds', () => {
    const mapped = mapCapabilityError(new IdempotencyKeyReusedError('chat-1', 'message-1'));
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('idempotency_key_reused');
    expect(mapped.details).toEqual({ messageId: 'message-1' });
  });

  it('lane-4 P2 fix: TurnNotFoundError (report_turn) → 404 turn_not_found, not 500', () => {
    const mapped = mapCapabilityError(new TurnNotFoundError('ws-1', 'turn-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('turn_not_found');
  });

  it('lane-4 P2 fix: NoActiveTurnError (record_decision) → 409 no_active_turn, not 500', () => {
    const mapped = mapCapabilityError(new NoActiveTurnError());
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('no_active_turn');
  });

  it('lane-4 P2 fix: ScopeValidationError (invoke_worker Handle mint) → 400 invalid_scope, not 500', () => {
    const mapped = mapCapabilityError(new ScopeValidationError('unknown capability "bogus"'));
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_scope');
  });

  it('review fix F10: HandleIssuanceError (invoke_worker Handle mint) → 400 invalid_params, not 500', () => {
    const mapped = mapCapabilityError(new HandleIssuanceError('ttlSeconds must be positive'));
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_params');
  });

  it('legacy 699 / 702 / 712: HandleIssuanceError with a code (session or parent revoked, Principal disabled, credential revoked) → 401 unauthorized, message withheld', () => {
    for (const code of [
      'session_revoked',
      'parent_revoked',
      'acting_principal_disabled',
      'credential_revoked',
    ] as const) {
      const mapped = mapCapabilityError(
        new HandleIssuanceError('session "s-1" is revoked; no Handle may be issued into it', code),
      );
      expect(mapped).toEqual({ status: 401, code: 'unauthorized', message: 'unauthorized' });
    }
  });

  it('#1746 review: HandleRevoked from inside a call (its Handle revoked while it ran) → 401 unauthorized, message withheld', () => {
    const mapped = mapCapabilityError(
      new HandleRevoked('the Handle this call was made with was revoked while it ran'),
    );
    expect(mapped).toEqual({ status: 401, code: 'unauthorized', message: 'unauthorized' });
  });

  it('legacy 714: authority_changed (role or user changed while the call ran) → 409 conflict to call again, naming nobody', () => {
    const mapped = mapCapabilityError(
      new HandleIssuanceError(
        'the Principal "p-1" is "member" now, not "owner" as this Handle was computed for',
        'authority_changed',
      ),
    );
    expect(mapped).toEqual({ status: 409, code: 'conflict', message: AUTHORITY_CHANGED_MESSAGE });
    expect(mapped.message).not.toContain('p-1');
  });

  it('review fix F10: TaskRuntimeNotConfiguredError (invoke_worker) → 503 service_unavailable, not 500', () => {
    const mapped = mapCapabilityError(new TaskRuntimeNotConfiguredError());
    expect(mapped.status).toBe(503);
    expect(mapped.code).toBe('service_unavailable');
  });

  it('lane-4 hookup: ExplainNodeNotFoundError (explain) → 404 not_found, not 500', () => {
    const mapped = mapCapabilityError(new ExplainNodeNotFoundError('fact', 'ws-1', 'fact-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('not_found');
  });

  it('application/worker registry errors map to 400/404/409, never 500 (S2.6/S2.14 gap found on the host)', () => {
    expect(
      mapCapabilityError(
        new ProcedureStepReferenceError(0, 'operation_not_published', 'no such operation', {
          gatekeeperId: 'gk-1',
          operationName: 'orders.lookup',
        }),
      ),
    ).toEqual({
      status: 400,
      code: 'invalid_step_reference',
      message: 'Procedure step 0 does not resolve: no such operation',
      // Legacy 502: which step, why and what it names.
      details: {
        stepIndex: 0,
        reason: 'operation_not_published',
        gatekeeperId: 'gk-1',
        operationName: 'orders.lookup',
      },
    });
    expect(
      mapCapabilityError(new ProcedureStepReferenceError(-1, 'no_steps', 'no step')).details,
    ).toEqual({ stepIndex: null, reason: 'no_steps' });
    expect(mapCapabilityError(new SkillValidationError('bad frontmatter'))).toMatchObject({
      status: 400,
      code: 'invalid_params',
    });
    expect(mapCapabilityError(new WorkerDefinitionNotFoundError('ws-1', 'def-1', 1))).toMatchObject(
      {
        status: 404,
        code: 'not_found',
      },
    );
    expect(
      mapCapabilityError(new WorkerDefinitionNotPublishedError('ws-1', 'def-1', 1, 'draft')),
    ).toMatchObject({ status: 409, code: 'not_published' });
  });

  it('an unknown error still maps to a generic 500 that never echoes its message', () => {
    const mapped = mapCapabilityError(new Error('secret detail'));
    expect(mapped.status).toBe(500);
    expect(mapped.message).toBe('internal error');
  });

  // S2.9 (docs/development-tasks.md S2.9 "malformed contract → 400").
  it('WorkerResultValidationError → 400 invalid_params', () => {
    const mapped = mapCapabilityError(new WorkerResultValidationError('bad ref'));
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_params');
  });

  // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500"): S3.1
  // (substrate/ontology), S3.2 (substrate/epistemic conflicts + causal_chain/decision_impact +
  // verify_fact's I3.6 precondition), S3.3 (supersede_fact/invalidate_fact/verify_fact's
  // substrate/graph errors) classes that previously fell through to the generic 500 branch.
  it('OntologyChangeValidationError (propose_ontology_change) → 400 invalid_params, not 500', () => {
    const mapped = mapCapabilityError(new OntologyChangeValidationError([{ path: ['x'] }]));
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_params');
  });

  it('OntologyDraftNotFoundError (publish_ontology_version) → 404 not_found, not 500', () => {
    const mapped = mapCapabilityError(new OntologyDraftNotFoundError('ont-1', 2));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('not_found');
  });

  it('OntologyLinkEndpointError (legacy 303) → 409 ontology_link_endpoint_undeclared with each end in details', () => {
    const problems = {
      undeclared: [
        {
          ontologyId: 'ont-1',
          family: null,
          linkType: 'served_by',
          end: 'range' as const,
          objectType: 'Gatekeepr',
        },
      ],
      orphaned: [
        {
          ontologyId: 'ont-2',
          family: 'ops-assets',
          linkType: 'runs_on',
          end: 'domain' as const,
          objectType: 'Host',
        },
      ],
    };
    const mapped = mapCapabilityError(new OntologyLinkEndpointError(problems));
    expect(mapped).toMatchObject({
      status: 409,
      code: 'ontology_link_endpoint_undeclared',
      details: problems,
    });
    expect(mapped.message).toContain('"served_by" range "Gatekeepr"');
    // An orphaned end names its family when the ChangePlan recorded one, else its id.
    expect(mapped.message).toContain('(ontology ops-assets)');
  });

  it('OntologyBaseMovedError (publish_ontology_version, R-60) → 409 ontology_base_moved', () => {
    const mapped = mapCapabilityError(new OntologyBaseMovedError('ont-1', 3, 1, 2));
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('ontology_base_moved');
    expect(mapped.message).toMatch(/published version 1.*now 2/);
  });

  it('OntologyFamilyReservedError (propose_ontology_change / publish_ontology_version, legacy 530) → 409 ontology_family_reserved', () => {
    const mapped = mapCapabilityError(new OntologyFamilyReservedError('ont-1'));
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('ontology_family_reserved');
    expect(mapped.message).toContain('"platform-meta"');
  });

  it('SkillNameConflictError (publish_skill / install_pack, S11 P1-D) → 409 skill_name_conflict with the name', () => {
    const mapped = mapCapabilityError(new SkillNameConflictError('fix-it', 'skill-1', 'install'));
    expect(mapped).toMatchObject({
      status: 409,
      code: 'skill_name_conflict',
      details: { skillName: 'fix-it' },
    });
  });

  it('FamilyDraftPendingError (propose_skill{skillId} / propose_procedure{procedureId}, S11 W1a E2-0) → 409 draft_pending with the family and the draft version', () => {
    for (const kind of ['skill', 'procedure'] as const) {
      const mapped = mapCapabilityError(new FamilyDraftPendingError(kind, 'family-1', 3));
      expect(mapped).toMatchObject({
        status: 409,
        code: 'draft_pending',
        details: { familyId: 'family-1', draftVersion: 3 },
      });
    }
  });

  it('WorkerDefinitionSupersededError (publish_worker_definition, legacy 742) → 409 draft_superseded with the family, the draft and the published head', () => {
    const mapped = mapCapabilityError(new WorkerDefinitionSupersededError('family-1', 2, 3));
    expect(mapped).toMatchObject({
      status: 409,
      code: 'draft_superseded',
      details: { familyId: 'family-1', draftVersion: 2, publishedVersion: 3 },
    });
    expect(mapped.message).toMatch(/family-1@2 .*published v3.*Nothing was published/);
  });

  it('SkillFamilyNameChangedError (propose_skill{skillId}, S11 W1a E2-0) → 409 skill_name_changed with the family name', () => {
    const mapped = mapCapabilityError(
      new SkillFamilyNameChangedError('skill-1', 'fix-it', 'fix-it-better'),
    );
    expect(mapped).toMatchObject({
      status: 409,
      code: 'skill_name_changed',
      details: { skillName: 'fix-it' },
    });
  });

  it('ReviewedDraftChangedError (publish_skill / publish_procedure, review #493 on #764 F1) → 409 draft_changed', () => {
    const mapped = mapCapabilityError(
      new ReviewedDraftChangedError('publish_skill', 'Skill skill-1@2'),
    );
    expect(mapped).toMatchObject({ status: 409, code: 'draft_changed' });
  });

  it('reject_draft (E2-0b): a version that is not a draft → 409 not_a_draft; a caller who may not reject → 403 not_proposer', () => {
    expect(
      mapCapabilityError(new DraftNotRejectableError('skill', 'skill-1', 1, 'published')),
    ).toMatchObject({ status: 409, code: 'not_a_draft' });
    expect(
      mapCapabilityError(
        new NotProposerError('reject_draft', 'Skill skill-1@2', 'only the workspace owner …'),
      ),
    ).toMatchObject({ status: 403, code: 'not_proposer' });
  });

  it('EvaluationContentWithheldError (S10 E3-1c) → 403 evaluation_content_withheld, its message only — no details', () => {
    for (const err of [
      new EvaluationContentWithheldError('capability_result'),
      new EvaluationContentWithheldError('capability_result', false),
      new EvaluationContentWithheldError('capability_error'),
      new EvaluationContentWithheldError('worker_start'),
      new EvaluationContentWithheldError('entry_turn'),
    ]) {
      expect(mapCapabilityError(err)).toEqual({
        status: 403,
        code: 'evaluation_content_withheld',
        message: err.message,
      });
    }
  });

  it('EvaluationProbeHoldError (S10 E3-2c) → 403 evaluation_probe_hold, one message whoever was refused — no details', () => {
    const agents = new EvaluationProbeHoldError('principal-1');
    expect(mapCapabilityError(agents)).toEqual({
      status: 403,
      code: 'evaluation_probe_hold',
      message: agents.message,
    });
    expect(mapCapabilityError(new EvaluationProbeHoldError('principal-2'))).toEqual(
      mapCapabilityError(agents),
    );
    const evaluation = new EvaluationProbeHoldError('evaluation-principal', 'evaluation');
    expect(mapCapabilityError(evaluation)).toEqual({
      status: 403,
      code: 'evaluation_probe_hold',
      message: evaluation.message,
    });
    expect(agents.message).not.toContain('principal-1');
  });

  it('ConflictNotFoundError (resolve_conflict/list_conflicts) → 404 not_found, not 500', () => {
    const mapped = mapCapabilityError(new ConflictNotFoundError('ws-1', 'conflict-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('not_found');
  });

  it('DecisionNotFoundError (causal_chain/decision_impact) → 404 not_found, not 500', () => {
    const mapped = mapCapabilityError(new DecisionNotFoundError('ws-1', 'decision-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('not_found');
  });

  it('FactNotFoundError (supersede_fact/invalidate_fact/verify_fact) → 404 not_found, not 500', () => {
    const mapped = mapCapabilityError(new FactNotFoundError('ws-1', 'fact-1'));
    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('not_found');
  });

  it('SupersedeIdentityMismatchError (supersede_fact, I5) → 400 invalid_params, not 500', () => {
    const mapped = mapCapabilityError(new SupersedeIdentityMismatchError('ws-1', 'fact-1'));
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_params');
  });

  it('FactHasNoEvidenceError (verify_fact, I3.6) → 409 conflict, not 500', () => {
    const mapped = mapCapabilityError(new FactHasNoEvidenceError('fact-1'));
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('conflict');
  });

  it('DecisionQuerySinceInvalidError (query_decisions, legacy 760) → 400 invalid_params naming since, not 500', () => {
    const mapped = mapCapabilityError(new DecisionQuerySinceInvalidError());
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe('invalid_params');
    expect(mapped.message).toMatch(/^since:/);
  });
});

describe('POST /api/cap/:name — no database access when unauthenticated (unit)', () => {
  it('no Authorization header → 401', async () => {
    const app = createServer({ pool: neverConnectPool });
    const response = await app.inject({ method: 'POST', url: '/api/cap/get_object', payload: {} });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      ok: false,
      error: { code: 'unauthorized', message: 'unauthorized' },
    });
  });

  it('a non-Bearer Authorization header → 401', async () => {
    const app = createServer({ pool: neverConnectPool });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cap/get_object',
      headers: { authorization: 'Basic dGVzdA==' },
      payload: {},
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().ok).toBe(false);
  });

  it('GET /api/health still works alongside the capability route', async () => {
    const app = createServer({ pool: neverConnectPool });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('POST /api/cap/:name — correlation id (leftover 87, unit)', () => {
  it('adopts a valid inbound x-correlation-id and echoes it, even on a refused call', async () => {
    const app = createServer({ pool: neverConnectPool });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cap/get_object',
      headers: { 'x-correlation-id': 'turn-7f0c7c1e-8a44' },
      payload: {},
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['x-correlation-id']).toBe('turn-7f0c7c1e-8a44');
  });

  it('replaces an invalid inbound id with a minted one (never echoes the bad value)', async () => {
    const app = createServer({ pool: neverConnectPool });
    const response = await app.inject({
      method: 'POST',
      url: '/api/cap/get_object',
      headers: { 'x-correlation-id': 'not valid; drop table' },
      payload: {},
    });
    const echoed = response.headers['x-correlation-id'];
    expect(typeof echoed).toBe('string');
    expect(echoed).not.toBe('not valid; drop table');
    expect(echoed).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('mints a distinct id per request when none is sent', async () => {
    const app = createServer({ pool: neverConnectPool });
    const a = await app.inject({ method: 'POST', url: '/api/cap/get_object', payload: {} });
    const b = await app.inject({ method: 'POST', url: '/api/cap/get_object', payload: {} });
    expect(a.headers['x-correlation-id']).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(a.headers['x-correlation-id']).not.toBe(b.headers['x-correlation-id']);
  });
});

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'POST /api/cap/:name — integration (real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerApiKey: string;
    let memberApiKey: string;

    async function adminInsertWorkspace(name: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId: id, principalId: randomUUID() },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function adminInsertPrincipalWithKey(opts: {
      role: string;
      apiKey: string;
    }): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
             values ($1, $2, 'human', $3, $4, $5)`,
            [workspaceId, id, opts.role, opts.role, hashApiKey(opts.apiKey)],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = await adminInsertWorkspace('http-capability-route-test-workspace');
      ownerApiKey = generateApiKey();
      memberApiKey = generateApiKey();
      await adminInsertPrincipalWithKey({ role: 'owner', apiKey: ownerApiKey });
      await adminInsertPrincipalWithKey({ role: 'member', apiKey: memberApiKey });
    });

    afterAll(async () => {
      await pool.end();
    });

    it('member calling grant_capability → 403 (S1.3 acceptance)', async () => {
      const app = createServer({ pool });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/grant_capability',
        headers: { authorization: `Bearer ${memberApiKey}` },
        payload: { principalId: randomUUID(), resourceType: 'gatekeeper', scope: {} },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        ok: false,
        error: { code: 'forbidden', message: expect.any(String) },
      });
    });

    // Batch D3: a person's refusal writes no audit row; the per-call line says why it was refused.
    it("a person's refused call: the failure line carries the refusal reason, and no audit row is written", async () => {
      const lines: Record<string, unknown>[] = [];
      const app = createServer(
        { pool },
        {
          logger: {
            level: 'info',
            stream: {
              write: (line: string) => {
                lines.push(JSON.parse(line) as Record<string, unknown>);
              },
            },
          },
        },
      );
      const audited = () =>
        withWorkspace(
          pool,
          { workspaceId, principalId: randomUUID() },
          async (client) =>
            (
              await client.query<{ n: number }>(
                `select count(*)::int as n from audit_records
                  where workspace_id = $1 and action = 'grant_capability'`,
                [workspaceId],
              )
            ).rows[0]?.n,
          { skipRoleSwitch: true },
        );
      const before = await audited();
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/grant_capability',
        headers: { authorization: `Bearer ${memberApiKey}` },
        payload: { principalId: randomUUID(), resourceType: 'gatekeeper', scope: {} },
      });
      expect(response.statusCode).toBe(403);
      expect(lines).toContainEqual(
        expect.objectContaining({
          capability: 'grant_capability',
          errorName: 'ForbiddenError',
          refusalReason: 'role',
          code: 'forbidden',
          status: 403,
        }),
      );
      expect(await audited()).toBe(before);
      await app.close();
    });

    it('unknown capability name → 404', async () => {
      const app = createServer({ pool });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/no_such_capability',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: {},
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('not_found');
    });

    it('set_quota (owner) → 200, persisted, audited with a null resource_id (quota keys are not uuids)', async () => {
      // Regression: the handler used to return the quota key as `resourceId`; audit_records.
      // resource_id is a uuid column, so the audit INSERT failed and every set_quota was a 500.
      const app = createServer({ pool });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/set_quota',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: { key: 'task.max_depth', value: 2 },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().ok).toBe(true);

      const quota = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        (client) =>
          client.query<{ value: unknown }>(
            'select value from quotas where workspace_id = $1 and key = $2',
            [workspaceId, 'task.max_depth'],
          ),
        { skipRoleSwitch: true },
      );
      expect(quota.rows[0]?.value).toBe(2);

      const audit = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        (client) =>
          client.query<{ resource_type: string | null; resource_id: string | null }>(
            `select resource_type, resource_id from audit_records
             where workspace_id = $1 and action = 'set_quota' order by created_at desc limit 1`,
            [workspaceId],
          ),
        { skipRoleSwitch: true },
      );
      expect(audit.rows[0]).toMatchObject({ resource_type: 'quota', resource_id: null });
    });

    // Leftover 87: the dispatch audit row carries the call's correlation id — the caller's when it
    // sent a valid one, else the one the kernel minted (and echoed in the response header).
    it('audits the call with its correlation id (inbound, or minted and echoed)', async () => {
      const app = createServer({ pool });
      const readLatestSetQuotaPayload = async () =>
        withWorkspace(
          pool,
          { workspaceId, principalId: randomUUID() },
          (client) =>
            client.query<{ payload: Record<string, unknown> }>(
              `select payload from audit_records
               where workspace_id = $1 and action = 'set_quota' order by created_at desc limit 1`,
              [workspaceId],
            ),
          { skipRoleSwitch: true },
        );

      const inbound = `turn-${randomUUID()}`;
      const withHeader = await app.inject({
        method: 'POST',
        url: '/api/cap/set_quota',
        headers: { authorization: `Bearer ${ownerApiKey}`, 'x-correlation-id': inbound },
        payload: { key: 'task.max_depth', value: 3 },
      });
      expect(withHeader.statusCode).toBe(200);
      expect(withHeader.headers['x-correlation-id']).toBe(inbound);
      expect((await readLatestSetQuotaPayload()).rows[0]?.payload.correlationId).toBe(inbound);

      const withoutHeader = await app.inject({
        method: 'POST',
        url: '/api/cap/set_quota',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: { key: 'task.max_depth', value: 2 },
      });
      expect(withoutHeader.statusCode).toBe(200);
      const minted = withoutHeader.headers['x-correlation-id'];
      expect(minted).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect((await readLatestSetQuotaPayload()).rows[0]?.payload.correlationId).toBe(minted);
    });

    it('publish_procedure with a step referencing a nonexistent Operation → 400 invalid_step_reference (S2.14 acceptance)', async () => {
      const app = createServer({ pool });
      const gatekeeperId = randomUUID();
      const proposed = await app.inject({
        method: 'POST',
        url: '/api/cap/propose_procedure',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: {
          procedure: {
            name: 'bad-procedure',
            description: 'references a missing operation',
            steps: [{ kind: 'operation', gatekeeperId, operationName: 'nope' }],
          },
        },
      });
      expect(proposed.statusCode).toBe(200);
      const { id: procedureId, draftDigest } = proposed.json().result as {
        id: string;
        draftDigest: string;
      };

      const published = await app.inject({
        method: 'POST',
        url: '/api/cap/publish_procedure',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: { procedureId, version: 1, draftDigest },
      });
      expect(published.statusCode).toBe(400);
      expect(published.json().error.code).toBe('invalid_step_reference');
      // Legacy 502: on the wire too.
      expect(published.json().error.details).toEqual({
        stepIndex: 0,
        reason: 'operation_not_published',
        gatekeeperId,
        operationName: 'nope',
      });
    });

    it('legacy 300: publish_skill names the version and draft reviewed — another version is 409 version_changed, another draft 409 draft_changed, none is 400', async () => {
      const app = createServer({ pool });
      const proposed = await app.inject({
        method: 'POST',
        url: '/api/cap/propose_skill',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: {
          skill: { name: 'bound-skill', description: 'publish binds the version', markdown: 'Hi.' },
        },
      });
      expect(proposed.statusCode).toBe(200);
      const { id: skillId, draftDigest } = proposed.json().result as {
        id: string;
        draftDigest: string;
      };
      expect(draftDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const publish = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/cap/publish_skill',
          headers: { authorization: `Bearer ${ownerApiKey}` },
          payload,
        });

      const unbound = await publish({ skillId });
      expect(unbound.statusCode).toBe(400);
      expect((await publish({ skillId, version: 1 })).statusCode).toBe(400);
      const other = await publish({ skillId, version: 2, draftDigest });
      expect(other.statusCode).toBe(409);
      expect(other.json().error.code).toBe('version_changed');
      const changed = await publish({
        skillId,
        version: 1,
        draftDigest: `sha256:${'0'.repeat(64)}`,
      });
      expect(changed.statusCode).toBe(409);
      expect(changed.json().error.code).toBe('draft_changed');
      const bound = await publish({ skillId, version: 1, draftDigest });
      expect(bound.statusCode).toBe(200);
      expect(bound.json().result).toMatchObject({ status: 'published', version: 1 });
    });

    it('assert_fact writes a real Fact end-to-end (S3.3)', async () => {
      const { sourceObjectId, targetObjectId } = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        async (client) => {
          const source = await client.query<{ id: string }>(
            `insert into objects (workspace_id, object_type, properties) values ($1, 'test.http-fact-source', '{}'::jsonb) returning id`,
            [workspaceId],
          );
          const target = await client.query<{ id: string }>(
            `insert into objects (workspace_id, object_type, properties) values ($1, 'test.http-fact-target', '{}'::jsonb) returning id`,
            [workspaceId],
          );
          const sourceRow = source.rows[0];
          const targetRow = target.rows[0];
          if (!sourceRow || !targetRow) throw new Error('fixture: object insert produced no row');
          return { sourceObjectId: sourceRow.id, targetObjectId: targetRow.id };
        },
      );

      const app = createServer({ pool });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/assert_fact',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: {
          sourceObjectId,
          targetObjectId,
          linkType: 'has_note',
          properties: { note: 'x' },
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.result.sourceObjectId).toBe(sourceObjectId);
      expect(body.result.targetObjectId).toBe(targetObjectId);
      expect(body.result.linkType).toBe('has_note');
      // owner is a human principal — deriveEpistemicStatus(human) === 'asserted' (§5.6).
      expect(body.result.epistemicStatus).toBe('asserted');
    });

    it('get_object round-trips a real Object end-to-end', async () => {
      const objectId = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into objects (workspace_id, object_type, properties) values ($1, 'test.http-thing', '{}'::jsonb) returning id`,
            [workspaceId],
          );
          const row = result.rows[0];
          if (!row) throw new Error('fixture: object insert produced no row');
          return row.id;
        },
      );

      const app = createServer({ pool });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/get_object',
        headers: { authorization: `Bearer ${ownerApiKey}` },
        payload: { objectId },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.result.id).toBe(objectId);
    });

    it('a Handle bearer token dispatches on the handle channel', async () => {
      const { publicKey, privateKey } = await generateKeyPair(HANDLE_SIGNING_ALG, {
        crv: 'Ed25519',
        extractable: true,
      });

      const memberId = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        async (client) => {
          const result = await client.query<{ id: string }>(
            'select id from principals where workspace_id = $1 and role = $2 limit 1',
            [workspaceId, 'member'],
          );
          const row = result.rows[0];
          if (!row) throw new Error('fixture: no member principal found');
          return row.id;
        },
      );

      const objectId = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        async (client) => {
          const result = await client.query<{ id: string }>(
            `insert into objects (workspace_id, object_type, properties) values ($1, 'test.http-handle-thing', '{}'::jsonb) returning id`,
            [workspaceId],
          );
          const row = result.rows[0];
          if (!row) throw new Error('fixture: object insert produced no row');
          return row.id;
        },
      );

      // A real Handle, not a hand-crafted JWT: `issueHandle` both signs the token and records the
      // `capability_handles` row `createDbRevocationCheck` looks up — a jti with no such row is
      // treated as revoked (fail-closed), so a token that skips this step would always 401.
      const token = await withWorkspace(
        pool,
        { workspaceId, principalId: memberId },
        async (client) => {
          // A bearer Handle (`mcp_session`, issue_handle's kind): an entry / worker_run Handle is
          // container-held and refused in a header (source-binding.integration.test.ts).
          const sessionResult = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'mcp_session', $2, 'active') returning id`,
            [workspaceId, memberId],
          );
          const sessionRow = sessionResult.rows[0];
          if (!sessionRow) throw new Error('fixture: session insert produced no row');
          const issued = await issueHandle(client, {
            sessionId: sessionRow.id,
            scope: { capabilities: ['get_object'], resources: {} },
            ttlSeconds: 3600,
            privateKey,
            basis: { kind: 'role', role: 'member', credential: null },
          });
          return issued.token;
        },
      );

      const app = createServer({ pool, loadHandlePublicKey: async () => publicKey });
      const response = await app.inject({
        method: 'POST',
        url: '/api/cap/get_object',
        headers: { authorization: `Bearer ${token}` },
        payload: { objectId },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().result.id).toBe(objectId);
    });
  },
);
