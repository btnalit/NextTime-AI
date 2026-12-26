import type { ReactNode } from 'react';
import { EmptyState as KitEmptyState } from '../kit/empty-state.js';
import { Icon, type IconName } from './Icon.js';

export interface EmptyStateProps {
  readonly icon?: IconName;
  readonly title: string;
  /** One line. What "nothing here" means and, if useful, what produces items. */
  readonly body?: ReactNode;
  /** The primary action, when there is something the reader can do about it. */
  readonly action?: ReactNode;
  readonly testId?: string;
}

/** components/ui/EmptyState: the `ready` state with zero items. Drawn by `kit/empty-state`, so an
 *  empty page looks the same whichever of the two it imports; this one names its icon. */
export function EmptyState({ icon = 'inbox', ...rest }: EmptyStateProps) {
  return <KitEmptyState icon={<Icon name={icon} size="l" />} {...rest} />;
}
