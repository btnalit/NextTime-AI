// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { EnableGateConfirm } from './EnableGateConfirm.js';
import { governanceFields } from './governance-fixtures.test-helpers.js';

/**
 * EnableGateConfirm.test.tsx (S8 W2-U1, audit J3/J4): the preview-then-confirm flow in front of
 * `enable_gate_instance`, over scripted capabilities — preview rendering (operations to import
 * incl. high-impact marking, operations already present incl. `differs`, a `wouldLink` legacy
 * association with drift), the ambiguous-endpoint block (no confirm renders at all), and a
 * successful enable calling back with the result.
 */

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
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

function emptyPreview(overrides: Record<string, unknown> = {}) {
  return {
    gateId: 'gate-1',
    wouldLink: null,
    ambiguousCandidates: [],
    operationsToImport: [],
    operationsAlreadyPresent: [],
    awaitingPlatformAdoption: null,
    manifestDigest: 'sha256:previewed',
    ...overrides,
  };
}

describe('EnableGateConfirm', () => {
  it('loads the preview on click and opens a medium confirm; confirming calls enable_gate_instance and reports the result', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: (params) => {
        expect(params).toEqual({ gateId: 'gate-1' });
        return emptyPreview({
          operationsToImport: [
            {
              name: 'container.restart',
              mode: 'execute',
              blastRadius: 'high',
              autoApprovable: false,
            },
            { name: 'container.list', mode: 'observe', blastRadius: 'low', autoApprovable: true },
          ],
        });
      },
      enable_gate_instance: (params) => {
        // Legacy 311: always bound to the manifest the preview showed.
        expect(params).toEqual({ gateId: 'gate-1', manifestDigest: 'sha256:previewed' });
        return {
          gateId: 'gate-1',
          gatekeeperId: 'gk-1',
          publishedOperationNames: ['container.restart', 'container.list'],
          skippedOperationNames: [],
          linkedExisting: false,
        };
      },
    });
    const onEnabled = vi.fn();
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={onEnabled}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    // Both the to-import operations render; the execute one is marked by its own mode chip, with
    // no extra 「高影响」 tag repeating the chips (audit P1-16).
    expect(within(confirm).getByText('container.restart')).toBeTruthy();
    expect(within(confirm).getByText('container.list')).toBeTruthy();
    expect(within(confirm).getAllByText('执行')).toHaveLength(1);
    expect(within(confirm).queryByTestId('enable-preview-high-impact')).toBeNull();
    // No prior registration — the confirm label is the "register" one, not "link".
    expect(within(confirm).getByTestId('confirm-button').textContent).toContain('注册并启用');

    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'enable_gate_instance')).toBe(true),
    );
    await waitFor(() => expect(onEnabled).toHaveBeenCalledTimes(1));
    expect(onEnabled.mock.calls[0]?.[0]).toMatchObject({ gatekeeperId: 'gk-1' });
  });

  it('a refused enable is not told to the page, also once the confirm is given up', async () => {
    const onEnabled = vi.fn();
    const http = scriptedHttp({
      preview_gate_instance_enable: () => emptyPreview(),
      enable_gate_instance: () => Promise.reject(new HttpError('network', 'offline')),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker"
        onEnabled={onEnabled}
        testId="enable"
      />,
    );
    fireEvent.click(screen.getByTestId('enable'));
    const confirm = await screen.findByTestId('enable-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await within(confirm).findByRole('alert');
    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('enable-confirm')).toBeNull());
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it('while the preview is read the trigger keeps the focus, reads once however often it is pressed, and nothing can be confirmed', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker"
        onEnabled={vi.fn()}
        testId="enable"
      />,
    );
    const trigger = screen.getByTestId('enable');
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(trigger);
    expect(http.calls).toHaveLength(1);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByTestId('enable-confirm')).toBeNull();
    answer(emptyPreview());
    const confirm = await screen.findByTestId('enable-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(http.calls.map((call) => call.name)).toEqual(['preview_gate_instance_enable']);
  });

  it('J4: operationsAlreadyPresent with differs is flagged, and wouldLink shows the drift + a different confirm label', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          wouldLink: {
            gatekeeperId: 'gk-legacy',
            drift: { name: { existing: 'old-name', instance: 'new-name' } },
          },
          operationsAlreadyPresent: [
            {
              name: 'container.restart',
              existing: {
                ...governanceFields({
                  mode: 'execute',
                  blastRadius: 'medium',
                  autoApprovable: false,
                }),
                status: 'published',
              },
              announced: governanceFields({
                mode: 'execute',
                blastRadius: 'high',
                autoApprovable: false,
              }),
              differs: true,
            },
          ],
        }),
      resolve_refs: () => ({
        items: [{ id: 'gk-legacy', kind: 'gatekeeper', name: 'docker-gate (legacy)' }],
      }),
      enable_gate_instance: () => ({
        gateId: 'gate-1',
        gatekeeperId: 'gk-legacy',
        publishedOperationNames: [],
        skippedOperationNames: ['container.restart'],
        linkedExisting: true,
      }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    const wouldLink = within(confirm).getByTestId('enable-preview-would-link').textContent;
    expect(wouldLink).toContain('不新建门');
    // Legacy 371: claiming a gate the workspace connected itself says what changes for it.
    expect(wouldLink).toContain('本工作区自己接入的门');
    expect(wouldLink).toContain('不再是「自己接入」');
    expect(wouldLink).not.toContain('旧路径');
    expect(within(confirm).getByTestId('enable-preview-drift').textContent).toContain('old-name');
    expect(within(confirm).getByTestId('enable-preview-drift').textContent).toContain('new-name');
    expect(within(confirm).getByTestId('enable-preview-differs')).toBeTruthy();
    expect(within(confirm).getByTestId('confirm-button').textContent).toContain('关联并启用');
  });

  it('UX acceptance of #538: enabling while the gate’s new manifest waits for the platform says calls to those Operations will be refused until it is adopted', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          operationsToImport: [
            { name: 'stock.get', mode: 'observe', blastRadius: 'low', autoApprovable: true },
          ],
          awaitingPlatformAdoption: {
            announcedAt: '2026-10-10T04:00:00.000Z',
            operations: ['stock.get'],
          },
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="库存"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );
    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    const notice = within(confirm).getByTestId('enable-gate-1-awaiting-adoption');
    expect(notice.textContent).toContain(
      '平台管理员还没采用。现在启用的话，采用之前对 stock.get 的调用会被拒绝。',
    );
    // Not a platform admin: told who to ask, no link.
    expect(notice.textContent).toContain('请平台管理员在「集成」里采用门的新清单。');
    expect(within(confirm).queryByTestId('enable-gate-1-awaiting-adoption-adopt-link')).toBeNull();
  });

  it('J4: ambiguousCandidates blocks the confirm entirely — only the notice renders', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () => emptyPreview({ ambiguousCandidates: ['gk-a', 'gk-b'] }),
      resolve_refs: () => ({
        items: [
          { id: 'gk-a', kind: 'gatekeeper', name: 'docker-a' },
          { id: 'gk-b', kind: 'gatekeeper', name: 'docker-b' },
        ],
      }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const notice = await screen.findByTestId('enable-gate-1-ambiguous');
    expect(notice.textContent).toContain('无法确定关联哪一个');
    expect(screen.queryByTestId('enable-gate-1-confirm')).toBeNull();
    expect(http.calls.some((call) => call.name === 'enable_gate_instance')).toBe(false);
  });

  it('maps a known platform wire code on the confirmed call to its bilingual copy', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () => emptyPreview(),
      enable_gate_instance: () => {
        throw new HttpError('capability_error', 'not preset', 'connector_not_preset');
      },
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const error = await within(confirm).findByTestId('confirm-error');
    expect(error.textContent).toContain('不是平台预置模式');
  });

  it('review of #549: an instance refused for a credential in its target says only an administrator can fix it, the kernel text in 「技术细节」', async () => {
    const kernelText =
      'enable_gate_instance: target carries what looks like a credential — refused, nothing was stored.';
    const http = scriptedHttp({
      preview_gate_instance_enable: () => emptyPreview(),
      enable_gate_instance: () => {
        throw new HttpError('capability_error', kernelText, 'credentials_in_connection_params', {
          field: 'target',
        });
      },
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const error = await within(confirm).findByTestId('confirm-error');
    expect(error.querySelector('p')?.textContent).toContain('需要平台管理员在「集成」里');
    expect(error.querySelector('p')?.textContent).not.toContain('「凭证」');
    expect(within(error).getByTestId('confirm-error-detail').textContent).toBe(kernelText);
  });

  it('L4-13: a preview refused as gatekeeper_already_linked explains why and opens no confirm', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () => {
        throw new HttpError(
          'capability_error',
          'Gatekeeper gk-a … is already linked to gate instance "gate-0"',
          'gatekeeper_already_linked',
        );
      },
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Docker prod"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const notice = await screen.findByTestId('enable-gate-1-preview-error');
    expect(notice.textContent).toContain('一个门只能关联一个实例');
    expect(screen.queryByTestId('enable-gate-1-confirm')).toBeNull();
  });
  it('console G4: an announced entry with a gate-owned param is not counted as published — it is named with its params before the click', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          operationsToImport: [
            { name: 'stock.get', mode: 'observe', blastRadius: 'low', autoApprovable: true },
            {
              name: 'stock.reserve',
              mode: 'execute',
              blastRadius: 'medium',
              autoApprovable: false,
              gateOwnedParams: [
                { param: 'Authorization', location: 'header' },
                { param: 'api-version', location: 'binding' },
              ],
            },
          ],
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Stock"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    const toPublish = within(confirm).getByTestId('enable-preview-import');
    expect(toPublish.textContent).toContain('将发布 1 个');
    expect(toPublish.textContent).not.toContain('stock.reserve');
    const held = within(confirm).getByTestId('enable-preview-held');
    expect(held.textContent).toContain('1 个 Operation 不会发布');
    expect(held.textContent).toContain(
      'stock.reserve：Authorization（请求头）、api-version（调用地址已固定的查询参数）',
    );
    expect(held.textContent).toContain('与门公告对齐');
  });

  it('S11 「门确认不存在」 B-a: an announced entry declaring answers that mean “not there” is imported as a draft, not counted as published, and named with its answers', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          operationsToImport: [
            { name: 'stock.get', mode: 'observe', blastRadius: 'low', autoApprovable: true },
            {
              name: 'stock.lookup',
              mode: 'observe',
              blastRadius: 'low',
              autoApprovable: true,
              absentAnswers: { statuses: [404, 410] },
            },
          ],
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Stock"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    const toPublish = within(confirm).getByTestId('enable-preview-import');
    expect(toPublish.textContent).toContain('将发布 1 个');
    expect(toPublish.textContent).not.toContain('stock.lookup');
    const absent = within(confirm).getByTestId('enable-preview-absent');
    expect(absent.textContent).toContain('1 个 Operation 只导入为草稿，不会发布');
    expect(absent.textContent).toContain('stock.lookup：目标系统回答 404 或 410 时表示不存在');
    expect(absent.textContent).toContain('到能力目录逐个确认');
  });

  it('legacy 800: an announced entry carrying suspected credentials is imported as a draft, not counted as published, and said once even when it also declares answers that mean “not there”', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          operationsToImport: [
            { name: 'stock.get', mode: 'observe', blastRadius: 'low', autoApprovable: true },
            {
              name: 'stock.login',
              mode: 'execute',
              blastRadius: 'low',
              autoApprovable: false,
              suspectedSecretValues: 2,
            },
            {
              name: 'stock.lookup',
              mode: 'observe',
              blastRadius: 'low',
              autoApprovable: true,
              absentAnswers: { statuses: [404] },
              suspectedSecretValues: 1,
            },
            {
              name: 'stock.reserve',
              mode: 'execute',
              blastRadius: 'low',
              autoApprovable: false,
              gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
              suspectedSecretValues: 1,
            },
          ],
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Stock"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    const toPublish = within(confirm).getByTestId('enable-preview-import');
    expect(toPublish.textContent).toContain('将发布 1 个');
    expect(toPublish.textContent).not.toContain('stock.login');
    const credentials = within(confirm).getByTestId('enable-preview-credentials');
    expect(credentials.textContent).toContain('2 个 Operation 只导入为草稿，不会发布');
    expect(credentials.textContent).toContain('stock.login：2 处疑似凭据');
    expect(credentials.textContent).toContain('stock.lookup：1 处疑似凭据');
    // The kernel's order: a gate-owned param first, credentials next, "not there" last.
    expect(credentials.textContent).not.toContain('stock.reserve');
    expect(within(confirm).getByTestId('enable-preview-held').textContent).toContain(
      'stock.reserve',
    );
    expect(within(confirm).queryByTestId('enable-preview-absent')).toBeNull();
  });

  it('S11 「门确认不存在」 B-a: a gate announcing only such entries is not “no Operations yet”', async () => {
    const http = scriptedHttp({
      preview_gate_instance_enable: () =>
        emptyPreview({
          operationsToImport: [
            {
              name: 'unit.show',
              mode: 'observe',
              blastRadius: 'low',
              autoApprovable: true,
              absentAnswers: { exitCodes: [4] },
            },
          ],
        }),
    });
    render(
      <EnableGateConfirm
        http={http}
        gateId="gate-1"
        gateDisplayName="Units"
        onEnabled={vi.fn()}
        testId="enable-gate-1"
      />,
    );

    fireEvent.click(screen.getByTestId('enable-gate-1'));
    const confirm = await screen.findByTestId('enable-gate-1-confirm');
    expect(within(confirm).queryByTestId('enable-preview-import')).toBeNull();
    expect(within(confirm).queryByTestId('enable-preview-empty')).toBeNull();
    expect(within(confirm).getByTestId('enable-preview-absent').textContent).toContain(
      'unit.show：命令以退出码 4 结束时表示不存在',
    );
  });
});
