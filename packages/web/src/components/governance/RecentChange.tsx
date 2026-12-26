import type { ReactNode } from 'react';
import { auditHref } from '../../lib/audit.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../kit/icon.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';

export interface RecentChangeProps {
  readonly http: CapabilityCaller;
  /** Who changed it. `null` with a time: a platform administrator, who is not a member here. */
  readonly by: string | null;
  readonly at: string;
  /** What changed and what it is now, after the name and the time. */
  readonly children: ReactNode;
  /** The audit log's resource type for this tab, for whoever may open 审计. */
  readonly resourceType: 'policy' | 'quota' | 'agent_policy';
}

/**
 * components/governance/RecentChange (console redesign batch 9b): the last line of each 模型与配额
 * tab — who changed it last, when, and what it is now. It comes from the rows on the page, which
 * carry their own setter and time, not from `audit_query`: an operator reads this page and may not
 * read the audit log. The link to the whole history shows only for who can open it.
 */
export function RecentChange({ http, by, at, children, resourceType }: RecentChangeProps) {
  const t = useT();
  return (
    <p className="recent-change" data-testid="recent-change">
      <Icon name="clock" size="s" />
      <span className="recent-change-text">
        <span>{t('最近变更：', 'Last change: ')}</span>
        <ChangedBy http={http} by={by} />{' '}
        <time dateTime={at} title={formatDateTime(at)}>
          {formatRelative(at, t)}
        </time>{' '}
        <span>{children}</span>
      </span>
      <RouteLink
        href={auditHref({ resourceType })}
        whenRefused="hide"
        className="link-inline"
        testId="recent-change-audit"
      >
        {t('在审计里看全部', 'See all in Audit')}
      </RouteLink>
    </p>
  );
}

/** A member by name, or the platform administrator who has no member row in this workspace. */
function ChangedBy({
  http,
  by,
}: {
  readonly http: CapabilityCaller;
  readonly by: string | null;
}) {
  const t = useT();
  return by === null ? (
    <span>{t('平台管理员', 'A platform administrator')}</span>
  ) : (
    <RefChip kind="principal" id={by} http={http} size="s" />
  );
}
