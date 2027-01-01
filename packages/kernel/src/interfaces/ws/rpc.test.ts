import { UnstorableTextError } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  GatekeeperClientError,
  HttpGatekeeperClient,
  platformGateTarget,
} from '../../adapters/gatekeeper-client/index.js';
import {
  ChangeRollbackConflictError,
  ChangeSegmentNotFoundError,
  ChangeSegmentRolledBackError,
  ChangeVerificationChangedError,
} from '../../application/change-plan/index.js';
import { IdempotencyKeyReusedError } from '../../application/chat/index.js';
import {
  EvaluationContentWithheldError,
  EvaluationProbeHoldError,
} from '../../application/eval-seal/index.js';
import { NoActiveTurnError, TurnNotFoundError } from '../../application/gateway/handlers.js';
import { HandleRevokeError } from '../../application/gateway/handles-handlers.js';
import {
  ConflictNotFoundError,
  ConnectionSecretExpiredError,
  ConnectionSecretInUseError,
  DecisionNotFoundError,
  DecisionQuerySinceInvalidError,
  ExplainNodeNotFoundError,
  FactHasNoEvidenceError,
  FactNotFoundError,
  OntologyBaseMovedError,
  OntologyChangeValidationError,
  OntologyDraftNotFoundError,
  OntologyFamilyReservedError,
  OntologyLinkEndpointError,
  OntologyNameInvalidError,
  SupersedeIdentityMismatchError,
} from '../../application/gateway/index.js';
import { DecisionReferenceError, UnknownOperationError } from '../../application/gateway/index.js';
import { NameTooLongError } from '../../application/gateway/name-length.js';
import {
  GoalPlanValidationError,
  GoalRunForbiddenError,
  GoalRunInputError,
  GoalRunStateError,
  TurnAlreadyProposedGoalError,
} from '../../application/goal/index.js';
import { PackNotFoundError } from '../../application/packs/index.js';
import { TaskRuntimeNotConfiguredError } from '../../application/task/index.js';
import {
  DraftNotRejectableError,
  FamilyDraftPendingError,
  ReplacedDraftNotPendingError,
  SkillFamilyNameChangedError,
  SkillNameConflictError,
  WorkerDefinitionReferenceError,
  WorkerDefinitionSupersededError,
} from '../../application/worker/index.js';
import { ApprovalReasonRequiredError } from '../../governance/approval/index.js';
import {
  HandleIssuanceError,
  HandleRevoked,
  ReviewedDraftChangedError,
  ScopeValidationError,
} from '../../governance/capability/index.js';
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
import { AUTHORITY_CHANGED_MESSAGE } from '../http/capability-route.js';
import { JsonRpcRequestSchema, WS_ERROR_CODES, mapDispatchError } from './rpc.js';

/**
 * interfaces/ws/rpc.test: unit coverage for `mapDispatchError` (pure — no IO, no DB), mirroring
 * interfaces/http/capability-route.test.ts's `mapCapabilityError` suite. Scoped to the review
 * 2026-09 addition (docs/development-tasks.md S2.4 "实现说明补充") — `OperationIdentityConflictError`
 * is the one class this task added a branch for; the rest of `mapDispatchError`'s ~30 branches are
 * exercised indirectly through the existing HTTP-side unit tests and the WS integration tests, not
 * duplicated here.
 */

describe('mapDispatchError — gate refusals (review of #532)', () => {
  it.each([
    ['operation_refused', 403, WS_ERROR_CODES.FORBIDDEN],
    ['invalid_params', 400, WS_ERROR_CODES.INVALID_PARAMS],
    ['operation_not_found', 404, WS_ERROR_CODES.NOT_FOUND],
    ['operation_definition_mismatch', 409, WS_ERROR_CODES.ILLEGAL_TRANSITION],
    ['credential_unavailable', 424, WS_ERROR_CODES.UPSTREAM_ERROR],
    // Legacy 700: the client's own refusal (status 0) — WS has no 424, the code leads the message.
    ['target_refused', 0, WS_ERROR_CODES.UPSTREAM_ERROR],
    ['transport_error', 502, WS_ERROR_CODES.UPSTREAM_ERROR],
    ['operation_refused', 401, WS_ERROR_CODES.UPSTREAM_ERROR],
  ])(
    'maps the gate answer %s (%i) to its own code, the gate code first in the message',
    (code, status, wsCode) => {
      expect(mapDispatchError(new GatekeeperClientError('why', { code, status }))).toEqual({
        code: wsCode,
        message: `${code}: why`,
      });
    },
  );
});

describe('mapDispatchError — a gate’s error text (review of #538)', () => {
  it.each([
    ['operation_refused', 403],
    ['transport_error', 502],
  ])('hides a credential in what a gate answers with %s', async (code, status) => {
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
    expect(mapDispatchError(err)).toMatchObject({ message: `${code}: bad key [redacted]` });
  });
});

describe('mapDispatchError — OperationIdentityConflictError (review 2026-09, P0)', () => {
  it('maps to ILLEGAL_TRANSITION (-32011), the same state-conflict code as IllegalTransition', () => {
    const mapped = mapDispatchError(
      new OperationIdentityConflictError('gk-1', 'container.restart', 'published'),
    );
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
    expect(mapped.message).toContain('container.restart');
  });
});

describe('mapDispatchError — S11 P1-C packs', () => {
  it('a pack this deployment does not ship → NOT_FOUND', () => {
    expect(mapDispatchError(new PackNotFoundError('no-such-pack')).code).toBe(
      WS_ERROR_CODES.NOT_FOUND,
    );
  });
});

describe('mapDispatchError — S11 P1-B change segment rollback', () => {
  it('not found → NOT_FOUND; already rolled back and blocked items → ILLEGAL_TRANSITION', () => {
    expect(mapDispatchError(new ChangeSegmentNotFoundError('seg-1')).code).toBe(
      WS_ERROR_CODES.NOT_FOUND,
    );
    expect(mapDispatchError(new ChangeSegmentRolledBackError('seg-1')).code).toBe(
      WS_ERROR_CODES.ILLEGAL_TRANSITION,
    );
    const blocked = mapDispatchError(
      new ChangeRollbackConflictError('seg-1', [
        {
          ordinal: 1,
          kind: 'ontology_version',
          target: { family: 'ops-assets', ontologyId: 'o-1' },
          blocker: 'replaced',
          blockedBy: { segmentId: 'seg-2' },
          conflicts: [],
          linkEnds: [],
        },
      ]),
    );
    expect(blocked.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
    expect(blocked.message).toContain('seg-2');
  });

  it('what a verification probes kept moving (legacy 1074) → ILLEGAL_TRANSITION', () => {
    expect(mapDispatchError(new ChangeVerificationChangedError('seg-1')).code).toBe(
      WS_ERROR_CODES.ILLEGAL_TRANSITION,
    );
  });
});

describe('mapDispatchError — S6-A / C25 approve.reason', () => {
  it('ApprovalReasonRequiredError maps to INVALID_PARAMS, not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new ApprovalReasonRequiredError('ar-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
    expect(mapped.message).toContain('reason');
  });
});

describe('mapDispatchError — legacy 232 unknown operation', () => {
  it('UnknownOperationError maps to NOT_FOUND with its message', () => {
    const err = new UnknownOperationError('gk-1', 'deprecated');
    expect(mapDispatchError(err)).toEqual({ code: WS_ERROR_CODES.NOT_FOUND, message: err.message });
  });

  it('OperationNameInvalidError maps to INVALID_PARAMS with its message', () => {
    const err = new OperationNameInvalidError('x'.repeat(200), 'too_long');
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('NameTooLongError (legacy 309) maps to INVALID_PARAMS with its message', () => {
    const err = new NameTooLongError('change.objectTypes.0.name', 128, 'why');
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('OntologyNameInvalidError (legacy 938) maps to INVALID_PARAMS with its message', () => {
    const err = new OntologyNameInvalidError([{ path: 'objectTypes.0.name', problem: 'empty' }]);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('UnstorableTextError (legacy 320) maps to its own UNSTORABLE_TEXT (-32017) with its message', () => {
    const err = new UnstorableTextError('capability "x"', {
      path: ['a', 0],
      in: 'key',
      character: 'nul',
    });
    expect(WS_ERROR_CODES.UNSTORABLE_TEXT).toBe(-32017);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.UNSTORABLE_TEXT,
      message: err.message,
    });
  });

  it('EvaluationContentWithheldError (S10 E3-1c) maps to its own EVALUATION_CONTENT_WITHHELD (-32018), not FORBIDDEN', () => {
    const err = new EvaluationContentWithheldError('entry_turn');
    expect(WS_ERROR_CODES.EVALUATION_CONTENT_WITHHELD).toBe(-32018);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.EVALUATION_CONTENT_WITHHELD,
      message: err.message,
    });
  });

  it('EvaluationProbeHoldError (S10 E3-2c) maps to its own EVALUATION_PROBE_HOLD (-32019), not FORBIDDEN', () => {
    const err = new EvaluationProbeHoldError('principal-1');
    expect(WS_ERROR_CODES.EVALUATION_PROBE_HOLD).toBe(-32019);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.EVALUATION_PROBE_HOLD,
      message: err.message,
    });
  });

  it('IdempotencyKeyReusedError (legacy 673) maps to its own IDEMPOTENCY_KEY_REUSED (-32020)', () => {
    const err = new IdempotencyKeyReusedError('chat-1', 'message-1');
    expect(WS_ERROR_CODES.IDEMPOTENCY_KEY_REUSED).toBe(-32020);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
      message: err.message,
    });
  });
});

describe('mapDispatchError — S11 GO5b goal operations', () => {
  it('maps each refusal like the HTTP transport', () => {
    const cases: [Error, number][] = [
      [new GoalRunForbiddenError('only the requester'), WS_ERROR_CODES.FORBIDDEN],
      [new GoalRunStateError('not paused'), WS_ERROR_CODES.ILLEGAL_TRANSITION],
      [new TurnAlreadyProposedGoalError('a-goal', 'proposed'), WS_ERROR_CODES.ILLEGAL_TRANSITION],
      [new GoalRunInputError('a note is too long'), WS_ERROR_CODES.INVALID_PARAMS],
      [new GoalPlanValidationError(['cycle']), WS_ERROR_CODES.INVALID_PARAMS],
      [new TextCarriesCredentialsError('note', 1), WS_ERROR_CODES.INVALID_PARAMS],
      [new RedactedTextSubmittedError('description'), WS_ERROR_CODES.INVALID_PARAMS],
    ];
    for (const [err, code] of cases) {
      expect(mapDispatchError(err)).toEqual({ code, message: err.message });
    }
  });
});

describe('mapDispatchError — legacy 175 observe params', () => {
  it('ObserveParamsCarryCredentialsError maps to INVALID_PARAMS with its message', () => {
    const err = new ObserveParamsCarryCredentialsError('inventory', 'list_items', {
      count: 1,
      paths: ['q'],
    });
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('OperationDefinitionUnreadableError (legacy 220) maps to ILLEGAL_TRANSITION with its code in front', () => {
    const err = new OperationDefinitionUnreadableError('gk-1', 'list_items', new Error('bad'));
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
      message: `operation_definition_unavailable: ${err.message}`,
    });
  });

  it('ConnectionParamsCarryCredentialsError (legacy 186) maps to INVALID_PARAMS with its message', () => {
    const err = new ConnectionParamsCarryCredentialsError(
      'request_connection',
      'target',
      'carries what looks like a credential',
    );
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('WorkerDefinitionReferenceError (legacy 302) maps to INVALID_PARAMS with its message', () => {
    const err = new WorkerDefinitionReferenceError('WorkerDefinition wd-1@2', {
      gates: ['gk-gone'],
    });
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('DecisionReferenceError (legacy 308) maps to INVALID_PARAMS with its message', () => {
    const err = new DecisionReferenceError('record_decision', {
      relatedFactIds: ['00000000-0000-4000-8000-000000000001'],
    });
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });

  it('OperationDeclaresGateOwnedParamsError (legacy J) maps to INVALID_PARAMS with its message', () => {
    const err = new OperationDeclaresGateOwnedParamsError('gk-1/stock.list@1', [
      { param: 'Cookie', location: 'header' },
    ]);
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.INVALID_PARAMS,
      message: err.message,
    });
  });
});

describe('mapDispatchError — legacy 168 revoke_handle (legacy 897)', () => {
  it('handle_not_found maps to NOT_FOUND and handle_container_held to ILLEGAL_TRANSITION, like HTTP 404 / 409', () => {
    const notFound = new HandleRevokeError(
      'handle_not_found',
      'no live Handle of yours has this id',
    );
    expect(mapDispatchError(notFound)).toEqual({
      code: WS_ERROR_CODES.NOT_FOUND,
      message: notFound.message,
    });
    const held = new HandleRevokeError(
      'handle_container_held',
      'held by the platform for an agent',
    );
    expect(mapDispatchError(held)).toEqual({
      code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
      message: held.message,
    });
  });
});

describe('mapDispatchError — lane-4 P2 fix: previously-unmapped error classes → 500', () => {
  it('TurnNotFoundError (report_turn) maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new TurnNotFoundError('ws-1', 'turn-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });

  it('NoActiveTurnError (record_decision) maps to ILLEGAL_TRANSITION (-32011), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new NoActiveTurnError());
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('ScopeValidationError (invoke_worker Handle mint) maps to INVALID_PARAMS (-32602), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new ScopeValidationError('unknown capability "bogus"'));
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
  });
});

describe('mapDispatchError — review fix F10: previously-unmapped error classes → 500', () => {
  it('HandleIssuanceError (invoke_worker Handle mint) maps to INVALID_PARAMS (-32602), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new HandleIssuanceError('ttlSeconds must be positive'));
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
  });

  it('legacy 699 / 702 / 712: HandleIssuanceError with a code (session or parent revoked, Principal disabled, credential revoked) maps to UNAUTHORIZED, message withheld', () => {
    for (const code of [
      'session_revoked',
      'parent_revoked',
      'acting_principal_disabled',
      'credential_revoked',
    ] as const) {
      const mapped = mapDispatchError(
        new HandleIssuanceError('session "s-1" is revoked; no Handle may be issued into it', code),
      );
      expect(mapped).toEqual({ code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' });
    }
  });

  it('#1746 review: HandleRevoked from inside a call maps to UNAUTHORIZED, as on HTTP, message withheld', () => {
    const mapped = mapDispatchError(
      new HandleRevoked('the Handle this call was made with was revoked while it ran'),
    );
    expect(mapped).toEqual({ code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' });
  });

  it('legacy 714: authority_changed maps to HTTP’s 409 bucket (ILLEGAL_TRANSITION), naming nobody', () => {
    const mapped = mapDispatchError(
      new HandleIssuanceError(
        'the Principal "p-1" belongs to another user since this issue began',
        'authority_changed',
      ),
    );
    expect(mapped).toEqual({
      code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
      message: AUTHORITY_CHANGED_MESSAGE,
    });
  });

  it('TaskRuntimeNotConfiguredError (invoke_worker) maps to SERVICE_UNAVAILABLE (-32015), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new TaskRuntimeNotConfiguredError());
    expect(mapped.code).toBe(WS_ERROR_CODES.SERVICE_UNAVAILABLE);
  });
});

describe('mapDispatchError — lane-4 hookup: ExplainNodeNotFoundError (explain)', () => {
  it('maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new ExplainNodeNotFoundError('fact', 'ws-1', 'fact-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });
});

describe('mapDispatchError — error-mapping followup: previously-unmapped S3.1/S3.2/S3.3 error classes → 500', () => {
  it('OntologyChangeValidationError (propose_ontology_change) maps to INVALID_PARAMS (-32602), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new OntologyChangeValidationError([{ path: ['x'] }]));
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
  });

  it('OntologyDraftNotFoundError (publish_ontology_version) maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new OntologyDraftNotFoundError('ont-1', 2));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });

  it('OntologyBaseMovedError (publish_ontology_version, R-60) maps to ILLEGAL_TRANSITION, like HTTP 409', () => {
    const mapped = mapDispatchError(new OntologyBaseMovedError('ont-1', 3, 1, 2));
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('OntologyFamilyReservedError (legacy 530) maps to ILLEGAL_TRANSITION, like HTTP 409', () => {
    const mapped = mapDispatchError(new OntologyFamilyReservedError('ont-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('OntologyLinkEndpointError (legacy 303) maps to ILLEGAL_TRANSITION, like HTTP 409', () => {
    const mapped = mapDispatchError(
      new OntologyLinkEndpointError({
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
            family: null,
            linkType: 'runs_on',
            end: 'domain' as const,
            objectType: 'Host',
          },
        ],
      }),
    );
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  // Legacy 711 (review #501 of #1176): both refusals of a connection secret are HTTP 409s.
  it.each([
    new ConnectionSecretExpiredError('create_connection'),
    new ConnectionSecretInUseError('create_connection: that connectionSecret was already used'),
  ])('$name maps to ILLEGAL_TRANSITION, like HTTP 409, with its message as is', (err) => {
    expect(mapDispatchError(err)).toEqual({
      code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
      message: err.message,
    });
  });

  it('SkillNameConflictError (S11 P1-D) maps to ILLEGAL_TRANSITION, like HTTP 409', () => {
    const mapped = mapDispatchError(new SkillNameConflictError('fix-it', 'skill-1', 'install'));
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('FamilyDraftPendingError / SkillFamilyNameChangedError (S11 W1a E2-0) map to ILLEGAL_TRANSITION, like HTTP 409', () => {
    expect(mapDispatchError(new FamilyDraftPendingError('skill', 'skill-1', 2)).code).toBe(
      WS_ERROR_CODES.ILLEGAL_TRANSITION,
    );
    expect(
      mapDispatchError(new SkillFamilyNameChangedError('skill-1', 'fix-it', 'fix-it-2')).code,
    ).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('ReplacedDraftNotPendingError (legacy 680) and WorkerDefinitionSupersededError (legacy 742) map to ILLEGAL_TRANSITION, like HTTP 409', () => {
    expect(mapDispatchError(new ReplacedDraftNotPendingError('wd-1', 2)).code).toBe(
      WS_ERROR_CODES.ILLEGAL_TRANSITION,
    );
    const superseded = mapDispatchError(new WorkerDefinitionSupersededError('wd-1', 2, 3));
    expect(superseded.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
    expect(superseded.message).toContain('published v3');
  });

  it('ReviewedDraftChangedError (review #493 on #764 F1) maps to ILLEGAL_TRANSITION, like HTTP 409 draft_changed', () => {
    expect(
      mapDispatchError(new ReviewedDraftChangedError('publish_procedure', 'Procedure p-1@2')).code,
    ).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('DraftNotRejectableError (reject_draft, E2-0b) maps to ILLEGAL_TRANSITION, like HTTP 409 not_a_draft', () => {
    expect(
      mapDispatchError(new DraftNotRejectableError('procedure', 'p-1', 1, 'deprecated')).code,
    ).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('ConflictNotFoundError (resolve_conflict/list_conflicts) maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new ConflictNotFoundError('ws-1', 'conflict-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });

  it('DecisionNotFoundError (causal_chain/decision_impact) maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new DecisionNotFoundError('ws-1', 'decision-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });

  it('FactNotFoundError (supersede_fact/invalidate_fact/verify_fact) maps to NOT_FOUND (-32004), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new FactNotFoundError('ws-1', 'fact-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.NOT_FOUND);
  });

  it('SupersedeIdentityMismatchError (supersede_fact, I5) maps to INVALID_PARAMS (-32602), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new SupersedeIdentityMismatchError('ws-1', 'fact-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
  });

  it('FactHasNoEvidenceError (verify_fact, I3.6) maps to ILLEGAL_TRANSITION (-32011), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new FactHasNoEvidenceError('fact-1'));
    expect(mapped.code).toBe(WS_ERROR_CODES.ILLEGAL_TRANSITION);
  });

  it('DecisionQuerySinceInvalidError (query_decisions, legacy 760) maps to INVALID_PARAMS (-32602), not INTERNAL_ERROR', () => {
    const mapped = mapDispatchError(new DecisionQuerySinceInvalidError());
    expect(mapped.code).toBe(WS_ERROR_CODES.INVALID_PARAMS);
  });
});

// Leftover 87: a WS frame may carry its own correlation id — additive and optional; the server
// validates the value itself (invalid → minted), so the schema never rejects a frame over it.
describe('JsonRpcRequestSchema — optional correlationId (leftover 87)', () => {
  const base = { jsonrpc: '2.0', id: 1, method: 'send_chat_message', params: {} };

  it('still accepts a frame without one', () => {
    expect(JsonRpcRequestSchema.safeParse(base).success).toBe(true);
  });

  it('accepts a frame with one', () => {
    const parsed = JsonRpcRequestSchema.parse({ ...base, correlationId: 'turn-1234-5678' });
    expect(parsed.correlationId).toBe('turn-1234-5678');
  });

  it('never rejects a frame over a malformed one (the call gets a minted id instead)', () => {
    for (const correlationId of [42, null, { nested: true }, 'has spaces']) {
      expect(JsonRpcRequestSchema.safeParse({ ...base, correlationId }).success).toBe(true);
    }
  });

  it('still rejects any other unknown top-level field (strict)', () => {
    expect(JsonRpcRequestSchema.safeParse({ ...base, somethingElse: 1 }).success).toBe(false);
  });
});
