import { useT } from '../../lib/i18n.js';
import { GuardedCancelButton } from '../kit/discard-guard.js';
import { Icon } from '../kit/icon.js';

/**
 * components/members/DrawerClose: the 「×」 of a drawer that has no 取消 of its own. On a phone the
 * drawer covers the page, so there is nothing outside it to tap. It closes through the drawer's
 * guard, as Escape does.
 */
export function DrawerClose({ onClose }: { readonly onClose: () => void }) {
  const t = useT();
  return (
    <GuardedCancelButton
      variant="ghost"
      size="s"
      className="drawer-close"
      onCancel={onClose}
      aria-label={t('关闭', 'Close')}
      data-testid="drawer-close"
    >
      <Icon name="close" size="s" />
    </GuardedCancelButton>
  );
}
