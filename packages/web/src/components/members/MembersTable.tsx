import type { CapabilityName } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { memberKindLabel, roleLabel } from '../../lib/labels.js';
import { withSameNameId } from '../../lib/same-name.js';
import type { ConfirmNotify } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { InlineError } from '../kit/inline-error.js';
import { RowMenu, type RowMenuItem } from '../kit/row-menu.js';
import { RolePicker } from './RolePicker.js';

export interface MembersTableProps {
  readonly http: CapabilityCaller;
  readonly rows: readonly PrincipalRow[];
  readonly ariaLabel: string;
  readonly testId: string;
  /** Ids whose name another member also has: they carry a short id. */
  readonly same: ReadonlySet<string>;
  readonly selfId: string | null;
  /** The workspace's last active human owner, while the whole list is read. */
  readonly lastActiveOwnerId: string | null;
  /** An owner: roles are changed in the row, and members picked for a change together. */
  readonly editable: boolean;
  readonly selected?: ReadonlySet<string>;
  readonly onSelect?: (ids: ReadonlySet<string>) => void;
  readonly onOpen: (row: PrincipalRow) => void;
  readonly rowMenu?: (row: PrincipalRow) => readonly RowMenuItem[];
  readonly onChanged: (row: PrincipalRow) => void;
  /** Role changes that did not go through, by member: said in that member's row. */
  readonly roleErrors: ReadonlyMap<string, unknown>;
  readonly onRoleError: (error: unknown | null, row: PrincipalRow) => void;
  readonly onForbidden: (capabilityName: CapabilityName) => void;
  readonly onStale: () => void;
  readonly notify: (input: ConfirmNotify) => void;
}

/** A member whose role this reader may change from here: not their own (the drawer has that, with
 *  what they lose), not a disabled one, not the platform's own identities. */
export function roleIsEditable(
  row: PrincipalRow,
  selfId: string | null,
  lastActiveOwnerId: string | null,
): boolean {
  return (
    row.id !== selfId &&
    row.id !== lastActiveOwnerId &&
    !row.disabledAt &&
    row.kind !== 'agent' &&
    row.internal !== true
  );
}

/**
 * components/members/MembersTable (console redesign batch 9a, design round 4 page 6): 成员 as a table
 * of member, role, status and 「⋯」. The role is changed where it stands (`RolePicker`); a row that
 * cannot change says why in its place instead of showing a control that is refused.
 */
export function MembersTable({
  http,
  rows,
  ariaLabel,
  testId,
  same,
  selfId,
  lastActiveOwnerId,
  editable,
  selected,
  onSelect,
  onOpen,
  rowMenu,
  onChanged,
  roleErrors,
  onRoleError,
  onForbidden,
  onStale,
  notify,
}: MembersTableProps) {
  const t = useT();
  const pickable = rows.filter((row) => roleIsEditable(row, selfId, lastActiveOwnerId));
  const picks = editable && selected !== undefined && onSelect !== undefined && pickable.length > 1;
  const allPicked = picks && pickable.every((row) => selected.has(row.id));

  function toggle(row: PrincipalRow): void {
    if (selected === undefined) return;
    const next = new Set(selected);
    if (next.has(row.id)) next.delete(row.id);
    else next.add(row.id);
    onSelect?.(next);
  }

  const columns: DataTableColumn<PrincipalRow>[] = [
    {
      id: 'member',
      header: picks ? (
        <label className="members-pick-all">
          <input
            type="checkbox"
            checked={allPicked}
            ref={(box) => {
              if (box) box.indeterminate = !allPicked && selected.size > 0;
            }}
            onChange={() =>
              onSelect(allPicked ? new Set() : new Set(pickable.map((row) => row.id)))
            }
            aria-label={t('选择全部能改角色的成员', 'Select every member whose role can change')}
            data-testid="members-pick-all"
          />
          <span>{t('成员', 'Member')}</span>
        </label>
      ) : (
        t('成员', 'Member')
      ),
      priority: 'primary',
      cell: (row) => {
        const name = withSameNameId(row.displayName, row.id, same);
        return (
          <span className="members-cell">
            {picks ? (
              roleIsEditable(row, selfId, lastActiveOwnerId) ? (
                <input
                  type="checkbox"
                  className="members-pick"
                  checked={selected.has(row.id)}
                  onChange={() => toggle(row)}
                  aria-label={t(`选择 ${name}`, `Select ${name}`)}
                />
              ) : (
                <span className="members-pick" aria-hidden="true" />
              )
            ) : null}
            <button type="button" className="members-open" onClick={() => onOpen(row)}>
              <span className="access-avatar" aria-hidden="true">
                {Array.from(row.displayName)[0]?.toUpperCase()}
              </span>
              <span className="members-name">
                <span className="members-name-line">
                  <span
                    className="members-name-text"
                    data-volatile={same.has(row.id) ? '' : undefined}
                  >
                    {name}
                  </span>
                  {row.id === selfId ? (
                    <span className="tag" data-testid="member-row-you">
                      {t('你', 'You')}
                    </span>
                  ) : null}
                  {row.kind === 'service' ? (
                    <span className="tag">{memberKindLabel(row.kind, t)}</span>
                  ) : null}
                </span>
                <span className="text-3 text-small">
                  <time dateTime={row.createdAt} title={formatDateTime(row.createdAt)}>
                    {row.kind === 'human'
                      ? t(
                          `加入于 ${formatRelative(row.createdAt, t)}`,
                          `Joined ${formatRelative(row.createdAt, t)}`,
                        )
                      : t(
                          `创建于 ${formatRelative(row.createdAt, t)}`,
                          `Created ${formatRelative(row.createdAt, t)}`,
                        )}
                  </time>
                </span>
              </span>
            </button>
          </span>
        );
      },
    },
    {
      id: 'role',
      header: t('角色', 'Role'),
      cellClassName: 'members-role',
      cell: (row) =>
        editable && roleIsEditable(row, selfId, lastActiveOwnerId) ? (
          <>
            <RolePicker
              http={http}
              principal={row}
              name={withSameNameId(row.displayName, row.id, same)}
              id={`member-role-${row.id}`}
              label={t(
                `${withSameNameId(row.displayName, row.id, same)} 的角色`,
                `Role of ${withSameNameId(row.displayName, row.id, same)}`,
              )}
              describedBy={roleErrors.has(row.id) ? `member-role-${row.id}-error` : undefined}
              onChanged={onChanged}
              onError={(error) => onRoleError(error, row)}
              onForbidden={onForbidden}
              onStale={onStale}
              notify={notify}
            />
            {roleErrors.has(row.id) ? (
              <div id={`member-role-${row.id}-error`} className="members-role-error">
                <InlineError error={roleErrors.get(row.id)} testId="members-role-error" />
              </div>
            ) : null}
          </>
        ) : (
          <span className="members-role-fixed">
            <span>{roleLabel(row.role, t)}</span>
            {editable && !row.disabledAt ? (
              <span className="text-3 text-small">
                {row.id === lastActiveOwnerId
                  ? t('工作区至少要有一位所有者', 'A workspace needs at least one owner')
                  : row.id === selfId
                    ? t('自己的角色在详情里改', 'Change your own in the detail')
                    : null}
              </span>
            ) : null}
          </span>
        ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      headerClassName: 'members-status',
      cellClassName: 'members-status',
      cell: (row) =>
        row.disabledAt ? (
          <span className="tag text-danger" title={formatDateTime(row.disabledAt)}>
            {t('已停用', 'Disabled')}
          </span>
        ) : row.kind === 'service' && !row.hasApiKey ? (
          t('没有 API key', 'No API key')
        ) : (
          t('有效', 'Active')
        ),
    },
  ];

  return (
    <DataTable
      columns={columns}
      data={rows}
      getRowId={(row) => row.id}
      ariaLabel={ariaLabel}
      testId={testId}
      rowTestId={() => 'member-row'}
      rowDataAttrs={(row) => ({ 'data-principal-id': row.id })}
      rowActions={
        rowMenu
          ? (row) => (
              <RowMenu
                rowName={withSameNameId(row.displayName, row.id, same)}
                items={rowMenu(row)}
                testId="member-row-menu"
              />
            )
          : undefined
      }
    />
  );
}
