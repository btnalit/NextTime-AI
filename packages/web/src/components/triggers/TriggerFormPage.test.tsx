// @vitest-environment jsdom
import type { TriggerDetailWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  CREATOR,
  OWNER,
  PROCEDURE_ID,
  TRIGGER_ID,
  procedureRow,
  trigger,
  triggerDetail,
  workspaceAs,
} from '../../lib/trigger-fixtures.test-helpers.js';
import { browserTimeZone } from '../../lib/triggers.js';
import { TriggerFormPage } from './TriggerFormPage.js';

afterEach(cleanup);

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

type Role = Parameters<typeof workspaceAs>[1];

function handlers(
  reader: { id: string; role: Role },
  extra: Record<string, (params: unknown) => unknown> = {},
) {
  return {
    get_workspace: () => workspaceAs(reader.id, reader.role),
    list_procedures: () => ({ items: [procedureRow()] }),
    preview_trigger_schedule: () => ({
      nextRunsAt: ['2026-12-05T01:00:00.000Z', '2026-12-06T01:00:00.000Z'],
      minIntervalMinutes: 15,
    }),
    ...extra,
  };
}

function renderForm(http: CapabilityCaller, triggerId?: string) {
  const onSaved = vi.fn();
  render(
    <PermissionsProvider>
      <TriggerFormPage http={http} triggerId={triggerId} onSaved={onSaved} />
    </PermissionsProvider>,
  );
  return onSaved;
}

const asCreator = { id: CREATOR, role: 'builder' as const };

const callsOf = (http: { calls: { name: string; params: unknown }[] }, name: string) =>
  http.calls.filter((call) => call.name === name);

describe('TriggerFormPage (S11 TR2b)', () => {
  it('新建: says what is still needed, previews the schedule, and sends the whole definition', async () => {
    const http = scriptedHttp(handlers(asCreator, { create_trigger: () => trigger() }));
    const onSaved = renderForm(http);

    const submit = (await screen.findByTestId('trigger-form-submit')) as HTMLButtonElement;
    expect(submit.textContent).toBe('建好并生效');
    expect(submit.disabled).toBe(true);
    expect(screen.getByTestId('trigger-form-missing').textContent).toContain('填写名字');

    fireEvent.change(screen.getByTestId('trigger-form-name'), { target: { value: '每日巡检' } });
    await waitFor(() =>
      expect(
        within(screen.getByTestId('trigger-form-procedure')).getByRole('option', {
          name: `${procedureRow().name} · v${procedureRow().version}`,
        }),
      ).toBeTruthy(),
    );
    fireEvent.change(screen.getByTestId('trigger-form-procedure'), {
      target: { value: PROCEDURE_ID },
    });
    // The kernel reads the schedule, once typing settles.
    expect(await screen.findAllByTestId('trigger-form-preview-time')).toHaveLength(2);
    expect(callsOf(http, 'preview_trigger_schedule').at(-1)?.params).toEqual({
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      count: 5,
    });

    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'create_trigger')[0]?.params).toEqual({
      name: '每日巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: browserTimeZone() },
      action: { kind: 'procedure', procedureId: PROCEDURE_ID },
      readOnly: false,
      budget: { maxTokens: 100000, maxSteps: 10, maxRevisions: 0, maxWallClockSeconds: 3600 },
      pauseAfterFailures: 3,
    });
  });

  it('修改 sends only what changed, with the revision it was opened at', async () => {
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: () => triggerDetail(),
        update_trigger: () => trigger({ name: '每晚巡检', revision: 2 }),
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);

    const name = (await screen.findByTestId('trigger-form-name')) as HTMLInputElement;
    expect(name.value).toBe('每日巡检');
    const submit = screen.getByTestId('trigger-form-submit');
    expect(submit.textContent).toBe('保存改动');
    // As it is: nothing to send.
    fireEvent.click(submit);
    expect(await screen.findByTestId('trigger-form-unchanged')).toBeTruthy();
    expect(callsOf(http, 'update_trigger')).toHaveLength(0);

    fireEvent.change(name, { target: { value: '每晚巡检' } });
    expect(screen.queryByTestId('trigger-form-unchanged')).toBeNull();
    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(callsOf(http, 'update_trigger')[0]?.params).toEqual({
      triggerId: TRIGGER_ID,
      revision: 1,
      name: '每晚巡检',
    });
  });

  it('a change refused because it moved on shows it as it now is and says so', async () => {
    let changed = false;
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: (): TriggerDetailWire =>
          changed ? triggerDetail({ name: '周报', revision: 2 }) : triggerDetail(),
        update_trigger: () => {
          changed = true;
          throw new HttpError('capability_error', 'revision 1 is not current', 'trigger_changed');
        },
      }),
    );
    const onSaved = renderForm(http, TRIGGER_ID);
    fireEvent.change(await screen.findByTestId('trigger-form-name'), {
      target: { value: '每晚巡检' },
    });
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    expect((await screen.findByTestId('trigger-form-stale')).textContent).toContain(
      '你的改动没有保存',
    );
    await waitFor(() =>
      expect((screen.getByTestId('trigger-form-name') as HTMLInputElement).value).toBe('周报'),
    );
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a refusal that names fields lands on them; the rest is listed above the button', async () => {
    const http = scriptedHttp(
      handlers(asCreator, {
        get_trigger: () => triggerDetail(),
        update_trigger: () => {
          throw new HttpError('capability_error', 'invalid', 'invalid_params', {
            problems: [
              'schedule.expression: this expression matches no date (like 30 February)',
              'budget: above the workspace limit',
              'something the form does not place',
            ],
          });
        },
      }),
    );
    renderForm(http, TRIGGER_ID);
    fireEvent.change(await screen.findByTestId('trigger-form-expression'), {
      target: { value: '0 9 30 2 *' },
    });
    fireEvent.click(screen.getByTestId('trigger-form-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('trigger-form-problems').textContent).toBe(
        'something the form does not place',
      ),
    );
    const expression = screen.getByTestId('trigger-form-expression');
    const describedBy = expression.getAttribute('aria-describedby') ?? '';
    const errorId = describedBy.split(' ').find((part) => part.endsWith('-error'));
    expect(errorId).toBeDefined();
    expect(document.getElementById(errorId as string)?.textContent).toBe(
      '这个表达式匹配不到任何日期（比如 2 月 30 日）',
    );
    expect(within(screen.getByTestId('trigger-form-budget')).getByRole('alert').textContent).toBe(
      'budget: above the workspace limit',
    );
    // Typing again clears what the kernel said.
    fireEvent.change(expression, { target: { value: '0 9 * * *' } });
    expect(screen.queryByTestId('trigger-form-problems')).toBeNull();
  });

  it('a member cannot make one; no one but its creator changes one', async () => {
    renderForm(scriptedHttp(handlers({ id: CREATOR, role: 'member' })));
    expect((await screen.findByTestId('trigger-form-forbidden')).textContent).toContain(
      '要有构建者或工作区所有者的角色',
    );
    cleanup();

    renderForm(
      scriptedHttp(handlers({ id: OWNER, role: 'owner' }, { get_trigger: () => triggerDetail() })),
      TRIGGER_ID,
    );
    expect((await screen.findByTestId('trigger-form-not-editable')).textContent).toContain(
      '只有它的创建人能修改它',
    );
    cleanup();

    renderForm(
      scriptedHttp(
        handlers(asCreator, {
          get_trigger: () => triggerDetail({ status: 'deleted', nextRunAt: null }),
        }),
      ),
      TRIGGER_ID,
    );
    expect((await screen.findByTestId('trigger-form-not-editable')).textContent).toContain(
      '它已经结束、删除或还在等确认',
    );
  });
});
