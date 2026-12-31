import { auditResult } from '../../lib/audit-result.js';
import type { AuditRecordRow } from '../../lib/audit.js';
import { useT } from '../../lib/i18n.js';
import { StatusChip } from '../kit/status-chip.js';
import { AuditFailedAfterCommitChip } from './AuditFailedAfterCommitChip.js';
import { AuditRefusedChip } from './AuditRefusedChip.js';
import { AuditUnchangedChip } from './AuditUnchangedChip.js';

/** components/audit/AuditResultChip (console redesign batch 9d): what came of an audited act, the
 *  same in the table and in an object's history. */
export function AuditResultChip({ row }: { readonly row: AuditRecordRow }) {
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
