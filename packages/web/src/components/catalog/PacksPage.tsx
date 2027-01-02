import type { PackWire } from '@nexttime/shared';
import { useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import type { NavigateOptions } from '../../lib/router.js';
import type { PackTab } from '../../lib/router.js';
import { PageHeader } from '../kit/page-header.js';
import { Tabs } from '../kit/tabs.js';
import { listedCount } from './CatalogTabParts.js';
import { ChangesTab } from './ChangesTab.js';
import { PacksTab, packInstalled } from './PacksTab.js';

export interface PacksPageProps {
  readonly http: CapabilityCaller;
  readonly tab: PackTab;
  readonly onTabChange: (tab: PackTab) => void;
  /** 已安装 and 可安装: a pack's name. 安装记录: an install record's id. */
  readonly itemId?: string;
  readonly onSelectItem: (itemId: string | null, options?: NavigateOptions) => void;
  /** `session.user?.platformRole === 'admin'` (a pack's link to 平台 · 集成). */
  readonly platformAdmin?: boolean;
}

/**
 * components/catalog/PacksPage: 能力包 (console redesign batch 4b, refactor plan §4.2; three tabs
 * since batch 14b, docs/console/modules-design-2026-12-24.md 11.7) — the packs this workspace has
 * (已安装), the others this deployment ships (可安装, both `PacksTab`), and every install, upgrade
 * and roll-back of one in this workspace (安装记录, `ChangesTab`). A pack is how definitions are
 * distributed, not a definition, so it is its own nav item.
 *
 * A pack is open at `#/govern/catalog/packs/<name>` whether it is installed or not, and the tab
 * shown is the one that lists it: installing it moves it to 已安装 while its page stays open.
 */
export function PacksPage({
  http,
  tab,
  onTabChange,
  itemId,
  onSelectItem,
  platformAdmin = false,
}: PacksPageProps) {
  const t = useT();
  const packs = useCapabilityList<PackWire>(http, 'list_packs', {});
  const rows = packs.state.status === 'ready' ? packs.state.data.items : [];
  const open = tab === 'changes' ? undefined : rows.find((pack) => pack.name === itemId);
  const shown: PackTab = open === undefined ? tab : packInstalled(open) ? 'installed' : 'packs';
  const all = listedCount(packs.state);
  const installed = all === undefined ? undefined : rows.filter(packInstalled).length;
  return (
    <div className="page catalog-page packs-page">
      <PageHeader
        breadcrumb={breadcrumbFor('packs', t)}
        title={t('能力包', 'Packs')}
        description={t(
          '安装和升级能力包，查看每一次安装改动了什么，需要时整条撤销。',
          'Install and upgrade packs, see what each install changed, and roll one back when you need to.',
        )}
      />
      <Tabs<PackTab>
        variant="page"
        ariaLabel={t('能力包', 'Packs')}
        value={shown}
        onChange={onTabChange}
        options={[
          {
            value: 'installed',
            label: t('已安装', 'Installed'),
            count: installed,
            testId: 'packs-tab-installed',
          },
          {
            value: 'packs',
            label: t('可安装', 'Available'),
            count: all === undefined || installed === undefined ? undefined : all - installed,
            testId: 'packs-tab-packs',
          },
          {
            value: 'changes',
            label: t('安装记录', 'Install records'),
            testId: 'packs-tab-changes',
          },
        ]}
      />
      {shown === 'changes' ? (
        <ChangesTab
          http={http}
          itemId={itemId}
          onSelectItem={onSelectItem}
          onPacksChanged={() => void packs.reload()}
        />
      ) : (
        <PacksTab
          http={http}
          view={shown}
          packs={packs}
          itemId={itemId}
          // A pack's page closes onto the tab that lists it, which its address does not say.
          onSelectItem={(id, options) =>
            id === null ? onTabChange(shown) : onSelectItem(id, options)
          }
          onShowAvailable={() => onTabChange('packs')}
          platformAdmin={platformAdmin}
        />
      )}
    </div>
  );
}
