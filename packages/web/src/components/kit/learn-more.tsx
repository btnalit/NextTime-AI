import type { ReactNode } from 'react';
import { useT } from '../../lib/i18n.js';
import { Icon } from './icon.js';

export interface LearnMoreProps {
  /** The one sentence that is always shown. */
  readonly lead: ReactNode;
  /** The rest: how it works, and what it does not do. */
  readonly children: ReactNode;
  readonly testId?: string;
}

/**
 * components/kit/learn-more (docs/console/modules-design-2026-12-24.md 11.5 rule 1): one sentence
 * a reader needs, and 「了解更多」 at its end that opens the explanation under it. A native
 * `details`, so a keyboard and a touch screen open it as a mouse does; nothing is behind a hover.
 */
export function LearnMore({ lead, children, testId }: LearnMoreProps) {
  const t = useT();
  return (
    <details className="learn-more" data-testid={testId}>
      <summary>
        <span>{lead}</span>{' '}
        <span className="learn-more-toggle">
          {t('了解更多', 'Learn more')}
          <Icon name="chevron-right" className="icon-chevron" />
        </span>
      </summary>
      <div className="learn-more-body">{children}</div>
    </details>
  );
}
