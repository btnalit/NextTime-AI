import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type AuditEntry, auditHref } from '../../lib/audit.js';
import { useT } from '../../lib/i18n.js';
import {
  SAVED_FILTERS_MAX,
  SAVED_FILTER_NAME_MAX,
  type SavedAuditFilter,
  loadSavedAuditFilters,
  removeSavedAuditFilter,
  saveAuditFilter,
} from '../../lib/saved-audit-filters.js';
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
import { useToast } from '../kit/toast.js';

/** The kept filter sets of `principalId` (this browser's), and what changes them. */
export function useSavedAuditFilters(principalId: string | null) {
  const [sets, setSets] = useState<readonly SavedAuditFilter[]>([]);
  useEffect(() => {
    setSets(principalId === null ? [] : loadSavedAuditFilters(principalId));
  }, [principalId]);
  return {
    sets,
    save(name: string, entry: AuditEntry): boolean {
      if (principalId === null) return false;
      const saved = saveAuditFilter(principalId, name, entry);
      if (saved) setSets(loadSavedAuditFilters(principalId));
      return saved;
    },
    remove(name: string): void {
      if (principalId === null) return;
      removeSavedAuditFilter(principalId, name);
      setSets(loadSavedAuditFilters(principalId));
    },
  };
}

/** The kept sets as links above the table: each is the address of its filtered list. */
export function SavedAuditFilterList({
  sets,
  current,
  onRemove,
}: {
  readonly sets: readonly SavedAuditFilter[];
  readonly current: AuditEntry;
  readonly onRemove: (name: string) => void;
}) {
  const t = useT();
  const list = useRef<HTMLUListElement>(null);
  if (sets.length === 0) return null;
  const here = auditHref(current);
  return (
    <div className="audit-saved" data-testid="audit-saved">
      <span className="text-3 text-small" id="audit-saved-label">
        {t('保存的筛选', 'Saved filters')}
      </span>
      <ul className="pick-chips" ref={list} aria-labelledby="audit-saved-label">
        {sets.map((set) => (
          <li key={set.name} className="pick-chip">
            <a href={set.href} aria-current={set.href === here ? 'true' : undefined}>
              {set.name}
            </a>
            <button
              type="button"
              className="pick-chip-remove"
              aria-label={t(
                `删除保存的筛选「${set.name}」`,
                `Delete the saved filter “${set.name}”`,
              )}
              onClick={() => {
                onRemove(set.name);
                // The button goes with its set: focus stays among the ones left, else on the page's
                // first filter.
                requestAnimationFrame(() => {
                  const next =
                    list.current?.querySelector<HTMLElement>('a') ??
                    document.getElementById('audit-actor');
                  next?.focus();
                });
              }}
            >
              <span aria-hidden>×</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 「保存这组筛选」: asks for a name and says where the set lives. */
export function SaveAuditFilterButton({
  sets,
  onSave,
}: {
  readonly sets: readonly SavedAuditFilter[];
  readonly onSave: (name: string) => boolean;
}) {
  const t = useT();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const trimmed = name.trim();
  const replaces = sets.some((set) => set.name === trimmed);
  // One more than the browser keeps: the oldest gives way, and which one is said beforehand.
  const gone = !replaces && sets.length >= SAVED_FILTERS_MAX ? sets[0] : undefined;

  function close(): void {
    setOpen(false);
    setName('');
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (trimmed === '') return;
    const saved = onSave(trimmed);
    toast.push({
      tone: saved ? 'ok' : 'warn',
      title: saved
        ? t(`已保存筛选「${trimmed}」`, `Saved the filter “${trimmed}”`)
        : t('这个浏览器不让保存', 'This browser does not store it'),
    });
    close();
  }

  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)} data-testid="audit-save-filter">
        <Icon name="plus" size="s" />
        {t('保存这组筛选', 'Save these filters')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent data-testid="audit-save-filter-dialog">
          <DialogHeader>
            <DialogTitle>{t('保存这组筛选', 'Save these filters')}</DialogTitle>
            <DialogDescription>
              {t(
                '只存在这个浏览器里，换一台电脑看不到。存的是筛选条件，不是审计记录。',
                'Kept in this browser only; another computer does not have it. It holds the filters, not the records.',
              )}
            </DialogDescription>
          </DialogHeader>
          <form className="stack" onSubmit={handleSubmit}>
            <Field
              id="audit-save-filter-name"
              label={t('名字', 'Name')}
              hint={
                replaces
                  ? t('已经有同名的，会换成现在这组。', 'One of this name exists; it is replaced.')
                  : gone !== undefined
                    ? t(
                        `最多存 ${SAVED_FILTERS_MAX} 组，已经满了：保存后最早的「${gone.name}」会被删掉。`,
                        `${SAVED_FILTERS_MAX} sets are kept at most. Saving this one deletes the oldest, “${gone.name}”.`,
                      )
                    : undefined
              }
            >
              <input
                id="audit-save-filter-name"
                className="input"
                value={name}
                maxLength={SAVED_FILTER_NAME_MAX}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('例如：本周的高影响批准', 'e.g. High-impact approvals')}
                autoComplete="off"
              />
            </Field>
            <DialogFooter>
              {/* ux-lint-allow-disabled: one field — no name typed yet. */}
              <Button type="submit" variant="primary" disabled={trimmed === ''}>
                {t('保存', 'Save')}
              </Button>
              <Button variant="ghost" onClick={close}>
                {t('取消', 'Cancel')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
