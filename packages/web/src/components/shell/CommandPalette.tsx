import { type KeyboardEvent, useEffect, useId, useMemo, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../kit/dialog.js';
import { Icon, type IconName } from '../kit/icon.js';

export interface PaletteItem {
  readonly id: string;
  readonly label: string;
  /** One short line after the label: the group a page is in, a workspace's role. */
  readonly detail?: string;
  readonly icon: IconName;
  /** Other words it is found by (the other language's name). */
  readonly keywords?: string;
  /** A key cap shown at the right (「N」, 「?」). */
  readonly shortcut?: string;
  /** The page or workspace the reader is on: marked, still listed. */
  readonly current?: boolean;
  readonly run: () => void;
}

export interface PaletteSection {
  readonly id: 'actions' | 'pages' | 'workspaces' | 'chats';
  readonly title: string;
  readonly items: readonly PaletteItem[];
}

export type PaletteScope = 'all' | 'workspaces';

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly sections: readonly PaletteSection[];
  /** `'workspaces'` lists only the workspaces (切换工作区…); Backspace in an empty box widens it. */
  readonly scope: PaletteScope;
  readonly onScopeChange: (scope: PaletteScope) => void;
}

function matches(item: PaletteItem, query: string): boolean {
  if (query === '') return true;
  const haystack = `${item.label} ${item.detail ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

/**
 * components/shell/CommandPalette (console redesign batch 1b, the shell board's 搜索 ⌘K): one box
 * to go anywhere the reader can go and do the shell's actions — pages (only those the route table
 * lets them open, D9), 新对话, 切换工作区…, language, 快捷键, their workspaces and recent chats.
 *
 * A combobox over a listbox (WAI-ARIA 1.2): focus stays in the box, ↑↓ move the active option
 * (`aria-activedescendant`), Enter runs it, Esc closes and focus returns where it was.
 */
export function CommandPalette({
  open,
  onOpenChange,
  sections,
  scope,
  onScopeChange,
}: CommandPaletteProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();

  // A fresh box each time it opens, or when the scope changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on open and on a scope change only
  useEffect(() => {
    setQuery('');
    setActive(0);
  }, [open, scope]);

  const visible = useMemo(
    () =>
      sections
        .filter((section) => scope === 'all' || section.id === 'workspaces')
        .map((section) => ({
          ...section,
          items: section.items.filter((item) => matches(item, query.trim())),
        }))
        .filter((section) => section.items.length > 0),
    [sections, scope, query],
  );
  const flat = useMemo(() => visible.flatMap((section) => section.items), [visible]);
  const activeIndex = flat.length === 0 ? -1 : Math.min(active, flat.length - 1);
  const optionId = (index: number) => `${listId}-option-${index}`;

  useEffect(() => {
    if (activeIndex < 0) return;
    const option = document.getElementById(`${listId}-option-${activeIndex}`);
    if (option && typeof option.scrollIntoView === 'function') {
      option.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, listId]);

  function run(item: PaletteItem): void {
    onOpenChange(false);
    item.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (flat.length > 0) setActive((activeIndex + 1) % flat.length);
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (flat.length > 0) setActive((activeIndex - 1 + flat.length) % flat.length);
        break;
      case 'Home':
        if (flat.length > 0 && query === '') {
          event.preventDefault();
          setActive(0);
        }
        break;
      case 'End':
        if (flat.length > 0 && query === '') {
          event.preventDefault();
          setActive(flat.length - 1);
        }
        break;
      case 'Enter': {
        event.preventDefault();
        const item = flat[activeIndex];
        if (item) run(item);
        break;
      }
      case 'Backspace':
        if (query === '' && scope !== 'all') {
          event.preventDefault();
          onScopeChange('all');
        }
        break;
    }
  }

  const placeholder =
    scope === 'workspaces'
      ? t('搜索工作区', 'Search workspaces')
      : t('搜索页面、操作、工作区与对话', 'Search pages, actions, workspaces and chats');
  let index = -1;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // Near the top, not centred: the list below the box grows and shrinks as the reader types.
        className="command-palette top-[12vh] max-w-xl translate-y-0 overflow-hidden p-0"
        data-testid="command-palette"
      >
        <DialogTitle className="visually-hidden">
          {scope === 'workspaces'
            ? t('切换工作区', 'Switch workspace')
            : t('命令面板', 'Command palette')}
        </DialogTitle>
        <DialogDescription className="visually-hidden">
          {t(
            '输入以筛选，用上下方向键选择，回车打开。',
            'Type to filter, use the arrow keys to choose, press Enter to open.',
          )}
        </DialogDescription>
        <div className="palette-search">
          <Icon name="search" />
          <input
            className="palette-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-label={placeholder}
            placeholder={placeholder}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        {/* A combobox's listbox (WAI-ARIA 1.2): focus stays in the box above and the active option
         *  is named by `aria-activedescendant`, so no option is focusable or has key handlers of
         *  its own — the box's ↑↓ / Enter are the keyboard path, the click is the pointer's. */}
        {/* biome-ignore lint/a11y/useSemanticElements: see above. */}
        {/* biome-ignore lint/a11y/useFocusableInteractive: see above. */}
        <div id={listId} role="listbox" aria-label={placeholder} className="palette-list">
          {visible.map((section) => (
            // biome-ignore lint/a11y/useSemanticElements: a group of options inside the listbox.
            <div key={section.id} role="group" aria-label={section.title} className="palette-group">
              <div className="palette-group-title" aria-hidden="true">
                {section.title}
              </div>
              {section.items.map((item) => {
                index += 1;
                const mine = index;
                return (
                  // biome-ignore lint/a11y/useFocusableInteractive: see the listbox above.
                  // biome-ignore lint/a11y/useKeyWithClickEvents: see the listbox above.
                  <div
                    key={item.id}
                    id={optionId(mine)}
                    // biome-ignore lint/a11y/useSemanticElements: see the listbox above.
                    role="option"
                    aria-selected={mine === activeIndex}
                    className="palette-option"
                    data-testid="palette-option"
                    onMouseMove={() => {
                      if (mine !== activeIndex) setActive(mine);
                    }}
                    onClick={() => run(item)}
                  >
                    <Icon name={item.icon} size="s" className="palette-option-icon" />
                    <span className="palette-option-label">{item.label}</span>
                    {item.detail ? (
                      <span className="palette-option-detail">{item.detail}</span>
                    ) : null}
                    {item.current ? (
                      <span className="palette-option-current">{t('当前', 'Current')}</span>
                    ) : null}
                    {item.shortcut ? <kbd className="kbd">{item.shortcut}</kbd> : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {flat.length === 0 ? (
          <output className="palette-empty">
            {query.trim() === ''
              ? t('这里没有可选的项目', 'Nothing to choose here')
              : t(`没有找到「${query.trim()}」`, `Nothing matches “${query.trim()}”`)}
          </output>
        ) : null}
        <div className="palette-foot" aria-hidden="true">
          <span>
            <kbd className="kbd">↑</kbd>
            <kbd className="kbd">↓</kbd> {t('选择', 'Choose')}
          </span>
          <span>
            <kbd className="kbd">Enter</kbd> {t('打开', 'Open')}
          </span>
          <span>
            <kbd className="kbd">Esc</kbd> {t('关闭', 'Close')}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
