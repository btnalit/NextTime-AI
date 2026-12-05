// @vitest-environment jsdom
import type { NotificationWire } from '@nexttime/shared';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import { workspaceAs } from '../lib/trigger-fixtures.test-helpers.js';
import { useNotificationTriggerNames } from './useNotificationTriggerNames.js';
import { PermissionsProvider, usePermissions } from './usePermissions.js';

afterEach(cleanup);

const READER = '00000000-0000-4000-8000-0000000000a1';

const ITEMS: readonly NotificationWire[] = [
  {
    id: 'n-1',
    createdAt: '2026-12-04T08:00:00.000Z',
    readAt: null,
    kind: 'trigger_run_skipped',
    subject: { type: 'trigger', id: 'tr-1' },
    data: { skipReason: 'overlap' },
  } as NotificationWire,
];

function caller(getWorkspace: () => Promise<unknown>): CapabilityCaller & { names: string[] } {
  const names: string[] = [];
  return {
    names,
    call: vi.fn(async (name: string) => {
      names.push(name);
      if (name === 'get_workspace') return getWorkspace();
      if (name === 'get_trigger') return { id: 'tr-1', name: '每日巡检' };
      throw new Error(`unscripted capability ${name}`);
    }) as CapabilityCaller['call'],
  };
}

/** The session already learned `get_trigger` is refused here (a 403 elsewhere). */
function DeniedGetTrigger({ children }: { readonly children: ReactNode }) {
  const { markDenied } = usePermissions();
  useEffect(() => markDenied('get_trigger'), [markDenied]);
  return <>{children}</>;
}

describe('useNotificationTriggerNames: get_trigger only when the reader may use it (#1718 credentials)', () => {
  it('reads nothing while the role is unknown, and reads once it is', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const http = caller(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { result } = renderHook(
      () => useNotificationTriggerNames(http, SILENT_PUSH_SOURCE, ITEMS),
      { wrapper: PermissionsProvider },
    );
    await waitFor(() => expect(http.names).toContain('get_workspace'));
    expect(http.names).not.toContain('get_trigger');

    answer(workspaceAs(READER, 'member'));
    await waitFor(() => expect(result.current.get('tr-1')).toBe('每日巡检'));
    expect(http.names.filter((name) => name === 'get_trigger')).toHaveLength(1);
  });

  it('sends no get_trigger when the role could not be read and the session knows it is refused', async () => {
    const http = caller(() => Promise.reject(new Error('older kernel')));
    const { result } = renderHook(
      () => useNotificationTriggerNames(http, SILENT_PUSH_SOURCE, ITEMS),
      {
        wrapper: ({ children }) => (
          <PermissionsProvider>
            <DeniedGetTrigger>{children}</DeniedGetTrigger>
          </PermissionsProvider>
        ),
      },
    );
    await waitFor(() => expect(http.names).toContain('get_workspace'));
    // Let the failed role read settle and the effect run again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(http.names).not.toContain('get_trigger');
    expect(result.current.size).toBe(0);
  });
});
