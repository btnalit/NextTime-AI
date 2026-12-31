// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type DataTableColumn } from './data-table.js';
import { RowMenu } from './row-menu.js';
import { pickRowAction } from './row-menu.test-helpers.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

interface Row {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly note: string;
}

const ROWS: readonly Row[] = [
  { id: 'a', name: 'Zebra', status: 'active', note: 'z-note' },
  { id: 'b', name: 'Apple', status: 'disabled', note: 'a-note' },
];

const COLUMNS: readonly DataTableColumn<Row>[] = [
  {
    id: 'name',
    header: '名称',
    cell: (row) => row.name,
    priority: 'primary',
    sortable: true,
    sortValue: (row) => row.name,
  },
  { id: 'status', header: '状态', cell: (row) => row.status, priority: 'high' },
  { id: 'note', header: '备注', cell: (row) => row.note },
];

/** A minimal `matchMedia` mock fixed at one match state — `data-table.tsx` only reads `.matches`
 *  and subscribes via `addEventListener`, both of which this satisfies. */
function mockMatchMedia(matches: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

describe('kit/DataTable', () => {
  it('renders a real table with column headers and rows at wide widths', () => {
    mockMatchMedia(false);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        testId="test-table"
      />,
    );
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getAllByRole('columnheader').map((el) => el.textContent)).toEqual([
      '名称',
      '状态',
      '备注',
    ]);
    const rows = screen.getAllByRole('row');
    // header row + 2 data rows
    expect(rows).toHaveLength(3);
  });

  it('renders a card list with list semantics at narrow widths', () => {
    mockMatchMedia(true);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        testId="test-table"
      />,
    );
    expect(screen.queryByRole('table')).toBeNull();
    const list = screen.getByRole('list', { name: 'Test rows' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    // Legacy 313: cards, not bullets — and a title that keeps room beside the high columns,
    // which wrap below it instead of squeezing it away on a narrow card.
    expect(list.className).toContain('list-none');
    const title = items[0]?.firstElementChild?.firstElementChild;
    expect(title?.className).toContain('flex-wrap');
    expect(title?.firstElementChild?.className).toContain('min-w-32');
  });

  it('shows primary/high columns in the card header and low columns as label/value pairs', () => {
    mockMatchMedia(true);
    render(
      <DataTable columns={COLUMNS} data={ROWS} getRowId={(row) => row.id} ariaLabel="Test rows" />,
    );
    const list = screen.getByRole('list');
    const items = within(list).getAllByRole('listitem');
    const first = items[0];
    expect(first).toBeDefined();
    expect(first?.textContent).toContain('Zebra');
    expect(first?.textContent).toContain('active');
    expect(first?.textContent).toContain('备注');
    expect(first?.textContent).toContain('z-note');
  });

  it('sorts by a sortable column when its header is clicked', () => {
    mockMatchMedia(false);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        testId="test-table"
      />,
    );
    // Default order is insertion order (Zebra, Apple) until sorted.
    let cells = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent);
    expect(cells[0]).toContain('Zebra');

    fireEvent.click(screen.getByRole('button', { name: /名称/ }));
    cells = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent);
    expect(cells[0]).toContain('Apple');

    fireEvent.click(screen.getByRole('button', { name: /名称/ }));
    cells = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent);
    expect(cells[0]).toContain('Zebra');
  });

  it('does not sort a column with no sortValue', () => {
    mockMatchMedia(false);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        testId="test-table"
      />,
    );
    expect(screen.queryByRole('button', { name: /备注/ })).toBeNull();
  });

  it('calls onRowClick with the row, but not when a nested button is clicked', () => {
    mockMatchMedia(false);
    const onRowClick = vi.fn();
    render(
      <DataTable
        columns={COLUMNS}
        rowActions={() => <button type="button">操作</button>}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        onRowClick={onRowClick}
        rowTestId={(row) => `row-${row.id}`}
      />,
    );
    const rowA = screen.getByTestId('row-a');
    fireEvent.click(within(rowA).getByRole('button', { name: '操作' }));
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.click(rowA);
    expect(onRowClick).toHaveBeenCalledWith(ROWS[0]);
  });

  it('picking an item in the row’s 「⋯」 menu does not open the row as well', () => {
    mockMatchMedia(false);
    const onRowClick = vi.fn();
    render(
      <DataTable
        columns={COLUMNS}
        rowActions={(row) => (
          <RowMenu
            rowName={row.id}
            items={[{ id: 'x', label: '启用', onSelect: vi.fn(), testId: 'item' }]}
            testId="menu"
          />
        )}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        onRowClick={onRowClick}
        rowTestId={(row) => `row-${row.id}`}
      />,
    );
    pickRowAction(screen.getByTestId('row-a'), 'menu', 'item');
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('renders an empty table body for an empty data array without throwing', () => {
    mockMatchMedia(false);
    render(
      <DataTable columns={COLUMNS} data={[]} getRowId={(row) => row.id} ariaLabel="Test rows" />,
    );
    expect(screen.getAllByRole('row')).toHaveLength(1); // header row only
  });

  it('rowActions: the last cell of every row, under a header only a screen reader hears', () => {
    mockMatchMedia(false);
    render(
      <DataTable
        columns={COLUMNS}
        rowActions={(row) => (row.id === 'a' ? <button type="button">管理</button> : null)}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        rowTestId={(row) => `row-${row.id}`}
      />,
    );
    const headers = screen.getAllByRole('columnheader');
    expect(headers).toHaveLength(COLUMNS.length + 1);
    expect(headers.at(-1)?.querySelector('.visually-hidden')?.textContent).toBe('操作');
    const button = screen.getByRole('button', { name: '管理' });
    expect(button.closest('td')).toBe(screen.getByTestId('row-a').lastElementChild);
    // A row with nothing to do keeps the cell, so the row lines still reach the table's edge.
    expect(screen.getByTestId('row-b').children).toHaveLength(COLUMNS.length + 1);
  });

  it('rowActions in a card: beside the title, outside the folded details', () => {
    mockMatchMedia(true);
    render(
      <DataTable
        columns={COLUMNS}
        rowActions={() => <button type="button">管理</button>}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
      />,
    );
    const card = screen.getAllByRole('listitem')[0] as HTMLElement;
    const button = within(card).getByRole('button', { name: '管理' });
    expect(card.firstElementChild?.contains(button)).toBe(true);
    expect(button.closest('dl')).toBeNull();
  });

  it('frame: a card by default, bare inside a card', () => {
    mockMatchMedia(false);
    const table = (frame?: 'none') => (
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        frame={frame}
      />
    );
    const { container, rerender } = render(table());
    expect(container.querySelector('.table-frame')).not.toBeNull();
    rerender(table('none'));
    expect(container.querySelector('.table-frame')).toBeNull();
  });

  it('rowDetail stands under its row and as wide as the table; a row without one adds nothing (9d)', () => {
    mockMatchMedia(false);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        rowTestId={() => 'row'}
        rowActions={() => <button type="button">打开</button>}
        rowDetail={(row) => (row.id === 'a' ? <p data-testid="detail">more</p> : null)}
      />,
    );
    const detail = screen.getByTestId('detail');
    const cell = detail.closest('td') as HTMLTableCellElement;
    expect(cell.colSpan).toBe(COLUMNS.length + 1);
    expect(cell.closest('tr')?.previousElementSibling).toBe(screen.getAllByTestId('row')[0]);
    // The header, two rows, one detail.
    expect(screen.getAllByRole('row')).toHaveLength(4);
  });

  it('a row that gains a detail keeps focus on its own control', () => {
    mockMatchMedia(false);
    const table = (open: boolean) => (
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        rowActions={(row) => <button type="button">{`open ${row.id}`}</button>}
        rowDetail={(row) => (open && row.id === 'a' ? <p data-testid="detail">more</p> : null)}
      />
    );
    const { rerender } = render(table(false));
    const button = screen.getByRole('button', { name: 'open a' });
    button.focus();
    rerender(table(true));
    expect(screen.getByTestId('detail')).toBeTruthy();
    expect(document.activeElement).toBe(button);
  });

  it('rowDetail closes the card in card mode', () => {
    mockMatchMedia(true);
    render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        ariaLabel="Test rows"
        rowTestId={() => 'row'}
        rowDetail={(row) => (row.id === 'a' ? <p data-testid="detail">more</p> : null)}
      />,
    );
    const [first, second] = screen.getAllByTestId('row') as [HTMLElement, HTMLElement];
    expect(within(first).getByTestId('detail')).toBeTruthy();
    expect(within(second).queryByTestId('detail')).toBeNull();
  });
});
