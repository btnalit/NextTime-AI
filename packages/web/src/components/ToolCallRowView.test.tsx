// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { PersistedToolCallRowView, ToolCallGroupView, ToolCallRowView } from './ToolCallRowView.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ToolCallRowView', () => {
  it('renders "failed" with data-tool-outcome="failed" when the row is ended with isError:true', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c1',
          name: 'bash',
          status: 'ended',
          result: { ok: false },
          isError: true,
        }}
      />,
    );
    const chip = screen.getByText('失败');
    expect(chip.getAttribute('data-tool-outcome')).toBe('failed');
  });

  it('renders "done" for an ended row without isError', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c1',
          name: 'bash',
          status: 'ended',
          result: { ok: true },
        }}
      />,
    );
    const chip = screen.getByText('完成');
    expect(chip.getAttribute('data-tool-outcome')).toBe('ok');
  });

  it('says what a gate refusal in the result means and what to do, above the raw result (review of #538, G3)', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c1',
          name: 'nexttime_request_action',
          status: 'ended',
          args: { gatekeeperId: 'gk-1', name: 'db.restart', params: {} },
          result: {
            status: 'failed',
            reason:
              'operation_definition_mismatch: operation "db.restart": the definition that was approved (0123456789ab) is not the one this gate runs (ba9876543210) — refused, nothing ran.',
          },
        }}
      />,
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.textContent).toContain('门运行的定义和批准的不一样');
    expect(note.textContent).toContain('与门公告对齐');
    // The raw result stays as the agent saw it.
    expect(screen.getByText(/is not the one this gate runs/)).toBeTruthy();
    // UX acceptance of #538: the note links to the system the call went to.
    expect(screen.getByTestId('tool-call-gate-reason-link').getAttribute('href')).toBe(
      '#/govern/systems/gk-1',
    );
  });

  // UX acceptance of #602 (P2-3): U+0000 in the call's own text is refused before any system is
  // asked, so the note names the field and does not point at the system.
  it('explains an unstorable_text refusal without linking the system the call names', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c1',
          name: 'nexttime_request_action',
          status: 'ended',
          isError: true,
          args: { gatekeeperId: 'gk-1', name: 'media.restart', params: { name: 'media\u0000-1' } },
          result:
            'unstorable_text: capability "request_action": the text at params "params.name" holds U+0000 (NUL), which cannot be stored — nothing was written; send it again without that character',
        }}
      />,
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.textContent).toMatch(/字段「params\.name」里有看不见的 U\+0000/);
    expect(screen.queryByTestId('tool-call-gate-reason-link')).toBeNull();
  });

  it('has nothing to add to a result that names no gate refusal', () => {
    render(
      <ToolCallRowView
        row={{ toolCallId: 'c1', name: 'bash', status: 'ended', result: { ok: true } }}
      />,
    );
    expect(screen.queryByTestId('tool-call-gate-reason')).toBeNull();
  });
});

describe('PersistedToolCallRowView', () => {
  it('legacy 164 ②③: an unfinished call with arguments still says it never finished; times read to the second with how long it took', () => {
    // A date of another year carries its year, so the day these calls are read on is fixed.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-10T12:00:00.000Z') });
    const argsText = '{"cmd":"ls"}';
    const { unmount } = render(
      <PersistedToolCallRowView
        dated
        record={{
          toolCallId: 'c164',
          name: 'bash',
          outcome: 'not_finished',
          args: { text: argsText, truncated: false, totalChars: argsText.length },
          result: undefined,
          redactedValues: 0,
          startedAt: '2026-09-03T09:05:07.000Z',
          endedAt: null,
        }}
      />,
    );
    expect(screen.getByTestId('tool-call-not-finished').textContent).toContain('还没有结束');
    expect(screen.getByTestId('tool-call-time').textContent).toBe('09-03 09:05:07');
    expect(screen.getByTestId('tool-call-time').title).toMatch(/09:05:07 \(UTC/);
    unmount();
    render(
      <PersistedToolCallRowView
        dated
        record={{
          toolCallId: 'c164b',
          name: 'bash',
          outcome: 'done',
          args: { text: argsText, truncated: false, totalChars: argsText.length },
          result: { text: 'ok', truncated: false, totalChars: 2 },
          redactedValues: 0,
          startedAt: '2026-09-03T09:05:07.000Z',
          endedAt: '2026-09-03T09:05:19.000Z',
        }}
      />,
    );
    expect(screen.getByTestId('tool-call-time').textContent).toBe('09-03 09:05:07 · 用时 12 秒');
    // UX P3 on #667: the hover reads both ends to the second.
    expect(screen.getByTestId('tool-call-time').title).toMatch(/09:05:07 – 09:05:19 \(UTC/);
    expect(screen.queryByTestId('tool-call-not-finished')).toBeNull();
  });

  it('legacy 224 ③: a successful result that only mentions a reason code gets no refusal note', () => {
    const text = '{"ok":true,"lines":["2026-09-03 gate_unreachable seen by the probe, recovered"]}';
    render(
      <PersistedToolCallRowView
        record={{
          toolCallId: 'c224',
          name: 'nexttime_observe_operation',
          outcome: 'done',
          result: { text, truncated: false, totalChars: text.length },
          redactedValues: 0,
          startedAt: null,
          endedAt: null,
        }}
      />,
    );
    expect(screen.queryByTestId('tool-call-gate-reason')).toBeNull();
  });

  it('legacy 779: a read whose answer lists a refused entry gets no refusal note', () => {
    const text = JSON.stringify(
      {
        id: 't779',
        status: 'completed',
        result: {
          factsRejected: [{ index: 0, linkType: 'runs_on', reason: 'unstorable_text' }],
          proposedOperationsRejected: [
            { index: 0, gatekeeperId: 'g1', reason: 'invalid_operation_name', problem: 'dot' },
          ],
        },
      },
      null,
      2,
    );
    render(
      <PersistedToolCallRowView
        record={{
          toolCallId: 'c779',
          name: 'get_task',
          outcome: 'done',
          result: { text, truncated: false, totalChars: text.length },
          redactedValues: 0,
          startedAt: null,
          endedAt: null,
        }}
      />,
    );
    expect(screen.queryByTestId('tool-call-gate-reason')).toBeNull();
    expect(document.body.textContent).not.toContain('什么也没有写入');
  });

  it('explains a request made against no definition (operation_definition_unavailable)', () => {
    render(
      <PersistedToolCallRowView
        record={{
          toolCallId: 'c2',
          name: 'nexttime_request_action',
          outcome: 'done',
          result: {
            text: '{"status":"failed","reason":"operation_definition_unavailable: \\"k.op\\" was requested while it was not published and had no draft"}',
            truncated: false,
            totalChars: 120,
          },
          redactedValues: 0,
          startedAt: null,
          endedAt: null,
        }}
      />,
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.textContent).toContain('没有批准过的定义');
    expect(note.textContent).toContain('先在能力目录发布它');
    // No arguments recorded: nothing to link to.
    expect(screen.queryByTestId('tool-call-gate-reason-link')).toBeNull();
  });

  it('links the note to the system its recorded arguments name, and to none when they were cut short', () => {
    const record = (argsText: string, truncated: boolean) => ({
      toolCallId: 'c3',
      name: 'nexttime_request_action',
      outcome: 'done' as const,
      args: { text: argsText, truncated, totalChars: argsText.length },
      result: {
        text: '{"status":"failed","reason":"operation_definition_mismatch: refused"}',
        truncated: false,
        totalChars: 70,
      },
      redactedValues: 0,
      startedAt: null,
      endedAt: null,
    });
    const { unmount } = render(
      <PersistedToolCallRowView
        record={record('{"gatekeeperId":"gk 2","name":"stock.get"}', false)}
      />,
    );
    expect(screen.getByTestId('tool-call-gate-reason-link').getAttribute('href')).toBe(
      '#/govern/systems/gk%202',
    );
    unmount();
    render(<PersistedToolCallRowView record={record('{"gatekeeperId":"gk', true)} />);
    expect(screen.getByTestId('tool-call-gate-reason')).toBeTruthy();
    expect(screen.queryByTestId('tool-call-gate-reason-link')).toBeNull();
  });

  // Legacy 287: a failed action says whether it left the platform — not sent, or outcome unknown.
  it.each([
    [
      'gate_unreachable: gatekeeper client: gate/apply not sent — could not connect to the gate (ECONNREFUSED); nothing reached it',
      '没发出：连不上门',
      '什么都没有执行',
    ],
    [
      'outcome_unknown: apply for actionRequestId \\"a1\\" has an unknown outcome',
      '结果不明',
      '不要直接重试',
    ],
  ])(
    'tells a failed action that was not sent from one whose outcome is unknown (%#)',
    (reason, title, step) => {
      render(
        <PersistedToolCallRowView
          record={{
            toolCallId: 'c287',
            name: 'nexttime_request_action',
            outcome: 'done',
            result: {
              text: `{"status":"failed","reason":"${reason}"}`,
              truncated: false,
              totalChars: 160,
            },
            redactedValues: 0,
            startedAt: null,
            endedAt: null,
          }}
        />,
      );
      const note = screen.getByTestId('tool-call-gate-reason');
      expect(note.textContent).toContain(title);
      expect(note.textContent).toContain(step);
    },
  );
});

// UX acceptance of #586: the chip, the note and the raw result say the same thing, the note's
// tone matches how much harm a misread does, and an outcome-unknown note names what to check.
describe('legacy 287: one reading of a gate action', () => {
  const persisted = (resultText: string, argsText?: string) => ({
    toolCallId: 'c287',
    name: 'docker_container_restart',
    outcome: 'done' as const,
    ...(argsText !== undefined
      ? { args: { text: argsText, truncated: false, totalChars: argsText.length } }
      : {}),
    result: { text: resultText, truncated: false, totalChars: resultText.length },
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
  });
  const failedWith = (reason: string) =>
    JSON.stringify({ id: 'ar-1', status: 'failed', reason }, null, 2);

  it('outcome unknown: a danger note naming the action, no system link, an outcome-unknown chip', () => {
    render(
      <PersistedToolCallRowView
        record={persisted(
          failedWith('outcome_unknown: apply for actionRequestId "ar-1" has an unknown outcome'),
          '{"gatekeeperId":"gk-1","name":"media"}',
        )}
      />,
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.className).toContain('notice-danger');
    expect(note.textContent).toContain('核对 docker_container_restart（name: media）是否已生效');
    expect(screen.getByTestId('tool-call-gate-reason-raw-status').textContent).toContain(
      '不表示动作没有执行',
    );
    expect(screen.queryByTestId('tool-call-gate-reason-link')).toBeNull();
    // The chip says what the note's title says.
    const chip = document.querySelector('[data-action-outcome]') as HTMLElement;
    expect(chip.textContent).toBe('结果不明');
    expect(note.textContent).toContain('结果不明');
    expect(chip.getAttribute('data-action-outcome')).toBe('outcome_unknown');
    // The tool call itself finished: the transcript's own hook is unchanged.
    expect(chip.getAttribute('data-tool-outcome')).toBe('done');
  });

  it.each([
    [
      'gate_unreachable: … not sent — could not connect to the gate (ECONNREFUSED)',
      '没发出：连不上门',
    ],
    [
      'apply_not_received: the gate holds no record of this request having run',
      '没执行：门上没有执行记录',
    ],
  ])('not sent (%#): a plain note and a did-not-run chip', (reason, title) => {
    render(
      <PersistedToolCallRowView
        record={persisted(failedWith(reason), '{"gatekeeperId":"gk-1","name":"media"}')}
      />,
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.className).toBe('notice');
    expect(note.textContent).toContain(title);
    expect(screen.getByTestId('tool-call-gate-reason-link')).toBeTruthy();
    expect(screen.getByText('没执行').getAttribute('data-action-outcome')).toBe('not_run');
  });

  it('a live row stuck in executing with no answer says the outcome is unknown and the platform is asking — in the waiting tone', () => {
    const outcome = {
      id: 'ar-2',
      status: 'executing',
      outcomeInDoubt: {
        since: '2026-10-16T07:00:00.000Z',
        reason: 'gate_connection_lost: … the request may have reached the gate',
      },
    };
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c1',
          name: 'docker_container_restart',
          status: 'ended',
          args: { name: 'media' },
          result: {
            content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
            details: outcome,
          },
        }}
      />,
    );
    // UX acceptance of #586 (P3): nothing for the reader to do yet — orange, not the final red.
    const chip = screen.getByText('结果不明·查询中');
    expect(chip.className).toContain('chip-warn');
    expect(chip.getAttribute('data-action-outcome')).toBe('in_doubt');
    const waiting = screen.getByTestId('tool-call-waiting');
    expect(waiting.className).toContain('notice-warn');
    expect(waiting.textContent).toContain('动作结果不明，平台正在向门查询');
    expect(waiting.textContent).toContain('从不重新执行');
  });

  it('an approved row held back by an earlier one says it is queued, and why', () => {
    render(
      <PersistedToolCallRowView
        record={persisted(
          JSON.stringify(
            {
              id: 'ar-3',
              status: 'approved',
              queuedBehind: { status: 'pending_approval', outcomeInDoubt: false },
            },
            null,
            2,
          ),
        )}
      />,
    );
    const chip = document.querySelector('[data-action-outcome]') as HTMLElement;
    expect(chip.textContent).toBe('排队中');
    expect(chip.getAttribute('data-action-outcome')).toBe('queued');
    const waiting = screen.getByTestId('tool-call-waiting');
    expect(waiting.className).toBe('notice');
    expect(waiting.textContent).toContain('还在等审批');
  });

  it('opens the group and counts an action whose outcome is unknown', () => {
    render(
      <ToolCallGroupView
        records={[
          persisted(JSON.stringify({ id: 'ar-1', status: 'executed' }, null, 2)),
          { ...persisted(failedWith('outcome_unknown: …')), toolCallId: 'c288' },
        ]}
      />,
    );
    const group = screen.getByTestId('tool-call-group') as HTMLDetailsElement;
    expect(group.open).toBe(true);
    expect(screen.getByTestId('tool-call-group-outcome-unknown').textContent).toBe('1 个结果不明');
    expect(screen.queryByTestId('tool-call-group-in-doubt')).toBeNull();
  });

  it('opens the group and counts an action the platform is still asking about apart, in the waiting tone', () => {
    render(
      <ToolCallGroupView
        records={[
          persisted(
            JSON.stringify(
              {
                id: 'ar-1',
                status: 'executing',
                outcomeInDoubt: { since: '2026-10-16T07:00:00.000Z', reason: null },
              },
              null,
              2,
            ),
          ),
        ]}
      />,
    );
    expect((screen.getByTestId('tool-call-group') as HTMLDetailsElement).open).toBe(true);
    const chip = screen.getByTestId('tool-call-group-in-doubt');
    expect(chip.textContent).toBe('1 个结果不明·查询中');
    expect(chip.className).toContain('text-warn');
    expect(screen.queryByTestId('tool-call-group-outcome-unknown')).toBeNull();
  });

  it('a plain tool result keeps the plain chip', () => {
    render(
      <PersistedToolCallRowView
        record={persisted(JSON.stringify({ data: { status: 'failed' } }))}
      />,
    );
    const chip = screen.getByText('完成');
    expect(chip.hasAttribute('data-action-outcome')).toBe(false);
  });
});

// UX acceptance of #586 (P3): an outcome-unknown note says which system to check — one Operation
// name can exist on two systems.
describe('legacy 287: the outcome-unknown note names the system', () => {
  const outcomeUnknown = JSON.stringify(
    { id: 'ar-9', status: 'failed', reason: 'outcome_unknown: apply for actionRequestId "ar-9"' },
    null,
    2,
  );
  const record = (name: string, argsText: string) => ({
    toolCallId: 'c9',
    name,
    outcome: 'done' as const,
    args: { text: argsText, truncated: false, totalChars: argsText.length },
    result: { text: outcomeUnknown, truncated: false, totalChars: outcomeUnknown.length },
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
  });
  const gateHttp = (role: string) => {
    const calls: { name: string; params: unknown }[] = [];
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string, params?: unknown) => {
        calls.push({ name, params });
        if (name === 'get_workspace')
          return { id: 'ws-1', name: 'Acme', caller: { id: 'p', role } };
        if (name === 'list_gatekeepers') {
          return {
            items: [
              { id: 'gk-1', name: 'docker' },
              { id: 'gk-2', name: 'nas-docker' },
            ],
            nextCursor: null,
          };
        }
        if (name === 'get_action') return { id: 'ar-9', status: 'failed', gatekeeperId: 'gk-2' };
        throw new Error(`unscripted ${name}`);
      }) as CapabilityCaller['call'],
    };
    return { http, calls };
  };

  it('from a request_action call’s own gatekeeperId argument', async () => {
    const { http, calls } = gateHttp('owner');
    render(
      <PermissionsProvider>
        <PersistedToolCallRowView
          http={http}
          record={record(
            'request_action',
            '{"gatekeeperId":"gk-1","operation":"container.restart","params":{"name":"media"}}',
          )}
        />
      </PermissionsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('tool-call-gate-reason').textContent).toContain(
        '先到系统「docker」核对 container.restart（name: media）是否已生效',
      ),
    );
    expect(calls.some((call) => call.name === 'get_action')).toBe(false);
  });

  it('from the ActionRequest a gate tool’s result names, whose arguments carry no gate', async () => {
    const { http, calls } = gateHttp('owner');
    render(
      <PermissionsProvider>
        <PersistedToolCallRowView
          http={http}
          record={record('nas_docker_container_restart', '{"name":"media"}')}
        />
      </PermissionsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('tool-call-gate-reason').textContent).toContain(
        '先到系统「nas-docker」核对 nas_docker_container_restart（name: media）是否已生效',
      ),
    );
    expect(calls).toContainEqual({ name: 'get_action', params: { actionRequestId: 'ar-9' } });
  });

  it('a reader whose role cannot open the request gets the note without a name, and no request', async () => {
    const { http, calls } = gateHttp('member');
    render(
      <PermissionsProvider>
        <PersistedToolCallRowView
          http={http}
          record={record('nas_docker_container_restart', '{"name":"media"}')}
        />
      </PermissionsProvider>,
    );
    await waitFor(() => expect(calls.some((call) => call.name === 'get_workspace')).toBe(true));
    expect(screen.getByTestId('tool-call-gate-reason').textContent).toContain(
      '先到目标系统核对 nas_docker_container_restart（name: media）是否已生效',
    );
    expect(calls.some((call) => call.name === 'get_action')).toBe(false);
  });
});

// UX acceptance of #612 (P2-4): the call names its system, so a definition mismatch says only what
// applies to that kind of gate — read off whether the system is linked to a platform gate instance.
describe('PersistedToolCallRowView: a definition mismatch on a named system', () => {
  const mismatch =
    '{"status":"failed","reason":"operation_definition_mismatch: operation \\"stock.get\\": refused, nothing ran"}';
  const record = {
    toolCallId: 'c612',
    name: 'request_action',
    outcome: 'done' as const,
    args: {
      text: '{"gatekeeperId":"gk-self","operation":"stock.get"}',
      truncated: false,
      totalChars: 50,
    },
    result: { text: mismatch, truncated: false, totalChars: mismatch.length },
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
  };
  const instancesHttp = (role: string, linkedGatekeeperId: string | null) =>
    ({
      call: vi.fn(async (name: string) => {
        if (name === 'get_workspace')
          return { id: 'ws-1', name: 'Acme', caller: { id: 'p', role } };
        if (name === 'list_available_gate_instances') {
          return {
            items:
              linkedGatekeeperId === null
                ? []
                : [{ gateId: 'gate-1', gatekeeperId: linkedGatekeeperId }],
            nextCursor: null,
          };
        }
        throw new Error(`unscripted ${name}`);
      }) as CapabilityCaller['call'],
    }) satisfies CapabilityCaller;

  it('a self-connected gate: points at re-reading the gate’s manifest, not at the platform', async () => {
    render(
      <PermissionsProvider>
        <PersistedToolCallRowView http={instancesHttp('member', null)} record={record} />
      </PermissionsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('tool-call-gate-reason').textContent).toContain(
        '这是工作区自己接入的门',
      ),
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.textContent).toContain('重新读取门的清单');
    expect(note.textContent).not.toContain('与门公告对齐');
    expect(screen.getByTestId('tool-call-gate-reason-link').getAttribute('href')).toBe(
      '#/govern/systems/gk-self',
    );
  });

  it('a platform-provided system: the platform admin adopts first, then align — no resync', async () => {
    render(
      <PermissionsProvider>
        <PersistedToolCallRowView http={instancesHttp('member', 'gk-self')} record={record} />
      </PermissionsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('tool-call-gate-reason').textContent).toContain(
        '这是平台提供的系统',
      ),
    );
    const note = screen.getByTestId('tool-call-gate-reason');
    expect(note.textContent).toContain('与门公告对齐');
    expect(note.textContent).not.toContain('重新读取门的清单');
  });
});

describe('S11 AA4e (UX P2-2 on #945): a propose_admin_proposal call links to its proposal', () => {
  const PROPOSAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const proposalText = JSON.stringify(
    { id: PROPOSAL_ID, title: 'Disk triage', status: 'proposed', segments: [] },
    null,
    2,
  );
  const record = (
    patch: Partial<Parameters<typeof PersistedToolCallRowView>[0]['record']> = {},
  ) => ({
    toolCallId: 'c-propose',
    name: 'propose_admin_proposal',
    outcome: 'done' as const,
    result: { text: proposalText, truncated: false, totalChars: proposalText.length },
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
    ...patch,
  });
  const href = `#/platform/admin-proposals/${PROPOSAL_ID}`;

  it('under the folded calls, with its title, and inside the row', () => {
    render(<ToolCallGroupView records={[record()]} />);
    const line = screen.getByTestId('tool-call-group-admin-proposal');
    expect(line.textContent).toContain('已提出管理员提案「Disk triage」');
    expect(screen.getByTestId('tool-call-group-admin-proposal-link').getAttribute('href')).toBe(
      href,
    );
    expect(screen.getByTestId('tool-call-admin-proposal-link').getAttribute('href')).toBe(href);
    // Not read as an action outcome.
    expect(
      document.querySelector('[data-action-outcome]')?.getAttribute('data-action-outcome'),
    ).toBeFalsy();
  });

  it('a live row links too', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c-live',
          name: 'propose_admin_proposal',
          status: 'ended',
          result: {
            content: [{ type: 'text', text: proposalText }],
            details: JSON.parse(proposalText),
          },
        }}
      />,
    );
    expect(screen.getByTestId('tool-call-admin-proposal-link').getAttribute('href')).toBe(href);
  });

  it('no link for a failed or unfinished call, or another tool', () => {
    render(
      <ToolCallGroupView
        records={[
          record({ toolCallId: 'c-failed', outcome: 'failed' }),
          record({ toolCallId: 'c-open', outcome: 'not_finished', result: undefined }),
          record({ toolCallId: 'c-other', name: 'agent_get_admin_proposal' }),
        ]}
      />,
    );
    expect(screen.queryByTestId('tool-call-group-admin-proposal')).toBeNull();
    expect(screen.queryByTestId('tool-call-admin-proposal-link')).toBeNull();
    cleanup();
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c-live-failed',
          name: 'propose_admin_proposal',
          status: 'ended',
          isError: true,
          result: { error: 'no proposal targets chosen' },
        }}
      />,
    );
    expect(screen.queryByTestId('tool-call-admin-proposal-link')).toBeNull();
  });
});

describe('S11 AA5b: invoke_worker links to its Task, request_connection to completing it', () => {
  const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const REQUEST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const taskText = JSON.stringify(
    { id: TASK_ID, workerRunId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', status: 'running' },
    null,
    2,
  );
  const requestText = JSON.stringify(
    {
      id: REQUEST_ID,
      status: 'requested',
      kind: 'http',
      target: 'https://tickets.example.test',
      requestedBy: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      requestedAt: '2026-11-05T10:00:00.000Z',
    },
    null,
    2,
  );
  const record = (name: string, text: string, id: string) => ({
    toolCallId: `c-${id}`,
    name,
    outcome: 'done' as const,
    result: { text, truncated: false, totalChars: text.length },
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
  });

  it('inside each folded row, and a line under the calls for each', () => {
    render(
      <ToolCallGroupView
        records={[
          record('invoke_worker', taskText, TASK_ID),
          record('request_connection', requestText, REQUEST_ID),
        ]}
      />,
    );
    expect(screen.getByTestId('tool-call-task-link').getAttribute('href')).toBe(
      `#/work/tasks/${TASK_ID}`,
    );
    expect(screen.getByTestId('tool-call-connection-request-link').getAttribute('href')).toBe(
      `#/govern/systems?complete=${REQUEST_ID}`,
    );
    // UX P3-1 on #961: the Task gets its line under the calls too, not only inside its folded row.
    const taskLine = screen.getByTestId('tool-call-group-task');
    expect(taskLine.getAttribute('data-task-id')).toBe(TASK_ID);
    expect(taskLine.textContent).toContain('智能体报告已派出一个任务。');
    expect(screen.getByTestId('tool-call-group-task-link').getAttribute('href')).toBe(
      `#/work/tasks/${TASK_ID}`,
    );
    const line = screen.getByTestId('tool-call-group-connection-request');
    expect(line.getAttribute('data-connection-request-id')).toBe(REQUEST_ID);
    expect(line.textContent).toContain('已申请接入一个 HTTP 系统，要由人录入凭证来完成连接');
    expect(screen.getByTestId('tool-call-group-connection-request-link').getAttribute('href')).toBe(
      `#/govern/systems?complete=${REQUEST_ID}`,
    );
  });

  it('a live row links from pi’s details', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c-live-task',
          name: 'invoke_worker',
          status: 'ended',
          result: { content: [{ type: 'text', text: taskText }], details: JSON.parse(taskText) },
        }}
      />,
    );
    expect(screen.getByTestId('tool-call-task-link').getAttribute('href')).toBe(
      `#/work/tasks/${TASK_ID}`,
    );
  });

  it('a preview cut short still links; the line then names no kind', () => {
    const cut = requestText.slice(0, 60);
    render(
      <ToolCallGroupView
        records={[
          {
            ...record('request_connection', cut, REQUEST_ID),
            result: { text: cut, truncated: true, totalChars: requestText.length },
          },
        ]}
      />,
    );
    const line = screen.getByTestId('tool-call-group-connection-request');
    expect(line.textContent).toContain('已申请接入一个系统');
    expect(line.textContent).not.toContain('HTTP');
  });

  it('no link for a refused request', () => {
    render(
      <ToolCallRowView
        row={{
          toolCallId: 'c-refused',
          name: 'request_connection',
          status: 'ended',
          isError: true,
          result: { error: 'connector_not_self_serve' },
        }}
      />,
    );
    expect(screen.queryByTestId('tool-call-connection-request-link')).toBeNull();
  });
});
