import { Fragment, useMemo, useState } from 'react';
import { actionLabel } from '../../lib/capability-labels.js';
import { useT } from '../../lib/i18n.js';
import { roleLabel } from '../../lib/labels.js';
import {
  MATRIX_ROLES,
  type RoleMatrixCell,
  type RoleMatrixRow,
  roleMatrix,
} from '../../lib/role-matrix.js';
import { DrawerClose } from '../kit/drawer-close.js';
import { Icon } from '../kit/icon.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';

/**
 * components/members/RoleMatrixDialog (console redesign batch 9a, design round 4 page 6 §03): 「角色与
 * 权限」, read-only. Every cell is the kernel's own predicate over the capability registry
 * (`lib/role-matrix`); opening a row lists the capabilities behind it with the same five columns,
 * so a reader can follow each cell down to the names it came from.
 */
export function RoleMatrixDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="wide" data-testid="role-matrix-drawer">
        <SheetHeader>
          <div className="drawer-title-row">
            <SheetTitle>{t('角色与权限', 'Roles and permissions')}</SheetTitle>
            <DrawerClose onClose={() => onOpenChange(false)} />
          </div>
          <SheetDescription>
            {t(
              '五个角色各能用哪些能力。数据来自能力注册表，内核授权用的是同一份。',
              'Which capabilities each of the five roles may use, read from the capability registry the kernel authorizes with.',
            )}
          </SheetDescription>
        </SheetHeader>
        <RoleMatrix />
      </SheetContent>
    </Sheet>
  );
}

function RoleMatrix() {
  const t = useT();
  const rows = useMemo(() => roleMatrix(t), [t]);
  return (
    <div className="stack">
      <div className="role-matrix">
        <table
          className="data-table"
          aria-label={t('角色与权限', 'Roles and permissions')}
          data-testid="role-matrix"
        >
          <thead>
            <tr>
              <th scope="col">{t('能做什么', 'What')}</th>
              {MATRIX_ROLES.map((role) => (
                <th key={role} scope="col">
                  {roleLabel(role, t)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <MatrixRow key={row.id} row={row} />
            ))}
          </tbody>
        </table>
      </div>
      <ul className="role-matrix-notes text-3 text-small">
        <li>
          {t(
            '「只看」是能查看、不能改动；「部分」是这一行里只有一部分能力能用。点开一行看具体是哪些。',
            '“Read only” may look but change nothing; “Part” may use only some of the row. Open a row to see which.',
          )}
        </li>
        <li>
          {t(
            '能用不等于对谁都能用：只有所有者看得到所有人的目标，其他人只看自己的；操作员只能审批自己有授权的系统。',
            'May use does not mean on everything: only the owner sees everyone’s goals, others see their own; an operator approves only on systems granted to them.',
          )}
        </li>
        <li>
          {t(
            '角色固定是这五个，不能自定义；一个工作区就是一个团队，不再分组。',
            'The five roles are fixed and cannot be customised; a workspace is one team, with no groups inside.',
          )}
        </li>
      </ul>
    </div>
  );
}

function MatrixRow({ row }: { readonly row: RoleMatrixRow }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Fragment>
      <tr data-testid={`role-matrix-row-${row.id}`}>
        <th scope="row" className="role-matrix-name">
          <button
            type="button"
            className="role-matrix-toggle"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size="s" />
            <span>{row.label}</span>
          </button>
        </th>
        {row.cells.map((cell) => (
          <td key={cell.role} data-role={cell.role} data-kind={cell.kind}>
            <CellText cell={cell} total={row.capabilities.length} />
          </td>
        ))}
      </tr>
      {open
        ? row.capabilities.map((capability) => (
            <tr key={capability.name} className="role-matrix-capability">
              <th scope="row" className="role-matrix-name">
                <span>{actionLabel(capability.name, t)}</span>
                <span className="mono">{capability.name}</span>
              </th>
              {MATRIX_ROLES.map((role) => (
                <td key={role}>
                  <Mark yes={capability.roles.has(role)} />
                </td>
              ))}
            </tr>
          ))
        : null}
    </Fragment>
  );
}

function CellText({ cell, total }: { readonly cell: RoleMatrixCell; readonly total: number }) {
  const t = useT();
  if (cell.kind === 'all') return <Mark yes />;
  if (cell.kind === 'none') return <Mark yes={false} />;
  return (
    <span className="role-matrix-part">
      <span>{cell.kind === 'read' ? t('只看', 'Read only') : t('部分', 'Part')}</span>
      <span className="text-3 tabular-nums">
        {cell.allowed}/{total}
      </span>
    </span>
  );
}

function Mark({ yes }: { readonly yes: boolean }) {
  const t = useT();
  return yes ? (
    <>
      <Icon name="check" size="s" />
      <span className="visually-hidden">{t('能', 'Yes')}</span>
    </>
  ) : (
    <>
      <span className="text-3" aria-hidden="true">
        —
      </span>
      <span className="visually-hidden">{t('不能', 'No')}</span>
    </>
  );
}
