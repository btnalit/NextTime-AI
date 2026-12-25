import { useT } from '../lib/i18n.js';
import type { TurnStatus } from '../lib/streaming-reducer.js';
import { Icon } from './kit/icon.js';

/**
 * components/TurnStatusBadge: the tag beside an open chat's title while its Turn runs or waits
 * (batch 13c, docs/console/chat-design-2026-12-24.md §10.4). How a Turn ended is said in the thread,
 * where its reply stands, not here. `data-status` is the language-independent hook for tests.
 */
export function TurnStatusBadge({ status }: { readonly status: TurnStatus }) {
  const t = useT();
  if (status === 'running') {
    return (
      <span className="turn-badge turn-badge-running" data-status={status}>
        <span className="breathing-dot" aria-hidden="true" />
        {t('正在回复', 'Replying')}
      </span>
    );
  }
  if (status === 'queued') {
    return (
      <span className="turn-badge" data-status={status}>
        <Icon name="clock" size="s" />
        {t('排队中', 'Waiting')}
      </span>
    );
  }
  return null;
}
