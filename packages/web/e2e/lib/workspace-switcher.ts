import { type Locator, type Page, expect } from '@playwright/test';

/**
 * e2e/lib/workspace-switcher — the one place a spec reaches the sidebar header's workspace switcher
 * (`components/shell/ScopeHeader.tsx`): a button that names the workspace in scope and opens a list
 * of the person's workspaces, each with their role there. Shown only to someone with more than one.
 */
export function workspaceSwitcher(page: Page): Locator {
  return page.getByTestId('workspace-switcher');
}

/** The opened list's rows, as the options a person picks from. */
export function workspaceOptions(page: Page): Locator {
  return page.getByRole('listbox', { name: '搜索工作区' }).getByRole('option');
}

/** Opens the list and returns the one workspace whose name or role contains `text`. */
export async function openWorkspaceOption(page: Page, text: string): Promise<Locator> {
  await workspaceSwitcher(page).click();
  const option = workspaceOptions(page).filter({ hasText: text });
  await expect(option).toHaveCount(1);
  return option;
}

/** The page is in `workspaceId`, and no switch is under way: the button names the published
 *  session's workspace and stays disabled until the switch, its own navigation included, is done. */
export async function expectWorkspace(page: Page, workspaceId: string): Promise<void> {
  await expect(workspaceSwitcher(page)).toHaveAttribute('data-workspace-id', workspaceId, {
    timeout: 15_000,
  });
  await expect(workspaceSwitcher(page)).toBeEnabled();
}

/** Switches to the one workspace whose name or role contains `text`; returns its id. */
export async function switchWorkspace(page: Page, text: string): Promise<string> {
  const option = await openWorkspaceOption(page, text);
  const workspaceId = (await option.getAttribute('data-workspace-id')) ?? '';
  expect(workspaceId).not.toBe('');
  await option.click();
  await expectWorkspace(page, workspaceId);
  return workspaceId;
}
