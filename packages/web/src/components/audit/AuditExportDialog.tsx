import { useState } from 'react';
import { auditCsv } from '../../lib/audit-export.js';
import { type AuditRecordRow, downloadJson, downloadName } from '../../lib/audit.js';
import { downloadBlob } from '../../lib/download.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../kit/dialog.js';
import { Notice } from '../kit/notice.js';
import { useToast } from '../kit/toast.js';

export interface AuditExportDialogProps {
  readonly rows: readonly AuditRecordRow[];
  /** The records as the kernel gave them, for the JSON file; `rows` when they are the same. */
  readonly records?: readonly unknown[];
  /** The file's name begins with it; also says which audit this is (default the workspace's). */
  readonly name?: 'audit' | 'platform-audit';
  readonly filter: {
    readonly action?: string;
    readonly resourceType?: string;
    readonly resourceId?: string;
  };
  readonly readsShown: boolean;
  /** Older rows match too and are not loaded. */
  readonly more: boolean;
  readonly nameOf: (id: string) => string | undefined;
  readonly onClose: () => void;
}

/**
 * components/audit/AuditExportDialog (console redesign batch 9d, design round 4 page 5): the loaded
 * rows as a file the browser makes. It says before it does it what is in the file, and that this
 * export leaves no audit record (C-022 is the one that will).
 */
export function AuditExportDialog({
  rows,
  records = rows,
  name: prefix = 'audit',
  filter,
  readsShown,
  more,
  nameOf,
  onClose,
}: AuditExportDialogProps) {
  const t = useT();
  const toast = useToast();
  const [format, setFormat] = useState<'csv' | 'json'>('csv');

  function save(): void {
    const name = downloadName(
      prefix,
      filter.resourceId ?? filter.action ?? filter.resourceType ?? 'all',
    );
    const saved =
      format === 'json'
        ? downloadJson(name, {
            exportedAt: new Date().toISOString(),
            filter,
            readsShown,
            truncated: more,
            count: rows.length,
            items: records,
          })
        : downloadBlob(
            name.replace(/\.json$/, '.csv'),
            auditCsv(rows, nameOf, t),
            'text/csv;charset=utf-8',
          );
    toast.push({
      tone: saved ? 'ok' : 'warn',
      title: saved
        ? t(`已导出 ${rows.length} 条审计记录`, `Exported ${rows.length} audit records`)
        : t('浏览器不支持下载', 'Download not supported in this browser'),
    });
    onClose();
  }

  const options = [
    {
      value: 'csv',
      label: t('CSV，用表格软件打开', 'CSV, for a spreadsheet'),
    },
    {
      value: 'json',
      label: t('JSON，每条记录的全部字段', 'JSON, every field of each record'),
    },
  ] as const;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent data-testid="audit-export-dialog">
        <DialogHeader>
          <DialogTitle>{t('导出当前结果', 'Export these results')}</DialogTitle>
          <DialogDescription>
            {more
              ? t(
                  `当前筛选下已经加载的 ${rows.length} 条。更早的还没有加载，不在文件里；要一起导出，先「加载更多」。`,
                  `The ${rows.length} records loaded under this filter. Older ones are not loaded and not in the file; load more first to include them.`,
                )
              : t(
                  `当前筛选下的全部 ${rows.length} 条。`,
                  `All ${rows.length} records under this filter.`,
                )}
          </DialogDescription>
        </DialogHeader>
        <fieldset className="audit-export-formats">
          <legend className="visually-hidden">{t('文件格式', 'File format')}</legend>
          {options.map((option) => (
            <label key={option.value} className="checkbox">
              <input
                type="radio"
                name="audit-export-format"
                value={option.value}
                checked={format === option.value}
                onChange={() => setFormat(option.value)}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </fieldset>
        <Notice tone="warn" testId="audit-export-note">
          {prefix === 'platform-audit'
            ? t(
                '文件在浏览器里生成，这次导出本身不会记入审计。',
                'The browser makes this file, and this export itself is not audited.',
              )
            : t(
                '文件在浏览器里生成，这次导出本身不会记入审计。要交给外部审计归档，请展开一条记录，用「导出 PROV」导出它的溯源图，那次导出会记入审计。',
                'The browser makes this file, and this export itself is not audited. For an outside audit archive, open a record and use “Export PROV” for its provenance graph; that export is audited.',
              )}
        </Notice>
        <DialogFooter>
          <Button variant="primary" onClick={save} data-testid="audit-export-save">
            {t('导出', 'Export')}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t('取消', 'Cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
