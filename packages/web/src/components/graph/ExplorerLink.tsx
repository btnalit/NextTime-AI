import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { EXPLORER_PATH, useExplorerAvailable } from '../../lib/explorer-probe.js';
import { useT } from '../../lib/i18n.js';
import { isProvenMember } from '../../lib/role.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';

/**
 * components/graph/ExplorerLink: 图谱's way to the third-party Explorer (the read-only graph,
 * decision and provenance UI caddy serves at `/explorer/`, opened in a new tab). Console redesign
 * batch 5 (refactor plan §4.2 / §4.5): it was the last item of the sidebar's 工作 group; it is a
 * secondary link in 图谱's own header now, the page whose job it extends.
 *
 * Offered on the rule the sidebar had (D9: what the reader cannot use is not offered): never to a
 * proven member, whom the Explorer's endpoints refuse; and only once `lib/explorer-probe.ts` says
 * the bundle is built — not while it is still asking (`null`), so a deployment serving the
 * placeholder page never shows a link that flashes away, and the header does not shift under it.
 */
export function ExplorerLink({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const available = useExplorerAvailable();
  const { role } = useWorkspaceIdentity(http);
  if (available !== true || isProvenMember(role)) return null;
  return (
    <Button asChild variant="ghost" size="s">
      <a
        href={EXPLORER_PATH}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="graph-open-explorer"
      >
        {t('在 Explorer 中打开', 'Open in Explorer')}
        <Icon name="external" />
        <span className="visually-hidden">{t('（在新标签页打开）', ' (opens in a new tab)')}</span>
      </a>
    </Button>
  );
}
