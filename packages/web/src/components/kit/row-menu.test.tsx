// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Confirm } from './confirm.js';
import { FirstOfMany } from './first-of-many.js';
import { RowMenu } from './row-menu.js';
import { openRowMenu, pickRowAction } from './row-menu.test-helpers.js';

afterEach(cleanup);

describe('kit/RowMenu', () => {
  it('names its row, and an unavailable action stays in the menu with its reason', () => {
    const onSelect = vi.fn();
    render(
      <RowMenu
        rowName="Acme"
        testId="menu"
        items={[
          { id: 'edit', label: '编辑', onSelect, disabled: true, note: '目录只读', testId: 'edit' },
          { id: 'delete', label: '删除', onSelect, danger: true, testId: 'delete' },
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Acme 的操作' })).toBeTruthy();
    const menu = openRowMenu(document.body, 'menu');
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    const edit = screen.getByTestId('edit');
    expect(edit.getAttribute('aria-disabled')).toBe('true');
    expect(edit.textContent).toContain('目录只读');
    fireEvent.click(edit);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('runs an item with focus already back on 「⋯」, so what it opens returns focus there', async () => {
    let focused: Element | null = null;
    render(
      <RowMenu
        rowName="Acme"
        testId="menu"
        items={[
          {
            id: 'open',
            label: '详情',
            onSelect: () => {
              focused = document.activeElement;
            },
            testId: 'open',
          },
        ]}
      />,
    );
    pickRowAction(document.body, 'menu', 'open');
    await waitFor(() => expect(focused).toBe(screen.getByTestId('menu')));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('an item can open a confirmation anchored on the menu', async () => {
    const onConfirm = vi.fn();
    function Row() {
      const [open, setOpen] = useState(false);
      return (
        <Confirm
          tier="medium"
          open={open}
          onOpenChange={setOpen}
          anchor={
            <RowMenu
              rowName="Acme"
              testId="menu"
              items={[{ id: 'off', label: '停用', onSelect: () => setOpen(true), testId: 'off' }]}
            />
          }
          title="停用供应商"
          confirmLabel="停用"
          onConfirm={onConfirm}
          testId="off-confirm"
        />
      );
    }
    render(<Row />);
    pickRowAction(document.body, 'menu', 'off');
    expect(await screen.findByTestId('off-confirm')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-button'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('kit/FirstOfMany', () => {
  const cell = (items: readonly string[]) => (
    <FirstOfMany
      items={items}
      render={(item) => <b>{item}</b>}
      text={(item) => item}
      moreTestId="more"
    />
  );

  it('shows the first value and 「+N」, which names the rest to a screen reader', () => {
    render(cell(['甲', '乙', '丙']));
    expect(screen.getByText('甲')).toBeTruthy();
    expect(screen.getByTestId('more').textContent).toBe('+2另有 乙、丙');
  });

  it('one value has no 「+N」, none is a dash', () => {
    const { container, rerender } = render(cell(['甲']));
    expect(screen.queryByTestId('more')).toBeNull();
    rerender(cell([]));
    expect(container.textContent).toBe('—');
  });
});
