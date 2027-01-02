import { useEffect, useRef } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { Icon } from '../kit/icon.js';
import { useShellActions } from '../shell/shell-actions.js';

/** The workspace in scope's name — the shell already reads `get_workspace`, so this is its cache.
 *  `null` until it is read. */
export function useWorkspaceName(http: CapabilityCaller): string | null {
  const workspace = useCapability<WorkspaceInfo>(http, 'get_workspace');
  return workspace.state.status === 'ready' ? workspace.state.data.name : null;
}

/** The workspace just picked in the menu below. A switch mounts the page anew, which drops the
 *  focus: the new page's menu button takes it back, once. */
let pickedHere: string | null = null;

/**
 * components/settings/WorkspaceContext (console redesign batch 2, design review P2-7; batch 14d): 我的智能体
 * and 连接 are per workspace while 设置 is the reader's own — so the page header of each names the
 * workspace it is showing. With another one to switch to, the name is a menu of them (the
 * shell's own switch: this page stays open in the workspace picked); with none it is plain text.
 *
 * A menu, not a native select: a select closed on the keyboard switches on a stray ↓, and a switch
 * drops whatever is half typed on the page.
 */
export function WorkspaceContext({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const read = useWorkspaceName(http);
  const { switchWorkspace, workspaces } = useShellActions();
  const current = workspaces.find((workspace) => workspace.current);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (pickedHere === null || pickedHere !== current?.id) return;
    pickedHere = null;
    button.current?.focus();
  }, [current?.id]);
  const name = read ?? current?.name ?? null;
  const caption = t('工作区：', 'Workspace: ');
  if (switchWorkspace === null || workspaces.length < 2) {
    return name === null ? null : (
      <div className="settings-workspace-context" data-testid="settings-workspace-context">
        <span className="settings-workspace-context-name">
          {caption}
          <strong>{name}</strong>
        </span>
      </div>
    );
  }
  return (
    <div className="settings-workspace-context" data-testid="settings-workspace-context">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button ref={button} type="button" className="settings-workspace-switch">
            <span className="settings-workspace-switch-caption">{caption}</span>
            <span className="truncate">{name ?? t('选择', 'Choose')}</span>
            <Icon name="chevron-down" size="s" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="settings-workspace-menu">
          <DropdownMenuRadioGroup
            value={current?.id}
            onValueChange={(id) => {
              if (id === current?.id) return;
              pickedHere = id;
              switchWorkspace(id);
            }}
          >
            {workspaces.map((workspace) => (
              <DropdownMenuRadioItem key={workspace.id} value={workspace.id}>
                <span className="settings-workspace-menu-name">{workspace.name}</span>
                <span className="settings-workspace-menu-role">{workspace.role}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
