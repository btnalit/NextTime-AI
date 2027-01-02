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
  GATE_NAMES,
  OWNER,
  TRIGGER_ID,
  actingProcedureRow,
  pendingChangeDetail,
  procedureAction,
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
  it('GO19b: a proposal to run a Procedure lists what each run does, and its confirm says so first', async () => {
    const http = scriptedHttp(
      handlers(
        asCreator,
        () => proposedTriggerDetail({ action: procedureAction(2, { site: 'east', token: 'x-1' }) }),
        {
          list_procedures: () => ({ items: [actingProcedureRow(2)] }),
          list_gatekeepers: () => GATE_NAMES,
        },
      ),
    );
    renderCard(http);
    const runs = await screen.findByTestId('trigger-proposal-action-runs');
    await waitFor(() =>
      expect(within(runs).getByRole('listitem').textContent).toBe(
        '步骤 act：在门「web-gate」上执行 svc.restart，不带参数',
      ),
    );
    expect(screen.getByTestId('trigger-proposal-action').textContent).toBe(
      '按流程「巡检」v2 建一个目标',
    );
    const given = screen.getByTestId('trigger-proposal-action-parameters');
    const [site, token] = within(given).getAllByRole('listitem');
    expect(site?.textContent).toBe('site = east');
    expect(token?.textContent).toMatch(/^token = /);
    expect(given.textContent).not.toContain('x-1');
    expect(screen.queryByTestId('trigger-proposal-action-unseen')).toBeNull();

    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    const [first, second, third] = [...within(confirm).getByTestId('confirm-impact').children];
    expect(first?.textContent).toBe(
      '每次运行由平台以你的名义执行 1 个动作：svc.restart（步骤 act）；要不要人审批，按轮到它时门上的规则决定',
    );
    expect(first?.getAttribute('data-tone')).toBe('warn');
    expect(second?.textContent).toMatch(/^每次运行的启动参数：site = east$/);
    expect(third?.textContent).toMatch(/^每次运行的启动参数：token = /);
  });

  it('GO19b: long params lose their middle, which is said, and all of it can be read', async () => {
    const hosts = Array.from({ length: 30 }, (_, n) => `web-${n + 1}.example.com`);
    const row = actingProcedureRow(2);
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2, { hosts }) }), {
        list_procedures: () => ({
          items: [
            { ...row, steps: [row.steps[0], { ...(row.steps[1] as object), params: { hosts } }] },
          ],
        }),
        list_gatekeepers: () => GATE_NAMES,
      }),
    );
    renderCard(http);
    const line = within(
      await screen.findByTestId('trigger-proposal-action-runs-actions'),
    ).getByRole('listitem');
    for (const [place, whole] of [
      [line, 'trigger-proposal-action-runs-action-1-whole'],
      [
        screen.getByTestId('trigger-proposal-action-parameters'),
        'trigger-proposal-action-parameters-0-whole',
      ],
    ] as const) {
      expect(place.textContent).toContain('（太长，中间省了一段）');
      expect(place.textContent).not.toContain('web-15.example.com');
      const toggle = within(place).getByTestId(whole);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(toggle);
      for (const host of hosts) expect(place.textContent).toContain(`"${host}"`);
      expect(place.textContent).not.toContain('省了');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
    }
    // The confirm is a list of sentences: it says where all of it is.
    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '中间省了一段，全文在提议里',
    );
  });

  it('GO19b: read whole, a masked value stays masked and what a reader cannot see is still shown', async () => {
    const given = {
      cfg: { password: 'hunter-2', note: 'a\u202Eb', fill: 'x'.repeat(200) },
    };
    const row = actingProcedureRow(2);
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2, given) }), {
        list_procedures: () => ({
          items: [
            { ...row, steps: [row.steps[0], { ...(row.steps[1] as object), params: given }] },
          ],
        }),
        list_gatekeepers: () => GATE_NAMES,
      }),
    );
    renderCard(http);
    await screen.findByTestId('trigger-proposal-action-runs-actions');
    for (const place of [
      'trigger-proposal-action-runs-action-1',
      'trigger-proposal-action-parameters-0',
    ]) {
      const toggle = screen.getByTestId(`${place}-whole`);
      fireEvent.click(toggle);
      const shown = toggle.closest('li')?.textContent;
      expect(shown).toContain('x'.repeat(200));
      expect(shown).toMatch(/a\\u\{202E\}b/);
      expect(shown).not.toContain('hunter-2');
    }
  });

  it('GO19b: a version no longer listed: what it does is not shown, and turning it down is the advice', async () => {
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2) }), {
        list_procedures: () => ({ items: [actingProcedureRow(3)] }),
      }),
    );
    renderCard(http);
    expect((await screen.findByTestId('trigger-proposal-action-unseen')).textContent).toMatch(
      /^v2 已经不是这个流程最新发布的版本，.*拿不准就拒绝/,
    );
    expect(screen.queryByTestId('trigger-proposal-action-runs')).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    expect(within(confirm).getByTestId('confirm-impact').children[0]?.textContent).toMatch(
      /^它用的 v2 已经不是最新发布的版本/,
    );
  });

  it('GO19b: a Procedure being read, or not read, is never silent; trying again reads it', async () => {
    let answer: () => unknown = () => {
      throw new HttpError('network', 'boom');
    };
    const http = scriptedHttp(
      handlers(asCreator, () => proposedTriggerDetail({ action: procedureAction(2) }), {
        list_procedures: () => answer(),
        list_gatekeepers: () => GATE_NAMES,
      }),
    );
    renderCard(http);
    const unread = await screen.findByTestId('trigger-proposal-action-unread');
    expect(unread.textContent).toContain('读不到这个流程');
    // Nor may it be confirmed without being told.
    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const confirm = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    const [first] = [...within(confirm).getByTestId('confirm-impact').children];
    expect(first?.textContent).toMatch(/^读不到这个流程/);
    expect(first?.getAttribute('data-tone')).toBe('warn');
    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    let release: (value: unknown) => void = () => undefined;
    answer = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    fireEvent.click(within(unread).getByRole('button', { name: '重试' }));
    expect((await screen.findByTestId('trigger-proposal-action-reading')).textContent).toContain(
      '正在读',
    );
    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const meanwhile = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    expect(within(meanwhile).getByTestId('confirm-impact').children[0]?.textContent).toMatch(
      /^正在读它每次运行会执行哪些动作/,
    );
    fireEvent.click(within(meanwhile).getByTestId('confirm-cancel'));
    release({ items: [actingProcedureRow(2)] });
    const runs = await screen.findByTestId('trigger-proposal-action-runs');
    // The button is gone; the keyboard is still where the answer came.
    expect(document.activeElement?.contains(runs)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    // What the confirm says comes from the same reading.
    fireEvent.click(screen.getByTestId('trigger-proposal-card-confirm'));
    const again = await screen.findByTestId('trigger-proposal-card-confirm-confirm');
    expect(within(again).getByTestId('confirm-impact').children[0]?.textContent).toMatch(
      /^每次运行由平台以你的名义执行 1 个动作：/,
    );
  });

  it('GO19b: a change between a sentence and a Procedure reads the Procedure, whichever side it is on', async () => {
    const sentence = proposedTriggerDetail().action;
    for (const [inForce, proposed] of [
      [sentence, procedureAction(2)],
      [procedureAction(2), sentence],
    ] as const) {
      const detail = pendingChangeDetail({ action: inForce });
      const change = {
        ...detail,
        revisions: detail.revisions.map((row) =>
          row.revision === 2 ? { ...row, action: proposed } : row,
        ),
      };
      renderCard(
        scriptedHttp(
          handlers(asCreator, () => change, {
            list_procedures: () => ({ items: [actingProcedureRow(2)] }),
            list_gatekeepers: () => GATE_NAMES,
          }),
        ),
        { revision: 2 },
      );
      expect((await screen.findByTestId('trigger-proposal-action-runs')).textContent).toContain(
        'svc.restart',
      );
      cleanup();
    }
  });

  it('GO19b: who cannot decide reads it in the name of its creator, without the advice', async () => {
    const http = scriptedHttp(
      handlers(asOwner, () => proposedTriggerDetail({ action: procedureAction(2) }), {
        list_procedures: () => ({ items: [actingProcedureRow(2)] }),
        list_gatekeepers: () => GATE_NAMES,
      }),
    );
    renderCard(http, { viewerId: OWNER });
    expect((await screen.findByTestId('trigger-proposal-action-runs')).textContent).toContain(
      '以创建人的名义',
    );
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
