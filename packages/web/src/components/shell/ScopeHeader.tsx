import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from 'react';
import type { WireMembership } from '../../lib/auth-api.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { roleLabel, workspaceNameWithPurpose } from '../../lib/labels.js';
import { byRecency, loadRecentWorkspaces } from '../../lib/recent-workspaces.js';
import { type WorkspaceRole, inferredRoleLabel } from '../../lib/role.js';
import { sameNameIds } from '../../lib/same-name.js';
import { Icon } from '../kit/icon.js';
import { InfoTip } from '../kit/info-tip.js';
import { Popover, PopoverContent, PopoverTrigger } from '../kit/popover.js';
import { SameNameId } from '../kit/same-name-id.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../kit/tooltip.js';

/** How many workspaces the switcher lists under 「最近」 before the others. */
const RECENT = 5;

/** The square's letter: the first character of the name, whole even when it is a surrogate pair. */
function initialOf(name: string): string {
  return ([...name.trim()][0] ?? '?').toUpperCase();
}

export function roleText(role: WorkspaceRole, t: Translate): string {
  return role.kind === 'known' ? roleLabel(role.role, t) : inferredRoleLabel(role.role, t);
}

/** What a trial workspace is: behind the "!" beside its name, or on top of the switcher where the
 *  name is itself a button (legacy 1143), and on the icon rail's mark. */
export function trialWorkspaceText(t: Translate): string {
  return t(
    '试验工作区：管理员智能体在这里试做，结果要经人审阅、应用管理员提案后才进入正式工作区',
    'Trial workspace: the admin agent tries things here; results reach a regular workspace only once a person reviews and applies an admin proposal',
  );
}

interface ScopeRowProps {
  readonly mark: ReactNode;
  readonly tone: 'workspace' | 'platform' | 'settings';
  readonly name: string;
  readonly caption: ReactNode;
}

/** The two-line identity every shell's header shares: a square, the name, one quiet line. */
function ScopeRow({ mark, tone, name, caption }: ScopeRowProps) {
  return (
    <>
      <span className="scope-mark" data-tone={tone} aria-hidden="true">
        {mark}
      </span>
      <span className="scope-text">
        <span className="scope-name truncate" title={name}>
          {name}
        </span>
        <span className="scope-caption">{caption}</span>
      </span>
    </>
  );
}

/** 平台管理 and 设置: what this shell is, where the workspace console says which workspace. */
export function ShellScope({
  tone,
  name,
  caption,
  testId,
}: {
  readonly tone: 'platform' | 'settings';
  readonly name: string;
  readonly caption: string;
  readonly testId: string;
}) {
  const t = useT();
  return (
    <div className="scope-block" data-testid={testId}>
      <ScopeRow
        tone={tone}
        mark={tone === 'platform' ? t('平', 'P') : <Icon name="settings" size="s" />}
        name={name}
        caption={
          <span className="truncate" title={caption}>
            {caption}
          </span>
        }
      />
    </div>
  );
}

export interface WorkspaceScopeProps {
  readonly workspaceName: string;
  readonly role: WorkspaceRole;
  /** Legacy 596: inside a trial workspace (`admin_trial`) the caption says so. */
  readonly trial: boolean;
  /** Cookie sessions only; with more than one the row is the switcher's button. */
  readonly memberships?: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
  /** The signed-in user — whose recent workspaces come first. */
  readonly userId?: string;
  /** `undefined` where there is nothing to switch to: the row is then plain text. */
  readonly onSwitch?: (workspaceId: string) => void;
  readonly switching: boolean;
  /** The icon rail: the square alone, its name in a tooltip. */
  readonly rail: boolean;
  /** Inside the ≤960px drawer, itself a modal: the popover is modal too, or its list could not be
   *  scrolled (the drawer locks scrolling outside itself). */
  readonly drawer: boolean;
}

/**
 * components/shell/ScopeHeader (design-gap 2026-12-23, batch 7b): the sidebar's first row — the
 * workspace in scope, its name and the reader's role. For someone with several workspaces it opens
 * the switcher: a search box over the workspaces, the recent ones first, each with the role held
 * there and a short id where two share a name.
 */
export function WorkspaceScope({
  workspaceName,
  role,
  trial,
  memberships,
  selectedWorkspaceId,
  userId,
  onSwitch,
  switching,
  rail,
  drawer,
}: WorkspaceScopeProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const roleName = roleText(role, t);
  const row = (
    <ScopeRow
      tone="workspace"
      mark={initialOf(workspaceName)}
      name={workspaceName}
      caption={
        <>
          {trial ? (
            <StatusChip
              machine="workspacePurpose"
              status="admin_trial"
              size="s"
              testId="sidebar-workspace-trial"
            />
          ) : null}
          {/* The raw role stays machine-readable on `data-role` (e2e journey ⑧ keys on it). */}
          <span
            className="truncate"
            data-testid="role-badge"
            data-role={role.kind === 'known' ? role.role : undefined}
            title={
              role.kind === 'known'
                ? t(`角色：${roleName}`, `Role: ${roleName}`)
                : t(
                    `推断的角色：${roleName}（工作区信息还没读到）`,
                    `Inferred role: ${roleName} (workspace details not read yet)`,
                  )
            }
          >
            {roleName}
          </span>
        </>
      }
    />
  );
  if (onSwitch === undefined || memberships === undefined) {
    return (
      <div className="scope-block">
        {row}
        {/* The rail has its own mark for it (`sidebar-rail-trial`). */}
        {trial && !rail ? (
          <InfoTip topic={t('试验工作区', 'Trial workspace')} side="bottom">
            {trialWorkspaceText(t)}
          </InfoTip>
        ) : null}
      </div>
    );
  }
  const name = t(
    `切换工作区：${workspaceName}，${roleName}`,
    `Switch workspace: ${workspaceName}, ${roleName}`,
  );
  const trigger = (
    <PopoverTrigger asChild>
      {/* ux-lint-allow-disabled: a switch is under way; the button is back when it lands. */}
      <button
        type="button"
        className="scope-block scope-switch"
        aria-label={name}
        disabled={switching}
        aria-busy={switching || undefined}
        data-testid="workspace-switcher"
        data-workspace-id={selectedWorkspaceId ?? undefined}
      >
        {row}
        <Icon name="chevron-down" size="s" className="scope-chevron" />
      </button>
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={setOpen} modal={drawer}>
      {rail ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent side="right">{`${workspaceName} · ${roleName}`}</TooltipContent>
        </Tooltip>
      ) : (
        trigger
      )}
      <PopoverContent
        side={rail ? 'right' : 'bottom'}
        align="start"
        sideOffset={rail ? 8 : 4}
        className="workspace-popover"
        aria-label={t('切换工作区', 'Switch workspace')}
        data-testid="workspace-popover"
      >
        {trial ? (
          <p className="workspace-popover-note" data-testid="workspace-popover-trial">
            {trialWorkspaceText(t)}
          </p>
        ) : null}
        <WorkspaceList
          memberships={memberships}
          selectedWorkspaceId={selectedWorkspaceId ?? null}
          userId={userId}
          onPick={(workspaceId) => {
            setOpen(false);
            if (workspaceId !== selectedWorkspaceId) onSwitch(workspaceId);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

interface WorkspaceGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly WireMembership[];
}

/** The popover's body: a combobox over a listbox, as in ⌘K (`CommandPalette`) — focus stays in the
 *  box, ↑↓ move the active option, Enter opens it. */
function WorkspaceList({
  memberships,
  selectedWorkspaceId,
  userId,
  onPick,
}: {
  readonly memberships: readonly WireMembership[];
  readonly selectedWorkspaceId: string | null;
  readonly userId?: string;
  readonly onPick: (workspaceId: string) => void;
}) {
  const t = useT();
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const same = useMemo(
    () =>
      sameNameIds(
        memberships,
        (m) => m.workspaceId,
        (m) => workspaceNameWithPurpose(m.workspaceName, m.workspacePurpose, t),
      ),
    [memberships, t],
  );
  const needle = query.trim().toLowerCase();
  const groups = useMemo((): readonly WorkspaceGroup[] => {
    const all = t('工作区', 'Workspaces');
    if (needle !== '') {
      const found = memberships.filter((m) =>
        `${workspaceNameWithPurpose(m.workspaceName, m.workspacePurpose, t)} ${m.workspaceId}`
          .toLowerCase()
          .includes(needle),
      );
      return found.length > 0 ? [{ id: 'found', title: all, items: found }] : [];
    }
    if (userId === undefined) return [{ id: 'all', title: all, items: memberships }];
    const known = new Set(loadRecentWorkspaces(userId));
    const ordered = byRecency(userId, memberships, (m) => m.workspaceId);
    const recent = ordered.filter((m) => known.has(m.workspaceId)).slice(0, RECENT);
    const others = ordered.filter((m) => !recent.includes(m));
    if (recent.length === 0) return [{ id: 'all', title: all, items: others }];
    return [
      { id: 'recent', title: t('最近', 'Recent'), items: recent },
      { id: 'others', title: t('其他工作区', 'Other workspaces'), items: others },
    ].filter((group) => group.items.length > 0);
  }, [memberships, needle, userId, t]);
  const flat = groups.flatMap((group) => group.items);
  const activeIndex = flat.length === 0 ? -1 : Math.min(active, flat.length - 1);
  const optionId = (index: number) => `${listId}-option-${index}`;

  function moveTo(index: number): void {
    setActive(index);
    document.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || flat.length === 0) return;
    if (event.key === 'ArrowDown') moveTo((activeIndex + 1) % flat.length);
    else if (event.key === 'ArrowUp') moveTo((activeIndex - 1 + flat.length) % flat.length);
    else if (event.key === 'Enter') {
      const picked = flat[activeIndex];
      if (picked !== undefined) onPick(picked.workspaceId);
    } else return;
    event.preventDefault();
  }

  const label = t('搜索工作区', 'Search workspaces');
  let index = -1;
  return (
    <>
      <div className="workspace-search">
        <Icon name="search" size="s" />
        <input
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          aria-label={label}
          placeholder={label}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {/* As in `CommandPalette`: no option is focusable, the box names the active one. */}
      {/* biome-ignore lint/a11y/useSemanticElements: a combobox's listbox (WAI-ARIA 1.2). */}
      {/* biome-ignore lint/a11y/useFocusableInteractive: see above. */}
      <div id={listId} role="listbox" aria-label={label} className="workspace-options">
        {groups.map((group) => (
          // biome-ignore lint/a11y/useSemanticElements: a group of options inside the listbox.
          <div key={group.id} role="group" aria-label={group.title}>
            <div className="workspace-options-title" aria-hidden="true">
              {group.title}
            </div>
            {group.items.map((m) => {
              index += 1;
              const mine = index;
              const current = m.workspaceId === selectedWorkspaceId;
              const name = workspaceNameWithPurpose(m.workspaceName, m.workspacePurpose, t);
              return (
                // biome-ignore lint/a11y/useFocusableInteractive: see the listbox above.
                // biome-ignore lint/a11y/useKeyWithClickEvents: see the listbox above.
                <div
                  key={m.workspaceId}
                  id={optionId(mine)}
                  // biome-ignore lint/a11y/useSemanticElements: see the listbox above.
                  role="option"
                  aria-selected={mine === activeIndex}
                  className="workspace-option"
                  data-testid="workspace-option"
                  data-workspace-id={m.workspaceId}
                  onMouseMove={() => {
                    if (mine !== activeIndex) setActive(mine);
                  }}
                  onClick={() => onPick(m.workspaceId)}
                >
                  <span
                    className="scope-mark"
                    data-tone={current ? 'workspace' : 'other'}
                    aria-hidden="true"
                  >
                    {initialOf(m.workspaceName)}
                  </span>
                  <span className="scope-text">
                    <span className="scope-name scope-name-row" title={name}>
                      <span className="truncate">{name}</span>
                      <SameNameId id={m.workspaceId} same={same} />
                    </span>
                    <span className="scope-caption">
                      {current
                        ? t(`${roleLabel(m.role, t)} · 当前`, `${roleLabel(m.role, t)} · current`)
                        : roleLabel(m.role, t)}
                    </span>
                  </span>
                  {current ? <Icon name="check" size="s" className="scope-chevron" /> : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {flat.length === 0 ? (
        <output className="workspace-none">
          {t(`没有找到「${query.trim()}」`, `Nothing matches “${query.trim()}”`)}
        </output>
      ) : null}
    </>
  );
}
