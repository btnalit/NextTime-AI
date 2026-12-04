import { useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { DecisionList } from '../decisions/DecisionList.js';
import { Icon } from '../kit/icon.js';
import { Popover, PopoverContent, PopoverTrigger } from '../kit/popover.js';

/** How many rows the bell shows; 今天 lists them all. */
export const BELL_ROWS = 6;

/**
 * components/shell/DecisionsBell (console redesign batch 1b, decision D10): the shell's bell —
 * 「等你决定」, everything waiting on the signed-in person, as a count on the bell and the oldest
 * few in a popover. The footer opens where each kind is decided. Nothing renders for a reader
 * who can decide none of it (D9: what cannot be used is not shown).
 *
 * Reads `AppShell`'s one result (`useDecisionsValue`), so the bell, 今天 and the nav badge move
 * together. The footer's 「待我审批」 carries the nav badge's number (`counts.approvals`: the actions
 * the reader can decide plus the connection requests), not the actions alone — two numbers under
 * one name on the same screen read as a miscount (legacy 1023).
 */
export function DecisionsBell() {
  const t = useT();
  const canOpen = useCanOpen();
  const { items, counts, actionCount, ready, applies } = useDecisionsValue();
  const [open, setOpen] = useState(false);
  if (!applies) return null;
  const total = counts.total;
  const shown = items.slice(0, BELL_ROWS);
  const more = items.length - shown.length;
  const close = () => setOpen(false);
  const approvalsHref = hrefs.approvals();
  const goalsHref = hrefs.goals();
  const todayHref = hrefs.today();
  const title = t('等你决定', 'Waiting on you');
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="decisions-bell"
          aria-label={total > 0 ? t(`等你决定：${total} 件`, `Waiting on you: ${total}`) : title}
          data-testid="decisions-bell"
          data-count={ready ? total : undefined}
        >
          <Icon name="bell" />
          {total > 0 ? (
            <span className="decisions-bell-count" aria-hidden="true">
              {total > 99 ? '99+' : total}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        className="decisions-popover"
        aria-label={title}
        data-testid="decisions-popover"
      >
        <div className="decisions-popover-head">
          <span className="decisions-popover-title">{title}</span>
          {ready && total > 0 ? (
            <span className="decisions-popover-total">{t(`${total} 件`, `${total}`)}</span>
          ) : null}
        </div>
        {!ready ? (
          <p className="decisions-popover-note">{t('正在读取…', 'Loading…')}</p>
        ) : items.length === 0 ? (
          <div className="decisions-empty" data-testid="decisions-empty">
            <span className="decisions-empty-mark" aria-hidden="true">
              <Icon name="check" size="s" />
            </span>
            <span className="decisions-empty-title">
              {t('现在没有等你决定的事', 'Nothing is waiting on you')}
            </span>
            <span className="decisions-empty-sub">
              {t(
                '有审批、连接申请或目标需要你决定时，会出现在这里。',
                'Approvals, connection requests and goals that need you show up here.',
              )}
            </span>
          </div>
        ) : (
          <DecisionList items={shown} label={title} onOpen={close} testId="decisions-list" />
        )}
        {more > 0 && canOpen(todayHref) !== false ? (
          <a href={todayHref} className="decisions-more" onClick={close}>
            {t(`还有 ${more} 件，在「今天」看全部`, `${more} more — see them all on Today`)}
          </a>
        ) : null}
        <div className="decisions-popover-foot">
          {actionCount !== null && canOpen(approvalsHref) !== false ? (
            <a href={approvalsHref} onClick={close}>
              {t('待我审批', 'My approvals')}
              <b>{counts.approvals}</b>
            </a>
          ) : null}
          {canOpen(goalsHref) !== false ? (
            <a href={goalsHref} onClick={close}>
              {t('目标', 'Goals')}
              <b>{counts.goals}</b>
            </a>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
