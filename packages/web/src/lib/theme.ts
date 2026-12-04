import { useSyncExternalStore } from 'react';

/**
 * lib/theme: the console's colour theme (decision D6, console batch 6). The reader picks 跟随系统,
 * 浅色 or 深色 in 设置 · 外观; the choice is kept in this browser only, like the interface language
 * (`lib/i18n.tsx`).
 *
 * How it reaches the page: `styles/tokens.css` reads `data-theme` on `<html>` — absent means
 * "follow the system" (`prefers-color-scheme`), `light` / `dark` pin one theme. `public/theme-boot.js`
 * sets the attribute from the same storage key before the first paint (a classic script, because
 * the console's CSP forbids inline ones), so a pinned dark theme never flashes light on load; this
 * module keeps it in step afterwards, across tabs too (`storage` events).
 *
 * Every storage access is wrapped: `localStorage` throws in some private windows, and the theme
 * then holds for this page only.
 */

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];

/** Also read by `public/theme-boot.js` — keep the two in step. */
export const THEME_STORAGE_KEY = 'nexttime.theme';

function isPinned(value: string | null): value is 'light' | 'dark' {
  return value === 'light' || value === 'dark';
}

export function loadThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isPinned(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

/** Puts the preference on `<html>`: `data-theme` for a pinned theme, no attribute for the system's. */
export function applyThemePreference(preference: ThemePreference): void {
  const root = document.documentElement;
  if (preference === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', preference);
}

let current: ThemePreference | null = null;
const listeners = new Set<() => void>();

function snapshot(): ThemePreference {
  if (current === null) current = loadThemePreference();
  return current;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
  current = loadThemePreference();
  applyThemePreference(current);
  notify();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

export function setThemePreference(preference: ThemePreference): void {
  current = preference;
  try {
    if (preference === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage refused (a private window): the choice holds for this page only.
  }
  applyThemePreference(preference);
  notify();
}

/** The reader's theme preference and its setter; every subscriber re-renders on a change. */
export function useThemePreference(): readonly [ThemePreference, (next: ThemePreference) => void] {
  const preference = useSyncExternalStore(subscribe, snapshot, () => 'system' as const);
  return [preference, setThemePreference];
}

/** Test seam: forget the cached preference so the next read goes back to storage. */
export function resetThemeForTests(): void {
  current = null;
  document.documentElement.removeAttribute('data-theme');
}
