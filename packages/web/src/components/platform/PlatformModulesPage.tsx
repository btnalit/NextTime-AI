import type { ModuleWire, PlatformSettingsWire } from '@nexttime/shared';
import { useState } from 'react';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { PageHeader } from '../kit/page-header.js';
import { Button } from '../ui/Button.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { useToast } from '../ui/Toast.js';
import { ExtraPacksSection } from './ExtraPacksSection.js';
import { PlatformError } from './PlatformError.js';

export interface PlatformModulesPageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/platform/PlatformModulesPage: 模块 Modules (`/platform/modules`, docs/platform-
 * admin-design.md §6.4 "模块设计" — P-B2b). `list_modules`: every module this deployment ships
 * (packs with one ontology component), its full version list (notes / breaking), and how many workspaces
 * have it installed / are behind the latest version. `set_default_modules`: which of them
 * `create_workspace` installs (each at v1) into every new workspace — a per-row checkbox that
 * saves immediately, never a form with its own submit button.
 *
 * Installing/upgrading a module *into* a workspace is not here — design §6.4 "平台页只展示与配置...
 * 跳到工作区能力目录": that action needs a Principal (P-B2 决定 ①, owner-only), which the platform
 * plane does not have. This page only counts and configures; `components/catalog/PacksTab.tsx`
 * (the owner's 能力包 page, S11 P1-C — a module is a pack with one ontology part) is where
 * a workspace actually installs one.
 *
 * S11 AA5d-3: below the modules, the packs this deployment adds (`ExtraPacksSection`) — never
 * modules, so never in the table above.
 */
export function PlatformModulesPage({ http }: PlatformModulesPageProps) {
  const t = useT();
  const toast = useToast();
  const modules = useCapabilityList<ModuleWire>(http, 'list_modules', {});
  const settings = useCapability<PlatformSettingsWire>(http, 'get_platform_settings');
  const [defaultModules, setDefaultModules] = useState<readonly string[] | null>(null);
  const [savingDefault, setSavingDefault] = useState<string | null>(null);
  const [defaultError, setDefaultError] = useState<unknown | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const rows = modules.state.status === 'ready' ? modules.state.data.items : [];
  const effectiveDefaults =
    defaultModules ?? (settings.state.status === 'ready' ? settings.state.data.defaultModules : []);

  // ui-audit PM1 ("复选框行内立即写入，无标签"): the checkbox already had a machine-usable
  // accessible name; what it lacked was any acknowledgement of the write it just made — toggling
  // it flipped a platform-wide default (every future `create_workspace`) with nothing on screen
  // to say so or to undo it. Save is still immediate (no separate confirm step: this is a default,
  // not a destructive action, and reverting is one click away) — now surfaced as a toast with an
  // 撤销 Undo action.
  //
  // `applyDefaults` takes the *target* list explicitly rather than re-deriving "add or remove
  // `name`" from `effectiveDefaults` at call time — the undo button's `onClick` closes over
  // whatever `effectiveDefaults` was at the moment the toast was created (a stale value once a
  // later render has already flipped it), so recomputing the toggle direction from it there would
  // silently redo the same change instead of reverting it. Passing `previous` (captured once, by
  // `toggleDefault`, before its own write) sidesteps that entirely.
  async function applyDefaults(
    next: readonly string[],
    toastFor: { readonly name: string; readonly adding: boolean; readonly undo: () => void } | null,
  ): Promise<void> {
    if (savingDefault) return;
    setSavingDefault(toastFor?.name ?? '');
    setDefaultError(null);
    try {
      const updated = await http.call<PlatformSettingsWire>('set_default_modules', {
        defaultModules: next,
      });
      setDefaultModules(updated.defaultModules);
      settings.mutate(() => updated);
      if (toastFor) {
        toast.push({
          tone: 'ok',
          title: toastFor.adding
            ? t(`已加入默认模块：${toastFor.name}`, `Added to default modules: ${toastFor.name}`)
            : t(
                `已移出默认模块：${toastFor.name}`,
                `Removed from default modules: ${toastFor.name}`,
              ),
          description: t(
            '新建工作区起生效，不影响既有工作区。',
            'Takes effect for new workspaces only — existing workspaces are unaffected.',
          ),
          action: { label: t('撤销', 'Undo'), onClick: toastFor.undo },
          key: `default-module:${toastFor.name}`,
        });
      }
    } catch (err) {
      setDefaultError(err);
    } finally {
      setSavingDefault(null);
    }
  }

  function toggleDefault(name: string): void {
    if (savingDefault) return;
    const previous = effectiveDefaults;
    const adding = !previous.includes(name);
    const next = adding ? [...previous, name] : previous.filter((m) => m !== name);
    void applyDefaults(next, {
      name,
      adding,
      undo: () => void applyDefaults(previous, null),
    });
  }

  return (
    <div className="page" data-testid="platform-modules-page">
      <PageHeader
        title={t('模块', 'Modules')}
        description={t(
          '模块是只含对象类型的能力包；这里定新工作区默认装哪些。',
          'A module is a pack that holds object types only; choose here which ones new workspaces start with.',
        )}
        more={t(
          '随镜像发布的版本化领域包——本部署带哪些模块、装到了几个工作区、哪些工作区有新版可用，以及新建工作区默认安装哪些。模块是只含一个本体的能力包，工作区所有者在「能力包」里安装和升级。',
          "Versioned domain packs shipped with this deployment: what's available, how many workspaces have each installed, and which install by default into a new workspace. A module is a pack with one ontology; workspace owners install and upgrade it under Packs.",
        )}
        breadcrumb={breadcrumbFor('platformModules', t)}
      />

      <PlatformError
        error={defaultError}
        title={t('无法设置默认模块', 'Could not set the default modules')}
        testId="modules-default-error"
      />

      {modules.state.status === 'loading' ? (
        <SkeletonRows
          count={3}
          label={t('正在加载模块…', 'Loading modules')}
          testId="modules-loading"
        />
      ) : modules.state.status === 'error' ? (
        <ErrorBanner
          error={modules.state.error}
          title={t('无法加载模块索引', 'Could not load the module index')}
          onRetry={() => void modules.reload()}
          testId="modules-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="grid"
          title={t('这个部署没有模块', 'No modules in this deployment')}
          testId="modules-empty"
        />
      ) : (
        <DataTable
          columns={moduleColumns(
            {
              defaults: effectiveDefaults,
              saving: savingDefault !== null,
              ready: settings.state.status === 'ready',
              onToggle: toggleDefault,
            },
            t,
          )}
          rowActions={(module) => (
            <Button
              variant="ghost"
              size="s"
              onClick={() =>
                setExpanded((current) => (current === module.name ? null : module.name))
              }
              aria-expanded={expanded === module.name}
              aria-label={t(`${module.name} 的版本`, `Versions of ${module.name}`)}
              data-testid={`module-expand-${module.name}`}
            >
              {expanded === module.name ? t('收起', 'Collapse') : t('版本', 'Versions')}
            </Button>
          )}
          rowDetail={(module) =>
            expanded === module.name ? <ModuleVersions module={module} /> : null
          }
          data={rows}
          getRowId={(module) => module.name}
          ariaLabel={t('模块', 'Modules')}
          testId="modules-table"
          rowTestId={(module) => `module-row-${module.name}`}
        />
      )}

      <ExtraPacksSection http={http} />
    </div>
  );
}

function moduleColumns(
  install: {
    readonly defaults: readonly string[];
    /** The defaults are not read yet, or a change to them is being saved. */
    /** A toggle meanwhile does nothing (`toggleDefault`); the box is not `disabled` for it, which
     *  would drop the focus of whoever pressed Space on it. */
    readonly saving: boolean;
    readonly ready: boolean;
    readonly onToggle: (name: string) => void;
  },
  t: Translate,
): readonly DataTableColumn<ModuleWire>[] {
  return [
    {
      id: 'name',
      header: t('名称', 'Name'),
      priority: 'primary',
      cell: (module) => <span className="mono">{module.name}</span>,
    },
    {
      id: 'latest',
      header: t('最新版本', 'Latest'),
      cell: (module) => {
        const latest = module.versions[module.versions.length - 1];
        return (
          <span>
            v{latest?.version ?? '—'}
            {latest?.breaking ? (
              <span className="text-warn" data-testid={`module-breaking-${module.name}`}>
                {t(' · 含不兼容改动', ' · breaking')}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'installed',
      header: t('装了它的工作区', 'Installed in'),
      cell: (module) => <span className="tabular-nums">{module.installedWorkspaceCount}</span>,
    },
    {
      id: 'newer',
      header: t('其中可升级', 'Can upgrade'),
      cell: (module) => <span className="tabular-nums">{module.newerAvailableCount}</span>,
    },
    {
      id: 'default',
      header: t('新工作区默认装', 'Default for new workspaces'),
      cell: (module) => (
        <input
          type="checkbox"
          checked={install.defaults.includes(module.name)}
          disabled={!install.ready}
          aria-disabled={install.saving || undefined}
          onChange={() => install.onToggle(module.name)}
          aria-label={t(`${module.name}：默认安装`, `${module.name}: install by default`)}
          data-testid={`module-default-${module.name}`}
        />
      ),
    },
  ];
}

function ModuleVersions({ module }: { readonly module: ModuleWire }) {
  const t = useT();
  return (
    <ul
      className="m-0 flex list-none flex-col gap-1 p-0 pt-2 text-12"
      data-testid={`module-versions-${module.name}`}
    >
      {[...module.versions].reverse().map((version) => (
        <li key={version.version} className="flex gap-2">
          <span className="mono w-8 shrink-0 text-text">v{version.version}</span>
          <span className="min-w-0 text-text-2">
            {version.breaking ? (
              <span className="text-warn">{t('含不兼容改动 · ', 'Breaking · ')}</span>
            ) : null}
            {version.notes || '—'}
          </span>
        </li>
      ))}
    </ul>
  );
}
