import type { AuditRecordWire } from '@nexttime/shared';
import { useCapability } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { memberKindLabel, roleLabel } from '../../lib/labels.js';
import { DrawerClose } from '../kit/drawer-close.js';
import { SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';

/**
 * components/members/MemberDrawerHeader (console redesign batch 9a, design round 4 page 6 §01): who
 * the drawer is about: name, kind, role, since when, and when they last did something. The last is
 * the newest of their audit records that is not a read (`audit_query`, an owner's or an auditor's
 * read), and is left out for a reader who may not ask.
 */
export function MemberDrawerHeader({
  http,
  principal,
  name,
  onClose,
}: {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  /** As the list shows it: with a short id where someone else has the same name. */
  readonly name: string;
  readonly onClose: () => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const latest = useCapability<{ readonly items: readonly AuditRecordWire[] }>(
    http,
    'audit_query',
    { filter: { actorPrincipalId: principal.id, excludeReads: true }, limit: 1 },
    { enabled: can('audit_query') === true },
  );
  const last = latest.state.status === 'ready' ? latest.state.data.items[0] : undefined;
  return (
    <SheetHeader>
      <div className="member-head">
        <span className="access-avatar member-head-avatar" aria-hidden="true">
          {Array.from(principal.displayName)[0]?.toUpperCase()}
        </span>
        <div className="member-head-text">
          <div className="row-wrap">
            <SheetTitle data-volatile={name === principal.displayName ? undefined : ''}>
              {name}
            </SheetTitle>
            {principal.kind !== 'human' ? (
              <span className="tag">{memberKindLabel(principal.kind, t)}</span>
            ) : null}
            {principal.disabledAt ? (
              <span
                className="tag text-danger"
                data-status="disabled"
                data-testid="principal-status"
              >
                {principal.kind === 'human' ? t('已移出', 'Removed') : t('已停用', 'Disabled')}
              </span>
            ) : null}
          </div>
          <SheetDescription className="member-head-facts">
            <span>{roleLabel(principal.role, t)}</span>
            <time dateTime={principal.createdAt} title={formatDateTime(principal.createdAt)}>
              {principal.kind === 'human'
                ? t(
                    `加入于 ${formatRelative(principal.createdAt, t)}`,
                    `Joined ${formatRelative(principal.createdAt, t)}`,
                  )
                : t(
                    `创建于 ${formatRelative(principal.createdAt, t)}`,
                    `Created ${formatRelative(principal.createdAt, t)}`,
                  )}
            </time>
            {principal.disabledAt ? (
              <time dateTime={principal.disabledAt} title={formatDateTime(principal.disabledAt)}>
                {principal.kind === 'human'
                  ? t(
                      `移出于 ${formatRelative(principal.disabledAt, t)}`,
                      `Removed ${formatRelative(principal.disabledAt, t)}`,
                    )
                  : t(
                      `停用于 ${formatRelative(principal.disabledAt, t)}`,
                      `Disabled ${formatRelative(principal.disabledAt, t)}`,
                    )}
              </time>
            ) : null}
            {last !== undefined ? (
              <time
                dateTime={last.createdAt}
                title={formatDateTime(last.createdAt)}
                data-testid="principal-last-act"
              >
                {t(
                  `最近操作 ${formatRelative(last.createdAt, t)}`,
                  `Last acted ${formatRelative(last.createdAt, t)}`,
                )}
              </time>
            ) : latest.state.status === 'ready' ? (
              <span data-testid="principal-last-act">{t('还没有操作记录', 'No acts yet')}</span>
            ) : null}
          </SheetDescription>
        </div>
        <DrawerClose onClose={onClose} />
      </div>
    </SheetHeader>
  );
}
