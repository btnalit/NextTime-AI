// @vitest-environment jsdom
import type { QuotaListEntryWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { QuotaEditSheet } from './QuotaEditSheet.js';

afterEach(cleanup);

function row(key: string, value: number | null): QuotaListEntryWire {
  return { key, value, isDefault: true, updatedBy: null, updatedAt: null };
}

function renderSheet(entry: QuotaListEntryWire) {
  const call = vi.fn(async (_name: string, params?: unknown) => ({
    ...(params as object),
    updatedBy: 'owner-1',
    updatedAt: '2026-10-01T00:00:00.000Z',
  }));
  const onSaved = vi.fn();
  render(
    <QuotaEditSheet
      http={{ call } as unknown as CapabilityCaller}
      open
      onOpenChange={vi.fn()}
      row={entry}
      onSaved={onSaved}
    />,
  );
  return { call, onSaved };
}

const input = () => document.getElementById('qe-value') as HTMLInputElement;
const submit = () => screen.getByTestId('quota-edit-submit') as HTMLButtonElement;

describe('QuotaEditSheet', () => {
  it('a blank value on a nullable axis means unlimited (as the hint says) and saves null', async () => {
    const { call } = renderSheet(row('task.default_token_budget', 5000));
    fireEvent.change(input(), { target: { value: '' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await screen.findByTestId('quota-edit-confirm');
    // Clearing a cap is loosening → irreversible tier: retype the target, acknowledge.
    fireEvent.change(screen.getByTestId('confirm-typed-name'), {
      target: { value: '每 Task token 预算' },
    });
    fireEvent.click(screen.getByTestId('confirm-acknowledge'));
    fireEvent.click(screen.getByTestId('confirm-button'));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('set_quota', {
        key: 'task.default_token_budget',
        value: null,
      }),
    );
  });

  it('puts a "!" beside the value that says what the limit governs', () => {
    renderSheet(row('task.max_depth', 2));
    const tip = screen.getByRole('button', { name: '关于「派生链深度上限」' });
    const describedBy = tip.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe(
      '一个 Worker 再调用 Worker 的最大层数，防止无限委派。',
    );
  });

  it('opens on the value, not on the "!" beside its label, and the tip stays shut (#1671 review)', async () => {
    renderSheet(row('task.max_depth', 2));
    await waitFor(() => expect(document.activeElement).toBe(input()));
    const tip = screen.getByRole('button', { name: '关于「派生链深度上限」' });
    expect(tip.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-info-tip]')).toBeNull();
  });

  it('a blank value on a non-nullable axis is rejected with the allowed range', () => {
    renderSheet(row('task.max_depth', 2));
    fireEvent.change(input(), { target: { value: '' } });
    expect(submit().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('请输入 0 到 3 的整数');
    // Legacy 245 b: one line says it — the hint is not shown under the error.
    expect(screen.queryByText(/必须是 0 到 3 的整数/)).toBeNull();
  });

  it('audit P1-9: a disabled 保存 says what is still needed next to it, gone once valid', () => {
    renderSheet(row('task.max_depth', 2));
    expect(screen.queryByTestId('quota-edit-missing')).toBeNull();
    fireEvent.change(input(), { target: { value: '' } });
    expect(screen.getByTestId('quota-edit-missing').textContent).toBe('还差：填写派生链深度上限');
    fireEvent.change(input(), { target: { value: '9' } });
    expect(screen.getByTestId('quota-edit-missing').textContent).toBe('还差：改正派生链深度上限');
    fireEvent.change(input(), { target: { value: '3' } });
    expect(submit().disabled).toBe(false);
    expect(screen.queryByTestId('quota-edit-missing')).toBeNull();
  });

  it('accepts thousands separators ("1,000", "1 000", "1_000")', async () => {
    for (const typed of ['1,000', '1 000', '1_000']) {
      cleanup();
      const { call } = renderSheet(row('task.default_token_budget', null));
      fireEvent.change(input(), { target: { value: typed } });
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(submit());
      await screen.findByTestId('quota-edit-confirm');
      fireEvent.click(screen.getByTestId('confirm-button'));
      await waitFor(() =>
        expect(call).toHaveBeenCalledWith('set_quota', {
          key: 'task.default_token_budget',
          value: 1000,
        }),
      );
    }
  });

  it('"10k" and out-of-range values say what is allowed', () => {
    renderSheet(row('task.max_depth', 2));
    fireEvent.change(input(), { target: { value: '10k' } });
    expect(screen.getByRole('alert').textContent).toMatch(/不是有效的数字.*0 到 3 的整数/);
    fireEvent.change(input(), { target: { value: '9' } });
    expect(screen.getByRole('alert').textContent).toMatch(/9 超出允许范围.*0 到 3 的整数/);
    fireEvent.change(input(), { target: { value: '1.5' } });
    expect(screen.getByRole('alert').textContent).toContain('整数');
    expect(submit().disabled).toBe(true);
  });

  // UX acceptance of #1733 (P3): a value set in bytes says what size it is as it is typed.
  it('a value in bytes says its size under the field as it is typed, and only while valid', () => {
    renderSheet(row('attachment.storage_bytes', 2_147_483_648));
    const hint = () => document.getElementById('qe-value-hint')?.textContent ?? '';
    expect(hint()).toMatch(/^= 2\.0 GB。必须是/);
    fireEvent.change(input(), { target: { value: '536,870,912' } });
    expect(hint()).toMatch(/^= 512 MB。/);
    fireEvent.change(input(), { target: { value: '5k' } });
    expect(document.getElementById('qe-value-hint')).toBeNull();
    expect(screen.getByRole('alert').textContent).not.toContain('= ');
    // Another unit has no size to say.
    cleanup();
    renderSheet(row('task.max_depth', 2));
    expect(hint()).toMatch(/^必须是/);
  });
});
