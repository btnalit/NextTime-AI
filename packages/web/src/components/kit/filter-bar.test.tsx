// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FilterBar,
  FilterCheckbox,
  FilterField,
  FilterSearch,
  FilterSelect,
} from './filter-bar.js';

afterEach(cleanup);

function Bar({ onSubmit }: { readonly onSubmit?: () => void }) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(false);
  const changed = query !== '' || status !== '' || mine;
  return (
    <FilterBar
      testId="bar"
      onSubmit={onSubmit}
      onReset={
        changed
          ? () => {
              setQuery('');
              setStatus('');
              setMine(false);
            }
          : undefined
      }
      count="3 条"
    >
      <FilterSearch label="搜索" value={query} onChange={setQuery} placeholder="名称" />
      <FilterSelect label="状态" value={status} onChange={setStatus}>
        <option value="">全部</option>
        <option value="on">启用</option>
      </FilterSelect>
      <FilterField id="actor" label="操作者">
        <input id="actor" />
      </FilterField>
      <FilterCheckbox label="只看我的" checked={mine} onChange={setMine} />
    </FilterBar>
  );
}

describe('kit/FilterBar', () => {
  it('every control is named by its label, the search box without showing one', () => {
    render(<Bar />);
    expect(screen.getByRole('searchbox', { name: '搜索' })).toBeTruthy();
    expect(screen.getByText('搜索').className).toBe('visually-hidden');
    expect(screen.getByRole('combobox', { name: '状态' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '操作者' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '只看我的' })).toBeTruthy();
  });

  it('重置 shows only while a filter is set, clears all, and hands focus to the first control', () => {
    render(<Bar />);
    expect(screen.queryByRole('button', { name: '重置' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'on' } });
    fireEvent.click(screen.getByRole('checkbox'));
    const reset = screen.getByRole('button', { name: '重置' });
    reset.focus();
    fireEvent.click(reset);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('button', { name: '重置' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('searchbox'));
  });

  it('says how many rows are left, politely', () => {
    render(<Bar />);
    expect(screen.getByText('3 条').getAttribute('aria-live')).toBe('polite');
  });

  it('Enter runs onSubmit and never reloads the page', () => {
    const onSubmit = vi.fn();
    render(<Bar onSubmit={onSubmit} />);
    // `false`: the default action, which would load the page anew, was prevented.
    expect(fireEvent.submit(screen.getByTestId('bar'))).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
