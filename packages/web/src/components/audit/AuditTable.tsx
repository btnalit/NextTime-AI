import { type ReactNode, useState } from 'react';
import { auditResult, auditTime } from '../../lib/audit-result.js';
import { type AuditRecordRow, auditMigrationSource } from '../../lib/audit.js';
import { actionLabel } from '../../lib/capability-labels.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { auditResourceTypeLabel } from '../../lib/labels.js';
import { Button } from '../kit/button.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { Icon } from '../kit/icon.js';
import { StatusChip } from '../kit/status-chip.js';
import { ActingThroughChip } from './ActingThroughChip.js';
import { AuditFailedAfterCommitChip } from './AuditFailedAfterCommitChip.js';
import { AuditMigrationActor } from './AuditMigrationActor.js';
import { AuditPayloadNotes, auditPayloadNotes } from './AuditPayloadNotes.js';
import { AuditRefusedChip } from './AuditRefusedChip.js';
import { AuditUnchangedChip } from './AuditUnchangedChip.js';

export interface AuditTableProps {
  readonly rows: readonly AuditRecordRow[];
  /** A Principal's or an object's name; `undefined` while unknown. */
  readonly nameOf: (id: string) => string | undefined;
  /** S11 AA5a-2: the workspace a rejection breaker's row names. */
  readonly workspaceNames: ReadonlyMap<string, string>;
  /** What an open row shows (`AuditRowDetail`). */
  readonly detail: (row: AuditRecordRow) => ReactNode;
}

/**
 * components/audit/AuditTable (console redesign batch 9d, design round 4 page 5): the audit as one
 * table: when, who, through what, what they did, to what, and what came of it. A row's notes
 * (`AuditPayloadNotes`) stand under it without opening anything; opening it shows the rest.
 */
export function AuditTable({ rows, nameOf, workspaceNames, detail }: AuditTableProps) {
  const t = useT();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  function toggle(id: string): void {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  }

  const zone = rows[0] ? auditTime(rows[0].createdAt).zone : null;
  const columns: DataTableColumn<AuditRecordRow>[] = [
    {
      id: 'time',
      header: (
        <>
          {t('时间', 'Time')}
          {zone !== null ? <span className="text-3"> {zone}</span> : null}
        </>
      ),
      cell: (row) => {
        const time = auditTime(row.createdAt);
        return (
          <time
            className="audit-time"
            dateTime={row.createdAt}
            title={formatRelative(row.createdAt, t)}
            data-volatile=""
          >
            {time.zone === zone ? time.text : `${time.text} ${time.zone}`}
          </time>
        );
      },
    },
    {
      id: 'who',
      header: t('谁', 'Who'),
      cell: (row) => (
        <span className="audit-who">
          <AuditMigrationActor
            payload={row.payload}
            recordedUnder={
              row.resourceId === row.actorPrincipalId ? undefined : (
                <Name id={row.actorPrincipalId} name={nameOf(row.actorPrincipalId)} />
              )
            }
          >
            <Name id={row.actorPrincipalId} name={nameOf(row.actorPrincipalId)} />
          </AuditMigrationActor>
        </span>
      ),
    },
    {
      id: 'through',
      header: t('经由', 'Through'),
      cell: (row) =>
        // Legacy 740: no one's call, so it came through nothing.
        auditMigrationSource(row.payload) !== null ? (
          <span className="text-3">—</span>
        ) : (
          <ActingThroughChip
            bare
            actingThrough={row.actingThrough}
            actingName={row.actingName}
            payload={row.payload}
          />
        ),
    },
    {
      id: 'what',
      header: t('做了什么', 'What'),
      priority: 'primary',
      cell: (row) => <span className="audit-what">{actionLabel(row.action, t)}</span>,
    },
    {
      id: 'object',
      header: t('对象', 'Object'),
      cell: (row) => {
        const type = row.resourceType ? auditResourceTypeLabel(row.resourceType, t) : null;
        const name = row.resourceId ? nameOf(row.resourceId) : undefined;
        if (type === null && name === undefined) return <span className="text-3">—</span>;
        return (
          <span className="audit-object" data-testid="audit-object">
            {type !== null ? <span className={name ? 'text-3' : undefined}>{type}</span> : null}
            {name !== undefined ? <span>{name}</span> : null}
          </span>
        );
      },
    },
    {
      id: 'result',
      header: t('结果', 'Result'),
      priority: 'high',
      cell: (row) => <Result row={row} />,
    },
  ];

  return (
    <DataTable
      columns={columns}
      data={rows}
      getRowId={(row) => row.id}
      ariaLabel={t('审计记录', 'Audit records')}
      testId="audit-list"
      rowTestId={() => 'audit-row'}
      rowDataAttrs={(row) => ({ 'data-action': row.action })}
      rowClassName={(row) => (open.has(row.id) ? 'audit-row audit-row-open' : 'audit-row')}
      rowActions={(row) => {
        const label = actionLabel(row.action, t);
        return (
          <Button
            variant="ghost"
            size="s"
            className="audit-open"
            aria-expanded={open.has(row.id)}
            aria-controls={open.has(row.id) ? `audit-detail-${row.id}` : undefined}
            aria-label={t(`「${label}」的详情`, `Details of “${label}”`)}
            onClick={() => toggle(row.id)}
            data-testid="audit-row-toggle"
          >
            <Icon name="chevron-down" size="s" className="audit-open-icon" />
          </Button>
        );
      }}
      rowDetail={(row) => {
        if (!open.has(row.id) && auditPayloadNotes(row.payload, row.action) === null) return null;
        return (
          <div className="audit-under">
            <AuditPayloadNotes
              payload={row.payload}
              action={row.action}
              workspaceNames={workspaceNames}
            />
            {open.has(row.id) ? (
              <div
                id={`audit-detail-${row.id}`}
                className="audit-detail"
                data-testid="audit-row-detail"
              >
                {detail(row)}
              </div>
            ) : null}
          </div>
        );
      }}
    />
  );
}

function Name({ id, name }: { readonly id: string; readonly name: string | undefined }) {
  return name !== undefined ? (
    <span title={id}>{name}</span>
  ) : (
    <span className="mono text-3" title={id} data-volatile="">
      {shortId(id)}
    </span>
  );
}

function Result({ row }: { readonly row: AuditRecordRow }) {
  const t = useT();
  const result = auditResult(row);
  switch (result.kind) {
    case 'refused':
      return <AuditRefusedChip payload={row.payload} />;
    case 'failed_after_commit':
      return <AuditFailedAfterCommitChip payload={row.payload} />;
    case 'unchanged':
      return <AuditUnchangedChip payload={row.payload} />;
    case 'status':
      return <StatusChip machine={result.machine} status={result.status} size="s" />;
    case 'ok':
      return (
        <span className="chip chip-s chip-ok" data-testid="audit-ok">
          {t('成功', 'Done')}
        </span>
      );
    case 'none':
      return (
        <span className="text-3" data-testid="audit-no-result">
          —
        </span>
      );
  }
}
