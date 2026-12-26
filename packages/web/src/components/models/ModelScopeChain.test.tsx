// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { AgentPolicy } from '../../lib/agent-profile.js';
import { ModelScopeChain, type ModelScopeChainProps } from './ModelScopeChain.js';

afterEach(cleanup);

const MODELS = ['a', 'b', 'c'].map((model) => ({ id: `local/${model}`, provider: 'local', model }));

function policy(overrides: Partial<AgentPolicy> = {}): AgentPolicy {
  return {
    workspaceId: 'ws-1',
    allowedModels: [],
    defaultModel: 'local/a',
    memberCanEditProfile: true,
    maxPromptAddendumChars: 500,
    allowedSkills: [],
    allowedGatekeepers: [],
    allowMemberAutoApproveLow: true,
    updatedAt: null,
    updatedBy: null,
    ...overrides,
  };
}

function renderChain(
  props: Partial<ModelScopeChainProps> & { readonly platformAdmin?: boolean } = {},
) {
  const { platformAdmin = false, ...rest } = props;
  return render(
    <PermissionsProvider>
      <RouteAccessProvider http={undefined} platformAdmin={platformAdmin}>
        <ModelScopeChain models={MODELS} policy={policy()} setsWorkspace={false} {...rest} />
      </RouteAccessProvider>
    </PermissionsProvider>,
  );
}

const text = (layer: string) => screen.getByTestId(`model-scope-${layer}`).textContent ?? '';

/** Refactor plan §4.5, redrawn in batch 9b: the layers a model is narrowed along, each with what it
 *  allows now and a link to where it is set, for a reader who can open it. */
describe('ModelScopeChain', () => {
  it('lists the three layers widest first, with what each allows now', () => {
    renderChain({ policy: policy({ allowedModels: ['local/a', 'local/b'] }) });
    const chain = screen.getByRole('region', { name: '模型从哪里来' });
    expect(
      within(chain)
        .getAllByRole('listitem')
        .map((step) => step.getAttribute('data-testid')),
    ).toEqual(['model-scope-catalog', 'model-scope-workspace', 'model-scope-personal']);
    expect(text('catalog')).toContain('3 个模型');
    expect(text('workspace')).toContain(`允许 2 个 · 默认 ${'local/a'}`);
  });

  it('an empty list is no limit, and an allowed model the platform dropped is counted as gone', () => {
    renderChain();
    expect(text('workspace')).toContain('不限制');
    cleanup();
    renderChain({
      policy: policy({ allowedModels: ['local/a', 'local/gone'], defaultModel: null }),
    });
    expect(text('workspace')).toContain('允许 2 个，其中 1 个平台已经没有 · 没设默认模型');
  });

  it('a read that failed says so, and gives no number', () => {
    renderChain({ models: null, policy: null });
    expect(text('catalog')).toContain('没读到');
    expect(text('catalog')).not.toMatch(/\d 个/);
    expect(text('workspace')).toContain('没读到');
    // A list whose catalog was not read is not said to hold models that are gone.
    cleanup();
    renderChain({ models: null, policy: policy({ allowedModels: ['local/a'] }) });
    expect(text('workspace')).toContain('允许 1 个 · ');
  });

  it('marks the layer the reader sets: the owner’s is the workspace, with the way to it', () => {
    renderChain({ setsWorkspace: true });
    expect(screen.getByTestId('model-scope-workspace').dataset.mine).toBe('true');
    expect(screen.getByTestId('model-scope-link-policy').getAttribute('href')).toBe(
      '#/govern/models?tab=agent',
    );
    cleanup();
    renderChain({ setsWorkspace: false });
    expect(screen.getByTestId('model-scope-personal').dataset.mine).toBe('true');
    expect(screen.queryByTestId('model-scope-link-policy')).toBeNull();
    cleanup();
    // Before the role is known, neither.
    renderChain({ setsWorkspace: null });
    expect(document.querySelector('[data-mine]')).toBeNull();
  });

  it('links a platform admin to the two platform pages, and everyone to where they choose', () => {
    renderChain({ platformAdmin: true });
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
    cleanup();
    renderChain();
    expect(screen.queryByTestId('model-scope-link-providers')).toBeNull();
    expect(screen.queryByTestId('model-scope-link-workspaces')).toBeNull();
    expect(screen.getByTestId('model-scope-link-agent')).toBeTruthy();
  });
});
