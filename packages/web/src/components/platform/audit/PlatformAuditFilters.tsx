import type { PlatformWorkspaceWire, UserWire } from '@nexttime/shared';
import { type RefObject, useEffect, useMemo, useState } from 'react';
import { useCapabilityList } from '../../../hooks/useCapability.js';
import {
  ACTING_THROUGH_OPTIONS,
  actingThroughFilterNote,
  actingThroughLabel,
} from '../../../lib/acting-through.js';
import { useDebounced } from '../../../lib/audit-id-picker.js';
import { platformAuditActionSuggestions } from '../../../lib/audit-pickers.js';
import { isAuditTimeBackwards } from '../../../lib/audit-time.js';
import { actionLabel } from '../../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../../lib/clients.js';
import { isForbiddenError } from '../../../lib/errors.js';
import { shortId } from '../../../lib/format.js';
import { useT } from '../../../lib/i18n.js';
import { type PlatformAuditEntry, platformAuditShowsReads } from '../../../lib/platform-audit.js';
import { sameNameIds, withSameNameId } from '../../../lib/same-name.js';
import { ActionFilter } from '../../audit/AuditFilters.js';
import { AuditTimeFilter } from '../../audit/AuditTimeFilter.js';
import { Combobox, type ComboboxOption } from '../../kit/combobox.js';
import { ErrorBanner } from '../../kit/error-banner.js';
import { FilterBar, FilterCheckbox, FilterField, FilterSelect } from '../../kit/filter-bar.js';

const USER_SEARCH_LIMIT = 50;
const USER_SEARCH_DEBOUNCE_MS = 250;

export interface PlatformAuditFiltersProps {
  readonly http: CapabilityCaller;
  readonly entry: PlatformAuditEntry;
  readonly onChange: (next: PlatformAuditEntry) => void;
  readonly workspaces: readonly PlatformWorkspaceWire[];
  /** A user's name, once any read has given it. */
  readonly userName: (id: string) => string | undefined;
  /** Users a search found: the rows and the picked choice keep their names after it moves on. */
  readonly onUsers: (users: readonly UserWire[]) => void;
  readonly showReadsRef: RefObject<HTMLInputElement>;
}

/**
 * components/platform/audit/PlatformAuditFilters (console redesign batch 10c, design round 4 page 7):
 * the workspace audit's filter row with the platform's own dimensions: who, what, to which user, to
 * which workspace, through what, when. A choice takes effect at once and is written into the address.
 */
export function PlatformAuditFilters({
  http,
  entry,
  onChange,
  workspaces,
  userName,
  onUsers,
  showReadsRef,
}: PlatformAuditFiltersProps) {
  const t = useT();
  const actions = useMemo<readonly ComboboxOption[]>(
    () =>
      platformAuditActionSuggestions().map((name) => ({
        value: name,
        label: actionLabel(name, t),
        secondary: name,
      })),
    [t],
  );
  const change = (patch: PlatformAuditEntry) => onChange({ ...entry, ...patch });
  const filtered = Object.values(entry).some((value) => value !== undefined && value !== '');
  const same = sameNameIds(
    workspaces,
    (row) => row.id,
    (row) => row.name,
  );
  const workspace = entry.targetWorkspaceId ?? '';
  const directory = useCapabilityList<UserWire>(http, 'list_users', {});
  const listed = directory.state.status === 'ready' ? directory.state.data.items : undefined;
  useEffect(() => {
    if (listed !== undefined) onUsers(listed);
  }, [listed, onUsers]);
  const directoryError = directory.state.status === 'error' ? directory.state.error : null;
  const userProps = { http, listed, readable: directoryError === null, userName, onUsers };

  return (
    <div className="audit-filters">
      <FilterBar
        testId="platform-audit-filter-form"
        resetTestId="platform-audit-reset"
        onReset={filtered ? () => onChange({}) : undefined}
      >
        <UserFilter
          {...userProps}
          id="platform-audit-actor"
          label={t('谁', 'Who')}
          value={entry.actorUserId ?? ''}
          onChange={(actorUserId) => change({ actorUserId })}
        />
        <ActionFilter
          id="platform-audit-action"
          options={actions}
          value={entry.action ?? ''}
          onChange={(action) => change({ action, reads: undefined })}
        />
        <UserFilter
          {...userProps}
          id="platform-audit-target-user"
          label={t('目标用户', 'Target user')}
          value={entry.targetUserId ?? ''}
          onChange={(targetUserId) => change({ targetUserId })}
        />
        <FilterSelect
          id="platform-audit-target-workspace"
          label={t('目标工作区', 'Target workspace')}
          value={workspace}
          onChange={(targetWorkspaceId) => change({ targetWorkspaceId })}
        >
          <option value="">{t('全部', 'Any')}</option>
          {workspaces.map((row) => (
            <option key={row.id} value={row.id}>
              {withSameNameId(row.name, row.id, same)}
            </option>
          ))}
          {workspace !== '' && !workspaces.some((row) => row.id === workspace) ? (
            <option value={workspace}>{shortId(workspace)}</option>
          ) : null}
        </FilterSelect>
        <FilterSelect
          id="platform-audit-acting-through"
          label={t('经由', 'Through')}
          value={entry.actingThrough ?? ''}
          onChange={(actingThrough) => change({ actingThrough })}
        >
          <option value="">{t('全部', 'Any')}</option>
          {ACTING_THROUGH_OPTIONS.map((value) => (
            <option key={value} value={value}>
              {actingThroughLabel(value, t)}
            </option>
          ))}
        </FilterSelect>
        <AuditTimeFilter idPrefix="platform-audit" value={entry} onChange={change} />
        <FilterCheckbox
          label={t('显示读操作', 'Show reads')}
          checked={platformAuditShowsReads(entry)}
          onChange={(checked) => change({ reads: checked ? '1' : '0' })}
          inputRef={showReadsRef}
          data-testid="platform-audit-show-reads-toggle"
        />
      </FilterBar>
      {directoryError === null ? null : isForbiddenError(directoryError) ? (
        <p className="field-hint">
          {t(
            '无权读取用户目录，请粘贴用户 ID。',
            'The user directory is not readable — paste a user id.',
          )}
        </p>
      ) : (
        <ErrorBanner
          error={directoryError}
          title={t('无法读取用户目录', 'Could not load the user directory')}
          onRetry={() => void directory.reload()}
          testId="platform-audit-users-error"
        />
      )}
      {entry.actingThrough ? (
        <p className="text-3 text-small" data-testid="platform-audit-acting-through-note">
          {actingThroughFilterNote(entry.actingThrough, t)}
        </p>
      ) : null}
      {isAuditTimeBackwards(entry) ? (
        <p className="text-warn text-small" data-testid="platform-audit-time-backwards">
          {t(
            '「到」不晚于「从」，这段时间里不会有记录。',
            '“To” is not after “From”, so no record falls in between.',
          )}
        </p>
      ) : null}
    </div>
  );
}

/** One user, found by typing: `list_users{query}` matches a login or a display name, so any user is
 *  reachable past the directory's first page. An id box when the directory cannot be read. */
function UserFilter({
  http,
  id,
  label,
  value,
  onChange,
  listed,
  readable,
  userName,
  onUsers,
}: {
  readonly http: CapabilityCaller;
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (id: string) => void;
  /** The directory's first page, once read. */
  readonly listed: readonly UserWire[] | undefined;
  readonly readable: boolean;
  readonly userName: (id: string) => string | undefined;
  readonly onUsers: (users: readonly UserWire[]) => void;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const [pasted, setPasted] = useState(value);
  const query = useDebounced(typed.trim(), USER_SEARCH_DEBOUNCE_MS);
  const searching = query !== '';
  const params = useMemo(() => ({ query: query.slice(0, 100), limit: USER_SEARCH_LIMIT }), [query]);
  const search = useCapabilityList<UserWire>(http, 'list_users', params, { enabled: searching });
  const matched =
    searching && search.state.status === 'ready' ? search.state.data.items : undefined;
  useEffect(() => {
    if (matched !== undefined) onUsers(matched);
  }, [matched, onUsers]);

  if (!readable) {
    return (
      <FilterField id={id} label={label}>
        <input
          className="input input-mono"
          id={id}
          value={pasted}
          onChange={(event) => setPasted(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onChange(pasted.trim());
          }}
          onBlur={() => {
            if (pasted.trim() !== value) onChange(pasted.trim());
          }}
          placeholder={t('粘贴用户 ID', 'Paste a user id')}
          data-testid={`${id}-input`}
        />
      </FilterField>
    );
  }

  const found = searching ? matched : listed;
  const options = (found ?? []).map((user) => ({
    value: user.id,
    label: `${user.displayName} (${user.login})`,
  }));
  if (value !== '' && !options.some((option) => option.value === value)) {
    options.unshift({ value, label: userName(value) ?? shortId(value) });
  }
  return (
    <>
      <FilterField id={id} label={label}>
        <Combobox
          id={id}
          options={options}
          value={value}
          onChange={onChange}
          inputValue={typed}
          onInputValueChange={setTyped}
          onBlur={() => setTyped('')}
          loading={searching ? search.state.status === 'loading' : listed === undefined}
          placeholder={t('全部，可搜登录名或名称', 'Any, or search by login or name')}
          emptyText={
            searching
              ? t('没有匹配的用户。', 'No matching users.')
              : t('还没有用户。', 'No users yet.')
          }
          testId={`${id}-select`}
        />
      </FilterField>
      {searching && search.state.status === 'error' ? (
        <div className="audit-filter-error">
          <ErrorBanner
            error={search.state.error}
            title={t('无法搜索用户', 'Could not search users')}
            onRetry={() => void search.reload()}
            testId={`${id}-search-error`}
          />
        </div>
      ) : null}
    </>
  );
}
