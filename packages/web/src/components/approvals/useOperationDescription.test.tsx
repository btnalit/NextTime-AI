// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ActionRequestRow } from '../../lib/governance.js';
import { useOperationDescription } from './useOperationDescription.js';

afterEach(cleanup);

const ROW = {
  id: 'ar-1',
  gatekeeperId: 'gk-1',
  actionKindTag: 'web.restart',
  publishedDefinition: { version: 2, requestIsCurrent: true },
} as ActionRequestRow;
const OPERATION = {
  name: 'web.restart',
  gatekeeperId: 'gk-1',
  version: 2,
  status: 'published',
  description: '停掉再启动',
};

function httpWith(operations: readonly object[]) {
  const call = vi.fn(async (_name: string, _params?: unknown) => ({ items: operations }));
  return { http: { call } as unknown as CapabilityCaller, call };
}

describe('useOperationDescription', () => {
  it('reads what the published definition says, for a request made under it', async () => {
    const { http, call } = httpWith([{ ...OPERATION, name: 'web.restart_all' }, OPERATION]);
    const { result } = renderHook(() => useOperationDescription(http, ROW));
    await waitFor(() => expect(result.current).toEqual({ version: 2, text: '停掉再启动' }));
    expect(call.mock.calls[0]?.[0]).toBe('list_operations');
    expect(call.mock.calls[0]?.[1]).toMatchObject({ gatekeeperId: 'gk-1', q: 'web.restart' });
  });

  it('asks nothing, and says nothing, for a request made under another definition', () => {
    const { http, call } = httpWith([OPERATION]);
    const old = { ...ROW, publishedDefinition: { version: 2, requestIsCurrent: false } };
    const { result } = renderHook(() => useOperationDescription(http, old as ActionRequestRow));
    expect(result.current).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('says nothing when the version published by now is a later one', async () => {
    const { http, call } = httpWith([{ ...OPERATION, version: 3, description: '另一件事' }]);
    const { result } = renderHook(() => useOperationDescription(http, ROW));
    await waitFor(() => expect(call).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toBeNull());
  });
});
