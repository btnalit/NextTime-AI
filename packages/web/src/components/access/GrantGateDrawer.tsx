import type { CapabilityCaller } from '../../lib/clients.js';
import type { GrantRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';
import { GrantGateForm } from './GrantGateForm.js';

export interface GrantGateDrawerProps {
  readonly http: CapabilityCaller;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Opened from a system card: fixes the gate, matching `GrantGateForm`'s own prop. */
  readonly lockedGatekeeper?: { readonly id: string; readonly name: string };
  /** Design review P2-13: see `GrantGateForm`'s own prop. */
  readonly initialPrincipalId?: string;
  /** What the drawer is for, under its title (P2-13: 「这个系统已接好…」). */
  readonly description?: string;
  readonly onGranted: (grants: readonly GrantRow[]) => void;
  /** Where focus goes once it has closed, when what opened it is no longer on the page. */
  readonly onCloseAutoFocus?: (event: Event) => void;
}

/**
 * components/access/GrantGateDrawer (S8 W2-U1, audit J6 "两处入口打开同一个抽屉"): the
 * `kit/sheet` shell around `GrantGateForm` — the one drawer both the Access page's primary action
 * and every system card's own "授权给成员" action open. `Sheet` (Radix Dialog) owns focus trap /
 * Escape / outside-click; `GrantGateForm` owns the actual picking and submission.
 */
export function GrantGateDrawer({
  http,
  open,
  onOpenChange,
  lockedGatekeeper,
  initialPrincipalId,
  description,
  onGranted,
  onCloseAutoFocus,
}: GrantGateDrawerProps) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent data-testid="grant-gate-drawer" onCloseAutoFocus={onCloseAutoFocus}>
        <SheetHeader>
          <SheetTitle>{t('授权给成员', 'Grant to a member')}</SheetTitle>
          {description !== undefined ? <SheetDescription>{description}</SheetDescription> : null}
        </SheetHeader>
        {open ? (
          <GrantGateForm
            http={http}
            lockedGatekeeper={lockedGatekeeper}
            initialPrincipalId={initialPrincipalId}
            onGranted={onGranted}
            onCancel={() => onOpenChange(false)}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
