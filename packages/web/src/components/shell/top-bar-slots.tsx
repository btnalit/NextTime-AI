import { createContext, useContext } from 'react';

/**
 * components/shell/top-bar-slots (batch 13c, docs/console/chat-design-2026-12-24.md §10.4 「窄屏」):
 * where an open page puts its own title and its 「⋯」 in the ≤960px top bar, so that the page needs no
 * second bar under it. `AppShell` provides the two places while that bar is on screen; a page fills
 * them with `createPortal`, and the bar's own title gives way to what is there (shell.css).
 */
export interface TopBarSlots {
  /** After the menu button, in place of the bar's title. */
  readonly title: HTMLElement;
  /** At the bar's right end, after the shell's own buttons. */
  readonly end: HTMLElement;
}

const TopBarSlotsContext = createContext<TopBarSlots | null>(null);

export const TopBarSlotsProvider = TopBarSlotsContext.Provider;

/** `null` where there is no top bar: above 960px, and outside `AppShell`. */
export function useTopBarSlots(): TopBarSlots | null {
  return useContext(TopBarSlotsContext);
}
