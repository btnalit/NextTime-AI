// @vitest-environment jsdom
import type { PlatformSettingsWire, PlatformWorkspaceWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { PlatformSettingsPage } from './PlatformSettingsPage.js';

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

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <PlatformSettingsPage http={http} />
    </PermissionsProvider>,
  );
}

function settings(overrides: Partial<PlatformSettingsWire> = {}): PlatformSettingsWire {
  return {
    siteName: 'NextTime',
    announcement: 'hello',
    instanceInstructions: '',
    defaultWorkspaceId: 'ws-1',
    defaultEntryModel: null,
    defaultDailyCallLimit: 100,
    defaultMonthlyTokenBudget: null,
    defaultPlatformRole: 'user',
    passwordMinLength: 12,
    activeRuntimeImage: null,
    defaultModules: [],
    triggersEnabled: false,
    triggerMinIntervalMinutes: 15,
    triggerActiveLimitPerPerson: 5,
    triggerPromptBudget: {
      maxTokens: 200_000,
      maxSteps: 3,
      maxRevisions: 0,
      maxWallClockSeconds: 1800,
    },
    attachmentsEnabled: false,
    attachmentImagesEnabled: false,
    attachmentDocumentsEnabled: false,
    attachmentLimits: {
      maxFileBytes: 20 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024,
      maxFilesPerMessage: 5,
      maxImagesPerMessage: 4,
      maxBytesPerMessage: 40 * 1024 * 1024,
      inlineMaxChars: 8000,
    },
    attachmentRetentionDaysAfterArchive: 30,
    envAdmins: ['root'],
    version: 3,
    updatedAt: '2026-09-09T00:00:00.000Z',
    ...overrides,
  };
}

function workspace(overrides: Partial<PlatformWorkspaceWire> = {}): PlatformWorkspaceWire {
  return {
    id: 'ws-1',
    name: 'Acme',
    status: 'active',
    entryModel: null,
    allowedModels: [],
    ontologyEnforcement: 'reject',
    purpose: 'standard',
    expiresAt: null,
    disabledAt: null,
    purgeable: false,
    isDefault: true,
    memberCount: 1,
    owners: [],
    createdAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('PlatformSettingsPage', () => {
  it('seeds the form, shows the read-only environment administrators and the version', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      // S8 W1-A6: the default-workspace picker loads `list_workspaces`; these tests do not
      // assert on its options.
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    const form = await screen.findByTestId('platform-settings-form');
    expect((within(form).getByLabelText(/站点名/) as HTMLInputElement).value).toBe('NextTime');
    expect((within(form).getByLabelText(/公告/) as HTMLTextAreaElement).value).toBe('hello');
    // The default entry model moved to the 模型与供应商 page (S7-E E5) — this page only points
    // there, it no longer has an editable field for it.
    expect(within(form).getByTestId('platform-settings-default-model-hint').textContent).toContain(
      '模型与供应商',
    );
    expect(screen.getByTestId('platform-settings-env-admins').textContent).toContain('root');
    // Design page 7 §02: at the top, before the fields.
    const version = screen.getByTestId('platform-settings-version');
    expect(version.textContent).toMatch(/^版本 3 · /);
    expect(
      version.compareDocumentPosition(screen.getByLabelText(/站点名/)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('warns that the instance instructions reach every agent system prompt', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      // S8 W1-A6: the default-workspace picker loads `list_workspaces`; these tests do not
      // assert on its options.
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-settings-form');
    expect(screen.getByText(/这会附加到所有 agent 的/)).toBeTruthy();
  });

  it('saves only the changed fields and shows a success banner', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
      update_platform_settings: (params) => {
        // Partial update: nothing the reader left alone is sent.
        expect(params).toEqual({ siteName: 'NextTime Ops' });
        return settings({ siteName: 'NextTime Ops', version: 4 });
      },
    });
    renderPage(http);

    const form = await screen.findByTestId('platform-settings-form');
    fireEvent.change(within(form).getByLabelText(/站点名/), {
      target: { value: 'NextTime Ops' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    const saved = await screen.findByTestId('platform-settings-saved');
    // By 保存, where the reader is, and focused: the form was replaced by one of the saved row.
    expect(saved.textContent).toBe('已保存，版本 4');
    expect(saved.parentElement).toBe(screen.getByRole('button', { name: '保存' }).parentElement);
    expect(document.activeElement).toBe(saved);
    expect(http.calls.filter((call) => call.name === 'update_platform_settings')).toHaveLength(1);
    // Re-seeded from the saved row, so a second save sends nothing at all.
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByTestId('platform-settings-unchanged');
    expect(screen.queryByTestId('platform-settings-saved')).toBeNull();
    expect(http.calls.filter((call) => call.name === 'update_platform_settings')).toHaveLength(1);
  });

  it('「已保存」 goes as soon as something is changed again', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
      update_platform_settings: () => settings({ siteName: 'Ops', version: 4 }),
    });
    renderPage(http);
    fireEvent.change(await screen.findByLabelText(/站点名/), { target: { value: 'Ops' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByTestId('platform-settings-saved');
    fireEvent.click(screen.getByRole('checkbox', { name: '允许定时任务' }));
    expect(screen.queryByTestId('platform-settings-saved')).toBeNull();
  });

  it('clears a nullable field by emptying its box', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
      update_platform_settings: (params) => {
        expect(params).toEqual({ defaultWorkspaceId: null, defaultDailyCallLimit: null });
        return settings({ defaultWorkspaceId: null, defaultDailyCallLimit: null, version: 4 });
      },
    });
    renderPage(http);

    const form = await screen.findByTestId('platform-settings-form');
    fireEvent.change(within(form).getByLabelText(/默认工作区/), {
      target: { value: '' },
    });
    fireEvent.change(within(form).getByLabelText(/默认每日调用上限/), { target: { value: '' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    await screen.findByTestId('platform-settings-saved');
  });

  it('refuses to submit an out-of-range password minimum length', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      // S8 W1-A6: the default-workspace picker loads `list_workspaces`; these tests do not
      // assert on its options.
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    const form = await screen.findByTestId('platform-settings-form');
    fireEvent.change(within(form).getByLabelText(/密码最短长度/), { target: { value: '4' } });
    expect(within(form).getByText(/必须是 8–128 的整数/)).toBeTruthy();
    expect(within(form).getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
  });

  it('maps a kernel error code to its bilingual message', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({
        items: [workspace(), workspace({ id: 'ws-off', name: 'Old', status: 'disabled' })],
      }),
      update_platform_settings: () =>
        Promise.reject(
          new HttpError('capability_error', 'that workspace is disabled', 'workspace_disabled'),
        ),
    });
    renderPage(http);

    const form = await screen.findByTestId('platform-settings-form');
    const picker = within(form).getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() => expect(picker.options.length).toBe(3));
    fireEvent.change(picker, { target: { value: 'ws-off' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    const error = await screen.findByTestId('platform-settings-save-error');
    expect(error.textContent).toContain('该工作区已停用');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '保存' })),
    );
    await waitFor(() => expect(screen.queryByTestId('platform-settings-saved')).toBeNull());
  });

  it('default workspace: picked by name from list_workspaces, no typed-id field, a disabled one says so', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({
        items: [
          workspace(),
          workspace({ id: 'ws-2', name: 'Beta', isDefault: false }),
          workspace({ id: 'ws-off', name: 'Old', status: 'disabled', isDefault: false }),
        ],
      }),
      update_platform_settings: (params) => {
        expect(params).toEqual({ defaultWorkspaceId: 'ws-2' });
        return settings({ defaultWorkspaceId: 'ws-2', version: 4 });
      },
    });
    renderPage(http);
    const form = await screen.findByTestId('platform-settings-form');
    const picker = within(form).getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() =>
      expect([...picker.options].map((option) => option.textContent)).toEqual([
        '无',
        'Acme',
        'Beta',
        'Old（已停用）',
      ]),
    );
    expect(picker.value).toBe('ws-1');
    expect(within(form).queryByLabelText(/工作区 ID/)).toBeNull();
    fireEvent.change(picker, { target: { value: 'ws-2' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await screen.findByTestId('platform-settings-saved');
  });

  it('S11 AA3a: a trial workspace is listed as not pickable for the default', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({
        items: [
          workspace(),
          workspace({ id: 'ws-trial', name: 'Lab', purpose: 'admin_trial', isDefault: false }),
        ],
      }),
    });
    renderPage(http);
    const form = await screen.findByTestId('platform-settings-form');
    const picker = within(form).getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() =>
      expect([...picker.options].map((option) => option.textContent)).toEqual([
        '无',
        'Acme',
        'Lab（试验工作区，不能设为默认）',
      ]),
    );
    const trial = [...picker.options].find((option) => option.value === 'ws-trial');
    expect(trial?.disabled).toBe(true);
    expect([...picker.options].find((option) => option.value === 'ws-1')?.disabled).toBe(false);
  });

  it('S11 AA3a: a trial workspace already stored as the default stays shown and selected', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings({ defaultWorkspaceId: 'ws-trial' }),
      list_workspaces: () => ({
        items: [workspace({ id: 'ws-trial', name: 'Lab', purpose: 'admin_trial' })],
      }),
    });
    renderPage(http);
    const form = await screen.findByTestId('platform-settings-form');
    const picker = within(form).getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe('ws-trial'));
    expect([...picker.options].find((option) => option.value === 'ws-trial')?.disabled).toBe(false);
  });

  it('a default workspace id the list does not know (purged) is shown, kept, and not re-sent', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings({ defaultWorkspaceId: 'ws-gone' }),
      list_workspaces: () => ({ items: [workspace()] }),
      update_platform_settings: (params) => {
        expect(params).toEqual({ siteName: 'Renamed' });
        return settings({ defaultWorkspaceId: 'ws-gone', siteName: 'Renamed', version: 4 });
      },
    });
    renderPage(http);
    const form = await screen.findByTestId('platform-settings-form');
    const picker = within(form).getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() =>
      expect(picker.selectedOptions[0]?.textContent).toBe('已不存在的工作区（ws-gone）'),
    );
    expect(picker.value).toBe('ws-gone');
    fireEvent.change(within(form).getByLabelText(/站点名/), { target: { value: 'Renamed' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await screen.findByTestId('platform-settings-saved');
  });

  it('a failed workspace list read shows an error banner whose retry reloads it', async () => {
    let attempts = 0;
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('network down');
        return { items: [workspace()] };
      },
    });
    renderPage(http);
    const banner = await screen.findByTestId('platform-settings-workspaces-error');
    fireEvent.click(within(banner).getByRole('button', { name: /重试/ }));
    const picker = screen.getByLabelText(/默认工作区/) as HTMLSelectElement;
    await waitFor(() => expect(picker.selectedOptions[0]?.textContent).toBe('Acme'));
    expect(screen.queryByTestId('platform-settings-workspaces-error')).toBeNull();
  });

  describe('C-006 (TR2b): 定时任务', () => {
    it('turning scheduled tasks on warns what saving does and sends only the switch', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ triggersEnabled: true });
          return settings({ triggersEnabled: true, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const box = within(form).getByRole('checkbox', {
        name: '允许定时任务',
      }) as HTMLInputElement;
      expect(box.checked).toBe(false);
      // The hint names what off means, tied to the box for a screen reader.
      expect(box.getAttribute('aria-describedby')).toBe('ps-triggers-enabled-hint');
      expect(form.querySelector('#ps-triggers-enabled-hint')?.textContent).toContain('默认关');
      expect(within(form).queryByTestId('platform-settings-triggers-turning-on')).toBeNull();
      expect((within(form).getByLabelText(/两次运行的最短间隔/) as HTMLInputElement).value).toBe(
        '15',
      );
      expect(
        (within(form).getByLabelText(/每人同时生效的定时任务数/) as HTMLInputElement).value,
      ).toBe('5');

      fireEvent.click(box);
      const warning = within(form).getByTestId('platform-settings-triggers-turning-on');
      expect(warning.textContent).toContain('以各自创建人的名义发起目标');
      // What happens at once (UX on #1716): the ones whose time passed while off run right away.
      expect(warning.textContent).toContain('保存后马上补跑最近的一次，更早的只记为错过');
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));

      await screen.findByTestId('platform-settings-saved');
      // Re-seeded from the saved row: on, and nothing left to warn about.
      const saved = screen.getByRole('checkbox', { name: '允许定时任务' }) as HTMLInputElement;
      expect(saved.checked).toBe(true);
      expect(screen.queryByTestId('platform-settings-triggers-turning-on')).toBeNull();
    });

    it('turning them off sends false and warns nothing', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings({ triggersEnabled: true }),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ triggersEnabled: false });
          return settings({ triggersEnabled: false, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const box = within(form).getByRole('checkbox', { name: '允许定时任务' }) as HTMLInputElement;
      expect(box.checked).toBe(true);
      fireEvent.click(box);
      expect(within(form).queryByTestId('platform-settings-triggers-turning-on')).toBeNull();
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it('sends the two limits as integers, and only the ones changed', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({
            triggerMinIntervalMinutes: 60,
            triggerActiveLimitPerPerson: 10,
          });
          return settings({
            triggerMinIntervalMinutes: 60,
            triggerActiveLimitPerPerson: 10,
            version: 4,
          });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      fireEvent.change(within(form).getByLabelText(/两次运行的最短间隔/), {
        target: { value: ' 60 ' },
      });
      fireEvent.change(within(form).getByLabelText(/每人同时生效的定时任务数/), {
        target: { value: '10' },
      });
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it.each([
      ['两次运行的最短间隔', '0', '必须是 1–1440 的整数', '定时任务的最短间隔填 1–1440'],
      ['两次运行的最短间隔', '1441', '必须是 1–1440 的整数', '定时任务的最短间隔填 1–1440'],
      ['两次运行的最短间隔', '', '必须是 1–1440 的整数', '定时任务的最短间隔填 1–1440'],
      ['每人同时生效的定时任务数', '0', '必须是 1–100 的整数', '每人生效的定时任务数填 1–100'],
      ['每人同时生效的定时任务数', '101', '必须是 1–100 的整数', '每人生效的定时任务数填 1–100'],
      ['每人同时生效的定时任务数', '2.5', '必须是 1–100 的整数', '每人生效的定时任务数填 1–100'],
    ])('%s %j is refused before it is sent', async (label, value, fieldError, stillNeeded) => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      fireEvent.change(within(form).getByLabelText(new RegExp(label)), { target: { value } });
      expect(within(form).getByText(fieldError)).toBeTruthy();
      expect(within(form).getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(
        true,
      );
      expect(screen.getByTestId('platform-settings-missing').textContent).toContain(stillNeeded);
      expect(http.calls.some((call) => call.name === 'update_platform_settings')).toBe(false);
    });
  });

  describe('C-005: 对话附件', () => {
    it('turning chat files on warns what saving does and sends only the switch', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentsEnabled: true });
          return settings({ attachmentsEnabled: true, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const box = within(form).getByRole('checkbox', { name: '允许对话附件' }) as HTMLInputElement;
      expect(box.checked).toBe(false);
      expect(box.getAttribute('aria-describedby')).toBe('ps-attachments-enabled-hint');
      expect(form.querySelector('#ps-attachments-enabled-hint')?.textContent).toContain(
        '已经存下的文件照常能读',
      );
      expect(within(form).queryByTestId('platform-settings-attachments-turning-on')).toBeNull();
      expect(
        (within(form).getByLabelText(/对话归档后附件保留的天数/) as HTMLInputElement).value,
      ).toBe('30');

      fireEvent.click(box);
      const warning = within(form).getByTestId('platform-settings-attachments-turning-on');
      expect(warning.textContent).toContain('查过才给入口智能体读');
      expect(warning.textContent).toContain('附件存储配额');
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));

      await screen.findByTestId('platform-settings-saved');
      const saved = screen.getByRole('checkbox', { name: '允许对话附件' }) as HTMLInputElement;
      expect(saved.checked).toBe(true);
      expect(screen.queryByTestId('platform-settings-attachments-turning-on')).toBeNull();
    });

    it('turning them off sends false and warns nothing', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings({ attachmentsEnabled: true }),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentsEnabled: false });
          return settings({ attachmentsEnabled: false, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const box = within(form).getByRole('checkbox', { name: '允许对话附件' }) as HTMLInputElement;
      expect(box.checked).toBe(true);
      fireEvent.click(box);
      expect(within(form).queryByTestId('platform-settings-attachments-turning-on')).toBeNull();
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it('C-005 AT3: images are their own switch, greyed while chat files are off', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentsEnabled: true, attachmentImagesEnabled: true });
          return settings({ attachmentsEnabled: true, attachmentImagesEnabled: true, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const images = within(form).getByRole('checkbox', {
        name: '允许对话里的图片',
      }) as HTMLInputElement;
      expect(images.checked).toBe(false);
      expect(images.disabled).toBe(true);
      expect(images.getAttribute('aria-describedby')).toBe('ps-attachment-images-enabled-hint');
      expect(form.querySelector('#ps-attachment-images-enabled-hint')?.textContent).toContain(
        '对话附件关着时，图片也关着',
      );

      // Turning chat files on leaves images off, and lets them be turned on.
      fireEvent.click(within(form).getByRole('checkbox', { name: '允许对话附件' }));
      expect(images.checked).toBe(false);
      expect(images.disabled).toBe(false);
      expect(form.querySelector('#ps-attachment-images-enabled-hint')?.textContent).toContain(
        '与对话附件分开打开',
      );
      expect(
        within(form).queryByTestId('platform-settings-attachment-images-turning-on'),
      ).toBeNull();
      fireEvent.click(images);
      const warning = within(form).getByTestId('platform-settings-attachment-images-turning-on');
      expect(warning.textContent).toContain('不像文本文件那样查密钥和密码');
      expect(warning.textContent).toContain('标了「能看图」');
      expect(warning.textContent).toContain('只留画面');
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));

      await screen.findByTestId('platform-settings-saved');
      const saved = screen.getByRole('checkbox', { name: '允许对话里的图片' }) as HTMLInputElement;
      expect(saved.checked).toBe(true);
      expect(screen.queryByTestId('platform-settings-attachment-images-turning-on')).toBeNull();
    });

    it('turning images off alone sends only that switch; with chat files off they stay as stored', async () => {
      const http = scriptedHttp({
        get_platform_settings: () =>
          settings({ attachmentsEnabled: true, attachmentImagesEnabled: true }),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentImagesEnabled: false });
          return settings({ attachmentsEnabled: true, attachmentImagesEnabled: false, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const files = within(form).getByRole('checkbox', { name: '允许对话附件' });
      const images = within(form).getByRole('checkbox', {
        name: '允许对话里的图片',
      }) as HTMLInputElement;
      expect(images.checked).toBe(true);
      // Chat files off greys images out but does not change what is sent for them.
      fireEvent.click(files);
      expect(images.disabled).toBe(true);
      fireEvent.click(files);
      expect(images.disabled).toBe(false);
      fireEvent.click(images);
      expect(
        within(form).queryByTestId('platform-settings-attachment-images-turning-on'),
      ).toBeNull();
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it('C-005 AT4d: documents, workbooks and PDFs are one switch of their own, greyed while chat files are off', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentsEnabled: true, attachmentDocumentsEnabled: true });
          return settings({
            attachmentsEnabled: true,
            attachmentDocumentsEnabled: true,
            version: 4,
          });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const documents = within(form).getByRole('checkbox', {
        name: '允许对话里的文档、表格和 PDF 文件',
      }) as HTMLInputElement;
      expect(documents.checked).toBe(false);
      expect(documents.disabled).toBe(true);
      expect(documents.getAttribute('aria-describedby')).toBe(
        'ps-attachment-documents-enabled-hint',
      );
      expect(form.querySelector('#ps-attachment-documents-enabled-hint')?.textContent).toContain(
        '对话附件关着时，文档、表格和 PDF 也关着',
      );

      // Turning chat files on leaves them off, and lets them be turned on; images stay as they were.
      fireEvent.click(within(form).getByRole('checkbox', { name: '允许对话附件' }));
      expect(documents.checked).toBe(false);
      expect(documents.disabled).toBe(false);
      const hint = form.querySelector('#ps-attachment-documents-enabled-hint')?.textContent ?? '';
      expect(hint).toContain('与对话附件分开打开');
      expect(hint).toContain('没配解析服务');
      expect(hint).toContain('还没读的不再去读、上传半小时后记为没读成');
      expect(
        within(form).queryByTestId('platform-settings-attachment-documents-turning-on'),
      ).toBeNull();
      fireEvent.click(documents);
      const warning = within(form).getByTestId('platform-settings-attachment-documents-turning-on');
      expect(warning.textContent).toContain('.docx');
      expect(warning.textContent).toContain('.xlsx');
      expect(warning.textContent).toContain('解析服务');
      expect(warning.textContent).toContain('查密钥、密码和评测用例的内容');
      expect(warning.textContent).toContain('扫描件');
      expect(
        (
          within(form).getByRole('checkbox', {
            name: '允许对话里的图片',
          }) as HTMLInputElement
        ).checked,
      ).toBe(false);
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));

      await screen.findByTestId('platform-settings-saved');
      const saved = screen.getByRole('checkbox', {
        name: '允许对话里的文档、表格和 PDF 文件',
      }) as HTMLInputElement;
      expect(saved.checked).toBe(true);
      expect(screen.queryByTestId('platform-settings-attachment-documents-turning-on')).toBeNull();
    });

    it('turning documents off alone sends only that switch and says what happens to files not yet read', async () => {
      const http = scriptedHttp({
        get_platform_settings: () =>
          settings({ attachmentsEnabled: true, attachmentDocumentsEnabled: true }),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentDocumentsEnabled: false });
          return settings({
            attachmentsEnabled: true,
            attachmentDocumentsEnabled: false,
            version: 4,
          });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      const files = within(form).getByRole('checkbox', { name: '允许对话附件' });
      const documents = within(form).getByRole('checkbox', {
        name: '允许对话里的文档、表格和 PDF 文件',
      }) as HTMLInputElement;
      expect(documents.checked).toBe(true);
      // Chat files off greys documents out but does not change what is sent for them.
      fireEvent.click(files);
      expect(documents.disabled).toBe(true);
      fireEvent.click(files);
      expect(documents.disabled).toBe(false);
      expect(
        within(form).queryByTestId('platform-settings-attachment-documents-turning-off'),
      ).toBeNull();
      fireEvent.click(documents);
      expect(
        within(form).queryByTestId('platform-settings-attachment-documents-turning-on'),
      ).toBeNull();
      const off = within(form).getByTestId('platform-settings-attachment-documents-turning-off');
      expect(off.textContent).toContain('不再交给解析服务');
      expect(off.textContent).toContain('已经读好的照常能读');
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it('sends the days kept after archiving as an integer', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({ attachmentRetentionDaysAfterArchive: 90 });
          return settings({ attachmentRetentionDaysAfterArchive: 90, version: 4 });
        },
      });
      renderPage(http);

      const form = await screen.findByTestId('platform-settings-form');
      fireEvent.change(within(form).getByLabelText(/对话归档后附件保留的天数/), {
        target: { value: ' 90 ' },
      });
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
    });

    it.each(['0', '3651', '', '7.5'])(
      'days kept %j is refused before it is sent',
      async (value) => {
        const http = scriptedHttp({
          get_platform_settings: () => settings(),
          list_workspaces: () => ({ items: [] }),
        });
        renderPage(http);

        const form = await screen.findByTestId('platform-settings-form');
        fireEvent.change(within(form).getByLabelText(/对话归档后附件保留的天数/), {
          target: { value },
        });
        expect(within(form).getByText('必须是 1–3650 的整数')).toBeTruthy();
        expect(within(form).getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(
          true,
        );
        expect(screen.getByTestId('platform-settings-missing').textContent).toContain(
          '附件在对话归档后保留的天数填 1–3650',
        );
        expect(http.calls.some((call) => call.name === 'update_platform_settings')).toBe(false);
      },
    );
  });

  describe('TR3b: 「一段话」每次运行的预算', () => {
    it('sends the whole budget when any of it changed, the wall clock in seconds', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
        update_platform_settings: (params) => {
          expect(params).toEqual({
            triggerPromptBudget: {
              maxTokens: 200_000,
              maxSteps: 2,
              maxRevisions: 0,
              maxWallClockSeconds: 1200,
            },
          });
          return settings({ version: 4 });
        },
      });
      renderPage(http);

      await screen.findByTestId('platform-settings-form');
      expect(
        (screen.getByTestId('platform-settings-promptMaxWallClockMinutes') as HTMLInputElement)
          .value,
      ).toBe('30');
      fireEvent.change(screen.getByTestId('platform-settings-promptMaxSteps'), {
        target: { value: '2' },
      });
      fireEvent.change(screen.getByTestId('platform-settings-promptMaxWallClockMinutes'), {
        target: { value: '20' },
      });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      await screen.findByTestId('platform-settings-saved');
      expect(http.calls.filter((call) => call.name === 'update_platform_settings')).toHaveLength(1);
    });

    it('a field that is not a budget is refused before it is sent', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => settings(),
        list_workspaces: () => ({ items: [] }),
      });
      renderPage(http);

      await screen.findByTestId('platform-settings-form');
      fireEvent.change(screen.getByTestId('platform-settings-promptMaxSteps'), {
        target: { value: '0' },
      });
      const fieldset = screen.getByTestId('platform-settings-prompt-budget');
      expect(within(fieldset).getByRole('alert').textContent).toContain('步骤尝试是 1 以上的整数');
      expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByTestId('platform-settings-missing').textContent).toContain(
        '改正「一段话」每次运行的预算',
      );
      expect(http.calls.some((call) => call.name === 'update_platform_settings')).toBe(false);
    });
  });

  it('the default platform role options are words, not raw enum values', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    const form = await screen.findByTestId('platform-settings-form');
    const role = within(form).getByLabelText(/新用户默认平台角色/) as HTMLSelectElement;
    expect([...role.options].map((option) => option.textContent)).toEqual([
      '普通用户',
      '平台管理员',
    ]);
  });
});
