import { useCapability } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { useShellActions } from '../shell/shell-actions.js';

/** The workspace in scope's name — the shell already reads `get_workspace`, so this is its cache.
 *  `null` until it is read. */
export function useWorkspaceName(http: CapabilityCaller): string | null {
  const workspace = useCapability<WorkspaceInfo>(http, 'get_workspace');
  return workspace.state.status === 'ready' ? workspace.state.data.name : null;
}

/**
 * components/settings/WorkspaceContext (console redesign batch 2, design review P2-7): 我的智能体
 * and 连接 are per workspace while 设置 is the reader's own — so the page header of each names the
 * workspace it is showing and, when the reader has another, switches it right there (the shell's
 * own switch: this page stays open in the other workspace).
 */
export function WorkspaceContext({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const name = useWorkspaceName(http);
  const { canSwitchWorkspace, openPalette } = useShellActions();
  if (name === null && !canSwitchWorkspace) return null;
  return (
    <div className="settings-workspace-context" data-testid="settings-workspace-context">
      {name !== null ? (
        <span className="settings-workspace-context-name">
          {t('工作区：', 'Workspace: ')}
          <strong>{name}</strong>
        </span>
      ) : null}
      {canSwitchWorkspace ? (
        <Button variant="secondary" onClick={() => openPalette('workspaces')}>
          {t('切换工作区…', 'Switch workspace…')}
        </Button>
      ) : null}
    </div>
  );
}
