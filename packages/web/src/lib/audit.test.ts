// @vitest-environment jsdom
import { CAPABILITY_REGISTRY, type ExplainResultWire } from '@nexttime/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_LIFECYCLE_ACTIONS } from './audit-pickers.js';
import {
  AUDIT_LIFECYCLE_ACTIONS,
  AUDIT_RESOURCE_TYPES,
  auditActionSuggestions,
  auditEntryFromHash,
  auditFailedAfterCommit,
  auditFilterFromEntry,
  auditHref,
  auditRefusal,
  downloadJson,
  downloadName,
  explainView,
  isReadAuditAction,
  resourceHref,
} from './audit.js';
import { ACTION_COPY } from './capability-labels.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isReadAuditAction (D-08)', () => {
  it('hides side-effect-free reads by the explicit registry flag, not by mode', () => {
    expect(isReadAuditAction('audit_query')).toBe(true);
    expect(isReadAuditAction('search')).toBe(true);
    // observe-mode, but they write: kept in the default "writes and decisions" view.
    expect(isReadAuditAction('observe_operation')).toBe(false);
    expect(isReadAuditAction('get_entry_context')).toBe(false);
    expect(isReadAuditAction('assert_fact')).toBe(false);
    // Not a capability (a lifecycle transition): never treated as a read.
    expect(isReadAuditAction('action_request.approve')).toBe(false);
  });
});

describe('auditFailedAfterCommit (legacy 1089)', () => {
  it('reads the second row of a call that failed after its commit, by what its caller was told', () => {
    expect(
      auditFailedAfterCommit({
        afterCommit: true,
        outcome: 'failed',
        failure: { code: 'manifest_changed', status: 409 },
      }),
    ).toEqual({ code: 'manifest_changed', status: 409 });
  });

  it('is null for the call’s own row, a refused row and a failed row of another kind', () => {
    expect(auditFailedAfterCommit({ channel: 'human' })).toBeNull();
    expect(
      auditFailedAfterCommit({ outcome: 'refused', refusal: { code: 'forbidden', status: 403 } }),
    ).toBeNull();
    expect(auditFailedAfterCommit({ outcome: 'failed', failureReason: 'spawn_failed' })).toBeNull();
    expect(auditFailedAfterCommit(null)).toBeNull();
  });

  it('a row without a readable failure still says it failed after its commit', () => {
    expect(auditFailedAfterCommit({ afterCommit: true, outcome: 'failed' })).toEqual({
      code: null,
      status: null,
    });
    expect(
      auditFailedAfterCommit({
        afterCommit: true,
        outcome: 'failed',
        failure: { code: '', status: 'x' },
      }),
    ).toEqual({ code: null, status: null });
  });
});

describe('auditRefusal (legacy 628)', () => {
  it('reads a refused call and its refusal code', () => {
    expect(
      auditRefusal({
        outcome: 'refused',
        refusal: { code: 'admin_proposal_target_rejected_repeatedly', status: 409 },
      }),
    ).toEqual({ code: 'admin_proposal_target_rejected_repeatedly', reason: null });
  });

  it('legacy 666: reads why authorization refused a Handle’s call', () => {
    expect(
      auditRefusal({
        outcome: 'refused',
        refusal: { code: 'forbidden', status: 403, reason: 'not_in_scope' },
      }),
    ).toEqual({ code: 'forbidden', reason: 'not_in_scope' });
  });

  it('a refused row with no refusal (evaluation.seal_hold_refused) has no code', () => {
    expect(auditRefusal({ outcome: 'refused', path: '/x', capability: 'search' })).toEqual({
      code: null,
      reason: null,
    });
  });

  it('a malformed refusal never yields a code', () => {
    for (const refusal of [
      null,
      'denied',
      ['code'],
      { code: '' },
      { code: 409 },
      {},
      { reason: '' },
      { reason: 3 },
    ]) {
      expect(auditRefusal({ outcome: 'refused', refusal })).toEqual({ code: null, reason: null });
    }
  });

  it('anything but outcome "refused" is not a refusal', () => {
    for (const payload of [
      {},
      { outcome: 'ok' },
      { outcome: 'Refused' },
      { refusal: { code: 'forbidden' } },
      null,
      undefined,
    ]) {
      expect(auditRefusal(payload)).toBeNull();
    }
  });
});

describe('audit entry links', () => {
  it('round-trips an entry through the #/govern/audit?… hash and drops blanks', () => {
    const href = auditHref({ nodeId: 'fact 1', resourceType: '', actionRequestId: 'ar-1' });
    expect(href).toBe('#/govern/audit?nodeId=fact+1&actionRequestId=ar-1');
    expect(auditEntryFromHash(href)).toEqual({ nodeId: 'fact 1', actionRequestId: 'ar-1' });
    expect(auditHref({})).toBe('#/govern/audit');
    expect(auditEntryFromHash('#/govern/audit')).toEqual({});
    expect(auditEntryFromHash('#/work/chats?nodeId=x')).toEqual({});
    expect(auditEntryFromHash('#/govern/audit?bogus=1&resourceId=t-1')).toEqual({
      resourceId: 't-1',
    });
  });

  it('turns an entry into the audit_query filter; an approval entry filters on the action_request', () => {
    expect(auditFilterFromEntry({ resourceType: 'task', resourceId: 't-1', action: 'x' })).toEqual({
      resourceType: 'task',
      resourceId: 't-1',
      action: 'x',
    });
    expect(auditFilterFromEntry({ actionRequestId: 'ar-1' })).toEqual({
      resourceType: 'action_request',
      resourceId: 'ar-1',
    });
    expect(auditFilterFromEntry({ nodeId: 'f-1' })).toEqual({});
  });

  it('links a row’s resource to its console page only where one exists', () => {
    expect(resourceHref('action_request', 'ar-1')).toBe('#/work/approvals/ar-1');
    expect(resourceHref('task', 't-1')).toBe('#/work/tasks/t-1');
    expect(resourceHref('skill', 's-1')).toBeUndefined();
    expect(resourceHref('task', null)).toBeUndefined();
  });

  it('S10 E3-1b: an evaluation suite, or a case of one, opens the suite under 治理 → 评测', () => {
    expect(resourceHref('eval_suite', 's-1')).toBe('#/govern/evaluation/suites/s-1');
    expect(resourceHref('eval_case', 'c-1', () => true, { suiteId: 's-1' })).toBe(
      '#/govern/evaluation/suites/s-1',
    );
    expect(resourceHref('eval_case', 'c-1')).toBeUndefined();
    expect(resourceHref('eval_suite', 's-1', () => false)).toBeUndefined();
  });

  it('S10 E3-2c: a seal pause opens 治理 → 评测, where the active ones are listed', () => {
    expect(AUDIT_RESOURCE_TYPES).toContain('eval_seal_hold');
    expect(resourceHref('eval_seal_hold', 'h-1')).toBe('#/govern/evaluation/suites');
  });

  it('S11 P1-B: an install record opens 安装历史; a change item opens the record it belongs to', () => {
    expect(resourceHref('change_segment', 'seg-1')).toBe('#/govern/catalog/changes/seg-1');
    expect(resourceHref('change_item', 'item-1', () => true, { segmentId: 'seg-1' })).toBe(
      '#/govern/catalog/changes/seg-1',
    );
    expect(resourceHref('change_item', 'item-1')).toBeUndefined();
    expect(resourceHref('change_item', 'item-1', () => true, { segmentId: 7 })).toBeUndefined();
    expect(resourceHref('change_segment', 'seg-1', () => false)).toBeUndefined();
  });

  it('suggests workspace capability names plus lifecycle actions, never platform capabilities', () => {
    const names = auditActionSuggestions();
    expect(names).toContain('approve');
    expect(names).toContain('action_request.approve');
    expect(names).toContain('audit_query');
    expect(names).not.toContain('platform_audit_query');
    expect(names).toEqual([...names].sort());
    expect(AUDIT_RESOURCE_TYPES).toContain('action_request');
  });

  it('legacy 245 a: every labelled action outside a dispatch is offered on one of the two audit pages', () => {
    const capabilities = new Set(CAPABILITY_REGISTRY.map((capability) => capability.name));
    const offered = new Set<string>([...AUDIT_LIFECYCLE_ACTIONS, ...PLATFORM_LIFECYCLE_ACTIONS]);
    const missing = Object.keys(ACTION_COPY).filter(
      (action) => !capabilities.has(action) && !offered.has(action),
    );
    expect(missing).toEqual([]);
    expect(auditActionSuggestions()).toContain('principal.container_handles_revoked');
  });
});

describe('explainView', () => {
  const principal = { id: 'p-1', kind: 'human', role: 'owner', displayName: 'Alice' };
  const source = {
    id: 'src-1',
    kind: 'http',
    uri: 'https://x',
    visibility: 'workspace',
    ownerPrincipal: null,
  };

  it('maps a Fact root: fact + activity + the Fact’s own Source, and the Activity’s metadata links', () => {
    const result: ExplainResultWire = {
      nodeType: 'fact',
      fact: {
        id: 'fact-1',
        linkType: 'runs_on',
        sourceObjectId: 'o-container',
        targetObjectId: 'o-host',
        properties: {},
        epistemicStatus: 'observed',
        assertedByPrincipal: principal,
        verifiedByPrincipal: null,
        humanAttestations: [],
        observationId: 'obs-1',
        invalidatedAt: null,
        invalidationReason: null,
        lastObservation: { id: 'obs-1', createdAt: '2026-09-03T00:00:00.000Z', source },
      },
      activity: {
        id: 'act-1',
        kind: 'worker_result',
        status: 'completed',
        createdAt: '2026-09-03T00:00:00.000Z',
        endedAt: null,
        startedByPrincipal: principal,
        observations: [],
        metadata: { taskId: 'task-1', workerRunId: 'run-1', onBehalfOf: 'p-9' },
        onBehalfOfPrincipal: null,
      },
    };
    const view = explainView(result);
    expect(view.nodeType).toBe('fact');
    expect(view.fact?.id).toBe('fact-1');
    expect(view.activity?.kind).toBe('worker_result');
    expect(view.source?.id).toBe('src-1');
    expect(view.decision).toBeNull();
    expect(view.links).toEqual({ taskId: 'task-1', workerRunId: 'run-1', onBehalfOf: 'p-9' });
  });

  it('maps a Decision root: decision + its Source; a missing activity leaves every link empty', () => {
    const result: ExplainResultWire = {
      nodeType: 'decision',
      decision: {
        id: 'dec-1',
        status: 'approved',
        summary: 'approve action_request ar-1',
        decidedByPrincipal: principal,
        source,
      },
      activity: null,
    };
    const view = explainView(result);
    expect(view.decision?.id).toBe('dec-1');
    expect(view.activity).toBeNull();
    expect(view.fact).toBeNull();
    expect(view.source?.id).toBe('src-1');
    expect(view.links).toEqual({});
  });
});

describe('downloads', () => {
  it('builds a safe file name', () => {
    expect(downloadName('provenance', 'fact/1 x')).toBe('provenance-fact-1-x.json');
    expect(downloadName('audit', '')).toBe('audit.json');
  });

  it('downloadJson clicks a temporary <a download> on an object URL and revokes it; false without the API', () => {
    const create = vi.fn(() => 'blob:nexttime/1');
    const revoke = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const url = URL as unknown as Record<string, unknown>;
    const original = { create: url.createObjectURL, revoke: url.revokeObjectURL };
    url.createObjectURL = create;
    url.revokeObjectURL = revoke;
    try {
      expect(downloadJson('x.json', { a: 1 })).toBe(true);
      expect(create).toHaveBeenCalledTimes(1);
      expect(click).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:nexttime/1');
      expect(document.querySelector('a[download]')).toBeNull();
      url.createObjectURL = undefined;
      expect(downloadJson('x.json', { a: 1 })).toBe(false);
    } finally {
      url.createObjectURL = original.create;
      url.revokeObjectURL = original.revoke;
    }
  });
});
