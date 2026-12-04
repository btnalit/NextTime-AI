// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  isPaletteKey,
  isSidebarKey,
  isTypingTarget,
  loadSidebarCollapsed,
  loadSingleKeysEnabled,
  saveSidebarCollapsed,
  saveSingleKeysEnabled,
  singleKeyAction,
} from './shortcuts.js';

afterEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
});

function press(init: KeyboardEventInit, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, 'target', { value: target });
  return event;
}

describe('lib/shortcuts', () => {
  it('⌘K and Ctrl+K open the palette; K alone or with Shift does not', () => {
    expect(isPaletteKey(press({ key: 'k', metaKey: true }))).toBe(true);
    expect(isPaletteKey(press({ key: 'K', ctrlKey: true }))).toBe(true);
    expect(isPaletteKey(press({ key: 'k' }))).toBe(false);
    expect(isPaletteKey(press({ key: 'k', ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it('a field takes typing: no single-key shortcut fires there', () => {
    const input = document.createElement('input');
    const checkbox = Object.assign(document.createElement('input'), { type: 'checkbox' });
    const area = document.createElement('textarea');
    const box = document.createElement('div');
    box.setAttribute('role', 'combobox');
    const inside = document.createElement('span');
    box.append(inside);
    document.body.append(input, checkbox, area, box);
    expect(isTypingTarget(input)).toBe(true);
    expect(isTypingTarget(area)).toBe(true);
    expect(isTypingTarget(inside)).toBe(true);
    expect(isTypingTarget(checkbox)).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(singleKeyAction(press({ key: 'n' }, input))).toBeNull();
  });

  it('N starts a chat and ? lists the shortcuts — never with a modifier or mid-composition', () => {
    expect(singleKeyAction(press({ key: 'n' }))).toBe('newChat');
    expect(singleKeyAction(press({ key: 'N', shiftKey: true }))).toBeNull();
    expect(singleKeyAction(press({ key: '?', shiftKey: true }))).toBe('shortcuts');
    expect(singleKeyAction(press({ key: 'n', metaKey: true }))).toBeNull();
    expect(singleKeyAction(press({ key: 'n', isComposing: true }))).toBeNull();
  });

  it('single keys are on until turned off, and the choice is kept', () => {
    expect(loadSingleKeysEnabled()).toBe(true);
    saveSingleKeysEnabled(false);
    expect(loadSingleKeysEnabled()).toBe(false);
    saveSingleKeysEnabled(true);
    expect(loadSingleKeysEnabled()).toBe(true);
  });

  it('D8: ⌘\\ and Ctrl+\\ toggle the sidebar, by the key or by its physical place', () => {
    expect(isSidebarKey(press({ key: '\\', metaKey: true }))).toBe(true);
    expect(isSidebarKey(press({ key: '\\', ctrlKey: true }))).toBe(true);
    expect(isSidebarKey(press({ key: '#', code: 'Backslash', ctrlKey: true }))).toBe(true);
    expect(isSidebarKey(press({ key: '\\' }))).toBe(false);
    expect(isSidebarKey(press({ key: '|', metaKey: true, shiftKey: true }))).toBe(false);
    // AltGr on Windows arrives as Ctrl+Alt: a backslash typed that way stays a backslash.
    expect(isSidebarKey(press({ key: '\\', ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('D8: the sidebar is open until collapsed, and the choice is kept', () => {
    expect(loadSidebarCollapsed()).toBe(false);
    saveSidebarCollapsed(true);
    expect(loadSidebarCollapsed()).toBe(true);
    saveSidebarCollapsed(false);
    expect(loadSidebarCollapsed()).toBe(false);
  });
});
