import { type ReactNode, type Ref, useMemo, useState } from 'react';
import {
  ACTING_THROUGH_OPTIONS,
  actingThroughFilterNote,
  actingThroughLabel,
} from '../../lib/acting-through.js';
import { useDebounced, usePickerOptions } from '../../lib/audit-id-picker.js';
import { type PickerSource, auditActorSource, resourceIdSource } from '../../lib/audit-pickers.js';
import { isAuditTimeBackwards, isAuditTimeSet } from '../../lib/audit-time.js';
import {
  AUDIT_RESOURCE_TYPES,
  type AuditEntry,
  auditActionSuggestions,
  auditFilterFromEntry,
  auditShowsReads,
  isEmptyFilter,
} from '../../lib/audit.js';
import { actionLabel } from '../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { shortId } from '../../lib/format.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { isUuidLike } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { auditResourceTypeLabel, principalShownName, roleLabel } from '../../lib/labels.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import { Combobox, type ComboboxOption } from '../kit/combobox.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterBar, FilterCheckbox, FilterField, FilterSelect } from '../kit/filter-bar.js';
import { AuditTimeFilter } from './AuditTimeFilter.js';

export interface AuditFiltersProps {
  readonly http: CapabilityCaller;
  readonly entry: AuditEntry;
  readonly onChange: (next: AuditEntry) => void;
  readonly principals: readonly PrincipalRow[] | undefined;
  /** `list_principals` was refused or failed: the actor comes from the audit's own recent rows. */
  readonly principalsUnavailable: boolean;
  /** A name for an id the pickers have not listed. */
  readonly nameOf: (id: string) => string | undefined;
  readonly showReadsRef: Ref<HTMLInputElement>;
  /** 「保存这组筛选」, at the bar's end. */
  readonly children?: ReactNode;
}

/**
 * components/audit/AuditFilters (console redesign batch 9d, design round 4 page 5): the audit's one
 * row of filters: who, what, which object, through what, when (C-021). Each applies as it changes and stands in
 * the address, so 「查看审计」 anywhere lands here with its filter visible and changeable.
 */
export function AuditFilters({
  http,
  entry,
  onChange,
  principals,
  principalsUnavailable,
  nameOf,
  showReadsRef,
  children,
}: AuditFiltersProps) {
  const t = useT();
  const filter = auditFilterFromEntry(entry);
  const showReads = auditShowsReads(entry);
  const resourceType = filter.resourceType ?? '';
  const resourceSource = useMemo(() => resourceIdSource(resourceType, t), [resourceType, t]);
  const actorSource = useMemo(() => auditActorSource(t), [t]);
  const actions = useMemo<readonly ComboboxOption[]>(
    () =>
      auditActionSuggestions().map((name) => ({
        value: name,
        label: actionLabel(name, t),
        secondary: name,
      })),
    [t],
  );

  /** A changed filter is a new question: the request the page was opened for is let go. */
  function change(patch: AuditEntry): void {
    onChange({
      actorPrincipalId: filter.actorPrincipalId,
      action: filter.action,
      resourceType: filter.resourceType,
      resourceId: filter.resourceId,
      actingThrough: filter.actingThrough,
      reads: entry.reads,
      within: entry.within,
      from: entry.from,
      to: entry.to,
      ...patch,
    });
  }

  const filtered = !isEmptyFilter(filter) || entry.reads !== undefined || isAuditTimeSet(entry);
  const actorName = (p: PrincipalRow) => principalShownName(p.displayName, t) ?? p.displayName;
  const actorSame = sameNameIds(principals, (p) => p.id, actorName);
  // Legacy 729 (#1193 UX P3): someone added back after a removal has two memberships of one name;
  // the disabled ones group at the bottom under their own label.
  const activeActors = (principals ?? []).filter((p) => !p.disabledAt);
  const disabledActors = (principals ?? []).filter((p) => p.disabledAt);
  const actorOption = (principal: PrincipalRow) => (
    <option key={principal.id} value={principal.id}>
      {withSameNameId(actorName(principal), principal.id, actorSame)} ·{' '}
      {roleLabel(principal.role, t)}
    </option>
  );
  const actor = filter.actorPrincipalId ?? '';

  return (
    <div className="audit-filters">
      <FilterBar
        testId="audit-filters"
        resetTestId="audit-filters-reset"
        onReset={filtered ? () => onChange({}) : undefined}
      >
        {principalsUnavailable ? (
          <PickerFilter
            http={http}
            id="audit-actor"
            label={t('谁', 'Who')}
            value={actor}
            onChange={(id) => change({ actorPrincipalId: id })}
            source={actorSource}
            nameOf={nameOf}
            placeholder={t('全部', 'Anyone')}
            footer={t(
              '你的角色看不到成员名单，这里列的是最近在审计里出现的人。',
              'Your role does not see the member list; these are the people in recent audit records.',
            )}
          />
        ) : (
          <FilterSelect
            id="audit-actor"
            label={t('谁', 'Who')}
            value={actor}
            onChange={(id) => change({ actorPrincipalId: id })}
            data-testid="audit-actor-select"
          >
            <option value="">{t('全部', 'Anyone')}</option>
            {activeActors.map(actorOption)}
            {disabledActors.length > 0 ? (
              <optgroup
                label={t(
                  '已移出和停用的（含之前的成员资格）',
                  'Removed and disabled (and earlier memberships)',
                )}
                data-testid="audit-actor-disabled"
              >
                {disabledActors.map(actorOption)}
              </optgroup>
            ) : null}
            {actor !== '' && !(principals ?? []).some((p) => p.id === actor) ? (
              <option value={actor}>{nameOf(actor) ?? shortId(actor)}</option>
            ) : null}
          </FilterSelect>
        )}
        <ActionFilter
          options={actions}
          value={filter.action ?? ''}
          onChange={(action) => change({ action, reads: undefined })}
        />
        <FilterSelect
          id="audit-resource-type"
          label={t('对象', 'Object')}
          value={resourceType}
          onChange={(type) => change({ resourceType: type, resourceId: undefined })}
        >
          <option value="">{t('全部', 'Any')}</option>
          {AUDIT_RESOURCE_TYPES.map((type) => (
            <option key={type} value={type}>
              {auditResourceTypeLabel(type, t)}
            </option>
          ))}
          {resourceType !== '' &&
          !(AUDIT_RESOURCE_TYPES as readonly string[]).includes(resourceType) ? (
            <option value={resourceType}>{resourceType}</option>
          ) : null}
        </FilterSelect>
        {resourceSource !== null || filter.resourceId !== undefined ? (
          <PickerFilter
            // Another kind is another list: what was typed for the last one goes.
            key={resourceType}
            http={http}
            id="audit-resource-id"
            label={t('哪一个', 'Which one')}
            value={filter.resourceId ?? ''}
            onChange={(id) => change({ resourceId: id })}
            source={resourceSource}
            nameOf={nameOf}
            placeholder={t('全部', 'Any')}
          />
        ) : null}
        <FilterSelect
          id="audit-acting-through"
          label={t('经由', 'Through')}
          value={filter.actingThrough ?? ''}
          onChange={(actingThrough) => change({ actingThrough })}
        >
          <option value="">{t('全部', 'Any')}</option>
          {ACTING_THROUGH_OPTIONS.map((value) => (
            <option key={value} value={value}>
              {actingThroughLabel(value, t)}
            </option>
          ))}
        </FilterSelect>
        <AuditTimeFilter value={entry} onChange={change} />
        <FilterCheckbox
          label={t('显示读操作', 'Show reads')}
          checked={showReads}
          onChange={(checked) => change({ reads: checked ? '1' : '0' })}
          inputRef={showReadsRef}
          data-testid="audit-show-reads-toggle"
        />
        {children}
      </FilterBar>
      {filter.actingThrough ? (
        <p className="text-3 text-small" data-testid="audit-acting-through-note">
          {actingThroughFilterNote(filter.actingThrough, t)}
        </p>
      ) : null}
      {isAuditTimeBackwards(entry) ? (
        <p className="text-warn text-small" data-testid="audit-time-backwards">
          {t(
            '「到」不晚于「从」，这段时间里不会有记录。',
            '“To” is not after “From”, so no record falls in between.',
          )}
        </p>
      ) : null}
    </div>
  );
}

/** What was typed, as a last choice of its own, once it can be a whole name or id: the kernel
 *  matches nothing less, and what the list offers is not everything it may hold. */
function withTyped(
  options: readonly ComboboxOption[],
  typed: string,
  whole: (text: string) => boolean,
  label: (text: string) => string,
): readonly ComboboxOption[] {
  const text = typed.trim();
  return !whole(text) || options.some((option) => option.value === text)
    ? options
    : [...options, { value: text, label: label(text), last: true }];
}

/** `approve_action`, `goal_run.pause`: never a word of a label. */
const isActionName = (text: string) => /^[a-z][a-z0-9]*([._][a-z0-9]+)+$/i.test(text);

/** An action by its label or its name; also 平台审计's (batch 10c). */
export function ActionFilter({
  id = 'audit-action',
  options,
  value,
  onChange,
}: {
  readonly id?: string;
  readonly options: readonly ComboboxOption[];
  readonly value: string;
  readonly onChange: (action: string) => void;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const known =
    value === '' || options.some((option) => option.value === value)
      ? options
      : [{ value, label: actionLabel(value, t), secondary: value }, ...options];
  return (
    <FilterField id={id} label={t('动作', 'Action')}>
      <Combobox
        id={id}
        options={withTyped(known, typed, isActionName, (text) =>
          t(`动作名就是「${text}」`, `The action named “${text}”`),
        )}
        value={value}
        onChange={onChange}
        inputValue={typed}
        onInputValueChange={setTyped}
        onBlur={() => setTyped('')}
        placeholder={t('全部', 'Any')}
        testId={id}
      />
    </FilterField>
  );
}

function PickerFilter({
  http,
  id,
  label,
  value,
  onChange,
  source,
  nameOf,
  placeholder,
  footer,
}: {
  readonly http: CapabilityCaller;
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (id: string) => void;
  readonly source: PickerSource | null;
  readonly nameOf: (id: string) => string | undefined;
  readonly placeholder: string;
  readonly footer?: string;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const { state, reload } = usePickerOptions(http, source, useDebounced(typed, 250));
  const loaded = useMemo<readonly ComboboxOption[]>(
    () =>
      (state.status === 'ready' ? state.result.options : []).map((option) => ({
        value: option.id,
        label: option.label,
        secondary: [
          option.detail,
          option.label.includes(shortId(option.id)) ? '' : shortId(option.id),
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    [state],
  );
  const known =
    value === '' || loaded.some((option) => option.value === value)
      ? loaded
      : [{ value, label: nameOf(value) ?? shortId(value) }, ...loaded];
  const degraded = state.status === 'ready' && state.result.degraded;
  return (
    <>
      <FilterField id={id} label={label}>
        <Combobox
          id={id}
          options={withTyped(known, typed, isUuidLike, (text) =>
            t(`编号就是「${text}」`, `The one with the id “${text}”`),
          )}
          value={value}
          onChange={onChange}
          inputValue={typed}
          onInputValueChange={setTyped}
          onBlur={() => setTyped('')}
          loading={state.status === 'loading'}
          placeholder={placeholder}
          emptyText={
            state.status === 'forbidden'
              ? t('你的角色读不到候选，请粘贴编号。', 'Your role cannot read these; paste an id.')
              : state.status === 'error'
                ? t('候选没有加载出来，请粘贴编号。', 'The list did not load; paste an id.')
                : (source?.emptyNote ??
                  t('还没有可选的，可以粘贴编号。', 'Nothing to pick yet; paste an id.'))
          }
          footer={
            footer ??
            (degraded
              ? t(
                  '你的角色读不到完整列表，这里列的是最近在审计里出现的。',
                  'Your role does not read the whole list; these appear in recent audit records.',
                )
              : undefined)
          }
          testId={id}
        />
      </FilterField>
      {state.status === 'error' ? (
        <div className="audit-filter-error">
          <ErrorBanner
            error={state.error}
            title={t('候选没有加载出来', 'Could not load the choices')}
            onRetry={reload}
            testId={`${id}-error`}
          />
        </div>
      ) : null}
    </>
  );
}
