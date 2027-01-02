// @vitest-environment jsdom
import type { GateChangeScopeWire, GateInstanceWire } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { GateInstanceDetailPanel } from './GateInstanceDetailPanel.js';

/**
 * Legacy 1153: the compose projects a Docker gate may change, in its drawer — said when nobody has
 * set them, picked from what the gate reports, saved whole, and never the platform's own project.
 */

afterEach(cleanup);

const SCOPE: GateChangeScopeWire = {
  kind: 'compose_project',
  platform: 'nexttime-ai',
  available: ['app', 'media'],
  allowed: null,
};

function dockerGate(changeScope: GateChangeScopeWire | null): GateInstanceWire {
  return {
    gateId: 'gatekeeper-docker',
    connector: 'docker',
    displayName: 'Docker',
    transportKind: 'http',
    target: 'tcp://docker-socket-proxy-gate:2375',
    endpoint: 'http://gatekeeper-docker:8083',
    status: 'enabled',
    trust: 'byo',
    health: 'ok',
    lastSeenAt: '2026-12-21T00:00:00.000Z',
    lastCheckedAt: null,
    operationCount: 0,
    enabledWorkspaceCount: 1,
    hosted: false,
    definition: null,
    operations: [],
    changeScope,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

/** The drawer over a kernel that stores what it is sent, as the page wires it: a save's answer
 *  becomes the instance shown. `sent` is every list saved. */
function renderDrawer(
  scope: GateChangeScopeWire | null,
  update?: (allowed: readonly string[]) => GateInstanceWire,
) {
  const sent: unknown[] = [];
  const call = vi.fn(async (name: string, params?: unknown) => {
    if (name === 'list_available_gate_instances') return { items: [] };
    if (name !== 'update_gate_instance') throw new Error(`unscripted capability ${name}`);
    sent.push(params);
    const allowed = (params as { changeScopeAllowed: string[] }).changeScopeAllowed;
    return update
      ? update(allowed)
      : dockerGate({ ...(scope as GateChangeScopeWire), allowed: [...allowed] });
  });
  const http = { call } as unknown as CapabilityCaller;
  let refetched: (instance: GateInstanceWire) => void = () => undefined;
  function Drawer() {
    const [instance, setInstance] = useState(dockerGate(scope));
    refetched = setInstance;
    return (
      <GateInstanceDetailPanel
        http={http}
        instance={instance}
        onChanged={setInstance}
        onDeleted={() => undefined}
      />
    );
  }
  render(
    <PermissionsProvider>
      <Drawer />
    </PermissionsProvider>,
  );
  /** The page refetching the instance under the open drawer. */
  const refetch = (now: GateChangeScopeWire) => act(() => refetched(dockerGate(now)));
  return { sent, refetch };
}

const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: '保存可改动的项目' });
const state = () => screen.getByTestId('gate-change-scope-state').textContent;

describe('GateChangeScope (legacy 1153)', () => {
  it('a gate that reports no change scope shows neither the section nor the notice', () => {
    renderDrawer(null);
    expect(screen.queryByTestId('gate-change-scope')).toBeNull();
    expect(screen.queryByTestId('gate-instance-changes-blocked')).toBeNull();
  });

  it('never set: says every change is refused, and leads to the list', () => {
    renderDrawer(SCOPE);
    expect(screen.getByTestId('gate-instance-changes-blocked').textContent).toContain(
      '这个门现在拒绝一切改动',
    );
    fireEvent.click(screen.getByRole('button', { name: '去设置可以改动的项目' }));
    expect(document.activeElement).toBe(
      screen.getByRole('group', { name: '可以改动的 compose 项目' }),
    );
    expect(state()).toContain('没设过，一切改动都被拒');
  });

  it('picks from the projects the gate reports, says what a save would change, and saves the whole list', async () => {
    const { sent } = renderDrawer(SCOPE);
    fireEvent.click(box(/^media/));
    fireEvent.click(box(/^app/));
    expect(state()).toBe('将允许：app、media。');
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：允许改动 2 个项目。'));
    expect(sent).toEqual([{ gateId: 'gatekeeper-docker', changeScopeAllowed: ['app', 'media'] }]);
    // Set now: the notice is gone, and there is nothing left to save.
    expect(screen.queryByTestId('gate-instance-changes-blocked')).toBeNull();
    expect(saveButton().hasAttribute('disabled')).toBe(true);

    fireEvent.click(box(/^media/));
    expect(state()).toBe('将不再允许：media。');
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：允许改动 1 个项目。'));
    expect(sent[1]).toEqual({ gateId: 'gatekeeper-docker', changeScopeAllowed: ['app'] });
  });

  it('"none" is a decision too: an unset list can be saved empty, and is then no longer warned of', async () => {
    const { sent } = renderDrawer(SCOPE);
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：一个都不许改。'));
    expect(sent).toEqual([{ gateId: 'gatekeeper-docker', changeScopeAllowed: [] }]);
    expect(screen.queryByTestId('gate-instance-changes-blocked')).toBeNull();
  });

  it("the platform's own project is shown and cannot be ticked", () => {
    renderDrawer(SCOPE);
    const platform = box(/^nexttime-ai/);
    expect(platform.disabled).toBe(true);
    expect(platform.checked).toBe(false);
    expect(screen.getByTestId('gate-change-scope-platform').textContent).toContain(
      '平台自己，永远不能改动',
    );
  });

  it('keeps an allowed project that is not on the host, said as such, and drops the platform’s own from an old list', async () => {
    const { sent } = renderDrawer({ ...SCOPE, allowed: ['gone', 'nexttime-ai'] });
    expect(box(/^gone/).checked).toBe(true);
    expect(box(/^gone/).closest('label')?.textContent).toContain('主机上现在没有');
    expect(box(/^nexttime-ai/).checked).toBe(false);
    fireEvent.click(box(/^app/));
    fireEvent.click(saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ changeScopeAllowed: ['app', 'gone'] });
  });

  it('a list set elsewhere and refetched under the open drawer is what a save builds on', async () => {
    const { sent, refetch } = renderDrawer(SCOPE);
    fireEvent.click(box(/^media/));
    refetch({ ...SCOPE, allowed: ['app'] });
    expect(box(/^app/).checked).toBe(true);
    expect(box(/^media/).checked).toBe(true);
    expect(state()).toBe('将允许：media。');
    fireEvent.click(saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ changeScopeAllowed: ['app', 'media'] });
  });

  it('with no other project on the host, says when one appears', () => {
    renderDrawer({ ...SCOPE, available: [] });
    expect(screen.getByTestId('gate-change-scope-empty').textContent).toContain(
      '没有看到别的 compose 项目',
    );
  });

  it('a gate that cannot tell the platform’s project says so, whatever the list holds', () => {
    renderDrawer({ ...SCOPE, platform: null, allowed: ['app'] });
    expect(screen.getByTestId('gate-instance-changes-blocked').textContent).toContain(
      '查不到自己的容器属于哪个 compose 项目',
    );
    // Beside the list too: what is on it, and that none of it is changed now.
    expect(state()).toBe('现在：名单上有 1 个项目，但门认不出平台自己的项目，一个都不改。');
  });

  it('a refused save says why in the viewer’s language and keeps the ticks', async () => {
    renderDrawer(SCOPE, () => {
      throw new HttpError(
        'capability_error',
        '"nexttime-ai" is the platform\'s own compose project',
        'change_scope_platform_project',
      );
    });
    fireEvent.click(box(/^app/));
    fireEvent.click(saveButton());
    const error = await screen.findByTestId('gate-change-scope-error');
    expect(error.textContent).toContain('门永远不会改动它');
    expect(box(/^app/).checked).toBe(true);
  });
});
