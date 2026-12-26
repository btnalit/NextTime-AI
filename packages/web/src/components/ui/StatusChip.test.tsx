// @vitest-environment jsdom
import {
  ACTION_REQUEST_STATUS_VALUES,
  BLAST_RADIUS_VALUES,
  CONNECTION_REQUEST_STATUS_VALUES,
  ConnectorModeWireSchema,
  DRAFT_ORIGIN_VALUES,
  GRANT_STATUS_VALUES,
  GateHealthWireSchema,
  GateTrustWireSchema,
  OPERATION_MODE_VALUES,
  PUBLISHABLE_STATUS_VALUES,
  PiDriftStatusWireSchema,
  PlatformBackupStatusWireSchema,
  PlatformRoleWireSchema,
  PlatformUpdateFeedStatusWireSchema,
  ROLE_VALUES,
  STEP_APPROVAL_STATUS_VALUES,
  ServiceHealthWireSchema,
  TASK_STATUS_VALUES,
  TRIGGER_REVISION_STATUS_VALUES,
  TRIGGER_RUN_OUTCOME_VALUES,
  TRIGGER_STATUS_VALUES,
  WORKER_RUN_STATUS_VALUES,
  WorkspacePurposeWireSchema,
  WorkspaceStatusWireSchema,
} from '@nexttime/shared';
import { cleanup, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { LangProvider } from '../../lib/i18n.js';
import {
  AUTO_APPROVABLE_VALUES,
  type ChipStyle,
  GATE_INSTANCE_STATUS_VALUES,
  GOAL_CHECK_DISPLAY_VALUES,
  GOAL_RUN_DISPLAY_VALUES,
  OPERATION_ORIGIN_VALUES,
  SELF_CONNECTION_STATUS_VALUES,
  type StatusMachine,
  USER_STATUS_VALUES,
  deriveGateInstanceStatus,
  deriveGoalCheckStatus,
  deriveGoalRunStatus,
  deriveUserStatus,
  statusChipStyle,
  statusValues,
} from '../../lib/status-tone.js';
import { StatusChip } from './StatusChip.js';

afterEach(cleanup);

/** `StatusChip` now reads `useLang()` (S8 W1-A9) — every render in this file needs a
 *  `LangProvider` ancestor, same as the real app (`main.tsx`). */
function renderChip(ui: ReactElement) {
  return render(<LangProvider>{ui}</LangProvider>);
}

/** The zh-CN default (`LangProvider`'s default, `lib/i18n.ts`) half of a `ChipStyle.label` —
 *  every machine is bilingual as of S8 W1-A10 (audit S14); a plain-string label (the `unknown`
 *  fallback's raw wire value) resolves to itself either way. */
function resolveLabel(label: ChipStyle['label']): string {
  return typeof label === 'string' ? label : label.zh;
}

/**
 * StatusChip.test.tsx: exhaustive over every value of every `@nexttime/shared` status enum the
 * console renders — a state added to the kernel's vocabulary that the UI has not been given a
 * tone for fails here (and fails `tsc`, since the maps are `Record<<Status>, ...>`), instead of
 * silently rendering as an unstyled/unknown chip in production.
 */
const MACHINES: readonly { readonly machine: StatusMachine; readonly values: readonly string[] }[] =
  [
    { machine: 'actionRequest', values: ACTION_REQUEST_STATUS_VALUES },
    { machine: 'task', values: TASK_STATUS_VALUES },
    { machine: 'workerRun', values: WORKER_RUN_STATUS_VALUES },
    { machine: 'connectionRequest', values: CONNECTION_REQUEST_STATUS_VALUES },
    { machine: 'publishable', values: PUBLISHABLE_STATUS_VALUES },
    { machine: 'grant', values: GRANT_STATUS_VALUES },
    { machine: 'role', values: ROLE_VALUES },
    // S6-A0 / C17: governance scalars + the platform plane (wire/platform.ts Zod enums).
    { machine: 'operationMode', values: OPERATION_MODE_VALUES },
    { machine: 'blastRadius', values: BLAST_RADIUS_VALUES },
    { machine: 'autoApprovable', values: AUTO_APPROVABLE_VALUES },
    { machine: 'userStatus', values: USER_STATUS_VALUES },
    { machine: 'workspaceStatus', values: WorkspaceStatusWireSchema.options },
    { machine: 'workspacePurpose', values: WorkspacePurposeWireSchema.options },
    { machine: 'gateInstance', values: GATE_INSTANCE_STATUS_VALUES },
    { machine: 'gateHealth', values: GateHealthWireSchema.options },
    { machine: 'gateTrust', values: GateTrustWireSchema.options },
    { machine: 'connectorMode', values: ConnectorModeWireSchema.options },
    { machine: 'serviceHealth', values: ServiceHealthWireSchema.shape.status.options },
    { machine: 'platformRole', values: PlatformRoleWireSchema.options },
    { machine: 'piDrift', values: PiDriftStatusWireSchema.options },
    { machine: 'backupFreshness', values: PlatformBackupStatusWireSchema.options },
    { machine: 'updateFeed', values: PlatformUpdateFeedStatusWireSchema.options },
    // P0b: derived from `suspendedAt` (no wire enum).
    { machine: 'selfConnection', values: SELF_CONNECTION_STATUS_VALUES },
    // Legacy 597: who wrote a draft version, and an Operation version.
    { machine: 'draftOrigin', values: DRAFT_ORIGIN_VALUES },
    { machine: 'operationOrigin', values: OPERATION_ORIGIN_VALUES },
    // S11 TR2b: a scheduled task, its runs and its revisions.
    { machine: 'trigger', values: TRIGGER_STATUS_VALUES },
    { machine: 'triggerRun', values: TRIGGER_RUN_OUTCOME_VALUES },
    { machine: 'triggerRevision', values: TRIGGER_REVISION_STATUS_VALUES },
    // Legacy 1065 (UX P3 on #1749): a goal and its check, each with the derived wait on the
    // requester beside the wire states.
    { machine: 'goalRun', values: GOAL_RUN_DISPLAY_VALUES },
    { machine: 'goalCheck', values: GOAL_CHECK_DISPLAY_VALUES },
    { machine: 'stepApproval', values: STEP_APPROVAL_STATUS_VALUES },
  ];

describe('StatusChip', () => {
  it('covers the 14 ActionRequest states (S11 GO1: withdrawn), and every other machine, with a known tone', () => {
    expect(ACTION_REQUEST_STATUS_VALUES).toHaveLength(14);
    for (const { machine, values } of MACHINES) {
      expect(statusValues(machine)).toEqual(values);
      for (const status of values) {
        const style = statusChipStyle(machine, status);
        const labelText = resolveLabel(style.label);
        expect(style.unknown, `${machine}:${status} has no tone`).toBe(false);
        expect(labelText.length, `${machine}:${status} has no label`).toBeGreaterThan(0);
        expect(labelText).not.toBe(status);

        const { container, unmount } = renderChip(<StatusChip machine={machine} status={status} />);
        const chip = container.querySelector('.chip');
        expect(chip?.getAttribute('data-status')).toBe(status);
        expect(chip?.getAttribute('data-tone')).toBe(style.tone);
        expect(chip?.classList.contains(`chip-${style.tone}`)).toBe(true);
        expect(chip?.classList.contains('chip-unknown')).toBe(false);
        expect(chip?.textContent).toBe(labelText);
        unmount();
      }
    }
  });

  it('renders an unknown value visibly, dashed, with the raw string — never restyled', () => {
    const { container } = renderChip(<StatusChip machine="task" status="teleported" />);
    const chip = container.querySelector('.chip');
    expect(chip?.classList.contains('chip-unknown')).toBe(true);
    expect(chip?.getAttribute('data-tone')).toBe('neutral');
    expect(chip?.textContent).toBe('teleported');
    expect(chip?.getAttribute('title')).toContain('Unknown task status');
  });

  it('maps the §5.9 six-colour semantics one colour per meaning', () => {
    expect(statusChipStyle('operationMode', 'observe').tone).toBe('observe');
    expect(statusChipStyle('operationMode', 'execute').tone).toBe('warn');
    expect(statusChipStyle('blastRadius', 'medium').tone).toBe('warn');
    expect(statusChipStyle('blastRadius', 'high').tone).toBe('danger');
    expect(statusChipStyle('actionRequest', 'rejected').tone).toBe('danger');
    expect(statusChipStyle('gateHealth', 'unreachable').tone).toBe('danger');
    expect(statusChipStyle('actionRequest', 'executed').tone).toBe('ok');
    expect(statusChipStyle('publishable', 'published').tone).toBe('ok');
    expect(statusChipStyle('serviceHealth', 'ok').tone).toBe('ok');
    expect(statusChipStyle('workspacePurpose', 'standard').tone).toBe('info');
    expect(statusChipStyle('workspacePurpose', 'ephemeral').tone).toBe('neutral');
    expect(statusChipStyle('publishable', 'deprecated').tone).toBe('warn');
    expect(statusChipStyle('userStatus', 'disabled').tone).toBe('neutral');
    expect(statusChipStyle('autoApprovable', 'true').tone).toBe('ok');
    expect(statusChipStyle('autoApprovable', 'false').tone).toBe('neutral');
  });

  it('derives the two display-only platform states from their wire rows', () => {
    expect(deriveUserStatus({ status: 'active', hasPassword: true })).toBe('active');
    expect(deriveUserStatus({ status: 'active', hasPassword: false })).toBe('pending_activation');
    expect(deriveUserStatus({ status: 'disabled', hasPassword: false })).toBe('disabled');
    expect(deriveGateInstanceStatus({ status: 'discovered', hosted: true, lastSeenAt: null })).toBe(
      'awaiting_host',
    );
    expect(
      deriveGateInstanceStatus({
        status: 'enabled',
        hosted: true,
        lastSeenAt: '2026-01-01T00:00:00Z',
      }),
    ).toBe('enabled');
    expect(deriveGateInstanceStatus({ status: 'lost', hosted: false, lastSeenAt: null })).toBe(
      'lost',
    );
  });

  it('legacy 1065 (UX P3 on #1749): a goal that waits for its requester alone, and that check, read as a wait on them', () => {
    expect(deriveGoalRunStatus({ status: 'verifying', awaitingConfirmation: true })).toBe(
      'awaiting_requester',
    );
    // Still checking: the platform's own state.
    expect(deriveGoalRunStatus({ status: 'verifying', awaitingConfirmation: false })).toBe(
      'verifying',
    );
    expect(deriveGoalRunStatus({ status: 'running', awaitingConfirmation: false })).toBe('running');
    // A reader the field is not given to (a scheduled task's run) keeps the wire state.
    expect(deriveGoalRunStatus({ status: 'verifying' })).toBe('verifying');

    const confirm = { kind: 'requester_confirm', status: 'pending' } as const;
    expect(deriveGoalCheckStatus(confirm, true)).toBe('awaiting_requester');
    expect(deriveGoalCheckStatus(confirm, false)).toBe('pending');
    expect(deriveGoalCheckStatus({ kind: 'observe_predicate', status: 'pending' }, true)).toBe(
      'pending',
    );
    expect(deriveGoalCheckStatus({ kind: 'requester_confirm', status: 'passed' }, true)).toBe(
      'passed',
    );

    for (const machine of ['goalRun', 'goalCheck'] as const) {
      const style = statusChipStyle(machine, 'awaiting_requester');
      expect(style.tone).toBe('warn');
      expect(style.label).toEqual({ zh: '等请求人确认', en: 'Waiting for the requester' });
    }
    // The wire states read as before.
    expect(resolveLabel(statusChipStyle('goalRun', 'verifying').label)).toBe('验收中');
    expect(resolveLabel(statusChipStyle('goalCheck', 'pending').label)).toBe('验收中');
  });

  it('forwards testId as data-testid', () => {
    const { container } = renderChip(
      <StatusChip machine="userStatus" status="active" testId="platform-user-status" />,
    );
    expect(container.querySelector('[data-testid="platform-user-status"]')?.textContent).toBe(
      '活跃',
    );
  });

  it('marks in-motion states as live (pulsing dot)', () => {
    expect(statusChipStyle('actionRequest', 'pending_approval').live).toBe(true);
    expect(statusChipStyle('task', 'running').live).toBe(true);
    expect(statusChipStyle('task', 'completed').live).toBeUndefined();
    const { container } = renderChip(<StatusChip machine="task" status="running" />);
    expect(container.querySelector('.chip-live')).toBeTruthy();
  });

  it('S8 W1-A9: a "中文', () => {
    const zhOnly = renderChip(<StatusChip machine="userStatus" status="active" />);
    expect(zhOnly.container.querySelector('.chip')?.textContent).toBe('活跃');
    expect(zhOnly.container.textContent).not.toContain('Active');
    zhOnly.unmount();

    try {
      localStorage.setItem('nexttime.lang', 'en');
      const enOnly = renderChip(<StatusChip machine="userStatus" status="active" />);
      expect(enOnly.container.querySelector('.chip')?.textContent).toBe('Active');
      expect(enOnly.container.textContent).not.toContain('活跃');
      enOnly.unmount();
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });
});
