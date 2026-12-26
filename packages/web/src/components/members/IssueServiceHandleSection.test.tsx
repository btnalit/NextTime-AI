// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actionHint } from '../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { IssueServiceHandleSection, isNameList } from './IssueServiceHandleSection.js';

afterEach(cleanup);

function service(id: string, displayName: string): PrincipalRow {
  return {
    id,
    kind: 'service',
    role: 'member',
    displayName,
    createdAt: '2026-09-01T00:00:00.000Z',
    hasApiKey: true,
  };
}

function renderSection(principals: readonly PrincipalRow[]) {
  const call = vi.fn(async (_name: string, params?: unknown) => ({
    handle: 'svc_handle',
    principalId: (params as { principalId: string }).principalId,
    sessionId: '0f3a9c21-7b4e-4d6a-9e10-5c2b8a7d6e4f',
    sessionShortId: '0f3a9c21',
    sessionNote: (params as { note?: string }).note ?? null,
    expiresAt: '2026-11-01T00:00:00.000Z',
    scope: (params as { scope: string[] }).scope,
  }));
  const http = { call } as unknown as CapabilityCaller;
  render(<IssueServiceHandleSection http={http} principals={principals} onDone={vi.fn()} />);
  return { call };
}

function nameBox(): HTMLInputElement {
  return screen.getByRole('combobox', { name: /查找或粘贴能力名/ }) as HTMLInputElement;
}

describe('IssueServiceHandleSection — picked, not typed', () => {
  it('auto-selects the only service principal and says so', () => {
    renderSection([service('p-svc', 'CI runner')]);
    expect((screen.getByLabelText(/服务账号/) as HTMLSelectElement).value).toBe('p-svc');
    expect(screen.getByText(/已自动选中/)).toBeTruthy();
  });

  it('leaves the choice to the person when there are several service principals', () => {
    renderSection([service('p-a', 'A'), service('p-b', 'B')]);
    expect((screen.getByLabelText(/服务账号/) as HTMLSelectElement).value).toBe('');
    expect(screen.queryByText(/已自动选中/)).toBeNull();
  });

  it('field-inventory #4: "勾选全部只读能力" ticks every observe-mode one and nothing that writes', () => {
    renderSection([service('p-svc', 'CI runner')]);
    fireEvent.click(screen.getByTestId('ish-preset-observe'));
    const boxes = [
      ...screen.getByTestId('ish-scope-checklist').querySelectorAll('input[type="checkbox"]'),
    ] as HTMLInputElement[];
    const ticked = boxes.filter((box) => box.checked);
    expect(ticked.length).toBeGreaterThan(0);
    for (const box of boxes) {
      const mode = box.closest('label')?.textContent ?? '';
      expect(box.checked).toBe(mode.includes('观察'));
    }
    fireEvent.click(screen.getByTestId('ish-preset-clear'));
    expect(boxes.some((box) => box.checked)).toBe(false);
  });

  it('legacy 1143: under each capability stands what that one does, and its box names it', () => {
    renderSection([service('p-svc', 'CI runner')]);
    const boxes = [
      ...screen.getByTestId('ish-scope-checklist').querySelectorAll('input[type="checkbox"]'),
    ] as HTMLInputElement[];
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) {
      const name = box.dataset.capability ?? '';
      const hint = actionHint(name, (zh) => zh);
      expect(hint, name).toBeTruthy();
      expect(tipOf(box), name).toBe(hint);
    }
  });

  it('the name box searches the handle-channel names and Enter ticks the match', async () => {
    const { call } = renderSection([service('p-svc', 'CI runner')]);
    fireEvent.change(nameBox(), { target: { value: 'report_task' } });
    const offered = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.querySelector('.combobox-option-label')?.textContent);
    expect(offered).toContain('report_task_result');
    // Human-only capabilities are never offered.
    fireEvent.change(nameBox(), { target: { value: 'list_users' } });
    expect(
      within(screen.getByRole('listbox'))
        .queryAllByRole('option')
        .map((option) => option.querySelector('.combobox-option-label')?.textContent),
    ).not.toContain('list_users');

    fireEvent.change(nameBox(), { target: { value: 'report_task_res' } });
    fireEvent.keyDown(nameBox(), { key: 'Enter' });
    expect(nameBox().value).toBe('');
    expect(
      (
        screen
          .getByTestId('ish-scope-checklist')
          .querySelector('input[data-capability="report_task_result"]') as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(screen.getByTestId('ish-scope-summary').textContent).toContain('report_task_result');

    fireEvent.click(screen.getByRole('button', { name: '签发' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('issue_service_handle', {
        principalId: 'p-svc',
        scope: ['report_task_result'],
        ttlSeconds: 86400,
      }),
    );
  });

  it('legacy 902: takes an optional note and shows the issued session by its short id and note', async () => {
    const { call } = renderSection([service('p-svc', 'CI runner')]);
    fireEvent.change(nameBox(), { target: { value: 'get_task ' } });
    fireEvent.change(screen.getByLabelText(/备注（可选）/), {
      target: { value: ' backup collector ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '签发' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('issue_service_handle', {
        principalId: 'p-svc',
        scope: ['get_task'],
        ttlSeconds: 86400,
        note: 'backup collector',
      }),
    );
    const session = await screen.findByTestId('issued-handle-session');
    expect(session.textContent).toContain('0f3a9c21');
    expect(session.textContent).toContain('，备注：');
    expect(session.textContent).toContain('backup collector');
    expect(screen.getByTestId('issued-handle-session-id').textContent).toBe(
      '0f3a9c21-7b4e-4d6a-9e10-5c2b8a7d6e4f',
    );
  });

  it('a pasted list ticks every issuable name and keeps the rest in the box with the reason', () => {
    renderSection([service('p-svc', 'CI runner')]);
    fireEvent.change(nameBox(), { target: { value: 'get_task, search list_users' } });
    expect(nameBox().value).toBe('list_users');
    expect(screen.getByText(/不是可签发的能力名/).textContent).toContain('list_users');
    expect(screen.getByRole('button', { name: '签发' }).hasAttribute('disabled')).toBe(true);
    const summary = screen.getByTestId('ish-scope-summary').textContent ?? '';
    expect(summary).toContain('get_task');
    expect(summary).toContain('search');
    // Editing the leftover text clears the complaint.
    fireEvent.change(nameBox(), { target: { value: '' } });
    expect(screen.queryByText(/不是可签发的能力名/)).toBeNull();
    expect(screen.getByRole('button', { name: '签发' }).hasAttribute('disabled')).toBe(false);
  });

  it('S11 GO5c: never offers a capability made only for a person (propose_goal)', () => {
    renderSection([service('p-svc', 'CI runner')]);
    const checklist = screen.getByTestId('ish-scope-checklist');
    expect(checklist.querySelector('[data-capability="propose_goal"]')).toBeNull();
    expect(checklist.querySelector('[data-capability="list_goals"]')).not.toBeNull();
    fireEvent.change(nameBox(), { target: { value: 'propose_goal, search' } });
    expect(nameBox().value).toBe('propose_goal');
    expect(screen.getByText(/不是可签发的能力名/).textContent).toContain('propose_goal');
  });

  it('legacy 153 ⑨: after a paste the suggestion list stays closed, so it does not cover 签发', () => {
    renderSection([service('p-svc', 'CI runner')]);
    fireEvent.paste(nameBox());
    fireEvent.change(nameBox(), { target: { value: 'get_task, search' } });
    expect(nameBox().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('ish-scope-summary').textContent).toContain('get_task');
  });

  it('isNameList: a separator after a name makes a list, a bare word is a search', () => {
    expect(isNameList('get_task')).toBe(false);
    expect(isNameList('get_task ')).toBe(true);
    expect(isNameList('a,b')).toBe(true);
    expect(isNameList('   ')).toBe(false);
  });
});

describe('IssueServiceHandleSection: audit P1-9 still-needed line', () => {
  it('names each unmet condition next to a disabled 签发, in the form labels’ words', () => {
    renderSection([service('p-a', 'A'), service('p-b', 'B')]);
    expect(screen.getByRole('button', { name: '签发' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('ish-missing').textContent).toBe('还差：选择服务账号、勾选能力');

    fireEvent.change(screen.getByLabelText(/服务账号/), { target: { value: 'p-a' } });
    expect(screen.getByTestId('ish-missing').textContent).toBe('还差：勾选能力');

    fireEvent.change(nameBox(), { target: { value: 'get_task, list_users' } });
    expect(screen.getByTestId('ish-missing').textContent).toBe('还差：去掉不可签发的能力名');

    fireEvent.change(nameBox(), { target: { value: '' } });
    expect(screen.getByRole('button', { name: '签发' }).hasAttribute('disabled')).toBe(false);
    expect(screen.queryByTestId('ish-missing')).toBeNull();
  });

  it('says to create a service principal first when there is none', () => {
    renderSection([]);
    expect(screen.getByTestId('ish-missing').textContent).toContain('先创建服务账号');
  });
});
