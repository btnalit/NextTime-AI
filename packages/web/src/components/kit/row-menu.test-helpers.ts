import { fireEvent, screen, within } from '@testing-library/react';

/** Opens the 「⋯」 of the only row menu in `scope` and returns the open menu. */
export function openRowMenu(scope: HTMLElement, menuTestId: string): HTMLElement {
  fireEvent.keyDown(within(scope).getByTestId(menuTestId), { key: 'Enter' });
  return screen.getByRole('menu');
}

/** Opens it and picks one item, as a reader does. */
export function pickRowAction(scope: HTMLElement, menuTestId: string, itemTestId: string): void {
  fireEvent.click(within(openRowMenu(scope, menuTestId)).getByTestId(itemTestId));
}
