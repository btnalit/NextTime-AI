import {
  ATTACHMENT_STORAGE_QUOTA_KEY,
  type EvalBudgetWire,
  type QuotaListEntryWire,
} from '@nexttime/shared';
import { type ReactNode, useState } from 'react';
import type { CapabilityListResult } from '../../hooks/useCapability.js';
import type { ResourceState } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { formatFileSize } from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import { formatUsd } from '../../lib/eval-runs.js';
import { formatDateTime } from '../../lib/format.js';
import { type ModelRow, unpricedModelIds } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { QUOTA_KEY_INFO, type QuotaKey } from '../../lib/quotas.js';
import { useEvalBudget } from '../evaluation/EvalBudget.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { InfoTip } from '../kit/info-tip.js';
import { Notice } from '../kit/notice.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { UsageTrend } from '../usage/UsageTrend.js';
import { ChangedAt, MemberName } from './PlainNames.js';
import { QuotaEditSheet } from './QuotaEditSheet.js';
import { RecentChange } from './RecentChange.js';
import { lastChanged } from './policy-rules.js';

/** The workspace's daily cost row (M2, C-032): the one quota that carries today's spend. */
const DAILY_COST: QuotaKey = 'task.daily_cost_budget_usd';
const EVAL_BUDGET: QuotaKey = 'evaluation.monthly_cost_budget_usd';

/** What the workspace may spend and keep. Every other key bounds a task, and an unknown one (a
 *  key this console build predates) is listed with those. */
const SPENDING: readonly string[] = [DAILY_COST, EVAL_BUDGET, ATTACHMENT_STORAGE_QUOTA_KEY];

/** Share of a cost limit at which its bar turns to a warning: the kernel's own 80% line
 *  (`BudgetWarning`, `budget: workspace_daily_cost`). */
const WARN_SHARE = 0.8;

/** An unknown key falls back to itself, so nothing is hidden. */
function quotaLabel(key: string, t: Translate): string {
  const info = QUOTA_KEY_INFO[key as QuotaKey];
  return info ? t(info.zh, info.en) : key;
}

/** A limit as a person reads it: $10.00, 2.0 GB, 30 分钟, 2,000,000 tokens, 3 层. */
function quotaValue(row: QuotaListEntryWire, t: Translate): string {
  if (row.value === null) return t('不限', 'Unlimited');
  const grouped = row.value.toLocaleString('en-US');
  switch (row.key) {
    // C-005: a size reads as one (2.0 GB), not as a count of bytes.
    case ATTACHMENT_STORAGE_QUOTA_KEY:
      return formatFileSize(row.value);
    case DAILY_COST:
    case EVAL_BUDGET:
      return formatUsd(row.value);
    case 'task.default_duration_limit_sec':
      return row.value % 60 === 0
        ? t(`${row.value / 60} 分钟`, `${row.value / 60} min`)
        : t(`${grouped} 秒`, `${grouped} s`);
    case 'task.max_depth':
      return t(`${grouped} 层`, grouped);
    case 'task.max_concurrent_worker_runs_per_user':
      return t(`${grouped} 个`, grouped);
    case 'task.max_continuations':
      return t(`${grouped} 次`, grouped);
    default: {
      const unit = QUOTA_KEY_INFO[row.key as QuotaKey]?.unit ?? '';
      return unit ? `${grouped} ${unit}` : grouped;
    }
  }
}

type SpendLevel = 'ok' | 'warn' | 'danger';

/** Against a limit of $0 nothing is left from the start: the kernel refuses at spent ≥ limit. */
function shareOf(used: number, limit: number): number {
  return limit > 0 ? used / limit : 1;
}

function levelOf(share: number): SpendLevel {
  return share >= 1 ? 'danger' : share >= WARN_SHARE ? 'warn' : 'ok';
}

function SpendBar({ share, level }: { readonly share: number; readonly level: SpendLevel }) {
  return (
    <span className="usage-share-track quota-bar" aria-hidden="true">
      <span
        className={`usage-share-fill${level === 'ok' ? '' : ` is-${level}`}`}
        style={{ width: `${Math.min(100, share * 100).toFixed(2)}%` }}
      />
    </span>
  );
}

/**
 * C-032 (M2, #1698): today's spend on the daily cost row — `used` (USD since 00:00 UTC, the number
 * the limit is checked against) and `resetsAt` (the next 00:00 UTC, in the reader's zone). Against
 * a limit it is a bar and a share: from 80% a warning (the kernel writes its `BudgetWarning`
 * there), from 100% the day's delegations and model calls are refused until the reset, and the
 * line says so. A limit of $0 is reached before anything is spent and no reset lifts it, so its
 * line promises none. Unlimited, it is the spend alone. A row the kernel sent without `used` says it was
 * not read — never $0, which is a day with no spend.
 */
function DailyCostUsed({ row }: { readonly row: QuotaListEntryWire }) {
  const t = useT();
  if (row.value === 0) {
    const spentToday = row.used === undefined ? null : formatUsd(row.used);
    return (
      <div className="quota-spend" data-testid="quota-used" data-level="danger">
        <SpendBar share={1} level="danger" />
        <p className="quota-note text-danger">
          {spentToday !== null
            ? t(`今天已用 ${spentToday}。`, `${spentToday} spent today. `)
            : null}
          {t(
            '上限是 $0，委派和模型调用都被拒。',
            'The limit is $0, so every delegation and model call is refused.',
          )}
        </p>
      </div>
    );
  }
  if (row.used === undefined) {
    return (
      <p className="quota-note" data-testid="quota-used" data-level="unread">
        {t(
          '没读到今天花了多少，刷新页面再看。上限照常生效。',
          'Today’s spend could not be read; reload the page to try again. The limit still applies.',
        )}
      </p>
    );
  }
  const spent = formatUsd(row.used);
  // A `<time>`: the next UTC midnight moves with the real clock (the screenshot gate masks it).
  const reset = <time dateTime={row.resetsAt}>{formatDateTime(row.resetsAt)}</time>;
  if (row.value === null) {
    return (
      <p className="quota-note" data-testid="quota-used">
        {t(
          <>
            {`今天已用 ${spent}，`}
            {reset}
            {' 重新算'}
          </>,
          <>
            {`${spent} spent today; resets `}
            {reset}
          </>,
        )}
      </p>
    );
  }
  const share = shareOf(row.used, row.value);
  const level = levelOf(share);
  const percent = Math.round(share * 100);
  return (
    <div className="quota-spend" data-testid="quota-used" data-level={level}>
      <SpendBar share={share} level={level} />
      <p className={`quota-note${level === 'ok' ? '' : ` text-${level}`}`}>
        {t(`今天已用 ${spent}（${percent}%）`, `${spent} spent today (${percent}%)`)}
        {level === 'danger'
          ? t(
              <>
                {'，今天已到上限：委派和模型调用都被拒，'}
                {reset}
                {' 恢复'}
              </>,
              <>
                {'. Today’s limit is reached: delegations and model calls are refused until '}
                {reset}
              </>,
            )
          : level === 'warn'
            ? t(
                <>
                  {'，接近上限：花完后，当天的委派和模型调用都会被拒。'}
                  {reset}
                  {' 重新算'}
                </>,
                <>
                  {
                    '. Close to the limit: once it is spent, the day’s delegations and model calls are refused. Resets '
                  }
                  {reset}
                </>,
              )
            : t(
                <>
                  {'，'}
                  {reset}
                  {' 重新算'}
                </>,
                <>
                  {'; resets '}
                  {reset}
                </>,
              )}
      </p>
    </div>
  );
}

/** What evaluation has spent this UTC month against its budget (`get_eval_budget`); a failed read
 *  is said, never drawn as nothing spent. */
function EvalBudgetUsed({
  row,
  budget,
}: {
  readonly row: QuotaListEntryWire;
  readonly budget: ResourceState<EvalBudgetWire>;
}) {
  const t = useT();
  if (budget.status === 'loading') return null;
  if (budget.status === 'error') {
    return (
      <p className="quota-note" data-testid="quota-eval-used" data-level="unread">
        {t(
          '没读到本月花了多少，刷新页面再看。上限照常生效。',
          'This month’s spend could not be read; reload the page to try again. The limit still applies.',
        )}
      </p>
    );
  }
  if (row.value === null) return null;
  const spent = formatUsd(budget.data.spentUsd);
  const share = shareOf(budget.data.spentUsd, row.value);
  const level = levelOf(share);
  const percent = Math.round(share * 100);
  const reset = (
    <time dateTime={budget.data.periodEnd}>{formatDateTime(budget.data.periodEnd)}</time>
  );
  return (
    <div className="quota-spend" data-testid="quota-eval-used" data-level={level}>
      <SpendBar share={share} level={level} />
      <p className={`quota-note${level === 'ok' ? '' : ` text-${level}`}`}>
        {row.value === 0
          ? t('预算是 $0，评测不能试跑。', 'The budget is $0, so no evaluation trial can start.')
          : level === 'danger'
            ? t(
                <>
                  {`本月已用 ${spent}（${percent}%），已到上限：不能再试跑，`}
                  {reset}
                  {' 恢复'}
                </>,
                <>
                  {`${spent} spent this month (${percent}%). The limit is reached: no trial can start until `}
                  {reset}
                </>,
              )
            : t(
                <>
                  {`本月已用 ${spent}（${percent}%），`}
                  {reset}
                  {' 重新算'}
                </>,
                <>
                  {`${spent} spent this month (${percent}%); resets `}
                  {reset}
                </>,
              )}
      </p>
    </div>
  );
}

function QuotaRow({
  http,
  row,
  onEdit,
  children,
}: {
  readonly http: CapabilityCaller;
  readonly row: QuotaListEntryWire;
  /** Absent for a reader who may not change it, and for a key this console cannot edit. */
  readonly onEdit: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  const t = useT();
  const info = QUOTA_KEY_INFO[row.key as QuotaKey];
  const label = quotaLabel(row.key, t);
  return (
    <li className="quota-row" data-testid={`quota-row-${row.key}`}>
      <div className="quota-row-head">
        <span className="quota-name">
          <span className={info ? undefined : 'mono'}>{label}</span>
          {info ? (
            <InfoTip topic={label} className="field-info">
              {t(info.tipZh, info.tipEn)}
            </InfoTip>
          ) : null}
        </span>
        <span className="quota-limit">
          <span className="text-3">{t('上限', 'Limit')}</span>
          <span className="quota-value" data-testid="quota-value">
            {quotaValue(row, t)}
          </span>
          {onEdit ? (
            <Button
              variant="ghost"
              size="s"
              onClick={onEdit}
              aria-label={t(`修改${label}`, `Change ${label}`)}
              data-testid={`quota-edit-${row.key}`}
            >
              {t('修改', 'Change')}
            </Button>
          ) : null}
        </span>
      </div>
      {children}
      <p className="quota-source" data-testid="quota-source">
        {row.isDefault || row.updatedAt === null
          ? t('默认值', 'Default')
          : row.updatedBy === null
            ? // No one set it: a platform upgrade kept what the workspace had before a default existed.
              t('平台升级时沿用原来的值', 'Kept as it was by a platform upgrade')
            : t(
                <>
                  <MemberName http={http} id={row.updatedBy} /> <ChangedAt at={row.updatedAt} />
                  {' 设的'}
                </>,
                <>
                  {'Set by '}
                  <MemberName http={http} id={row.updatedBy} />
                  {', '}
                  <ChangedAt at={row.updatedAt} />
                </>,
              )}
      </p>
    </li>
  );
}

export interface QuotasTabProps {
  readonly http: CapabilityCaller;
  readonly quotas: CapabilityListResult<QuotaListEntryWire>;
  /** The catalog, for which models have no price; empty while it is not read. */
  readonly models: readonly ModelRow[];
  readonly onSaved: (row: QuotaListEntryWire) => void;
}

/**
 * components/governance/QuotasTab: 模型与配额 · 配额 (console redesign batch 9b, design 7cf6e227
 * §02) — each limit with what has been used of it, where the kernel says: today's model cost and
 * this month's evaluation cost carry a bar; for the other limits there is no usage to read, so
 * they show the limit alone. The owner changes one limit at a time (`QuotaEditSheet`); the usage
 * trend under them is the owner's read (C-029).
 */
export function QuotasTab({ http, quotas, models, onSaved }: QuotasTabProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canSet = can('set_quota') === true;
  const evalBudget = useEvalBudget(http);
  const [editing, setEditing] = useState<QuotaListEntryWire | null>(null);
  const state = quotas.state;

  function rowOf(row: QuotaListEntryWire) {
    return (
      <QuotaRow
        key={row.key}
        http={http}
        row={row}
        onEdit={canSet && row.key in QUOTA_KEY_INFO ? () => setEditing(row) : undefined}
      >
        {row.key === DAILY_COST ? <DailyCostUsed row={row} /> : null}
        {row.key === EVAL_BUDGET ? <EvalBudgetUsed row={row} budget={evalBudget.state} /> : null}
      </QuotaRow>
    );
  }

  return (
    <div className="models-tab" data-testid="quotas-tab">
      {state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载配额…', 'Loading quotas')}
          testId="quotas-loading"
        />
      ) : state.status === 'error' ? (
        isForbiddenError(state.error) ? (
          <EmptyState
            icon={<Icon name="shield" size="l" />}
            title={t('需要所有者或操作员权限', 'Requires the owner or operator role')}
            body={t(
              '配额只对工作区所有者和操作员可见。',
              'Quotas are visible only to the workspace owner and operators.',
            )}
            testId="quotas-forbidden"
          />
        ) : (
          <ErrorBanner
            error={state.error}
            title={t('无法加载配额', 'Could not load quotas')}
            onRetry={() => void quotas.reload()}
            testId="quotas-error"
          />
        )
      ) : state.data.items.length === 0 ? (
        <EmptyState
          icon={<Icon name="cpu" size="l" />}
          title={t('还没有配额设置', 'No quotas set')}
          testId="quotas-empty"
        />
      ) : (
        <>
          <UnlimitedDailyCostNotice rows={state.data.items} canSet={canSet} onSet={setEditing} />
          <UnpricedModelsNotice rows={state.data.items} models={models} />
          <div className="quota-cards" data-testid="quotas-list">
            <QuotaCard title={t('花费与存储', 'Spending and storage')}>
              {SPENDING.flatMap((key) => state.data.items.filter((row) => row.key === key)).map(
                rowOf,
              )}
            </QuotaCard>
            <QuotaCard title={t('任务', 'Tasks')}>
              {state.data.items.filter((row) => !SPENDING.includes(row.key)).map(rowOf)}
            </QuotaCard>
          </div>
          <LastQuotaChange http={http} items={state.data.items} />
        </>
      )}

      {/* CB8-2 (C-029): model usage per UTC day — the owner's read, since it lists what each
       *  person spent (`get_llm_usage_daily`, owner only); no one else is asked or shown it. */}
      {can('get_llm_usage_daily') === true ? (
        <DashboardCard
          title={t('用量趋势', 'Usage trend')}
          titleInfo={{
            topic: t('用量趋势', 'Usage trend'),
            text: t(
              '每个 UTC 日的模型调用与费用，和每工作区日成本上限用同一个日界。按人拆分时，调用记在「为谁做的」那个人名下，评测的试跑记在平台的评测服务下。',
              'Model calls and cost per UTC day, the same day the daily cost limit resets on. Split by person, a call counts for whoever it was made for; evaluation runs count for the platform’s evaluation service.',
            ),
          }}
        >
          <UsageTrend http={http} scope="workspace" testId="usage-trend" />
        </DashboardCard>
      ) : null}

      {/* Mounted only while a quota is chosen: a fresh instance per edit, so its field starts from
       *  that quota's own value. */}
      {canSet && editing !== null ? (
        <QuotaEditSheet
          http={http}
          open
          onOpenChange={(open) => !open && setEditing(null)}
          row={editing}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}

function QuotaCard({
  title,
  children,
}: { readonly title: string; readonly children: readonly ReactNode[] }) {
  if (children.length === 0) return null;
  return (
    <DashboardCard title={title} padded={false}>
      <ul className="quota-rows">{children}</ul>
    </DashboardCard>
  );
}

function LastQuotaChange({
  http,
  items,
}: { readonly http: CapabilityCaller; readonly items: readonly QuotaListEntryWire[] }) {
  const t = useT();
  const last = lastChanged(items.filter((row) => !row.isDefault && row.updatedBy !== null));
  if (last === undefined) return null;
  const label = quotaLabel(last.key, t);
  return (
    <RecentChange http={http} by={last.updatedBy} at={last.updatedAt} resourceType="quota">
      {t(`把「${label}」设为 ${quotaValue(last, t)}`, `set “${label}” to ${quotaValue(last, t)}`)}
    </RecentChange>
  );
}

/**
 * C-032 (M2): an unlimited daily cost row gets one line for whoever may set it — the workspace has
 * no ceiling on what its model calls cost a day. Both the owner's own 「不限」 and the one the M2
 * migration wrote for a workspace that predates the default (`isDefault: false`, `updatedBy:
 * null`) read the same; nobody else is shown it, since they could not act on it.
 */
function UnlimitedDailyCostNotice({
  rows,
  canSet,
  onSet,
}: {
  readonly rows: readonly QuotaListEntryWire[];
  readonly canSet: boolean;
  readonly onSet: (row: QuotaListEntryWire) => void;
}) {
  const t = useT();
  const row = rows.find((r) => r.key === DAILY_COST);
  if (!canSet || row === undefined || row.value !== null) return null;
  return (
    <Notice tone="warn" testId="quota-daily-cost-unlimited">
      <span className="row-wrap">
        <span>
          {t(
            '每工作区日成本现在不限：模型调用一天花多少都不会停。建议设一个上限，到 80% 时会提醒，到线后当天的委派和模型调用会被拒，00:00 UTC 恢复。',
            'The daily cost budget is unlimited: model calls never stop, whatever they cost in a day. Set a limit — at 80% you are warned, and once it is reached the day’s delegations and model calls are refused until 00:00 UTC.',
          )}
        </span>
        <Button
          variant="secondary"
          size="s"
          onClick={() => onSet(row)}
          data-testid="quota-daily-cost-set"
        >
          {t('设上限', 'Set a limit')}
        </Button>
      </span>
    </Notice>
  );
}

/** How many unpriced models the notice names before it says 「等」 / "and N more". */
const UNPRICED_NAMED = 3;

/**
 * Legacy 967 stage 5 (design `docs/tool-result-and-budget-design-2026-11-27.md` §4.8
 * 「管不到的要说出来」): the daily cost budget sums each call's cost, and a model without a price
 * has its calls recorded with none — so it is outside that budget, and only token budgets bound
 * it. Over the quotas it qualifies, for everyone shown them. Nothing when every model has a price,
 * or when the catalog does not say (an entry without `priced`).
 */
function UnpricedModelsNotice({
  rows,
  models,
}: {
  readonly rows: readonly QuotaListEntryWire[];
  readonly models: readonly ModelRow[];
}) {
  const t = useT();
  const unpriced = unpricedModelIds(models);
  if (unpriced.length === 0 || !rows.some((row) => row.key === DAILY_COST)) return null;
  const named = unpriced.slice(0, UNPRICED_NAMED);
  const more = unpriced.length - named.length;
  return (
    <Notice testId="quota-daily-cost-unpriced">
      {t(
        `有 ${unpriced.length} 个模型没有价格（${named.join('、')}${more > 0 ? ' 等' : ''}）：调用它们算不出花费，日成本上限管不到它们，用它们时起作用的只有 token 预算。模型的价格由平台管理员配置。`,
        `${unpriced.length} model(s) have no price (${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}): the cost of their calls cannot be worked out, so the daily cost budget does not cover them, and only token budgets bound them. A platform administrator sets model prices.`,
      )}
    </Notice>
  );
}
