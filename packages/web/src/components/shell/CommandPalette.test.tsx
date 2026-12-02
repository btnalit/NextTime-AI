// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, type PaletteScope, type PaletteSection } from './CommandPalette.js';

afterEach(cleanup);

function sections(runs: Record<string, () => void>): PaletteSection[] {
  const item = (id: string, label: string, extra: object = {}) => ({
    id,
    label,
    icon: 'grid' as const,
    run: runs[id] ?? vi.fn(),
    ...extra,
  });
  return [
    { id: 'actions', title: '操作', items: [item('new-chat', '新对话', { shortcut: 'N' })] },
    {
      id: 'pages',
      title: '页面',
      items: [
        item('page:today', '今天', { current: true }),
        item('page:members', '成员与授权', { detail: '管理', keywords: 'members' }),
      ],
    },
    {
      id: 'workspaces',
      title: '工作区',
      items: [item('ws:a', '运维中心'), item('ws:b', '数据平台')],
    },
  ];
}

function renderPalette(
  runs: Record<string, () => void> = {},
  scope: PaletteScope = 'all',
  onScopeChange = vi.fn(),
) {
  const onOpenChange = vi.fn();
  render(
    <CommandPalette
      open
      onOpenChange={onOpenChange}
      sections={sections(runs)}
      scope={scope}
      onScopeChange={onScopeChange}
    />,
  );
  return { onOpenChange, onScopeChange, box: screen.getByRole('combobox') };
}

const options = () => screen.getAllByRole('option');
const activeOption = (box: HTMLElement) =>
  document.getElementById(box.getAttribute('aria-activedescendant') ?? '');

describe('CommandPalette', () => {
  it('lists every section with its title, the first option active', () => {
    const { box } = renderPalette();
    const groups = within(screen.getByRole('listbox')).getAllByRole('group');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['操作', '页面', '工作区']);
    expect(options()).toHaveLength(5);
    expect(activeOption(box)?.textContent).toContain('新对话');
    expect(options()[1]?.textContent).toContain('当前');
  });

  it('filters by label, detail and keywords, and says when nothing matches', () => {
    const { box } = renderPalette();
    fireEvent.change(box, { target: { value: 'members' } });
    expect(options().map((o) => o.textContent)).toEqual(['成员与授权管理']);
    fireEvent.change(box, { target: { value: '没有这个' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(/没有找到「没有这个」/)).toBeTruthy();
  });

  it('arrow keys move the active option, wrapping, and Enter runs it and closes', () => {
    const run = vi.fn();
    const { box, onOpenChange } = renderPalette({ 'ws:b': run });
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(activeOption(box)?.textContent).toContain('数据平台');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(activeOption(box)?.textContent).toContain('新对话');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a click runs an option', () => {
    const run = vi.fn();
    renderPalette({ 'page:members': run });
    fireEvent.click(screen.getByRole('option', { name: /成员与授权/ }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('the workspace scope lists only workspaces; Backspace in the empty box widens it', () => {
    const { box, onScopeChange } = renderPalette({}, 'workspaces');
    expect(options().map((o) => o.textContent)).toEqual(['运维中心', '数据平台']);
    expect(box.getAttribute('placeholder')).toBe('搜索工作区');
    fireEvent.keyDown(box, { key: 'Backspace' });
    expect(onScopeChange).toHaveBeenCalledWith('all');
  });
});
