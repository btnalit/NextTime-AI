// @vitest-environment jsdom
import type { ExplainResultWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import { type AuditEntry, type AuditRecordRow, auditHref } from '../lib/audit.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import { saveAuditFilter } from '../lib/saved-audit-filters.js';
import { AuditPage } from './AuditPage.js';
import {
  comboboxOptionTexts,
  comboboxOptionValues,
  findComboboxOption,
  openCombobox,
  pickComboboxOption,
} from './kit/combobox.test-helpers.js';
import { tipOf } from './kit/info-tip.test-helpers.js';
import { ToastProvider } from './ui/Toast.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = '';
});

interface Call {
  readonly name: string;
  readonly params: unknown;
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: Call[] } {
  const calls: Call[] = [];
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

const principal = { id: 'p-1', kind: 'human', role: 'owner', displayName: 'Alice' };
const source = {
  id: 'src-1',
  kind: 'http',
  uri: 'https://example.invalid/api',
  visibility: 'workspace',
  ownerPrincipal: null,
};

function factExplain(): ExplainResultWire {
  return {
    nodeType: 'fact',
    fact: {
      id: 'fact-1',
      linkType: 'runs_on',
      sourceObjectId: 'o-container',
      targetObjectId: 'o-host',
      properties: {},
      epistemicStatus: 'observed',
      assertedByPrincipal: principal,
      verifiedByPrincipal: null,
      humanAttestations: [],
      observationId: 'obs-1',
      invalidatedAt: null,
      invalidationReason: null,
      lastObservation: { id: 'obs-1', createdAt: '2026-09-03T00:00:00.000Z', source },
    },
    activity: {
      id: 'act-1',
      kind: 'worker_result',
      status: 'completed',
      createdAt: '2026-09-03T00:00:00.000Z',
      endedAt: '2026-09-03T00:01:00.000Z',
      startedByPrincipal: principal,
      observations: [],
      metadata: { taskId: 'task-1', workerRunId: 'run-1' },
      onBehalfOfPrincipal: null,
    },
  };
}

function auditRow(overrides: Partial<AuditRecordRow> = {}): AuditRecordRow {
  return {
    id: 'audit-1',
    actorPrincipalId: 'p-1',
    action: 'action_request.approve',
    resourceType: 'action_request',
    resourceId: 'ar-1',
    payload: { reason: 'ok', apiKey: 'sk-1' },
    createdAt: '2026-09-03T00:00:00.000Z',
    ...overrides,
  };
}

const principalsPage = () => ({
  items: [
    { ...principal, createdAt: '2026-09-01T00:00:00.000Z', hasApiKey: true, disabledAt: null },
  ],
});

/** The page's state is its address. */
function renderPage(http: CapabilityCaller, entry?: AuditEntry) {
  if (entry) window.location.hash = auditHref(entry);
  return render(
    <PermissionsProvider>
      <ToastProvider>
        <AuditPage http={http} />
      </ToastProvider>
    </PermissionsProvider>,
  );
}

function stubDownload() {
  const create = vi.fn(() => 'blob:nexttime/1');
  const url = URL as unknown as Record<string, unknown>;
  url.createObjectURL = create;
  url.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  return create;
}

beforeEach(() => {
  window.location.hash = '';
});

/** Opens a row (its 「…的详情」 button) and returns what it shows. */
function openRow(row: HTMLElement): HTMLElement {
  fireEvent.click(within(row).getByTestId('audit-row-toggle'));
  const id = within(row).getByTestId('audit-row-toggle').getAttribute('aria-controls');
  return document.getElementById(id ?? '') as HTMLElement;
}

/** The tools by id are read only once 「高级」 is open. jsdom does not toggle a `<details>`. */
function openAdvanced(): void {
  const details = screen.getByTestId('audit-advanced') as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event('toggle'));
}

/** The log's own page (limit 50): the pickers' audit scans ask for 200. */
function logPages(http: { readonly calls: Call[] }): Call[] {
  return http.calls.filter(
    (c) => c.name === 'audit_query' && (c.params as { limit?: number }).limit === 50,
  );
}

/** AuditPage.test.tsx (C22; S6-A A4 / C27, console-completion-plan §5.5). */
describe('AuditPage entry points', () => {
  it('?nodeId= auto-runs explain and renders the Fact → Activity → Source chain with the WorkerRun links; Export calls export_prov{nodeId}', async () => {
    const create = stubDownload();
    const http = scriptedHttp({
      explain: () => factExplain(),
      export_prov: () => ({ format: 'prov-json', document: { prefix: {} } }),
      resolve_refs: () => ({ items: [{ id: 'task-1', kind: 'task', name: '每日对账' }] }),
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { nodeId: 'fact-1' });
    const result = await screen.findByTestId('explain-result');
    expect(http.calls.find((c) => c.name === 'explain')?.params).toEqual({ nodeId: 'fact-1' });
    expect(result.getAttribute('data-node-type')).toBe('fact');
    for (const segment of ['prov-fact', 'prov-activity', 'prov-source']) {
      expect(within(result).getByTestId(segment).getAttribute('data-present')).toBe('true');
    }
    expect(within(result).getByTestId('explain-link-task').getAttribute('data-ref-id')).toBe(
      'task-1',
    );
    // The Task by its own name, and a link to it.
    const task = await within(result).findByRole('link', { name: /每日对账/ });
    expect(task.getAttribute('href')).toBe('#/work/tasks/task-1');
    expect(within(result).getByTestId('explain-link-worker-run').getAttribute('data-ref-id')).toBe(
      'run-1',
    );
    expect(within(result).getByTestId('prov-raw')).toBeTruthy();

    fireEvent.click(screen.getByTestId('audit-export-prov'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'export_prov')?.params).toEqual({
        nodeId: 'fact-1',
      }),
    );
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('?resourceType=&resourceId= filters the log; names, load more, the export as a file, and a filter that applies as it is picked', async () => {
    const create = stubDownload();
    const http = scriptedHttp({
      audit_query: (params) =>
        (params as { cursor?: string }).cursor === undefined
          ? { items: [auditRow()], nextCursor: 'c-1' }
          : { items: [auditRow({ id: 'audit-2', action: 'action_request.complete' })] },
      get_action: () => Promise.reject(new HttpError('network', 'offline')),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { resourceType: 'action_request', resourceId: 'ar-1' });
    const row = await screen.findByTestId('audit-row');
    // Legacy 669: the reads are left out by the kernel, before paging.
    expect(logPages(http)[0]?.params).toEqual({
      filter: { resourceType: 'action_request', resourceId: 'ar-1', excludeReads: true },
      limit: 50,
    });
    await waitFor(() => expect(row.textContent).toContain('Alice'));
    // The raw record is in the opened row, secrets masked; closed, the row does not carry it.
    expect(screen.queryByTestId('audit-payload')).toBeNull();
    const detail = openRow(row);
    expect(within(detail).getByTestId('audit-payload').textContent).toContain('[redacted]');
    expect(document.body.textContent).not.toContain('sk-1');
    expect(within(detail).getByTestId('audit-row-open').getAttribute('href')).toBe(
      '#/work/approvals/ar-1',
    );
    // The list is already this object's: the row offers no link to narrow it to that.
    expect(within(detail).queryByTestId('audit-row-only')).toBeNull();
    expect((screen.getByTestId('audit-actor-select') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('对象') as HTMLSelectElement).value).toBe('action_request');

    const loadMore = screen.getByRole('button', { name: /加载更多/ });
    loadMore.focus();
    fireEvent.click(loadMore);
    await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(2));
    // That was the last page: the button is gone, and focus stays beside where it was.
    expect(document.activeElement).toBe(screen.getByTestId('audit-count'));
    expect(logPages(http)[1]?.params).toMatchObject({ cursor: 'c-1' });

    fireEvent.click(screen.getByTestId('audit-export'));
    const dialog = await screen.findByTestId('audit-export-dialog');
    expect(within(dialog).getByTestId('audit-export-note').textContent).toContain('不会记入审计');
    expect(dialog.textContent).toContain('全部 2 条');
    fireEvent.click(within(dialog).getByLabelText(/JSON/));
    fireEvent.click(within(dialog).getByTestId('audit-export-save'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(http.calls.filter((c) => c.name === 'export_prov')).toHaveLength(0);
    // Legacy 669 (#501 P3-2): the file says whether the reads were in it.
    const exported = JSON.parse(
      await ((create.mock.calls[0] as unknown[] | undefined)?.[0] as Blob).text(),
    ) as { readsShown: boolean; count: number };
    expect(exported).toMatchObject({ readsShown: false, truncated: false, count: 2 });

    // A picked filter asks again at once, and is in the address.
    fireEvent.change(screen.getByTestId('audit-actor-select'), { target: { value: 'p-1' } });
    await waitFor(() =>
      expect(logPages(http).at(-1)?.params).toEqual({
        filter: {
          actorPrincipalId: 'p-1',
          resourceType: 'action_request',
          resourceId: 'ar-1',
          excludeReads: true,
        },
        limit: 50,
      }),
    );
    expect(window.location.hash).toContain('actorPrincipalId=p-1');
  });

  it('an open row of a request says how it was decided and carried out, and leads to its provenance and history', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'owner' } }),
      audit_query: () => ({ items: [auditRow()] }),
      get_action: () => ({
        id: 'ar-1',
        status: 'executed',
        gatekeeperId: 'gk-1',
        actionKindTag: 'docker.container_restart',
        resourceScope: 'web-1',
        blastRadius: 'high',
        awaitDecision: true,
        params: {},
        onBehalfOf: 'p-1',
        actorRuntime: 'worker',
        policyDecision: 'require_approval',
        requestedAt: '2026-09-03T00:00:00.000Z',
        executedAt: '2026-09-03T00:02:00.000Z',
        parentWorkerRunId: 'run-1',
        approvalDecisionId: 'dec-1',
        decidedBy: 'p-1',
        decidedAt: '2026-09-03T00:01:00.000Z',
        decisionReason: 'change window',
      }),
      explain: () => factExplain(),
      reconstruct: () => ({ object: null, facts: [], auditRecords: [auditRow()] }),
      resolve_refs: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { action: 'action_request.approve' });
    const detail = openRow(await screen.findByTestId('audit-row'));
    const facts = await within(detail).findByTestId('audit-request-facts');
    expect(facts.textContent).toContain('change window');
    expect(facts.textContent).toContain('已执行');
    const [explainLink, historyLink] = [
      within(detail).getByTestId('audit-row-explain'),
      within(detail).getByTestId('audit-row-history'),
    ];
    // Over the same filtered list, so closing the drawer is back where the reader was.
    expect(explainLink.getAttribute('href')).toBe(
      auditHref({ action: 'action_request.approve', nodeId: 'dec-1' }),
    );

    window.location.hash = historyLink.getAttribute('href') as string;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByTestId('reconstruct-records');
    expect(http.calls.find((c) => c.name === 'reconstruct')?.params).toEqual({ entityId: 'ar-1' });
    fireEvent.click(
      within(screen.getByTestId('audit-history')).getByRole('button', { name: '关闭' }),
    );
    await waitFor(() => expect(screen.queryByTestId('audit-history')).toBeNull());
    expect(window.location.hash).toBe(auditHref({ action: 'action_request.approve' }));
  });

  it('typing in 动作 and pressing Enter takes a real action; only a whole name is offered as typed', async () => {
    const http = scriptedHttp({
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    const box = await screen.findByLabelText('动作');
    openCombobox(box);
    fireEvent.change(box, { target: { value: 'set_prin' } });
    fireEvent.change(box, { target: { value: 'set_princ' } });
    // It could be a whole name, so it is offered, after what it finds.
    await waitFor(() => expect(comboboxOptionValues(box).at(-1)).toBe('set_princ'));
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() =>
      expect(window.location.hash).toBe(auditHref({ action: 'set_principal_role' })),
    );
    fireEvent.change(box, { target: { value: '角色' } });
    await waitFor(() => expect(comboboxOptionValues(box)).toContain('set_principal_role'));
    expect(comboboxOptionValues(box)).not.toContain('角色');
  });

  it('an object without a name shows its short id; one named by a key shows the key', async () => {
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({
            id: 'a-1',
            action: 'goal_run.pause',
            resourceType: 'goal_run',
            resourceId: '0f8c3706-1111-4222-8333-444455556666',
            payload: { resultingStatus: 'paused' },
          }),
          auditRow({
            id: 'a-2',
            action: 'publish_operation',
            resourceType: 'operation',
            resourceId: null,
            payload: { resourceRef: 'gk-1:container_restart' },
          }),
        ],
      }),
      resolve_refs: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    const objects = await screen.findAllByTestId('audit-object');
    expect(objects.map((object) => object.textContent)).toEqual([
      '目标0f8c3706',
      'Operationcontainer_restart',
    ]);
    expect(screen.getAllByTestId('audit-row')[0]?.textContent).toContain('已暂停');
  });

  it('an object’s history says what came of each act, leaves the reads out until asked, and says where it stops', async () => {
    const reads = Array.from({ length: 998 }, (_, i) =>
      auditRow({ id: `r-${i}`, action: 'get_action', payload: {} }),
    );
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'owner' } }),
      audit_query: () => ({ items: [auditRow()] }),
      reconstruct: () => ({
        object: null,
        facts: [],
        auditRecords: [
          auditRow({
            id: 'h-1',
            action: 'approve_action',
            payload: { outcome: 'refused', refusal: { code: 'forbidden', status: 403 } },
          }),
          auditRow({ id: 'h-2', payload: { resultingStatus: 'approved' } }),
          ...reads,
        ],
      }),
      resolve_refs: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { historyOf: 'ar-1' });
    const records = await screen.findByTestId('reconstruct-records');
    const lines = within(records).getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0]?.textContent).toContain('被拦下');
    expect(lines[1]?.textContent).toContain('已批准');
    expect(screen.getByTestId('reconstruct-capped').textContent).toContain('1000');
    fireEvent.click(screen.getByLabelText('显示读操作（998 条）'));
    expect(within(screen.getByTestId('reconstruct-records')).getAllByRole('listitem')).toHaveLength(
      1000,
    );
  });

  it('a history of nothing but reads says nothing changed it only when it holds every record', async () => {
    const open = async (count: number) => {
      const http = scriptedHttp({
        audit_query: () => ({ items: [auditRow()] }),
        reconstruct: () => ({
          object: null,
          facts: [],
          auditRecords: Array.from({ length: count }, (_, i) =>
            auditRow({ id: `r-${i}`, action: 'get_action', payload: {} }),
          ),
        }),
        resolve_refs: () => ({ items: [] }),
        list_principals: principalsPage,
        list_gatekeepers: () => ({ items: [] }),
      });
      renderPage(http, { historyOf: 'ar-1' });
      const text = (await screen.findByTestId('reconstruct-empty')).textContent;
      cleanup();
      return text;
    };
    expect(await open(3)).toBe('没有改动过它的记录，只有读操作。');
    expect(await open(1000)).toBe('这 1000 条里都是读操作。');
  });

  it('a drawer a link opened over filters keeps them for the next node, and leaves focus on the list', async () => {
    const http = scriptedHttp({
      audit_query: () => ({ items: [auditRow()] }),
      explain: () => factExplain(),
      resolve_refs: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { action: 'action_request.approve', nodeId: 'fact-1' });
    const chain = await screen.findByTestId('explain-chain');
    const hrefs = within(chain)
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'));
    expect(hrefs).toContain(auditHref({ action: 'action_request.approve', nodeId: 'act-1' }));
    fireEvent.click(
      within(screen.getByTestId('audit-provenance')).getByRole('button', { name: '关闭' }),
    );
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('audit-log')));
  });

  it('「只看这个对象的记录」 leaves focus on the narrowed list', async () => {
    const row = auditRow({ action: 'revoke_grant', resourceType: 'capability_grant' });
    const http = scriptedHttp({
      audit_query: () => ({ items: [row] }),
      resolve_refs: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    const link = within(openRow(await screen.findByTestId('audit-row'))).getByTestId(
      'audit-row-only',
    );
    link.focus();
    window.location.hash = link.getAttribute('href') as string;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('audit-log')));
  });

  it('a thirteenth set of filters says which one it takes the place of, before it is saved', async () => {
    window.localStorage.clear();
    for (let i = 1; i <= 12; i++) saveAuditFilter('p-1', `set ${i}`, { action: `a.${i}` });
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'owner' } }),
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { actingThrough: 'person' });
    fireEvent.click(await screen.findByTestId('audit-save-filter'));
    const dialog = await screen.findByTestId('audit-save-filter-dialog');
    expect(dialog.textContent).toContain('最早的「set 1」会被删掉');
    // One of the same name takes that one's place and no other.
    fireEvent.change(within(dialog).getByLabelText('名字'), { target: { value: 'set 5' } });
    expect(dialog.textContent).not.toContain('set 1');
  });

  it('a set of filters can be kept under a name, for this account in this browser, and removed', async () => {
    window.localStorage.clear();
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'owner' } }),
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { actingThrough: 'person' });
    fireEvent.click(await screen.findByTestId('audit-save-filter'));
    const dialog = await screen.findByTestId('audit-save-filter-dialog');
    expect(dialog.textContent).toContain('只存在这个浏览器里');
    fireEvent.change(within(dialog).getByLabelText('名字'), { target: { value: '本人做的' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    const link = await screen.findByRole('link', { name: '本人做的' });
    expect(link.getAttribute('href')).toBe(auditHref({ actingThrough: 'person' }));
    expect(link.getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '删除保存的筛选「本人做的」' }));
    expect(screen.queryByTestId('audit-saved')).toBeNull();
  });

  it('?resourceType=__proto__ in the URL renders the page instead of crashing it', async () => {
    window.history.replaceState(null, '', '#/govern/audit?resourceType=__proto__');
    const http = scriptedHttp({
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    expect(await screen.findByTestId('audit-row')).toBeTruthy();
    window.history.replaceState(null, '', '#/');
  });

  // Legacy 729 (#1193 UX P3): someone added back after a removal has two memberships of one name.
  it('the actor picker lists active members first and the disabled ones in their own group at the bottom', async () => {
    const row = (id: string, displayName: string, disabledAt: string | null) => ({
      id,
      kind: 'human',
      role: 'member',
      displayName,
      createdAt: '2026-09-01T00:00:00.000Z',
      hasApiKey: false,
      disabledAt,
    });
    const http = scriptedHttp({
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: () => ({
        items: [
          row('p-old-bob', 'Bob', '2026-09-02T00:00:00.000Z'),
          {
            ...principal,
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
            disabledAt: null,
          },
          row('p-new-bob', 'Bob', null),
        ],
      }),
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    const select = (await screen.findByTestId('audit-actor-select')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));
    const top = [...select.children]
      .filter((child) => child.tagName === 'OPTION')
      .map((option) => (option as HTMLOptionElement).value);
    expect(top).toEqual(['', 'p-1', 'p-new-bob']);
    const group = screen.getByTestId('audit-actor-disabled') as HTMLOptGroupElement;
    expect(group.label).toBe('已移出和停用的（含之前的成员资格）');
    expect([...group.querySelectorAll('option')].map((option) => option.value)).toEqual([
      'p-old-bob',
    ]);
  });

  it('#541 acceptance: an auditor opening an approval is told who may open it — no get_action, no dead link', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-a', role: 'auditor' } }),
      list_principals: () => {
        throw new HttpError('capability_error', 'no', 'forbidden');
      },
      list_gatekeepers: () => ({ items: [] }),
      audit_query: () => ({
        items: [
          auditRow({ action: 'approve', resourceType: 'action_request', resourceId: 'ar-1' }),
        ],
      }),
      resolve_refs: () => ({ items: [] }),
      list_decisions: () => ({ items: [] }),
      query_decisions: () => ({ items: [] }),
    });
    renderPage(http, { actionRequestId: 'ar-1' });
    const notice = await screen.findByTestId('approval-context-unavailable');
    expect(notice.textContent).toContain('操作员和工作区所有者');
    const detail = openRow(await screen.findByTestId('audit-row'));
    expect(within(detail).getByTestId('audit-request-not-readable')).toBeTruthy();
    expect(within(detail).queryByTestId('audit-row-open')).toBeNull();
    expect(http.calls.some((c) => c.name === 'get_action')).toBe(false);
  });

  it.each([
    ['failed', 'refused', '失败类别', 'gate refused\nline two'],
    ['withdrawn', null, '结果', null],
  ] as const)(
    'legacy 328 / 329: a %s request reads its outcome in the approval context, with the recorded reason',
    async (status, failureKind, label, reason) => {
      const http = scriptedHttp({
        get_action: () => ({
          id: 'ar-1',
          status,
          gatekeeperId: 'gk-1',
          actionKindTag: 'docker.container_restart',
          resourceScope: 'web-1',
          blastRadius: 'medium',
          awaitDecision: false,
          params: {},
          onBehalfOf: 'p-1',
          actorRuntime: 'worker',
          policyDecision: 'require_approval',
          requestedAt: '2026-09-03T00:00:00.000Z',
          parentWorkerRunId: null,
          approvalDecisionId: null,
          failureKind,
          // A withdrawn row never carries one; the console would not show it if it did.
          failureReason: reason ?? 'never shown',
        }),
        audit_query: () => ({ items: [auditRow()] }),
        list_principals: principalsPage,
        list_gatekeepers: () => ({ items: [] }),
      });
      renderPage(http, { actionRequestId: 'ar-1' });
      const failure = await screen.findByTestId('approval-context-failure');
      expect(failure.previousElementSibling?.textContent).toBe(label);
      // What it means and what to do about it is written out, not left to a hover (legacy 1143).
      expect(screen.getByTestId('approval-context-failure-message').textContent).toMatch(/。$/);
      const shown = screen.queryByTestId('approval-context-failure-reason');
      if (reason === null) {
        expect(failure.firstChild?.textContent).toBe('什么都没执行，不需要处理');
        expect(shown).toBeNull();
      } else {
        expect(shown?.textContent).toBe(reason);
      }
    },
  );

  it('?actionRequestId= shows the approval context, leads to its decision’s provenance and filters the audit log on the request', async () => {
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        status: 'executed',
        gatekeeperId: 'gk-1',
        actionKindTag: 'docker.container_restart',
        resourceScope: 'web-1',
        blastRadius: 'high',
        awaitDecision: true,
        params: {},
        onBehalfOf: 'p-1',
        actorRuntime: 'worker',
        policyDecision: 'require_approval',
        requestedAt: '2026-09-03T00:00:00.000Z',
        executedAt: '2026-09-03T00:02:00.000Z',
        parentWorkerRunId: 'run-1',
        approvalDecisionId: 'dec-1',
        decidedBy: 'p-1',
        decidedAt: '2026-09-03T00:01:00.000Z',
        decisionReason: 'change window',
      }),
      explain: () => ({
        nodeType: 'decision',
        decision: {
          id: 'dec-1',
          status: 'approved',
          summary: 'approve action_request ar-1',
          decidedByPrincipal: principal,
          source: null,
        },
        activity: {
          id: 'act-9',
          kind: 'governance.approval_decision',
          status: 'completed',
          createdAt: '2026-09-03T00:01:00.000Z',
          endedAt: '2026-09-03T00:01:00.000Z',
          startedByPrincipal: principal,
          observations: [],
          metadata: { actionRequestId: 'ar-1', event: 'approve' },
          onBehalfOfPrincipal: null,
        },
      }),
      audit_query: () => ({ items: [auditRow()] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({
        items: [{ id: 'gk-1', name: 'docker-prod', kind: 'http', status: 'active' }],
      }),
    });
    renderPage(http, { actionRequestId: 'ar-1' });
    const card = await screen.findByTestId('approval-context-card');
    expect(card.getAttribute('data-blast-radius')).toBe('high');
    expect(within(card).queryByTestId('approval-approve')).toBeNull();
    await waitFor(() => expect(card.textContent).toContain('docker-prod'));
    expect(within(card).getByTestId('approval-context-decided-by').textContent).toContain('Alice');
    expect(card.textContent).toContain('change window');
    // #541 review R3: the policy decision reads as its label — and (legacy sweep, console batch,
    // 2026-10-16) the raw value is no longer kept as a tooltip.
    expect(within(card).getByTestId('approval-policy').textContent).toBe('策略要求人工审批');
    expect(within(card).getByTestId('approval-policy').querySelector('[title]')).toBeNull();
    expect(within(card).getByTestId('approval-open-page').getAttribute('href')).toBe(
      '#/work/approvals/ar-1',
    );

    expect(http.calls.some((c) => c.name === 'explain')).toBe(false);
    fireEvent.click(screen.getByTestId('approval-context-explain'));
    const result = await screen.findByTestId('explain-result');
    expect(http.calls.find((c) => c.name === 'explain')?.params).toEqual({ nodeId: 'dec-1' });
    // Legacy sweep (console batch, 2026-10-16): the Decision status reads as a label.
    expect(within(result).getByTestId('explain-decision-status').textContent).toBe('已批准');
    expect(within(result).getByTestId('explain-decision').textContent).not.toContain('approved');
    expect(
      within(result).getByTestId('explain-link-action-request').getAttribute('data-ref-id'),
    ).toBe('ar-1');
    expect(
      http.calls.find(
        (c) => c.name === 'audit_query' && (c.params as { limit?: number }).limit === 50,
      )?.params,
    ).toEqual({
      filter: { resourceType: 'action_request', resourceId: 'ar-1', excludeReads: true },
      limit: 50,
    });
    await screen.findByTestId('audit-row');
  });

  it('legacy 666: every row says what its act came through, and 经由 filters the stream by it from a list', async () => {
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({ id: 'a-person', actingThrough: 'person' }),
          auditRow({ id: 'a-worker', actingThrough: 'worker_handle' }),
          auditRow({ id: 'a-old', actingThrough: null }),
        ],
      }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('audit-row');
    const through = (row: HTMLElement) =>
      within(row).getByTestId('audit-acting-through').getAttribute('data-acting-through');
    expect(rows.map(through)).toEqual(['person', 'worker_handle', 'unrecorded']);
    expect(within(rows[0] as HTMLElement).getByTestId('audit-acting-through').textContent).toBe(
      '本人',
    );
    expect(within(rows[2] as HTMLElement).getByTestId('audit-acting-through').textContent).toBe(
      '未记录',
    );

    const select = screen.getByLabelText('经由') as HTMLSelectElement;
    expect(select.tagName).toBe('SELECT');
    expect([...select.options].map((option) => option.textContent)).toEqual([
      '全部',
      '本人',
      '管理员智能体',
      '入口智能体',
      'Worker',
      '服务账号',
      '成员的 MCP 会话',
      '平台后台任务',
      '定时任务',
    ]);
    fireEvent.change(select, { target: { value: 'entry_agent' } });
    await waitFor(() =>
      expect(logPages(http).at(-1)?.params).toEqual({
        filter: { actingThrough: 'entry_agent', excludeReads: true },
        limit: 50,
      }),
    );
    // The narrowed list says which rows it can hold: none of the unrecorded ones.
    expect(screen.getByTestId('audit-acting-through-note').textContent).toContain(
      '早于平台开始记录的行不在其中',
    );
  });

  it('legacy 669 (#501 P3-1): applying a read by name shows the reads, as a deep link to one does', async () => {
    const http = scriptedHttp({
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('audit-empty');
    const toggle = screen.getByLabelText('显示读操作') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    const pages = () =>
      http.calls.filter(
        (c) => c.name === 'audit_query' && (c.params as { limit?: number }).limit === 50,
      );

    // A write by name: the reads stay out.
    await pickComboboxOption(screen.getByLabelText('动作'), 'assert_fact');
    await waitFor(() =>
      expect(pages().at(-1)?.params).toEqual({
        filter: { action: 'assert_fact', excludeReads: true },
        limit: 50,
      }),
    );
    expect(toggle.checked).toBe(false);

    // A read by name: asked for with the reads, the toggle says so.
    await pickComboboxOption(screen.getByLabelText('动作'), 'list_grants');
    await waitFor(() =>
      expect(pages().at(-1)?.params).toEqual({ filter: { action: 'list_grants' }, limit: 50 }),
    );
    expect(toggle.checked).toBe(true);
  });

  it('legacy 669: the reads are left out by the kernel; with none left the empty state offers them, and "Show reads" asks again', async () => {
    // The kernel's part: `excludeReads` leaves the one row, a read, out.
    const http = scriptedHttp({
      audit_query: (params) =>
        (params as { filter?: { excludeReads?: boolean } }).filter?.excludeReads === true
          ? { items: [] }
          : { items: [auditRow({ id: 'audit-read', action: 'list_grants' })] },
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);

    const empty = await screen.findByTestId('audit-empty');
    // The audit log's own page (limit 50) — the id pickers' audit scans ask for 200.
    const pages = () =>
      http.calls.filter(
        (c) => c.name === 'audit_query' && (c.params as { limit?: number }).limit === 50,
      );
    expect(pages()[0]?.params).toEqual({
      filter: { excludeReads: true },
      limit: 50,
    });
    expect(empty.textContent).toMatch(/读操作默认不列出/);
    expect(screen.queryByTestId('audit-list')).toBeNull();
    expect(screen.queryByTestId('audit-row')).toBeNull();

    fireEvent.click(within(empty).getByRole('button', { name: /显示读操作|Show reads/ }));
    await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(1));
    expect(pages().at(-1)?.params).toEqual({ limit: 50 });
    expect(screen.queryByTestId('audit-empty')).toBeNull();
    // Legacy 479 (same class): the button went away; focus is on the toggle that now says so.
    const toggle = screen.getByLabelText('显示读操作') as HTMLInputElement;
    expect(document.activeElement).toBe(toggle);
    expect(toggle?.checked).toBe(true);
  });

  it('legacy 731: a call that changed nothing says 未改变; the change itself and a refusal do not', async () => {
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({ id: 'audit-changed', action: 'disable_principal' }),
          auditRow({
            id: 'audit-unchanged',
            action: 'set_principal_role',
            payload: { unchanged: true },
          }),
          auditRow({
            id: 'audit-refused',
            action: 'rotate_api_key',
            payload: { outcome: 'refused', unchanged: true, refusal: { code: 'conflict' } },
          }),
        ],
      }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);

    const list = await screen.findByTestId('audit-list');
    const rows = within(list).getAllByTestId('audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((row) => row.dataset.action === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    expect(within(rowOf('disable_principal')).queryByTestId('audit-unchanged')).toBeNull();
    const unchanged = within(rowOf('set_principal_role')).getByTestId('audit-unchanged');
    expect(unchanged.textContent).toBe('未改变');
    expect(tipOf(unchanged)).toContain('什么也没有写');
    const refused = rowOf('rotate_api_key');
    expect(within(refused).getByTestId('audit-refused')).toBeTruthy();
    expect(within(refused).queryByTestId('audit-unchanged')).toBeNull();
  });

  it('legacy 1089: the second row of a call that failed after its commit says 提交后失败 and its code, never 被拦下', async () => {
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({
            id: 'audit-after',
            action: 'refresh_operation_governance',
            payload: {
              afterCommit: true,
              outcome: 'failed',
              failure: { code: 'manifest_changed', status: 409 },
            },
          }),
          auditRow({ id: 'audit-call', action: 'disable_principal', payload: {} }),
        ],
      }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);

    const list = await screen.findByTestId('audit-list');
    const rows = within(list).getAllByTestId('audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((row) => row.dataset.action === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    const after = rowOf('refresh_operation_governance');
    const chip = within(after).getByTestId('audit-failed-after-commit');
    expect(chip.textContent).toBe('提交后失败');
    expect(tipOf(chip)).toContain('已经提交的改动保留');
    expect(within(after).getByTestId('audit-failed-after-commit-code').textContent).toBe(
      'manifest_changed',
    );
    expect(within(after).queryByTestId('audit-refused')).toBeNull();
    expect(
      within(rowOf('disable_principal')).queryByTestId('audit-failed-after-commit'),
    ).toBeNull();
  });

  it('legacy 740: a row a migration wrote says 升级时写入 and names the migration, not the member it recorded', async () => {
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({ id: 'audit-person', action: 'disable_principal', payload: {} }),
          auditRow({
            id: 'audit-migration',
            action: 'principal.disabled_api_key_cleared',
            resourceType: 'principal',
            resourceId: 'p-1',
            payload: { by: 'migration core/0059_disabled_principal_no_api_key', reason: 'r' },
          }),
          auditRow({
            id: 'audit-other-by',
            action: 'set_principal_role',
            payload: { by: 'the host operator' },
          }),
          // #1220 review P3-1: governance 0020 records the rule's writer, the row being about the policy.
          auditRow({
            id: 'audit-migration-policy',
            action: 'policy.auto_approve_definition_unproven',
            resourceType: 'policy',
            resourceId: 'pol-1',
            payload: {
              by: 'migration governance/0020_auto_approve_definition',
              definitionId: 'wd-1',
            },
          }),
        ],
      }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);

    const list = await screen.findByTestId('audit-list');
    const rows = within(list).getAllByTestId('audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((row) => row.dataset.action === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    const migration = rowOf('principal.disabled_api_key_cleared');
    expect(within(migration).getByTestId('audit-by-migration').textContent).toBe('升级时写入');
    expect(tipOf(within(migration).getByTestId('audit-by-migration'))).toContain(
      '不是哪位成员的操作',
    );
    expect(within(migration).getByTestId('audit-by-migration-source').textContent).toBe(
      'core/0059_disabled_principal_no_api_key',
    );
    expect(within(migration).queryByTestId('audit-acting-through')).toBeNull();
    // The member it acted on is still there, as what the row is about — not as its actor — and by
    // name (UX acceptance of #1220, P2).
    expect(within(migration).getByTestId('audit-object').textContent).toBe(
      `账号${principal.displayName}`,
    );
    // It acted on that member, so no 「记在 …」 repeats them.
    expect(within(migration).queryByTestId('audit-by-migration-recorded-under')).toBeNull();

    // A row about something else keeps whose rule it was, as 「记在 [member]」 — not as its actor.
    const policyRow = rowOf('policy.auto_approve_definition_unproven');
    // UX acceptance of #1220 (P3): governance 0020's rows read by their label, not the action name.
    expect(policyRow.textContent).toContain('自动批准规则已暂停');
    expect(within(policyRow).getByTestId('audit-by-migration').textContent).toBe('升级时写入');
    expect(within(policyRow).queryByTestId('audit-acting-through')).toBeNull();
    expect(
      within(policyRow).getByTestId('audit-by-migration-recorded-under').textContent,
    ).toContain(`记在 ${principal.displayName}`);
    expect(within(policyRow).getAllByText(principal.displayName)).toHaveLength(1);

    for (const action of ['disable_principal', 'set_principal_role']) {
      const person = rowOf(action);
      expect(within(person).queryByTestId('audit-by-migration')).toBeNull();
      expect(within(person).getByTestId('audit-acting-through')).toBeTruthy();
      expect(within(person).getByText(principal.displayName)).toBeTruthy();
    }
  });

  it('legacy 628: a refused call says 被拦下 with its code; a refused read is shown as the kernel keeps it', async () => {
    // What the kernel answers `excludeReads` with (legacy 669): no plain read, the refused one kept.
    const http = scriptedHttp({
      audit_query: () => ({
        items: [
          auditRow({ id: 'audit-ok', action: 'action_request.approve' }),
          auditRow({
            id: 'audit-refused-write',
            action: 'assert_fact',
            payload: { outcome: 'refused', refusal: { code: 'admin_agent_only', status: 403 } },
          }),
          auditRow({
            id: 'audit-refused-read',
            action: 'list_grants',
            payload: {
              outcome: 'refused',
              refusal: { code: 'forbidden', status: 403, reason: 'not_in_scope' },
            },
          }),
          auditRow({
            id: 'audit-refused-nocode',
            action: 'evaluation.seal_hold_refused',
            payload: { outcome: 'refused', path: '/x' },
          }),
        ],
      }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);

    const list = await screen.findByTestId('audit-list');
    const rows = within(list).getAllByTestId('audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((row) => row.dataset.action === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    expect(rows).toHaveLength(4);
    // Nothing more is hidden in the browser: the page counts no reads of its own.
    expect(screen.queryByTestId('audit-hidden-reads-note')).toBeNull();

    expect(within(rowOf('action_request.approve')).queryByTestId('audit-refused')).toBeNull();
    const write = rowOf('assert_fact');
    expect(within(write).getByTestId('audit-refused').textContent).toBe('被拦下');
    expect(within(write).getByTestId('audit-refused-code').textContent).toBe('admin_agent_only');
    // UX P2-1 on #964: the chip and its code wrap as one group, in a title row that wraps; the
    // tooltip names the section the reason is in.
    const chip = within(write).getByTestId('audit-refused');
    expect(chip.parentElement?.className).toBe('audit-refused');
    expect(tipOf(chip)).toContain('「负载」');
    expect(within(rowOf('list_grants')).getByTestId('audit-refused-code').textContent).toBe(
      'forbidden',
    );
    // Legacy 666: why authorization refused it, in words (lib/errors.ts), beside the code.
    expect(within(rowOf('list_grants')).getByTestId('audit-refused-reason').textContent).toBe(
      '不在这个 Handle 被授予的能力范围内',
    );
    // Review of #1038 (P3-2): the admin agent's own refusal records `admin_agent_only` as its code
    // and no reason; it is worded all the same.
    expect(within(write).getByTestId('audit-refused-reason').textContent).toBe(
      '这一项只给管理员智能体用',
    );
    // A code that is not a refusal reason (a gate's, `forbidden`) stays the code alone.
    expect(
      within(rowOf('evaluation.seal_hold_refused')).queryByTestId('audit-refused-reason'),
    ).toBeNull();
    const noCode = rowOf('evaluation.seal_hold_refused');
    expect(within(noCode).getByTestId('audit-refused')).toBeTruthy();
    expect(within(noCode).queryByTestId('audit-refused-code')).toBeNull();
  });

  it('legacy 255: explaining an agent Turn lists the tool calls it made; any other chain reads none', async () => {
    const turn = factExplain();
    const http = scriptedHttp({
      explain: () => ({
        nodeType: 'activity',
        activity: { ...turn.activity, id: 'turn-1', kind: 'agent_turn', metadata: {} },
      }),
      get_turn_tool_calls: () => ({
        chatId: 'chat-1',
        items: [
          {
            id: 'm2',
            role: 'tool',
            text: 'list_facts',
            createdAt: '2026-11-19T00:00:00.000Z',
            sequence: 2,
            turnId: 'turn-1',
            kind: 'tool_call',
            content: {
              kind: 'tool_call',
              text: 'list_facts',
              toolCallId: 'call-1',
              name: 'list_facts',
              outcome: 'done',
              args: { text: '{}', totalChars: 2, truncated: false },
              result: { text: '{"items":[]}', totalChars: 12, truncated: false },
              redactedValues: 0,
              startedAt: '2026-11-19T00:00:01.000Z',
              endedAt: '2026-11-19T00:00:02.000Z',
            },
          },
        ],
      }),
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { nodeId: 'turn-1' });
    const result = await screen.findByTestId('explain-result');
    const calls = await within(result).findByTestId('explain-turn-tool-calls-list');
    expect(http.calls.find((c) => c.name === 'get_turn_tool_calls')?.params).toEqual({
      turnId: 'turn-1',
    });
    expect(
      within(calls)
        .getAllByTestId('tool-call-record')
        .map((row) => row.getAttribute('data-tool-call-id')),
    ).toEqual(['call-1']);
    expect(within(result).getByTestId('explain-turn-tool-calls-chat').getAttribute('href')).toBe(
      '#/work/chats/chat-1',
    );
    cleanup();

    const other = scriptedHttp({
      explain: () => factExplain(),
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(other, { nodeId: 'fact-1' });
    await screen.findByTestId('explain-result');
    expect(screen.queryByTestId('explain-turn-tool-calls')).toBeNull();
    expect(other.calls.some((c) => c.name === 'get_turn_tool_calls')).toBe(false);
  });

  it('reads the entry from the hash when the route table does not pass one', async () => {
    window.location.hash = '#/govern/audit?nodeId=fact-1';
    const http = scriptedHttp({
      explain: () => factExplain(),
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('explain-result');
    expect(http.calls.find((c) => c.name === 'explain')?.params).toEqual({ nodeId: 'fact-1' });
  });
});

describe('AuditPage degraded states', () => {
  it('audit_query 403 → auditor-role explanation; explain error → banner with the code', async () => {
    const http = scriptedHttp({
      audit_query: () =>
        Promise.reject(new HttpError('capability_error', 'role "member"', 'forbidden')),
      explain: () => Promise.reject(new HttpError('capability_error', 'no such node', 'not_found')),
      list_principals: () =>
        Promise.reject(new HttpError('capability_error', 'role "member"', 'forbidden')),
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('audit-query-forbidden');
    // Nothing to filter: only who may read it. The tools by id are still there.
    expect(screen.queryByTestId('audit-filters')).toBeNull();

    openAdvanced();
    fireEvent.change(await screen.findByLabelText('哪一条'), { target: { value: 'nope' } });
    fireEvent.submit(screen.getAllByTestId('explain-form')[0] as HTMLElement);
    const banner = await screen.findByTestId('explain-error');
    expect(banner.getAttribute('data-error-code')).toBe('not_found');
    // Legacy 421: a Decision the reader may not see answers like a missing one; the banner says so.
    expect(banner.textContent).toMatch(/找不到这个节点，或者你无权查看它/);
    // Legacy 430: the kind of a pasted id is unknown, so the part about Decisions says "if".
    expect(banner.textContent).toMatch(/如果这是一个决定：审批和核对的决定/);
  });

  it('legacy 421: export_prov 404 says the node may be one the reader may not see', async () => {
    const http = scriptedHttp({
      explain: () => factExplain(),
      export_prov: () =>
        Promise.reject(new HttpError('capability_error', 'no such node', 'not_found')),
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { nodeId: 'fact-1' });
    await screen.findByTestId('explain-result');
    fireEvent.click(screen.getByTestId('audit-export-prov'));
    const error = await screen.findByTestId('audit-export-prov-error');
    expect(error.textContent).toMatch(/或者你无权查看它/);
    // Legacy 430: the node is a Fact, so nothing about who may see Decisions.
    expect(error.textContent).not.toMatch(/决定/);
  });

  it('a role that may not export provenance is told who may, with no button to be refused by', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'member' } }),
      explain: () => factExplain(),
      audit_query: forbidden,
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
    });
    renderPage(http, { nodeId: 'fact-1' });
    await screen.findByTestId('explain-result');
    expect((await screen.findByTestId('audit-export-prov-refused')).textContent).toContain(
      '审计员',
    );
    expect(screen.queryByTestId('audit-export-prov')).toBeNull();
  });
});

const forbidden = () => Promise.reject(new HttpError('capability_error', 'role', 'forbidden'));

function decision(id: string, summary: string | null) {
  return {
    id,
    status: 'approved',
    activityId: `act-${id}`,
    sourceId: null,
    summary,
    rationale: null,
    decidedBy: 'p-1',
    createdAt: '2026-09-03T00:00:00.000Z',
    decidedAt: '2026-09-03T00:00:00.000Z',
  };
}

function objectRow(id: string, name: string) {
  return {
    id,
    objectType: 'Host',
    identityKey: null,
    properties: { name },
    createdAt: '2026-09-03T00:00:00.000Z',
    updatedAt: '2026-09-03T00:00:00.000Z',
    lastObservedAt: null,
  };
}

function optionValues(select: HTMLElement): string[] {
  return Array.from((select as HTMLSelectElement).options).map((option) => option.value);
}

/** Field-inventory §11 / issues 5, 6, 14: the audit page's id filters offer what exists. */
describe('AuditPage pickers', () => {
  it('object: no type → no second filter; a type → its list capability (list_gatekeepers) as choices; picking one filters', async () => {
    const queries: unknown[] = [];
    const http = scriptedHttp({
      audit_query: (params) => {
        if ((params as { limit?: number }).limit === 50) queries.push(params);
        return { items: [] };
      },
      list_principals: principalsPage,
      list_gatekeepers: () => ({
        items: [
          {
            id: 'gk-1',
            name: 'docker-prod',
            kind: 'http',
            status: 'active',
            operationCount: 2,
            createdAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
      query_decisions: () => ({ items: [] }),
      search: () => ({ items: [] }),
    });
    renderPage(http);
    const type = await screen.findByLabelText('对象');
    expect(screen.queryByLabelText('哪一个')).toBeNull();

    fireEvent.change(type, { target: { value: 'gatekeeper' } });
    const box = await screen.findByLabelText('哪一个');
    await findComboboxOption(box, 'docker-prod');
    expect(comboboxOptionValues(box)).toContain('gk-1');

    await pickComboboxOption(box, 'docker-prod');
    expect((screen.getByLabelText('哪一个') as HTMLInputElement).value).toContain('docker-prod');
    await waitFor(() =>
      expect(queries.at(-1)).toEqual({
        filter: { resourceType: 'gatekeeper', resourceId: 'gk-1', excludeReads: true },
        limit: 50,
      }),
    );
  });

  it('resource id: a refused list (list_action_requests, operator) falls back to ids seen in the audit log, named via resolve_refs, with a note', async () => {
    const http = scriptedHttp({
      audit_query: (params) => {
        const filter = (params as { filter?: { resourceType?: string } }).filter;
        return filter?.resourceType === 'action_request' &&
          (params as { limit?: number }).limit === 200
          ? { items: [auditRow({ id: 'a-9', resourceId: 'ar-9' })] }
          : { items: [] };
      },
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      list_action_requests: forbidden,
      resolve_refs: () => ({
        items: [{ id: 'ar-9', kind: 'actionRequest', name: 'docker.restart' }],
      }),
      query_decisions: () => ({ items: [] }),
      search: () => ({ items: [] }),
    });
    renderPage(http);
    fireEvent.change(await screen.findByLabelText('对象'), {
      target: { value: 'action_request' },
    });
    const box = await screen.findByLabelText('哪一个');
    await findComboboxOption(box, 'docker.restart');
    expect(document.body.textContent).toContain('你的角色读不到完整列表');
    expect(comboboxOptionValues(box)).toContain('ar-9');
    expect(http.calls.find((c) => c.name === 'resolve_refs')?.params).toEqual({ ids: ['ar-9'] });
  });

  it('C-021: 时间 asks for a recent span or for a stretch, as parameters of their own, and stands in the address', async () => {
    const http = scriptedHttp({
      audit_query: (params) => {
        const { createdFrom, createdBefore } = params as Record<string, string | undefined>;
        const backwards = (createdBefore ?? '9') <= (createdFrom ?? '');
        return { items: backwards ? [] : [auditRow()] };
      },
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        caller: { id: 'p-1', role: 'owner', displayName: 'Alice', kind: 'human' },
      }),
    });
    renderPage(http);
    const time = await screen.findByLabelText('时间');
    const last = () => logPages(http).at(-1)?.params as Record<string, unknown>;
    await waitFor(() => expect(last()).toEqual({ filter: { excludeReads: true }, limit: 50 }));

    const before = Date.now();
    fireEvent.change(time, { target: { value: '24h' } });
    await waitFor(() => expect(last().createdFrom).toBeTypeOf('string'));
    const since = Date.parse(last().createdFrom as string) + 24 * 3_600_000;
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
    expect(last()).toEqual({
      filter: { excludeReads: true },
      createdFrom: last().createdFrom,
      limit: 50,
    });
    expect(window.location.hash).toBe('#/govern/audit?within=24h');
    // The span is one question however often the page renders.
    const asked = logPages(http).length;
    fireEvent.click(screen.getByTestId('audit-export'));
    expect(logPages(http)).toHaveLength(asked);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByTestId('audit-save-filter')).toBeTruthy();

    // 指定时间 starts from this morning; the other end stays open until it is given one.
    fireEvent.change(time, { target: { value: 'stretch' } });
    const from = await screen.findByLabelText('从');
    expect((from as HTMLInputElement).value).toMatch(/T00:00$/);
    fireEvent.change(from, { target: { value: '2026-12-25T23:00' } });
    fireEvent.blur(from);
    const to = screen.getByLabelText('到') as HTMLInputElement;
    // Left with a date and no time, which to the page is an empty value: what was typed goes, and
    // it says so — the list was never asked about it.
    const half = (value: boolean) =>
      Object.defineProperty(to, 'validity', { value: { badInput: value }, configurable: true });
    const rewritten = vi.spyOn(to, 'value', 'set');
    const askedOnce = logPages(http).length;
    half(true);
    fireEvent.blur(to);
    expect(screen.getByTestId('audit-time-to-dropped').textContent).toContain('「到」没有填全');
    expect(rewritten).toHaveBeenCalledWith('');
    rewritten.mockRestore();
    expect(logPages(http)).toHaveLength(askedOnce);
    half(false);
    fireEvent.focus(to);
    expect(screen.queryByTestId('audit-time-to-dropped')).toBeNull();
    fireEvent.change(to, { target: { value: '2026-12-26T07:00' } });
    fireEvent.blur(to);
    const stretch = {
      createdFrom: new Date('2026-12-25T23:00').toISOString(),
      createdBefore: new Date('2026-12-26T07:00').toISOString(),
    };
    await waitFor(() =>
      expect(last()).toEqual({ filter: { excludeReads: true }, ...stretch, limit: 50 }),
    );
    expect(window.location.hash).not.toContain('within');

    // Another filter keeps the time; a stretch that runs backwards says why it is empty.
    fireEvent.change(screen.getByLabelText('经由'), { target: { value: 'handle' } });
    await waitFor(() => expect(last()).toMatchObject(stretch));
    expect(screen.queryByTestId('audit-time-backwards')).toBeNull();
    fireEvent.change(to, { target: { value: '2026-12-25T07:00' } });
    fireEvent.blur(to);
    expect(await screen.findByTestId('audit-time-backwards')).toBeTruthy();
    // No record falls in between, a read no more than anything else.
    expect((await screen.findByTestId('audit-empty')).textContent).not.toContain('读操作');
    half(true);
    fireEvent.blur(to);
    expect(screen.getByTestId('audit-time-to-dropped').textContent).toContain('仍按原来的时间');
    expect(to.value).toBe('2026-12-25T07:00');
    half(false);

    fireEvent.click(screen.getByTestId('audit-filters-reset'));
    await waitFor(() => expect(window.location.hash).toBe('#/govern/audit'));
    expect(screen.queryByLabelText('从')).toBeNull();
    expect((time as HTMLSelectElement).value).toBe('');
  });

  it('resource id: typing narrows a loaded list in the browser, and an id it does not hold can still be asked for', async () => {
    const http = scriptedHttp({
      audit_query: (params) =>
        (params as { limit?: number }).limit === 200
          ? {
              items: [
                auditRow({
                  id: 'a-1',
                  action: 'attest_fact',
                  resourceType: 'fact',
                  resourceId: 'f-1',
                }),
                auditRow({
                  id: 'a-2',
                  action: 'verify_fact',
                  resourceType: 'fact',
                  resourceId: 'f-2',
                }),
              ],
            }
          : { items: [] },
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      resolve_refs: () => ({ items: [] }),
      query_decisions: () => ({ items: [] }),
      search: () => ({ items: [] }),
    });
    renderPage(http);
    fireEvent.change(await screen.findByLabelText('对象'), { target: { value: 'fact' } });
    const box = await screen.findByLabelText('哪一个');
    openCombobox(box);
    await waitFor(() => expect(comboboxOptionValues(box)).toEqual(['f-1', 'f-2']));

    // Legacy sweep (console batch, 2026-10-16): an option reads as the action's label (验证事实),
    // never its raw name, so that is what typing narrows on.
    expect(comboboxOptionTexts(box).join(' ')).not.toContain('verify_fact');
    fireEvent.change(box, { target: { value: '验证' } });
    // A few letters are a search, never an id of their own: Enter takes the row they found.
    await waitFor(() => expect(comboboxOptionValues(box)).toEqual(['f-2']));
    fireEvent.change(box, { target: { value: 'zzz' } });
    await waitFor(() => expect(comboboxOptionValues(box)).toEqual([]));
    // A whole id is a choice though the list lacks it: the audit may hold more than the list.
    const id = '0f8c3706-1111-4222-8333-444455556666';
    fireEvent.change(box, { target: { value: id } });
    await waitFor(() => expect(comboboxOptionValues(box)).toEqual([id]));
    fireEvent.click(await findComboboxOption(box, id));
    await waitFor(() =>
      expect(logPages(http).at(-1)?.params).toEqual({
        filter: { resourceType: 'fact', resourceId: id, excludeReads: true },
        limit: 50,
      }),
    );
  });

  it('actor: when list_principals is refused (auditor) the id box stays, explains why, and offers the actors of recent audit rows by name', async () => {
    const queries: unknown[] = [];
    const http = scriptedHttp({
      audit_query: (params) => {
        if ((params as { limit?: number }).limit === 50) queries.push(params);
        return { items: [auditRow({ actorPrincipalId: 'p-7' })] };
      },
      list_principals: forbidden,
      list_gatekeepers: () => ({ items: [] }),
      resolve_refs: () => ({ items: [{ id: 'p-7', kind: 'principal', name: 'Grace' }] }),
      query_decisions: () => ({ items: [] }),
      search: () => ({ items: [] }),
    });
    renderPage(http);
    await waitFor(() => expect(screen.queryByTestId('audit-actor-select')).toBeNull());
    const input = await screen.findByLabelText('谁');
    await findComboboxOption(input, 'Grace');
    expect(screen.getByText(/看不到成员名单/)).toBeTruthy();
    await pickComboboxOption(input, 'Grace');
    await waitFor(() =>
      expect(queries.at(-1)).toEqual({
        filter: { actorPrincipalId: 'p-7', excludeReads: true },
        limit: 50,
      }),
    );
  });

  it('explain: offers recent decisions (query_decisions) and runs explain on the picked one; a fact list it may not read says so', async () => {
    const http = scriptedHttp({
      audit_query: (params) =>
        (params as { limit?: number }).limit === 200 ? forbidden() : { items: [] },
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      query_decisions: () => ({ items: [decision('dec-7', 'approve restart')] }),
      explain: () => factExplain(),
      search: () => ({ items: [] }),
    });
    renderPage(http);
    openAdvanced();
    const box = await screen.findByLabelText('哪一条');
    await findComboboxOption(box, 'approve restart');
    expect(http.calls.find((c) => c.name === 'query_decisions')?.params).toEqual({ limit: 50 });

    await pickComboboxOption(box, 'approve restart');
    expect((screen.getByLabelText('哪一条') as HTMLInputElement).value).toBe('dec-7');
    fireEvent.submit(screen.getByTestId('explain-form'));
    await screen.findByTestId('explain-result');
    expect(http.calls.find((c) => c.name === 'explain')?.params).toEqual({ nodeId: 'dec-7' });

    fireEvent.change(screen.getByTestId('explain-node-kind'), { target: { value: 'fact' } });
    await screen.findByTestId('explain-node-id-refused');
  });

  it('reconstruct: offers recently updated Objects (search) and searches by the typed name', async () => {
    const searches: unknown[] = [];
    const http = scriptedHttp({
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      query_decisions: () => ({ items: [] }),
      search: (params) => {
        searches.push(params);
        const query = (params as { query: string }).query;
        return query === 'web'
          ? { items: [objectRow('o-web', 'web-01')] }
          : { items: [objectRow('o-db', 'db-01')] };
      },
      reconstruct: () => ({ object: null, facts: [], auditRecords: [] }),
    });
    renderPage(http);
    openAdvanced();
    const box = await screen.findByTestId('reconstruct-entity-id');
    await findComboboxOption(box, 'db-01');
    expect(searches[0]).toEqual({ query: '', limit: 50 });

    fireEvent.change(box, { target: { value: 'web' } });
    await findComboboxOption(box, 'web-01');
    expect(searches).toContainEqual({ query: 'web', limit: 50 });

    await pickComboboxOption(box, 'web-01');
    expect(screen.getByTestId('reconstruct-entity-id-picked').textContent).toContain('web-01');
    fireEvent.submit(screen.getByTestId('reconstruct-form'));
    await screen.findByTestId('reconstruct-result');
    expect(http.calls.find((c) => c.name === 'reconstruct')?.params).toEqual({
      entityId: 'o-web',
    });
  });

  it('a failed suggestion list shows an error banner whose Retry asks again', async () => {
    let fail = true;
    const http = scriptedHttp({
      audit_query: () => ({ items: [] }),
      list_principals: principalsPage,
      list_gatekeepers: () => ({ items: [] }),
      query_decisions: () =>
        fail
          ? Promise.reject(new HttpError('network', 'boom'))
          : { items: [decision('dec-2', 'second try')] },
      search: () => ({ items: [] }),
    });
    renderPage(http);
    openAdvanced();
    const banner = await screen.findByTestId('explain-node-id-error');
    fail = false;
    fireEvent.click(within(banner).getByRole('button', { name: '重试' }));
    await findComboboxOption(screen.getByLabelText('哪一条'), 'second try');
  });
});
