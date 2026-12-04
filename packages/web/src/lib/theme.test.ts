// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyThemePreference,
  loadThemePreference,
  resetThemeForTests,
  setThemePreference,
} from './theme.js';

afterEach(() => {
  window.localStorage.clear();
  resetThemeForTests();
});

describe('lib/theme (decision D6)', () => {
  it('follows the system unless the stored value pins light or dark', () => {
    expect(loadThemePreference()).toBe('system');
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    expect(loadThemePreference()).toBe('dark');
    window.localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    expect(loadThemePreference()).toBe('system');
  });

  it('pins a theme with data-theme on <html> and removes it for the system', () => {
    applyThemePreference('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    applyThemePreference('system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('still applies the choice when storage refuses it', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage refused');
      },
    });
    try {
      expect(loadThemePreference()).toBe('system');
      setThemePreference('light');
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
    }
  });
});
