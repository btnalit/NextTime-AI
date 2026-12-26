import type { CapabilityName } from '@nexttime/shared';
import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { useRef, useState } from 'react';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { type BulkRoleSkip, planBulkRoleChange } from '../../lib/bulk-role.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { roleLabel } from '../../lib/labels.js';
import { roleChangeEnds, roleGains, roleLosses } from '../../lib/role-change.js';
import { withSameNameId } from '../../lib/same-name.js';
import { Button } from '../kit/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../kit/dialog.js';
import { Field } from '../kit/field.js';
import { Icon } from '../kit/icon.js';
import { InlineError } from '../kit/inline-error.js';
import { Notice } from '../kit/notice.js';
import { Select } from '../kit/select.js';

export interface BulkRoleDialogProps {
  readonly http: CapabilityCaller;
  readonly chosen: readonly PrincipalRow[];
  readonly same: ReadonlySet<string>;
  readonly selfId: string | null;
  readonly activeHumanOwners: readonly PrincipalRow[] | null;
  readonly onClose: () => void;
  /** Closed, and what had focus before it is gone. */
  readonly onFocusLost: () => void;
  readonly onChanged: (row: PrincipalRow) => void;
  /** Every change went through: how many. */
  readonly onDone: (count: number, role: Role) => void;
  readonly onForbidden: (capabilityName: CapabilityName) => void;
}

/**
 * components/members/BulkRoleDialog (console redesign batch 9a, design round 4 page 6 §02 「批量改角
 * 色」): one role for several members, with each one's change, what it gives and takes away, and who
 * is skipped and why, before anything is saved. There is no call for several at once, so they are
 * saved one after the other; one that is refused stays in the list with its reason while the rest
 * go on: what went through and what did not is said above the list, those left stand first, and the
 * button then tries only them again.
 */
export function BulkRoleDialog({
  http,
  chosen,
  same,
  selfId,
  activeHumanOwners,
  onClose,
  onFocusLost,
  onChanged,
  onDone,
  onForbidden,
}: BulkRoleDialogProps) {
  const t = useT();
  const opener = useRef(document.activeElement);
  const [role, setRole] = useState<Role | ''>('');
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState<ReadonlyMap<string, unknown>>(new Map());
  /** Who has taken `role`: counted by member, and from zero again when another role is picked. */
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const failedRef = useFocusWhenLost<HTMLUListElement>(failed.size > 0 ? failed : null);
  const plan = role === '' ? null : planBulkRoleChange(chosen, role, { selfId, activeHumanOwners });
  const changing = plan?.filter((entry) => entry.skip === null) ?? [];
  /** The same for everyone, so said once, above the list. */
  const ends =
    role === ''
      ? null
      : (changing
          .map(({ principal }) => roleChangeEnds(principal.role, role, t))
          .find((line) => line !== null) ?? null);
  // Those that did not go through first: with many chosen, theirs would be far down the list.
  const listed =
    failed.size === 0
      ? chosen
      : [
          ...chosen.filter((row) => failed.has(row.id)),
          ...chosen.filter((row) => !failed.has(row.id)),
        ];

  async function save(): Promise<void> {
    if (role === '' || changing.length === 0 || submitting) return;
    setSubmitting(true);
    const refused = new Map<string, unknown>();
    const changed = new Set(saved);
    for (const { principal } of changing) {
      try {
        onChanged(
          await http.call<PrincipalRow>('set_principal_role', { principalId: principal.id, role }),
        );
        changed.add(principal.id);
        setSaved(new Set(changed));
      } catch (err) {
        if (isForbiddenError(err)) onForbidden('set_principal_role');
        refused.set(principal.id, err);
      }
    }
    setSubmitting(false);
    setFailed(refused);
    if (refused.size === 0) onDone(changed.size, role);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogContent
        data-testid="members-bulk-role"
        onCloseAutoFocus={(event) => {
          // Saved: the button that opened this went with the selection.
          if (opener.current?.isConnected) return;
          event.preventDefault();
          onFocusLost();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t(
              `改 ${chosen.length} 个成员的角色`,
              `Change the role of ${chosen.length} ${chosen.length === 1 ? 'member' : 'members'}`,
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              '逐个保存，立即生效，每个成员各记一条审计。',
              'Saved one by one, in effect at once, each with its own audit record.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="stack members-bulk">
          <Field id="members-bulk-role" label={t('改成', 'New role')}>
            <Select
              id="members-bulk-role"
              aria-label={t('改成', 'New role')}
              className="select-fit"
              value={role}
              onChange={(event) => {
                setFailed(new Map());
                setSaved(new Set());
                setRole(event.target.value as Role);
              }}
              disabled={submitting}
            >
              <option value="" disabled>
                {t('选择角色', 'Pick a role')}
              </option>
              {ROLE_VALUES.map((value) => (
                <option key={value} value={value}>
                  {roleLabel(value, t)}
                </option>
              ))}
            </Select>
          </Field>
          {failed.size > 0 ? (
            <Notice tone="warn" testId="members-bulk-result">
              {saved.size > 0
                ? t(
                    `改了 ${saved.size} 个，${failed.size} 个没改成。没改成的排在最前面。`,
                    `${saved.size} changed, ${failed.size} did not. Those that did not are first in the list.`,
                  )
                : t(
                    `${failed.size} 个都没改成。`,
                    failed.size === 1 ? 'The change did not go through.' : 'None of them changed.',
                  )}
            </Notice>
          ) : null}
          {ends !== null ? (
            <p className="text-2 text-small" data-testid="members-bulk-ends">
              {t(`${ends}。`, `${ends}.`)}
            </p>
          ) : null}
          <ul className="members-bulk-list" ref={failedRef} tabIndex={-1}>
            {listed.map((principal) => {
              const skip = plan?.find((entry) => entry.principal.id === principal.id)?.skip ?? null;
              const error = failed.get(principal.id);
              return (
                <li key={principal.id} data-testid="members-bulk-row" data-skip={skip ?? undefined}>
                  <span className="members-bulk-name">
                    {withSameNameId(principal.displayName, principal.id, same)}
                  </span>
                  <span className="members-bulk-change">
                    <span>
                      {role === '' || skip === 'same_role'
                        ? roleLabel(principal.role, t)
                        : `${roleLabel(principal.role, t)} → ${roleLabel(role, t)}`}
                    </span>
                    {saved.has(principal.id) ? (
                      <span className="text-small members-bulk-done">
                        <Icon name="check" size="s" />
                        {t('已改', 'Changed')}
                      </span>
                    ) : skip !== null ? (
                      <span className="text-small members-bulk-skip">{skipText(skip, t)}</span>
                    ) : role !== '' ? (
                      <Effect from={principal.role} to={role} />
                    ) : null}
                    {error !== undefined ? <InlineError error={error} /> : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <DialogFooter>
          {role === '' ? (
            <span className="text-3 text-small">{t('还差：选择角色', 'Still needed: a role')}</span>
          ) : changing.length === 0 ? (
            <span className="text-3 text-small">
              {t('没有成员的角色会改变', 'No one’s role would change')}
            </span>
          ) : (
            <Button
              variant="primary"
              onClick={() => void save()}
              aria-busy={submitting}
              data-testid="members-bulk-save"
            >
              {t(
                `改 ${changing.length} 个成员`,
                `Change ${changing.length} ${changing.length === 1 ? 'member' : 'members'}`,
              )}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            {saved.size > 0 || failed.size > 0 ? t('关闭', 'Close') : t('取消', 'Cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Effect({ from, to }: { readonly from: Role; readonly to: Role }) {
  const t = useT();
  const gains = roleGains(from, to, t);
  const losses = roleLosses(from, to, t);
  return (
    <span className="text-3 text-small">
      {[
        gains.length > 0 ? t(`获得：${gains.join('；')}`, `Gains: ${gains.join('; ')}`) : null,
        losses.length > 0 ? t(`不再能：${losses.join('；')}`, `Loses: ${losses.join('; ')}`) : null,
      ]
        .filter((line) => line !== null)
        .map((line) => (
          <span key={line} className="members-bulk-effect">
            {line}
          </span>
        ))}
    </span>
  );
}

function skipText(skip: BulkRoleSkip, t: Translate): string {
  switch (skip) {
    case 'same_role':
      return t('跳过：已经是这个角色', 'Skipped: already has this role');
    case 'self':
      return t('跳过：自己的角色在详情里改', 'Skipped: change your own role in the detail');
    case 'last_owner':
      return t('跳过：不能降级最后一位所有者', 'Skipped: the last owner cannot be moved down');
    case 'needs_own_confirm':
      return t(
        '跳过：把服务账号提升为所有者要单独确认',
        'Skipped: making a service account an owner needs its own confirmation',
      );
  }
}
