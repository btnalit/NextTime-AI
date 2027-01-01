import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { WireMembership } from '../../lib/auth-api.js';
import { type ChatSummary, chatTitle, isArchived } from '../../lib/chat-lifecycle.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToast } from '../../lib/errors.js';
import { formatRelative } from '../../lib/format.js';
import { useLang, useT } from '../../lib/i18n.js';
import { roleLabel, workspaceNameWithPurpose } from '../../lib/labels.js';
import { PLATFORM_SHELL_TITLE, SETTINGS_SHELL_TITLE } from '../../lib/nav.js';
import { byRecency } from '../../lib/recent-workspaces.js';
import type { WorkspaceRole } from '../../lib/role.js';
import { type NavSection, hrefs, navigate } from '../../lib/router.js';
import {
  isPaletteKey,
  isSidebarKey,
  loadSingleKeysEnabled,
  modLabel,
  saveSingleKeysEnabled,
  singleKeyAction,
} from '../../lib/shortcuts.js';
import { THEME_PREFERENCES, type ThemePreference, useThemePreference } from '../../lib/theme.js';
import { useToast } from '../kit/toast.js';
import {
  CommandPalette,
  type PaletteItem,
  type PaletteScope,
  type PaletteSection,
} from './CommandPalette.js';
import { ShortcutsDialog } from './ShortcutsDialog.js';
import { visibleNavGroups } from './Sidebar.js';
import type { ShellActions, ShellWorkspace } from './shell-actions.js';

/** How many recent chats the palette lists. */
const PALETTE_CHATS = 5;

export interface ShellCommandsInput {
  readonly http: CapabilityCaller;
  /** `session.ws` — `new_chat` and `list_chats` are chat-group calls. `undefined`: no chats here. */
  readonly chatClient?: CapabilityCaller;
  readonly active: NavSection;
  readonly role: WorkspaceRole;
  readonly authMode: 'apiKey' | 'cookie';
  readonly memberships?: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
  /** The signed-in cookie user (`session.user.id`): whose recent workspaces order 切换工作区. */
  readonly userId?: string;
  readonly onSwitchWorkspace?: (workspaceId: string) => void;
  readonly isAdmin: boolean;
  readonly onPlatform: boolean;
  /** Batch 6 (D8): the sidebar's collapse — `null` where it cannot change (≤1100px, where the
   *  width alone decides between the drawer and the rail). */
  readonly sidebar?: { readonly collapsed: boolean; readonly toggle: () => void } | null;
}

/**
 * components/shell/useShellCommands (console redesign batch 1b): the shell's actions — 新对话, the
 * ⌘K command palette, 切换工作区…, 快捷键 — the keys that reach them (`lib/shortcuts`), and the two
 * overlays they open. `AppShell` provides the actions to the header and user menu
 * (`ShellActionsProvider`) and renders the overlays.
 */
export function useShellCommands(input: ShellCommandsInput): {
  readonly actions: ShellActions;
  readonly overlays: JSX.Element;
} {
  const {
    http,
    chatClient,
    active,
    role,
    authMode,
    memberships,
    selectedWorkspaceId,
    userId,
    onSwitchWorkspace,
    isAdmin,
    onPlatform,
    sidebar = null,
  } = input;
  const t = useT();
  const { lang, setLang } = useLang();
  const [theme, setTheme] = useThemePreference();
  const toast = useToast();
  const can = useRoleCan(http);

  const [palette, setPalette] = useState<{ open: boolean; scope: PaletteScope }>({
    open: false,
    scope: 'all',
  });
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [singleKeys, setSingleKeys] = useState(loadSingleKeysEnabled);
  const [creatingChat, setCreatingChat] = useState(false);

  const hasWorkspace = authMode === 'apiKey' || selectedWorkspaceId != null;
  const canChat = chatClient !== undefined && hasWorkspace && can('new_chat') !== false;
  const switchable =
    authMode === 'cookie' && onSwitchWorkspace !== undefined && (memberships?.length ?? 0) > 1;

  const creating = useRef(false);
  const startChat = useCallback(async () => {
    if (chatClient === undefined || creating.current) return;
    creating.current = true;
    setCreatingChat(true);
    try {
      const chat = await chatClient.call<ChatSummary>('new_chat', {});
      navigate(hrefs.chat(chat.id));
    } catch (err) {
      toast.push({
        tone: 'danger',
        title: t('没能开始新对话', 'Could not start a new chat'),
        ...errorToast(err, t),
      });
    } finally {
      creating.current = false;
      setCreatingChat(false);
    }
  }, [chatClient, toast, t]);
  const newChat = canChat ? () => void startChat() : null;

  const openPalette = useCallback((scope: PaletteScope = 'all') => {
    setPalette({ open: true, scope });
  }, []);
  const changeSingleKeys = useCallback((enabled: boolean) => {
    setSingleKeys(enabled);
    saveSingleKeysEnabled(enabled);
  }, []);

  // Recent chats, read each time the palette opens (a chat started since shows).
  const [chats, setChats] = useState<readonly ChatSummary[]>([]);
  useEffect(() => {
    if (!palette.open || chatClient === undefined || !hasWorkspace) return;
    let live = true;
    chatClient
      .call<{ items: readonly ChatSummary[] }>('list_chats', {})
      .then((page) => {
        if (!live) return;
        setChats(
          [...page.items]
            .filter((chat) => !isArchived(chat))
            .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
            .slice(0, PALETTE_CHATS),
        );
      })
      // The palette works without them: the section is left out.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [palette.open, chatClient, hasWorkspace]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `byRecency` reads browser storage, which a switch or another tab changes — read again on each page and each time the palette opens
  const workspaces = useMemo(
    (): ShellWorkspace[] =>
      switchable
        ? (userId === undefined
            ? (memberships ?? [])
            : byRecency(userId, memberships ?? [], (m) => m.workspaceId)
          ).map((membership) => ({
            id: membership.workspaceId,
            name: workspaceNameWithPurpose(
              membership.workspaceName,
              membership.workspacePurpose,
              t,
            ),
            role: roleLabel(membership.role, t),
            current: membership.workspaceId === selectedWorkspaceId,
          }))
        : [],
    [switchable, userId, memberships, selectedWorkspaceId, t, active, palette.open],
  );
  const sections = useMemo((): PaletteSection[] => {
    const actions: PaletteItem[] = [];
    if (canChat && !onPlatform) {
      actions.push({
        id: 'new-chat',
        label: t('新对话', 'New chat'),
        keywords: 'new chat xin duihua',
        icon: 'plus',
        ...(singleKeys ? { shortcut: 'N' } : {}),
        run: () => void startChat(),
      });
    }
    if (switchable) {
      actions.push({
        id: 'switch-workspace',
        label: t('切换工作区…', 'Switch workspace…'),
        keywords: 'switch workspace',
        icon: 'grid',
        run: () => openPalette('workspaces'),
      });
    }
    actions.push({
      id: 'language',
      label: lang === 'en' ? '简体中文' : 'English',
      detail: t('界面语言', 'Interface language'),
      keywords: 'language lang 语言',
      icon: 'sparkle',
      run: () => setLang(lang === 'en' ? 'zh-CN' : 'en'),
    });
    if (sidebar !== null) {
      actions.push({
        id: 'sidebar',
        label: sidebar.collapsed
          ? t('展开侧栏', 'Expand sidebar')
          : t('收起侧栏', 'Collapse sidebar'),
        keywords: 'sidebar collapse expand rail 侧栏 收起 展开',
        icon: 'sidebar',
        shortcut: `${modLabel()} \\`,
        run: sidebar.toggle,
      });
    }
    // Decision D6: the two theme choices the reader is not on, so either is one step away.
    const themeLabels: Record<ThemePreference, string> = {
      dark: t('深色主题', 'Dark theme'),
      light: t('浅色主题', 'Light theme'),
      system: t('主题跟随系统', 'Match system theme'),
    };
    for (const option of THEME_PREFERENCES) {
      if (option === theme) continue;
      actions.push({
        id: `theme-${option}`,
        label: themeLabels[option],
        detail: t('外观', 'Appearance'),
        keywords: 'theme dark light system 主题 深色 浅色 外观',
        icon: 'eye',
        run: () => setTheme(option),
      });
    }
    actions.push({
      id: 'shortcuts',
      label: t('快捷键', 'Keyboard shortcuts'),
      keywords: 'keyboard shortcuts',
      icon: 'keyboard',
      ...(singleKeys ? { shortcut: '?' } : {}),
      run: () => setShortcutsOpen(true),
    });

    const reader = { role, authMode, selectedWorkspaceId, isAdmin };
    const pages: PaletteItem[] = [
      ...(hasWorkspace ? visibleNavGroups('workspace', reader) : []),
      ...(isAdmin ? visibleNavGroups('platform', reader) : []),
      ...visibleNavGroups('settings', reader),
    ].flatMap(({ group, items }) =>
      items.map((item) => ({
        id: `page:${item.section}`,
        label: t(item.label, item.sub),
        detail:
          group.titleZh !== null && group.titleEn !== null
            ? t(group.titleZh, group.titleEn)
            : group.surface === 'platform'
              ? t(PLATFORM_SHELL_TITLE.zh, PLATFORM_SHELL_TITLE.en)
              : group.surface === 'settings'
                ? t(SETTINGS_SHELL_TITLE.zh, SETTINGS_SHELL_TITLE.en)
                : undefined,
        keywords: `${item.label} ${item.sub}`,
        icon: item.icon as PaletteItem['icon'],
        current: item.section === active,
        run: () => navigate(item.href),
      })),
    );

    const workspaceItems: PaletteItem[] = workspaces.map((workspace) => ({
      id: `workspace:${workspace.id}`,
      label: workspace.name,
      detail: workspace.role,
      icon: 'grid' as const,
      current: workspace.current,
      run: () => {
        if (!workspace.current) onSwitchWorkspace?.(workspace.id);
      },
    }));

    const recent: PaletteItem[] = hasWorkspace
      ? chats.map((chat) => ({
          id: `chat:${chat.id}`,
          label: chatTitle(chat, t),
          detail: formatRelative(chat.lastActivityAt, t),
          icon: 'chat' as const,
          run: () => navigate(hrefs.chat(chat.id)),
        }))
      : [];

    return [
      { id: 'actions', title: t('操作', 'Actions'), items: actions },
      { id: 'pages', title: t('页面', 'Pages'), items: pages },
      { id: 'workspaces', title: t('工作区', 'Workspaces'), items: workspaceItems },
      { id: 'chats', title: t('最近对话', 'Recent chats'), items: recent },
    ];
  }, [
    t,
    lang,
    setLang,
    theme,
    setTheme,
    sidebar,
    canChat,
    onPlatform,
    singleKeys,
    switchable,
    startChat,
    openPalette,
    role,
    authMode,
    selectedWorkspaceId,
    isAdmin,
    hasWorkspace,
    active,
    workspaces,
    onSwitchWorkspace,
    chats,
  ]);

  // The keys. Kept in refs so one listener serves the whole session.
  const live = useRef({ palette: false, singleKeys, newChat, toggleSidebar: sidebar?.toggle });
  live.current = {
    palette: palette.open,
    singleKeys,
    newChat: onPlatform ? null : newChat,
    toggleSidebar: sidebar?.toggle,
  };
  useEffect(() => {
    const overlayOpen = () =>
      document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;
    const onKey = (event: KeyboardEvent) => {
      if (isPaletteKey(event)) {
        // Over another dialog it would stack a second modal: that one is closed first.
        if (!live.current.palette && overlayOpen()) return;
        event.preventDefault();
        setPalette((current) => ({ open: !current.open, scope: 'all' }));
        return;
      }
      if (isSidebarKey(event)) {
        const toggle = live.current.toggleSidebar;
        if (toggle === undefined || overlayOpen()) return;
        event.preventDefault();
        toggle();
        return;
      }
      if (!live.current.singleKeys || overlayOpen()) return;
      const action = singleKeyAction(event);
      if (action === 'shortcuts') {
        event.preventDefault();
        setShortcutsOpen(true);
      } else if (action === 'newChat' && live.current.newChat !== null) {
        event.preventDefault();
        live.current.newChat();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const actions: ShellActions = {
    openPalette,
    openShortcuts: () => setShortcutsOpen(true),
    newChat: onPlatform ? null : newChat,
    creatingChat,
    canSwitchWorkspace: switchable,
    switchWorkspace: switchable && onSwitchWorkspace !== undefined ? onSwitchWorkspace : null,
    workspaces,
    singleKeys,
  };
  const overlays = (
    <>
      <CommandPalette
        open={palette.open}
        onOpenChange={(open) => setPalette((current) => ({ ...current, open }))}
        sections={sections}
        scope={palette.scope}
        onScopeChange={(scope) => setPalette({ open: true, scope })}
      />
      <ShortcutsDialog
        sidebarToggle={sidebar !== null}
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        singleKeys={singleKeys}
        onSingleKeysChange={changeSingleKeys}
      />
    </>
  );
  return { actions, overlays };
}
