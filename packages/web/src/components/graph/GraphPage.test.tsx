// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { HttpError } from '../../lib/http-client.js';
import { pickRowAction } from '../kit/row-menu.test-helpers.js';
import { ToastProvider } from '../kit/toast.js';
import { GraphPage } from './GraphPage.js';
import { CONFLICT, EXPLAIN_F1, FACTS, HOST, WEB, scriptedHttp } from './test-fixtures.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

beforeEach(() => {
  window.location.hash = '#/work/graph';
});

function renderPage(http = scriptedHttp()) {
  const view = render(
    <PermissionsProvider>
      <GraphPage http={http} />
    </PermissionsProvider>,
  );
  return { http, ...view };
}

/** The panes one above the other: nothing opens by itself, and the way back is always shown. */
function stackPanes(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 960px)',
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

async function openHost(http = scriptedHttp()) {
  window.location.hash = '#/work/graph?type=Host';
  const view = renderPage(http);
  const rows = await screen.findAllByTestId('graph-result-row');
  expect(rows).toHaveLength(1);
  fireEvent.click(rows[0] as HTMLElement);
  await screen.findByTestId('graph-object-card');
  return view;
}

describe('GraphPage', () => {
  it('lands on the recently-updated browse list with its first Object open, and a legend', async () => {
    const { http } = renderPage();
    expect(screen.getByTestId('graph-results-loading')).toBeTruthy();
    const rows = await screen.findAllByTestId('graph-result-row');
    expect(rows).toHaveLength(2);
    expect(screen.getByText('最近更新')).toBeTruthy();
    // Side by side the first result is open from the start; nobody asked for it, so the focus
    // stays where it was and there is no way back to offer.
    const card = await screen.findByTestId('graph-object-card');
    expect(card.getAttribute('data-object-id')).toBe('h-1');
    expect(rows.map((row) => row.getAttribute('aria-current'))).toEqual(['true', null]);
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByTestId('graph-trail')).toBeNull();
    // S8 W4 (audit G3, i18n correctness fix): `formatWindow` now returns one language via `t()`
    // (default zh-CN here) instead of always gluing both together.
    expect(screen.getByTestId('graph-legend').textContent).toContain('2 小时');
    // Names come from the identity key (Host: hostname) and never a bare uuid.
    expect(within(rows[0] as HTMLElement).getByText('node-a')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('web')).toBeTruthy();
    // The first search is the bare browse: empty query, no type, a bounded page.
    expect(http.callsTo('search')[0]).toEqual({ query: '', limit: 25 });
    // The type filter is populated from list_types (object kinds only, sorted).
    const select = screen.getByTestId('graph-type-select') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(['', 'Container', 'Host']);
  });

  it('marks every result row’s observed / updated time as volatile, so the screenshot gate masks it', async () => {
    renderPage();
    const rows = await screen.findAllByTestId('graph-result-row');
    for (const row of rows) {
      const time = within(row as HTMLElement).getByText(/(观测|更新)$/);
      expect(time.hasAttribute('data-volatile')).toBe(true);
    }
    const card = await screen.findByTestId('graph-object-card');
    expect(within(card).getByText(/更新$/).hasAttribute('data-volatile')).toBe(true);
  });

  it('follows nextCursor with 加载更多', async () => {
    const { http } = renderPage();
    await screen.findAllByTestId('graph-result-row');
    fireEvent.click(screen.getByTestId('graph-load-more'));
    await waitFor(() => expect(screen.getAllByTestId('graph-result-row')).toHaveLength(3));
    expect(http.callsTo('search')[1]).toEqual({ query: '', limit: 25, cursor: 'page-2' });
    expect(screen.queryByTestId('graph-load-more')).toBeNull();
  });

  it('searches what is typed once typing rests, a type at once, and takes the first result along', async () => {
    const { http } = renderPage();
    await screen.findAllByTestId('graph-result-row');
    // Every Object's row holds the letters, so the type alone decides which one comes first.
    const before = http.callsTo('search').length;
    const box = screen.getByTestId('graph-q') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'i' } });
    fireEvent.change(box, { target: { value: 'id' } });
    await waitFor(() => expect(window.location.hash).toContain('q=id'));
    // One search for the two letters and the four, not two.
    expect(http.callsTo('search').slice(before)).toEqual([{ query: 'id', limit: 25 }]);
    expect(box.value).toBe('id');

    // Pressing the type filter is not picking a row: the list goes on choosing what is open.
    fireEvent.click(screen.getByTestId('graph-type-select'));
    fireEvent.change(screen.getByTestId('graph-type-select'), { target: { value: 'Container' } });
    expect(http.callsTo('search').at(-1)).toMatchObject({ query: 'id' });
    await waitFor(() =>
      expect(http.callsTo('search').at(-1)).toEqual({
        query: 'id',
        objectType: 'Container',
        limit: 25,
      }),
    );
    expect(screen.getByText('结果')).toBeTruthy();
    // The Object that had opened by itself gives way to the first one the filter leaves.
    await waitFor(() =>
      expect(screen.getByTestId('graph-object-card').getAttribute('data-object-id')).toBe('c-1'),
    );

    fireEvent.click(screen.getByTestId('graph-search-clear'));
    await waitFor(() => expect(window.location.hash).not.toContain('q='));
    expect(box.value).toBe('');
    expect(document.activeElement).toBe(box);
    expect(screen.queryByTestId('graph-search-clear')).toBeNull();
  });

  it('keeps an Object the reader picked while they go on searching', async () => {
    renderPage();
    const rows = await screen.findAllByTestId('graph-result-row');
    fireEvent.click(rows[1] as HTMLElement);
    await waitFor(() => expect(window.location.hash).toBe('#/work/graph?objectId=c-1'));
    expect(document.activeElement).toBe(screen.getByTestId('graph-object-pane'));
    fireEvent.change(screen.getByTestId('graph-type-select'), { target: { value: 'Host' } });
    await waitFor(() => expect(screen.getAllByTestId('graph-result-row')).toHaveLength(1));
    expect(window.location.hash).toBe('#/work/graph?objectId=c-1&type=Host');
  });

  it('opens nothing by itself where the panes are stacked, and shows no empty pane', async () => {
    stackPanes();
    renderPage();
    const rows = await screen.findAllByTestId('graph-result-row');
    expect(window.location.hash).toBe('#/work/graph');
    expect(screen.queryByTestId('graph-object-pane')).toBeNull();
    fireEvent.click(rows[0] as HTMLElement);
    await screen.findByTestId('graph-object-card');
    expect(document.activeElement).toBe(screen.getByTestId('graph-object-pane'));
    const back = screen.getByTestId('graph-back');
    expect(back.textContent).toContain('返回搜索');
    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByTestId('graph-object-pane')).toBeNull());
    expect(document.activeElement).toBe(screen.getAllByTestId('graph-result-row')[0]);
  });

  it('shows the empty and error states of the result list', async () => {
    const { http } = renderPage(
      scriptedHttp({
        search: () => {
          throw new HttpError('capability_error', 'boom', 'internal_error');
        },
      }),
    );
    const banner = await screen.findByTestId('graph-results-error');
    expect(banner.getAttribute('data-error-code')).toBe('internal_error');
    cleanup();
    void http;
    window.location.hash = '#/work/graph?q=nothing-matches';
    renderPage();
    expect(await screen.findByTestId('graph-results-empty')).toBeTruthy();
  });

  it('opens an Object: header card, grouped Facts, freshness and conflict marks, resolved neighbour names', async () => {
    const { http } = await openHost();
    expect(window.location.hash).toBe('#/work/graph?objectId=h-1&type=Host');
    // One state_at with the frozen instant — never a per-render clock.
    const stateAtCalls = http.callsTo('state_at') as { objectId: string; at: string }[];
    expect(stateAtCalls).toHaveLength(1);
    expect(stateAtCalls[0]?.objectId).toBe('h-1');
    expect(Number.isNaN(Date.parse(stateAtCalls[0]?.at ?? ''))).toBe(false);

    const card = screen.getByTestId('graph-object-card');
    expect(card.querySelector('.graph-object-title')?.textContent).toBe('node-a');
    expect(screen.getByTestId('graph-object-freshness').getAttribute('data-freshness')).toBe(
      'fresh',
    );
    expect(screen.getByTestId('graph-object-identity').textContent).toBe(
      `${'身份'} hostname = node-a`,
    );
    expect(screen.getByTestId('graph-tab-facts').textContent).toBe('邻居与事实3');
    expect(screen.getByTestId('graph-tab-properties').textContent).toBe('属性2');
    expect(screen.getByTestId('graph-tab-conflicts').textContent).toBe('冲突1');
    const groups = screen.getAllByTestId('graph-group');
    expect(groups.map((group) => group.getAttribute('data-link-type'))).toEqual([
      'depends_on',
      'runs_on',
    ]);
    expect(groups.map((group) => group.getAttribute('data-direction'))).toEqual(['out', 'in']);

    const rows = screen.getAllByTestId('graph-fact-row');
    const byId = new Map(rows.map((row) => [row.getAttribute('data-fact-id'), row]));
    expect(byId.get('f-1')?.getAttribute('data-freshness')).toBe('fresh');
    expect(byId.get('f-2')?.getAttribute('data-freshness')).toBe('conflict');
    // S8 W1-A10: bilingual via t() now; default zh-CN renders '冲突'.
    // One mark a row: the conflict stands in the freshness's place.
    expect(
      within(byId.get('f-2') as HTMLElement).getByTestId('graph-fact-freshness').textContent,
    ).toBe('冲突');
    expect(byId.get('f-3')?.getAttribute('data-freshness')).toBe('unobserved');
    // Legacy sweep (console batch, 2026-10-16): the epistemic status reads as a label.
    expect(byId.get('f-3')?.querySelector('.graph-fact-facts')?.textContent).toBe('断言还没验证');
    // Neighbour names: the Containers were not in the Host-only search, so they resolve through
    // get_object (deduplicated: c-1 appears in two Facts but is fetched once).
    await waitFor(() => {
      const neighbour = within(byId.get('f-1') as HTMLElement).getByTestId('graph-fact-neighbour');
      expect(neighbour.textContent).toContain('web');
    });
    const resolved = (http.callsTo('get_object') as { objectId: string }[]).map((p) => p.objectId);
    expect(resolved.filter((id) => id === 'c-1')).toHaveLength(1);
    expect(resolved).toContain('c-2');
    // The picture lists the two distinct neighbours as focusable nodes.
    expect(screen.getAllByTestId('graph-node')).toHaveLength(2);
  });

  it('shows the properties a line each, a secret masked, and compares a Conflict on its own tab', async () => {
    await openHost();
    fireEvent.click(screen.getByTestId('graph-tab-properties'));
    const properties = screen.getByTestId('graph-object-properties');
    expect([...properties.querySelectorAll('dt')].map((dt) => dt.textContent)).toEqual([
      'os',
      'apiToken',
    ]);
    expect(properties.textContent).toContain('[redacted]');
    expect(properties.textContent).not.toContain('secret-value');
    // A character that cannot be seen is spelled out.
    expect(properties.textContent).not.toContain('\u200b');
    expect(properties.textContent).toContain('li');
    fireEvent.click(screen.getByTestId('graph-tab-conflicts'));
    const pane = screen.getByTestId('graph-object-pane');
    expect(within(pane).getByTestId('graph-conflict-row').getAttribute('data-conflict-id')).toBe(
      CONFLICT.id,
    );
    expect(within(pane).queryByTestId('graph-neighbour-list')).toBeNull();
  });

  it('walks to a neighbour by its name (trail grows), goes back (cache hit), and opens the provenance drawer', async () => {
    const { http } = await openHost();
    const rows = screen.getAllByTestId('graph-fact-row');
    const f1 = rows.find((row) => row.getAttribute('data-fact-id') === 'f-1') as HTMLElement;
    fireEvent.click(within(f1).getByTestId('graph-fact-neighbour'));
    await waitFor(() => expect(window.location.hash).toBe('#/work/graph?objectId=c-1&type=Host'));
    await waitFor(() =>
      expect(screen.getByTestId('graph-object-card').getAttribute('data-object-id')).toBe('c-1'),
    );
    expect(screen.getByTestId('graph-trail-current').textContent).toContain('web');
    expect(screen.getAllByTestId('graph-trail-link')).toHaveLength(1);
    expect(screen.getByTestId('graph-tab-facts').textContent).toBe('邻居与事实2');
    // Both state_at calls used the same frozen instant.
    const stateAtCalls = http.callsTo('state_at') as { objectId: string; at: string }[];
    expect(new Set(stateAtCalls.map((call) => call.at)).size).toBe(1);

    fireEvent.click(screen.getByTestId('graph-back'));
    await waitFor(() =>
      expect(screen.getByTestId('graph-object-card').getAttribute('data-object-id')).toBe('h-1'),
    );
    expect(screen.queryAllByTestId('graph-trail-link')).toHaveLength(0);
    // Back renders from the useCapability cache at once (the card is already there) and then
    // revalidates in the background — a third state_at, still at the same frozen instant.
    const afterBack = http.callsTo('state_at') as { objectId: string; at: string }[];
    expect(afterBack).toHaveLength(3);
    expect(afterBack[2]?.objectId).toBe('h-1');
    expect(new Set(afterBack.map((call) => call.at)).size).toBe(1);

    const rowsAgain = screen.getAllByTestId('graph-fact-row');
    const f1Again = rowsAgain.find(
      (row) => row.getAttribute('data-fact-id') === 'f-1',
    ) as HTMLElement;
    pickRowAction(f1Again, 'graph-fact-menu', 'graph-fact-provenance');
    const drawer = await screen.findByTestId('graph-provenance-drawer');
    expect(http.callsTo('explain')).toEqual([{ nodeId: 'f-1' }]);
    await within(drawer).findByTestId('graph-provenance-chain');
    expect(within(drawer).getByTestId('prov-fact').getAttribute('data-present')).toBe('true');
    expect(within(drawer).getByTestId('prov-activity').textContent).toContain('collector_run');
    expect(within(drawer).getByTestId('prov-source').textContent).toContain(
      'collector://host-inventory',
    );
    expect(
      within(drawer).getByTestId('graph-provenance-freshness').getAttribute('data-freshness'),
    ).toBe('fresh');
    expect(screen.getByTestId('graph-open-in-audit').getAttribute('href')).toBe(
      '#/govern/audit?nodeId=f-1',
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('graph-provenance-drawer')).toBeNull());
  });

  it('has a keyboard path for every row action: Enter on a result row, Enter on a picture node', async () => {
    window.location.hash = '#/work/graph?type=Host';
    renderPage();
    const [row] = await screen.findAllByTestId('graph-result-row');
    // A real button, which Enter and Space press.
    expect((row as HTMLElement).tagName).toBe('BUTTON');
    fireEvent.click(row as HTMLElement);
    await screen.findByTestId('graph-object-card');
    const nodes = screen.getAllByTestId('graph-node');
    const webNode = nodes.find((node) => node.getAttribute('data-object-id') === 'c-1') as Element;
    expect(webNode.getAttribute('tabindex')).toBe('0');
    expect(webNode.getAttribute('role')).toBe('button');
    fireEvent.keyDown(webNode, { key: ' ' });
    await waitFor(() =>
      expect(screen.getByTestId('graph-object-card').getAttribute('data-object-id')).toBe('c-1'),
    );
    for (const name of screen.getAllByTestId('graph-fact-neighbour')) {
      expect(name.tagName).toBe('A');
    }
  });

  it('says the Conflicts are still being read, and reads them again on retry', async () => {
    let answer: 'hang' | 'fail' | 'ok' = 'hang';
    window.location.hash = '#/work/graph?objectId=h-1';
    const script = scriptedHttp({
      list_conflicts: () => {
        if (answer === 'hang') return new Promise(() => undefined);
        if (answer === 'fail') throw new HttpError('capability_error', 'boom', 'internal_error');
        return { items: [CONFLICT] };
      },
    });
    renderPage(script);
    await screen.findByTestId('graph-object-card');
    expect(screen.getByTestId('graph-tab-conflicts').textContent).toBe('冲突');
    fireEvent.click(screen.getByTestId('graph-tab-conflicts'));
    expect(screen.getByTestId('graph-conflicts-loading')).toBeTruthy();
    cleanup();

    answer = 'fail';
    renderPage(script);
    await screen.findByTestId('graph-object-card');
    fireEvent.click(screen.getByTestId('graph-tab-conflicts'));
    const error = within(screen.getByTestId('graph-object-pane')).getByTestId(
      'graph-conflicts-error',
    );
    answer = 'ok';
    fireEvent.click(within(error).getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(screen.getByTestId('graph-tab-conflicts').textContent).toBe('冲突1'),
    );
  });

  it('says so where the person is looking when the read after a write fails', async () => {
    let verified = false;
    const http = scriptedHttp({
      verify_fact: () => {
        verified = true;
        return { ...FACTS[0], epistemicStatus: 'verified' };
      },
      state_at: () => {
        if (verified) throw new HttpError('capability_error', 'boom', 'internal_error');
        return { object: HOST, facts: FACTS };
      },
    });
    window.location.hash = '#/work/graph?type=Host';
    render(
      <PermissionsProvider>
        <ToastProvider>
          <GraphPage http={http} />
        </ToastProvider>
      </PermissionsProvider>,
    );
    fireEvent.click((await screen.findAllByTestId('graph-result-row'))[0] as HTMLElement);
    await screen.findByTestId('graph-object-card');
    const row = document.querySelector('[data-fact-id="f-1"]') as HTMLElement;
    fireEvent.click(within(row).getByTestId('graph-fact-verify'));
    const confirm = await screen.findByTestId('graph-fact-verify-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    expect(await screen.findByTestId('graph-refresh-error')).toBeTruthy();
    expect(await screen.findAllByText('改动已保存，但页面没有刷新成功')).not.toHaveLength(0);
  });

  it('never shows the last Object’s Facts under the next one while that one is being read', async () => {
    let release: () => void = () => undefined;
    const http = scriptedHttp({
      state_at: async (params) => {
        if ((params as { objectId: string }).objectId === 'h-1')
          return { object: HOST, facts: FACTS };
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { object: WEB, facts: [] };
      },
    });
    await openHost(http);
    const row = document.querySelector('[data-fact-id="f-1"]') as HTMLElement;
    fireEvent.click(within(row).getByTestId('graph-fact-neighbour'));
    await waitFor(() => expect(http.callsTo('state_at')).toHaveLength(2));
    expect(await screen.findByTestId('graph-object-loading')).toBeTruthy();
    expect(screen.queryAllByTestId('graph-fact-row')).toHaveLength(0);
    await act(async () => release());
    await waitFor(() =>
      expect(screen.getByTestId('graph-object-card').getAttribute('data-object-id')).toBe('c-1'),
    );
  });

  it('keeps the Object on show while it is read again: open group, no jump, and a failed read', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...(FACTS[0] as (typeof FACTS)[number]),
      id: `m-${i}`,
    }));
    let verified = false;
    let fail = false;
    let release: () => void = () => undefined;
    const http = scriptedHttp({
      verify_fact: () => {
        verified = true;
        return { ...many[9], epistemicStatus: 'verified' };
      },
      state_at: async () => {
        if (verified)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        if (fail) throw new HttpError('capability_error', 'boom', 'internal_error');
        return {
          object: HOST,
          facts: many.map((f) =>
            verified && f.id === 'm-9' ? { ...f, epistemicStatus: 'verified' } : f,
          ),
        };
      },
    });
    await openHost(http);
    fireEvent.click(screen.getByTestId('graph-group-show-all'));
    const row = () => document.querySelector('[data-fact-id="m-9"]') as HTMLElement;
    within(row()).getByTestId('graph-fact-verify').focus();
    fireEvent.click(within(row()).getByTestId('graph-fact-verify'));
    const confirm = await screen.findByTestId('graph-fact-verify-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(http.callsTo('state_at')).toHaveLength(2));
    // Being read: all twelve rows are still there, and the focus did not go to the pane.
    expect(screen.queryByTestId('graph-object-loading')).toBeNull();
    expect(screen.getAllByTestId('graph-fact-row')).toHaveLength(12);
    expect(document.activeElement).not.toBe(screen.getByTestId('graph-object-pane'));
    expect(screen.getByTestId('graph-refresh').getAttribute('aria-busy')).toBe('true');
    await act(async () => release());
    await waitFor(() => expect(row().textContent).toContain('已验证'));
    expect(screen.getAllByTestId('graph-fact-row')).toHaveLength(12);
    // 「验证」 went with the write; the focus stays on its row.
    expect(document.activeElement).toBe(row());

    fail = true;
    fireEvent.click(screen.getByTestId('graph-refresh'));
    await waitFor(() => expect(http.callsTo('state_at')).toHaveLength(3));
    await act(async () => release());
    expect(await screen.findByTestId('graph-refresh-error')).toBeTruthy();
    expect(screen.getAllByTestId('graph-fact-row')).toHaveLength(12);
  });

  it('reads at now after a Fact is retired, so that it goes, and the focus goes to the next row', async () => {
    let retiredAt = Number.POSITIVE_INFINITY;
    const http = scriptedHttp({
      invalidate_fact: () => {
        retiredAt = Date.now();
        return { ...FACTS[0], invalidatedAt: new Date(retiredAt).toISOString() };
      },
      state_at: (params) => ({
        object: HOST,
        // As the kernel: at an earlier instant the Fact still stood.
        facts: FACTS.filter(
          (fact) => fact.id !== 'f-1' || Date.parse((params as { at: string }).at) < retiredAt,
        ),
      }),
    });
    await openHost(http);
    const f1 = screen
      .getAllByTestId('graph-fact-row')
      .find((row) => row.getAttribute('data-fact-id') === 'f-1') as HTMLElement;
    pickRowAction(f1, 'graph-fact-menu', 'graph-fact-invalidate');
    fireEvent.change(await screen.findByTestId('graph-fact-invalidate-reason'), {
      target: { value: 'gone' },
    });
    fireEvent.click(
      within(screen.getByTestId('graph-fact-invalidate-confirm')).getByRole('button', {
        name: /^作废/,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('graph-tab-facts').textContent).toBe('邻居与事实2'),
    );
    expect(document.activeElement?.getAttribute('data-fact-id')).toBe('f-2');
  });

  it('reads the same instant again after a write while viewing an earlier one', async () => {
    const at = '2026-12-20T00:00:00.000Z';
    window.location.hash = `#/work/graph?objectId=h-1&at=${encodeURIComponent(at)}`;
    const http = scriptedHttp({ invalidate_fact: () => FACTS[0] });
    renderPage(http);
    await screen.findByTestId('graph-object-card');
    const before = http.callsTo('state_at').length;
    pickRowAction(
      screen.getAllByTestId('graph-fact-row')[0] as HTMLElement,
      'graph-fact-menu',
      'graph-fact-invalidate',
    );
    fireEvent.change(await screen.findByTestId('graph-fact-invalidate-reason'), {
      target: { value: 'gone' },
    });
    fireEvent.click(
      within(screen.getByTestId('graph-fact-invalidate-confirm')).getByTestId('confirm-button'),
    );
    await waitFor(() => expect(http.callsTo('state_at')).toHaveLength(before + 1));
    expect(http.callsTo('state_at').at(-1)).toEqual({ objectId: 'h-1', at });
  });

  it('leaves the focus on the 冲突 tab when the last Conflict there is resolved', async () => {
    let open = true;
    const http = scriptedHttp({
      list_conflicts: () => ({ items: open ? [CONFLICT] : [] }),
      explain: () => EXPLAIN_F1,
      resolve_conflict: () => {
        open = false;
        return { ...CONFLICT, status: 'resolved' };
      },
    });
    await openHost(http);
    const tab = screen.getByTestId('graph-tab-conflicts');
    fireEvent.click(tab);
    const pane = within(screen.getByTestId('graph-object-pane'));
    fireEvent.click(pane.getByTestId('graph-conflict-review'));
    const resolve = await pane.findByTestId('graph-conflict-resolve');
    resolve.focus();
    fireEvent.click(resolve);
    fireEvent.change(await screen.findByTestId('graph-conflict-reason'), {
      target: { value: 'newer' },
    });
    fireEvent.click(
      within(screen.getByTestId('graph-conflict-resolve-confirm')).getByTestId('confirm-button'),
    );
    await pane.findByTestId('graph-object-conflicts-empty');
    expect(tab.textContent).toBe('冲突0');
    await waitFor(() => expect(document.activeElement).toBe(tab));
  });

  it('time-travels with 看某个时刻: picked from lists, refused ahead of now, one press back', async () => {
    const { http } = await openHost();
    fireEvent.click(screen.getByTestId('graph-as-of'));
    const picker = await screen.findByTestId('graph-as-of-picker');
    // No field of the browser's own, whose format follows the system's language (audit G3).
    expect(picker.querySelector('input')).toBeNull();
    const now = new Date();
    const late = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59);
    fireEvent.change(within(picker).getByLabelText('时'), { target: { value: '23' } });
    fireEvent.change(within(picker).getByLabelText('分'), { target: { value: '59' } });
    const apply = within(picker).getByTestId('graph-as-of-apply') as HTMLButtonElement;
    if (late.getTime() > now.getTime()) {
      expect(apply.disabled).toBe(true);
      expect(within(picker).getByTestId('graph-as-of-note').textContent).toContain('还没到');
    }
    fireEvent.change(within(picker).getByLabelText('年月'), {
      target: {
        value: (within(picker).getByLabelText('年月') as HTMLSelectElement).options[0]?.value,
      },
    });
    const at = new Date(now.getTime() - 3_600_000);
    fireEvent.change(within(picker).getByLabelText('日'), { target: { value: at.getDate() } });
    fireEvent.change(within(picker).getByLabelText('时'), { target: { value: at.getHours() } });
    fireEvent.change(within(picker).getByLabelText('分'), { target: { value: at.getMinutes() } });
    expect(apply.disabled).toBe(false);
    fireEvent.click(apply);
    await screen.findByTestId('graph-as-of-notice');
    at.setSeconds(0, 0);
    await waitFor(() =>
      expect(http.callsTo('state_at').at(-1)).toEqual({ objectId: 'h-1', at: at.toISOString() }),
    );
    expect(window.location.hash).toContain(`at=${encodeURIComponent(at.toISOString())}`);
    // The head is read anew with its buttons, so the focus waits on the pane.
    expect(document.activeElement).toBe(screen.getByTestId('graph-object-pane'));
    fireEvent.click(screen.getByTestId('graph-as-of-now'));
    await waitFor(() => expect(screen.queryByTestId('graph-as-of-notice')).toBeNull());
    expect(window.location.hash).toBe('#/work/graph?objectId=h-1&type=Host');
  });

  it('renders the missing-object and error states of the object pane', async () => {
    window.location.hash = '#/work/graph?objectId=nope';
    renderPage();
    expect(await screen.findByTestId('graph-object-missing')).toBeTruthy();
    cleanup();
    window.location.hash = '#/work/graph?objectId=h-1';
    renderPage(
      scriptedHttp({
        state_at: () => {
          throw new HttpError('capability_error', 'no', 'forbidden');
        },
      }),
    );
    const banner = await screen.findByTestId('graph-object-error');
    expect(banner.getAttribute('data-error-code')).toBe('forbidden');
  });

  it('deep-links: ?objectId= opens the Object directly, with no trail of its own', async () => {
    window.location.hash = `#/work/graph?objectId=${WEB.id}`;
    renderPage();
    const card = await screen.findByTestId('graph-object-card');
    expect(card.getAttribute('data-object-id')).toBe(WEB.id);
    expect(screen.queryByTestId('graph-trail')).toBeNull();
    // The Host neighbour (both Facts point at it) resolves by get_object and its name links to
    // a deep link too.
    await waitFor(() =>
      expect(screen.getAllByTestId('graph-fact-neighbour')[0]?.textContent).toContain('node-a'),
    );
    expect(screen.getAllByTestId('graph-fact-neighbour')[0]?.getAttribute('href')).toBe(
      `#/work/graph?objectId=${HOST.id}`,
    );
  });
});

describe('GraphPage — 类型抽屉 (C5/G1)', () => {
  it('opens from the header action, deep-links via ?types=1, and closes back to a clean hash', async () => {
    const { http } = renderPage();
    await screen.findByTestId('graph-object-card');
    expect(screen.queryByTestId('graph-types-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId('graph-open-types'));
    expect(window.location.hash).toBe('#/work/graph?objectId=h-1&types=1');
    const drawer = await screen.findByTestId('graph-types-drawer');
    const rows = await screen.findAllByTestId('graph-type-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(http.callsTo('list_types')).toContainEqual({});

    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('graph-types-drawer')).toBeNull());
    expect(window.location.hash).toBe('#/work/graph?objectId=h-1');
  });

  it('deep-links straight into a type’s detail via ?types=1&typeName=', async () => {
    window.location.hash = '#/work/graph?types=1&typeName=Host';
    const { http } = renderPage(
      scriptedHttp({
        get_type: () => ({ kind: 'object', name: 'Host', description: 'A machine' }),
      }),
    );
    const body = await screen.findByTestId('graph-type-detail-body');
    expect(body.textContent).toContain('Host');
    expect(http.callsTo('get_type')).toEqual([{ typeName: 'Host' }]);
  });
});

describe('GraphPage without list_types / list_conflicts', () => {
  it('degrades the type filter to a text input and shows no conflict marks', async () => {
    window.location.hash = '#/work/graph?objectId=h-1';
    renderPage(
      scriptedHttp({
        list_types: () => {
          throw new HttpError('capability_error', 'no', 'forbidden');
        },
        list_conflicts: () => {
          throw new HttpError('capability_error', 'no', 'forbidden');
        },
      }),
    );
    await screen.findByTestId('graph-object-card');
    expect(screen.getByTestId('graph-type-input')).toBeTruthy();
    // Not read is not zero: no number on the tab, and it says so inside and in the search pane.
    expect(screen.getByTestId('graph-tab-conflicts').textContent).toBe('冲突');
    expect(screen.getByTestId('graph-conflicts-count').textContent).toBe('没有读到');
    fireEvent.click(screen.getByTestId('graph-tab-conflicts'));
    const pane = screen.getByTestId('graph-object-pane');
    expect(within(pane).getByTestId('graph-conflicts-error')).toBeTruthy();
    expect(screen.queryByTestId('graph-object-conflicts-empty')).toBeNull();
    // Without the ontology's identity keys the name still comes from the stored identity.
    expect(
      screen.getByTestId('graph-object-card').querySelector('.graph-object-title')?.textContent,
    ).toBe('node-a');
    await act(async () => undefined);
  });
});

// Legacy 147: browse the graph by relationship type — `graph_overview` counts in the search pane,
// one type's Facts (`list_facts`) in the object pane.
describe('GraphPage browse by relationship', () => {
  it('lists the relationship types with counts and opens one type’s Facts, names from nodeDetails', async () => {
    const { http } = renderPage();
    const buttons = await screen.findAllByTestId('graph-relation');
    expect(buttons.map((button) => button.getAttribute('data-link-type'))).toEqual([
      'depends_on',
      'runs_on',
    ]);
    expect(buttons[1]?.textContent).toContain('2');
    fireEvent.click(buttons[1] as HTMLElement);
    const view = await screen.findByTestId('graph-relation-view');
    expect(window.location.hash).toBe('#/work/graph?relation=runs_on');
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(within(view).getByTestId('graph-relation-total').textContent).toBe('共 2 条');
    const rows = await within(view).findAllByTestId('graph-relation-fact');
    expect(rows).toHaveLength(2);
    expect(
      within(rows[0] as HTMLElement).getByTestId('graph-relation-source').textContent,
    ).toContain('web');
    expect(
      within(rows[0] as HTMLElement).getByTestId('graph-relation-target').textContent,
    ).toContain('node-a');
    expect(http.callsTo('list_facts')).toEqual([{ linkType: 'runs_on', limit: 50 }]);
    // An endpoint links to that Object, keeping the relationship so Back returns to the list.
    // UX #1455 M2: the whole endpoint (name, then type) is the link; no 「对象」 label.
    const link = within(rows[0] as HTMLElement).getByTestId('graph-relation-source');
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('#/work/graph?objectId=c-1&relation=runs_on');
    expect(link.textContent).not.toContain('对象');
    // UX #1455 M1: the opened list takes focus (its pane), so it is never left off-screen.
    expect(document.activeElement).toBe(screen.getByTestId('graph-object-pane'));
  });

  it('names an endpoint the page could not name by a short id, never a bare one', async () => {
    window.location.hash = '#/work/graph?relation=runs_on';
    renderPage(
      scriptedHttp({
        list_facts: () => ({
          items: FACTS.filter((f) => f.linkType === 'runs_on').slice(0, 1),
          nodeDetails: [],
        }),
      }),
    );
    const source = await screen.findByTestId('graph-relation-source');
    expect(source.tagName).not.toBe('A');
    expect(screen.getByTestId('graph-relation-source-fallback')).toBeTruthy();
    // A deep link does not take focus on first load.
    expect(document.activeElement).not.toBe(screen.getByTestId('graph-object-pane'));
  });

  it('comes back to the relationship list from an Object opened from it', async () => {
    window.location.hash = '#/work/graph?objectId=c-1&relation=runs_on';
    renderPage();
    await screen.findByTestId('graph-object-card');
    const back = screen.getByTestId('graph-back');
    expect(back.textContent).toContain('返回关系');
    expect(back.textContent).toContain('runs_on');
    fireEvent.click(back);
    await screen.findByTestId('graph-relation-view');
    expect(window.location.hash).toBe('#/work/graph?relation=runs_on');
    fireEvent.click(screen.getByTestId('graph-relation-close'));
    // Back at the search, its first result opens as it does on arrival.
    await screen.findByTestId('graph-object-card');
    expect(window.location.hash).toBe('#/work/graph?objectId=h-1');
  });

  it('follows nextCursor with 加载更多, naming the endpoints of every page', async () => {
    const page1 = FACTS.filter((f) => f.linkType === 'runs_on').slice(0, 1);
    const page2 = FACTS.filter((f) => f.linkType === 'runs_on').slice(1);
    window.location.hash = '#/work/graph?relation=runs_on';
    const http = scriptedHttp({
      list_facts: (params) => {
        const { cursor } = params as { cursor?: string };
        return cursor === 'p2'
          ? {
              items: page2,
              nodeDetails: [
                { id: 'c-2', typeName: 'Container', name: 'db' },
                { id: 'h-1', typeName: 'Host', name: 'node-a' },
              ],
            }
          : {
              items: page1,
              nodeDetails: [
                { id: 'c-1', typeName: 'Container', name: 'web' },
                { id: 'h-1', typeName: 'Host', name: 'node-a' },
              ],
              nextCursor: 'p2',
            };
      },
    });
    renderPage(http);
    const view = await screen.findByTestId('graph-relation-view');
    expect(await within(view).findAllByTestId('graph-relation-fact')).toHaveLength(1);
    fireEvent.click(within(view).getByTestId('graph-relation-load-more'));
    await waitFor(() => expect(within(view).getAllByTestId('graph-relation-fact')).toHaveLength(2));
    const second = within(view).getAllByTestId('graph-relation-fact')[1] as HTMLElement;
    expect(within(second).getByTestId('graph-relation-source').textContent).toContain('db');
    expect(within(view).queryByTestId('graph-relation-load-more')).toBeNull();
    expect(http.callsTo('list_facts')[1]).toEqual({ linkType: 'runs_on', limit: 50, cursor: 'p2' });
  });

  it('says so when the workspace has no relationships, or graph_overview fails', async () => {
    renderPage(scriptedHttp({ graph_overview: () => ({ factCountsByLinkType: [] }) }));
    expect(await screen.findByTestId('graph-relations-empty')).toBeTruthy();
    cleanup();
    renderPage(
      scriptedHttp({
        graph_overview: () => {
          throw new HttpError('capability_error', 'no', 'forbidden');
        },
      }),
    );
    expect(await screen.findByTestId('graph-relations-error')).toBeTruthy();
    // Search still works.
    expect(await screen.findAllByTestId('graph-result-row')).toHaveLength(2);
  });
});
