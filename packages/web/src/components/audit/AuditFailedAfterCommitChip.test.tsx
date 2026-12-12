// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LangProvider } from '../../lib/i18n.js';
import { AuditFailedAfterCommitChip } from './AuditFailedAfterCommitChip.js';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function chip(code: string, detailsBelow?: boolean) {
  return (
    <LangProvider>
      <AuditFailedAfterCommitChip
        payload={{ afterCommit: true, outcome: 'failed', failure: { code, status: 500 } }}
        {...(detailsBelow !== undefined ? { detailsBelow } : {})}
      />
    </LangProvider>
  );
}

/** Legacy 1089, UX review of #1782. */
describe('AuditFailedAfterCommitChip', () => {
  it('points down to the call’s own row: the lists put the newest first (P3-1)', () => {
    render(chip('internal_error'));
    const title = screen.getByTestId('audit-failed-after-commit').getAttribute('title') ?? '';
    expect(title).toContain('下面那条更早的同名记录');
    expect(title).not.toContain('上一条');
    cleanup();

    localStorage.setItem('nexttime.lang', 'en');
    render(chip('internal_error'));
    const en = screen.getByTestId('audit-failed-after-commit').getAttribute('title') ?? '';
    expect(en).toContain('the earlier row of the same action below it');
    expect(en).not.toContain('row before');
  });

  it('names a known code in words before the code itself (P3-2)', () => {
    render(chip('internal_error'));
    const title = screen.getByTestId('audit-failed-after-commit-title');
    const code = screen.getByTestId('audit-failed-after-commit-code');
    expect(title.textContent).toBe('内核出错');
    expect(code.textContent).toBe('internal_error');
    expect(title.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    localStorage.setItem('nexttime.lang', 'en');
    render(chip('internal_error'));
    expect(screen.getByTestId('audit-failed-after-commit-title').textContent).toBe('Kernel error');
  });

  it('shows the bare code when it has no title', () => {
    render(chip('manifest_changed'));
    expect(screen.queryByTestId('audit-failed-after-commit-title')).toBeNull();
    expect(screen.getByTestId('audit-failed-after-commit-code').textContent).toBe(
      'manifest_changed',
    );
  });

  it('does not send the reader to “View all” for a code it already shows (P3-2)', () => {
    render(chip('internal_error', false));
    const title = screen.getByTestId('audit-failed-after-commit').getAttribute('title') ?? '';
    expect(title).toContain('已经提交的改动保留');
    expect(title).not.toContain('查看全部');
    cleanup();

    localStorage.setItem('nexttime.lang', 'en');
    render(chip('internal_error', false));
    expect(
      screen.getByTestId('audit-failed-after-commit').getAttribute('title') ?? '',
    ).not.toContain('View all');
  });
});
