import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';

/**
 * components/decisions/DecisionsIncomplete (legacy 1232): said in the bell and on 今天 when part of
 * 「等你决定」 could not be read — in place of 「现在没有等你决定的事」, which nobody knows then, and
 * under the rows that did come.
 */
export function DecisionsIncomplete({ testId }: { readonly testId: string }) {
  const t = useT();
  const { items, refresh } = useDecisionsValue();
  return (
    <div className="decisions-incomplete" data-testid={testId}>
      <Icon name="alert" size="s" />
      <output>
        {items.length === 0
          ? t(
              '有几项没读到，现在说不准有没有等你决定的事。',
              'Some of it could not be read, so something may be waiting on you.',
            )
          : t('有几项没读到，这里可能不全。', 'Some of it could not be read; there may be more.')}
      </output>
      <Button variant="ghost" size="s" onClick={refresh}>
        {t('重试', 'Retry')}
      </Button>
    </div>
  );
}
