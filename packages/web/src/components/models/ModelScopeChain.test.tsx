// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { ModelScopeChain } from './ModelScopeChain.js';

afterEach(cleanup);

function renderChain(platformAdmin: boolean | null) {
  return render(
    <PermissionsProvider>
      <RouteAccessProvider http={undefined} platformAdmin={platformAdmin}>
        <ModelScopeChain />
      </RouteAccessProvider>
    </PermissionsProvider>,
  );
}

/** Console redesign batch 5 (refactor plan §4.5): 模型与配额 draws the chain a model is narrowed
 *  along, and links each layer to where it is set — for a reader who can open it. */
describe('ModelScopeChain (models page, batch 5)', () => {
  it('lists the three layers widest first, marking the two this page shows', () => {
    renderChain(true);
    const chain = screen.getByRole('region', { name: '模型从哪里来' });
    const steps = within(chain).getAllByRole('listitem');
    expect(steps.map((step) => step.getAttribute('data-testid'))).toEqual([
      'model-scope-catalog',
      'model-scope-workspace',
      'model-scope-personal',
    ]);
    expect(steps.filter((step) => step.textContent?.includes('本页')).length).toBe(2);
    expect(screen.getByTestId('model-scope-catalog').textContent).toContain('本页');
    expect(screen.getByTestId('model-scope-workspace').textContent).toContain('本页');
  });

  it('links a platform admin to the two platform pages, and everyone to where they choose', () => {
    renderChain(true);
    expect(screen.getByTestId('model-scope-link-providers').getAttribute('href')).toBe(
      '#/platform/models',
    );
    expect(screen.getByTestId('model-scope-link-workspaces').getAttribute('href')).toBe(
      '#/platform/workspaces',
    );
    expect(screen.getByTestId('model-scope-link-agent').getAttribute('href')).toBe(
      '#/settings/agent',
    );
    expect(screen.getByTestId('model-scope-link-chats').getAttribute('href')).toBe('#/work/chats');
  });

  it('offers no platform link to anyone else (D9), but still says what each layer is', () => {
    renderChain(false);
    expect(screen.queryByTestId('model-scope-link-providers')).toBeNull();
    expect(screen.queryByTestId('model-scope-link-workspaces')).toBeNull();
    // The kernel keeps one list per workspace, written by either role; the later write stands.
    expect(screen.getByTestId('model-scope-workspace').textContent).toContain(
      '平台管理员和所有者都能改，后改的为准',
    );
    expect(screen.getByTestId('model-scope-link-agent')).toBeTruthy();
  });
});
