// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  byRecency,
  clearRecentWorkspaces,
  keepRecentWorkspacesOf,
  loadRecentWorkspaces,
  rememberWorkspace,
} from './recent-workspaces.js';

const KEY = 'nexttime.workspaces.recent';
const stored = () => window.localStorage.getItem(KEY);

afterEach(() => {
  window.localStorage.clear();
});

// Legacy 1024: localStorage outlives a sign-out and is shared by everyone on this browser, so the
// palette's recent workspaces are one user's, and leave with them.
describe('lib/recent-workspaces', () => {
  it('orders a user’s workspaces newest first, the rest in their own order', () => {
    rememberWorkspace('u-ada', 'ws-3');
    rememberWorkspace('u-ada', 'ws-2');
    rememberWorkspace('u-ada', 'ws-3');
    expect(loadRecentWorkspaces('u-ada')).toEqual(['ws-3', 'ws-2']);
    expect(byRecency('u-ada', ['ws-1', 'ws-2', 'ws-3', 'ws-4'], (id) => id)).toEqual([
      'ws-3',
      'ws-2',
      'ws-1',
      'ws-4',
    ]);
  });

  it('keeps the ten newest', () => {
    for (let n = 1; n <= 12; n += 1) rememberWorkspace('u-ada', `ws-${n}`);
    expect(loadRecentWorkspaces('u-ada')).toEqual(
      Array.from({ length: 10 }, (_, i) => `ws-${12 - i}`),
    );
  });

  it('is never another user’s: they read none, and their own replaces it in storage', () => {
    rememberWorkspace('u-ada', 'ws-secret');
    expect(loadRecentWorkspaces('u-bob')).toEqual([]);
    expect(byRecency('u-bob', ['ws-1', 'ws-secret'], (id) => id)).toEqual(['ws-1', 'ws-secret']);
    rememberWorkspace('u-bob', 'ws-1');
    expect(loadRecentWorkspaces('u-bob')).toEqual(['ws-1']);
    expect(loadRecentWorkspaces('u-ada')).toEqual([]);
    expect(stored()).not.toContain('ws-secret');
    expect(stored()).not.toContain('u-ada');
  });

  it('a list stored before it had an owner is nobody’s', () => {
    window.localStorage.setItem(KEY, JSON.stringify(['ws-2', 'ws-1']));
    expect(loadRecentWorkspaces('u-ada')).toEqual([]);
    rememberWorkspace('u-ada', 'ws-1');
    expect(loadRecentWorkspaces('u-ada')).toEqual(['ws-1']);
  });

  it('reads nothing from a malformed entry', () => {
    for (const raw of ['{', 'null', '"u-ada"', '{"user":"u-ada"}', '{"user":7,"workspaces":[]}']) {
      window.localStorage.setItem(KEY, raw);
      expect(loadRecentWorkspaces('u-ada'), raw).toEqual([]);
    }
    window.localStorage.setItem(KEY, JSON.stringify({ user: 'u-ada', workspaces: ['ws-1', 2] }));
    expect(loadRecentWorkspaces('u-ada')).toEqual(['ws-1']);
  });

  it('a sign-out takes it away; a sign-in keeps only that user’s', () => {
    rememberWorkspace('u-ada', 'ws-1');
    keepRecentWorkspacesOf('u-ada');
    expect(loadRecentWorkspaces('u-ada')).toEqual(['ws-1']);
    keepRecentWorkspacesOf('u-bob');
    expect(stored()).toBeNull();

    rememberWorkspace('u-ada', 'ws-1');
    clearRecentWorkspaces();
    expect(stored()).toBeNull();

    window.localStorage.setItem(KEY, JSON.stringify(['ws-2']));
    keepRecentWorkspacesOf('u-ada');
    expect(stored()).toBeNull();
  });

  it('storage refusing it: no error, the memberships’ own order', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage refused');
      },
    });
    try {
      expect(() => rememberWorkspace('u-ada', 'ws-1')).not.toThrow();
      expect(() => clearRecentWorkspaces()).not.toThrow();
      expect(() => keepRecentWorkspacesOf('u-ada')).not.toThrow();
      expect(byRecency('u-ada', ['ws-2', 'ws-1'], (id) => id)).toEqual(['ws-2', 'ws-1']);
    } finally {
      if (original !== undefined) Object.defineProperty(window, 'localStorage', original);
    }
  });
});
