import type { CapabilityName } from '@nexttime/shared';
import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError, isPrincipalRefusal } from '../../lib/errors.js';
import { type PrincipalRow, ownerCredentialConfirmCopy } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { roleLabel } from '../../lib/labels.js';
import { roleChangeTier, roleGains, roleLosses } from '../../lib/role-change.js';
import { Confirm, type ConfirmNotify } from '../kit/confirm.js';
import { Select } from '../kit/select.js';

export interface RolePickerProps {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  /** As the list shows it: with a short id where someone else has the same name. */
  readonly name: string;
  readonly isSelf?: boolean;
  readonly id: string;
  /** The accessible name; in a table each row's says whose role it is. */
  readonly label: string;
  readonly describedBy?: string;
  readonly onChanged: (principal: PrincipalRow) => void;
  /** The kernel refused, or the call failed; `null` when another try starts. */
  readonly onError: (error: unknown | null) => void;
  readonly onForbidden: (capabilityName: CapabilityName) => void;
  readonly onStale?: () => void;
  readonly notify?: (input: ConfirmNotify) => void;
}

/**
 * components/members/RolePicker (console redesign batch 9a, design round 4 page 6 §02): a member's
 * role, changed where it stands, in the members table and in the drawer alike. Picking a role is
 * the act; how heavy a confirm it gets is `lib/role-change`'s (design review P1-8, moved here from
 * `PrincipalDetail` unchanged):
 *
 * - it only takes powers away: saved at once, and the toast offers 「撤销」;
 * - it gives something, or it is the reader's own role: a `medium` confirm listing what changes;
 * - R-06 (review 2026-10-02, D-05): a service credential made owner: the same `irreversible`
 *   confirm as creating one, so "create as member, then promote" cannot skip it.
 */
export function RolePicker({
  http,
  principal,
  name,
  isSelf = false,
  id,
  label,
  describedBy,
  onChanged,
  onError,
  onForbidden,
  onStale,
  notify,
}: RolePickerProps) {
  const t = useT();
  /** The role picked last: it stands in the picker while it is confirmed or saved, and only there. */
  const [picked, setPicked] = useState<Role | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const role = picked ?? principal.role;
  const tier = roleChangeTier(principal.kind, principal.role, role, isSelf);

  function setRoleTo(next: Role): Promise<PrincipalRow> {
    return http.call<PrincipalRow>('set_principal_role', {
      principalId: principal.id,
      role: next,
    });
  }

  function refused(err: unknown): void {
    if (isForbiddenError(err)) onForbidden('set_principal_role');
    onError(err);
    if (isPrincipalRefusal(err, 'disabled')) onStale?.();
  }

  function pick(next: Role): void {
    if (saving || next === principal.role) return;
    onError(null);
    setPicked(next);
    if (roleChangeTier(principal.kind, principal.role, next, isSelf) === 'direct') {
      void saveNow(next);
    } else {
      setConfirming(true);
    }
  }

  async function saveNow(after: Role): Promise<void> {
    const before = principal.role;
    setSaving(true);
    try {
      onChanged(await setRoleTo(after));
      notify?.({
        tone: 'ok',
        title: t(
          `已把「${name}」改为${roleLabel(after, t)}`,
          `${name} is now ${roleLabel(after, t)}`,
        ),
        key: `principal-role:${principal.id}`,
        // #1670 review (credentials seat): an undo that would itself need the irreversible
        // confirmation (a service credential back to owner) is not offered as one click.
        action:
          roleChangeTier(principal.kind, after, before, isSelf) === 'irreversible'
            ? undefined
            : { label: t('撤销', 'Undo'), onClick: () => void revert(before) },
      });
    } catch (err) {
      refused(err);
    } finally {
      setSaving(false);
    }
  }

  /** The toast's 「撤销」: the role it had before, by the same capability. */
  async function revert(before: Role): Promise<void> {
    try {
      onChanged(await setRoleTo(before));
      notify?.({
        tone: 'ok',
        title: t(
          `已把「${name}」改回${roleLabel(before, t)}`,
          `${name} is ${roleLabel(before, t)} again`,
        ),
        key: `principal-role:${principal.id}`,
      });
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('set_principal_role');
      notify?.({
        tone: 'danger',
        title: t('没能撤销角色修改', 'Could not undo the role change'),
        key: `principal-role:${principal.id}`,
      });
    }
  }

  async function confirmed(): Promise<void> {
    try {
      onChanged(await setRoleTo(role));
    } catch (err) {
      // Disabled meanwhile: the confirm goes, the page says so and reads the members again.
      if (isPrincipalRefusal(err, 'disabled')) {
        setConfirming(false);
        refused(err);
      } else if (isForbiddenError(err)) {
        onForbidden('set_principal_role');
      }
      throw err;
    }
  }

  const ownerCopy = ownerCredentialConfirmCopy(t);
  const newRoleText = roleLabel(role, t);
  const lostByChange = roleLosses(principal.role, role, t);
  const copy =
    tier === 'irreversible'
      ? {
          title: t('把服务凭证提升为所有者', 'Promote a service credential to owner'),
          description: ownerCopy.description,
          impact: ownerCopy.impact,
          confirmLabel: t('提升为所有者', 'Promote to owner'),
        }
      : isSelf
        ? {
            title: t(`把你自己改为${newRoleText}`, `Make yourself ${newRoleText}`),
            description: t(
              '立即生效。你会失去下面这些权限，也不能自己改回来；要改回来，请另一位所有者操作。',
              'This takes effect at once. You lose what is listed below and cannot change it back yourself; another owner has to.',
            ),
            impact: lostByChange,
            confirmLabel: t(`改为${newRoleText}`, `Make me ${newRoleText}`),
          }
        : {
            title: t(`把角色改为${newRoleText}`, `Change the role to ${newRoleText}`),
            description:
              lostByChange.length === 0
                ? t(
                    '立即生效，这个人将获得下面这些权限。',
                    'This takes effect at once; they gain what is listed below.',
                  )
                : t(
                    '立即生效，这个人的权限按下面这样变。',
                    'This takes effect at once; what they can do changes as listed below.',
                  ),
            impact: [
              ...roleGains(principal.role, role, t),
              ...lostByChange.map((power) => t(`不再能：${power}`, `No longer: ${power}`)),
            ],
            confirmLabel: t(`改为${newRoleText}`, `Make ${newRoleText}`),
          };

  const shared = {
    onOpenChange: setConfirming,
    title: copy.title,
    description: copy.description,
    target: name,
    impact: copy.impact,
    confirmLabel: copy.confirmLabel,
    onConfirm: confirmed,
  };

  return (
    <>
      <Confirm
        {...shared}
        tier="medium"
        open={confirming && tier !== 'irreversible'}
        align="start"
        danger={isSelf}
        testId="principal-role-confirm"
        anchor={
          <Select
            id={id}
            aria-label={label}
            aria-describedby={describedBy}
            aria-busy={saving || undefined}
            className="select-fit"
            value={confirming || saving ? role : principal.role}
            onChange={(event) => pick(event.target.value as Role)}
          >
            {ROLE_VALUES.map((value) => (
              <option key={value} value={value}>
                {roleLabel(value, t)}
              </option>
            ))}
          </Select>
        }
      />
      {/* Beside the picker, not around it: a confirm of another tier around it would mount the
       *  picker anew and drop its focus. */}
      <Confirm
        {...shared}
        tier="irreversible"
        open={confirming && tier === 'irreversible'}
        testId="principal-owner-confirm"
      />
    </>
  );
}
