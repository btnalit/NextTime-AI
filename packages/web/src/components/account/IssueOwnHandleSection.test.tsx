// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actionHint } from '../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { entryCeilingCapabilities } from '../../lib/entry-ceiling.js';
import { HttpError } from '../../lib/http-client.js';
import { IssueOwnHandleSection } from './IssueOwnHandleSection.js';

afterEach(cleanup);

describe('IssueOwnHandleSection', () => {
  it('legacy 168 ②⑤: the TTL is a preset (1 day by default) and the intro says it is for clients outside the platform', async () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'list_gatekeepers') return { items: [], nextCursor: null };
      if (name === 'issue_handle') {
        return {
          handle: 'h_own',
          principalId: 'p-1',
          sessionId: 's-1',
          expiresAt: '2026-09-10T00:00:00.000Z',
          scope: { capabilities: [], resources: {} },
        };
      }
      throw new Error(`unscripted ${name}`);
    });
    render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
    expect(screen.getByTestId('issue-own-handle-section').textContent).toContain(
      '只供平台外的客户端使用',
    );
    // Legacy 147: what is granted later needs a new Handle.
    expect(screen.getByTestId('ioh-reissue-note').textContent).toContain('重新签发一个');
    const ttl = within(screen.getByRole('radiogroup', { name: '有效期' }));
    const days = ttl.getAllByRole('radio') as HTMLInputElement[];
    expect(days.map((day) => day.value)).toEqual(['1', '7', '30']);
    expect(days[0]?.checked).toBe(true);
    fireEvent.click(days[1] as HTMLInputElement);
    fireEvent.click(screen.getByTestId('ioh-submit'));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('issue_handle', {
        sessionKind: 'interactive',
        ttlSeconds: 7 * 86400,
      }),
    );
  });

  it('legacy 1134: the note hint says where each reader sees the note: the workspace audit, and the platform’s external runtimes', () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'list_gatekeepers') return { items: [], nextCursor: null };
      throw new Error(`unscripted ${name}`);
    });
    render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
    // Under the field in short, and whole in 「签发前要知道的三件事」 (batch 14d).
    expect(document.getElementById('ioh-note-hint')?.textContent).toContain(
      '所有者、审计员和平台管理员看得到',
    );
    const hint = screen.getByTestId('ioh-note-readers').textContent ?? '';
    expect(hint).toContain('能看本工作区审计的人（所有者、审计员）在那里看得到');
    expect(hint).toContain('平台管理员在「集成 → 外部运行时」里也看得到');
    // Not as if platform administrators read it in the audit log.
    expect(hint).not.toContain('和平台管理员都看得到');
    // Nor only while the Handle is live: the same hint is on a service account's issue form, whose
    // session has no expiry and stays listed under External runtimes until it is revoked.
    expect(hint).not.toContain('有效期间');
  });

  it('legacy 902: sends the note trimmed, shows the session’s short id and note once issued, and says a credential-looking note on its field', async () => {
    let refuse = true;
    const call = vi.fn(async (name: string) => {
      if (name === 'list_gatekeepers') return { items: [], nextCursor: null };
      if (name === 'issue_handle') {
        if (refuse) {
          refuse = false;
          throw new HttpError(
            'capability_error',
            'the text looks like it carries a credential',
            'credentials_in_text',
          );
        }
        return {
          handle: 'h_own',
          sessionId: '0f3a9c21-7b4e-4d6a-9e10-5c2b8a7d6e4f',
          sessionShortId: '0f3a9c21',
          sessionNote: 'laptop',
          onBehalfOf: 'p-1',
          expiresAt: '2026-09-10T00:00:00.000Z',
          scope: {
            capabilities: ['get_fact', 'propose_goal', '<gate>.<op>'],
            resources: { gatekeeper: ['gk-1'] },
          },
        };
      }
      throw new Error(`unscripted ${name}`);
    });
    render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
    const note = screen.getByLabelText(/备注（可选）/) as HTMLInputElement;
    expect(note.maxLength).toBe(200);
    fireEvent.change(note, { target: { value: 'token=abc' } });
    fireEvent.click(screen.getByTestId('ioh-submit'));
    await waitFor(() => expect(note.getAttribute('aria-invalid')).toBe('true'));
    expect(document.getElementById('ioh-note-error')?.textContent).toContain('看起来带了凭证');
    // The refusal is on this field, so focus returns to it.
    expect(document.activeElement).toBe(note);
    fireEvent.change(note, { target: { value: '  laptop  ' } });
    fireEvent.click(screen.getByTestId('ioh-submit'));
    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith('issue_handle', {
        sessionKind: 'interactive',
        ttlSeconds: 86400,
        note: 'laptop',
      }),
    );
    const session = await screen.findByTestId('issue-own-handle-session');
    expect(session.textContent).toContain('0f3a9c21');
    expect(session.textContent).toContain('，备注：');
    expect(session.textContent).toContain('laptop');
    // What the kernel says it can do, not what the form was left at.
    expect(screen.getByTestId('issue-own-handle-scope').textContent).toBe(
      '能做 2 项，能用 1 个系统。',
    );
    // Closing it gives the keyboard back to the button that opened it.
    fireEvent.click(screen.getByTestId('issue-own-handle-done'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('ioh-submit')));
    expect(note.value).toBe('');
  });

  it('legacy 439 / 440: says what the unrestricted scope holds, and lists each capability by its console name and description', () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'list_gatekeepers') return { items: [], nextCursor: null };
      throw new Error(`unscripted ${name}`);
    });
    render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
    const ceiling = entryCeilingCapabilities();
    const scope = within(screen.getByTestId('ioh-capabilities'));
    const all = scope.getByRole('radio', { name: `智能体能用的全部（${ceiling.length} 项）` });
    expect((all as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('ioh-capabilities').textContent).toContain(
      '包括查询、提议、委派 Worker、汇报与记录',
    );
    fireEvent.click(scope.getByRole('radio', { name: '自己选…' }));
    const list = screen.getByTestId('ioh-capability-list');
    // Grouped by the kinds the unrestricted option names, reads first (#718 UX P3).
    const groups = Array.from(list.querySelectorAll('fieldset legend')).map((l) => l.textContent);
    expect(groups).toHaveLength(4);
    expect(groups[0]).toBe('查询');
    expect(groups[3]).toBe('汇报与记录');
    expect(screen.getByTestId('ioh-capability-group-delegate').textContent).toContain(
      'invoke_worker',
    );
    expect(screen.getByTestId('ioh-capability-group-propose').textContent).toContain(
      'propose_goal',
    );
    // Every capability the Handle can carry has console copy: its name and what it does, in zh.
    for (const capability of ceiling) {
      const hint = actionHint(capability.name, (zh) => zh);
      expect(hint, capability.name).not.toBeNull();
      expect(list.textContent).toContain(hint ?? '');
    }
    expect(list.querySelector('[title]')).toBeNull();
  });

  it('batch 14d: a narrowed scope is sent as picked, and 「全部」 sends none', async () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'list_gatekeepers') {
        return { items: [{ id: 'gk-1', name: 'GitLab' }], nextCursor: null };
      }
      throw new HttpError('capability_error', 'stop here', 'internal');
    });
    render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
    const capabilities = within(screen.getByTestId('ioh-capabilities'));
    fireEvent.click(capabilities.getByRole('radio', { name: '自己选…' }));
    // None picked yet: a Handle that can do nothing is not issued, and the form says what is missing.
    const submit = screen.getByTestId('ioh-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.getByTestId('ioh-still-needed').textContent).toBe('还差：至少选一项能力');
    fireEvent.click(capabilities.getByRole('checkbox', { name: /propose_goal/ }));
    expect(submit.disabled).toBe(false);
    expect(screen.queryByTestId('ioh-still-needed')).toBeNull();
    const gates = within(screen.getByTestId('ioh-gatekeepers'));
    fireEvent.click(gates.getByRole('radio', { name: '自己选…' }));
    fireEvent.click(await gates.findByRole('checkbox', { name: 'GitLab' }));
    fireEvent.click(screen.getByTestId('ioh-submit'));
    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith('issue_handle', {
        sessionKind: 'interactive',
        ttlSeconds: 86400,
        scope: { capabilities: ['propose_goal'], resources: { gatekeeper: ['gk-1'] } },
      }),
    );
    await screen.findByText('无法签发');
    fireEvent.click(gates.getByRole('radio', { name: '我被授权的全部' }));
    fireEvent.click(capabilities.getByRole('radio', { name: /智能体能用的全部/ }));
    fireEvent.click(screen.getByTestId('ioh-submit'));
    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith('issue_handle', {
        sessionKind: 'interactive',
        ttlSeconds: 86400,
      }),
    );
  });

  it('batch 14d: with no system in scope, the dialog speaks of reading only when the Handle can read', async () => {
    for (const [capabilities, said] of [
      [['observe_operation', '<gate>.<op>'], '能做 1 项，除了只读的调用，没有能用的系统。'],
      [['propose_goal'], '能做 1 项，没有能用的系统。'],
    ] as const) {
      const call = vi.fn(async (name: string) =>
        name === 'list_gatekeepers'
          ? { items: [], nextCursor: null }
          : {
              handle: 'h_own',
              sessionId: 's-1',
              sessionShortId: '0f3a9c21',
              sessionNote: null,
              onBehalfOf: 'p-1',
              expiresAt: '2026-09-10T00:00:00.000Z',
              scope: { capabilities, resources: {} },
            },
      );
      render(<IssueOwnHandleSection http={{ call } as unknown as CapabilityCaller} />);
      fireEvent.click(screen.getByTestId('ioh-submit'));
      expect((await screen.findByTestId('issue-own-handle-scope')).textContent).toBe(said);
      cleanup();
    }
  });
});
