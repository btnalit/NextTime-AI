import type { TriggerStatus, TriggerWire } from '@nexttime/shared';
import { useMemo, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import {
  actionText,
  formatInZone,
  scheduleText,
  triggerHeld,
  triggerPauseText,
  triggerRunNote,
} from '../../lib/triggers.js';
import { usePrincipalNames } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { List, ListRow } from '../kit/list-row.js';
import { PageHeader } from '../kit/page-header.js';
import { Select } from '../kit/select.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { TasksTabs } from './TasksTabs.js';
import { useTriggerReader } from './useTriggerReader.js';

export interface TriggersPageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  readonly onOpen: (triggerId: string) => void;
}

type Filter = 'all' | 'active' | 'paused' | 'ended' | 'deleted';

/** What each filter asks `list_triggers` for (`all`: every one but the deleted and discarded). */
const FILTER_STATUS: Readonly<Record<Filter, readonly TriggerStatus[] | undefined>> = {
  all: undefined,
  active: ['active'],
  paused: ['paused'],
  ended: ['ended'],
  deleted: ['deleted', 'discarded'],
};

/** The creator filter's "everyone" value — not a principal id. */
const ANY_CREATOR = '';

/**
 * components/triggers/TriggersPage (S11 TR2b, C-006): 定时任务 — the scheduled tasks the reader may
 * see (`list_triggers`): a member or builder their own, an operator or a workspace owner every one
 * of the workspace. Each row says whether it is on, why it is paused (and whether an owner holds
 * it), what it starts, when it runs next and what its last run did. Opening one goes to its own
 * page (`TriggerDetailPage`); 新建定时任务 opens the form (`TriggerFormPage`), offered to a builder
 * or an owner — a scheduled task starts a goal from a published Procedure, which only they may
 * (`create_trigger`; a member's 「一段话」 kind comes with TR3b).
 *
 * The list follows the reader's own scheduled tasks live (`trigger.updated` / `trigger.run` are
 * pushed to the creator); someone else's — an owner looking across the workspace — on 刷新 or a
 * reconnect.
 */
export function TriggersPage({ http, pushes, onOpen }: TriggersPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  const reader = useTriggerReader(http);
  const [filter, setFilter] = useState<Filter>('all');
  const status = FILTER_STATUS[filter];
  const triggers = useCapabilityList<TriggerWire>(http, 'list_triggers', status ? { status } : {}, {
    enabled: can('list_triggers') === true,
    pushes,
    reloadOn: ['triggerUpdated', 'triggerRun'],
  });
  const principalNames = usePrincipalNames(http);
  const [creator, setCreator] = useState<string>(ANY_CREATOR);

  const allRows = triggers.state.status === 'ready' ? triggers.state.data.items : [];
  const creators = useMemo(() => [...new Set(allRows.map((row) => row.createdBy))], [allRows]);
  const rows =
    creator === ANY_CREATOR ? allRows : allRows.filter((row) => row.createdBy === creator);
  const creatorSame = sameNameIds(
    creators,
    (id) => id,
    (id) => principalNames.get(id) ?? shortId(id),
  );
  const refreshing = triggers.state.status === 'ready' && triggers.state.refreshing;
  // TR3b: any member makes a sentence's; a Procedure's takes builder or above (the form offers it).
  const mayCreate =
    can('create_trigger') !== false && reader.roleKnown && canOpen(hrefs.newTrigger()) !== false;

  return (
    <div className="page triggers-page">
      <PageHeader
        breadcrumb={breadcrumbFor('tasks', t)}
        title={t('定时任务', 'Scheduled tasks')}
        description={
          reader.seesOnlyOwn
            ? t(
                '按时间表自动发起的目标。每次都用创建人的身份，在预算内运行。你只能看到自己建的。',
                'Goals started on a schedule, each run as its creator and within its budget. You see only the ones you made.',
              )
            : t(
                '按时间表自动发起的目标。每次都用创建人的身份，在预算内运行。',
                'Goals started on a schedule, each run as its creator and within its budget.',
              )
        }
        more={
          reader.seesOnlyOwn
            ? t(
                '按时间表建目标：运行一个已发布的流程，或把一段话交给只读 Worker。每次都以创建人的名义、在预算内运行，结果写回它的对话。你只能看到自己建的。',
                'Start a goal on a schedule: run a published Procedure, or hand a sentence to the read-only Worker. Each run is in its creator’s name and within its budget, and reports back to its conversation. You see only the ones you made.',
              )
            : t(
                '按时间表建目标：运行一个已发布的流程，或把一段话交给只读 Worker。每次都以创建人的名义、在预算内运行，结果写回它的对话。',
                'Start a goal on a schedule: run a published Procedure, or hand a sentence to the read-only Worker. Each run is in its creator’s name and within its budget, and reports back to its conversation.',
              )
        }
        primaryAction={
          mayCreate ? (
            <Button variant="primary" asChild>
              <a href={hrefs.newTrigger()} data-testid="trigger-new">
                {t('新建定时任务', 'New scheduled task')}
              </a>
            </Button>
          ) : undefined
        }
        actions={
          <Button
            variant="ghost"
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={() => void triggers.reload()}
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />
      <TasksTabs value="triggers" />

      <div className="page-toolbar row-wrap">
        <Tabs<Filter>
          ariaLabel={t('按状态筛选定时任务', 'Filter scheduled tasks')}
          value={filter}
          onChange={(next) => {
            setFilter(next);
            setCreator(ANY_CREATOR);
          }}
          options={[
            { value: 'all', label: t('全部', 'All') },
            { value: 'active', label: t('生效中', 'Active') },
            { value: 'paused', label: t('已暂停', 'Paused') },
            { value: 'ended', label: t('已结束', 'Ended') },
            { value: 'deleted', label: t('已删除', 'Deleted') },
          ]}
        />
        {creators.length > 1 ? (
          <Select
            className="select-fit"
            aria-label={t('按创建人筛选', 'Filter by creator')}
            value={creator}
            onChange={(event) => setCreator(event.target.value)}
            data-testid="triggers-creator-filter"
          >
            <option value={ANY_CREATOR}>{t('所有创建人', 'Every creator')}</option>
            {creators.map((id) => (
              <option key={id} value={id}>
                {withSameNameId(principalNames.get(id) ?? shortId(id), id, creatorSame)}
              </option>
            ))}
          </Select>
        ) : null}
      </div>

      {triggers.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载定时任务…', 'Loading scheduled tasks')}
          testId="triggers-loading"
        />
      ) : triggers.state.status === 'error' ? (
        <ErrorBanner
          error={triggers.state.error}
          title={t('无法加载定时任务', 'Could not load scheduled tasks')}
          onRetry={() => void triggers.reload()}
          testId="triggers-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          title={
            filter === 'all' && allRows.length === 0
              ? t('还没有定时任务', 'No scheduled tasks yet')
              : t('没有符合筛选的定时任务', 'No scheduled tasks match this filter')
          }
          body={
            filter !== 'all' || allRows.length > 0 ? undefined : mayCreate ? (
              // The header already says what one is (#1718 UX P3-2); the button's name stays whole.
              <>
                {t('点右上角', 'Choose ')}
                <span className="no-wrap">{t('「新建定时任务」', 'New scheduled task')}</span>
                {reader.mayRunProcedures
                  ? t(
                      '：选一个已发布的流程或写一段话，再写时间表。',
                      ' at the top right: pick a published Procedure or write a sentence, then set its schedule.',
                    )
                  : t(
                      '：写一段要只读 Worker 定时去做的事，再写时间表。',
                      ' at the top right: write what the read-only Worker is to do, then set its schedule.',
                    )}
              </>
            ) : (
              t(
                '建定时任务要有成员或以上的角色。',
                'Making a scheduled task takes the member role or above.',
              )
            )
          }
          testId="triggers-empty"
        />
      ) : (
        <div className="stack-s">
          {triggers.state.refreshError ? (
            <ErrorBanner
              error={triggers.state.refreshError}
              onRetry={() => void triggers.reload()}
            />
          ) : null}
          <List ariaLabel={t('定时任务', 'Scheduled tasks')} testId="triggers-list">
            {rows.map((row) => (
              <TriggerRow
                key={row.id}
                trigger={row}
                creatorName={
                  reader.seesAll
                    ? withSameNameId(
                        principalNames.get(row.createdBy) ?? shortId(row.createdBy),
                        row.createdBy,
                        creatorSame,
                      )
                    : null
                }
                pauseText={triggerPauseText(
                  row,
                  reader.principalId,
                  (id) => principalNames.get(id) ?? null,
                  t,
                )}
                onOpen={onOpen}
              />
            ))}
          </List>
          {triggers.state.data.nextCursor !== undefined ? (
            <Button
              variant="secondary"
              size="s"
              aria-busy={triggers.loadingMore}
              disabled={triggers.loadingMore}
              onClick={() => void triggers.loadMore()}
              data-testid="triggers-more"
            >
              {t('加载更多', 'Load more')}
            </Button>
          ) : null}
          {triggers.loadMoreError ? (
            <ErrorBanner error={triggers.loadMoreError} onRetry={() => void triggers.loadMore()} />
          ) : null}
        </div>
      )}
    </div>
  );
}

function TriggerRow({
  trigger,
  creatorName,
  pauseText,
  onOpen,
}: {
  readonly trigger: TriggerWire;
  /** Shown to a reader who sees everyone's; `null` for one who sees only their own. */
  readonly creatorName: string | null;
  /** Why it is paused, and by whom when a person paused it (`triggerPauseText`). */
  readonly pauseText: string | null;
  readonly onOpen: (triggerId: string) => void;
}) {
  const t = useT();
  const held = triggerHeld(trigger);
  const lastRun = trigger.lastRun;
  const lastNote = lastRun ? triggerRunNote(lastRun, t, trigger.action.kind) : null;
  return (
    <ListRow
      testId="trigger-row"
      accent={
        trigger.status === 'paused'
          ? 'warn'
          : lastRun !== null && lastRun.outcome === 'failed'
            ? 'danger'
            : undefined
      }
      onSelect={() => onOpen(trigger.id)}
    >
      <span className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <span className="row-wrap">
          <span className="font-medium truncate">{trigger.name}</span>
          <StatusChip machine="trigger" status={trigger.status} size="s" />
          {pauseText !== null ? (
            <span className="text-small text-warn" data-testid="trigger-row-pause-reason">
              {pauseText}
              {/* A person's pause already says it is a hold. */}
              {held && trigger.pauseReason !== 'requested'
                ? t('（所有者锁定）', ' (owner hold)')
                : ''}
            </span>
          ) : null}
          {trigger.pendingRevision !== null && trigger.status !== 'proposed' ? (
            <span className="text-small text-warn">{t('有改动待确认', 'Change to confirm')}</span>
          ) : null}
        </span>
        {trigger.nextRunAt ? (
          <span className="text-3 tabular" data-testid="trigger-row-next">
            {t('下次', 'Next')} {formatInZone(trigger.nextRunAt, trigger.schedule.timezone)}
          </span>
        ) : null}
      </span>
      <span className="truncate">{scheduleText(trigger.schedule, t)}</span>
      <span className="row-wrap text-3">
        <span className="truncate">{actionText(trigger.action, t)}</span>
        {creatorName !== null ? (
          <>
            <span className="meta-sep" />
            <span>{t('创建人', 'Creator')}</span>
            <span className="truncate">{creatorName}</span>
          </>
        ) : null}
        {lastRun !== null ? (
          <>
            <span className="meta-sep" />
            <span>{t('上次', 'Last run')}</span>
            <StatusChip machine="triggerRun" status={lastRun.outcome} size="s" />
            {lastNote !== null ? <span className="truncate">{lastNote}</span> : null}
            <time title={formatDateTime(lastRun.scheduledFor)}>
              {formatRelative(lastRun.scheduledFor, t)}
            </time>
          </>
        ) : null}
      </span>
    </ListRow>
  );
}
