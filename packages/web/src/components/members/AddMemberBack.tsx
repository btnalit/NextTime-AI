import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { useRef, useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError, isPrincipalRefusal } from '../../lib/errors.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { roleDescription, roleLabel } from '../../lib/labels.js';
import { Button } from '../kit/button.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field } from '../kit/field.js';
import { Select } from '../kit/select.js';

export interface AddMemberBackProps {
  readonly http: CapabilityCaller;
  /** The removed membership (`canBeAddedBack`). */
  readonly principal: PrincipalRow;
  readonly onAdded: (added: PrincipalRow) => void;
  readonly onForbidden: (name: 'add_member') => void;
  /** Refused because the row is out of date: the caller reads the members again. */
  readonly onStale: () => void;
}

/**
 * C-010: adds a removed person back from their own row (`add_member` with the removed membership's
 * `principalId`), without asking for a login. It makes a new membership with the role picked here.
 * The role they had is offered first, except an owner's: nobody becomes an owner again by pressing
 * one button.
 */
export function AddMemberBack({
  http,
  principal,
  onAdded,
  onForbidden,
  onStale,
}: AddMemberBackProps) {
  const t = useT();
  const [role, setRole] = useState<Role>(principal.role === 'owner' ? 'member' : principal.role);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // `aria-busy`, not `disabled`, so the button keeps focus: a second press must send nothing.
  const sending = useRef(false);

  async function addBack(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setAdding(true);
    setError(null);
    try {
      onAdded(await http.call<PrincipalRow>('add_member', { principalId: principal.id, role }));
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('add_member');
      setError(err);
      if (
        isPrincipalRefusal(err, 'not_addable_back') ||
        (err instanceof HttpError && err.code === 'already_member')
      ) {
        onStale();
      }
    } finally {
      sending.current = false;
      setAdding(false);
    }
  }

  const accountOff = error instanceof HttpError && error.code === 'user_not_found';
  return (
    <div className="stack-s" data-testid="member-add-back">
      <Field
        id="add-back-role"
        label={t('重新加入后的角色', 'Role when added back')}
        hint={roleDescription(role, t)}
      >
        <Select
          id="add-back-role"
          aria-label={t('重新加入后的角色', 'Role when added back')}
          className="select-fit"
          value={role}
          onChange={(event) => setRole(event.target.value as Role)}
          disabled={adding}
        >
          {ROLE_VALUES.map((value) => (
            <option key={value} value={value}>
              {roleLabel(value, t)}
            </option>
          ))}
        </Select>
      </Field>
      {accountOff ? (
        <p className="field-error" role="alert" data-testid="add-back-account-off">
          {t(
            '这个人的平台账号没有启用，所以没有加回来。请平台管理员先启用账号。',
            'Their platform account is not active, so they were not added back. Ask a platform administrator to enable it first.',
          )}
        </p>
      ) : error !== null ? (
        <ErrorBanner error={error} title={t('没有重新加入', 'Not added back')} />
      ) : null}
      <div className="row">
        <Button
          variant="secondary"
          size="s"
          onClick={() => void addBack()}
          aria-busy={adding}
          data-testid="principal-add-back"
        >
          {t('重新加入工作区', 'Add back to the workspace')}
        </Button>
      </div>
    </div>
  );
}
