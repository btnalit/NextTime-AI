// @vitest-environment jsdom
import type { GateInstanceWire, GateLogScopeWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { GateInstanceDetailPanel } from './GateInstanceDetailPanel.js';

/**
 * Legacy 1164: the platform services whose log a Docker gate may read, in its drawer beside the
 * projects it may change — who can read a ticked one is said before anything is ticked, and a gate
 * that checks no list is never shown as one that reads nothing.
 */

afterEach(cleanup);

const ANNOUNCED = { kind: 'compose_service' as const, available: ['caddy', 'kernel', 'postgres'] };

function dockerGate(
  logScope: GateLogScopeWire | null,
  over: Partial<GateInstanceWire> = {},
): GateInstanceWire {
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
    lastSeenAt: '2027-01-01T00:00:00.000Z',
    lastCheckedAt: null,
    operationCount: 0,
    enabledWorkspaceCount: 1,
    hosted: false,
    definition: null,
    operations: [],
    changeScope: { kind: 'compose_project', platform: 'nexttime-ai', available: [], allowed: [] },
    logScope,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

/** The drawer over a kernel that stores what it is sent. `sent` is every list saved. */
function renderDrawer(first: GateInstanceWire, refuse?: Error) {
  const sent: unknown[] = [];
  const http = {
    call: async (name: string, params?: unknown) => {
      if (name === 'list_available_gate_instances') return { items: [] };
      if (name !== 'update_gate_instance') throw new Error(`unscripted capability ${name}`);
      sent.push(params);
      if (refuse) throw refuse;
      const allowed = (params as { logScopeAllowed: string[] }).logScopeAllowed;
      return { ...first, logScope: { ...(first.logScope as GateLogScopeWire), allowed } };
    },
  } as unknown as CapabilityCaller;
  function Drawer() {
    const [instance, setInstance] = useState(first);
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
  return { sent };
}

const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: '保存可读日志的服务' });
const state = () => screen.getByTestId('gate-log-scope-state').textContent;
const section = () => screen.getByTestId('gate-log-scope').textContent ?? '';

describe('GateLogScope (legacy 1164)', () => {
  it('only a gate with a change scope or a log list has the section', () => {
    renderDrawer(dockerGate(null, { changeScope: null }));
    expect(screen.queryByTestId('gate-log-scope')).toBeNull();
  });

  it('never set: says none can be read now, who could read a ticked one, and what stays visible', () => {
    renderDrawer(dockerGate({ announced: ANNOUNCED, allowed: null }));
    expect(screen.getByTestId('gate-log-scope-unset').textContent).toBe(
      '平台服务的日志现在都读不到。',
    );
    expect(section()).toContain('启用了这个门的每个工作区的成员都读得到它的日志');
    expect(section()).toContain('没勾选的，清单和详情仍看得到，日志读不到');
    expect(state()).toContain('没设过，一个都读不到');
    expect(box(/^kernel/).checked).toBe(false);
    expect(screen.queryByTestId('gate-log-scope-unchecked')).toBeNull();
  });

  it('picks from the services the gate reports, says what a save would open and close, saves the whole list', async () => {
    const { sent } = renderDrawer(dockerGate({ announced: ANNOUNCED, allowed: null }));
    fireEvent.click(box(/^kernel/));
    fireEvent.click(box(/^caddy/));
    expect(state()).toBe('日志将读得到：caddy、kernel。');
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：2 个服务的日志读得到。'));
    expect(screen.queryByTestId('gate-log-scope-unset')).toBeNull();
    fireEvent.click(box(/^caddy/));
    expect(state()).toBe('日志将读不到：caddy。');
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：1 个服务的日志读得到。'));
    // Each save names this list alone: the projects it may change are not sent along.
    expect(sent).toEqual([
      { gateId: 'gatekeeper-docker', logScopeAllowed: ['caddy', 'kernel'] },
      { gateId: 'gatekeeper-docker', logScopeAllowed: ['kernel'] },
    ]);
  });

  it('"none" is a decision too: an unset list can be saved empty, and is then no longer said to be owed', async () => {
    const { sent } = renderDrawer(dockerGate({ announced: ANNOUNCED, allowed: null }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('现在：一个都不给读。'));
    expect(sent).toEqual([{ gateId: 'gatekeeper-docker', logScopeAllowed: [] }]);
    expect(screen.queryByTestId('gate-log-scope-unset')).toBeNull();
  });

  it('keeps a named service the gate does not report now, said as such, through a save of another', async () => {
    const { sent } = renderDrawer(dockerGate({ announced: ANNOUNCED, allowed: ['old-service'] }));
    expect(box(/^old-service/).checked).toBe(true);
    expect(box(/^old-service/).closest('label')?.textContent).toContain('门现在没有报告它');
    fireEvent.click(box(/^kernel/));
    fireEvent.click(saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ logScopeAllowed: ['kernel', 'old-service'] });
  });

  it('a gate that checks no list: says every log can be read, and offers nothing to tick', () => {
    renderDrawer(dockerGate(null));
    expect(screen.getByTestId('gate-log-scope-unchecked').textContent).toContain(
      '还不按名单限制日志：启用了它的工作区，成员读得到平台每个服务的日志',
    );
    expect(section()).not.toContain('都读不到');
    expect(screen.queryByTestId('gate-log-scope-save')).toBeNull();
  });

  it('such a gate with a list from earlier: shown as not checked, and it can only be shortened', async () => {
    const { sent } = renderDrawer(dockerGate({ announced: null, allowed: ['kernel', 'postgres'] }));
    expect(screen.getByTestId('gate-log-scope-unchecked')).toBeTruthy();
    expect(section()).not.toContain('日志读不到');
    expect(box(/^kernel/).closest('label')?.textContent).toContain('还不检查它');
    expect(state()).toBe('现在：门不检查这份名单。');
    fireEvent.click(box(/^postgres/));
    expect(box(/^postgres/).checked).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ logScopeAllowed: ['kernel'] });
  });

  it('a gate that cannot tell the platform’s project reads no log at all: said at the top and beside the list', () => {
    renderDrawer(
      dockerGate(
        { announced: { ...ANNOUNCED, available: null }, allowed: ['kernel'] },
        {
          changeScope: { kind: 'compose_project', platform: null, available: [], allowed: [] },
        },
      ),
    );
    expect(screen.getByTestId('gate-instance-changes-blocked').textContent).toContain(
      '这个门现在拒绝一切改动和日志读取',
    );
    expect(state()).toBe('现在：名单上有 1 个服务，但门认不出平台自己的项目，什么日志都不给读。');
  });

  it('the line beside the list gives that reason itself where no notice stands at the top: no workspace uses the gate', () => {
    renderDrawer(
      dockerGate(
        { announced: { ...ANNOUNCED, available: null }, allowed: ['kernel'] },
        {
          status: 'disabled',
          enabledWorkspaceCount: 0,
          changeScope: {
            kind: 'compose_project',
            platform: null,
            available: [],
            allowed: ['shop'],
          },
        },
      ),
    );
    expect(screen.queryByTestId('gate-instance-changes-blocked')).toBeNull();
    expect(state()).toContain('门认不出平台自己的项目');
    expect(screen.getByTestId('gate-change-scope-state').textContent).toContain(
      '门认不出平台自己的项目',
    );
  });

  it('a save from the keyboard keeps the focus in the box, and its outcome is announced', async () => {
    renderDrawer(dockerGate({ announced: ANNOUNCED, allowed: [] }));
    fireEvent.click(box(/^kernel/));
    saveButton().focus();
    fireEvent.click(saveButton());
    const fieldset = box(/^kernel/).closest('fieldset');
    expect(document.activeElement).toBe(fieldset);
    await waitFor(() => expect(state()).toBe('现在：1 个服务的日志读得到。'));
    expect(document.activeElement).toBe(fieldset);
    expect(screen.getAllByRole('status')).toContain(screen.getByTestId('gate-log-scope-state'));
  });

  it('a refused save says why in the viewer’s language and keeps the ticks', async () => {
    renderDrawer(
      dockerGate({ announced: ANNOUNCED, allowed: [] }),
      new HttpError('capability_error', 'announces no log scope', 'log_scope_not_applicable'),
    );
    fireEvent.click(box(/^kernel/));
    fireEvent.click(saveButton());
    const error = await screen.findByTestId('gate-log-scope-error');
    expect(error.textContent).toContain('还不按名单限制日志');
    expect(box(/^kernel/).checked).toBe(true);
  });
});
