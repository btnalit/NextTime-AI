// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { shortId } from '../lib/format.js';
import { HttpError } from '../lib/http-client.js';
import { LangProvider } from '../lib/i18n.js';
import { type DefinitionTab, hrefs, isPackTab, navigate, routeFromHash } from '../lib/router.js';
import { CatalogPage } from './CatalogPage.js';
import { governanceFields } from './connect/governance-fixtures.test-helpers.js';
import { ToastProvider } from './ui/Toast.js';

afterEach(cleanup);

const EDITOR_SUGGESTION_READS: Record<string, unknown> = {
  list_available_gate_instances: { items: [] },
  list_types: { items: [] },
  // Legacy 491: 「被拒绝的草稿」 under the Skills / Procedures list — none unless a test says so.
  list_draft_rejections: { items: [] },
  // S10 E3-3a: a Skill draft's publish evidence — never evaluated unless a test says so.
  get_skill_publish_evidence: {
    evaluations: [],
    runningEvaluationId: null,
    acknowledge: [],
    familyHistory: [],
  },
};

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      // The editors' own suggestion reads (egress hosts, object types) answer empty unless a
      // test scripts them, and stay out of `calls` so the assertions below are about the page.
      if (!handlers[name] && name in EDITOR_SUGGESTION_READS) return EDITOR_SUGGESTION_READS[name];
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function Harness({
  http,
  initialTab = 'operations',
  initialItemId,
}: {
  readonly http: CapabilityCaller;
  readonly initialTab?: DefinitionTab;
  readonly initialItemId?: string;
}) {
  const [tab, setTab] = useState(initialTab);
  const [itemId, setItemId] = useState<string | undefined>(initialItemId);
  return (
    <CatalogPage
      http={http}
      tab={tab}
      onTabChange={(next) => {
        setTab(next);
        setItemId(undefined);
      }}
      itemId={itemId}
      onSelectItem={(id) => setItemId(id ?? undefined)}
    />
  );
}

/** Legacy 754: the page routed by the real hash — `onSelectItem` navigates, a `hashchange` (an
 *  in-page link's click among them) re-reads the route — so a test can follow a link in the page. */
function HashHarness({ http }: { readonly http: CapabilityCaller }) {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const route = routeFromHash(hash);
  if (route.kind !== 'catalog' || route.tab === 'proposals' || isPackTab(route.tab)) return null;
  const tab = route.tab;
  return (
    <CatalogPage
      http={http}
      tab={tab}
      onTabChange={(next) => navigate(hrefs.catalog(next))}
      itemId={route.itemId}
      onSelectItem={(id) => navigate(hrefs.catalog(tab, id ?? undefined))}
    />
  );
}

function renderPage(http: CapabilityCaller, initialTab?: DefinitionTab, initialItemId?: string) {
  return render(
    <PermissionsProvider>
      <ToastProvider>
        <Harness http={http} initialTab={initialTab} initialItemId={initialItemId} />
      </ToastProvider>
    </PermissionsProvider>,
  );
}

/** console redesign P3-5: every row's own actions (Publish / Deprecate / Edit description / Edit
 *  as new draft / Discard) moved from the row itself into the detail pane — a test drives them by
 *  selecting the row first (a plain click; `kit/list-row` is one `<button>`, no nested control to
 *  dodge) and then finding the action inside `catalog-detail`. */
async function selectRow(row: HTMLElement): Promise<HTMLElement> {
  fireEvent.click(row);
  return screen.findByTestId('catalog-detail');
}

const HELD_DRAFT = {
  gatekeeperId: 'gk-1',
  name: 'stock.reserve',
  status: 'draft',
  mode: 'execute',
  blastRadius: 'medium',
  autoApprovable: false,
  draftDigest: 'sha256:held-draft',
};

const LINKED_INSTANCE = {
  gateId: 'gate-1',
  connector: 'openapi',
  displayName: 'Stock',
  transportKind: 'http',
  target: 'https://stock.example',
  status: 'enabled',
  trust: 'vetted',
  health: 'ok',
  operationCount: 2,
  gatekeeperId: 'gk-1',
};

/** The align's preview of the linked gate: the held draft, rewritable or not. */
function heldPreview(rewritable: boolean) {
  return {
    gateId: 'gate-1',
    wouldLink: null,
    ambiguousCandidates: [],
    operationsToImport: [
      {
        name: 'stock.reserve',
        mode: 'execute',
        blastRadius: 'medium',
        autoApprovable: false,
        ...(rewritable
          ? {}
          : { gateOwnedParams: [{ param: 'Authorization', location: 'header' }] }),
        pendingDraft: { rewritable, fromGate: true },
      },
    ],
    operationsAlreadyPresent: [],
    manifestDigest: 'digest-1',
    awaitingPlatformAdoption: null,
  };
}

const workerOn = (
  id: string,
  version: number,
  status: string,
  gates: readonly string[],
  name: string,
) => ({ id, version, kind: 'worker', status, definition: { name, gates } });

describe('CatalogPage', () => {
  it('defaults to the Operations tab and switches on click, loading each tab’s own capability', async () => {
    const http = scriptedHttp({
      list_operations: () => ({ items: [] }),
      get_operation_stats: () => ({ items: [] }),
      list_skills: () => ({ items: [] }),
    });
    renderPage(http);
    await waitFor(() => expect(http.calls.some((c) => c.name === 'list_operations')).toBe(true));
    // A tab's name is its label and how many it lists (batch 14b).
    const actions = await screen.findByRole('tab', { name: /^动作\s*0$/ });
    expect(actions.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: /^Skill/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'list_skills')).toBe(true));
    expect(screen.getByRole('tab', { name: /^Skill/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('renders a not_found from a tab capability as an ordinary error banner (B6: the "not live yet" branch is gone)', async () => {
    const http = scriptedHttp({
      list_operations: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    await screen.findByTestId('catalog-error');
  });

  it('Operations: Publish and Deprecate call the right capability and refresh the list', async () => {
    let callCount = 0;
    const http = scriptedHttp({
      list_operations: () => {
        callCount += 1;
        return {
          items:
            callCount === 1
              ? [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'draft' }]
              : [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
        };
      },
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1', name: 'docker.restart' });
        return {};
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /发布/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'publish_operation')).toBe(true));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_operations')).toHaveLength(2),
    );
  });

  it('S11 「门确认不存在」 A: an observe Operation’s detail says which target answers mean the thing is not there; one with no declaration says nothing', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'record.get',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            absentAnswers: { statuses: [404, 410] },
          },
          {
            gatekeeperId: 'gk-1',
            name: 'unit.show',
            status: 'draft',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            absentAnswers: { exitCodes: [4] },
            draftDigest: 'sha256:unit-show',
          },
          {
            gatekeeperId: 'gk-1',
            name: 'stock.list',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const rowNamed = async (name: string) => {
      const row = (await screen.findAllByTestId('catalog-row')).find((candidate) =>
        candidate.textContent?.includes(name),
      );
      if (!row) throw new Error(`${name} row missing`);
      return row;
    };
    let detail = await selectRow(await rowNamed('record.get'));
    expect(within(detail).getByTestId('catalog-detail-absent-answers').textContent).toBe(
      '目标系统回答 404 或 410 时，表示要查的东西不存在：这次观察记为“不存在”，不算调用失败。',
    );
    expect(detail.textContent).toContain('查不到时');
    detail = await selectRow(await rowNamed('unit.show'));
    expect(within(detail).getByTestId('catalog-detail-absent-answers').textContent).toContain(
      '命令以退出码 4 结束时',
    );
    detail = await selectRow(await rowNamed('stock.list'));
    expect(within(detail).queryByTestId('catalog-detail-absent-answers')).toBeNull();
    expect(detail.textContent).not.toContain('查不到时');
  });

  it('batch 14b: an action’s detail says what it does, who approves it, its parameters and who uses it', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'container.restart',
            status: 'published',
            version: 2,
            mode: 'execute',
            blastRadius: 'medium',
            autoApprovable: true,
            description: 'Restarts one container.',
            proposedBy: 'p-1',
            origin: 'human',
            params: [
              { name: 'id', type: 'string', required: true },
              { name: 'timeout', type: 'integer', required: false },
              { name: 'Authorization', required: false, gateOwned: true },
            ],
          },
          {
            gatekeeperId: 'gk-1',
            name: 'host.reboot',
            status: 'published',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: true,
            params: [],
          },
        ],
      }),
      get_operation_stats: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            operationName: 'container.restart',
            calls: 12,
            approved: 1,
            autoApproved: 2,
            rejected: 4,
            failed: 0,
            lastCalledAt: new Date().toISOString(),
          },
        ],
      }),
      list_worker_definitions: () => ({
        items: [
          // Counted once, by its newest published version; a draft and another system's do not.
          workerOn('wd-1', 1, 'published', ['gk-1'], 'Fixer'),
          workerOn('wd-1', 2, 'published', ['gk-1'], 'Fixer'),
          workerOn('wd-2', 1, 'draft', ['gk-1'], 'Drafted'),
          workerOn('wd-3', 1, 'published', ['gk-2'], 'Elsewhere'),
        ],
      }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    const detail = await selectRow(rows[0] as HTMLElement);
    expect(
      within(detail)
        .getAllByRole('heading', { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(['做什么', '怎么管', '参数', '谁在用']);
    expect(within(detail).getByTestId('catalog-detail-approval').textContent).toBe(
      '可以自动批准：审批规则允许时直接执行，不允许时要有人批准。',
    );
    expect(
      within(within(detail).getByTestId('operation-detail-params'))
        .getAllByRole('row')
        .map((row) => row.textContent),
    ).toEqual(['名字类型', 'id文字 · 必填', 'timeout整数', 'Authorization没有写明 · 只能由门设置']);
    await waitFor(() =>
      expect(within(detail).getByTestId('operation-detail-workers').textContent).toBe(
        `1 个 Worker 能用这个系统：${'Fixer v2'}`,
      ),
    );
    // The kernel counts requests by where they are now: nothing here may read as "approved N times".
    const usage = within(detail).getByTestId('catalog-row-usage').textContent ?? '';
    expect(usage).toContain('近 30 天请求 12 次，3 次已批准、等着执行，4 次被拒绝');
    // Past draft, who wrote it is folded away.
    expect(
      within(detail).getByTestId('operation-detail-technical').querySelector('summary')
        ?.textContent,
    ).toBe('技术细节：谁写的这一版');

    const reboot = await selectRow(rows[1] as HTMLElement);
    expect(within(reboot).getByTestId('catalog-detail-approval').textContent).toBe(
      '高影响：每次都要有人批准，不能自动批准。',
    );
    expect(within(reboot).getByTestId('operation-detail-params-none').textContent).toBe(
      '不需要参数。',
    );
  });

  it('batch 14b: each tab says how many it lists, a list with pages unread says nothing, and a Worker counts once', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.ps', status: 'published' }],
        nextCursor: 'more',
      }),
      get_operation_stats: () => ({ items: [] }),
      list_skills: () => ({ items: [] }),
      list_procedures: () => ({ items: [] }),
      list_worker_definitions: () => ({
        items: [
          workerOn('wd-1', 1, 'published', [], 'Fixer'),
          workerOn('wd-1', 2, 'published', [], 'Fixer'),
          workerOn('wd-2', 1, 'draft', [], 'Drafted'),
        ],
      }),
    });
    renderPage(http);
    await screen.findByTestId('catalog-row');
    await waitFor(() =>
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        '动作',
        'Worker2',
        'Skill0',
        '流程0',
      ]),
    );
  });

  it('batch 14b (legacy 1229): a list that could not be read is named in the page’s words, not the capability’s', async () => {
    const http = scriptedHttp({
      list_operations: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    const banner = await screen.findByTestId('catalog-error');
    expect(banner.textContent).toContain('无法加载动作');
    expect(banner.textContent).not.toContain('list_operations');
  });

  it('S11 GO12: an execute Operation’s detail says what its calls queue with; an observe one says nothing', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'container.restart',
            status: 'published',
            mode: 'execute',
            blastRadius: 'medium',
            autoApprovable: false,
            target: { objectType: 'Container', params: ['id'] },
          },
          {
            gatekeeperId: 'gk-1',
            name: 'host.reboot',
            status: 'published',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: false,
          },
          {
            gatekeeperId: 'gk-1',
            name: 'container.list',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const rowNamed = async (name: string) => {
      const row = (await screen.findAllByTestId('catalog-row')).find((candidate) =>
        candidate.textContent?.includes(name),
      );
      if (!row) throw new Error(`${name} row missing`);
      return row;
    };
    let detail = await selectRow(await rowNamed('container.restart'));
    expect(within(detail).getByTestId('catalog-detail-queue-scope').textContent).toBe(
      '按目标：Container（参数 id）。同一个 Container 上的请求按提出顺序执行；不同 Container 上的请求各自排队，互不等待。',
    );
    expect(detail.textContent).toContain('排队');
    detail = await selectRow(await rowNamed('host.reboot'));
    expect(within(detail).getByTestId('catalog-detail-queue-scope').textContent).toBe(
      '整个系统：这个系统上的请求按提出顺序逐个执行。',
    );
    detail = await selectRow(await rowNamed('container.list'));
    expect(within(detail).queryByTestId('catalog-detail-queue-scope')).toBeNull();
  });

  it('legacy 349: the first version of a write or high-impact Operation is confirmed before it is published; a low-impact observe draft stays one click', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: false,
          },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.ps',
            status: 'draft',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () => ({}),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    const restart = rows.find((row) => row.textContent?.includes('docker.restart'));
    if (!restart) throw new Error('docker.restart row missing');
    let detail = await selectRow(restart);
    fireEvent.click(
      within(detail).getByTestId('operation-publish-first-confirm-gk-1::docker.restart-trigger'),
    );
    expect(http.calls.some((c) => c.name === 'publish_operation')).toBe(false);
    const confirm = await screen.findByTestId(
      'operation-publish-first-confirm-gk-1::docker.restart',
    );
    expect(confirm.textContent).toContain('第一次发布');
    expect(confirm.textContent).toContain('每次都要人工审批');
    // The name shows once, in the target (UX acceptance of #645: long names pushed the buttons
    // out of the popover when the title and the impact line repeated it).
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('docker.restart');
    expect(confirm.textContent?.split('docker.restart')).toHaveLength(2);
    expect(confirm.textContent).toContain('它会写入系统');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'publish_operation')).toHaveLength(1),
    );

    const ps = (await screen.findAllByTestId('catalog-row')).find((row) =>
      row.textContent?.includes('docker.ps'),
    );
    if (!ps) throw new Error('docker.ps row missing');
    detail = await selectRow(ps);
    expect(within(detail).queryByTestId(/operation-publish-first-confirm/)).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: /发布/ }));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'publish_operation')).toHaveLength(2),
    );
  });

  it('C14: a failed Publish toasts what happened and what to do, not only the generic title', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'draft' }],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () =>
        Promise.reject(
          new HttpError('capability_error', 'operation docker.restart is not a draft', 'conflict'),
        ),
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /发布/ }));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('无法发布');
    expect(toast.textContent).toContain('docker.restart');
    // P1-1: the readable next step for the code. Legacy 212: the code and the kernel's own text
    // in the 「技术细节」 fold, for a report.
    expect(toast.textContent).toContain('刷新后再试');
    const details = within(toast).getByText('技术细节').closest('details');
    expect(details?.querySelector('code')?.textContent).toBe('conflict');
    expect(within(toast).getByTestId('toast-detail').textContent).toBe(
      'operation docker.restart is not a draft',
    );
  });

  it('R-19 (D-17): publishing a draft that loosens the published classification asks first, old → new, danger-styled', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'published',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: true,
          },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            mode: 'execute',
            blastRadius: 'low',
            autoApprovable: true,
            governanceChange: {
              before: governanceFields({
                mode: 'execute',
                blastRadius: 'high',
                autoApprovable: true,
              }),
              after: governanceFields({
                mode: 'execute',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              direction: 'loosened',
            },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1', name: 'docker.restart' });
        return {};
      },
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    expect(rows).toHaveLength(2);
    // The revision draft is selectable on its own (its key differs from the published row's).
    const detail = await selectRow(rows[1] as HTMLElement);
    fireEvent.click(
      within(detail).getByTestId('operation-publish-confirm-gk-1::docker.restart@draft-trigger'),
    );
    const confirm = await screen.findByTestId(
      'operation-publish-confirm-gk-1::docker.restart@draft',
    );
    expect(http.calls.some((c) => c.name === 'publish_operation')).toBe(false);
    // The target names the operation once; the consequences and the change list don't repeat it,
    // and the change is shown once, as the old → new list (legacy 400).
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('docker.restart');
    expect(confirm.textContent?.split('docker.restart')).toHaveLength(2);
    expect(within(confirm).queryByTestId('confirm-impact')).toBeNull();
    // Legacy 570: what governance fields decide includes how its requests queue.
    expect(confirm.textContent).toContain('以及它的请求和同一个系统上的其他请求怎么排队');
    expect(within(confirm).getByTestId('governance-diff-list').textContent).toContain(
      '治理字段的变化',
    );
    expect(confirm.textContent).toContain('它不再是高影响');
    expect(within(confirm).getByTestId('confirm-button').className).toContain('text-danger');
    const loosens = within(confirm).getByTestId(
      'operation-publish-confirm-gk-1::docker.restart@draft-loosens',
    );
    expect(loosens.textContent).toContain('不再是高影响');
    // Legacy 404: the change being confirmed comes before what loosening it means.
    expect(
      within(confirm).getByTestId('governance-diff-list').compareDocumentPosition(loosens) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Legacy 405: a loosening confirm opens on 取消.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(confirm).getByTestId('confirm-cancel')),
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'publish_operation')).toBe(true));
  });

  it('R-19: a tightening draft still shows old → new before it publishes, without danger styling', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.stop',
            status: 'draft',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: false,
            governanceChange: {
              before: governanceFields({
                mode: 'execute',
                blastRadius: 'medium',
                autoApprovable: false,
              }),
              after: governanceFields({
                mode: 'execute',
                blastRadius: 'high',
                autoApprovable: false,
              }),
              direction: 'tightened',
            },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(
      within(detail).getByTestId('operation-publish-confirm-gk-1::docker.stop@draft-trigger'),
    );
    const confirm = await screen.findByTestId('operation-publish-confirm-gk-1::docker.stop@draft');
    expect(within(confirm).getByTestId('confirm-button').className).not.toContain('text-danger');
    expect(
      within(confirm).queryByTestId('operation-publish-confirm-gk-1::docker.stop@draft-loosens'),
    ).toBeNull();
    expect(within(confirm).getByTestId('governance-diff-list-item').dataset.direction).toBe(
      'tightened',
    );
  });

  it('legacy 475: a revision that changes the answers that mean absent says them before and after', async () => {
    const fields = governanceFields({ mode: 'observe', blastRadius: 'low', autoApprovable: true });
    const lines = async (
      published: Record<string, unknown>,
      draft: Record<string, unknown>,
      withPublished = true,
    ) => {
      const view = renderPage(
        scriptedHttp({
          list_operations: () => ({
            items: [
              ...(withPublished
                ? [
                    {
                      gatekeeperId: 'gk-1',
                      name: 'stock.get',
                      status: 'published',
                      mode: 'observe',
                      blastRadius: 'low',
                      autoApprovable: true,
                      version: 1,
                      ...published,
                    },
                  ]
                : []),
              {
                gatekeeperId: 'gk-1',
                name: 'stock.get',
                status: 'draft',
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
                version: 2,
                governanceChange: { before: fields, after: fields, direction: 'neutral' },
                definitionChange: {
                  changedFields: ['binding'],
                  paramsAdded: [],
                  paramsRemoved: [],
                  paramsChanged: [],
                },
                ...draft,
              },
            ],
          }),
          get_operation_stats: () => ({ items: [] }),
        }),
        'operations',
        'gk-1::stock.get@draft',
      );
      const diff = await screen.findByTestId('operation-revision-diff');
      const said = within(diff)
        .getAllByTestId('operation-revision-diff-line')
        .map((line) => line.textContent);
      view.unmount();
      return said;
    };
    expect(await lines({}, { absentAnswers: { statuses: [404, 410] } })).toEqual([
      '调用目标变了',
      '新声明：目标系统回答 404 或 410 时，表示要查的东西不存在，观察记为“不存在”，不算调用失败',
    ]);
    expect(
      await lines(
        { absentAnswers: { statuses: [404] } },
        { absentAnswers: { statuses: [404, 410] } },
      ),
    ).toEqual([
      '调用目标变了',
      '表示不存在的回答变了：原来是目标系统回答 404 时，现在是目标系统回答 404 或 410 时',
    ]);
    expect(await lines({ absentAnswers: { exitCodes: [4] } }, {})).toEqual([
      '调用目标变了',
      '不再声明表示不存在的回答：原来命令以退出码 4 结束时记为“不存在”，按新定义算调用失败',
    ]);
    // The path changed, the declaration did not: the call-target line alone.
    expect(
      await lines({ absentAnswers: { statuses: [404] } }, { absentAnswers: { statuses: [404] } }),
    ).toEqual(['调用目标变了']);
    // No published version listed to compare with: the call-target line alone.
    expect(await lines({}, { absentAnswers: { statuses: [404] } }, false)).toEqual([
      '调用目标变了',
    ]);
  });

  it('legacy K (UX acceptance of #538): a revision draft shows what it changes against the published version before Publish', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.get',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            version: 1,
          },
          {
            gatekeeperId: 'gk-1',
            name: 'stock.get',
            status: 'draft',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            version: 2,
            governanceChange: {
              before: governanceFields({
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              after: governanceFields({
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              direction: 'neutral',
            },
            definitionChange: {
              changedFields: ['binding', 'params_schema'],
              paramsAdded: [{ name: 'warehouse', in: 'query', required: false }],
              paramsRemoved: [{ name: 'unit', required: true }],
              paramsChanged: [{ name: 'sku', in: 'header', required: true }],
            },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http, 'operations', 'gk-1::stock.get@draft');
    const detail = await screen.findByTestId('catalog-detail');
    const diff = await within(detail).findByTestId('operation-revision-diff');
    expect(diff.textContent).toContain('和已发布版本相比');
    expect(
      within(diff)
        .getAllByTestId('operation-revision-diff-line')
        .map((line) => line.textContent),
    ).toEqual([
      '参数：+warehouse（query，可选）',
      '参数：−unit（必填）',
      '参数：~sku（header，必填）',
      // params_schema is spelled out param by param above; the binding only by name.
      '调用目标变了',
    ]);
    // The published row has no diff of its own.
    const rows = screen.getAllByTestId('catalog-row');
    await selectRow(rows[0] as HTMLElement);
    expect(screen.queryByTestId('operation-revision-diff')).toBeNull();
  });

  it('console G4 (legacy 219): a draft held back for a gate-owned param says why before anyone clicks Publish; once the gate’s manifest is fixed the rewrite is one click, and says what it did', async () => {
    let rewritten = false;
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            ...HELD_DRAFT,
            ...(rewritten
              ? {}
              : { gateOwnedParams: [{ param: 'Authorization', location: 'header' }] }),
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => heldPreview(true),
      refresh_operation_governance: (params) => {
        expect(params).toEqual({
          gatekeeperId: 'gk-1',
          operationNames: ['stock.reserve'],
          manifestDigest: 'digest-1',
        });
        rewritten = true;
        return {
          gatekeeperId: 'gk-1',
          refreshed: [],
          revisionDrafts: [{ name: 'stock.reserve', version: 1 }],
          unchanged: [],
        };
      },
    });
    // The same key the bulk publish's held-drafts notice links to.
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const detail = await screen.findByTestId('catalog-detail');
    const notice = await within(detail).findByTestId('operation-gate-owned-params');
    expect(notice.textContent).toContain('发布不了');
    expect(notice.textContent).toContain('Authorization（请求头）');
    // Publishing could only end in 400 gate_owned_params: no button that leads there.
    expect(within(detail).queryByRole('button', { name: '发布' })).toBeNull();
    const rewrite = await within(notice).findByTestId('operation-gate-owned-rewrite');
    expect(rewrite.textContent).toBe('按门的最新清单重写');
    expect((rewrite as HTMLButtonElement).disabled).toBe(false);
    // UX acceptance of #567 P3: the button is right here — not "go to Systems & access".
    expect(notice.textContent).toContain('点下面的「按门的最新清单重写」');
    expect(notice.textContent).not.toContain('与门公告对齐');

    fireEvent.click(rewrite);
    const confirm = await screen.findByTestId('operation-gate-owned-rewrite-confirm');
    // Legacy 280: the confirm reuses the preview that decided the button — one read, not two.
    expect(http.calls.filter((call) => call.name === 'preview_gate_instance_enable')).toHaveLength(
      1,
    );
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const receipt = await screen.findByTestId('operation-rewritten');
    expect(receipt.textContent).toContain('已按门的最新清单重写这份草稿');
    expect(receipt.textContent).toContain('Authorization（请求头）');
    expect(screen.queryByTestId('operation-gate-owned-params')).toBeNull();
    expect(
      within(screen.getByTestId('catalog-detail')).getByRole('button', { name: '发布' }),
    ).toBeTruthy();
  });

  it('UX acceptance of #567 P2: while the gate’s manifest still declares the param, the rewrite is greyed out and says what it waits for', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { ...HELD_DRAFT, gateOwnedParams: [{ param: 'Authorization', location: 'header' }] },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => heldPreview(false),
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const waiting = await screen.findByTestId('operation-gate-owned-rewrite-waiting');
    expect(waiting.textContent).toContain('门的清单仍声明这些参数');
    const rewrite = screen.getByTestId('operation-gate-owned-rewrite') as HTMLButtonElement;
    expect(rewrite.disabled).toBe(true);
    expect(rewrite.getAttribute('aria-describedby')).toBe(waiting.id);
    fireEvent.click(rewrite);
    expect(http.calls.some((call) => call.name === 'refresh_operation_governance')).toBe(false);
  });

  it('UX acceptance of #567 P3: two gates declaring the same Operation name are told apart by gate in the list', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'orders.lookup', status: 'draft' },
          { gatekeeperId: 'gk-2', name: 'orders.lookup', status: 'draft' },
          { gatekeeperId: 'gk-1', name: 'stock.get', status: 'published' },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findAllByTestId('catalog-row');
    // Batch 14b: every row names its system, not only the ones another gate also declares.
    expect(screen.getByTestId('catalog-row-gate-gk-1::orders.lookup').textContent).toBe('gk-1');
    expect(screen.getByTestId('catalog-row-gate-gk-2::orders.lookup').textContent).toBe('gk-2');
    expect(screen.getByTestId('catalog-row-gate-gk-1::stock.get').textContent).toBe('gk-1');
  });

  it('review #501 on #571 ①: a held draft someone proposed is never rewritten by the gate, so the rewrite is not offered and the text says who has to fix it', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { ...HELD_DRAFT, gateOwnedParams: [{ param: 'Authorization', location: 'header' }] },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => ({
        ...heldPreview(true),
        operationsToImport: [
          {
            name: 'stock.reserve',
            mode: 'execute',
            blastRadius: 'medium',
            autoApprovable: false,
            pendingDraft: { rewritable: false, fromGate: false },
          },
        ],
      }),
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('提议者去掉这些参数后重新提议'));
    expect(notice.textContent).not.toContain('门的清单还没改');
    expect(screen.queryByTestId('operation-gate-owned-rewrite')).toBeNull();
    expect(screen.queryByTestId('operation-gate-owned-rewrite-waiting')).toBeNull();
  });

  it('review #501 on #571 ①: when the gate no longer announces the Operation, nothing can be rewritten and the text says so', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { ...HELD_DRAFT, gateOwnedParams: [{ param: 'Authorization', location: 'header' }] },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => ({ ...heldPreview(false), operationsToImport: [] }),
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('门的当前清单里已经没有这个'));
    expect(notice.textContent).not.toContain('门的清单还没改');
    expect(screen.queryByTestId('operation-gate-owned-rewrite')).toBeNull();
  });

  it('legacy 278: a held draft the gate no longer announces points at Discard, and Discard takes it out of the catalog — kept, not deleted', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_operations: () => {
        listed += 1;
        return {
          items:
            listed === 1
              ? [
                  {
                    ...HELD_DRAFT,
                    version: 2,
                    gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
                  },
                ]
              : [],
        };
      },
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => ({ ...heldPreview(false), operationsToImport: [] }),
      discard_operation_draft: (params) => {
        expect(params).toEqual({
          gatekeeperId: 'gk-1',
          name: 'stock.reserve',
          version: 2,
          draftDigest: 'sha256:held-draft',
          reason: 'The gate dropped it.',
        });
        return { gatekeeperId: 'gk-1', name: 'stock.reserve', version: 2, status: 'discarded' };
      },
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() =>
      expect(notice.textContent).toContain(
        '草稿不会被调用。不再需要的话，可以用下面的「丢弃」把它移出目录。',
      ),
    );
    expect(notice.textContent).not.toContain('可以不管它');

    fireEvent.click(
      await screen.findByTestId('operation-discard-confirm-gk-1::stock.reserve-trigger'),
    );
    expect(http.calls.some((c) => c.name === 'discard_operation_draft')).toBe(false);
    const confirm = await screen.findByTestId('operation-discard-confirm-gk-1::stock.reserve');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('stock.reserve v2');
    // Not the other registries' "deleted for good": an Operation draft is kept and marked.
    expect(confirm.textContent).toContain('它不会被删除');
    expect(confirm.textContent).not.toContain('无法恢复');
    fireEvent.change(within(confirm).getByRole('textbox'), {
      target: { value: 'The gate dropped it.' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'discard_operation_draft')).toBe(true),
    );
    await waitFor(() => expect(listed).toBe(2));
  });

  it.each([
    ['the owner, on a gate-imported draft', 'owner', 'p-owner', true],
    ['a builder, on a draft they proposed', 'builder', 'p-me', true],
    ['a builder, on the owner’s imported draft', 'builder', 'p-owner', false],
    ['a member', 'member', 'p-me', false],
  ] as const)(
    'legacy 278: Discard on an Operation draft for %s → offered: %s',
    async (_label, role, proposedBy, offered) => {
      const http = scriptedHttp({
        get_workspace: () => ({
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 3,
          gatekeeperCount: 1,
          caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
        }),
        list_operations: () => ({
          items: [{ ...HELD_DRAFT, version: 1, proposedBy }],
        }),
        get_operation_stats: () => ({ items: [] }),
      });
      renderPage(http);
      const row = await screen.findByTestId('catalog-row');
      await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
      const detail = await selectRow(row);
      await waitFor(() =>
        expect(
          within(detail).queryByTestId('operation-discard-confirm-gk-1::stock.reserve-trigger') !==
            null,
        ).toBe(offered),
      );
    },
  );

  it('review #493 on #583: a draft revised since it was listed is not discarded — the toast says nothing was written and the catalog reloads it', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_operations: () => {
        listed += 1;
        return { items: [{ ...HELD_DRAFT, version: 1, proposedBy: 'p-owner' }] };
      },
      get_operation_stats: () => ({ items: [] }),
      discard_operation_draft: () =>
        Promise.reject(
          new HttpError('capability_error', 'changed after it was read', 'draft_changed'),
        ),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(
      await within(detail).findByTestId('operation-discard-confirm-gk-1::stock.reserve-trigger'),
    );
    const confirm = await screen.findByTestId('operation-discard-confirm-gk-1::stock.reserve');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('这份草稿在你查看之后被修改过，本次没有写入任何内容');
    await waitFor(() => expect(listed).toBe(2));
  });

  it('review #493 on #583: Publish sends the draftDigest of the draft shown', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            version: 1,
            draftDigest: 'sha256:shown',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () => ({}),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /发布/ }));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'publish_operation')?.params).toEqual({
        gatekeeperId: 'gk-1',
        name: 'docker.restart',
        draftDigest: 'sha256:shown',
      }),
    );
  });

  it('UX acceptance of #583 (P3-2): a held draft of an Operation the gate dropped (not yet adopted) reads as gone — no rewrite offered', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { ...HELD_DRAFT, gateOwnedParams: [{ param: 'Authorization', location: 'header' }] },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => ({
        ...heldPreview(false),
        awaitingPlatformAdoption: {
          announcedAt: '2026-10-16T00:00:00Z',
          operations: ['stock.reserve'],
          dropped: ['stock.reserve'],
        },
      }),
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('门的当前清单里已经没有这个'));
    expect(notice.textContent).not.toContain('门的清单还没改');
    expect(screen.queryByTestId('operation-gate-owned-rewrite')).toBeNull();
  });

  it('legacy 278: a published Operation is never offered Discard (it is deprecated instead)', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', version: 1 }],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByRole('button', { name: /弃用/ })).toBeTruthy();
    expect(within(detail).queryByRole('button', { name: /丢弃/ })).toBeNull();
  });

  it('review #501 on #573: a rewrite that would change other fields but keep the gate-owned param stays greyed out', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { ...HELD_DRAFT, gateOwnedParams: [{ param: 'Authorization', location: 'header' }] },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => {
        const preview = heldPreview(false);
        return {
          ...preview,
          operationsToImport: preview.operationsToImport.map((row) => ({
            ...row,
            blastRadius: 'high',
            pendingDraft: { rewritable: true, fromGate: true },
          })),
        };
      },
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    await screen.findByTestId('operation-gate-owned-rewrite-waiting');
    const rewrite = screen.getByTestId('operation-gate-owned-rewrite') as HTMLButtonElement;
    expect(rewrite.disabled).toBe(true);
  });

  it('UX acceptance of #573 P3-1: a proposed name the gate never announced is a proposal, not one the gate stopped announcing', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'refunds.lookup',
            status: 'draft',
            origin: 'human',
            gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [LINKED_INSTANCE] }),
      preview_gate_instance_enable: () => ({ ...heldPreview(false), operationsToImport: [] }),
    });
    renderPage(http, 'operations', 'gk-1::refunds.lookup');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('提议者去掉这些参数后重新提议'));
    expect(notice.textContent).not.toContain('门的当前清单里已经没有这个');
    expect(screen.queryByTestId('operation-gate-owned-rewrite')).toBeNull();
  });

  it('UX acceptance of #571 P3-2: rows of one Operation listed more than once say their version; a single row does not', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'stock.get', status: 'published', version: 3 },
          { gatekeeperId: 'gk-1', name: 'stock.get', status: 'deprecated', version: 2 },
          { gatekeeperId: 'gk-1', name: 'stock.get', status: 'deprecated', version: 1 },
          { gatekeeperId: 'gk-1', name: 'orders.list', status: 'published', version: 1 },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findAllByTestId('catalog-row');
    expect(screen.getByTestId('catalog-row-version-gk-1::stock.get').textContent).toBe('v3');
    expect(screen.getByTestId('catalog-row-version-gk-1::stock.get@v2').textContent).toBe('v2');
    expect(screen.getByTestId('catalog-row-version-gk-1::stock.get@v1').textContent).toBe('v1');
    expect(screen.queryByTestId('catalog-row-version-gk-1::orders.list')).toBeNull();
  });

  it('review #501 on #571 ②: two gates with the same display name are told apart in the list’s gate label', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'orders.lookup', status: 'draft' },
          { gatekeeperId: 'gk-2', name: 'orders.lookup', status: 'draft' },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-1', name: 'orders' },
          { id: 'gk-2', name: 'orders' },
        ],
      }),
    });
    renderPage(http);
    await waitFor(() =>
      expect(
        within(screen.getByTestId('catalog-row-gate-gk-1::orders.lookup')).queryByTestId(
          'same-name-id',
        ),
      ).not.toBeNull(),
    );
    const first = screen.getByTestId('catalog-row-gate-gk-1::orders.lookup');
    const second = screen.getByTestId('catalog-row-gate-gk-2::orders.lookup');
    expect(first.textContent).toContain('orders');
    expect(within(second).getByTestId('same-name-id')).toBeTruthy();
    expect(first.textContent).not.toBe(second.textContent);
  });

  it('legacy 214: on a gate the workspace connected itself, the held draft is rewritten from what the gate describes now', async () => {
    const refreshes: Record<string, unknown>[] = [];
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.reserve',
            status: 'draft',
            origin: 'import',
            gateOwnedParams: [{ param: 'access_token', location: 'query' }],
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [] }),
      preview_gatekeeper_resync: () => ({
        gatekeeperId: 'gk-1',
        manifestDigest: 'digest-1',
        operationsToImport: [
          {
            name: 'stock.reserve',
            mode: 'execute',
            blastRadius: 'medium',
            autoApprovable: false,
            pendingDraft: { rewritable: true, fromGate: true },
          },
        ],
        operationsAlreadyPresent: [],
        notDescribed: [],
      }),
      refresh_operation_governance: (params) => {
        refreshes.push(params as Record<string, unknown>);
        return {
          gatekeeperId: 'gk-1',
          refreshed: [],
          revisionDrafts: [{ name: 'stock.reserve', version: 1 }],
          unchanged: [],
        };
      },
    });
    // The same key the bulk publish's held-drafts notice links to.
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('重启门'));
    expect(notice.textContent).not.toContain('重新接入');
    expect(notice.textContent).not.toContain('与门公告对齐');
    fireEvent.click(await screen.findByTestId('operation-gate-owned-resync'));
    const confirm = await screen.findByTestId('operation-gate-owned-resync-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(refreshes).toHaveLength(1));
    expect(refreshes[0]).toEqual({
      gatekeeperId: 'gk-1',
      operationNames: ['stock.reserve'],
      manifestDigest: 'digest-1',
    });
  });

  it('legacy 214: a proposal on a self-connected gate is never offered the re-read', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.reserve',
            status: 'draft',
            origin: 'agent',
            gateOwnedParams: [{ param: 'access_token', location: 'query' }],
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_available_gate_instances: () => ({ items: [] }),
    });
    renderPage(http, 'operations', 'gk-1::stock.reserve');
    const notice = await screen.findByTestId('operation-gate-owned-params');
    await waitFor(() => expect(notice.textContent).toContain('智能体或成员提议的'));
    expect(screen.queryByTestId('operation-gate-owned-resync')).toBeNull();
  });

  it('legacy K: a revision draft whose definition and classification match says so', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.get',
            status: 'draft',
            version: 2,
            governanceChange: {
              before: governanceFields({
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              after: governanceFields({
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              direction: 'neutral',
            },
            definitionChange: {
              changedFields: [],
              paramsAdded: [],
              paramsRemoved: [],
              paramsChanged: [],
            },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http, 'operations', 'gk-1::stock.get@draft');
    const diff = await screen.findByTestId('operation-revision-diff');
    // Legacy 614: it says what it compared — with no published row listed, not the description.
    expect(diff.textContent).toContain('治理字段和执行定义都和已发布版本相同');
    expect(diff.textContent).not.toContain('没有差异');
  });

  it('legacy 848: a revision with no definition comparison does not blame this version alone', async () => {
    const fields = governanceFields({ mode: 'observe', blastRadius: 'low', autoApprovable: true });
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.get',
            status: 'draft',
            version: 2,
            // The kernel leaves `definitionChange` out when either side does not parse — after an
            // unreadable published version, the corrected revision.
            governanceChange: { before: fields, after: fields, direction: 'neutral' },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    const first = renderPage(http, 'operations', 'gk-1::stock.get@draft');
    const diff = await screen.findByTestId('operation-revision-diff');
    expect(diff.textContent).toContain('读不出这一版或已发布版本的定义');
    first.unmount();

    // UX P2-1 of #1459: it stays a line of its own when the revision also changes its description.
    renderPage(
      scriptedHttp({
        list_operations: () => ({
          items: [
            {
              gatekeeperId: 'gk-1',
              name: 'stock.get',
              status: 'published',
              mode: 'observe',
              blastRadius: 'low',
              autoApprovable: true,
              version: 1,
            },
            {
              gatekeeperId: 'gk-1',
              name: 'stock.get',
              status: 'draft',
              mode: 'observe',
              blastRadius: 'low',
              autoApprovable: true,
              version: 2,
              description: 'Reads the stock level.',
              governanceChange: { before: fields, after: fields, direction: 'neutral' },
            },
          ],
        }),
        get_operation_stats: () => ({ items: [] }),
      }),
      'operations',
      'gk-1::stock.get@draft',
    );
    const both = await screen.findByTestId('operation-revision-diff');
    expect(
      within(both)
        .getAllByTestId('operation-revision-diff-line')
        .map((line) => line.textContent),
    ).toEqual(['读不出这一版或已发布版本的定义，没法比较执行定义。', '说明变了']);
  });

  it('legacy 614: a revision draft that only rewrites its description says so; one that keeps it says all three match', async () => {
    const fields = governanceFields({ mode: 'observe', blastRadius: 'low', autoApprovable: true });
    const rowsWith = (draftDescription: string) => [
      {
        gatekeeperId: 'gk-1',
        name: 'stock.get',
        status: 'published',
        mode: 'observe',
        blastRadius: 'low',
        autoApprovable: true,
        version: 1,
        description: 'Reads the stock level.',
      },
      {
        gatekeeperId: 'gk-1',
        name: 'stock.get',
        status: 'draft',
        mode: 'observe',
        blastRadius: 'low',
        autoApprovable: true,
        version: 2,
        description: draftDescription,
        governanceChange: { before: fields, after: fields, direction: 'neutral' },
        definitionChange: {
          changedFields: [],
          paramsAdded: [],
          paramsRemoved: [],
          paramsChanged: [],
        },
      },
    ];
    const httpWith = (draftDescription: string) =>
      scriptedHttp({
        list_operations: () => ({ items: rowsWith(draftDescription) }),
        get_operation_stats: () => ({ items: [] }),
      });
    const first = renderPage(
      httpWith('Reads the stock level of one SKU.'),
      'operations',
      'gk-1::stock.get@draft',
    );
    const diff = await screen.findByTestId('operation-revision-diff');
    expect(
      within(diff)
        .getAllByTestId('operation-revision-diff-line')
        .map((line) => line.textContent),
    ).toEqual(['说明变了']);
    // #1432 UX P3-1: what the published version said, so the reviewer sees what was rewritten.
    expect(
      within(diff).getByTestId('operation-revision-diff-published-description').textContent,
    ).toMatch(/^已发布版本的说明：Reads the stock level\.$/);
    expect(diff.textContent).not.toContain('相同');
    first.unmount();

    renderPage(httpWith('Reads the stock level.'), 'operations', 'gk-1::stock.get@draft');
    const same = await screen.findByTestId('operation-revision-diff');
    expect(same.textContent).toContain('治理字段、执行定义和说明都和已发布版本相同');
    expect(within(same).queryByTestId('operation-revision-diff-line')).toBeNull();
    expect(within(same).queryByTestId('operation-revision-diff-published-description')).toBeNull();
  });

  it('legacy K (UX acceptance of #538): publishing a revision draft follows it to the version now in effect and says which version', async () => {
    let published = false;
    const http = scriptedHttp({
      list_operations: () => ({
        items: published
          ? [
              {
                gatekeeperId: 'gk-1',
                name: 'stock.get',
                status: 'published',
                version: 2,
              },
              {
                gatekeeperId: 'gk-1',
                name: 'stock.get',
                status: 'deprecated',
                version: 1,
              },
            ]
          : [
              { gatekeeperId: 'gk-1', name: 'stock.get', status: 'published', version: 1 },
              {
                gatekeeperId: 'gk-1',
                name: 'stock.get',
                status: 'draft',
                version: 2,
                governanceChange: {
                  before: governanceFields({
                    mode: 'observe',
                    blastRadius: 'low',
                    autoApprovable: true,
                  }),
                  after: governanceFields({
                    mode: 'observe',
                    blastRadius: 'low',
                    autoApprovable: true,
                  }),
                  direction: 'neutral',
                },
              },
            ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () => {
        published = true;
        return {};
      },
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderPage(http, 'operations', 'gk-1::stock.get@draft');
      const detail = await screen.findByTestId('catalog-detail');
      fireEvent.click(await within(detail).findByRole('button', { name: /发布/ }));
      const toast = await screen.findByTestId('toast');
      expect(toast.textContent).toMatch(/stock\.get 已发布 v2/);
      // The detail now shows the published version, never 「未找到」.
      await waitFor(() =>
        expect(screen.getByTestId('operation-detail').getAttribute('data-operation-key')).toBe(
          'gk-1::stock.get',
        ),
      );
      expect(screen.getByTestId('operation-detail').textContent).not.toContain('未找到');
      // The retired version and the one in effect are listed with keys of their own.
      await waitFor(() => expect(screen.getAllByTestId('catalog-row')).toHaveLength(2));
      expect(consoleError.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(
        false,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('Operations: renders usage counters from get_operation_stats, and says a row with no matching stats was not called', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' },
          { gatekeeperId: 'gk-1', name: 'docker.no_stats', status: 'published' },
        ],
      }),
      get_operation_stats: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            operationName: 'docker.restart',
            calls: 12,
            approved: 3,
            rejected: 1,
            autoApproved: 8,
            failed: 0,
            lastCalledAt: new Date().toISOString(),
          },
        ],
      }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    expect(rows).toHaveLength(2);
    // console redesign P3-5: usage moved from the row into the detail pane (rows show only name +
    // description now) — select each row in turn and read it there.
    const detail1 = await selectRow(rows[0] as HTMLElement);
    expect(within(detail1).getByTestId('catalog-row-usage').textContent).toContain('12');
    expect(within(detail1).getByTestId('catalog-row-usage').textContent).toContain('3');
    const detail2 = await selectRow(rows[1] as HTMLElement);
    expect(within(detail2).getByTestId('catalog-row-usage').textContent).toBe(
      '近 30 天没有调用过。',
    );
  });

  it('Operations: a get_operation_stats failure says the counts were not read, without blocking the list', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
      }),
      get_operation_stats: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    expect(within(detail).getByTestId('catalog-row-usage').textContent).toBe('调用次数没有读到。');
  });

  it('Workers tab: only offers Deprecate (list_worker_definitions never returns drafts)', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    expect(within(detail).queryByRole('button', { name: /发布/ })).toBeNull();
    expect(within(detail).getByRole('button', { name: /弃用/ })).toBeTruthy();
  });

  describe('Workers tab: the gates the reader’s entry agent cannot hand a published Worker (legacy 633)', () => {
    const gate = (gateId: string, name: string, overrides: Record<string, unknown> = {}) => ({
      gateId,
      name,
      granted: true,
      publishedOperationCount: 1,
      observeOperationCount: 1,
      executeOperationCount: 1,
      disabledOperations: [],
      definitionMismatch: [],
      excludedByPolicy: false,
      excludedByProfile: false,
      inEntryScope: true,
      workerDefinitionIds: [],
      status: 'direct',
      ...overrides,
    });
    const definitions = () => ({
      items: [
        {
          id: 'wd-1',
          version: 2,
          kind: 'worker',
          status: 'published',
          definition: { name: 'Fixer', gates: ['gk-1', 'gk-2', 'gk-3'] },
        },
      ],
    });
    const gates = [
      gate('gk-1', 'prod-docker'),
      gate('gk-2', 'billing', { granted: false, inEntryScope: false, status: 'unreachable' }),
      gate('gk-3', 'crm', { excludedByPolicy: true, inEntryScope: false, status: 'unreachable' }),
    ];

    it('tags each gate it cannot hand on and says why, with the fix, while the Worker can still be delegated', async () => {
      const http = scriptedHttp({
        list_worker_definitions: definitions,
        execution_readiness: () => ({
          principalId: 'p-1',
          ready: true,
          missing: [],
          gates,
          workers: [
            {
              definitionId: 'wd-1',
              version: 2,
              name: 'Fixer',
              delegable: true,
              reachableGateCount: 1,
              blockedBy: [],
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      const notice = await within(detail).findByTestId('worker-detail-gate-gaps');
      expect(notice.textContent).toContain(
        '你的智能体能委派这一版，但委派出去的 Worker 用不了下面的门',
      );
      const lines = within(notice).getAllByTestId('worker-detail-gate-gap');
      expect(lines).toHaveLength(2);
      expect(lines[0]?.textContent).toContain('门「billing」还没有授权给你的');
      expect(lines[1]?.textContent).toContain(
        '门「crm」已经授权给你，但工作区策略的门上限没有包含它',
      );
      const tags = within(within(detail).getByTestId('worker-detail-gates')).getAllByTestId(
        'worker-detail-gate-gap-tag',
      );
      expect(
        tags.map((tag) => tag.closest('[data-gate-id]')?.getAttribute('data-gate-id')),
      ).toEqual(['gk-2', 'gk-3']);
      expect(tags.map((tag) => tag.textContent)).toEqual(['未授权', '工作区策略未包含']);
    });

    it('C-011: a gate the workspace disconnected says so, and leads to where it is reconnected', async () => {
      const off = {
        granted: false,
        inEntryScope: false,
        status: 'unreachable',
        reason: 'detached',
      };
      const http = scriptedHttp({
        list_worker_definitions: definitions,
        execution_readiness: () => ({
          principalId: 'p-1',
          ready: false,
          missing: [],
          gates: [
            gate('gk-1', 'prod-docker'),
            gate('gk-2', 'billing', off),
            gate('gk-3', 'crm', off),
          ],
          workers: [
            {
              definitionId: 'wd-1',
              version: 2,
              name: 'Fixer',
              delegable: false,
              reachableGateCount: 0,
              blockedBy: [{ code: 'detached', gateId: 'gk-2', workerDefinitionId: 'wd-1' }],
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      const notice = await within(detail).findByTestId('worker-detail-gate-gaps');
      const lines = within(notice).getAllByTestId('worker-detail-gate-gap');
      expect(lines.map((line) => line.textContent)).toEqual([
        expect.stringContaining('它要在「billing」上执行动作，但工作区已断开这个系统。'),
        expect.stringContaining('工作区已断开「crm」，接回并重新授权后才能用。'),
      ]);
      for (const [index, id] of ['gk-2', 'gk-3'].entries()) {
        const link = within(lines[index] as HTMLElement).getByRole('link', { name: '去重新接回' });
        expect(link.getAttribute('href')).toBe(`#/govern/systems/${id}`);
      }
      expect(
        within(detail)
          .getAllByTestId('worker-detail-gate-gap-tag')
          .map((tag) => tag.textContent),
      ).toEqual(['已断开', '已断开']);
    });

    it('says the reader’s entry agent cannot delegate the version at all when readiness says so', async () => {
      const http = scriptedHttp({
        list_worker_definitions: definitions,
        execution_readiness: () => ({
          principalId: 'p-1',
          ready: false,
          missing: [{ code: 'no_grant', gateId: 'gk-2' }],
          gates,
          workers: [
            {
              definitionId: 'wd-1',
              version: 2,
              name: 'Fixer',
              delegable: false,
              reachableGateCount: 0,
              blockedBy: [
                { code: 'no_grant', gateId: 'gk-2', workerDefinitionId: 'wd-1' },
                { code: 'excluded_by_profile', workerDefinitionId: 'wd-1' },
              ],
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      const notice = await within(detail).findByTestId('worker-detail-gate-gaps');
      expect(notice.textContent).toContain('你的智能体现在委派不了这一版');
      // UX acceptance of #1523 P2-1: what stops the delegation comes first, naming this Worker,
      // then a gate it needs to act on; the gate that only goes missing is listed apart, after.
      const blocking = within(
        within(notice).getByTestId('worker-detail-gate-gaps-blocking'),
      ).getAllByTestId('worker-detail-gate-gap');
      expect(blocking.map((line) => line.textContent)).toEqual([
        expect.stringContaining('这个 Worker 在「我的智能体」里被取消了勾选'),
        expect.stringContaining('它要在门「billing」上执行动作，但这个门还没有授权给你的'),
      ]);
      expect(notice.textContent).toContain('另外，委派出去后它也用不了这些门');
      const unusable = within(
        within(notice).getByTestId('worker-detail-gate-gaps-unusable'),
      ).getAllByTestId('worker-detail-gate-gap');
      expect(unusable).toHaveLength(1);
      expect(unusable[0]?.textContent).toContain('门「crm」已经授权给你');
    });

    it('tells a member who to ask once, under the list, when every line is the owner’s to fix', async () => {
      const http = scriptedHttp({
        get_workspace: () => ({
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 2,
          gatekeeperCount: 0,
          caller: { id: 'p-member', role: 'member', displayName: 'member', kind: 'human' },
        }),
        list_worker_definitions: definitions,
        execution_readiness: () => ({
          principalId: 'p-member',
          ready: true,
          missing: [],
          gates,
          workers: [
            {
              definitionId: 'wd-1',
              version: 2,
              name: 'Fixer',
              delegable: true,
              reachableGateCount: 1,
              blockedBy: [],
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      const notice = await within(detail).findByTestId('worker-detail-gate-gaps');
      const ask = await within(notice).findByTestId('worker-detail-gate-gaps-ask');
      expect(ask.textContent).toContain('请联系他们');
      expect(within(notice).queryAllByTestId('execution-readiness-ask')).toHaveLength(0);
      expect(within(notice).queryAllByTestId('execution-readiness-fix')).toHaveLength(0);
    });

    it('says nothing when every gate goes through', async () => {
      const http = scriptedHttp({
        list_worker_definitions: definitions,
        execution_readiness: () => ({
          principalId: 'p-1',
          ready: true,
          missing: [],
          gates: [gate('gk-1', 'prod-docker'), gate('gk-2', 'billing'), gate('gk-3', 'crm')],
          workers: [
            {
              definitionId: 'wd-1',
              version: 2,
              name: 'Fixer',
              delegable: true,
              reachableGateCount: 3,
              blockedBy: [],
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      await waitFor(() =>
        expect(http.calls.filter((c) => c.name === 'execution_readiness').length).toBeGreaterThan(
          0,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(within(detail).queryByTestId('worker-detail-gate-gaps')).toBeNull();
      expect(within(detail).queryAllByTestId('worker-detail-gate-gap-tag')).toHaveLength(0);
    });
  });

  it('Workers tab: names the gates a Worker acts on, linked to each gate (legacy 441)', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer', gates: ['gk-1', 'gk-gone'] },
          },
          {
            id: 'wd-2',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Idle' },
          },
        ],
      }),
      list_gatekeepers: () => ({ items: [{ id: 'gk-1', name: 'prod-docker' }] }),
    });
    renderPage(http, 'workers');
    const [fixer, idle] = await screen.findAllByTestId('catalog-row');
    const detail = await selectRow(fixer as HTMLElement);
    const gates = await within(detail).findByTestId('worker-detail-gates');
    await waitFor(() => expect(gates.textContent).toContain('prod-docker'));
    const link = within(gates).getByRole('link', { name: /prod-docker/ });
    expect(link.getAttribute('href')).toBe('#/govern/systems/gk-1');
    // A gate the directory does not know still shows, unlinked, by its id.
    expect(gates.querySelectorAll('a')).toHaveLength(1);
    expect(gates.textContent).toContain('gk-gone');
    const none = await selectRow(idle as HTMLElement);
    expect(within(none).getByTestId('worker-detail-gates-none').textContent).toMatch(
      /不能对任何系统动手/,
    );
  });

  it('Workers tab: an entry definition reads field by field, not only as JSON (legacy 472)', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-entry',
            version: 2,
            kind: 'entry',
            status: 'published',
            definition: {
              systemPrompt: 'You are the entry agent.\nAnswer briefly.',
              capabilities: ['propose_goal', 'own_tool'],
              egressDeny: ['internal.example'],
            },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const [entry] = await screen.findAllByTestId('catalog-row');
    const detail = await selectRow(entry as HTMLElement);
    expect(within(detail).getByTestId('worker-detail-prompt').textContent).toMatch(
      /^2 行，点开查看You are the entry agent\./,
    );
    expect(within(detail).getByTestId('worker-detail-model-default').textContent).toBe(
      '没有指定，使用工作区默认模型',
    );
    const capabilities = within(detail).getByTestId('worker-detail-capabilities');
    expect(capabilities.querySelector('[data-capability="propose_goal"]')?.textContent).toMatch(
      /^提议目标 propose_goal$/,
    );
    // A name the console has no words for shows as itself, once.
    expect(capabilities.querySelector('[data-capability="own_tool"]')?.textContent).toBe(
      'own_tool',
    );
    expect(detail.textContent).toContain('能做的事（2）');
    expect(within(detail).getByTestId('worker-detail-egress').textContent).toBe('internal.example');
  });

  it('S11 GO13: a Worker’s detail lists the contract it declares, field by field, and says it is declared only', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-scan',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: {
              name: 'Scanner',
              systemPrompt: 'Scan.',
              outputSchema: {
                type: 'object',
                properties: { hosts: { type: 'array', description: 'Hosts found' } },
                required: ['hosts'],
              },
            },
          },
          {
            id: 'wd-entry',
            version: 1,
            kind: 'entry',
            status: 'published',
            definition: { systemPrompt: 'Entry.', capabilities: [] },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const rows = await screen.findAllByTestId('catalog-row');
    const scanRow = rows.find((row) => row.textContent?.includes('Scanner')) as HTMLElement;
    const detail = await selectRow(scanRow);
    expect(detail.textContent).toContain('输入约定没有声明');
    const output = within(detail).getByTestId('worker-detail-outputSchema');
    const [field] = within(output).getAllByTestId('output-contract-field');
    expect(field?.textContent).toMatch(/^hosts.*必填.*Hosts found$/);
    expect(detail.textContent).toContain('只是声明：计划里的步骤要按它检查输出');
    // An entry definition has no contract to show.
    const entryRow = rows.find((row) => row !== scanRow) as HTMLElement;
    const entry = await selectRow(entryRow);
    expect(entry.textContent).not.toContain('输入约定');
    expect(entry.textContent).not.toContain('输出约定');
  });

  it.each([
    ['an owner', 'owner', false],
    ['a builder, who writes the definitions and may not read the quotas', 'builder', true],
    ['a member, who may not read the quotas either', 'member', false],
  ] as const)(
    'legacy 1123/1141: above the workspace’s cap, a Worker’s detail says the cap is what its Tasks get, for %s — the cap comes with the definitions',
    async (_label, role, opensEditor) => {
      const http = scriptedHttp({
        get_workspace: () => ({
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 3,
          gatekeeperCount: 1,
          caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
        }),
        list_worker_definitions: () => ({
          items: [
            {
              id: 'wd-big',
              version: 1,
              kind: 'worker',
              status: 'published',
              definition: { name: 'Big runner', systemPrompt: 'Run.', tokenBudget: 5_000_000 },
            },
            {
              id: 'wd-long',
              version: 1,
              kind: 'worker',
              status: 'published',
              definition: { name: 'Long runner', systemPrompt: 'Run.', tokenBudget: 600000 },
            },
          ],
          maxTokenBudget: 2_000_000,
        }),
        list_models: () => ({ items: [] }),
      });
      renderPage(http, 'workers');
      const rows = await screen.findAllByTestId('catalog-row');
      const rowOf = (text: string) =>
        rows.find((row) => row.textContent?.includes(text)) as HTMLElement;
      const big = await selectRow(rowOf('Big runner'));
      expect(within(big).getByTestId('worker-detail-token-budget').textContent).toBe(
        '5,000,000 tokens',
      );
      // Legacy 1142 (#1834 UX P3-2): the editor's and the quotas page's word, the number once.
      expect(
        (await within(big).findByTestId('worker-detail-token-budget-capped')).textContent,
      ).toBe('（超过本工作区的声明预算上限，实际按 2,000,000）');
      if (opensEditor) {
        // The next version opens on the declared 5,000,000, held to the cap where it is written.
        fireEvent.click(within(big).getByTestId('catalog-edit-as-draft'));
        const drawer = await screen.findByTestId('worker-editor-drawer');
        expect(within(drawer).getByTestId('wd-token-budget-capped').textContent).toBe(
          '超过本工作区的声明预算上限 2,000,000：委派给它的任务实际按 2,000,000 开跑。',
        );
      } else {
        const long = await selectRow(rowOf('Long runner'));
        expect(within(long).queryByTestId('worker-detail-token-budget-capped')).toBeNull();
      }
      expect(http.calls.some((c) => c.name === 'list_quotas')).toBe(false);
    },
  );

  it('legacy 967 stage 4: a Worker’s detail says the token budget it declares, or that its Tasks take the workspace’s', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-long',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Long runner', systemPrompt: 'Run.', tokenBudget: 600000 },
          },
          {
            id: 'wd-plain',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Plain', systemPrompt: 'Run.' },
          },
          {
            id: 'wd-entry',
            version: 1,
            kind: 'entry',
            status: 'published',
            definition: { systemPrompt: 'Entry.', capabilities: [] },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const rows = await screen.findAllByTestId('catalog-row');
    const rowOf = (text: string) =>
      rows.find((row) => row.textContent?.includes(text)) as HTMLElement;
    const long = await selectRow(rowOf('Long runner'));
    expect(within(long).getByTestId('worker-detail-token-budget').textContent).toBe(
      '600,000 tokens',
    );
    const plain = await selectRow(rowOf('Plain'));
    expect(within(plain).getByTestId('worker-detail-token-budget-default').textContent).toBe(
      '没有声明，按工作区的每任务预算',
    );
    // An entry definition declares no budget.
    const entry = await selectRow(
      rows.find((row) => row !== rowOf('Long runner') && row !== rowOf('Plain')) as HTMLElement,
    );
    expect(entry.textContent).not.toContain('Token 预算');
  });

  it("Workers tab: the entry version in use and a Worker's newest version read apart (legacy 481)", async () => {
    const entry = (version: number, publishedAt: string) => ({
      id: 'wd-entry',
      version,
      kind: 'entry',
      status: 'published',
      publishedAt,
      definition: { systemPrompt: `v${version}` },
    });
    const worker = (id: string, version: number) => ({
      id,
      version,
      kind: 'worker',
      status: 'published',
      publishedAt: '2026-10-01T00:00:00.000Z',
      definition: { name: id },
    });
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          entry(1, '2026-10-01T00:00:00.000Z'),
          entry(3, '2026-10-03T00:00:00.000Z'),
          entry(2, '2026-10-02T00:00:00.000Z'),
          worker('wd-w', 1),
          worker('wd-w', 2),
          worker('wd-x', 1),
        ],
      }),
    });
    renderPage(http, 'workers');
    const entryList = await screen.findByTestId('workers-entry-list');
    const entryRows = within(entryList).getAllByTestId('catalog-row');
    const byVersion = (version: number) =>
      entryRows.find((row) => row.textContent?.includes(`v${version}`)) as HTMLElement;
    // Only the most recently published entry version is in use.
    expect(within(byVersion(3)).getByTestId('worker-in-use').textContent).toBe('生效中');
    expect(within(entryList).getAllByTestId('worker-in-use')).toHaveLength(1);
    for (const version of [1, 2]) {
      expect(within(byVersion(version)).getByTestId('worker-not-in-use').textContent).toBe(
        ' · 未生效',
      );
    }
    const old = await selectRow(byVersion(1));
    expect(within(old).getByTestId('worker-detail-not-in-use').textContent).toMatch(
      /智能体用的是 v3。/,
    );
    fireEvent.click(within(old).getByTestId('worker-detail-open-in-use'));
    const inUse = await screen.findByTestId('worker-detail-in-use');
    const opened = inUse.closest('[data-worker-key]') as HTMLElement;
    expect(opened.getAttribute('data-worker-key')).toBe('wd-entry@3');
    // UX acceptance of #763 (P2-1): focus on the opened version's title, not the page.
    await waitFor(() =>
      expect(document.activeElement).toBe(opened.querySelector('.catalog-detail-title')),
    );

    const workerList = screen.getByTestId('catalog-list');
    const marks = within(workerList)
      .getAllByTestId('catalog-row')
      .map((row) => [
        row.textContent?.match(/wd-[wx]/)?.[0],
        row.querySelector('[data-testid="worker-family-version"]')?.textContent ?? null,
      ]);
    expect(marks).toEqual([
      ['wd-w', ' · 较早版本'],
      ['wd-w', ' · 最新版'],
      ['wd-x', null],
    ]);
    const earlier = await selectRow(
      within(workerList).getAllByTestId('catalog-row')[0] as HTMLElement,
    );
    expect(within(earlier).getByTestId('worker-detail-earlier-version').textContent).toMatch(
      /更新的已发布版本 v2/,
    );
    fireEvent.click(within(earlier).getByTestId('worker-detail-open-latest'));
    await waitFor(() => {
      const title = document.activeElement as HTMLElement;
      expect(title.classList.contains('catalog-detail-title')).toBe(true);
      expect(title.closest('[data-worker-key]')?.getAttribute('data-worker-key')).toBe('wd-w@2');
    });
  });

  // S8 W1-A7 (audit S13): 弃用 Deprecate used to be a plain button with no confirmation at all —
  // now a medium `kit/confirm` anchored to itself; the capability fires only once confirmed.
  it('Operations: Deprecate opens a medium confirm next to the button; deprecate_operation fires only on confirm', async () => {
    let callCount = 0;
    const http = scriptedHttp({
      list_operations: () => {
        callCount += 1;
        return {
          items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
        };
      },
      get_operation_stats: () => ({ items: [] }),
      deprecate_operation: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1', name: 'docker.restart' });
        return {};
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));

    expect(http.calls.some((c) => c.name === 'deprecate_operation')).toBe(false);
    const confirm = await screen.findByTestId('operation-deprecate-confirm-gk-1::docker.restart');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('docker.restart');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'deprecate_operation')).toBe(true),
    );
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_operations')).toHaveLength(2),
    );
  });

  it('Operations: a blank description shows "未填写描述"; a non-blank one is shown verbatim', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.stop',
            status: 'published',
            description: 'Stops a container.',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    expect(rows).toHaveLength(2);
    // Batch 14b: the description is the first part of the detail, not a line of the row.
    const blank = await selectRow(rows[0] as HTMLElement);
    expect(within(blank).getByTestId('operation-detail-description').textContent).toBe(
      '未填写描述',
    );
    const described = await selectRow(rows[1] as HTMLElement);
    expect(within(described).getByTestId('operation-detail-description').textContent).toBe(
      'Stops a container.',
    );
  });

  it('Operations: 编辑描述 opens a dialog prefilled with the current description; saving calls update_operation_description and refreshes the row', async () => {
    let callCount = 0;
    const http = scriptedHttp({
      list_operations: () => {
        callCount += 1;
        return {
          items: [
            {
              gatekeeperId: 'gk-1',
              name: 'docker.restart',
              status: 'published',
              description: callCount === 1 ? 'old description' : 'new description',
            },
          ],
        };
      },
      get_operation_stats: () => ({ items: [] }),
      update_operation_description: (params) => {
        expect(params).toEqual({
          gatekeeperId: 'gk-1',
          name: 'docker.restart',
          description: 'new description',
        });
        return { gatekeeperId: 'gk-1', name: 'docker.restart', description: 'new description' };
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));

    const dialog = await screen.findByTestId('operation-description-dialog');
    const textarea = within(dialog).getByTestId(
      'operation-description-textarea',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('old description');

    fireEvent.change(textarea, { target: { value: 'new description' } });
    fireEvent.click(within(dialog).getByTestId('operation-description-save'));

    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'update_operation_description')).toBe(true),
    );
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_operations')).toHaveLength(2),
    );
    await waitFor(() =>
      expect(screen.getByTestId('operation-detail-description').textContent).toBe(
        'new description',
      ),
    );
  });

  // Legacy 420: the kernel reads a description out masked; the detail says what `[redacted]` is,
  // and the edit box, which opens on that masked text, says the original is not filled back in.
  it('Operations: a masked description is explained in the detail and in the edit dialog', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'published',
            description: 'restarts it; call with Authorization: [redacted]',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    expect(within(detail).getByTestId('catalog-detail-description-redacted').textContent).toContain(
      '[redacted] 处的内容看起来像密码',
    );
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));
    const dialog = await screen.findByTestId('operation-description-dialog');
    expect(within(dialog).getByTestId('operation-description-redacted').textContent).toContain(
      '原文不会填回来',
    );
  });

  it('Operations: a description refused for a credential says so on the field', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
      }),
      get_operation_stats: () => ({ items: [] }),
      update_operation_description: () => {
        throw new HttpError(
          'capability_error',
          'description carries 1 credential',
          'credentials_in_text',
        );
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));
    const dialog = await screen.findByTestId('operation-description-dialog');
    fireEvent.change(within(dialog).getByTestId('operation-description-textarea'), {
      target: { value: 'call it with TOKEN=abcdefghijklmnopqrstuvwxyz0123' },
    });
    fireEvent.click(within(dialog).getByTestId('operation-description-save'));
    await waitFor(() => expect(within(dialog).getByText(/描述里看起来带了凭据/)).toBeTruthy());
  });

  it('Operations: a description sent back with [redacted] in it is refused on the field (legacy 420)', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'published',
            description: 'restarts it; call with PGPASSWORD=[redacted]',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      update_operation_description: () => {
        throw new HttpError(
          'capability_error',
          'description: the text still holds [redacted]',
          'redacted_text_submitted',
        );
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));
    const dialog = await screen.findByTestId('operation-description-dialog');
    // Prefilled with the description as read: the person rewrites only the masked part.
    expect(
      (within(dialog).getByTestId('operation-description-textarea') as HTMLTextAreaElement).value,
    ).toBe('restarts it; call with PGPASSWORD=[redacted]');
    fireEvent.click(within(dialog).getByTestId('operation-description-save'));
    await waitFor(() =>
      expect(
        within(dialog).getByText(
          /没有保存：描述里还留着 \[redacted\]。把这一段重新写成不带凭据的说明再保存。/,
        ),
      ).toBeTruthy(),
    );
    // UX P3 on #691: focus goes back to the box the error is about, not to the page.
    expect(document.activeElement).toBe(
      within(dialog).getByTestId('operation-description-textarea'),
    );
  });

  it('Operations: the Save button is disabled while the draft is blank', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));
    const dialog = await screen.findByTestId('operation-description-dialog');
    const saveButton = within(dialog).getByTestId(
      'operation-description-save',
    ) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(within(dialog).getByTestId('operation-description-textarea'), {
      target: { value: '   ' },
    });
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(within(dialog).getByTestId('operation-description-textarea'), {
      target: { value: 'a real description' },
    });
    expect(saveButton.disabled).toBe(false);
  });

  // STATUS leftover 123 (D-24): update_operation_description is builder-floor, proposer-or-owner —
  // the description reaches every agent's tool list. The edit control is offered only where the
  // call can succeed.
  it.each([
    ['the owner, on a gate-imported Operation', 'owner', 'p-me', 'p-owner', true],
    ['a builder, on an Operation they proposed', 'builder', 'p-me', 'p-me', true],
    ['a builder, on the owner’s imported Operation', 'builder', 'p-me', 'p-owner', false],
    ['a member', 'member', 'p-me', 'p-me', false],
    ['an operator', 'operator', 'p-me', 'p-owner', false],
  ] as const)(
    'Operations: Edit description for %s → offered: %s',
    async (_label, role, callerId, proposedBy, offered) => {
      const http = scriptedHttp({
        get_workspace: () => ({
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 3,
          gatekeeperCount: 1,
          caller: { id: callerId, role, displayName: 'Me', kind: 'human' },
        }),
        list_operations: () => ({
          items: [
            { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', proposedBy },
          ],
        }),
        get_operation_stats: () => ({ items: [] }),
      });
      renderPage(http);
      const row = await screen.findByTestId('catalog-row');
      await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
      const detail = await selectRow(row);
      await waitFor(() =>
        expect(
          within(detail).queryByTestId('operation-edit-description-gk-1::docker.restart') !== null,
        ).toBe(offered),
      );
    },
  );

  it('Operations: a not_proposer refusal stays on that row — the dialog shows it and the control stays elsewhere', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published' }],
      }),
      get_operation_stats: () => ({ items: [] }),
      update_operation_description: () =>
        Promise.reject(
          new HttpError('capability_error', 'not the proposer of this Operation', 'not_proposer'),
        ),
    });
    renderPage(http);
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('operation-edit-description-gk-1::docker.restart'));
    const dialog = await screen.findByTestId('operation-description-dialog');
    fireEvent.change(within(dialog).getByTestId('operation-description-textarea'), {
      target: { value: 'new description' },
    });
    fireEvent.click(within(dialog).getByTestId('operation-description-save'));
    await within(dialog).findByText(/这一步只能由提议人或工作区所有者来做/);
    // Not a `forbidden`: the capability is not marked denied for the session.
    expect(
      within(detail).queryByTestId('operation-edit-description-gk-1::docker.restart'),
    ).not.toBeNull();
  });

  it('Workers tab: Deprecate opens a medium confirm listing the definition name; deprecate_worker_definition fires only on confirm', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ],
      }),
      deprecate_worker_definition: (params) => {
        expect(params).toEqual({ definitionId: 'wd-1', version: 1 });
        return {};
      },
    });
    renderPage(http, 'workers');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));

    const confirm = await screen.findByTestId('worker-deprecate-confirm-wd-1@1');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('Fixer');
    expect(http.calls.some((c) => c.name === 'deprecate_worker_definition')).toBe(false);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'deprecate_worker_definition')).toBe(true),
    );
  });

  it('legacy 245: deprecating a Worker closes its detail once the lists drop it, never 「未找到」', async () => {
    let deprecated = false;
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: deprecated
          ? []
          : [
              {
                id: 'wd-1',
                version: 1,
                kind: 'worker',
                status: 'published',
                definition: { name: 'Fixer' },
              },
            ],
      }),
      deprecate_worker_definition: () => {
        deprecated = true;
        return {};
      },
    });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const deprecate = within(detail).getByRole('button', { name: /弃用/ });
    deprecate.focus();
    fireEvent.click(deprecate);
    const confirm = await screen.findByTestId('worker-deprecate-confirm-wd-1@1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('catalog-row')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('catalog-detail')).toBeNull());
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-selected')).toBe('true'));
    expect(document.activeElement?.getAttribute('role')).toBe('tab');
  });

  it('batch 14a: a Worker publish makes the Workers tab read readiness again, and the page has no card of its own', async () => {
    let published = false;
    const http = scriptedHttp({
      execution_readiness: () => ({ ready: true, gates: [], workers: [], missing: [] }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: published ? 'published' : 'draft',
            definition: { name: 'Fixer' },
          },
        ],
      }),
      list_capability_names: () => ({ items: [] }),
      publish_worker_definition: () => {
        published = true;
        return {};
      },
    });
    const reads = () => http.calls.filter((c) => c.name === 'execution_readiness').length;
    renderPage(http, 'workers');
    const detail = await selectRow((await screen.findAllByTestId('catalog-row'))[0] as HTMLElement);
    await waitFor(() => expect(reads()).toBe(1));
    expect(screen.queryByTestId('today-agent')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'publish_worker_definition')).toBe(true),
    );
    await waitFor(() => expect(reads()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads()).toBe(2);
  });

  // S8 W2 U2 (audit CW1): the entry definition renders in its own section with no Deprecate
  // action at all (deprecating it would break this workspace's entry agent) — a Worker row still
  // gets one.
  it('Workers tab: the entry definition has no Deprecate action; Worker rows still get one (CW1)', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-entry',
            version: 1,
            kind: 'entry',
            status: 'published',
            definition: { name: 'Entry agent' },
          },
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const entrySection = await screen.findByTestId('workers-entry-section');
    const entryRow = within(entrySection).getByTestId('catalog-row');
    const entryDetail = await selectRow(entryRow);
    expect(within(entryDetail).queryByRole('button', { name: /弃用/ })).toBeNull();
    expect(within(entryDetail).getByRole('button', { name: /编辑（新版本草稿）/ })).toBeTruthy();

    const workerSection = screen.getByTestId('workers-worker-section');
    const workerRow = within(workerSection).getByTestId('catalog-row');
    const workerDetail = await selectRow(workerRow);
    expect(within(workerDetail).getByRole('button', { name: /弃用/ })).toBeTruthy();
  });

  // UX P2-4 on #864 (S11 GO9a): the goal planner's family reads as the platform's planner, marked as
  // not for steps — never an unnamed Worker someone might pick.
  it('Workers tab: the goal planner reads as the platform’s planner, not for steps', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-planner',
            version: 1,
            kind: 'worker',
            status: 'published',
            goalPlanner: true,
            definition: { name: 'goal-planner' },
          },
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            goalPlanner: false,
            definition: { name: 'Fixer' },
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-worker-section');
    const rows = within(section).getAllByTestId('catalog-row');
    const planner = rows.find((row) => within(row).queryByTestId('worker-goal-planner'));
    expect(planner?.textContent).toContain('目标规划器');
    expect(within(planner as HTMLElement).getByTestId('worker-goal-planner').textContent).toBe(
      '平台的目标规划器（不用于步骤）',
    );
    expect(rows.filter((row) => within(row).queryByTestId('worker-goal-planner'))).toHaveLength(1);
  });

  // P3-5 copy-guard regression: an entry definition with no name used to title its row with the
  // raw UUID; legacy 472: it reads as 「入口 agent」, not 「未命名 · <short id>」.
  it('Workers tab: an unnamed entry definition reads as the entry agent, never the raw UUID (legacy 472)', async () => {
    const uuid = 'f96d762e-6111-4a10-a699-66b8ae46c622';
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [{ id: uuid, version: 1, kind: 'entry', status: 'published', definition: {} }],
      }),
    });
    renderPage(http, 'workers');
    const entrySection = await screen.findByTestId('workers-entry-section');
    const row = within(entrySection).getByTestId('catalog-row');
    expect(row.textContent).toMatch(/智能体/);
    expect(row.textContent).not.toMatch(/未命名/);
    expect(row.textContent).not.toContain(uuid);
  });

  // S8 W2-U2b (audit R6 "保存草稿后找不回它"): the Workers tab makes a second
  // `list_worker_definitions{includeOwnDrafts: true}` call for "我的草稿" — these three tests
  // script that second call by branching on `params.includeOwnDrafts` the same way the kernel's
  // own handler does (additive: published rows come back from it too, only `status === 'draft'`
  // rows belong in the section).
  describe('Workers tab: "我的草稿" (R6)', () => {
    it('renders no section at all when the caller has no draft rows', async () => {
      const http = scriptedHttp({
        // Same items regardless of `includeOwnDrafts` — no draft either way, matching the kernel's
        // own additive semantics (published rows come back whether or not the flag is set).
        list_worker_definitions: () => ({
          items: [
            {
              id: 'wd-1',
              version: 1,
              kind: 'worker',
              status: 'published',
              definition: { name: 'Fixer' },
            },
          ],
        }),
      });
      renderPage(http, 'workers');
      await screen.findByTestId('catalog-row');
      await waitFor(() =>
        expect(http.calls.some((c) => c.name === 'list_worker_definitions')).toBe(true),
      );
      expect(screen.queryByTestId('workers-my-drafts-section')).toBeNull();
    });

    it('opens the first row of the whole list: it waits for the drafts, which stand above the rest', async () => {
      const definition = (id: string, status: string) => ({
        id,
        version: 1,
        kind: 'worker',
        status,
        definition: { name: id },
      });
      let answerDrafts = () => {};
      const http = scriptedHttp({
        list_worker_definitions: (params) =>
          (params as { includeOwnDrafts?: boolean } | undefined)?.includeOwnDrafts
            ? new Promise((resolve) => {
                answerDrafts = () => resolve({ items: [definition('wd-2', 'draft')] });
              })
            : { items: [definition('wd-1', 'published')] },
      });
      const onSelectItem = vi.fn();
      render(
        <PermissionsProvider>
          <ToastProvider>
            <CatalogPage
              http={http}
              tab="workers"
              onTabChange={vi.fn()}
              onSelectItem={onSelectItem}
            />
          </ToastProvider>
        </PermissionsProvider>,
      );
      await screen.findAllByTestId('catalog-row');
      expect(onSelectItem).not.toHaveBeenCalled();
      answerDrafts();
      await waitFor(() =>
        expect(onSelectItem.mock.calls).toEqual([
          [expect.stringContaining('wd-2'), { replace: true }],
        ]),
      );
    });

    it('lists only the caller’s own draft rows, never the published ones the same call also returns', async () => {
      const http = scriptedHttp({
        list_worker_definitions: (params) => {
          const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
          const published = {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          };
          const draft = {
            id: 'wd-2',
            version: 1,
            kind: 'worker',
            status: 'draft',
            definition: { name: 'Patcher' },
          };
          return { items: includeOwnDrafts ? [published, draft] : [published] };
        },
      });
      renderPage(http, 'workers');
      const section = await screen.findByTestId('workers-my-drafts-section');
      const rows = within(section).getAllByTestId('workers-my-draft-row');
      expect(rows).toHaveLength(1);
      expect(within(rows[0] as HTMLElement).getByText('Patcher')).toBeTruthy();
      expect(within(section).queryByText('Fixer')).toBeNull();
    });

    it('Publish calls publish_worker_definition, and the row moves to the published Worker section on refresh', async () => {
      let published = false;
      const http = scriptedHttp({
        list_worker_definitions: (params) => {
          const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
          const row = {
            id: 'wd-2',
            version: 1,
            kind: 'worker',
            status: published ? 'published' : 'draft',
            definition: { name: 'Patcher' },
          };
          if (includeOwnDrafts) return { items: [row] };
          return { items: published ? [row] : [] };
        },
        publish_worker_definition: (params) => {
          expect(params).toEqual({ definitionId: 'wd-2', version: 1 });
          published = true;
          return { id: 'wd-2', version: 1, status: 'published' };
        },
      });
      renderPage(http, 'workers');
      const section = await screen.findByTestId('workers-my-drafts-section');
      const row = within(section).getByTestId('workers-my-draft-row');
      const detail = await selectRow(row);
      fireEvent.click(within(detail).getByTestId('worker-draft-publish'));

      await waitFor(() =>
        expect(http.calls.some((c) => c.name === 'publish_worker_definition')).toBe(true),
      );
      await waitFor(() => expect(screen.queryByTestId('workers-my-drafts-section')).toBeNull());
      const workerSection = screen.getByTestId('workers-worker-section');
      expect(within(workerSection).getByText('Patcher')).toBeTruthy();
    });

    // S8 W3 K2 (leftover 82): "丢弃" opens a medium confirm; discard_draft fires only on confirm,
    // and the row disappears from "我的草稿" once discarded.
    it('Discard opens a medium confirm listing the definition name; discard_draft fires only on confirm and removes the draft', async () => {
      let discarded = false;
      const http = scriptedHttp({
        list_worker_definitions: (params) => {
          const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
          if (discarded) return { items: [] };
          const row = {
            id: 'wd-3',
            version: 1,
            kind: 'worker',
            status: 'draft',
            definition: { name: 'Throwaway' },
          };
          return { items: includeOwnDrafts ? [row] : [] };
        },
        discard_draft: (params) => {
          expect(params).toEqual({ kind: 'worker_definition', id: 'wd-3', version: 1 });
          discarded = true;
          return { kind: 'worker_definition', id: 'wd-3', version: 1 };
        },
      });
      renderPage(http, 'workers');
      const section = await screen.findByTestId('workers-my-drafts-section');
      const row = within(section).getByTestId('workers-my-draft-row');
      const detail = await selectRow(row);
      fireEvent.click(within(detail).getByRole('button', { name: /丢弃/ }));

      const confirm = await screen.findByTestId('worker-draft-discard-wd-3@1');
      expect(confirm.getAttribute('data-tier')).toBe('medium');
      expect(within(confirm).getByTestId('confirm-target').textContent).toBe('Throwaway');
      expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(false);
      fireEvent.click(within(confirm).getByTestId('confirm-button'));

      await waitFor(() => expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(true));
      await waitFor(() => expect(screen.queryByTestId('workers-my-drafts-section')).toBeNull());
    });

    it('shows the auto-cleanup note next to the drafts list', async () => {
      const http = scriptedHttp({
        list_worker_definitions: (params) => {
          const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
          const row = {
            id: 'wd-4',
            version: 1,
            kind: 'worker',
            status: 'draft',
            definition: { name: 'Noted' },
          };
          return { items: includeOwnDrafts ? [row] : [] };
        },
      });
      renderPage(http, 'workers');
      const note = await screen.findByTestId('workers-my-drafts-expiry-note');
      expect(note.textContent).toMatch(/30/);
    });
  });

  // S8 W2 U2 (audit J7/CW1): "从模板创建（ops-runner）" opens the editor prefilled rather than
  // inventing new template content — the button only exposes the checked-in ops-runner template
  // through the existing propose/publish path (F1).
  //
  // S8 W3 K2 (leftover 84): the button stays disabled until `list_capability_names` has loaded
  // (so an incomplete list is never submitted), and the prefilled `capabilities` is every
  // non-execute-class name from that directory plus `request_action` — never omitted
  // (the kernel default for omitted `capabilities` silently drops `request_action`) and never
  // `['request_action']` alone (that would drop every observe capability).
  it('Workers tab: "从模板创建（ops-runner）" is disabled until list_capability_names loads, then opens the editor prefilled with the non-execute set minus the two that start Workers, plus request_action', async () => {
    let resolveCapabilityNames: (() => void) | undefined;
    const capabilityNamesGate = new Promise<void>((resolve) => {
      resolveCapabilityNames = resolve;
    });
    const http = scriptedHttp({
      list_worker_definitions: () => ({ items: [] }),
      list_models: () => ({ items: [] }),
      list_capability_names: async () => {
        await capabilityNamesGate;
        return {
          items: [
            { name: 'assert_fact', mode: 'write' },
            { name: 'find_workers', mode: 'observe' },
            { name: 'get_object', mode: 'observe' },
            { name: 'propose_skill', mode: 'propose' },
            { name: 'request_action', mode: 'execute' },
          ],
        };
      },
      list_gatekeepers: () => ({ items: [] }),
      list_skills: () => ({ items: [] }),
      propose_worker_definition: (params) => {
        expect(params).toEqual({
          kind: 'worker',
          definition: {
            systemPrompt: expect.stringContaining('ops-runner'),
            name: 'ops-runner',
            // Legacy 642: find_workers (and invoke_worker) start Workers, so the template leaves them out.
            capabilities: ['assert_fact', 'get_object', 'propose_skill', 'request_action'],
          },
        });
        return { id: 'wd-tmpl', version: 1, status: 'draft' };
      },
    });
    renderPage(http, 'workers');
    await screen.findByTestId('workers-worker-section');

    const templateButton = screen.getByTestId('workers-template-button') as HTMLButtonElement;
    expect(templateButton.disabled).toBe(true);

    resolveCapabilityNames?.();
    await waitFor(() => expect(templateButton.disabled).toBe(false));

    fireEvent.click(templateButton);
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect((within(drawer).getByLabelText(/^名称/) as HTMLInputElement).value).toBe('ops-runner');
    const kindSelect = within(drawer).getByTestId('wd-kind') as HTMLSelectElement;
    expect(kindSelect.value).toBe('worker');
    expect(kindSelect.disabled).toBe(true);
    const capabilitiesField = within(drawer).getByTestId('wd-capabilities');
    // Every non-execute name is checked except find_workers (legacy 642), plus request_action —
    // nothing execute-class besides it.
    for (const name of ['assert_fact', 'get_object', 'propose_skill', 'request_action']) {
      // Audit P1-8: the checkbox reads "<label> <name>", so match the name at the end.
      const box = within(capabilitiesField).getByLabelText(new RegExp(`(^|\\s)${name}$`));
      expect((box as HTMLInputElement).checked).toBe(true);
    }
    const findWorkersBox = within(capabilitiesField).getByLabelText(/(^|\s)find_workers$/);
    expect((findWorkersBox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.some((c) => c.name === 'propose_worker_definition')).toBe(true);
  });

  it('legacy 491: my rejected drafts show under the Skills and Procedures lists, even an empty one; 刷新 reads them again', async () => {
    let skillRejections: unknown[] = [];
    const http = scriptedHttp({
      // The read is held until the role is known (a member here).
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-member', role: 'member', displayName: 'Member', kind: 'human' },
      }),
      list_skills: () => ({ items: [] }),
      list_procedures: () => ({ items: [] }),
      list_draft_rejections: (params) =>
        (params as { kind: string }).kind === 'skill'
          ? { items: skillRejections }
          : {
              items: [
                {
                  kind: 'procedure',
                  id: 'pr-9',
                  version: 1,
                  name: 'rotate-logs',
                  reason: 'Duplicates the nightly job.',
                  rejectedBy: 'p-owner',
                  rejectedAt: new Date().toISOString(),
                },
              ],
            },
      resolve_refs: () => ({ items: [{ kind: 'principal', id: 'p-owner', name: 'Owner' }] }),
    });
    renderPage(http, 'skills');
    await screen.findByTestId('catalog-empty');
    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'list_draft_rejections')).toBe(true),
    );
    expect(screen.queryByTestId('skill-rejected-drafts')).toBeNull();

    skillRejections = [
      {
        kind: 'skill',
        id: 'sk-9',
        version: 2,
        name: 'diagnose-net',
        reason: 'Step two repeats step one.',
        rejectedBy: 'p-owner',
        rejectedAt: new Date().toISOString(),
      },
    ];
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    const item = await screen.findByTestId('skill-rejected-drafts-item');
    expect(item.textContent).toContain('diagnose-net');
    expect(item.textContent).toContain('原因：');
    expect(item.textContent).toContain('Step two repeats step one.');

    fireEvent.click(screen.getByRole('tab', { name: /流程/ }));
    const procedure = await screen.findByTestId('procedure-rejected-drafts-item');
    expect(procedure.textContent).toContain('rotate-logs');
    expect(
      http.calls.filter((c) => c.name === 'list_draft_rejections').map((c) => c.params),
    ).toEqual([{ kind: 'skill' }, { kind: 'skill' }, { kind: 'procedure' }]);
  });

  // S8 W3 K2 (leftover 82): the Skills/Procedures tabs get the same "丢弃" action inline on a
  // draft row (Workers' own "我的草稿" version is covered above) — one representative test each,
  // the underlying wiring (`discardSkillDraft`/`discardProcedureDraft`) mirrors `act` exactly.
  it('Skills tab: a draft row offers "丢弃"; discard_draft{kind:skill} fires only on confirm and removes the row', async () => {
    let discarded = false;
    const http = scriptedHttp({
      list_skills: () => ({
        items: discarded
          ? []
          : [{ id: 'sk-1', version: 1, status: 'draft', name: 'diagnose-net', description: 'd' }],
      }),
      discard_draft: (params) => {
        expect(params).toEqual({ kind: 'skill', id: 'sk-1', version: 1 });
        discarded = true;
        return { kind: 'skill', id: 'sk-1', version: 1 };
      },
    });
    renderPage(http, 'skills');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /丢弃/ }));

    const confirm = await screen.findByTestId('skill-discard-confirm-sk-1');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(false);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() => expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('catalog-row')).toBeNull());
  });

  it('Procedures tab: a draft row offers "丢弃"; discard_draft{kind:procedure} fires only on confirm', async () => {
    const http = scriptedHttp({
      list_procedures: () => ({
        items: [
          { id: 'pr-1', version: 1, status: 'draft', name: 'restart-verify', description: 'd' },
        ],
      }),
      discard_draft: (params) => {
        expect(params).toEqual({ kind: 'procedure', id: 'pr-1', version: 1 });
        return { kind: 'procedure', id: 'pr-1', version: 1 };
      },
    });
    renderPage(http, 'procedures');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByRole('button', { name: /丢弃/ }));

    const confirm = await screen.findByTestId('procedure-discard-confirm-pr-1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() => expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(true));
  });

  // Wave 5: the owner and builders see every Skill / Procedure draft (D-26 rule) — a member's
  // Worker-proposed Skill is reviewed here. The detail names the proposer and offers Publish;
  // Discard stays the proposer's own act, so it is not offered on someone else's draft.
  const OWNER_WORKSPACE = {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 3,
    gatekeeperCount: 0,
    caller: { id: 'p-owner', role: 'owner', displayName: 'Owner', kind: 'human' },
  };

  it('Skills tab: the owner reviews a member’s draft — proposer named, Publish offered, no Discard', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_skills: () => ({
        items: [
          {
            id: 'sk-9',
            version: 1,
            status: 'draft',
            name: 'worker-found-trick',
            description: 'd',
            proposedBy: 'p-member',
            draftDigest: 'sha256:reviewed',
          },
        ],
      }),
      get_skill: () => null,
      resolve_refs: () => ({ items: [{ id: 'p-member', kind: 'principal', name: 'Mia' }] }),
      publish_skill: () => ({ id: 'sk-9', version: 1, status: 'published' }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));

    const proposer = within(detail).getByTestId('skill-detail-proposer');
    expect(proposer.getAttribute('data-ref-id')).toBe('p-member');
    await waitFor(() => expect(proposer.textContent).toContain('Mia'));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(within(detail).queryByRole('button', { name: /丢弃/ })).toBeNull());

    // S10 E3-3a: Publish waits for the draft's evaluation evidence, and names it (none here).
    const publish = within(detail).getByTestId('skill-publish') as HTMLButtonElement;
    await waitFor(() => expect(publish.disabled).toBe(false));
    expect(within(detail).getByTestId('skill-publish-review-none').textContent).toContain(
      '没有评测过',
    );
    fireEvent.click(publish);
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'publish_skill')?.params).toEqual({
        skillId: 'sk-9',
        version: 1,
        draftDigest: 'sha256:reviewed',
        evaluationReview: { evaluationId: null },
      }),
    );
  });

  it('legacy 300: Publish names the Skill version shown; a newer one since is not published — the toast says so and the list reloads', async () => {
    let listed = 0;
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_skills: () => {
        listed += 1;
        return {
          items: [{ id: 'sk-9', version: 2, status: 'draft', name: 'rotate', description: 'd' }],
        };
      },
      get_skill: () => null,
      publish_skill: () =>
        Promise.reject(
          new HttpError('capability_error', 'is at v3 now, not the v2', 'version_changed'),
        ),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('在你查看之后它有了新版本，本次没有写入任何内容');
    expect(http.calls.find((c) => c.name === 'publish_skill')?.params).toEqual({
      skillId: 'sk-9',
      version: 2,
    });
    await waitFor(() => expect(listed).toBe(2));
  });

  it('review #493 on #764 (F1): Publish names the Skill draft shown; one discarded and proposed again under that version since is not published — the list and the body reload', async () => {
    const reviewed = { digest: 'sha256:reviewed', markdown: '# REVIEWED' };
    const swapped = { digest: 'sha256:swapped', markdown: '# SWAPPED' };
    let current = reviewed;
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_skills: () => ({
        items: [
          {
            id: 'sk-9',
            version: 2,
            status: 'draft',
            name: 'rotate',
            description: 'd',
            draftDigest: current.digest,
          },
        ],
      }),
      get_skill: () => ({
        id: 'sk-9',
        version: 2,
        status: 'draft',
        name: 'rotate',
        description: 'd',
        markdown: current.markdown,
        draftDigest: current.digest,
      }),
      publish_skill: (params) => {
        if ((params as { draftDigest?: string }).draftDigest !== current.digest) {
          return Promise.reject(
            new HttpError('capability_error', 'not the draft reviewed', 'draft_changed'),
          );
        }
        return { id: 'sk-9', version: 2, status: 'published' };
      },
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect((await within(detail).findByTestId('skill-detail-body')).textContent).toContain(
      'REVIEWED',
    );

    // Discarded and proposed again under v2 while the reviewer looks at it.
    current = swapped;
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('这份草稿在你查看之后被修改过，本次没有写入任何内容');
    expect(http.calls.find((c) => c.name === 'publish_skill')?.params).toMatchObject({
      version: 2,
      draftDigest: 'sha256:reviewed',
    });
    // The reloaded row is another draft: its body is read again, and Publish now names it.
    const reloaded = await screen.findByTestId('skill-detail');
    await waitFor(() =>
      expect(within(reloaded).getByTestId('skill-detail-body').textContent).toContain('SWAPPED'),
    );
    fireEvent.click(within(reloaded).getByRole('button', { name: /^发布$/ }));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'publish_skill').at(-1)?.params).toMatchObject({
        version: 2,
        draftDigest: 'sha256:swapped',
      }),
    );
  });

  it('legacy 300: Publish names the Procedure version and draft shown', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_procedures: () => ({
        items: [
          {
            id: 'pr-9',
            version: 4,
            status: 'draft',
            name: 'deploy',
            description: 'd',
            draftDigest: 'sha256:reviewed',
          },
        ],
      }),
      get_procedure: () => null,
      publish_procedure: () => ({ id: 'pr-9', version: 4, status: 'published' }),
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'publish_procedure')?.params).toEqual({
        procedureId: 'pr-9',
        version: 4,
        draftDigest: 'sha256:reviewed',
      }),
    );
  });

  it('UX acceptance of #722 (P2-1): a publish refused because the plan it makes does not pass lists why next to Publish, focused', async () => {
    let attempts = 0;
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_procedures: () => ({
        items: [
          {
            id: 'pr-9',
            version: 2,
            status: 'draft',
            name: 'stock-check',
            description: 'd',
            steps: [],
          },
        ],
      }),
      publish_procedure: () => {
        attempts += 1;
        throw new HttpError('capability_error', 'invalid params', 'invalid_params', {
          problems: [
            'step "scan": bindings[2]: path "zone": the parameters schema does not declare "zone" in the parameters',
            'the plan it makes: step "apply": bindings[0]: takes from step "missing", which this step does not depend on — add it to dependsOn, beside every other step this one has to wait for: a step that says dependsOn waits for those alone',
            'something the console does not know',
          ],
        });
      },
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const problems = await within(detail).findByTestId('procedure-publish-problems');
    expect(problems.getAttribute('role')).toBe('alert');
    await waitFor(() => expect(document.activeElement).toBe(problems));
    expect(problems.textContent).toMatch(/生成不了目标的计划，所以没有发布/);
    // The way out is one this page has: this family has no version in use to edit.
    expect(problems.textContent).toMatch(/请「另存为新的流程」/);
    expect(within(detail).getByTestId('catalog-save-as-new')).toBeTruthy();
    expect(
      within(problems)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringMatching(
        /^步骤 scan 的第 3 个绑定：路径 zone 取不到值：启动参数里没有声明 zone$/,
      ),
      expect.stringMatching(/^步骤 apply 的第 1 个绑定：取自步骤 missing/),
      'something the console does not know',
    ]);
    // Said here, not as a failure toast.
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(attempts).toBe(1);
  });

  it('Skills tab: the proposer’s own draft still offers Discard', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_skills: () => ({
        items: [
          {
            id: 'sk-10',
            version: 1,
            status: 'draft',
            name: 'my-trick',
            description: 'd',
            proposedBy: 'p-owner',
          },
        ],
      }),
      get_skill: () => null,
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(within(detail).getByRole('button', { name: /丢弃/ })).toBeTruthy();
  });

  it('Procedures tab: the owner sees whose draft it is and can publish it', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_procedures: () => ({
        items: [
          {
            id: 'pr-9',
            version: 1,
            status: 'draft',
            name: 'approve-then-verify',
            description: 'd',
            steps: [],
            proposedBy: 'p-builder',
          },
        ],
      }),
      resolve_refs: () => ({ items: [{ id: 'p-builder', kind: 'principal', name: 'Bo' }] }),
      publish_procedure: () => ({ id: 'pr-9', version: 1, status: 'published' }),
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));

    const proposer = within(detail).getByTestId('procedure-detail-proposer');
    await waitFor(() => expect(proposer.textContent).toContain('Bo'));
    await waitFor(() => expect(within(detail).queryByRole('button', { name: /丢弃/ })).toBeNull());
    fireEvent.click(within(detail).getByRole('button', { name: /发布/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'publish_procedure')).toBe(true));
  });
});

describe('CatalogPage master-detail (console redesign P3-5)', () => {
  it('selecting a Skill row reports its own id (routes.tsx encodes that into #/govern/catalog/skills/<id>)', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'published', name: 'restart-web', description: 'd' },
        ],
      }),
    });
    const onSelectItem = vi.fn();
    render(
      <PermissionsProvider>
        <ToastProvider>
          <CatalogPage
            http={http}
            tab="skills"
            onTabChange={() => {}}
            onSelectItem={onSelectItem}
          />
        </ToastProvider>
      </PermissionsProvider>,
    );
    const row = await screen.findByTestId('catalog-row');
    fireEvent.click(row);
    expect(onSelectItem).toHaveBeenCalledWith('sk-1');
  });

  it('the first row opening by itself leaves focus where it was, on the page', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'published', name: 'restart-web', description: 'd' },
        ],
      }),
    });
    renderPage(http, 'skills');
    const detail = await screen.findByTestId('catalog-detail');
    expect(await within(detail).findByText('restart-web')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it('wide layout, nothing selected: the first row opens by itself, taking the place of the empty address', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'published', name: 'restart-web', description: 'd' },
          { id: 'sk-2', version: 1, status: 'published', name: 'drain-node', description: 'd' },
        ],
      }),
    });
    const onSelectItem = vi.fn();
    render(
      <PermissionsProvider>
        <ToastProvider>
          <CatalogPage http={http} tab="skills" onTabChange={vi.fn()} onSelectItem={onSelectItem} />
        </ToastProvider>
      </PermissionsProvider>,
    );
    await screen.findAllByTestId('catalog-row');
    await waitFor(() => expect(onSelectItem).toHaveBeenCalledWith('sk-1', { replace: true }));
    expect(onSelectItem).toHaveBeenCalledTimes(1);
  });

  it('empty Skill list collapses to a single pane (no detail pane) and names the object (V9)', async () => {
    const http = scriptedHttp({ list_skills: () => ({ items: [] }) });
    renderPage(http, 'skills');
    await screen.findByTestId('catalog-empty');
    expect(screen.getByTestId('catalog-empty').textContent).toMatch(/还没有 Skill/);
    expect(screen.queryByTestId('catalog-detail')).toBeNull();
    // Batch 8b: with nothing to publish, writing the first one is the page's primary action,
    // until the editor is open and has its own.
    expect(screen.getByTestId('skills-new-draft').className).toContain('bg-primary');
    fireEvent.click(screen.getByTestId('skills-new-draft'));
    await screen.findByTestId('skill-editor-drawer');
    expect(screen.getByTestId('skills-new-draft').className).not.toContain('bg-primary');
  });

  it('batch 8b: beside a draft that can be published, 新建草稿 is not a second primary button', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'draft', name: 'diagnose-net', description: 'd' },
        ],
      }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByTestId('skill-publish').className).toContain('bg-primary');
    expect(screen.getByTestId('skills-new-draft').className).not.toContain('bg-primary');
  });

  // Batch 14a (design §11.5 rule 3): what the agent can use is on 今天 alone.
  it('says nothing about what the agent can use, and does not read it for that', async () => {
    const http = scriptedHttp({
      list_operations: () => ({ items: [] }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    await waitFor(() => expect(http.calls.some((c) => c.name === 'list_operations')).toBe(true));
    expect(screen.queryByTestId('today-agent')).toBeNull();
    expect(http.calls.some((c) => c.name === 'execution_readiness')).toBe(false);
  });
});

/** S6-A A2 (console-completion-plan §5.3): the editors are reachable from each tab and the
 *  page refreshes its list once a draft is done. Submit shapes are covered per editor in
 *  `components/catalog/*.test.tsx`. */
describe('CatalogPage editors (S6-A A2)', () => {
  it('Skills: "New draft" opens the SKILL.md editor; proposing then Done refreshes list_skills', async () => {
    let listCalls = 0;
    const http = scriptedHttp({
      list_skills: () => {
        listCalls += 1;
        return { items: [] };
      },
      propose_skill: () => ({ id: 'sk-1', version: 1, status: 'draft', name: 'restart-web' }),
    });
    renderPage(http, 'skills');
    await screen.findByTestId('catalog-empty');
    fireEvent.click(screen.getByTestId('skills-new-draft'));
    const drawer = await screen.findByTestId('skill-editor-drawer');
    fireEvent.change(within(drawer).getByLabelText(/^名称/), {
      target: { value: 'restart-web' },
    });
    fireEvent.change(within(drawer).getByLabelText(/^描述/), {
      target: { value: 'Restart web' },
    });
    fireEvent.change(within(drawer).getByLabelText(/SKILL.md 正文/), {
      target: { value: '# Steps' },
    });
    fireEvent.click(within(drawer).getByTestId('skill-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.find((c) => c.name === 'propose_skill')?.params).toEqual({
      skill: { name: 'restart-web', description: 'Restart web', markdown: '# Steps' },
    });
    // One reload when the draft is proposed (the list now holds it), one more on Done.
    await waitFor(() => expect(listCalls).toBe(2));
    fireEvent.click(within(drawer).getByTestId('draft-done'));
    await waitFor(() => expect(listCalls).toBe(3));
    await waitFor(() => expect(screen.queryByTestId('skill-editor-drawer')).toBeNull());
  });

  it('Skills: "Save as a new Skill" pre-fills the row and the current version’s body (get_skill), and says the result is a new Skill', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          {
            id: 'sk-1',
            version: 3,
            status: 'published',
            name: 'restart-web',
            description: 'Restart web',
            applicable: { gateKinds: ['http'] },
          },
        ],
      }),
      get_skill: (params) => {
        expect(params).toEqual({ skillId: 'sk-1' });
        return {
          id: 'sk-1',
          version: 3,
          status: 'published',
          name: 'restart-web',
          description: 'Restart web',
          applicable: { gateKinds: ['http'] },
          markdown: '# Steps\n\n1. restart',
          proposedBy: 'p-1',
          publishedBy: 'p-1',
          createdAt: '2026-01-01T00:00:00Z',
          publishedAt: '2026-01-01T00:00:00Z',
        };
      },
    });
    renderPage(http, 'skills');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('catalog-save-as-new'));
    const drawer = await screen.findByTestId('skill-editor-drawer');
    expect(within(drawer).getByTestId('skill-copy-notice').textContent).toContain('新的');
    // A copy of a published Skill under the same name would be refused at publish.
    expect(within(drawer).getByText(/和「restart-web」同名/)).toBeTruthy();
    expect((within(drawer).getByLabelText(/^名称/) as HTMLInputElement).value).toBe('restart-web');
    expect((within(drawer).getByLabelText('HTTP') as HTMLInputElement).checked).toBe(true);
    expect((within(drawer).getByLabelText('MCP') as HTMLInputElement).checked).toBe(false);
    await waitFor(() =>
      expect((within(drawer).getByLabelText(/SKILL.md 正文/) as HTMLTextAreaElement).value).toBe(
        '# Steps\n\n1. restart',
      ),
    );
  });

  // S11 W1a E2-0 (legacy 48 ②): the next version of the same Skill / Procedure family.
  const publishedSkill = {
    id: 'sk-1',
    version: 3,
    status: 'published',
    name: 'restart-web',
    description: 'Restart web',
    applicable: { gateKinds: ['http'] },
  };
  const skillDetail = (row: typeof publishedSkill) => ({
    ...row,
    markdown: '# Steps\n\n1. restart',
    proposedBy: 'p-1',
    publishedBy: 'p-1',
    createdAt: '2026-01-01T00:00:00Z',
    publishedAt: '2026-01-01T00:00:00Z',
  });

  it('Skills: "Edit as new draft version" proposes under the same skillId with the name kept', async () => {
    const http = scriptedHttp({
      list_skills: () => ({ items: [publishedSkill] }),
      get_skill: () => skillDetail(publishedSkill),
      propose_skill: () => ({ id: 'sk-1', version: 4, status: 'draft', name: 'restart-web' }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByTestId('catalog-save-as-new')).toBeTruthy();
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('skill-editor-drawer');
    expect(within(drawer).getByRole('heading', { name: '提议新版本' })).toBeTruthy();
    expect(within(drawer).getByTestId('skill-new-version-notice').textContent).toMatch(/当前 v3/);
    const name = within(drawer).getByLabelText(/^名称/) as HTMLInputElement;
    expect(name.value).toBe('restart-web');
    expect(name.readOnly).toBe(true);
    await waitFor(() =>
      expect((within(drawer).getByLabelText(/SKILL.md 正文/) as HTMLTextAreaElement).value).toBe(
        '# Steps\n\n1. restart',
      ),
    );
    fireEvent.change(within(drawer).getByLabelText(/SKILL.md 正文/), {
      target: { value: '# Steps\n\n1. restart\n2. check' },
    });
    fireEvent.click(within(drawer).getByTestId('skill-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.find((c) => c.name === 'propose_skill')?.params).toEqual({
      skill: {
        name: 'restart-web',
        description: 'Restart web',
        markdown: '# Steps\n\n1. restart\n2. check',
        applicable: { gateKinds: ['http'] },
      },
      skillId: 'sk-1',
    });
  });

  it('Skills: a draft row offers only "Save as a new Skill" — its next version waits for it', async () => {
    const draft = { ...publishedSkill, status: 'draft' };
    const http = scriptedHttp({
      list_skills: () => ({ items: [draft] }),
      get_skill: () => skillDetail(draft),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByTestId('catalog-save-as-new')).toBeTruthy();
    expect(within(detail).queryByTestId('catalog-edit-as-draft')).toBeNull();
  });

  it('Skills: a 409 draft_pending refusal offers the pending draft, and showing it reloads the list', async () => {
    let pending = false;
    const http = scriptedHttp({
      list_skills: () => ({
        items: [pending ? { ...publishedSkill, version: 4, status: 'draft' } : publishedSkill],
      }),
      get_skill: () => skillDetail(publishedSkill),
      propose_skill: () => {
        pending = true;
        return Promise.reject(
          new HttpError(
            'capability_error',
            'Skill sk-1@4 is a draft that has not been published or discarded',
            'draft_pending',
            { familyId: 'sk-1', draftVersion: 4 },
          ),
        );
      },
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('skill-editor-drawer');
    await waitFor(() =>
      expect((within(drawer).getByLabelText(/SKILL.md 正文/) as HTMLTextAreaElement).value).toBe(
        '# Steps\n\n1. restart',
      ),
    );
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(within(drawer).getByTestId('skill-submit'));
    const banner = await within(drawer).findByTestId('skill-editor-error');
    expect(banner.getAttribute('data-error-code')).toBe('draft_pending');
    // Legacy 500: focus goes to the refusal, not left on <body>.
    await waitFor(() => expect(document.activeElement).toBe(banner.parentElement));
    expect(banner.textContent).toContain('先发布那份草稿，或由它的提议者丢弃');
    fireEvent.click(within(banner).getByTestId('skill-show-pending-draft'));
    await waitFor(() =>
      expect(within(screen.getByTestId('skill-detail')).getByText('v4')).toBeTruthy(),
    );
    const shown = screen.getByTestId('skill-detail');
    expect(within(shown).queryByTestId('catalog-edit-as-draft')).toBeNull();
    // UX acceptance of #764 (P3-1): focus lands on the draft's title.
    await waitFor(() =>
      expect(document.activeElement).toBe(shown.querySelector('.catalog-detail-title')),
    );
  });

  // UX acceptance of #764 (P2-1): a family with a pending draft lists as that draft, so the
  // published version still in use is named beside it and opens read-only from it.
  const ownerWorkspace = () => ({
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 1,
    gatekeeperCount: 0,
    caller: { id: 'p-1', role: 'owner', displayName: 'Owner', kind: 'human' },
  });

  it('Skills (UX acceptance of #764, P2-1): a draft names the version in use, which opens read-only and leads back', async () => {
    const draft = {
      ...publishedSkill,
      version: 4,
      status: 'draft',
      proposedBy: 'p-1',
      draftDigest: 'sha256:v4',
      inUse: { ...publishedSkill, proposedBy: 'p-1' },
    };
    const http = scriptedHttp({
      get_workspace: ownerWorkspace,
      list_skills: () => ({ items: [draft] }),
      get_skill: (params) =>
        (params as { version?: number }).version === 3
          ? skillDetail(publishedSkill)
          : {
              ...skillDetail(publishedSkill),
              version: 4,
              status: 'draft',
              markdown: '# Steps\n\n1. restart\n2. check',
            },
    });
    renderPage(http, 'skills');
    const row = await screen.findByTestId('catalog-row');
    expect(within(row).getByTestId('catalog-row-in-use').textContent).toBe(
      'v3 已发布（在用）· v4 草稿待发布',
    );
    await selectRow(row);

    const draftDetail = await screen.findByTestId('skill-detail');
    expect(within(draftDetail).getByTestId('skill-detail-in-use-note').textContent).toMatch(
      /已发布的 v3 仍在用：Worker 挂载的是它，这份草稿 v4 发布后才改用新版本/,
    );
    await waitFor(() =>
      expect(within(draftDetail).getByRole('button', { name: /^发布$/ })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(within(draftDetail).getByTestId('skill-detail-body').textContent).toMatch(/check/),
    );

    fireEvent.click(within(draftDetail).getByTestId('skill-detail-open-in-use'));
    const inUseDetail = await screen.findByTestId('skill-detail-pending-draft-note');
    expect(inUseDetail.textContent).toMatch(
      /这是在用的 v3（只读）。这个 Skill 还有一份待发布的草稿 v4/,
    );
    const v3 = screen.getByTestId('skill-detail');
    expect(within(v3).getByText('v3')).toBeTruthy();
    await waitFor(() =>
      expect(within(v3).getByTestId('skill-detail-body').textContent).not.toMatch(/check/),
    );
    expect(http.calls.filter((c) => c.name === 'get_skill').map((c) => c.params)).toEqual(
      expect.arrayContaining([
        { skillId: 'sk-1', version: 4 },
        { skillId: 'sk-1', version: 3 },
      ]),
    );
    // Read-only: the draft is what is acted on.
    expect(within(v3).queryByRole('button', { name: /^发布$/ })).toBeNull();
    expect(within(v3).queryByTestId('skill-discard-confirm-sk-1')).toBeNull();
    expect(within(v3).queryByTestId('skill-deprecate-confirm-sk-1')).toBeNull();
    expect(within(v3).queryByTestId('catalog-edit-as-draft')).toBeNull();
    expect(within(v3).queryByTestId('catalog-save-as-new')).toBeNull();
    // UX acceptance of #764 (P3-1): the version opened takes focus on its title.
    expect(document.activeElement).toBe(v3.querySelector('.catalog-detail-title'));

    fireEvent.click(within(v3).getByTestId('skill-detail-open-draft'));
    const back = await screen.findByTestId('skill-detail-in-use-note');
    const v4 = screen.getByTestId('skill-detail');
    expect(v4.contains(back)).toBe(true);
    expect(within(v4).getByText('v4')).toBeTruthy();
    expect(within(v4).getByRole('button', { name: /^发布$/ })).toBeTruthy();
    expect(document.activeElement).toBe(v4.querySelector('.catalog-detail-title'));
  });

  it('Procedures (UX acceptance of #764, P2-1): a draft names the version in use, which opens read-only and leads back', async () => {
    const inUse = {
      id: 'pr-1',
      version: 2,
      status: 'published',
      name: 'Deploy',
      description: 'Deploy web',
      proposedBy: 'p-1',
      steps: [{ kind: 'approval', description: 'A human approves.' }],
    };
    const draft = {
      ...inUse,
      version: 3,
      status: 'draft',
      description: 'Deploy web, then verify',
      draftDigest: 'sha256:v3',
      steps: [...inUse.steps, { kind: 'verify', description: 'The site answers.' }],
      inUse,
    };
    const http = scriptedHttp({
      get_workspace: ownerWorkspace,
      list_procedures: () => ({ items: [draft] }),
    });
    renderPage(http, 'procedures');
    const row = await screen.findByTestId('catalog-row');
    expect(within(row).getByTestId('catalog-row-in-use').textContent).toBe(
      'v2 已发布（在用）· v3 草稿待发布',
    );
    await selectRow(row);

    const draftDetail = await screen.findByTestId('procedure-detail');
    expect(within(draftDetail).getByTestId('procedure-detail-in-use-note').textContent).toMatch(
      /已发布的 v2 仍在用：从这个流程发起的目标用的是它，这份草稿 v3 发布后才改用新版本/,
    );
    expect(within(draftDetail).getByText('Deploy web, then verify')).toBeTruthy();

    fireEvent.click(within(draftDetail).getByTestId('procedure-detail-open-in-use'));
    const note = await screen.findByTestId('procedure-detail-pending-draft-note');
    expect(note.textContent).toMatch(/这是在用的 v2（只读）。这个流程还有一份待发布的草稿 v3/);
    const v2 = screen.getByTestId('procedure-detail');
    expect(within(v2).getByText('v2')).toBeTruthy();
    expect(within(v2).getByText('Deploy web')).toBeTruthy();
    expect(within(v2).queryByText('The site answers.')).toBeNull();
    expect(within(v2).queryByRole('button', { name: /^发布$/ })).toBeNull();
    expect(within(v2).queryByTestId('procedure-discard-confirm-pr-1')).toBeNull();
    expect(within(v2).queryByTestId('procedure-deprecate-confirm-pr-1')).toBeNull();
    expect(within(v2).queryByTestId('catalog-edit-as-draft')).toBeNull();
    expect(within(v2).queryByTestId('catalog-save-as-new')).toBeNull();
    expect(document.activeElement).toBe(v2.querySelector('.catalog-detail-title'));

    fireEvent.click(within(v2).getByTestId('procedure-detail-open-draft'));
    const v3 = await screen.findByTestId('procedure-detail');
    await waitFor(() => expect(within(v3).getByText('v3')).toBeTruthy());
    expect(within(v3).getByTestId('procedure-detail-in-use-note')).toBeTruthy();
    expect(document.activeElement).toBe(v3.querySelector('.catalog-detail-title'));
  });

  it('Procedures: "Edit as new draft version" proposes under the same procedureId; the name may change', async () => {
    const procedure = {
      id: 'pr-1',
      version: 2,
      status: 'published',
      name: 'Deploy',
      description: 'Deploy web',
      steps: [{ kind: 'approval', description: 'A human approves.' }],
    };
    const http = scriptedHttp({
      list_procedures: () => ({ items: [procedure] }),
      propose_procedure: () => ({ id: 'pr-1', version: 3, status: 'draft', name: 'Deploy web' }),
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByTestId('catalog-save-as-new').textContent).toBe('另存为新的流程');
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('procedure-editor-drawer');
    expect(within(drawer).getByTestId('procedure-new-version-notice').textContent).toMatch(
      /同一个 ID/,
    );
    const name = within(drawer).getByLabelText(/^名称/) as HTMLInputElement;
    expect(name.readOnly).toBe(false);
    fireEvent.change(name, { target: { value: 'Deploy web' } });
    fireEvent.click(within(drawer).getByTestId('procedure-submit'));
    await within(drawer).findByTestId('draft-proposed');
    const params = http.calls.find((c) => c.name === 'propose_procedure')?.params as {
      procedure: { name: string };
      procedureId: string;
    };
    expect(params.procedureId).toBe('pr-1');
    expect(params.procedure.name).toBe('Deploy web');
  });

  it('Workers: "Edit as new draft version" proposes under the same definitionId with the kind locked', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 2,
            kind: 'entry',
            status: 'published',
            definition: { name: 'Entry', systemPrompt: 'Be helpful.', capabilities: ['search'] },
          },
        ],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => ({ id: 'wd-1', version: 3, status: 'draft' }),
    });
    renderPage(http, 'workers');
    const row = await screen.findByTestId('catalog-row');
    const detail = await selectRow(row);
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect((within(drawer).getByTestId('wd-kind') as HTMLSelectElement).disabled).toBe(true);
    expect((within(drawer).getByTestId('wd-kind') as HTMLSelectElement).value).toBe('entry');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.find((c) => c.name === 'propose_worker_definition')?.params).toEqual({
      definitionId: 'wd-1',
      kind: 'entry',
      definition: { systemPrompt: 'Be helpful.', name: 'Entry', capabilities: ['search'] },
    });
  });

  it('Workers (legacy 680): a next version refused over the caller’s own pending draft the list did not know of offers that draft, and showing it opens it', async () => {
    const published = {
      id: 'wd-1',
      version: 2,
      kind: 'worker',
      status: 'published',
      definition: { name: 'Runner', systemPrompt: 'Run.' },
    };
    const draft = {
      ...published,
      version: 3,
      status: 'draft',
      definition: { name: 'Runner', systemPrompt: 'Run, then check.' },
    };
    // Proposed elsewhere (another tab, an agent) after the list was read.
    let drafted = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items:
          (params as { includeOwnDrafts?: boolean }).includeOwnDrafts && drafted
            ? [published, draft]
            : [published],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => {
        drafted = true;
        return Promise.reject(
          new HttpError('capability_error', 'kernel text', 'draft_pending', {
            familyId: 'wd-1',
            draftVersion: 3,
          }),
        );
      },
    });
    renderPage(http, 'workers');
    const rows = await screen.findAllByTestId('catalog-row');
    const publishedRow = rows.find((row) => !row.textContent?.includes('草稿')) ?? rows[0];
    const detail = await selectRow(publishedRow as HTMLElement);
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    const banner = await within(drawer).findByTestId('worker-editor-error');
    expect(banner.textContent).toMatch(/你在这个 Worker 定义下已经有一份草稿 v3/);
    fireEvent.click(within(banner).getByTestId('worker-show-pending-draft'));
    await waitFor(() => expect(screen.queryByTestId('worker-editor-drawer')).toBeNull());
    const shown = await screen.findByTestId('catalog-detail');
    await waitFor(() => expect(shown.textContent).toContain('Run, then check.'));
    await waitFor(() =>
      expect(document.activeElement).toBe(shown.querySelector('.catalog-detail-title')),
    );
  });

  it('Workers (legacy 680, UX acceptance of #1218): over the reader’s own pending draft, a published version offers that draft, not an editor; the draft is edited by replacing it', async () => {
    const published = {
      id: 'wd-1',
      version: 2,
      kind: 'worker',
      status: 'published',
      definition: { name: 'Runner', systemPrompt: 'Run.' },
    };
    const draft = {
      ...published,
      version: 3,
      status: 'draft',
      definition: { name: 'Runner', systemPrompt: 'Run, then check.' },
    };
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
          ? [published, draft]
          : [published],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => ({ ...draft, version: 4 }),
    });
    renderPage(http, 'workers');
    const rows = await screen.findAllByTestId('catalog-row');
    const publishedRow = rows.find((row) => !row.textContent?.includes('草稿')) ?? rows[0];
    const detail = await selectRow(publishedRow as HTMLElement);
    expect(within(detail).queryByTestId('catalog-edit-as-draft')).toBeNull();
    expect(within(detail).getByTestId('worker-own-draft-note').textContent).toMatch(
      /已有草稿 v3.*打开它继续修改/,
    );
    const open = within(detail).getByTestId('worker-open-own-draft');
    expect(open.textContent).toMatch(/打开草稿 v3/);
    fireEvent.click(open);
    const shown = await screen.findByTestId('catalog-detail');
    await waitFor(() => expect(shown.textContent).toContain('Run, then check.'));
    await waitFor(() =>
      expect(document.activeElement).toBe(shown.querySelector('.catalog-detail-title')),
    );
    expect(within(shown).queryByTestId('worker-own-draft-note')).toBeNull();
    fireEvent.click(within(shown).getByTestId('worker-draft-edit'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect(drawer.textContent).toMatch(/修改草稿 v3/);
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.find((c) => c.name === 'propose_worker_definition')?.params).toMatchObject({
      definitionId: 'wd-1',
      replacesDraft: 3,
      definition: { name: 'Runner', systemPrompt: 'Run, then check.' },
    });
  });

  it('at a narrow width, a half-filled Procedure editor asks before Escape or 取消 drops it (legacy 497)', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    try {
      const http = scriptedHttp({ list_procedures: () => ({ items: [] }) });
      renderPage(http, 'procedures');
      await screen.findByTestId('catalog-empty');
      fireEvent.click(screen.getByTestId('procedures-new-draft'));
      const drawer = await screen.findByTestId('procedure-editor-drawer');
      expect(drawer.getAttribute('role')).toBe('dialog');
      const name = within(drawer).getByLabelText(/^名称/) as HTMLInputElement;
      fireEvent.change(name, { target: { value: 'Deploy' } });
      fireEvent.keyDown(name, { key: 'Escape' });
      fireEvent.click(await screen.findByTestId('discard-confirm-keep'));
      await waitFor(() => expect(screen.queryByTestId('discard-confirm')).toBeNull());
      expect(screen.getByTestId('procedure-editor-drawer')).toBe(drawer);
      expect(name.value).toBe('Deploy');
      // Its own 取消 asks the same; 放弃 closes it.
      fireEvent.click(within(drawer).getByRole('button', { name: /^取消$/ }));
      fireEvent.click(await screen.findByTestId('discard-confirm-discard'));
      await waitFor(() => expect(screen.queryByTestId('procedure-editor-drawer')).toBeNull());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('legacy 662 (#501 P2-1 on #1029): an editor discarded with Escape goes with its draft; 新建草稿 opens empty', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    try {
      for (const tab of ['skills', 'procedures'] as const) {
        const family = tab === 'skills' ? 'skill' : 'procedure';
        const http = scriptedHttp({
          get_workspace: () => ({
            id: 'ws-1',
            name: 'Acme',
            createdAt: '2026-01-01T00:00:00Z',
            principalCount: 1,
            gatekeeperCount: 0,
            caller: { id: 'p-me', role: 'owner', displayName: 'Me', kind: 'human' },
          }),
          list_skills: () => ({ items: [] }),
          list_procedures: () => ({ items: [] }),
        });
        const view = renderPage(http, tab);
        await screen.findByTestId('catalog-empty');
        await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
        fireEvent.click(screen.getByTestId(`${tab}-new-draft`));
        const drawer = await screen.findByTestId(`${family}-editor-drawer`);
        const name = within(drawer).getByLabelText(/^名称/) as HTMLInputElement;
        fireEvent.change(name, { target: { value: 'half-written' } });
        await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).toContain('half'));
        fireEvent.keyDown(name, { key: 'Escape' });
        fireEvent.click(await screen.findByTestId('discard-confirm-discard'));
        await waitFor(() => expect(screen.queryByTestId(`${family}-editor-drawer`)).toBeNull());
        expect(sessionStorage.getItem('nexttime.drafts')).toBeNull();

        fireEvent.click(screen.getByTestId(`${tab}-new-draft`));
        const again = await screen.findByTestId(`${family}-editor-drawer`);
        expect((within(again).getByLabelText(/^名称/) as HTMLInputElement).value).toBe('');
        expect(within(again).queryByTestId('restored-draft')).toBeNull();
        // Unmounted with that editor open, its mark stays (as after an expired session).
        view.unmount();
        sessionStorage.clear();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides "New draft" once propose_* has been refused for the session', async () => {
    const http = scriptedHttp({
      list_procedures: () => ({ items: [] }),
      propose_procedure: () =>
        Promise.reject(new HttpError('capability_error', 'builder required', 'forbidden')),
    });
    renderPage(http, 'procedures');
    await screen.findByTestId('catalog-empty');
    fireEvent.click(screen.getByTestId('procedures-new-draft'));
    const drawer = await screen.findByTestId('procedure-editor-drawer');
    fireEvent.change(within(drawer).getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    fireEvent.change(within(drawer).getByLabelText(/^描述/), {
      target: { value: 'Deploy web' },
    });
    // Legacy 500: the submit button, disabled while it runs, drops focus to <body> in a browser.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(within(drawer).getByTestId('procedure-submit'));
    const banner = await within(drawer).findByTestId('procedure-editor-error');
    expect(banner.getAttribute('data-error-code')).toBe('forbidden');
    // Focus goes to the refusal, not left on <body>.
    await waitFor(() => expect(document.activeElement).toBe(banner.parentElement));
    fireEvent.click(within(drawer).getByRole('button', { name: /取消/ }));
    await waitFor(() => expect(screen.queryByTestId('procedures-new-draft')).toBeNull());
  });
});

// Decision 2026-10-09 "二次确认": a draft carrying suspected credentials publishes only with the
// person's confirmation. The catalog learns the count from the kernel's refusal, so the first
// Publish opens the question next to the button, and the second carries `credentialsReviewed`.
describe('CatalogPage — credential confirmation on Publish', () => {
  const refusal = (subject: string, count: number) =>
    new HttpError(
      'capability_error',
      `${subject} carries suspected credentials`,
      'credentials_review_required',
      {
        subject,
        suspectedSecretValues: count,
      },
    );

  it.each([
    { tab: 'skills', one: 'skill', id: 'skillId' },
    { tab: 'procedures', one: 'procedure', id: 'procedureId' },
  ] as const)(
    '$tab: the credential question follows the draft’s digest, as an Operation’s does',
    async ({ tab, one, id }) => {
      let current = { digest: 'sha256:first', description: 'FIRST' };
      const row = () => ({
        id: 'fam-9',
        version: 2,
        status: 'draft',
        name: 'rotate',
        description: current.description,
        draftDigest: current.digest,
      });
      const publish = `publish_${one}`;
      const http = scriptedHttp({
        [`list_${tab}`]: () => ({ items: [row()] }),
        [`get_${one}`]: () => ({ ...row(), markdown: '# body', steps: [] }),
        [publish]: (params) => {
          const sent = params as { draftDigest?: string; credentialsReviewed?: boolean };
          if (sent.draftDigest !== current.digest) {
            return Promise.reject(
              new HttpError('capability_error', 'draft changed', 'draft_changed'),
            );
          }
          if (sent.credentialsReviewed !== true) return Promise.reject(refusal(one, 1));
          return { id: 'fam-9', version: 2, status: 'published' };
        },
      });
      renderPage(http, tab);
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      const press = () =>
        fireEvent.click(
          within(screen.getByTestId(`${one}-detail`)).getByRole('button', { name: /^发布$/ }),
        );
      expect(detail.textContent).toContain('FIRST');
      press();
      fireEvent.click(await screen.findByTestId('credential-review-confirm'));

      // The digest changes: the list reloads, and the question starts afresh.
      current = { digest: 'sha256:second', description: 'SECOND' };
      press();
      await waitFor(() =>
        expect(screen.getByTestId(`${one}-detail`).textContent).toContain('SECOND'),
      );
      expect(screen.queryByTestId('credential-review')).toBeNull();
      press();
      const asked = (await screen.findByTestId('credential-review-confirm')) as HTMLInputElement;
      expect(asked.checked).toBe(false);
      expect(http.calls.filter((call) => call.name === publish).at(-1)?.params).toEqual(
        expect.not.objectContaining({ credentialsReviewed: true }),
      );
      expect(http.calls.find((call) => call.name === publish)?.params).toMatchObject({
        [id]: 'fam-9',
      });
    },
  );

  it('Operations: the refusal opens the question, Publish waits for the tick, the retry carries it', async () => {
    const seen: unknown[] = [];
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            draftDigest: 'sha256:d1',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        seen.push(params);
        if (seen.length === 1) {
          return Promise.reject(
            new HttpError(
              'capability_error',
              'operation carries suspected credentials',
              'credentials_review_required',
              {
                subject: 'operation',
                suspectedSecretValues: 1,
                suspectedSecretPaths: ['params_schema.properties.token.default'],
              },
            ),
          );
        }
        return {};
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const review = await within(detail).findByTestId('credential-review');
    expect(review.getAttribute('data-count')).toBe('1');
    // Legacy 807: an Operation's places read the same here as in the wizard and a bulk publish.
    expect(within(review).getByTestId('credential-review-paths').textContent).toBe(
      '参数定义.properties.token.default',
    );
    expect(screen.queryByTestId('toast')).toBeNull();
    const publish = within(detail).getByRole('button', { name: /^发布$/ }) as HTMLButtonElement;
    expect(publish.disabled).toBe(true);

    fireEvent.click(within(detail).getByTestId('credential-review-confirm'));
    expect(publish.disabled).toBe(false);
    fireEvent.click(publish);
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { gatekeeperId: 'gk-1', name: 'docker.restart', draftDigest: 'sha256:d1' },
      {
        gatekeeperId: 'gk-1',
        name: 'docker.restart',
        credentialsReviewed: true,
        draftDigest: 'sha256:d1',
      },
    ]);
  });

  it('legacy 174: a gate re-import that rewrites the draft drops the tick given for the old one', async () => {
    const seen: unknown[] = [];
    let digest = 'sha256:d1';
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'draft', draftDigest: digest },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        seen.push(params);
        if (seen.length === 1) return Promise.reject(refusal('operation', 1));
        if (seen.length === 2) {
          // The draft was rewritten in place between the question and the retry.
          digest = 'sha256:d2';
          return Promise.reject(
            new HttpError('capability_error', 'changed after it was read', 'draft_changed'),
          );
        }
        return {};
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const publish = () => fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    publish();
    await within(detail).findByTestId('credential-review');
    fireEvent.click(within(detail).getByTestId('credential-review-confirm'));
    publish();
    // The list reloads with the new draft: the question about the old one, and its tick, are gone.
    await waitFor(() => expect(within(detail).queryByTestId('credential-review')).toBeNull());
    publish();
    await waitFor(() => expect(seen).toHaveLength(3));
    expect(seen[1]).toMatchObject({ credentialsReviewed: true, draftDigest: 'sha256:d1' });
    expect(seen[2]).toEqual({
      gatekeeperId: 'gk-1',
      name: 'docker.restart',
      draftDigest: 'sha256:d2',
    });
  });

  it('Skills: the same flow on publish_skill', async () => {
    const seen: unknown[] = [];
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 1,
        gatekeeperCount: 0,
        caller: { id: 'p-owner', role: 'owner', displayName: 'Owner', kind: 'human' },
      }),
      list_skills: () => ({
        items: [{ id: 'sk-9', version: 2, status: 'draft', name: 'rotate', description: 'd' }],
      }),
      get_skill: () => null,
      publish_skill: (params) => {
        seen.push(params);
        if (seen.length === 1) return Promise.reject(refusal('skill', 2));
        return { id: 'sk-9', version: 2, status: 'published' };
      },
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const review = await within(detail).findByTestId('credential-review');
    expect(review.getAttribute('data-count')).toBe('2');
    fireEvent.click(within(detail).getByTestId('credential-review-confirm'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    await waitFor(() =>
      expect(seen).toEqual([
        { skillId: 'sk-9', version: 2 },
        { skillId: 'sk-9', version: 2, credentialsReviewed: true },
      ]),
    );
  });

  it('Workers: the same flow on publish_worker_definition', async () => {
    const seen: unknown[] = [];
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
        const row = {
          id: 'wd-2',
          version: 1,
          kind: 'worker',
          status: 'draft',
          definition: { name: 'Patcher' },
        };
        return { items: includeOwnDrafts ? [row] : [] };
      },
      publish_worker_definition: (params) => {
        seen.push(params);
        if (seen.length === 1) return Promise.reject(refusal('worker_definition', 1));
        return { id: 'wd-2', version: 1, status: 'published' };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByTestId('worker-draft-publish'));
    await within(detail).findByTestId('credential-review');
    expect((within(detail).getByTestId('worker-draft-publish') as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(within(detail).getByTestId('credential-review-confirm'));
    fireEvent.click(within(detail).getByTestId('worker-draft-publish'));
    await waitFor(() =>
      expect(seen).toEqual([
        { definitionId: 'wd-2', version: 1 },
        { definitionId: 'wd-2', version: 1, credentialsReviewed: true },
      ]),
    );
  });
});

// Legacy 302: a Worker draft that names what is not there is not published. The refusal says, next
// to Publish, each field by the editor's label with its values and what to do — not a toast — and
// 「按这份草稿改一版」 opens the editor on the next version with those same fields marked.
describe('CatalogPage — a Worker draft naming what is not there (legacy 302)', () => {
  it('Publish refused: the fields are named beside Publish, and the fix opens the editor with them marked', async () => {
    const draft = {
      id: 'wd-3',
      version: 1,
      kind: 'worker',
      status: 'draft',
      definition: {
        name: 'Patcher',
        systemPrompt: 'You patch things.',
        gates: ['gk-gone'],
        skills: ['draft-only'],
        model: 'fake/gone',
      },
    };
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
        return { items: includeOwnDrafts ? [draft] : [] };
      },
      list_capability_names: () => ({ items: [] }),
      list_models: () => ({ items: [] }),
      list_skills: () => ({ items: [] }),
      publish_worker_definition: () =>
        Promise.reject(
          new HttpError(
            'capability_error',
            'WorkerDefinition wd-3@1 names what is not there, so it is not published (...)',
            'unresolved_references',
            {
              unresolved: { gates: ['gk-gone'], skills: ['draft-only'], model: ['fake/gone'] },
            },
          ),
        ),
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByTestId('worker-draft-publish'));

    const problem = await within(detail).findByTestId('worker-publish-references');
    await waitFor(() => expect(document.activeElement).toBe(problem));
    expect(within(problem).getByTestId('worker-publish-references-model').textContent).toContain(
      '「fake/gone」不在模型目录里',
    );
    expect(within(problem).getByTestId('worker-publish-references-gates').textContent).toContain(
      '这个工作区没有「gk-gone」这个门',
    );
    expect(within(problem).getByTestId('worker-publish-references-skills').textContent).toContain(
      '「draft-only」没有已发布的版本',
    );
    expect(within(problem).queryByTestId('worker-publish-references-capabilities')).toBeNull();
    // Said beside Publish, not in a toast too.
    expect(screen.queryByTestId('toast')).toBeNull();

    fireEvent.click(within(problem).getByTestId('worker-publish-references-fix'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect(within(drawer).getByTestId('worker-unresolved-notice').textContent).toContain(
      'v1 引用了不存在的东西',
    );
    expect(drawer.textContent).toContain('「draft-only」没有已发布的版本');
    expect(drawer.textContent).toContain('这个工作区没有「gk-gone」这个门');
    expect(drawer.textContent).toContain('「fake/gone」不在模型目录里');
  });
});

// Legacy 542: the editor's own success screen refuses the same way, and its 「按这份草稿改一版」
// opens the editor again on the draft just proposed, the named fields marked — not a trip back to
// the draft's detail to press Publish once more.
describe('CatalogPage — the editor’s success screen, Publish refused for naming what is not there (legacy 542)', () => {
  const published = {
    id: 'wd-1',
    version: 2,
    kind: 'worker',
    status: 'published',
    definition: { name: 'Runner', systemPrompt: 'Run.', gates: ['gk-gone'] },
  };
  const proposed = { ...published, version: 3, status: 'draft' };
  const refused = () =>
    Promise.reject(
      new HttpError(
        'capability_error',
        'WorkerDefinition wd-1@3 names what is not there, so it is not published (...)',
        'unresolved_references',
        { unresolved: { gates: ['gk-gone'] } },
      ),
    );

  it('the fix opens the editor on the proposed draft with the field marked', async () => {
    let drafted = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items:
          (params as { includeOwnDrafts?: boolean }).includeOwnDrafts && drafted
            ? [proposed]
            : [published],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => {
        drafted = true;
        return proposed;
      },
      publish_worker_definition: refused,
    });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    const success = await within(drawer).findByTestId('draft-proposed');
    // The lists are read again once it is proposed — the draft is there before Publish is pressed.
    await screen.findByTestId('workers-my-drafts-section');
    fireEvent.click(within(success).getByTestId('draft-publish'));

    const problem = await within(success).findByTestId('worker-publish-references');
    expect(within(problem).getByTestId('worker-publish-references-gates').textContent).toContain(
      '这个工作区没有「gk-gone」这个门',
    );
    fireEvent.click(within(problem).getByTestId('worker-publish-references-fix'));

    await waitFor(() => expect(screen.queryByTestId('draft-proposed')).toBeNull());
    const reopened = await screen.findByTestId('worker-editor-drawer');
    expect(reopened.textContent).toMatch(/修改草稿 v3/);
    expect(within(reopened).getByTestId('worker-unresolved-notice').textContent).toContain(
      'v3 引用了不存在的东西',
    );
    expect(reopened.textContent).toContain('这个工作区没有「gk-gone」这个门');
    // UX P3 on #1512: focus starts at why, and the field it names is a button to that field.
    const notice = within(reopened).getByTestId('worker-unresolved-notice');
    await waitFor(() => expect(document.activeElement?.contains(notice)).toBe(true));
    fireEvent.click(within(notice).getByTestId('worker-unresolved-go-gates'));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('这个工作区没有「gk-gone」这个门'),
    );
    expect(within(reopened).getByTestId('wd-gates').contains(document.activeElement)).toBe(true);
    // Saving replaces that draft (legacy 680), as the draft's own 「按这份草稿改一版」 does.
    fireEvent.click(within(reopened).getByTestId('worker-submit'));
    await waitFor(() =>
      expect(
        http.calls.filter((c) => c.name === 'propose_worker_definition').at(-1)?.params,
      ).toMatchObject({ definitionId: 'wd-1', replacesDraft: 3 }),
    );
  });

  it('a draft the lists do not hold yet: its detail opens with the refusal and the same fix', async () => {
    let listed = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items:
          (params as { includeOwnDrafts?: boolean }).includeOwnDrafts && listed
            ? [proposed]
            : [published],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => proposed,
      publish_worker_definition: () => {
        // The lists read after the proposal did not have it yet; the next read does.
        listed = true;
        return refused();
      },
    });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByTestId('catalog-edit-as-draft'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    const success = await within(drawer).findByTestId('draft-proposed');
    fireEvent.click(within(success).getByTestId('draft-publish'));
    const problem = await within(success).findByTestId('worker-publish-references');
    fireEvent.click(within(problem).getByTestId('worker-publish-references-fix'));

    await waitFor(() => expect(screen.queryByTestId('worker-editor-drawer')).toBeNull());
    const shown = await screen.findByTestId('worker-detail');
    const again = await within(shown).findByTestId('worker-publish-references');
    expect(again.textContent).toContain('这个工作区没有「gk-gone」这个门');
    fireEvent.click(within(again).getByTestId('worker-publish-references-fix'));
    const reopened = await screen.findByTestId('worker-editor-drawer');
    const notice = within(reopened).getByTestId('worker-unresolved-notice');
    expect(notice.textContent).toContain('v3 引用了不存在的东西');
    // From the detail too, focus starts at why (UX P3 on #1512), not on the tab above.
    await waitFor(() => expect(document.activeElement?.contains(notice)).toBe(true));
  });
});

// S11 「门确认不存在」 B-a: an observe draft that declares answers meaning "does not exist" publishes
// only with the person's confirmation that the gate's credentials can see what it looks up. The
// row says the draft declares some, so the question is in front of Publish before the first click.
describe('CatalogPage — confirming the answers that mean “not there” on Publish', () => {
  const declaringDraft = (digest: string) => ({
    gatekeeperId: 'gk-1',
    name: 'record.get',
    status: 'draft',
    mode: 'observe',
    blastRadius: 'low',
    autoApprovable: true,
    absentAnswers: { statuses: [404] },
    draftDigest: digest,
  });

  it('asks before the click, keeps Publish disabled until it is ticked, and sends absentAnswersReviewed', async () => {
    const seen: unknown[] = [];
    const http = scriptedHttp({
      list_operations: () => ({ items: [declaringDraft('sha256:r1')] }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        seen.push(params);
        return {};
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const review = within(detail).getByTestId('operation-absent-review');
    expect(review.textContent).toContain(
      '发布前确认：目标系统回答 404 时，记为“要查的东西不存在”。',
    );
    // What else gives a 404 (review #501 on #757: the caveat follows what the binding declares).
    expect(review.textContent).toContain('没有权限（为隐藏资源回 404）、地址或代理配错');
    expect(review.textContent).toContain('没权限、地址或代理配错时不会这样回答');
    const publish = within(detail).getByRole('button', { name: /^发布$/ }) as HTMLButtonElement;
    expect(publish.disabled).toBe(true);
    // Nothing is recorded on a draft: the confirmation belongs to the published version.
    expect(within(detail).queryByTestId('catalog-detail-absent-reviewed')).toBeNull();
    expect(within(detail).queryByTestId('catalog-detail-absent-unreviewed')).toBeNull();

    fireEvent.click(within(detail).getByTestId('operation-absent-review-confirm'));
    expect(publish.disabled).toBe(false);
    fireEvent.click(publish);
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({
      gatekeeperId: 'gk-1',
      name: 'record.get',
      absentAnswersReviewed: true,
      draftDigest: 'sha256:r1',
    });
  });

  it('a refusal the row did not predict (an older read) opens the same question, and the retry carries the tick', async () => {
    const seen: unknown[] = [];
    const http = scriptedHttp({
      // The row read before the gate added the declaration: it says nothing about one.
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'record.get', status: 'draft', draftDigest: 'sha256:r1' },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: (params) => {
        seen.push(params);
        if (seen.length === 1) {
          return Promise.reject(
            new HttpError(
              'capability_error',
              'confirm the answers that mean "does not exist"',
              'absent_answers_review_required',
              { absentAnswers: { exitCodes: [4] } },
            ),
          );
        }
        return {};
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).queryByTestId('operation-absent-review')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const review = await within(detail).findByTestId('operation-absent-review');
    expect(review.textContent).toContain('命令以退出码 4 结束时，记为“要查的东西不存在”');
    // An exit code is misread differently from a 404: no permission, or any other failure the
    // command reports the same way — never an address or a proxy.
    expect(review.textContent).toContain('有的命令没有权限时也以同样的退出码结束（比如 ls、stat）');
    expect(review.textContent).toContain('kubectl 出错都退出 1');
    expect(review.textContent).toContain('没权限或命令出别的错时不会用这个退出码');
    expect(review.textContent).not.toContain('代理');
    expect(screen.queryByTestId('toast')).toBeNull();
    const publish = within(detail).getByRole('button', { name: /^发布$/ }) as HTMLButtonElement;
    expect(publish.disabled).toBe(true);
    fireEvent.click(within(detail).getByTestId('operation-absent-review-confirm'));
    fireEvent.click(publish);
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { gatekeeperId: 'gk-1', name: 'record.get', draftDigest: 'sha256:r1' },
      {
        gatekeeperId: 'gk-1',
        name: 'record.get',
        absentAnswersReviewed: true,
        draftDigest: 'sha256:r1',
      },
    ]);
  });

  it('a gate re-import that rewrites the draft drops the tick given for the old one', async () => {
    let digest = 'sha256:r1';
    const http = scriptedHttp({
      list_operations: () => ({ items: [declaringDraft(digest)] }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () => {
        digest = 'sha256:r2';
        return Promise.reject(
          new HttpError('capability_error', 'changed after it was read', 'draft_changed'),
        );
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const confirm = () =>
      within(detail).getByTestId('operation-absent-review-confirm') as HTMLInputElement;
    fireEvent.click(confirm());
    expect(confirm().checked).toBe(true);
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_operations')).toHaveLength(2),
    );
    await waitFor(() => expect(confirm().checked).toBe(false));
    expect(
      (within(detail).getByRole('button', { name: /^发布$/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('a published version says who confirmed its answers and when, or that nobody did', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'record.get',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            absentAnswers: { statuses: [404] },
            absentAnswersReview: { reviewedBy: 'p-owner', reviewedAt: '2026-10-24T01:00:00Z' },
          },
          {
            gatekeeperId: 'gk-1',
            name: 'unit.show',
            status: 'published',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            absentAnswers: { exitCodes: [4] },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
    });
    renderPage(http);
    const rowNamed = async (name: string) => {
      const row = (await screen.findAllByTestId('catalog-row')).find((candidate) =>
        candidate.textContent?.includes(name),
      );
      if (!row) throw new Error(`${name} row missing`);
      return row;
    };
    let detail = await selectRow(await rowNamed('record.get'));
    const reviewed = within(detail).getByTestId('catalog-detail-absent-reviewed');
    await waitFor(() => expect(reviewed.textContent).toContain('Owner'));
    // "Confirmed", not "confirmed when publishing": a revision carries the confirmation it replaces.
    expect(reviewed.textContent).toContain('确认于');
    expect(reviewed.textContent).not.toContain('发布时确认');
    expect(reviewed.textContent).toContain('门用的凭证看得到要查的东西');
    expect(within(detail).queryByTestId('operation-absent-review')).toBeNull();

    detail = await selectRow(await rowNamed('unit.show'));
    expect(within(detail).getByTestId('catalog-detail-absent-unreviewed').textContent).toContain(
      '发布于需要确认之前',
    );
    expect(within(detail).queryByTestId('catalog-detail-absent-reviewed')).toBeNull();
  });
});

// D-24 (kernel governance/capability/publish-authority.ts): publish_* / deprecate_* on a row
// another principal proposed is refused 403 not_proposer unless the caller is the owner — the
// catalog does not offer it to a builder there, and says why in its place.
describe('CatalogPage — proposer-only Publish / Deprecate (D-24)', () => {
  function workspaceAs(role: string, callerId = 'p-me') {
    return () => ({
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 3,
      gatekeeperCount: 1,
      caller: { id: callerId, role, displayName: 'Me', kind: 'human' },
    });
  }
  const refs = () => ({ items: [] });

  it.each([
    ['the owner, on a draft someone else proposed', 'owner', 'draft', 'p-other', true],
    ['a builder, on their own draft', 'builder', 'draft', 'p-me', true],
    ['a builder, on another principal’s draft', 'builder', 'draft', 'p-other', false],
    ['the owner, on a published row someone else proposed', 'owner', 'published', 'p-other', true],
    ['a builder, on their own published row', 'builder', 'published', 'p-me', true],
    ['a builder, on another principal’s published row', 'builder', 'published', 'p-other', false],
  ] as const)(
    'Operations: Publish / Deprecate for %s → offered: %s',
    async (_label, role, status, proposedBy, offered) => {
      const http = scriptedHttp({
        get_workspace: workspaceAs(role),
        list_operations: () => ({
          items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status, proposedBy }],
        }),
        get_operation_stats: () => ({ items: [] }),
        resolve_refs: refs,
      });
      renderPage(http);
      const row = await screen.findByTestId('catalog-row');
      await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
      const detail = await selectRow(row);
      const action = status === 'draft' ? /^发布$/ : /^弃用/;
      await waitFor(() =>
        expect(within(detail).queryByRole('button', { name: action }) !== null).toBe(offered),
      );
      const hint = within(detail).queryByTestId('catalog-proposer-only');
      expect(hint !== null).toBe(!offered);
      if (hint) {
        expect(hint.textContent).toMatch(status === 'draft' ? /提议人.*发布/ : /提议人.*弃用/);
      }
    },
  );

  it('Operations: with the role still unknown, Publish stays offered (the kernel decides)', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'draft', proposedBy: 'p-x' },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      resolve_refs: refs,
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(detail).getByRole('button', { name: /^发布$/ })).toBeTruthy();
    expect(within(detail).queryByTestId('catalog-proposer-only')).toBeNull();
  });

  it('Operations: a builder’s own revision draft over a live version someone else proposed is not offered Publish', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', proposedBy: 'p-o' },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            version: 2,
            proposedBy: 'p-me',
            governanceChange: {
              before: governanceFields({
                mode: 'execute',
                blastRadius: 'low',
                autoApprovable: false,
              }),
              after: governanceFields({
                mode: 'execute',
                blastRadius: 'low',
                autoApprovable: false,
              }),
              direction: 'neutral',
            },
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      resolve_refs: refs,
    });
    renderPage(http, 'operations', 'gk-1::docker.restart@draft');
    const detail = await screen.findByTestId('catalog-detail');
    await waitFor(() => expect(within(detail).getByTestId('catalog-proposer-only')).toBeTruthy());
    expect(within(detail).getByTestId('catalog-proposer-only').textContent).toMatch(/替换/);
    expect(within(detail).queryByRole('button', { name: /发布/ })).toBeNull();
  });

  it('Skills: a builder reviewing another principal’s draft gets the reason, not Publish', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_skills: () => ({
        items: [
          {
            id: 'sk-1',
            version: 1,
            status: 'draft',
            name: 'n',
            description: 'd',
            proposedBy: 'p-o',
          },
        ],
      }),
      get_skill: () => null,
      resolve_refs: refs,
    });
    renderPage(http, 'skills');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await waitFor(() =>
      expect(within(detail).getByTestId('catalog-proposer-only').textContent).toMatch(/发布/),
    );
    expect(within(detail).queryByRole('button', { name: /^发布$/ })).toBeNull();
  });

  it('Procedures: a builder on another principal’s published Procedure gets the reason, not Deprecate', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_procedures: () => ({
        items: [
          {
            id: 'pr-1',
            version: 1,
            status: 'published',
            name: 'n',
            description: 'd',
            steps: [],
            proposedBy: 'p-o',
          },
        ],
      }),
      resolve_refs: refs,
    });
    renderPage(http, 'procedures');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await waitFor(() =>
      expect(within(detail).getByTestId('catalog-proposer-only').textContent).toMatch(/弃用/),
    );
    expect(within(detail).queryByRole('button', { name: /弃用/ })).toBeNull();
  });

  it('Workers: a builder on another principal’s published definition gets the reason, not Deprecate', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
            proposedBy: 'p-o',
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await waitFor(() =>
      expect(within(detail).getByTestId('catalog-proposer-only').textContent).toMatch(/弃用/),
    );
    expect(within(detail).queryByRole('button', { name: /弃用/ })).toBeNull();
  });

  it.each([
    ['a builder, over a published version someone else proposed', 'builder', 'p-o', false],
    ['a builder, over their own published version', 'builder', 'p-me', true],
    ['the owner, over a published version someone else proposed', 'owner', 'p-o', true],
  ] as const)(
    'Workers: Publish on a new version of a family for %s → offered: %s (legacy 315)',
    async (_label, role, liveProposedBy, offered) => {
      const published = {
        id: 'wd-1',
        version: 1,
        kind: 'worker',
        status: 'published',
        definition: { name: 'Fixer' },
        proposedBy: liveProposedBy,
      };
      const draft = { ...published, version: 2, status: 'draft', proposedBy: 'p-me' };
      const http = scriptedHttp({
        get_workspace: workspaceAs(role),
        list_worker_definitions: (params) => ({
          items: (params as { includeOwnDrafts?: boolean } | undefined)?.includeOwnDrafts
            ? [published, draft]
            : [published],
        }),
      });
      renderPage(http, 'workers', 'wd-1@2');
      await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
      const detail = await screen.findByTestId('catalog-detail');
      await waitFor(() =>
        expect(within(detail).queryByRole('button', { name: /^发布/ }) !== null).toBe(offered),
      );
      const hint = within(detail).queryByTestId('catalog-proposer-only');
      expect(hint !== null).toBe(!offered);
      if (hint) expect(hint.textContent).toMatch(/替换/);
    },
  );

  it('a not_proposer refusal on Publish does not close Publish for the session', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'draft', name: 'a', description: 'd' },
          { id: 'sk-2', version: 1, status: 'draft', name: 'b', description: 'd' },
        ],
      }),
      get_skill: () => null,
      publish_skill: () =>
        Promise.reject(new HttpError('capability_error', 'proposed by another', 'not_proposer')),
    });
    renderPage(http, 'skills');
    const rows = await screen.findAllByTestId('catalog-row');
    const detail = await selectRow(rows[0] as HTMLElement);
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    await screen.findByTestId('toast');
    const other = await selectRow(screen.getAllByTestId('catalog-row')[1] as HTMLElement);
    await waitFor(() => expect(within(other).getByRole('button', { name: /^发布$/ })).toBeTruthy());
  });
});

describe('legacy 488: a button its own action takes away hands focus on, not to <body>', () => {
  const activeTab = () =>
    document.querySelector('[role="tablist"] [role="tab"][aria-selected="true"]');

  it('publishing an Operation draft focuses its title once Publish is gone', async () => {
    let published = false;
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'orders.lookup',
            status: published ? 'published' : 'draft',
            version: 1,
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      publish_operation: () => {
        published = true;
        return {};
      },
    });
    renderPage(http, 'operations');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const publish = within(detail).getByRole('button', { name: /^发布$/ });
    publish.focus();
    fireEvent.click(publish);
    await waitFor(() =>
      expect(within(detail).queryByRole('button', { name: /^发布$/ })).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(detail.querySelector('.catalog-detail-title')),
    );
  });

  it('publishing a Skill draft focuses its title', async () => {
    let published = false;
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 1,
        gatekeeperCount: 0,
        caller: { id: 'p-owner', role: 'owner', displayName: 'Owner', kind: 'human' },
      }),
      list_skills: () => ({
        items: [
          {
            id: 'sk-9',
            version: 1,
            status: published ? 'published' : 'draft',
            name: 'rotate',
            description: 'd',
            draftDigest: 'sha256:d',
          },
        ],
      }),
      get_skill: () => null,
      publish_skill: () => {
        published = true;
        return { status: 'published' };
      },
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const publish = within(detail).getByRole('button', { name: /^发布$/ });
    publish.focus();
    fireEvent.click(publish);
    await waitFor(() =>
      expect(document.activeElement).toBe(detail.querySelector('.catalog-detail-title')),
    );
  });

  it('discarding a draft closes its detail and focuses the section’s tab', async () => {
    let discarded = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const { includeOwnDrafts } = (params ?? {}) as { includeOwnDrafts?: boolean };
        if (discarded) return { items: [] };
        const row = {
          id: 'wd-3',
          version: 1,
          kind: 'worker',
          status: 'draft',
          definition: { name: 'Throwaway' },
        };
        return { items: includeOwnDrafts ? [row] : [] };
      },
      discard_draft: () => {
        discarded = true;
        return { kind: 'worker_definition', id: 'wd-3', version: 1 };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /丢弃/ }));
    const confirm = await screen.findByTestId('worker-draft-discard-wd-3@1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('workers-my-drafts-section')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(activeTab()));
    expect(activeTab()?.getAttribute('data-value')).toBe('workers');
  });
});

// E2-0b (review #493 on #764, F2): a reviewer rejects someone else's pending Skill / Procedure
// draft with a reason (`reject_draft`) — the owner, or the proposer of the version in use.
describe('CatalogPage — reject a pending draft (E2-0b)', () => {
  function workspaceAs(role: string, callerId = 'p-me') {
    return () => ({
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 3,
      gatekeeperCount: 1,
      caller: { id: callerId, role, displayName: 'Me', kind: 'human' },
    });
  }
  const inUseSkill = {
    id: 'sk-1',
    version: 1,
    status: 'published',
    name: 'restart-web',
    description: 'Restart web',
    proposedBy: 'p-me',
  };
  const draftSkill = {
    ...inUseSkill,
    version: 2,
    status: 'draft',
    proposedBy: 'p-other',
    draftDigest: 'sha256:v2',
    inUse: inUseSkill,
  };

  it('Skills: the proposer of the version in use rejects another builder’s draft with a required reason; the family shows v1 again', async () => {
    let rejected = false;
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_skills: () => ({ items: [rejected ? inUseSkill : draftSkill] }),
      get_skill: () => null,
      reject_draft: () => {
        rejected = true;
        return { kind: 'skill', id: 'sk-1', version: 2 };
      },
    });
    renderPage(http, 'skills');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    // Its own proposer discards it; this caller only rejects.
    expect(within(detail).queryByTestId('skill-discard-confirm-sk-1-trigger')).toBeNull();
    fireEvent.click(await within(detail).findByTestId('skill-reject-confirm-sk-1-trigger'));

    const confirm = await screen.findByTestId('skill-reject-confirm-sk-1');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('restart-web v2');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
      /已发布的 v1 照常在用，不受影响.*之后可以再为这个 Skill 提议下一版本/,
    );
    const button = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(confirm).getByTestId('skill-reject-confirm-sk-1-reason'), {
      target: { value: '   ' },
    });
    expect(button.disabled).toBe(true);
    fireEvent.change(within(confirm).getByTestId('skill-reject-confirm-sk-1-reason'), {
      target: { value: '  Step two repeats step one.  ' },
    });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);

    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'reject_draft')?.params).toEqual({
        kind: 'skill',
        id: 'sk-1',
        version: 2,
        draftDigest: 'sha256:v2',
        reason: 'Step two repeats step one.',
      }),
    );
    expect((await screen.findByTestId('toast')).textContent).toMatch(/已拒绝 restart-web v2/);
    // The family's row is its version in use again, still open.
    const after = await screen.findByTestId('skill-detail');
    await waitFor(() => expect(within(after).getByText('v1')).toBeTruthy());
    expect(within(after).queryByTestId('skill-reject-confirm-sk-1-trigger')).toBeNull();
    // Legacy 488 (#772 UX P3-2): Reject went away with the draft — focus is on the title.
    await waitFor(() =>
      expect(document.activeElement).toBe(after.querySelector('.catalog-detail-title')),
    );
  });

  it('Skills: while a draft is being evaluated, neither its proposer’s 丢弃 nor a reviewer’s 拒绝 opens; they say why (#833 UX P3-1)', async () => {
    const running = {
      id: 'e-1',
      status: 'running',
      stage: 'regression',
      verdict: null,
      reason: null,
      decidedBy: null,
      costUsd: 0,
      createdBy: 'p-other',
      createdAt: '2026-10-30T00:00:00.000Z',
      finishedAt: null,
      cancelledBy: null,
      suite: { id: 's-1', name: 'restart drills', version: 3 },
      workerDefinition: { id: 'wd-1', version: 1 },
      candidate: { skillId: 'sk-1', version: 2, name: 'restart-web', draftDigest: 'sha256:v2' },
      baseline: { skillId: 'sk-1', version: 1, name: 'restart-web' },
      mechanism: null,
    };
    const held = async (trigger: string) => {
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      await within(detail).findByTestId('skill-draft-evaluating');
      const button = (await within(detail).findByTestId(trigger)) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(true));
      expect(within(detail).getByTestId('skill-actions-held').textContent).toContain('评测进行中');
    };

    const reviewer = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_skills: () => ({ items: [draftSkill] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [running] }),
    });
    renderPage(reviewer, 'skills');
    await held('skill-reject-confirm-sk-1-trigger');
    cleanup();

    const proposer = scriptedHttp({
      get_workspace: workspaceAs('builder', 'p-other'),
      list_skills: () => ({ items: [draftSkill] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [running] }),
    });
    renderPage(proposer, 'skills');
    await held('skill-discard-confirm-sk-1-trigger');
    expect(proposer.calls.some((c) => c.name === 'discard_draft')).toBe(false);
  });

  it.each([
    ['the owner, on another principal’s draft', true, 'owner', 'p-other', 'p-other'],
    ['the owner, on a draft of a family with no version in use', true, 'owner', 'p-other', null],
    ['the proposer of the version in use', true, 'builder', 'p-other', 'p-me'],
    ['a builder who proposed neither', false, 'builder', 'p-other', 'p-other'],
    ['a builder, on a family with no version in use', false, 'builder', 'p-other', null],
    ['the draft’s own proposer (who discards it instead)', false, 'builder', 'p-me', 'p-me'],
  ] as const)(
    'Skills: Reject for %s → offered: %s',
    async (_label, offered, role, draftBy, inUseBy) => {
      const draft = {
        ...draftSkill,
        proposedBy: draftBy,
        ...(inUseBy === null
          ? { version: 1, inUse: undefined }
          : { inUse: { ...inUseSkill, proposedBy: inUseBy } }),
      };
      const http = scriptedHttp({
        get_workspace: workspaceAs(role),
        list_skills: () => ({ items: [draft] }),
        get_skill: () => null,
      });
      renderPage(http, 'skills');
      await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
      const detail = await selectRow(await screen.findByTestId('catalog-row'));
      await waitFor(() =>
        expect(within(detail).queryByTestId('skill-reject-confirm-sk-1-trigger') !== null).toBe(
          offered,
        ),
      );
    },
  );

  it('the owner rejecting a family’s only draft says the family leaves the catalog', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('owner'),
      list_skills: () => ({ items: [{ ...draftSkill, version: 1, inUse: undefined }] }),
      get_skill: () => null,
    });
    renderPage(http, 'skills');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(await within(detail).findByTestId('skill-reject-confirm-sk-1-trigger'));
    const confirm = await screen.findByTestId('skill-reject-confirm-sk-1');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toBe(
      '这个 Skill 还没有发布过的版本，拒绝后它会从目录里消失',
    );
  });

  it('a refusal shows in the confirm and keeps the reason; a draft swapped since it was read is read again', async () => {
    let refusal = 'not_proposer';
    const http = scriptedHttp({
      get_workspace: workspaceAs('builder'),
      list_skills: () => ({ items: [draftSkill] }),
      get_skill: () => null,
      reject_draft: () => Promise.reject(new HttpError('capability_error', 'refused', refusal)),
    });
    renderPage(http, 'skills');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(await within(detail).findByTestId('skill-reject-confirm-sk-1-trigger'));
    const confirm = await screen.findByTestId('skill-reject-confirm-sk-1');
    const reason = within(confirm).getByTestId(
      'skill-reject-confirm-sk-1-reason',
    ) as HTMLTextAreaElement;
    fireEvent.change(reason, { target: { value: 'Not needed.' } });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    const error = await within(confirm).findByTestId('confirm-error');
    expect(error.textContent).toMatch(/只有工作区所有者或在用版本的提议人能拒绝这份草稿/);
    expect(reason.value).toBe('Not needed.');
    // A per-row refusal, not a role denial: Reject stays offered.
    expect(within(detail).getByTestId('skill-reject-confirm-sk-1-trigger')).toBeTruthy();

    refusal = 'draft_changed';
    const listsBefore = http.calls.filter((c) => c.name === 'list_skills').length;
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    expect((await screen.findByTestId('toast')).textContent).toContain(
      '这份草稿在你查看之后被修改过',
    );
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_skills').length).toBeGreaterThan(
        listsBefore,
      ),
    );
  });

  it('Procedures: the owner rejects a pending draft; reject_draft{kind: procedure} names the draft reviewed', async () => {
    const inUse = {
      id: 'pr-1',
      version: 2,
      status: 'published',
      name: 'Deploy',
      description: 'Deploy web',
      proposedBy: 'p-other',
      steps: [{ kind: 'approval', description: 'A human approves.' }],
    };
    const draft = {
      ...inUse,
      version: 3,
      status: 'draft',
      proposedBy: 'p-other',
      draftDigest: 'sha256:pr-v3',
      inUse,
    };
    const http = scriptedHttp({
      get_workspace: workspaceAs('owner'),
      list_procedures: () => ({ items: [draft] }),
      reject_draft: () => ({ kind: 'procedure', id: 'pr-1', version: 3 }),
    });
    renderPage(http, 'procedures');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(await within(detail).findByTestId('procedure-reject-confirm-pr-1-trigger'));
    const confirm = await screen.findByTestId('procedure-reject-confirm-pr-1');
    expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
      /已发布的 v2 照常在用.*之后可以再为这个流程提议下一版本/,
    );
    fireEvent.change(within(confirm).getByTestId('procedure-reject-confirm-pr-1-reason'), {
      target: { value: 'Verify step is missing a check.' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'reject_draft')?.params).toEqual({
        kind: 'procedure',
        id: 'pr-1',
        version: 3,
        draftDigest: 'sha256:pr-v3',
        reason: 'Verify step is missing a check.',
      }),
    );
  });

  it('the version in use, opened read-only beside the draft, offers no Reject', async () => {
    const http = scriptedHttp({
      get_workspace: workspaceAs('owner'),
      list_skills: () => ({ items: [draftSkill] }),
      get_skill: () => null,
    });
    renderPage(http, 'skills');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('skill-reject-confirm-sk-1-trigger');
    fireEvent.click(within(detail).getByTestId('skill-detail-open-in-use'));
    await screen.findByTestId('skill-detail-pending-draft-note');
    expect(screen.queryByTestId('skill-reject-confirm-sk-1-trigger')).toBeNull();
  });
});

describe('legacy 493 and the deprecated Operation’s detail (UX acceptance of #776)', () => {
  it('a Procedure publish refused for a step’s Worker says which step, which Worker and why, next to Publish', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 1,
        gatekeeperCount: 0,
        caller: { id: 'p-owner', role: 'owner', displayName: 'Owner', kind: 'human' },
      }),
      list_procedures: () => ({
        items: [
          {
            id: 'pr-9',
            version: 1,
            status: 'draft',
            name: 'stock-check',
            description: 'd',
            draftDigest: 'sha256:d',
            steps: [
              { kind: 'approval', description: 'sign off' },
              { kind: 'worker', definitionId: 'wd-1', version: 2 },
            ],
          },
        ],
      }),
      resolve_refs: () => ({
        items: [{ id: 'wd-1', kind: 'workerDefinition', name: 'Fixer', typeName: 'worker' }],
      }),
      publish_procedure: () => {
        throw new HttpError(
          'capability_error',
          'Procedure step 1 does not resolve: WorkerDefinition wd-1@2 is not published: WorkerDefinition is deprecated',
          'invalid_step_reference',
        );
      },
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /^发布$/ }));
    const problem = await within(detail).findByTestId('procedure-publish-step-reference');
    await waitFor(() => expect(document.activeElement).toBe(problem));
    expect(problem.textContent).toMatch(/有一步现在用不了，所以没有发布/);
    expect(problem.textContent).toMatch(/第 2 步/);
    expect(problem.textContent).toMatch(/v2 没有发布，或已弃用、已丢弃/);
    await waitFor(() => expect(within(problem).getByText('Fixer')).toBeTruthy());
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('deprecating an Operation keeps its detail open on the deprecated version, focus on its title', async () => {
    let deprecated = false;
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: deprecated ? 'deprecated' : 'published',
            version: 1,
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      deprecate_operation: () => {
        deprecated = true;
        return {};
      },
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const deprecate = within(detail).getByRole('button', { name: /弃用/ });
    deprecate.focus();
    fireEvent.click(deprecate);
    const confirm = await screen.findByTestId('operation-deprecate-confirm-gk-1::docker.restart');
    // Legacy 749: a deprecated Operation takes no new version — proposing or importing it is refused.
    expect(confirm.textContent).toMatch(
      /除非它已有一份待发布的草稿，弃用后同名的提议和导入都会被拒绝，不能再开新版本/,
    );
    expect(confirm.textContent).not.toMatch(/重新提议并发布/);
    expect(confirm.textContent).not.toMatch(/随时可以重新发布恢复/);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('operation-detail').getAttribute('data-operation-key')).toBe(
        'gk-1::docker.restart@v1',
      ),
    );
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
    expect(screen.getAllByTestId('catalog-row')[0]?.getAttribute('aria-current')).toBe('true');
    // Legacy 501: no way back is offered. Legacy 749: and none under this name either.
    const note = screen.getByTestId('operation-deprecated-note');
    expect(note.textContent).toMatch(/弃用不能撤销/);
    expect(note.textContent).toMatch(/版本都已弃用，同名的提议和导入都会被拒绝，不能再开新版本/);
    expect(note.textContent).not.toMatch(/会作为新版本出现/);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('operation-detail').querySelector('.catalog-detail-title'),
      ),
    );
  });

  it('legacy 423 (review #493 on #1223): Deprecate names the version shown; one published since is refused version_changed — nothing deprecated, the toast says so and the catalog reloads it', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_operations: () => {
        listed += 1;
        // v2 was published after the page read the catalog.
        return {
          items: [
            {
              gatekeeperId: 'gk-1',
              name: 'docker.restart',
              status: 'published',
              version: listed === 1 ? 1 : 2,
            },
          ],
        };
      },
      get_operation_stats: () => ({ items: [] }),
      deprecate_operation: () =>
        Promise.reject(
          new HttpError(
            'capability_error',
            'deprecate_operation: Operation docker.restart on gatekeeper gk-1 is at v2 now, not the v1 that was reviewed',
            'version_changed',
          ),
        ),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));
    const confirm = await screen.findByTestId('operation-deprecate-confirm-gk-1::docker.restart');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toMatch(/无法弃用 docker\.restart/);
    expect(toast.textContent).toContain('在你查看之后它有了新版本，本次没有写入任何内容');
    expect(http.calls.find((c) => c.name === 'deprecate_operation')?.params).toEqual({
      gatekeeperId: 'gk-1',
      name: 'docker.restart',
      version: 1,
    });
    await waitFor(() => expect(listed).toBe(2));
    // Still on the live Operation, now v2 — not sent to a deprecated v1.
    expect(screen.getByTestId('operation-detail').getAttribute('data-operation-key')).toBe(
      'gk-1::docker.restart',
    );
    // Legacy 750: and its title says it is v2 now.
    await waitFor(() =>
      expect(screen.getByTestId('operation-detail-version').textContent).toBe('v2'),
    );
  });

  it('legacy 749: a deprecated version of an Operation still published or drafted under another version says that version is unaffected', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'deprecated', version: 1 },
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', version: 2 },
          { gatekeeperId: 'gk-1', name: 'docker.stop', status: 'deprecated', version: 1 },
          { gatekeeperId: 'gk-1', name: 'docker.stop', status: 'draft', version: 2 },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('catalog-row');
    const noteOf = async (key: string) => {
      const row = rows.find((el) => el.querySelector(`[data-testid="catalog-row-gate-${key}"]`));
      if (!row) throw new Error(`no row ${key}`);
      const detail = await selectRow(row);
      expect(within(detail).getByTestId('operation-detail-version').textContent).toBe('v1');
      return within(detail).getByTestId('operation-deprecated-note');
    };
    const restart = await noteOf('gk-1::docker.restart@v1');
    expect(restart.textContent).toMatch(/这个动作的 v2（已发布）不受影响/);
    expect(restart.textContent).not.toMatch(/版本都已弃用/);
    // Legacy 753: the version named links to its own detail.
    const restartLink = within(restart).getByTestId('operation-deprecated-live-link');
    expect(restartLink.textContent).toBe('v2');
    expect(restartLink.getAttribute('href')).toBe(
      '#/govern/catalog/operations/gk-1%3A%3Adocker.restart',
    );
    const stop = await noteOf('gk-1::docker.stop@v1');
    expect(stop.textContent).toMatch(/这个动作的 v2（草稿）不受影响/);
    expect(within(stop).getByTestId('operation-deprecated-live-link').getAttribute('href')).toBe(
      '#/govern/catalog/operations/gk-1%3A%3Adocker.stop',
    );
  });

  it('legacy 754: the version linked from a deprecated note opens that version, and back returns', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'deprecated', version: 1 },
          { gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', version: 2 },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    window.location.hash = hrefs.catalog('operations', 'gk-1::docker.restart@v1');
    try {
      render(
        <PermissionsProvider>
          <ToastProvider>
            <HashHarness http={http} />
          </ToastProvider>
        </PermissionsProvider>,
      );
      const detail = await screen.findByTestId('catalog-detail');
      await waitFor(() =>
        expect(within(detail).getByTestId('operation-detail-version').textContent).toBe('v1'),
      );
      const link = within(detail).getByTestId('operation-deprecated-live-link');
      // A click focuses the link first, as a browser does — the focus the note takes with it.
      link.focus();
      fireEvent.click(link);
      await waitFor(() =>
        expect(
          within(screen.getByTestId('catalog-detail')).getByTestId('operation-detail-version')
            .textContent,
        ).toBe('v2'),
      );
      // Legacy 755: the link left with the note, so focus lands on v2's detail title.
      await waitFor(() =>
        expect(document.activeElement?.classList.contains('catalog-detail-title')).toBe(true),
      );
      expect(screen.getByTestId('catalog-detail').contains(document.activeElement)).toBe(true);
      expect(window.location.hash).toBe(hrefs.catalog('operations', 'gk-1::docker.restart'));
      expect(screen.queryByTestId('operation-deprecated-note')).toBeNull();
      // Back is the hash going back to v1's — the deprecated version opens again.
      window.location.hash = hrefs.catalog('operations', 'gk-1::docker.restart@v1');
      await waitFor(() => expect(screen.getByTestId('operation-deprecated-note')).toBeTruthy());
      expect(
        within(screen.getByTestId('catalog-detail')).getByTestId('operation-detail-version')
          .textContent,
      ).toBe('v1');
    } finally {
      window.location.hash = '';
    }
  });

  it('legacy 423: a deprecate of the version shown names that version in the toast', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'published', version: 3 }],
      }),
      get_operation_stats: () => ({ items: [] }),
      deprecate_operation: () => ({
        gatekeeperId: 'gk-1',
        name: 'docker.restart',
        version: 3,
        status: 'deprecated',
      }),
    });
    renderPage(http);
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));
    const confirm = await screen.findByTestId('operation-deprecate-confirm-gk-1::docker.restart');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toMatch(/docker\.restart 已弃用 v3/);
    expect(http.calls.find((c) => c.name === 'deprecate_operation')?.params).toMatchObject({
      version: 3,
    });
  });

  it('deprecating a Skill no longer listed closes its detail, focus on the Skills tab', async () => {
    let deprecated = false;
    const http = scriptedHttp({
      list_skills: () => ({
        items: deprecated
          ? []
          : [
              {
                id: 'sk-1',
                version: 2,
                status: 'published',
                name: 'diagnose-net',
                description: 'd',
              },
            ],
      }),
      deprecate_skill: () => {
        deprecated = true;
        return {};
      },
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const deprecate = within(detail).getByRole('button', { name: /弃用/ });
    deprecate.focus();
    fireEvent.click(deprecate);
    const confirm = await screen.findByTestId('skill-deprecate-confirm-sk-1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('catalog-row')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('catalog-detail')).toBeNull());
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-selected')).toBe('true'));
    expect(document.activeElement?.getAttribute('role')).toBe('tab');
  });

  it('at a narrow width, deprecating a Skill no longer listed closes the sheet with focus on the Skills tab (UX acceptance of #782, R-1)', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    try {
      let deprecated = false;
      const http = scriptedHttp({
        list_skills: () => ({
          items: deprecated
            ? []
            : [
                {
                  id: 'sk-1',
                  version: 2,
                  status: 'published',
                  name: 'diagnose-net',
                  description: 'd',
                },
              ],
        }),
        deprecate_skill: () => {
          deprecated = true;
          return {};
        },
      });
      renderPage(http, 'skills');
      const row = await screen.findByTestId('catalog-row');
      row.focus();
      const detail = await selectRow(row);
      expect(detail.getAttribute('role')).toBe('dialog');
      fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));
      const confirm = await screen.findByTestId('skill-deprecate-confirm-sk-1');
      fireEvent.click(within(confirm).getByTestId('confirm-button'));
      await waitFor(() => expect(screen.queryByTestId('catalog-detail')).toBeNull());
      await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('tab'));
      expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('deprecating a Procedure whose earlier published version is still listed keeps that detail open', async () => {
    let deprecated = false;
    const http = scriptedHttp({
      list_procedures: () => ({
        items: [
          {
            id: 'pr-1',
            version: deprecated ? 1 : 2,
            status: 'published',
            name: 'restart-verify',
            description: 'd',
          },
        ],
      }),
      deprecate_procedure: () => {
        deprecated = true;
        return {};
      },
    });
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    fireEvent.click(within(detail).getByRole('button', { name: /弃用/ }));
    const confirm = await screen.findByTestId('procedure-deprecate-confirm-pr-1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'deprecate_procedure')).toBe(true),
    );
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_procedures').length).toBeGreaterThan(1),
    );
    await waitFor(() =>
      expect(screen.getByTestId('catalog-row').getAttribute('aria-current')).toBe('true'),
    );
    expect(screen.getByTestId('catalog-detail')).toBeTruthy();
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
  });

  it('a link to an Operation whose status changed since still opens it', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [{ gatekeeperId: 'gk-1', name: 'docker.restart', status: 'deprecated', version: 3 }],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http, 'operations', 'gk-1::docker.restart');
    const detail = await screen.findByTestId('operation-detail');
    expect(detail.getAttribute('data-operation-key')).toBe('gk-1::docker.restart@v3');
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
    // The row shown is the row marked in the list.
    expect(screen.getByTestId('catalog-row').getAttribute('aria-current')).toBe('true');
  });
});

describe('CatalogPage — Skill usage (S11 W1a E2-1)', () => {
  function workspaceAs(role: string) {
    return {
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 1,
      gatekeeperCount: 0,
      caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
    };
  }

  function catalog(role: string) {
    return scriptedHttp({
      get_workspace: () => workspaceAs(role),
      list_skills: () => ({
        items: [
          { id: 'sk-1', version: 1, status: 'published', name: 'restart-web', description: 'd' },
        ],
      }),
      get_skill: () => ({
        id: 'sk-1',
        version: 1,
        status: 'published',
        name: 'restart-web',
        description: 'd',
        markdown: '# body',
      }),
      get_skill_stats: () => ({
        skillId: 'sk-1',
        name: 'restart-web',
        reviewStreak: 3,
        versions: [
          {
            version: 1,
            status: 'published',
            usage: {
              runs: 4,
              text: { inPrompt: 0, read: 3, notRead: 1, unknown: 0 },
              tasks: { completed: 3, failed: 1, cancelled: 0, inProgress: 0 },
              lastUsedAt: new Date().toISOString(),
            },
            outcomes: {
              primary: { achieved: 2, notAchieved: 1, total: 3, attainment: 2 / 3 },
              proxy: { achieved: 0, notAchieved: 0, total: 0, attainment: null },
              byBasis: [
                { basis: 'verified_by_check', achieved: 0, notAchieved: 0 },
                { basis: 'requester', achieved: 2, notAchieved: 1 },
                { basis: 'reviewer_assessed', achieved: 0, notAchieved: 0 },
                { basis: 'agent_reported', achieved: 0, notAchieved: 0 },
              ],
              refuted: 0,
            },
            outcomesWithoutText: {
              primary: { achieved: 0, notAchieved: 0, total: 0, attainment: null },
              proxy: { achieved: 0, notAchieved: 0, total: 0, attainment: null },
              byBasis: [],
              refuted: 0,
            },
            reviewSuggested: false,
            segments: [],
          },
        ],
        failureGroups: [],
      }),
    });
  }

  it('a builder sees the family’s usage on the Skill’s detail', async () => {
    const http = catalog('builder');
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const usage = await within(detail).findByTestId('skill-usage-version-1');
    expect(usage.textContent).toContain('完成 3 · 失败 1');
    expect(within(usage).getByTestId('skill-usage-attainment').textContent).toBe('2 / 3');
    expect(http.calls.find((call) => call.name === 'get_skill_stats')?.params).toEqual({
      skillId: 'sk-1',
    });
  });

  it('a member’s Skill detail has no usage and asks for none', async () => {
    const http = catalog('member');
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('skill-detail-body');
    expect(within(detail).queryByTestId('skill-usage')).toBeNull();
    expect(http.calls.some((call) => call.name === 'get_skill_stats')).toBe(false);
  });
});

describe('CatalogPage — Worker usage (S11 GO16a)', () => {
  function workspaceAs(role: string) {
    return {
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 1,
      gatekeeperCount: 0,
      caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
    };
  }

  const tier = (achieved: number, notAchieved: number) => ({
    achieved,
    notAchieved,
    total: achieved + notAchieved,
    attainment: achieved + notAchieved > 0 ? achieved / (achieved + notAchieved) : null,
  });
  const outcomes = {
    primary: tier(1, 1),
    proxy: tier(0, 0),
    byBasis: [
      { basis: 'verified_by_check', achieved: 1, notAchieved: 0 },
      { basis: 'requester', achieved: 0, notAchieved: 1 },
      { basis: 'reviewer_assessed', achieved: 0, notAchieved: 0 },
      { basis: 'agent_reported', achieved: 0, notAchieved: 0 },
    ],
    refuted: 0,
  };
  const used = {
    runs: 2,
    tasks: { completed: 1, failed: 1, cancelled: 0, inProgress: 0 },
    lastUsedAt: new Date().toISOString(),
  };

  function catalog(role: string, row: { kind: string; status: string }) {
    return scriptedHttp({
      get_workspace: () => workspaceAs(role),
      list_worker_definitions: () => ({
        items: [
          { id: 'wd-1', version: 1, ...row, proposedBy: 'p-me', definition: { name: 'Fixer' } },
        ],
      }),
      get_worker_definition_stats: () => ({
        definitionId: 'wd-1',
        name: 'Fixer',
        reviewStreak: 3,
        versions: [
          {
            version: 1,
            status: 'published',
            usage: used,
            outcomes,
            reviewSuggested: false,
            segments: [],
            combinations: [
              {
                specRef: null,
                specDigest: null,
                fields: [],
                usage: used,
                outcomes,
                reviewSuggested: false,
              },
            ],
          },
        ],
        failureGroups: [],
      }),
      get_combination_candidates: () => null,
    });
  }

  it('a builder sees the family’s usage on a published Worker’s detail', async () => {
    const http = catalog('builder', { kind: 'worker', status: 'published' });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const usage = await within(detail).findByTestId('worker-usage-version-1');
    expect(usage.textContent).toContain('完成 1 · 失败 1');
    expect(
      within(within(usage).getByTestId('worker-usage-version-1-numbers')).getByTestId(
        'worker-usage-attainment',
      ).textContent,
    ).toBe('1 / 2');
    expect(http.calls.find((call) => call.name === 'get_worker_definition_stats')?.params).toEqual({
      definitionId: 'wd-1',
    });
  });

  it.each([
    ['a member’s detail', 'member', { kind: 'worker', status: 'published' }],
    ['a draft (it never runs)', 'builder', { kind: 'worker', status: 'draft' }],
    ['an entry definition (it takes no Tasks)', 'builder', { kind: 'entry', status: 'published' }],
  ] as const)('%s has no usage and asks for none', async (_case, role, row) => {
    const http = catalog(role, row);
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('worker-detail-definition');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    expect(within(detail).queryByTestId('worker-usage')).toBeNull();
    expect(http.calls.some((call) => call.name === 'get_worker_definition_stats')).toBe(false);
  });
});

describe('CatalogPage — Procedure usage (S11 W1a E2-2)', () => {
  function workspaceAs(role: string) {
    return {
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 1,
      gatekeeperCount: 0,
      caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
    };
  }

  function catalog(role: string) {
    return scriptedHttp({
      get_workspace: () => workspaceAs(role),
      list_procedures: () => ({
        items: [
          {
            id: 'pr-1',
            version: 1,
            status: 'published',
            name: 'restart-verify',
            description: 'd',
            steps: [{ kind: 'approval', description: 'A person agrees.' }],
          },
        ],
      }),
      get_procedure_stats: () => ({
        procedureId: 'pr-1',
        name: 'restart-verify',
        reviewStreak: 3,
        versions: [
          {
            version: 1,
            status: 'published',
            usage: {
              goals: 4,
              byStatus: { proposed: 0, inProgress: 1, completed: 3, cancelled: 0, failed: 0 },
              lastUsedAt: new Date().toISOString(),
            },
            outcomes: {
              primary: { achieved: 2, notAchieved: 1, total: 3, attainment: 2 / 3 },
              proxy: { achieved: 0, notAchieved: 0, total: 0, attainment: null },
              byBasis: [
                { basis: 'verified_by_check', achieved: 1, notAchieved: 0 },
                { basis: 'requester', achieved: 1, notAchieved: 1 },
                { basis: 'reviewer_assessed', achieved: 0, notAchieved: 0 },
                { basis: 'agent_reported', achieved: 0, notAchieved: 0 },
              ],
              refuted: 0,
            },
            claims: { turns: 0, achieved: 0, notAchieved: 0, lastClaimedAt: null },
            checks: [],
            reviewSuggested: false,
            segments: [],
          },
        ],
        failureGroups: [],
      }),
    });
  }

  it('a builder sees the family’s usage on the Procedure’s detail', async () => {
    const http = catalog('builder');
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const usage = await within(detail).findByTestId('procedure-usage-version-1');
    expect(usage.textContent).toContain('进行中 1 · 已结束 3');
    expect(within(usage).getByTestId('procedure-usage-attainment').textContent).toBe('2 / 3');
    expect(http.calls.find((call) => call.name === 'get_procedure_stats')?.params).toEqual({
      procedureId: 'pr-1',
    });
  });

  it('a member’s Procedure detail has no usage and asks for none', async () => {
    const http = catalog('member');
    renderPage(http, 'procedures');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('procedure-detail');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    expect(within(detail).queryByTestId('procedure-usage')).toBeNull();
    expect(http.calls.some((call) => call.name === 'get_procedure_stats')).toBe(false);
  });
});

describe('CatalogPage — publish review on a Skill draft (S10 E3-3a)', () => {
  const OWNER = {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 0,
    caller: { id: 'p-me', role: 'owner', displayName: 'Me', kind: 'human' },
  };
  const EVALUATION = '55555555-5555-4555-8555-555555555555';
  const NEWER = '66666666-6666-4666-8666-666666666666';
  const CASE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const draft = {
    id: 'sk-1',
    version: 2,
    status: 'draft',
    name: 'restart-web',
    description: 'Restart web',
    proposedBy: 'p-me',
    draftDigest: 'sha256:v2',
  };
  const tally = (passed: number, trials = 3) => ({
    trials,
    passed,
    failed: trials - passed,
    errored: 0,
    voided: 0,
    open: 0,
    costUsd: 0.03,
    tokens: 3000,
  });
  const evaluation = (id: string) => ({
    id,
    status: 'finished',
    stage: null,
    verdict: 'worse',
    reason: 'below_margin',
    decidedBy: 'confirm',
    costUsd: 0.06,
    createdBy: 'p-me',
    createdAt: '2026-10-30T00:00:00.000Z',
    finishedAt: '2026-10-30T00:10:00.000Z',
    cancelledBy: null,
    suite: { id: 's-1', name: 'restart drills', version: 3 },
    workerDefinition: { id: 'wd-1', version: 1 },
    candidate: { skillId: 'sk-1', version: 2, name: 'restart-web', draftDigest: 'sha256:v2' },
    baseline: { skillId: 'sk-1', version: 1, name: 'restart-web' },
    mechanism: null,
    decidingStage: null,
    baselineTotal: tally(3),
    candidateTotal: tally(0),
  });
  const evidence = (id: string, running: string | null = null) => ({
    evaluations: [evaluation(id)],
    runningEvaluationId: running,
    acknowledge: [
      {
        evaluationId: id,
        caseId: CASE,
        title: 'restart the web tier',
        split: 'dev',
        stage: 'confirm',
        baseline: tally(3),
        candidate: tally(0),
      },
    ],
    familyHistory: [],
  });

  it('a worse evaluation: Publish opens the acknowledgement; the publish names the evidence and each reason', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER,
      list_skills: () => ({ items: [draft] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [] }),
      get_skill_publish_evidence: () => evidence(EVALUATION),
      publish_skill: () => ({ id: 'sk-1', version: 2, status: 'published' }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('skill-publish-evidence');
    expect(http.calls.find((c) => c.name === 'get_skill_publish_evidence')?.params).toEqual({
      skillId: 'sk-1',
      version: 2,
      draftDigest: 'sha256:v2',
    });
    const publish = within(detail).getByTestId('skill-publish') as HTMLButtonElement;
    await waitFor(() => expect(publish.disabled).toBe(false));
    fireEvent.click(publish);
    const sheet = await screen.findByTestId('publish-acknowledge');
    expect(http.calls.some((c) => c.name === 'publish_skill')).toBe(false);
    fireEvent.change(within(sheet).getByTestId('publish-acknowledge-reason'), {
      target: { value: 'the fixture is stale' },
    });
    fireEvent.click(within(sheet).getByTestId('publish-acknowledge-submit'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'publish_skill')?.params).toEqual({
        skillId: 'sk-1',
        version: 2,
        draftDigest: 'sha256:v2',
        evaluationReview: {
          evaluationId: EVALUATION,
          acknowledgements: [
            { evaluationId: EVALUATION, caseId: CASE, reason: 'the fixture is stale' },
          ],
        },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('publish-acknowledge')).toBeNull());
  });

  it('evidence that moved on while the acknowledgement sheet is open: nothing is published, both sections are read again and the sheet says what changed', async () => {
    let reads = 0;
    const http = scriptedHttp({
      get_workspace: () => OWNER,
      list_skills: () => ({ items: [draft] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [] }),
      get_skill_publish_evidence: () => {
        reads += 1;
        return evidence(reads === 1 ? EVALUATION : NEWER);
      },
      publish_skill: () =>
        Promise.reject(
          new HttpError('capability_error', 'another evaluation ended', 'evaluation_changed', {
            evaluationId: NEWER,
          }),
        ),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const publish = (await within(detail).findByTestId('skill-publish')) as HTMLButtonElement;
    await waitFor(() => expect(publish.disabled).toBe(false));
    const listReads = () => http.calls.filter((c) => c.name === 'list_draft_evaluations').length;
    const listedBefore = listReads();
    fireEvent.click(publish);
    const sheet = await screen.findByTestId('publish-acknowledge');
    fireEvent.change(within(sheet).getByTestId('publish-acknowledge-reason'), {
      target: { value: 'known' },
    });
    fireEvent.click(within(sheet).getByTestId('publish-acknowledge-submit'));
    // #842 UX P3-2: said in the sheet, not in a toast over its button.
    const notice = await within(screen.getByTestId('publish-acknowledge')).findByTestId(
      'publish-acknowledge-changed',
    );
    expect(notice.textContent).toContain('又有一次评测结束，结论是「差于基线」');
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(
      within(screen.getByTestId('publish-acknowledge'))
        .getByTestId('publish-acknowledge-evaluation')
        .getAttribute('data-evaluation-id'),
    ).toBe(NEWER);
    expect(reads).toBe(2);
    // #842 UX P3-1: 「评测」 is read again too, so it says the same as 发布审阅.
    await waitFor(() => expect(listReads()).toBeGreaterThan(listedBefore));
  });

  it('evidence that moved on with nothing to acknowledge: the toast says so and both sections are read again', async () => {
    let reads = 0;
    const settled = (id: string) => ({
      ...evidence(id),
      evaluations: [{ ...evaluation(id), verdict: 'non_inferior', reason: null }],
      acknowledge: [],
    });
    const http = scriptedHttp({
      get_workspace: () => OWNER,
      list_skills: () => ({ items: [draft] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [] }),
      get_skill_publish_evidence: () => {
        reads += 1;
        return settled(reads === 1 ? EVALUATION : NEWER);
      },
      publish_skill: () =>
        Promise.reject(
          new HttpError('capability_error', 'another evaluation ended', 'evaluation_changed', {
            evaluationId: NEWER,
          }),
        ),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const publish = (await within(detail).findByTestId('skill-publish')) as HTMLButtonElement;
    await waitFor(() => expect(publish.disabled).toBe(false));
    const listReads = () => http.calls.filter((c) => c.name === 'list_draft_evaluations').length;
    const listedBefore = listReads();
    fireEvent.click(publish);
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('评测证据在你看过之后变了');
    expect(screen.queryByTestId('publish-acknowledge')).toBeNull();
    await waitFor(() =>
      expect(
        within(detail).getByTestId('skill-publish-evidence').getAttribute('data-evaluation-id'),
      ).toBe(NEWER),
    );
    await waitFor(() => expect(listReads()).toBeGreaterThan(listedBefore));
  });

  it('while one of its evaluations runs, Publish waits for it', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER,
      list_skills: () => ({ items: [draft] }),
      get_skill: () => null,
      list_draft_evaluations: () => ({ items: [] }),
      get_skill_publish_evidence: () => ({
        ...evidence(EVALUATION, NEWER),
      }),
    });
    renderPage(http, 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('skill-publish-evidence');
    const publish = within(detail).getByTestId('skill-publish') as HTMLButtonElement;
    expect(publish.disabled).toBe(true);
    expect(within(detail).getByTestId('skill-actions-held').textContent).toContain('评测进行中');
  });
});

describe('CatalogPage 起草方 (legacy 597)', () => {
  it('a Skill an agent drafted says so beside its proposer; a Procedure a person wrote shows only the chip', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          {
            id: 'sk-a',
            version: 1,
            status: 'draft',
            name: 'agent-trick',
            description: 'd',
            proposedBy: 'p-member',
            origin: 'agent',
            draftDigest: 'sha256:a',
          },
        ],
      }),
      get_skill: () => null,
      list_procedures: () => ({
        items: [
          {
            id: 'pr-h',
            version: 1,
            status: 'draft',
            name: 'by-hand',
            description: 'd',
            steps: [],
            proposedBy: 'p-member',
            origin: 'human',
          },
        ],
      }),
      resolve_refs: () => ({ items: [{ id: 'p-member', kind: 'principal', name: 'Mia' }] }),
    });
    renderPage(http, 'skills');
    const skill = await selectRow(await screen.findByTestId('catalog-row'));
    const origin = within(skill).getByTestId('skill-detail-origin');
    expect(origin.getAttribute('data-origin')).toBe('agent');
    // In the open, never folded away under 「技术细节」: whoever publishes has to see it.
    expect(origin.closest('details')).toBeNull();
    expect(origin.querySelector('.chip')?.getAttribute('data-tone')).toBe('warn');
    expect(origin.querySelector('.chip')?.textContent).toBe('智能体');
    expect(within(origin).getByTestId('skill-detail-origin-note').textContent).toBe(
      '这一版是智能体或服务账号写的，不是人直接写的。发布前请逐项核对。',
    );
    const proposer = within(skill).getByTestId('skill-detail-proposer');
    expect(proposer.getAttribute('data-ref-id')).toBe('p-member');
    // Read together: whom it is for, then who wrote it.
    expect(
      proposer.compareDocumentPosition(origin) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    cleanup();

    renderPage(http, 'procedures');
    const procedure = await selectRow(await screen.findByTestId('catalog-row'));
    const byHand = within(procedure).getByTestId('procedure-detail-origin');
    expect(byHand.querySelector('.chip')?.textContent).toBe('人');
    expect(within(byHand).queryByTestId('procedure-detail-origin-note')).toBeNull();
  });

  it('a version an agent wrote that is past its draft says who wrote it, without asking to check it before publishing (#927 UX P2-1)', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          {
            id: 'sk-p',
            version: 1,
            status: 'published',
            name: 'agent-published',
            description: 'd',
            proposedBy: 'p-member',
            origin: 'agent',
          },
        ],
      }),
      get_skill: () => null,
      resolve_refs: () => ({ items: [{ id: 'p-member', kind: 'principal', name: 'Mia' }] }),
    });
    renderPage(http, 'skills');
    const skill = await selectRow(await screen.findByTestId('catalog-row'));
    expect(within(skill).getByTestId('skill-detail-origin-note').textContent).toBe(
      '这一版是智能体或服务账号写的，不是人直接写的。',
    );
  });

  it('a Worker version names its proposer and the platform template it came from; a version with no recorded origin has no row', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-entry',
            version: 1,
            kind: 'entry',
            status: 'published',
            definition: { name: 'Entry' },
            proposedBy: 'p-owner',
            origin: 'platform',
          },
          {
            id: 'wd-old',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Old' },
            proposedBy: 'p-owner',
          },
          {
            id: 'wd-reviewer',
            version: 1,
            kind: 'worker',
            status: 'published',
            goalReviewer: true,
            definition: { name: 'goal-reviewer' },
            proposedBy: 'p-reviewer',
            origin: 'platform',
          },
        ],
      }),
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Olga' }] }),
    });
    renderPage(http, 'workers');
    const rows = await screen.findAllByTestId('catalog-row');
    const entryRow = rows.find((row) => row.textContent?.includes('Entry')) as HTMLElement;
    const oldRow = rows.find((row) => row.textContent?.includes('Old')) as HTMLElement;
    const reviewerRow = rows.find((row) => row.textContent?.includes('目标评审器')) as HTMLElement;
    const entry = await selectRow(entryRow);
    const origin = within(entry).getByTestId('worker-detail-origin');
    expect(origin.querySelector('.chip')?.textContent).toBe('平台模板');
    expect(origin.querySelector('.chip')?.getAttribute('data-tone')).toBe('info');
    // The proposer beside it is the owner the workspace was created for, not the template's author.
    expect(within(origin).getByTestId('worker-detail-origin-note').textContent).toBe(
      '平台自带的模板，建工作区时写入；提议者是建工作区时设定的所有者。',
    );
    await waitFor(() =>
      expect(within(entry).getByTestId('worker-detail-proposer').textContent).toContain('Olga'),
    );

    const old = await selectRow(oldRow);
    expect(within(old).getByTestId('worker-detail-proposer')).toBeTruthy();
    expect(within(old).queryByTestId('worker-detail-origin')).toBeNull();

    // UX acceptance of #1102: the platform's goal reviewer (and planner) is proposed by the
    // service account it runs as — its note says so, not that its proposer is the owner.
    const reviewer = await selectRow(reviewerRow);
    expect(within(reviewer).getByTestId('worker-detail-origin-note').textContent).toBe(
      '平台自带，由平台维护；提议者是平台为它设的服务账号，不是工作区里的人。',
    );
  });

  it('an Operation draft an agent last wrote warns it may have replaced its proposer’s own draft; the gate’s manifest names no proposer', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            version: 1,
            origin: 'agent',
            proposedBy: 'p-member',
            draftDigest: 'sha256:o',
          },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.ps',
            status: 'published',
            version: 1,
            origin: 'import',
            proposedBy: 'p-owner',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      resolve_refs: () => ({ items: [{ id: 'p-member', kind: 'principal', name: 'Mia' }] }),
    });
    renderPage(http, 'operations', 'gk-1::docker.restart');
    const draft = await screen.findByTestId('operation-detail');
    const origin = within(draft).getByTestId('operation-detail-origin');
    expect(origin.querySelector('.chip')?.textContent).toBe('智能体');
    expect(within(origin).getByTestId('operation-detail-origin-note').textContent).toContain(
      '提议者之前写的内容可能已被替换',
    );
    await waitFor(() =>
      expect(within(draft).getByTestId('operation-detail-proposer').textContent).toContain('Mia'),
    );
    // The proposer first, the writer right under it, as on every other review page.
    expect(
      within(draft).getByTestId('operation-detail-proposer').compareDocumentPosition(origin) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    cleanup();

    renderPage(http, 'operations', 'gk-1::docker.ps');
    const imported = await screen.findByTestId('operation-detail');
    const manifest = within(imported).getByTestId('operation-detail-origin');
    expect(manifest.querySelector('.chip')?.textContent).toBe('门的清单');
    expect(within(manifest).getByTestId('operation-detail-origin-note').textContent).toContain(
      '门自己声明',
    );
    expect(within(imported).queryByTestId('operation-detail-proposer')).toBeNull();
  });
});

describe('CatalogPage 列表行的「智能体」标记 (legacy 602)', () => {
  /** The rows (not their details) whose text includes `name`. */
  function rowsNamed(name: string): HTMLElement[] {
    return [
      ...screen.queryAllByTestId('catalog-row'),
      ...screen.queryAllByTestId('workers-my-draft-row'),
    ].filter((row) => row.textContent?.includes(name));
  }

  it('marks a Skill or Procedure draft an agent wrote, and nothing else', async () => {
    const http = scriptedHttp({
      list_skills: () => ({
        items: [
          {
            id: 'sk-a',
            version: 1,
            status: 'draft',
            name: 'agent-draft',
            description: 'd',
            proposedBy: 'p-member',
            origin: 'agent',
            draftDigest: 'sha256:a',
          },
          {
            id: 'sk-h',
            version: 1,
            status: 'draft',
            name: 'person-draft',
            description: 'd',
            proposedBy: 'p-member',
            origin: 'human',
            draftDigest: 'sha256:h',
          },
          {
            id: 'sk-p',
            version: 1,
            status: 'published',
            name: 'agent-published',
            description: 'd',
            proposedBy: 'p-member',
            origin: 'agent',
          },
          {
            id: 'sk-o',
            version: 1,
            status: 'draft',
            name: 'unrecorded-draft',
            description: 'd',
            proposedBy: 'p-member',
            draftDigest: 'sha256:o',
          },
        ],
      }),
      list_procedures: () => ({
        items: [
          {
            id: 'pr-a',
            version: 1,
            status: 'draft',
            name: 'agent-flow',
            description: 'd',
            steps: [],
            proposedBy: 'p-member',
            origin: 'agent',
          },
        ],
      }),
    });
    renderPage(http, 'skills');
    await screen.findAllByTestId('catalog-row');
    const marks = screen.getAllByTestId('catalog-row-agent-draft');
    expect(marks).toHaveLength(1);
    const [agentRow] = rowsNamed('agent-draft');
    expect(within(agentRow as HTMLElement).getByTestId('catalog-row-agent-draft')).toBe(marks[0]);
    expect(marks[0]?.textContent).toBe('智能体');
    expect(marks[0]?.className).toContain('chip-warn');
    expect(marks[0]?.getAttribute('title')).toBe(
      '这份草稿是智能体或服务账号写的，发布前请逐项核对。',
    );
    for (const name of ['person-draft', 'agent-published', 'unrecorded-draft']) {
      expect(
        within(rowsNamed(name)[0] as HTMLElement).queryByTestId('catalog-row-agent-draft'),
      ).toBeNull();
    }
    cleanup();

    renderPage(http, 'procedures');
    const procedure = (await screen.findAllByTestId('catalog-row'))[0] as HTMLElement;
    expect(within(procedure).getByTestId('catalog-row-agent-draft').textContent).toBe('智能体');
  });

  it('marks a Worker draft an agent wrote in every list it appears in', async () => {
    const http = scriptedHttp({
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-a',
            version: 2,
            kind: 'worker',
            status: 'draft',
            definition: { name: 'Agent worker' },
            proposedBy: 'p-member',
            origin: 'agent',
          },
          {
            id: 'wd-p',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Published worker' },
            proposedBy: 'p-owner',
            origin: 'agent',
          },
        ],
      }),
    });
    renderPage(http, 'workers');
    await screen.findAllByTestId('catalog-row');
    const agentRows = rowsNamed('Agent worker');
    expect(agentRows.length).toBeGreaterThan(0);
    for (const row of agentRows) {
      expect(within(row).getByTestId('catalog-row-agent-draft')).toBeTruthy();
    }
    for (const row of rowsNamed('Published worker')) {
      expect(within(row).queryByTestId('catalog-row-agent-draft')).toBeNull();
    }
  });

  it('marks an Operation draft an agent wrote; a gate manifest’s row has none', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            status: 'draft',
            version: 1,
            origin: 'agent',
            proposedBy: 'p-member',
            draftDigest: 'sha256:o',
          },
          {
            gatekeeperId: 'gk-1',
            name: 'docker.ps',
            status: 'draft',
            version: 1,
            origin: 'import',
            proposedBy: 'p-owner',
            draftDigest: 'sha256:i',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http, 'operations');
    await screen.findAllByTestId('catalog-row');
    expect(
      within(rowsNamed('restart')[0] as HTMLElement).getByTestId('catalog-row-agent-draft'),
    ).toBeTruthy();
    expect(
      within(rowsNamed('docker.ps')[0] as HTMLElement).queryByTestId('catalog-row-agent-draft'),
    ).toBeNull();
  });

  it('renders in English', async () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      const http = scriptedHttp({
        list_skills: () => ({
          items: [
            {
              id: 'sk-a',
              version: 1,
              status: 'draft',
              name: 'agent-draft',
              description: 'd',
              proposedBy: 'p-member',
              origin: 'agent',
              draftDigest: 'sha256:a',
            },
          ],
        }),
      });
      render(
        <LangProvider>
          <PermissionsProvider>
            <ToastProvider>
              <Harness http={http} initialTab="skills" />
            </ToastProvider>
          </PermissionsProvider>
        </LangProvider>,
      );
      const mark = await screen.findByTestId('catalog-row-agent-draft');
      expect(mark.textContent).toBe('Agent');
      expect(mark.getAttribute('title')).toBe(
        'An agent or a service account wrote this draft. Check every part before publishing.',
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });
});

describe('CatalogPage — keeping a combination as a definition (S11 GO16b)', () => {
  function workspaceAs(role: string) {
    return {
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: 1,
      gatekeeperCount: 0,
      caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
    };
  }

  const DIGEST = 'd'.repeat(64);
  const evidence = { achieved: 3, notAchieved: 0, goals: 2, rate: 1, windowDays: 90 };
  const base = {
    id: 'wd-1',
    version: 1,
    kind: 'worker',
    status: 'published',
    proposedBy: 'p-owner',
    definition: { name: 'Fixer', systemPrompt: 'You fix services.' },
  };
  const kept = {
    id: 'wd-2',
    version: 1,
    kind: 'worker',
    status: 'draft',
    proposedBy: 'p-me',
    origin: 'human',
    definition: { name: 'Fixer · logs first', systemPrompt: 'You fix services.\n\nLogs first.' },
    derivedFrom: {
      definitionId: 'wd-1',
      version: 1,
      evidence,
      derivedAt: new Date().toISOString(),
    },
  };

  it('a builder keeps a combination: the draft is written, said so, and opened with where it came from', async () => {
    let proposed = false;
    const http = scriptedHttp({
      get_workspace: () => workspaceAs('builder'),
      list_worker_definitions: () => ({ items: proposed ? [base, kept] : [base] }),
      get_worker_definition_stats: () => null,
      get_combination_candidates: () => ({
        definitionId: 'wd-1',
        thresholds: { windowDays: 90, minAchieved: 3, minGoals: 2, minRate: 0.8 },
        candidates: [
          {
            definitionId: 'wd-1',
            version: 1,
            specRef: DIGEST.slice(0, 12),
            specDigest: DIGEST,
            fields: ['instructions'],
            evidence,
            spec: { instructions: 'Logs first.' },
            definition: { systemPrompt: 'You fix services.\n\nLogs first.' },
            derivedAs: [],
          },
        ],
      }),
      propose_definition_from_combination: () => {
        proposed = true;
        return kept;
      },
    });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const card = `combination-candidate-1-${DIGEST.slice(0, 12)}`;
    fireEvent.click(await within(detail).findByTestId(`${card}-keep`));
    const confirm = await screen.findByTestId(`${card}-confirm`);
    fireEvent.change(within(confirm).getByTestId(`${card}-name`), {
      target: { value: 'Fixer · logs first' },
    });
    fireEvent.click(within(confirm).getByRole('button', { name: '写成草稿' }));

    expect(await screen.findByText('已写成草稿：Fixer · logs first。审核后由你发布')).toBeTruthy();
    const from = await within(await screen.findByTestId('catalog-detail')).findByTestId(
      'worker-detail-derived-from',
    );
    expect(from.textContent).toContain('Fixer v1');
    expect(from.textContent).toContain(
      '当时：近 90 天达成 3 次，来自 2 个目标，达成率 100%（3 / 3）',
    );
    expect(
      http.calls.find((call) => call.name === 'propose_definition_from_combination')?.params,
    ).toEqual({ definitionId: 'wd-1', version: 1, specDigest: DIGEST, name: 'Fixer · logs first' });
  });

  it.each([
    ['a member', 'member', base],
    ['a draft', 'builder', { ...base, status: 'draft', proposedBy: 'p-me' }],
    ['a deprecated version', 'builder', { ...base, status: 'deprecated' }],
  ] as const)('%s: no candidates and none asked for', async (_case, role, row) => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(role),
      list_worker_definitions: () => ({ items: [row] }),
      get_worker_definition_stats: () => null,
      get_combination_candidates: () => null,
    });
    renderPage(http, 'workers');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('worker-detail-definition');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    expect(within(detail).queryByTestId('combination-candidates')).toBeNull();
    expect(http.calls.some((call) => call.name === 'get_combination_candidates')).toBe(false);
  });
});

// Legacy 742: a draft below its family's newest published version is not published any more — the
// kernel refuses it (409 draft_superseded). The detail says so on the draft instead of offering
// Publish, points at the newer version, and the draft's content goes in again as the next version.
describe('CatalogPage — a Worker draft below the published head (legacy 742)', () => {
  const version = (n: number, status: string, proposedBy = 'p-me') => ({
    id: 'wd-7',
    version: n,
    kind: 'worker',
    status,
    proposedBy,
    definition: { name: 'Runner', systemPrompt: `Run, v${n}.` },
  });

  it('the draft says the newer published version, offers no Publish, and is edited into the next version', async () => {
    const http = scriptedHttp({
      // A builder: the live v3 is someone else's, so "only its proposer publishes" would be the
      // hint — but nobody publishes this draft, and the note says why instead.
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 3,
        gatekeeperCount: 1,
        caller: { id: 'p-me', role: 'builder', displayName: 'Me', kind: 'human' },
      }),
      list_worker_definitions: (params) => {
        const published = [version(1, 'published'), version(3, 'published', 'p-other')];
        return {
          items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
            ? [...published, version(2, 'draft')]
            : published,
        };
      },
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => version(4, 'draft'),
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    // Legacy 746: the row says so before it is opened.
    const mark = within(within(section).getByTestId('workers-my-draft-row')).getByTestId(
      'workers-my-draft-superseded',
    );
    expect(mark.textContent).toBe(`已有更新的 v${3}`);
    expect(mark.getAttribute('title')).toMatch(/这份草稿不能再发布/);
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    const note = within(detail).getByTestId('worker-detail-superseded');
    expect(note.textContent).toMatch(/已经发布了更新的 v3，这份草稿 v2 不能再发布/);
    expect(note.textContent).toMatch(/点「修改这份草稿」保存，它会成为下一版/);
    expect(within(detail).queryByTestId('worker-draft-publish')).toBeNull();
    expect(within(detail).queryByTestId('catalog-proposer-only')).toBeNull();

    fireEvent.click(within(detail).getByTestId('worker-draft-edit'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect(drawer.textContent).toMatch(/修改草稿 v2/);
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    await within(drawer).findByTestId('draft-proposed');
    expect(http.calls.find((c) => c.name === 'propose_worker_definition')?.params).toMatchObject({
      definitionId: 'wd-7',
      replacesDraft: 2,
    });
  });

  it('the newer published version opens from the note, focus on its title', async () => {
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const published = [version(1, 'published'), version(3, 'published')];
        return {
          items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
            ? [...published, version(2, 'draft')]
            : published,
        };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByTestId('worker-detail-open-superseding'));
    const shown = await screen.findByTestId('worker-detail');
    await waitFor(() => expect(shown.getAttribute('data-worker-key')).toBe('wd-7@3'));
    await waitFor(() =>
      expect(document.activeElement).toBe(shown.querySelector('.catalog-detail-title')),
    );
  });

  it('a draft above every published version is published as before; a Publish the kernel refuses as superseded reloads, and the draft then says why', async () => {
    let newer = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const published = newer
          ? [version(1, 'published'), version(3, 'published')]
          : [version(1, 'published')];
        return {
          items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
            ? [...published, version(2, 'draft')]
            : published,
        };
      },
      publish_worker_definition: () => {
        // Another person's v3 was published after the page read the family.
        newer = true;
        return Promise.reject(
          new HttpError(
            'capability_error',
            'WorkerDefinition wd-7@2 is a draft below the family’s published v3',
            'draft_superseded',
            { familyId: 'wd-7', draftVersion: 2, publishedVersion: 3 },
          ),
        );
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    expect(within(section).queryByTestId('workers-my-draft-superseded')).toBeNull();
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    expect(within(detail).queryByTestId('worker-detail-superseded')).toBeNull();
    fireEvent.click(within(detail).getByTestId('worker-draft-publish'));
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('无法发布该草稿');
    expect(toast.textContent).toContain('已经发布了比这份草稿更新的版本');
    const note = await screen.findByTestId('worker-detail-superseded');
    expect(note.textContent).toMatch(/更新的 v3，这份草稿 v2 不能再发布/);
    // Legacy 746: after the reload the row is marked too.
    expect(
      within(await screen.findByTestId('workers-my-drafts-section')).getByTestId(
        'workers-my-draft-superseded',
      ).textContent,
    ).toBe(`已有更新的 v${3}`);
    expect(screen.queryByTestId('worker-draft-publish')).toBeNull();
  });
});

// Legacy 541: a superseded draft (legacy 742) is discarded from its 「我的草稿」 row, behind the same
// confirmation as the detail's — a draft above the published head offers nothing there.
describe('CatalogPage — discard a superseded Worker draft from its row (legacy 541)', () => {
  const version = (n: number, status: string) => ({
    id: 'wd-7',
    version: n,
    kind: 'worker',
    status,
    proposedBy: 'p-me',
    definition: { name: 'Runner', systemPrompt: `Run, v${n}.` },
  });

  it('the superseded row discards after confirming, with the reason; the open detail stays', async () => {
    let discarded = false;
    const http = scriptedHttp({
      list_worker_definitions: (params) => {
        const published = [version(1, 'published'), version(3, 'published')];
        const drafts = discarded
          ? [version(4, 'draft')]
          : [version(2, 'draft'), version(4, 'draft')];
        return {
          items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
            ? [...published, ...drafts]
            : published,
        };
      },
      discard_draft: () => {
        discarded = true;
        return { kind: 'worker_definition', id: 'wd-7', version: 2 };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const rows = within(section).getAllByTestId('workers-my-draft-row');
    expect(rows).toHaveLength(2);
    const rowOf = (n: number) =>
      rows.find((row) => row.textContent?.includes(`v${n}`)) as HTMLElement;
    // v4 is above the published v3: no discard on its row.
    expect(
      rowOf(4).parentElement?.querySelector('[data-testid^="workers-my-draft-discard-"]'),
    ).toBeNull();
    await selectRow(rowOf(4));
    expect(screen.getByTestId('worker-detail').getAttribute('data-worker-key')).toBe('wd-7@4');

    const trigger = screen.getByTestId('workers-my-draft-discard-wd-7@2-trigger');
    expect(rowOf(2).contains(trigger)).toBe(false);
    expect(rowOf(2).parentElement?.contains(trigger)).toBe(true);
    fireEvent.click(trigger);
    const confirm = await screen.findByTestId('workers-my-draft-discard-wd-7@2');
    expect(confirm.getAttribute('data-tier')).toBe('medium');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('Runner v2');
    expect(confirm.textContent).toContain('已经发布了更新的 v3，这份草稿 v2 不能再发布');
    expect(confirm.textContent).toContain('已发布的版本不受影响');
    expect(http.calls.some((c) => c.name === 'discard_draft')).toBe(false);
    fireEvent.change(within(confirm).getByRole('textbox'), {
      target: { value: '已被 v3 取代' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'discard_draft')?.params).toEqual({
        kind: 'worker_definition',
        id: 'wd-7',
        version: 2,
        reason: '已被 v3 取代',
      }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId('workers-my-drafts-section')).getAllByTestId(
          'workers-my-draft-row',
        ),
      ).toHaveLength(1),
    );
    expect(screen.getByTestId('worker-detail').getAttribute('data-worker-key')).toBe('wd-7@4');
    expect((await screen.findByTestId('toast')).textContent).toContain('Runner v2');
  });
});

// Legacy 747 (UX acceptance of #1225, P3): a draft whose definition went is proposed as a new
// definition from its editor — the title then says it is a new one, not 「修改草稿」.
describe('CatalogPage — a draft whose definition went starts a new one (legacy 747)', () => {
  it('after 「用这次的内容新建一个定义」 the editor title says a new definition', async () => {
    let first = true;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
          ? [
              {
                id: 'wd-9',
                version: 1,
                kind: 'worker',
                status: 'draft',
                proposedBy: 'p-me',
                definition: { name: 'Gone', systemPrompt: 'P' },
              },
            ]
          : [],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => {
        if (first) {
          first = false;
          return Promise.reject(
            new HttpError('capability_error', 'WorkerDefinition not found', 'not_found'),
          );
        }
        return { id: 'wd-new', version: 1, status: 'draft' };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByTestId('worker-draft-edit'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect(drawer.querySelector('.catalog-detail-title')?.textContent).toBe(`修改草稿 v${1}`);
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    fireEvent.click(await within(drawer).findByTestId('worker-propose-as-new-definition'));
    await within(drawer).findByTestId('draft-proposed');
    expect(drawer.querySelector('.catalog-detail-title')?.textContent).toBe('新建的 Worker 定义');
    const proposals = http.calls.filter((c) => c.name === 'propose_worker_definition');
    expect(proposals[1]?.params).not.toHaveProperty('definitionId');
  });

  // Legacy 748: the two guards on that title.
  const draftRow = (id: string, version: number, name: string) => ({
    id,
    version,
    kind: 'worker',
    status: 'draft',
    proposedBy: 'p-me',
    definition: { name, systemPrompt: 'P' },
  });

  it('a draft saved again under its own definition (legacy 744) keeps 「修改草稿」', async () => {
    let first = true;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
          ? [draftRow('wd-9', 2, 'Kept')]
          : [],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => {
        if (first) {
          first = false;
          return Promise.reject(
            new HttpError('capability_error', 'kernel text', 'draft_changed', {
              familyId: 'wd-9',
              draftVersion: 2,
            }),
          );
        }
        return { id: 'wd-9', version: 3, status: 'draft' };
      },
    });
    renderPage(http, 'workers');
    const section = await screen.findByTestId('workers-my-drafts-section');
    const detail = await selectRow(within(section).getByTestId('workers-my-draft-row'));
    fireEvent.click(within(detail).getByTestId('worker-draft-edit'));
    const drawer = await screen.findByTestId('worker-editor-drawer');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    fireEvent.click(await within(drawer).findByTestId('worker-propose-after-changed'));
    await within(drawer).findByTestId('draft-proposed');
    expect(drawer.querySelector('.catalog-detail-title')?.textContent).toBe(`修改草稿 v${2}`);
  });

  it('closed after a new definition, the editor opened on another draft says 「修改草稿」 again', async () => {
    let first = true;
    const http = scriptedHttp({
      list_worker_definitions: (params) => ({
        items: (params as { includeOwnDrafts?: boolean }).includeOwnDrafts
          ? [draftRow('wd-9', 1, 'Gone'), draftRow('wd-8', 2, 'Other')]
          : [],
      }),
      list_models: () => ({ items: [] }),
      propose_worker_definition: () => {
        if (first) {
          first = false;
          return Promise.reject(
            new HttpError('capability_error', 'WorkerDefinition not found', 'not_found'),
          );
        }
        return { id: 'wd-new', version: 1, status: 'draft' };
      },
    });
    renderPage(http, 'workers');
    const rowOf = async (name: string) => {
      const section = await screen.findByTestId('workers-my-drafts-section');
      const row = within(section)
        .getAllByTestId('workers-my-draft-row')
        .find((el) => el.textContent?.includes(name));
      if (!row) throw new Error(`no draft row ${name}`);
      return row;
    };
    let detail = await selectRow(await rowOf('Gone'));
    fireEvent.click(within(detail).getByTestId('worker-draft-edit'));
    let drawer = await screen.findByTestId('worker-editor-drawer');
    fireEvent.click(within(drawer).getByTestId('worker-submit'));
    fireEvent.click(await within(drawer).findByTestId('worker-propose-as-new-definition'));
    await within(drawer).findByTestId('draft-proposed');
    expect(drawer.querySelector('.catalog-detail-title')?.textContent).toBe('新建的 Worker 定义');
    fireEvent.click(within(drawer).getByTestId('draft-done'));
    await waitFor(() => expect(screen.queryByTestId('worker-editor-drawer')).toBeNull());

    detail = await selectRow(await rowOf('Other'));
    fireEvent.click(within(detail).getByTestId('worker-draft-edit'));
    drawer = await screen.findByTestId('worker-editor-drawer');
    expect(drawer.querySelector('.catalog-detail-title')?.textContent).toBe(`修改草稿 v${2}`);
  });
});

/** Legacy 668: a catalog editor's address (`…/<tab>/new`) opened from a link, a bookmark or a new
 *  tab — with no editor to bring back — read 「未找到」. */
describe('CatalogPage: the new-draft address opened directly (legacy 668)', () => {
  const workspace = (role: 'owner' | 'auditor') => () => ({
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 0,
    caller: { id: `p-${role}`, role, displayName: role, kind: 'human' },
  });

  it('opens a new Skill draft for one who may propose', async () => {
    const http = scriptedHttp({
      get_workspace: workspace('owner'),
      list_skills: () => ({ items: [] }),
    });
    renderPage(http, 'skills', 'new');
    const drawer = await screen.findByTestId('skill-editor-drawer');
    expect(drawer.textContent).toContain('新建 Skill 草稿');
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
  });

  it('opens a new Procedure draft for one who may propose', async () => {
    const http = scriptedHttp({
      get_workspace: workspace('owner'),
      list_procedures: () => ({ items: [] }),
    });
    renderPage(http, 'procedures', 'new');
    await screen.findByTestId('procedure-editor-drawer');
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
  });

  it('opens a new Worker definition draft for one who may propose', async () => {
    const http = scriptedHttp({
      get_workspace: workspace('owner'),
      list_worker_definitions: () => ({ items: [] }),
      list_models: () => ({ items: [] }),
    });
    renderPage(http, 'workers', 'new');
    const drawer = await screen.findByTestId('worker-editor-drawer');
    expect(drawer.textContent).toContain('新建 Worker 定义草稿');
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
  });

  it('shows nothing selected, not 「未找到」, to one who may not propose', async () => {
    const http = scriptedHttp({
      get_workspace: workspace('auditor'),
      list_skills: () => ({ items: [{ id: 'sk-1', version: 1, status: 'published', name: 'a' }] }),
    });
    renderPage(http, 'skills', 'new');
    await screen.findByTestId('catalog-row');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(await screen.findByTestId('catalog-detail-empty')).toBeTruthy();
    expect(screen.queryByTestId('catalog-detail-missing')).toBeNull();
    expect(screen.queryByTestId('skill-editor-drawer')).toBeNull();
  });
});

describe('CatalogPage — what a published Skill version was published on (legacy 539)', () => {
  const workspace = {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 1,
    gatekeeperCount: 0,
    caller: { id: 'p-me', role: 'member', displayName: 'Me', kind: 'human' },
  };

  function catalog(status: 'published' | 'draft', publishEvidence?: unknown) {
    const row = { id: 'sk-1', version: 1, status, name: 'restart-web', description: 'd' };
    return scriptedHttp({
      get_workspace: () => workspace,
      list_skills: () => ({ items: [row] }),
      get_skill: () => ({
        ...row,
        markdown: '# body',
        ...(publishEvidence === undefined ? {} : { publishEvidence }),
      }),
      list_draft_evaluations: () => ({ items: [] }),
    });
  }

  it('a published version shows the evaluation it was published on', async () => {
    renderPage(
      catalog('published', {
        evaluation: {
          id: 'ev-1',
          verdict: 'better',
          reason: 'above_baseline',
          observationId: null,
        },
        acknowledgedFailures: 0,
        acknowledgements: [],
      }),
      'skills',
    );
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    const record = await within(detail).findByTestId('skill-publish-record');
    expect(within(record).getByTestId('skill-publish-record-evaluation').dataset.verdict).toBe(
      'better',
    );
  });

  it('a published version whose publish kept no evidence says so', async () => {
    renderPage(catalog('published', null), 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    expect(await within(detail).findByTestId('skill-publish-record-none')).toBeTruthy();
  });

  it('no section where get_skill did not say (a Handle), nor on a draft', async () => {
    renderPage(catalog('published'), 'skills');
    const detail = await selectRow(await screen.findByTestId('catalog-row'));
    await within(detail).findByTestId('skill-detail-body');
    expect(within(detail).queryByTestId('skill-publish-record')).toBeNull();
    cleanup();

    renderPage(catalog('draft', null), 'skills');
    const draft = await selectRow(await screen.findByTestId('catalog-row'));
    await within(draft).findByTestId('skill-detail-body');
    expect(within(draft).queryByTestId('skill-publish-record')).toBeNull();
  });
});

describe('Operations list filters (design review P2-16)', () => {
  function manyOperations(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      gatekeeperId: index % 2 === 0 ? 'gk-1' : 'gk-2',
      name: `op.n${String(index).padStart(3, '0')}`,
      status: index % 5 === 0 ? 'draft' : 'published',
      mode: index % 3 === 0 ? 'execute' : 'observe',
      blastRadius: index % 3 === 0 ? 'high' : 'low',
      description: index === 7 ? 'Restart the payment worker' : `Operation ${index}`,
    }));
  }

  function filtersHttp(count = 120) {
    return scriptedHttp({
      list_operations: () => ({ items: manyOperations(count) }),
      get_operation_stats: () => ({ items: [] }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-1', name: 'prod-docker' },
          { id: 'gk-2', name: 'billing' },
        ],
      }),
    });
  }

  it('shows 50 rows at a time, then the next 50 on 「再显示」', async () => {
    renderPage(filtersHttp());
    await screen.findAllByTestId('catalog-row');
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(50);
    expect(screen.getByTestId('operation-filter-count').textContent).toBe('120 个');
    fireEvent.click(screen.getByTestId('operation-show-more'));
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(100);
    expect(screen.getByTestId('operation-show-more').textContent).toBe('再显示 20 个');
    fireEvent.click(screen.getByTestId('operation-show-more'));
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(120);
    expect(screen.queryByTestId('operation-show-more')).toBeNull();
  });

  it('narrows by system, mode, impact and status, and counts what matched', async () => {
    renderPage(filtersHttp(30));
    await screen.findAllByTestId('catalog-row');
    const gate = screen.getByRole('combobox', { name: '按系统筛选' });
    expect(
      within(gate)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['全部', 'billing', 'prod-docker']);
    fireEvent.change(gate, { target: { value: 'gk-2' } });
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(15);
    fireEvent.change(screen.getByRole('combobox', { name: '按类型筛选' }), {
      target: { value: 'execute' },
    });
    // Odd indexes that are multiples of 3: 3, 9, 15, 21, 27.
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(5);
    expect(screen.getByTestId('operation-filter-count').textContent).toBe('5 / 30 个');
    fireEvent.change(screen.getByRole('combobox', { name: '按影响筛选' }), {
      target: { value: 'low' },
    });
    expect(screen.queryByTestId('catalog-list')).toBeNull();
    const empty = screen.getByTestId('catalog-filter-empty');
    // The empty state's own way out clears every filter, as the bar's does.
    fireEvent.click(within(empty).getByRole('button', { name: '重置' }));
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(30);
    // The button went with the filters: the focus is back in the search box.
    expect(document.activeElement).toBe(screen.getByTestId('operation-filter-search'));
    fireEvent.change(screen.getByRole('combobox', { name: '按系统筛选' }), {
      target: { value: 'gk-2' },
    });
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(15);
    fireEvent.click(screen.getByTestId('operation-filter-clear'));
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(30);
    fireEvent.change(screen.getByRole('combobox', { name: '按状态筛选' }), {
      target: { value: 'draft' },
    });
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(6);
  });

  it('legacy 1023 (#1669): system options read as the rows do — short id while unnamed, short id beside a shared name', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          ...manyOperations(4),
          { gatekeeperId: 'gk-3', name: 'op.x', status: 'published', mode: 'observe' },
          {
            gatekeeperId: 'f3c1a2b4-0000-4000-8000-00000000abcd',
            name: 'op.y',
            status: 'published',
            mode: 'observe',
          },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-1', name: 'prod-docker' },
          { id: 'gk-2', name: 'billing' },
          { id: 'gk-3', name: 'billing' },
        ],
      }),
    });
    renderPage(http);
    await screen.findAllByTestId('catalog-row');
    const gate = screen.getByRole('combobox', { name: '按系统筛选' });
    await waitFor(() =>
      expect(
        within(gate)
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual([
        '全部',
        `billing · ${shortId('gk-2')}`,
        `billing · ${shortId('gk-3')}`,
        shortId('f3c1a2b4-0000-4000-8000-00000000abcd'),
        'prod-docker',
      ]),
    );
    expect(gate.textContent).not.toContain('f3c1a2b4-0000-4000-8000-00000000abcd');
  });

  it('searches the name and the description', async () => {
    renderPage(filtersHttp(30));
    await screen.findAllByTestId('catalog-row');
    fireEvent.change(screen.getByRole('searchbox', { name: /^搜索/ }), {
      target: { value: 'payment' },
    });
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(1);
    fireEvent.change(screen.getByRole('searchbox', { name: /^搜索/ }), {
      target: { value: 'N02' },
    });
    // op.n020 … op.n029.
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(10);
  });

  it('a row opened from a link past the first page is listed', async () => {
    renderPage(filtersHttp(), 'operations', 'gk-2::op.n099');
    await screen.findByTestId('catalog-detail');
    expect(screen.getAllByTestId('catalog-row')).toHaveLength(100);
  });

  it('a select is offered only where the rows differ', async () => {
    const http = scriptedHttp({
      list_operations: () => ({
        items: [
          { gatekeeperId: 'gk-1', name: 'a.read', status: 'published', mode: 'observe' },
          { gatekeeperId: 'gk-1', name: 'b.read', status: 'published', mode: 'observe' },
        ],
      }),
      get_operation_stats: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findAllByTestId('catalog-row');
    expect(screen.getByTestId('operation-filters')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByTestId('operation-show-more')).toBeNull();
  });
});
