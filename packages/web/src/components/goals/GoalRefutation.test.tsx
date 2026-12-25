// @vitest-environment jsdom
import type { GoalDetailWire, GoalRefutationWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { GoalDetailPage } from './GoalDetailPage.js';
import { goalDetail, stepRun } from './goal-fixtures.test-helpers.js';

afterEach(cleanup);

const mark = (overrides: Partial<GoalRefutationWire> = {}): GoalRefutationWire => ({
  id: 'ref-1',
  cause: 'surfaced_later',
  reason: '第二天又过期了',
  givenBy: 'p-alice',
  givenAt: '2026-10-21T00:00:00.000Z',
  withdrawnBy: null,
  withdrawnAt: null,
  withdrawalNote: null,
  ...overrides,
});

const WITHDRAWN = mark({
  id: 'ref-0',
  cause: 'not_by_this_run',
  reason: '有人手工换的',
  withdrawnBy: 'p-alice',
  withdrawnAt: '2026-10-21T01:00:00.000Z',
  withdrawalNote: '看错了',
});

const achieved = (overrides: Partial<GoalDetailWire> = {}): GoalDetailWire =>
  goalDetail({
    status: 'completed',
    outcome: 'achieved',
    outcomeBasis: 'verified_by_check',
    endedAt: '2026-10-20T00:20:00.000Z',
    steps: [stepRun({ status: 'succeeded' })],
    ...overrides,
  });

/** A goal page over a kernel of one goal, which the scripted operations change. */
function page(
  first: GoalDetailWire,
  caller: { readonly id: string; readonly role: 'owner' | 'member' },
  operations: Record<string, (set: (goal: GoalDetailWire) => void) => unknown> = {},
) {
  let goal = first;
  const calls: { name: string; params: unknown }[] = [];
  const reads: Record<string, () => unknown> = {
    get_goal: () => goal,
    list_goal_unresolved_actions: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [] }),
    resolve_refs: () => ({ items: [] }),
    get_workspace: () => ({
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 2,
      gatekeeperCount: 0,
      caller: { ...caller, displayName: caller.id, kind: 'human' },
    }),
  };
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const operation = operations[name];
      if (operation) {
        return operation((next) => {
          goal = next;
        });
      }
      const read = reads[name];
      if (!read) throw new Error(`unscripted capability ${name}`);
      return read();
    }) as CapabilityCaller['call'],
  };
  render(
    <PermissionsProvider>
      <GoalDetailPage http={http} pushes={SILENT_PUSH_SOURCE} goalRunId="goal-1" />
    </PermissionsProvider>,
  );
  return { sent: (name: string) => calls.filter((call) => call.name === name) };
}

const ALICE = { id: 'p-alice', role: 'member' } as const;
const OWNER = { id: 'p-owner', role: 'owner' } as const;

async function openDialog(): Promise<HTMLElement> {
  const button = await screen.findByRole('button', { name: '标为没达成…' });
  button.focus();
  fireEvent.click(button);
  return screen.findByRole('dialog', { name: '把这个目标标为没达成' });
}

const submitOf = (dialog: HTMLElement) =>
  within(dialog).getByRole<HTMLButtonElement>('button', { name: '标为没达成' });

function fill(dialog: HTMLElement, reason: string) {
  fireEvent.click(within(dialog).getByRole('radio', { name: /^当时是对的/ }));
  fireEvent.change(within(dialog).getByRole('textbox', { name: '理由' }), {
    target: { value: reason },
  });
}

describe('marking an achieved goal as not achieved (RS3)', () => {
  it('its requester picks a cause and must write a reason; the page then shows both the outcome and the mark', async () => {
    const live = mark();
    const { sent } = page(achieved(), ALICE, {
      refute_goal: (set) => {
        set(achieved({ refutation: live, refutations: [live] }));
        return { goalRunId: 'goal-1', status: 'completed', changed: true, refutation: live };
      },
    });
    const dialog = await openDialog();
    expect(submitOf(dialog).disabled).toBe(true);
    expect(within(dialog).getByTestId('goal-refute-missing').textContent).toBe(
      '还差：选择原因、填写理由',
    );
    expect(
      within(dialog)
        .getAllByRole<HTMLInputElement>('radio')
        .map((r) => r.checked),
    ).toEqual([false, false, false]);
    fill(dialog, '   ');
    expect(submitOf(dialog).disabled).toBe(true);
    fill(dialog, '  第二天又过期了 ');
    expect(within(dialog).queryByTestId('goal-refute-missing')).toBeNull();
    fireEvent.click(submitOf(dialog));

    const section = await screen.findByTestId('goal-refutation');
    expect(sent('refute_goal').map((call) => call.params)).toEqual([
      { goalRunId: 'goal-1', cause: 'surfaced_later', reason: '第二天又过期了' },
    ]);
    expect(section.textContent).toContain('当时是对的，后来出了问题');
    expect(section.textContent).toContain('第二天又过期了');
    const status = screen.getByTestId('goal-status');
    expect(status.querySelector('[data-status="achieved"]')?.textContent).toBe('达成');
    expect(within(status).getByTestId('goal-refuted').textContent).toBe('事后标为没达成');
    expect(screen.getByTestId('goal-state-note').textContent).toMatch(
      /^目标结束时记为达成，依据平台验收检查；请求人事后标为没达成。/,
    );
    expect(screen.queryByRole('button', { name: '标为没达成…' })).toBeNull();
    // The button is gone with what it did: focus is on what the page says about it.
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^已标为没达成。/));
  });

  it('a reason over the limit cannot be sent', async () => {
    page(achieved(), ALICE);
    const dialog = await openDialog();
    fill(dialog, 'x'.repeat(2003));
    expect(submitOf(dialog).disabled).toBe(true);
    expect(dialog.textContent).toContain('超出 3 字');
  });

  it('a reason refused for carrying a credential says so of the reason, and keeps it', async () => {
    page(achieved(), ALICE, {
      refute_goal: () => {
        throw new HttpError('capability_error', 'reason: refused', 'credentials_in_text');
      },
    });
    const dialog = await openDialog();
    fill(dialog, 'password=hunter2');
    // jsdom has no scrollIntoView: the refusal takes room, and the reason must not end up under it.
    const reasonField = within(dialog).getByRole('textbox', { name: '理由' }).closest('.field');
    const scrolled = vi.fn();
    Object.assign(reasonField?.parentElement ?? {}, { scrollIntoView: scrolled });
    fireEvent.click(submitOf(dialog));
    await waitFor(() => expect(dialog.textContent).toMatch(/理由里有像凭据的写法/));
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    expect(dialog.textContent).not.toMatch(/清空备注/);
    expect(within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: '理由' }).value).toBe(
      'password=hunter2',
    );
  });

  it('marked elsewhere meanwhile with other words: refused, the page shows that mark, and what was written stays', async () => {
    const other = mark({ cause: 'wrong_at_completion', reason: '另一个标签页里写的' });
    page(achieved(), ALICE, {
      refute_goal: (set) => {
        set(achieved({ refutation: other, refutations: [other] }));
        throw new HttpError('capability_error', 'refuted already', 'illegal_transition');
      },
    });
    const dialog = await openDialog();
    fill(dialog, '第二天又过期了');
    fireEvent.click(submitOf(dialog));
    await waitFor(() =>
      expect(screen.getByTestId('goal-refutation').textContent).toContain('另一个标签页里写的'),
    );
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toMatch(/已经标过没达成/);
    expect(within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: '理由' }).value).toBe(
      '第二天又过期了',
    );
    const said = screen.getByTestId('goal-op-done').textContent;
    expect(said).toMatch(/先撤回下面这条，再重新标/);
    expect(said).not.toMatch(/步骤/);
    // Closing it leaves no button to go back to: focus is on what the page says.
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: /放弃/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^这个目标刚刚已经/));
  });

  it('an owner reads the mark on someone else’s goal, and is offered neither operation', async () => {
    const live = mark();
    page(achieved({ refutation: live, refutations: [live] }), OWNER);
    expect((await screen.findByTestId('goal-refutation')).textContent).toContain('第二天又过期了');
    expect(screen.queryByRole('button', { name: '撤回标记' })).toBeNull();
    cleanup();
    page(achieved(), OWNER);
    await screen.findByTestId('goal-status');
    expect(screen.queryByRole('button', { name: '标为没达成…' })).toBeNull();
    expect(screen.queryByTestId('goal-refutation')).toBeNull();
  });

  it('its requester withdraws it: the mark stays below, struck through, and the goal can be marked again', async () => {
    const live = mark();
    const taken = mark({
      withdrawnBy: 'p-alice',
      withdrawnAt: '2026-10-22T00:00:00.000Z',
      withdrawalNote: '其实没过期',
    });
    const { sent } = page(achieved({ refutation: live, refutations: [WITHDRAWN, live] }), ALICE, {
      withdraw_goal_refutation: (set) => {
        set(achieved({ refutations: [WITHDRAWN, taken] }));
        return { goalRunId: 'goal-1', status: 'completed', changed: true, refutation: taken };
      },
    });
    const button = await screen.findByRole('button', { name: '撤回标记' });
    // Marked, withdrawn, marked again: the mark in force is not among the withdrawn ones.
    expect(screen.getAllByTestId('goal-refutation-withdrawn-item')).toHaveLength(1);
    expect(screen.getByText('已撤回的 1 条')).toBeTruthy();
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: '撤回「没达成」标记' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: '备注' }), {
      target: { value: '其实没过期' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '撤回标记' }));
    await waitFor(() => expect(screen.queryByTestId('goal-refuted')).toBeNull());
    expect(sent('withdraw_goal_refutation').map((call) => call.params)).toEqual([
      { goalRunId: 'goal-1', refutationId: 'ref-1', note: '其实没过期' },
    ]);
    const items = screen.getAllByTestId('goal-refutation-withdrawn-item');
    // Newest first, each with its reason struck through and the note on withdrawing beside it.
    expect(items.map((item) => item.querySelector('del')?.textContent)).toEqual([
      '当时是对的，后来出了问题第二天又过期了',
      '结果是对的，但不是这个目标做成的有人手工换的',
    ]);
    expect(items[0]?.textContent).toContain('撤回备注：其实没过期');
    expect(screen.queryByTestId('goal-refutation-live')).toBeNull();
    expect(screen.getByRole('button', { name: '标为没达成…' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^已撤回/));
  });

  it('every text of a mark is shown as text: hidden characters named, a masked value explained', async () => {
    const text = 'ok\u202Egnp <b>x</b> [redacted]';
    const live = mark({ reason: text });
    const taken = mark({ ...WITHDRAWN, reason: text, withdrawalNote: text });
    page(achieved({ refutation: live, refutations: [taken, live] }), OWNER);
    const section = await screen.findByTestId('goal-refutation');
    // The reason in force, the withdrawn one and the note on withdrawing.
    expect(section.textContent?.split('ok\\u{202E}gnp <b>x</b> [redacted]')).toHaveLength(4);
    expect(section.textContent).not.toContain('\u202E');
    expect(within(section).getAllByText(/^\[redacted\] 处的内容/)).toHaveLength(3);
  });

  it('words the requester discards are gone when the dialog is opened again', async () => {
    page(achieved(), ALICE);
    const dialog = await openDialog();
    fill(dialog, '写到一半');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: /放弃/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const again = await openDialog();
    expect(within(again).getByRole<HTMLTextAreaElement>('textbox', { name: '理由' }).value).toBe(
      '',
    );
    expect(within(again).getByTestId('goal-refute-missing').textContent).toBe(
      '还差：选择原因、填写理由',
    );
    cleanup();

    const live = mark();
    page(achieved({ refutation: live, refutations: [live] }), ALICE);
    const openWithdraw = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '撤回标记' }));
      return screen.findByRole('dialog', { name: '撤回「没达成」标记' });
    };
    const noteOf = (dialog: HTMLElement) =>
      within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: '备注' });
    const withdraw = await openWithdraw();
    fireEvent.change(noteOf(withdraw), { target: { value: '写到一半' } });
    fireEvent.click(within(withdraw).getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: /放弃/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(noteOf(await openWithdraw()).value).toBe('');
  });
});
