// @vitest-environment jsdom
import type { TriggerDetailWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  CREATOR,
  OWNER,
  PROCEDURE_ID,
  TRIGGER_ID,
  pendingChangeDetail,
  procedureRow,
  proposedTriggerDetail,
  workspaceAs,
} from '../../lib/trigger-fixtures.test-helpers.js';
import { TriggerProposalCard } from './TriggerProposalCard.js';

afterEach(cleanup);

/**
 * components/chat/TriggerProposalCard (S11 TR3c): the card an entry agent's `propose_trigger`
 * leaves in the conversation. What it shows comes from `get_trigger` (the message names only the
 * Trigger and the revision); its person confirms or turns it down on it, naming the revision they
 * read; nobody else gets the buttons.
 */

type Role = Parameters<typeof workspaceAs>[1];

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: { name: string; params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function handlers(
  reader: { id: string; role: Role },
  detail: () => TriggerDetailWire,
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_workspace: () => workspaceAs(reader.id, reader.role),
    get_trigger: detail,
    preview_trigger_schedule: () => ({
      nextRunsAt: ['2027-01-01T03:00:00.000Z', '2028-01-01T03:00:00.000Z'],
      minIntervalMinutes: 15,
      promptBudget: {
        maxTokens: 100000,
        maxSteps: 10,
        maxRevisions: 0,
        maxWallClockSeconds: 3600,
      },
    }),
    resolve_refs: () => ({ items: [] }),
    ...extra,
  };
}

function renderCard(
  http: CapabilityCaller,
  props: { revision?: number; viewerId?: string | null; pushes?: PushSource } = {},
) {
  render(
    <PermissionsProvider>
      <TriggerProposalCard
        http={http}
        pushes={props.pushes ?? SILENT_PUSH_SOURCE}
        proposal={{ triggerId: TRIGGER_ID, revision: props.revision ?? 1, status: 'proposed' }}
        viewerId={props.viewerId === undefined ? CREATOR : props.viewerId}
        createdAt="2026-12-04T00:00:00.000Z"
      />
    </PermissionsProvider>,
  );
}

const asCreator = { id: CREATOR, role: 'member' as const };
const asOwner = { id: OWNER, role: 'owner' as const };

async function decide(decision: 'confirm' | 'reject') {
  fireEvent.click(await screen.findByTestId(`trigger-proposal-card-${decision}`));
  const confirm = await screen.findByTestId(`trigger-proposal-card-${decision}-confirm`);
  fireEvent.click(within(confirm).getByTestId('confirm-button'));
}

describe('TriggerProposalCard (S11 TR3c)', () => {
  it('shows a new proposal as get_trigger reads it — what, when, its next times, read-only, budget, its deadline — and its person confirms it', async () => {
    let detail = proposedTriggerDetail();
    const http = scriptedHttp(
      handlers(asCreator, () => detail, {
        confirm_trigger: () => {
          detail = {
            ...detail,
            status: 'active',
            revision: 1,
            pendingRevision: null,
            revisions: detail.revisions.map((row) => ({
              ...row,
              status: 'confirmed' as const,
              decidedAt: '2026-12-05T00:00:00.000Z',
            })),
          };
          return detail;
        },
      }),
    );
    renderCard(http);

    const card = await screen.findByTestId('trigger-proposal-card');
    await waitFor(() =>
      expect(within(card).getByTestId('trigger-proposal-name').textContent).toBe(
        'CI scheduled task',
      ),
    );
    expect(card.getAttribute('data-status')).toBe('proposed');
    const summary = within(card).getByTestId('trigger-proposal-card-summary');
    expect(
      within(summary).getByTestId('trigger-proposal-card-summary-action').textContent,
    ).toContain('看一下各主机的磁盘使用');
    expect(
      within(summary).getByTestId('trigger-proposal-card-summary-action').textContent,
    ).toContain('把一段话交给只读 Worker：');
    expect(
      within(summary).getByTestId('trigger-proposal-card-summary-schedule').textContent,
    ).toContain('UTC');
    expect(
      within(summary).getByTestId('trigger-proposal-card-summary-readOnly').textContent,
    ).toMatch(/^是/);
    expect(
      within(summary).getByTestId('trigger-proposal-card-summary-budget').textContent,
    ).toContain('100,000 token');
    // A new proposal marks nothing as changed: there is nothing in force to compare with.
    expect(within(summary).queryByText('（改动）')).toBeNull();
    // The next times are the kernel's, for the proposed schedule, in its own zone.
    await waitFor(() =>
      expect(
        within(summary).getByTestId('trigger-proposal-card-summary-next').textContent,
      ).toContain('2027-01-01 03:00'),
    );
    expect(http.calls.find((call) => call.name === 'preview_trigger_schedule')?.params).toEqual({
      schedule: { kind: 'cron', expression: '0 3 1 1 *', timezone: 'UTC' },
      count: 3,
    });
    expect(within(summary).getByTestId('trigger-proposal-card-summary-expires')).toBeTruthy();
    expect(within(card).getByTestId('trigger-proposal-awaits')).toBeTruthy();
    // Only the ids came from the message: nothing else was read but the Trigger and its preview.
    expect(http.calls.filter((call) => call.name === 'get_trigger')).toEqual([
      { name: 'get_trigger', params: { triggerId: TRIGGER_ID } },
    ]);

    await decide('confirm');
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'confirm_trigger')?.params).toEqual({
        triggerId: TRIGGER_ID,
        revision: 1,
      }),
    );
    expect((await screen.findByTestId('trigger-proposal-done')).textContent).toContain(
      '定时任务已确认',
    );
    // Read again: confirmed, no buttons, and it says so.
    await waitFor(() => expect(card.getAttribute('data-status')).toBe('confirmed'));
    expect(within(card).queryByTestId('trigger-proposal-card-confirm')).toBeNull();
    expect(within(card).getByTestId('trigger-proposal-decided').textContent).toMatch(
      /^创建人已确认/,
    );
  });

  it('a change marks what it changes beside the value in force, and turning it down names its revision', async () => {
    const http = scriptedHttp(
      handlers(asCreator, pendingChangeDetail, {
        reject_trigger: () => ({ ...pendingChangeDetail(), pendingRevision: null }),
      }),
    );
    renderCard(http, { revision: 2 });

    const card = await screen.findByTestId('trigger-proposal-card');
    const schedule = await within(card).findByTestId('trigger-proposal-card-summary-schedule');
    expect(schedule.getAttribute('data-changed')).toBe('true');
    expect(schedule.textContent).toContain('（改动）');
    expect(
      within(card).getByTestId('trigger-proposal-card-summary-schedule-now').textContent,
    ).toContain('每天 09:00');
    expect(
      within(card).getByTestId('trigger-proposal-card-summary-budget').getAttribute('data-changed'),
    ).toBe('true');
    // The same action with its keys in another order is not a change.
    expect(
      within(card).getByTestId('trigger-proposal-card-summary-action').getAttribute('data-changed'),
    ).toBe('false');
    expect(within(card).queryByTestId('trigger-proposal-card-summary-action-now')).toBeNull();
    expect(within(card).getByTestId('trigger-proposal-awaits').textContent).toContain(
      '正在生效的版本照常运行',
    );

    await decide('reject');
    await waitFor(() =>
      expect(http.calls.find((call) => call.name === 'reject_trigger')?.params).toEqual({
        triggerId: TRIGGER_ID,
        revision: 2,
      }),
    );
    expect((await screen.findByTestId('trigger-proposal-done')).textContent).toContain(
      '改动已拒绝',
    );
  });

  it('anyone but its person reads it with no buttons: a workspace owner cannot decide it for them', async () => {
    const http = scriptedHttp(handlers(asOwner, proposedTriggerDetail));
    renderCard(http, { viewerId: OWNER });

    const card = await screen.findByTestId('trigger-proposal-card');
    await within(card).findByTestId('trigger-proposal-awaits-creator');
    expect(within(card).queryByTestId('trigger-proposal-card-actions')).toBeNull();
    expect(within(card).queryByTestId('trigger-proposal-awaits')).toBeNull();
  });

  it('a proposal that moved on is read again rather than decided blind (409 illegal_transition)', async () => {
    let detail = proposedTriggerDetail();
    const http = scriptedHttp(
      handlers(asCreator, () => detail, {
        confirm_trigger: () => {
          detail = {
            ...detail,
            status: 'discarded',
            pendingRevision: null,
            revisions: detail.revisions.map((row) => ({
              ...row,
              status: 'expired' as const,
              decidedAt: '2026-12-05T00:00:00.000Z',
            })),
          };
          throw new HttpError(
            'capability_error',
            'revision 1 is not waiting',
            'illegal_transition',
          );
        },
      }),
    );
    renderCard(http);

    await decide('confirm');
    expect((await screen.findByTestId('trigger-proposal-done')).textContent).toContain(
      '卡片已经刷新',
    );
    const card = screen.getByTestId('trigger-proposal-card');
    await waitFor(() => expect(card.getAttribute('data-status')).toBe('expired'));
    expect(within(card).getByTestId('trigger-proposal-decided').textContent).toMatch(
      /^这份提议作废了/,
    );
  });

  // GO19b: nobody looks at the plan of each run, so what the Procedure does is told here.
  const PROCEDURE_ACTION = {
    kind: 'procedure',
    procedureId: PROCEDURE_ID,
    procedureName: '巡检',
    version: 2,
    parameters: null,
  } as const;
  const acting = (version: number) =>
    procedureRow({
      version,
      steps: [
        {
          kind: 'operation',
          gatekeeperId: '00000000-0000-4000-8000-0000000000aa',
          operationName: 'svc.restart',
        },
      ],
      operations: [{ stepIndex: 0, operationVersion: 1, acts: true }],
    });

  it('GO19b: a proposal to run a Procedure lists the actions each run takes', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: PROCEDURE_ACTION }), {
        list_procedures: () => ({ items: [acting(2)] }),
        list_gatekeepers: () => ({
          items: [{ id: '00000000-0000-4000-8000-0000000000aa', name: 'web-gate' }],
        }),
      }),
    );
    renderCard(http);
    const runs = await screen.findByTestId('trigger-proposal-runs');
    await waitFor(() =>
      expect(within(runs).getByRole('listitem').textContent).toBe(
        '第 1 步：在门「web-gate」上执行 svc.restart，不带参数',
      ),
    );
    expect(screen.queryByTestId('trigger-proposal-procedure-unseen')).toBeNull();
  });

  it('GO19b: one that names a version no longer listed says that what it does is not shown', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: PROCEDURE_ACTION }), {
        list_procedures: () => ({ items: [acting(3)] }),
      }),
    );
    renderCard(http);
    expect((await screen.findByTestId('trigger-proposal-procedure-unseen')).textContent).toMatch(
      /^它用的是 v2，已经不是这个流程最新发布的版本/,
    );
    expect(screen.queryByTestId('trigger-proposal-runs')).toBeNull();
  });

  it('follows its Trigger: a trigger.updated push reads it again', async () => {
    let listener: (() => void) | undefined;
    const pushes: PushSource = {
      ...SILENT_PUSH_SOURCE,
      onTriggerUpdated: (handler) => {
        listener = () => handler({} as never);
        return () => {
          listener = undefined;
        };
      },
    };
    let detail = proposedTriggerDetail();
    const http = scriptedHttp(handlers(asCreator, () => detail));
    renderCard(http, { pushes });
    const card = await screen.findByTestId('trigger-proposal-card');
    await within(card).findByTestId('trigger-proposal-card-confirm');

    // Confirmed elsewhere (the scheduled task's page).
    detail = {
      ...detail,
      status: 'active',
      revision: 1,
      pendingRevision: null,
      revisions: detail.revisions.map((row) => ({
        ...row,
        status: 'confirmed' as const,
        decidedAt: '2026-12-05T00:00:00.000Z',
      })),
    };
    listener?.();
    await waitFor(() => expect(card.getAttribute('data-status')).toBe('confirmed'));
    expect(within(card).queryByTestId('trigger-proposal-card-confirm')).toBeNull();
  });

  it('unreadable, it still says a scheduled task was proposed here and why it cannot show it', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => {
        throw new HttpError('capability_error', 'no such trigger', 'not_found');
      }),
    );
    renderCard(http);

    const card = await screen.findByTestId('trigger-proposal-card');
    await waitFor(() =>
      expect(within(card).getByTestId('trigger-proposal-name').textContent).toBe(
        '这里提议过一个定时任务，现在读不到它',
      ),
    );
    expect(within(card).getByTestId('trigger-proposal-error').textContent).toContain(
      '这个定时任务不在了',
    );
    expect(within(card).queryByTestId('trigger-proposal-card-actions')).toBeNull();
  });
});
