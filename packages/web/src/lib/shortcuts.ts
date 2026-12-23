/**
 * lib/shortcuts: the console's keyboard shortcuts (console redesign batch 1b), the one list the
 * shell listens for and the 快捷键 dialog shows.
 *
 * - With a modifier, everywhere: ⌘K / Ctrl+K opens the command palette; ⌘\ / Ctrl+\ collapses
 *   the sidebar to its icon rail and back (batch 6, decision D8).
 * - Single keys, only when focus is not in a field: N starts a new chat, ? lists the shortcuts.
 *   WCAG 2.1.4 (character key shortcuts): the reader can turn the single keys off in the 快捷键
 *   dialog, and the choice is kept in this browser.
 *
 * No shortcut for switching workspace: the shell board's ⌘⇧W closes the browser window in Chrome
 * on every platform, and a page cannot stop that. Switching is in ⌘K and the user menu.
 */

export interface ShortcutKeys {
  readonly key: string;
  readonly mod?: boolean;
  readonly shift?: boolean;
}

/** Whether this browser runs on Apple's platforms, where the modifier is ⌘, not Ctrl. */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** The modifier as the reader's keyboard labels it. */
export function modLabel(): string {
  return isApplePlatform() ? '⌘' : 'Ctrl';
}

/** A field, an editable region or a control that takes typing — a single-key shortcut never fires
 *  there, so typing an 「n」 in a box never opens a chat. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(
      type,
    );
  }
  return target.closest('[role="combobox"], [role="textbox"], [role="searchbox"]') !== null;
}

/** ⌘K / Ctrl+K. */
export function isPaletteKey(event: KeyboardEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'k'
  );
}

export type SingleKeyAction = 'newChat' | 'shortcuts';

/** The single-key shortcut this press is, if any — never with a modifier, never while typing. */
export function singleKeyAction(event: KeyboardEvent): SingleKeyAction | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return null;
  if (event.defaultPrevented || isTypingTarget(event.target)) return null;
  if (event.key === '?') return 'shortcuts';
  if (!event.shiftKey && event.key.toLowerCase() === 'n') return 'newChat';
  return null;
}

const SINGLE_KEYS_STORAGE = 'nexttime.shortcuts.singleKeys';

/** Whether single-key shortcuts are on in this browser — on unless the reader turned them off. */
export function loadSingleKeysEnabled(): boolean {
  try {
    return window.localStorage.getItem(SINGLE_KEYS_STORAGE) !== 'off';
  } catch {
    return true;
  }
}

export function saveSingleKeysEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(SINGLE_KEYS_STORAGE, enabled ? 'on' : 'off');
  } catch {
    // Storage refused (a private window): the choice holds for this page only.
  }
}

/** ⌘\ / Ctrl+\ (batch 6, D8). By the physical key too, for layouts where 「\」 needs AltGr. Never
 *  with Alt: Windows reports AltGr as Ctrl+Alt, so AltGr+ß (German), AltGr+8 (French) — the way
 *  those layouts type a backslash into a field — would collapse the sidebar instead (#1679 review). */
export function isSidebarKey(event: KeyboardEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === '\\' || event.code === 'Backslash')
  );
}

const SIDEBAR_COLLAPSED_STORAGE = 'nexttime.sidebar.collapsed';
const CHAT_LIST_COLLAPSED_STORAGE = 'nexttime.chat-list.collapsed';

function loadCollapsed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function saveCollapsed(key: string, collapsed: boolean): void {
  try {
    if (collapsed) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    // Storage refused (a private window): the pane stays as set for this page only.
  }
}

/** Whether the reader collapsed the sidebar to its icon rail in this browser (D8). */
export function loadSidebarCollapsed(): boolean {
  return loadCollapsed(SIDEBAR_COLLAPSED_STORAGE);
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  saveCollapsed(SIDEBAR_COLLAPSED_STORAGE, collapsed);
}

/** Whether the reader folded the chat list away beside an open chat, in this browser. */
export function loadChatListCollapsed(): boolean {
  return loadCollapsed(CHAT_LIST_COLLAPSED_STORAGE);
}

export function saveChatListCollapsed(collapsed: boolean): void {
  saveCollapsed(CHAT_LIST_COLLAPSED_STORAGE, collapsed);
}
