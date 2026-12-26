import { getCapability } from '@nexttime/shared';
import {
  type AuditRecordRow,
  auditFailedAfterCommit,
  auditMigrationSource,
  auditRefusal,
  auditUnchanged,
} from './audit.js';
import { formatDateTimeSecondsRange } from './format.js';
import type { Translate } from './i18n.js';
import { type StatusMachine, labelText, statusChipStyle } from './status-tone.js';

/** What an audit row says came of the act (console batch 9d, the table's 结果 column). `status` is
 *  where a transition left the thing it moved: a request that now waits for approval did not
 *  "succeed". `none` is a row that records no outcome (a background note): the column stays empty
 *  rather than claim one. */
export type AuditResult =
  | { readonly kind: 'refused' | 'failed_after_commit' | 'unchanged' | 'ok' | 'none' }
  | { readonly kind: 'status'; readonly machine: StatusMachine; readonly status: string };

const RESOURCE_MACHINES: Readonly<Record<string, StatusMachine>> = {
  action_request: 'actionRequest',
  task: 'task',
  worker_run: 'workerRun',
  connection_request: 'connectionRequest',
  goal_run: 'goalRun',
  step_run: 'stepRun',
  step_approval: 'stepApproval',
};

export function auditResult(
  row: Pick<AuditRecordRow, 'action' | 'resourceType' | 'payload'>,
): AuditResult {
  if (auditRefusal(row.payload) !== null) return { kind: 'refused' };
  if (auditFailedAfterCommit(row.payload) !== null) return { kind: 'failed_after_commit' };
  if (auditUnchanged(row.payload)) return { kind: 'unchanged' };
  const status = row.payload?.resultingStatus;
  if (typeof status === 'string' && row.resourceType !== null) {
    const machine = Object.hasOwn(RESOURCE_MACHINES, row.resourceType)
      ? RESOURCE_MACHINES[row.resourceType]
      : undefined;
    if (machine !== undefined) return { kind: 'status', machine, status };
  }
  // A call is audited in its own transaction, after it was done (`dispatch.ts`); one that failed
  // leaves no row, and one that was refused says so above.
  if (getCapability(row.action) !== undefined && auditMigrationSource(row.payload) === null) {
    return { kind: 'ok' };
  }
  return { kind: 'none' };
}

/** The result in words, for the exported table. */
export function auditResultText(result: AuditResult, t: Translate): string {
  switch (result.kind) {
    case 'refused':
      return t('被拦下', 'Refused');
    case 'failed_after_commit':
      return t('提交后失败', 'Failed after commit');
    case 'unchanged':
      return t('未改变', 'No change');
    case 'ok':
      return t('成功', 'Done');
    case 'status':
      return labelText(statusChipStyle(result.machine, result.status), t);
    case 'none':
      return '';
  }
}

/** A row's time to the second, with the zone apart: the column names the zone once. */
export function auditTime(iso: string): { readonly text: string; readonly zone: string | null } {
  const full = formatDateTimeSecondsRange(iso);
  const zoneAt = full.lastIndexOf(' (');
  return zoneAt === -1
    ? { text: full, zone: null }
    : { text: full.slice(0, zoneAt), zone: full.slice(zoneAt + 2, -1) };
}
