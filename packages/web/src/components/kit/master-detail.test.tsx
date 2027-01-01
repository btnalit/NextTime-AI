import * as PopoverPrimitive from '@radix-ui/react-popover';
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useLayoutEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenderedPathContext } from '../../hooks/useRenderedPath.js';
import { Dialog, DialogContent, DialogTitle } from './dialog.js';
import { MasterDetail } from './master-detail.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A minimal `matchMedia` mock fixed at one match state — mirrors `kit/data-table.test.tsx`'s own
 *  helper; `useMediaQuery` only reads `.matches` and subscribes via `addEventListener`. */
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

describe('kit/MasterDetail', () => {
  it('renders a wide two-pane layout — the detail pane is always mounted, even with nothing open', () => {
    mockMatchMedia(false);
    render(
      <MasterDetail
        list={<div data-testid="the-list">list</div>}
        detail={<div data-testid="the-detail">detail</div>}
        open={false}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    expect(screen.getByTestId('the-list')).toBeTruthy();
    const pane = screen.getByTestId('md-detail');
    expect(pane.className).toContain('md-detail-pane');
    expect(screen.getByTestId('the-detail')).toBeTruthy();
    // No sheet at all at wide widths.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the list card alone on wide when there is nothing to pick (detail === null)', () => {
    mockMatchMedia(false);
    render(
      <MasterDetail
        list={<div data-testid="the-list">list</div>}
        detail={null}
        open={false}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    expect(screen.getByTestId('the-list')).toBeTruthy();
    expect(screen.queryByTestId('md-detail')).toBeNull();
  });

  it('renders the list only at narrow widths, with the detail in a kit/sheet that opens with `open`', () => {
    mockMatchMedia(true);
    const onClose = vi.fn();
    render(
      <MasterDetail
        list={<div data-testid="the-list">list</div>}
        detail={<div data-testid="the-detail">detail</div>}
        open={true}
        onClose={onClose}
        sheetTitle="Detail title"
        detailTestId="md-detail"
      />,
    );
    expect(screen.getByTestId('the-list')).toBeTruthy();
    // The wide pane never mounts at a narrow width.
    expect(screen.queryByTestId('md-detail')).not.toBeNull();
    const sheet = screen.getByTestId('md-detail');
    expect(sheet.getAttribute('role')).toBe('dialog');
    expect(screen.getByText('Detail title')).toBeTruthy();
    expect(screen.getByTestId('the-detail')).toBeTruthy();

    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  describe('the sheet close button (legacy 613)', () => {
    function renderNarrow(detail: ReactNode) {
      mockMatchMedia(true);
      const onClose = vi.fn();
      render(
        <MasterDetail
          list={<div>list</div>}
          detail={detail}
          open={true}
          onClose={onClose}
          sheetTitle="Detail title"
          detailTestId="md-detail"
        />,
      );
      return onClose;
    }

    it('closes the sheet: a phone has no overlay to tap and no Esc', () => {
      const onClose = renderNarrow(<div>detail</div>);
      fireEvent.click(screen.getByTestId('md-detail-close'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('reaches 44px for a finger without looking any bigger (legacy 814)', () => {
      renderNarrow(<div>detail</div>);
      const close = screen.getByTestId('md-detail-close');
      // The 28px button keeps its size; an invisible ::after 8px past each edge takes the tap.
      expect(close.className).toContain('h-7');
      expect(close.className).toContain('relative');
      expect(close.className).toContain('after:absolute');
      expect(close.className).toContain('after:-inset-2');
    });

    it('asks first when a form in the detail was edited', () => {
      const onClose = renderNarrow(
        <form>
          <input aria-label="note" data-testid="note" defaultValue="" />
        </form>,
      );
      const note = screen.getByTestId('note');
      fireEvent.focus(note);
      fireEvent.input(note, { target: { value: 'half written' } });
      fireEvent.click(screen.getByTestId('md-detail-close'));
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('discard-confirm-discard'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('is not on the wide layout, which has nothing to close', () => {
      mockMatchMedia(false);
      render(
        <MasterDetail
          list={<div>list</div>}
          detail={<div>detail</div>}
          open={true}
          onClose={() => {}}
          sheetTitle="Detail title"
          detailTestId="md-detail"
        />,
      );
      expect(screen.queryByTestId('md-detail-close')).toBeNull();
    });
  });

  describe('closeFocusFallback (UX acceptance of #782, R-1)', () => {
    function Harness({ keepRow }: { readonly keepRow: boolean }) {
      const [open, setOpen] = useState(false);
      const [listed, setListed] = useState(true);
      return (
        <>
          <button type="button" data-testid="fallback">
            tab
          </button>
          <MasterDetail
            list={
              listed ? (
                <button type="button" data-testid="row" onClick={() => setOpen(true)}>
                  row
                </button>
              ) : null
            }
            detail={
              <button
                type="button"
                data-testid="retire"
                onClick={() => {
                  if (!keepRow) setListed(false);
                  setOpen(false);
                }}
              >
                retire
              </button>
            }
            open={open}
            onClose={() => setOpen(false)}
            sheetTitle="Detail"
            detailTestId="md-detail"
            closeFocusFallback={() => screen.queryByTestId('fallback')}
          />
        </>
      );
    }

    it('takes focus when the row the sheet was opened from left the list', async () => {
      mockMatchMedia(true);
      render(<Harness keepRow={false} />);
      const row = screen.getByTestId('row');
      row.focus();
      fireEvent.click(row);
      fireEvent.click(await screen.findByTestId('retire'));
      await waitFor(() => expect(screen.queryByTestId('md-detail')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('fallback')));
    });

    it('leaves focus to the row the sheet was opened from while it is still listed', async () => {
      mockMatchMedia(true);
      render(<Harness keepRow />);
      const row = screen.getByTestId('row');
      row.focus();
      fireEvent.click(row);
      fireEvent.click(await screen.findByTestId('retire'));
      await waitFor(() => expect(screen.queryByTestId('md-detail')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(row));
    });
  });

  it('closed at a narrow width mounts no sheet at all', () => {
    mockMatchMedia(true);
    render(
      <MasterDetail
        list={<div data-testid="the-list">list</div>}
        detail={<div data-testid="the-detail">detail</div>}
        open={false}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('the-detail')).toBeNull();
  });

  it('keeps the detail as it is when the width crosses the breakpoint (legacy 480)', () => {
    // A matchMedia whose state the test flips, telling the subscribed listener.
    let narrow = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return narrow;
        },
        media: '',
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.add(listener),
        removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.delete(listener),
      })),
    );
    const setNarrow = (next: boolean) =>
      act(() => {
        narrow = next;
        for (const listener of listeners) listener({ matches: next });
      });
    function Counter() {
      const [count, setCount] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setCount((value) => value + 1)}>
            more
          </button>
          <span data-testid="count">{count}</span>
          <details data-testid="disclosure">
            <summary>open</summary>
            body
          </details>
        </div>
      );
    }
    render(
      <MasterDetail
        list={<div>list</div>}
        detail={<Counter />}
        open={true}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    fireEvent.click(screen.getByText('more'));
    (screen.getByTestId('disclosure') as HTMLDetailsElement).open = true;
    expect(screen.getByTestId('md-detail').className).toContain('md-detail-pane');

    setNarrow(true);
    expect(screen.getByTestId('md-detail').getAttribute('role')).toBe('dialog');
    expect(screen.getByTestId('count').textContent).toBe('1');
    expect((screen.getByTestId('disclosure') as HTMLDetailsElement).open).toBe(true);

    setNarrow(false);
    expect(screen.getByTestId('md-detail').className).toContain('md-detail-pane');
    expect(screen.getByTestId('count').textContent).toBe('1');
    expect((screen.getByTestId('disclosure') as HTMLDetailsElement).open).toBe(true);
  });

  it('stays wide while a dialog open at the crossing is still open (legacy 483)', async () => {
    let narrow = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return narrow;
        },
        media: '',
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.add(listener),
        removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.delete(listener),
      })),
    );
    function Page() {
      const [editing, setEditing] = useState(true);
      return (
        <>
          <MasterDetail
            list={<div>list</div>}
            detail={<div data-testid="the-detail">detail</div>}
            open={true}
            onClose={vi.fn()}
            sheetTitle="Detail"
            detailTestId="md-detail"
          />
          <Dialog open={editing} onOpenChange={setEditing}>
            <DialogContent data-testid="edit-dialog">
              <DialogTitle>Edit</DialogTitle>
              <input data-testid="edit-input" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Page />);
    const input = await screen.findByTestId('edit-input');
    input.focus();
    act(() => {
      narrow = true;
      for (const listener of listeners) listener({ matches: true });
    });
    // No sheet over the dialog: the layout stays wide, and the dialog keeps its focus.
    expect(screen.getByTestId('md-detail').className).toContain('md-detail-pane');
    expect(screen.queryAllByRole('dialog')).toHaveLength(1);
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(screen.getByTestId('edit-dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('edit-dialog')).toBeNull());
    // Once the dialog is gone the detail opens in the sheet.
    const sheet = await screen.findByTestId('md-detail');
    expect(sheet.getAttribute('role')).toBe('dialog');
    expect(screen.getByTestId('the-detail')).toBeTruthy();
  });

  it('closes an anchored confirmation open at the crossing, then opens the sheet (legacy 483)', async () => {
    let narrow = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return narrow;
        },
        media: '',
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.add(listener),
        removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.delete(listener),
      })),
    );
    function Detail() {
      const [confirming, setConfirming] = useState(true);
      return (
        <PopoverPrimitive.Root open={confirming} onOpenChange={setConfirming}>
          <PopoverPrimitive.Anchor asChild>
            <button type="button">Discard</button>
          </PopoverPrimitive.Anchor>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content data-testid="confirm">
              <input data-testid="reason" />
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      );
    }
    render(
      <MasterDetail
        list={<div>list</div>}
        detail={<Detail />}
        open={true}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    const reason = (await screen.findByTestId('reason')) as HTMLInputElement;
    reason.focus();
    fireEvent.change(reason, { target: { value: 'half a reason' } });
    act(() => {
      narrow = true;
      for (const listener of listeners) listener({ matches: true });
    });
    // The layout change moves its anchor and it is not placed again (#767 P3-3): it closes, and
    // the detail opens in the sheet rather than over it.
    await waitFor(() => expect(screen.queryByTestId('confirm')).toBeNull());
    const sheet = await screen.findByTestId('md-detail');
    await waitFor(() => expect(sheet.getAttribute('role')).toBe('dialog'));
  });

  it('on a window too narrow for the wide layout, closes an anchored confirmation and opens the sheet (#767 P3-2)', async () => {
    vi.stubGlobal('innerWidth', 390);
    let narrow = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return narrow;
        },
        media: '',
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.add(listener),
        removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) =>
          listeners.delete(listener),
      })),
    );
    function Detail() {
      const [confirming, setConfirming] = useState(true);
      return (
        <PopoverPrimitive.Root open={confirming} onOpenChange={setConfirming}>
          <PopoverPrimitive.Anchor asChild>
            <button type="button">Discard</button>
          </PopoverPrimitive.Anchor>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content data-testid="confirm">
              <input data-testid="reason" />
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      );
    }
    render(
      <MasterDetail
        list={<div>list</div>}
        detail={<Detail />}
        open={true}
        onClose={vi.fn()}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />,
    );
    (await screen.findByTestId('reason')).focus();
    act(() => {
      narrow = true;
      for (const listener of listeners) listener({ matches: true });
    });
    // No 2px-wide detail pane holding an anchor off the screen: the confirmation closes, and the
    // detail opens in the sheet.
    await waitFor(() => expect(screen.queryByTestId('confirm')).toBeNull());
    const sheet = await screen.findByTestId('md-detail');
    await waitFor(() => expect(sheet.getAttribute('role')).toBe('dialog'));
  });
});

describe('kit/MasterDetail: the first row opens by itself on a desktop', () => {
  function Page({
    rows,
    start,
    filter,
    onSelect,
  }: {
    readonly rows: readonly string[];
    readonly start?: string;
    readonly filter?: { readonly key: string; readonly answered: boolean };
    readonly onSelect: (id: string | null, options?: { readonly replace?: boolean }) => void;
  }) {
    const [selected, setSelected] = useState<string | undefined>(start);
    return (
      <MasterDetail
        filters={<input aria-label="filter" />}
        autoSelect={{
          firstId: rows[0],
          selectedId: selected,
          select: (id, options) => {
            onSelect(id, options);
            setSelected(id ?? undefined);
          },
          filter,
        }}
        list={
          <div data-testid="the-list">
            {rows.map((row) => (
              <button key={row} type="button" onClick={() => setSelected(row)}>
                {`row ${row}`}
              </button>
            ))}
          </div>
        }
        detail={<button type="button">{selected ?? 'none'}</button>}
        open={selected !== undefined}
        onClose={() => setSelected(undefined)}
        sheetTitle="Detail"
        detailTestId="md-detail"
      />
    );
  }

  it('selects the first row with `replace` once there is one, and leaves focus alone', () => {
    mockMatchMedia(false);
    const onSelect = vi.fn();
    const { rerender } = render(<Page rows={[]} onSelect={onSelect} />);
    expect(onSelect).not.toHaveBeenCalled();
    const filter = screen.getByLabelText('filter');
    filter.focus();
    rerender(<Page rows={['a', 'b']} onSelect={onSelect} />);
    expect(onSelect.mock.calls).toEqual([['a', { replace: true }]]);
    expect(screen.getByTestId('md-detail').textContent).toBe('a');
    expect(document.activeElement).toBe(filter);
    // Rows changing under it (a reload, a filter) do not move the selection.
    rerender(<Page rows={['b']} onSelect={onSelect} />);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('opens it in the commit that shows the list, so no click on another row comes before it', () => {
    mockMatchMedia(false);
    const onSelect = vi.fn();
    let opened: number | undefined;
    // A parent's layout effect: the last thing to run before the list can be seen and clicked.
    function Shown() {
      useLayoutEffect(() => {
        opened = onSelect.mock.calls.length;
      }, []);
      return <Page rows={['a', 'b']} onSelect={onSelect} />;
    }
    render(<Shown />);
    expect(opened).toBe(1);
  });

  it('leaves the address alone once the reader has gone elsewhere, until the page follows', () => {
    mockMatchMedia(false);
    const onSelect = vi.fn();
    const at = (rendered: string, rows: readonly string[]) => (
      <RenderedPathContext.Provider value={rendered}>
        <Page rows={rows} onSelect={onSelect} />
      </RenderedPathContext.Provider>
    );
    window.history.replaceState(null, '', '#/work/tasks?status=open');
    const { rerender } = render(at('#/work/tasks', []));
    // A link was clicked: the address has moved, the page is still the old one, and only now does
    // its list arrive.
    window.history.replaceState(null, '', '#/work/today');
    rerender(at('#/work/tasks', ['a', 'b']));
    expect(onSelect).not.toHaveBeenCalled();
    // They came back before the page left: it is theirs to fill again.
    window.history.replaceState(null, '', '#/work/tasks/');
    rerender(at('#/work/tasks/', ['a', 'b']));
    expect(onSelect.mock.calls).toEqual([['a', { replace: true }]]);
    window.history.replaceState(null, '', '#');
  });

  it('keeps the row the address names', () => {
    mockMatchMedia(false);
    const onSelect = vi.fn();
    render(<Page rows={['a', 'b']} start="b" onSelect={onSelect} />);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId('md-detail').textContent).toBe('b');
  });

  it('opens nothing in the narrow layout', () => {
    mockMatchMedia(true);
    const onSelect = vi.fn();
    render(<Page rows={['a', 'b']} onSelect={onSelect} />);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByTestId('md-detail')).toBeNull();
  });

  it('narrowing the window lets go of a row that opened by itself, not of one in use', () => {
    let listener: ((event: { readonly matches: boolean }) => void) | undefined;
    const query = {
      matches: false,
      media: '',
      addEventListener: vi.fn((_: string, next: typeof listener) => {
        listener = next;
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => query),
    );
    const cross = (narrow: boolean) =>
      act(() => {
        query.matches = narrow;
        listener?.({ matches: narrow });
      });
    const onSelect = vi.fn();
    render(<Page rows={['a']} onSelect={onSelect} />);
    cross(true);
    expect(onSelect).toHaveBeenLastCalledWith(null, { replace: true });
    expect(screen.queryByTestId('md-detail')).toBeNull();
    cross(false);
    expect(onSelect).toHaveBeenLastCalledWith('a', { replace: true });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'a' }));
    cross(true);
    expect(onSelect).toHaveBeenLastCalledWith('a', { replace: true });
    expect(screen.getByTestId('md-detail').textContent).toContain('a');
  });

  describe('when the reader filters the list', () => {
    const answered = (key: string) => ({ key, answered: true });

    it('a row that opened by itself gives way to the new first row, or to none', () => {
      mockMatchMedia(false);
      const onSelect = vi.fn();
      const { rerender } = render(
        <Page rows={['a', 'b']} filter={answered('')} onSelect={onSelect} />,
      );
      rerender(<Page rows={['b']} filter={answered('b')} onSelect={onSelect} />);
      expect(onSelect).toHaveBeenLastCalledWith('b', { replace: true });
      rerender(<Page rows={[]} filter={answered('z')} onSelect={onSelect} />);
      expect(onSelect).toHaveBeenLastCalledWith(null, { replace: true });
      rerender(<Page rows={['a', 'b']} filter={answered('')} onSelect={onSelect} />);
      expect(onSelect).toHaveBeenLastCalledWith('a', { replace: true });
    });

    it('waits for the rows that answer the filter', () => {
      mockMatchMedia(false);
      const onSelect = vi.fn();
      const { rerender } = render(
        <Page rows={['a', 'b']} filter={answered('')} onSelect={onSelect} />,
      );
      const reading = { key: 'c', answered: false };
      rerender(<Page rows={['a', 'b']} filter={reading} onSelect={onSelect} />);
      rerender(<Page rows={[]} filter={reading} onSelect={onSelect} />);
      expect(onSelect).toHaveBeenCalledTimes(1);
      rerender(<Page rows={['c']} filter={answered('c')} onSelect={onSelect} />);
      expect(onSelect.mock.calls.at(-1)).toEqual(['c', { replace: true }]);
      expect(onSelect).toHaveBeenCalledTimes(2);
    });

    it('a push that takes the open row off the list does not put another in its place', () => {
      mockMatchMedia(false);
      const onSelect = vi.fn();
      const { rerender } = render(
        <Page rows={['a', 'b']} filter={answered('')} onSelect={onSelect} />,
      );
      rerender(<Page rows={['b']} filter={{ key: '', answered: false }} onSelect={onSelect} />);
      rerender(<Page rows={['b']} filter={answered('')} onSelect={onSelect} />);
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('md-detail').textContent).toBe('a');
    });

    it('a row the reader clicked, or whose detail they used, stays', () => {
      mockMatchMedia(false);
      for (const use of [
        () => fireEvent.click(screen.getByRole('button', { name: 'row a' })),
        () => fireEvent.pointerDown(screen.getByRole('button', { name: 'a' })),
      ]) {
        const onSelect = vi.fn();
        const { rerender, unmount } = render(
          <Page rows={['a', 'b']} filter={answered('')} onSelect={onSelect} />,
        );
        use();
        rerender(<Page rows={['b']} filter={answered('b')} onSelect={onSelect} />);
        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('md-detail').textContent).toBe('a');
        unmount();
      }
    });
  });
});
