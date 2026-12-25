import { useT } from '../../lib/i18n.js';
import {
  BLAST_RADIUS_TONES,
  type ChipStyle,
  OPERATION_MODE_TONES,
  PUBLISHABLE_TONES,
  labelText,
} from '../../lib/status-tone.js';
import { Button } from '../kit/button.js';
import { FilterBar, FilterSearch, FilterSelect } from '../kit/filter-bar.js';

/**
 * components/catalog/OperationFilters (console redesign batch 4b, design review P2-16): a workspace
 * with 128 Operations had only the list to scroll. The bar narrows it by text (name and
 * description), system, mode, impact and status, all on the rows already read — no new capability
 * call. A select is offered only when the rows hold more than one value for it, so a workspace with
 * one system shows no system select. The list then shows `OPERATION_PAGE` rows at a time with
 * 「再显示」 for the next page (`useOperationPage` in the tab).
 */

export interface OperationFilter {
  readonly query: string;
  /** `''` means any. */
  readonly gatekeeperId: string;
  readonly mode: string;
  readonly blastRadius: string;
  readonly status: string;
}

export const ANY_OPERATION: OperationFilter = {
  query: '',
  gatekeeperId: '',
  mode: '',
  blastRadius: '',
  status: '',
};

/** How many rows the list shows before 「再显示」. */
export const OPERATION_PAGE = 50;

export interface FilterableOperation {
  readonly gatekeeperId: string;
  readonly name: string;
  readonly status: string;
  readonly mode?: string;
  readonly blastRadius?: string;
  readonly description?: string;
}

export function isFiltering(filter: OperationFilter): boolean {
  return (
    filter.query.trim() !== '' ||
    filter.gatekeeperId !== '' ||
    filter.mode !== '' ||
    filter.blastRadius !== '' ||
    filter.status !== ''
  );
}

/** `shownName` is the name as the row shows it (the tag form), searched as well as the raw name. */
export function matchesOperation(
  row: FilterableOperation,
  filter: OperationFilter,
  shownName: (name: string) => string,
): boolean {
  if (filter.gatekeeperId !== '' && row.gatekeeperId !== filter.gatekeeperId) return false;
  if (filter.mode !== '' && row.mode !== filter.mode) return false;
  if (filter.blastRadius !== '' && row.blastRadius !== filter.blastRadius) return false;
  if (filter.status !== '' && row.status !== filter.status) return false;
  const query = filter.query.trim().toLocaleLowerCase();
  if (query === '') return true;
  return [row.name, shownName(row.name), row.description ?? ''].some((text) =>
    text.toLocaleLowerCase().includes(query),
  );
}

/** The values present in the rows, in the order the tone table lists them; unknown ones last. */
function presentValues(
  rows: readonly FilterableOperation[],
  pick: (row: FilterableOperation) => string | undefined,
  order: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    const value = pick(row);
    if (value !== undefined && value !== '') seen.add(value);
  }
  return [
    ...order.filter((value) => seen.has(value)),
    ...[...seen].filter((v) => !order.includes(v)),
  ];
}

export interface OperationFilterBarProps {
  readonly rows: readonly FilterableOperation[];
  readonly value: OperationFilter;
  readonly onChange: (next: OperationFilter) => void;
  /** A gate's option text, as the list rows name it: its name (with the short id where another
   *  gate has the same name), or its short id while the name is unknown — never a bare full id. */
  readonly gateLabel: (gatekeeperId: string) => string;
  readonly matched: number;
}

export function OperationFilterBar({
  rows,
  value,
  onChange,
  gateLabel,
  matched,
}: OperationFilterBarProps) {
  const t = useT();
  const gates = presentValues(rows, (row) => row.gatekeeperId, []);
  const modes = presentValues(rows, (row) => row.mode, Object.keys(OPERATION_MODE_TONES));
  const impacts = presentValues(rows, (row) => row.blastRadius, Object.keys(BLAST_RADIUS_TONES));
  const statuses = presentValues(rows, (row) => row.status, Object.keys(PUBLISHABLE_TONES));
  const set = (patch: Partial<OperationFilter>) => onChange({ ...value, ...patch });
  const tonedLabel = (tones: Readonly<Record<string, ChipStyle>>, key: string) => {
    const style = tones[key];
    return style ? labelText(style, t) : key;
  };
  const gateOptions = gates
    .map((id) => ({ id, label: gateLabel(id) }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return (
    <FilterBar
      testId="operation-filters"
      onReset={isFiltering(value) ? () => onChange(ANY_OPERATION) : undefined}
      resetTestId="operation-filter-clear"
      count={
        <span data-testid="operation-filter-count">
          {isFiltering(value)
            ? t(`${matched} / ${rows.length} 条`, `${matched} of ${rows.length}`)
            : t(`共 ${rows.length} 条`, `${rows.length} in all`)}
        </span>
      }
    >
      <FilterSearch
        label={t('搜索 Operation', 'Search operations')}
        value={value.query}
        onChange={(query) => set({ query })}
        placeholder={t('搜索名称或描述…', 'Search name or description…')}
        data-testid="operation-filter-search"
      />
      {gateOptions.length > 1 ? (
        <FilterSelect
          label={t('系统', 'System')}
          aria-label={t('按系统筛选', 'Filter by system')}
          value={value.gatekeeperId}
          onChange={(next) => set({ gatekeeperId: next })}
          data-testid="operation-filter-gate"
        >
          <option value="">{t('全部', 'All')}</option>
          {gateOptions.map((gate) => (
            <option key={gate.id} value={gate.id}>
              {gate.label}
            </option>
          ))}
        </FilterSelect>
      ) : null}
      {modes.length > 1 ? (
        <FilterSelect
          label={t('模式', 'Mode')}
          aria-label={t('按模式筛选', 'Filter by mode')}
          value={value.mode}
          onChange={(next) => set({ mode: next })}
          data-testid="operation-filter-mode"
        >
          <option value="">{t('全部', 'All')}</option>
          {modes.map((mode) => (
            <option key={mode} value={mode}>
              {tonedLabel(OPERATION_MODE_TONES, mode)}
            </option>
          ))}
        </FilterSelect>
      ) : null}
      {impacts.length > 1 ? (
        <FilterSelect
          label={t('影响级别', 'Impact')}
          aria-label={t('按影响级别筛选', 'Filter by impact')}
          value={value.blastRadius}
          onChange={(next) => set({ blastRadius: next })}
          data-testid="operation-filter-impact"
        >
          <option value="">{t('全部', 'All')}</option>
          {impacts.map((impact) => (
            <option key={impact} value={impact}>
              {tonedLabel(BLAST_RADIUS_TONES, impact)}
            </option>
          ))}
        </FilterSelect>
      ) : null}
      {statuses.length > 1 ? (
        <FilterSelect
          label={t('状态', 'Status')}
          aria-label={t('按状态筛选', 'Filter by status')}
          value={value.status}
          onChange={(next) => set({ status: next })}
          data-testid="operation-filter-status"
        >
          <option value="">{t('全部', 'All')}</option>
          {statuses.map((status) => (
            <option key={status} value={status}>
              {tonedLabel(PUBLISHABLE_TONES, status)}
            </option>
          ))}
        </FilterSelect>
      ) : null}
    </FilterBar>
  );
}

/** 「再显示」 under a capped list: how many more, and how many are left in all. */
export function ShowMoreRows({
  shown,
  total,
  onMore,
}: {
  readonly shown: number;
  readonly total: number;
  readonly onMore: () => void;
}) {
  const t = useT();
  if (shown >= total) return null;
  const next = Math.min(OPERATION_PAGE, total - shown);
  return (
    <div className="list-show-more">
      <Button variant="secondary" onClick={onMore} data-testid="operation-show-more">
        {t(`再显示 ${next} 条`, `Show ${next} more`)}
      </Button>
      <span className="text-3 text-small">
        {t(`已显示 ${shown} / ${total} 条`, `Showing ${shown} of ${total}`)}
      </span>
    </div>
  );
}
