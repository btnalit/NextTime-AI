import { createContext, useContext } from 'react';

/** A workspace the reader can switch to, as every list of them names it. */
export interface ShellWorkspace {
  readonly id: string;
  readonly name: string;
  /** The reader's role there, in words. */
  readonly role: string;
  readonly current: boolean;
}

/**
 * components/shell/shell-actions: what the shell's header and user menu can do, provided by
 * `AppShell` (console redesign batch 1b) — the shell board's four header pieces (workspace, 新对话,
 * 搜索 ⌘K, the bell) and the user menu's 切换工作区… and 快捷键. A piece the reader cannot use is
 * `null` and not rendered (D9).
 */
export interface ShellActions {
  /** Opens the command palette; `'workspaces'` opens it on the workspace list. */
  readonly openPalette: (scope?: 'all' | 'workspaces') => void;
  readonly openShortcuts: () => void;
  /** Starts a new chat and opens it — `null` where the reader cannot (no workspace, the platform
   *  shell). */
  readonly newChat: (() => void) | null;
  readonly creatingChat: boolean;
  /** Whether there is another workspace to switch to. */
  readonly canSwitchWorkspace: boolean;
  /** Switches to one workspace, keeping the page when the role there opens it (batch 1b) —
   *  `null` where there is nothing to switch to. Batch 2: 设置 · 账户's workspace list. */
  readonly switchWorkspace: ((workspaceId: string) => void) | null;
  /** The workspaces `switchWorkspace` takes, the one in scope included, most recent first; empty
   *  where there is nothing to switch to. 设置's pages list them in their header (batch 14d). */
  readonly workspaces: readonly ShellWorkspace[];
  /** Single-key shortcuts (N, ?) are on: the header shows their key caps. */
  readonly singleKeys: boolean;
}

const NONE: ShellActions = {
  openPalette: () => undefined,
  openShortcuts: () => undefined,
  newChat: null,
  creatingChat: false,
  canSwitchWorkspace: false,
  switchWorkspace: null,
  workspaces: [],
  singleKeys: false,
};

const ShellActionsContext = createContext<ShellActions>(NONE);

export const ShellActionsProvider = ShellActionsContext.Provider;

/** The shell's actions — nothing outside `AppShell` (a test rendering the sidebar alone). */
export function useShellActions(): ShellActions {
  return useContext(ShellActionsContext);
}
