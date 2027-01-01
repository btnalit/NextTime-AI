import { actingThroughLabel } from './acting-through.js';
import { auditResult, auditResultText } from './audit-result.js';
import { type AuditRecordRow, auditRefusal, auditResourceName } from './audit.js';
import { recordActionLabel } from './capability-labels.js';
import { auditPayloadShown } from './format.js';
import type { Translate } from './i18n.js';
import { auditResourceTypeLabel } from './labels.js';

/** One CSV cell. A value a spreadsheet would run as a formula (it starts with `=`, `+`, `-`, `@`, a
 *  tab or a return) gets a leading apostrophe: names and reasons in the audit are other people's
 *  text. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * lib/audit-export (console batch 9d): the loaded audit rows as a CSV made in the browser. The
 * columns are the page's own, then the raw values an auditor matches on (action name, ids) and the
 * payload as the page shows it (`auditPayloadShown`: secret-named fields stay masked). Starts with
 * a byte order mark, so a spreadsheet reads the Chinese as UTF-8.
 */
export function auditCsv(
  rows: readonly AuditRecordRow[],
  nameOf: (id: string) => string | undefined,
  t: Translate,
): string {
  const header = [
    t('时间', 'Time'),
    t('谁', 'Who'),
    t('经由', 'Through'),
    t('做了什么', 'What'),
    t('对象', 'Object'),
    t('结果', 'Result'),
    t('被拦下的代码', 'Refusal code'),
    t('动作名', 'Action name'),
    t('账号编号', 'Account id'),
    t('对象类型', 'Object type'),
    t('对象编号', 'Object id'),
    t('记录编号', 'Record id'),
    t('负载', 'Payload'),
  ];
  const lines = rows.map((row) => [
    row.createdAt,
    nameOf(row.actorPrincipalId) ?? '',
    [actingThroughLabel(row.actingThrough, t), row.actingName].filter(Boolean).join(' · '),
    recordActionLabel(row, t),
    (row.resourceId ? nameOf(row.resourceId) : auditResourceName(row)) ??
      (row.resourceType ? auditResourceTypeLabel(row.resourceType, t) : ''),
    auditResultText(auditResult(row), t),
    auditRefusal(row.payload)?.code ?? '',
    row.action,
    row.actorPrincipalId,
    row.resourceType ?? '',
    row.resourceId ?? '',
    row.id,
    JSON.stringify(auditPayloadShown(row.payload)),
  ]);
  return `\uFEFF${[header, ...lines].map((line) => line.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
