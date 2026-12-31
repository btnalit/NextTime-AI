import type { PlatformStatusWire, PlatformUpdatesWire } from '@nexttime/shared';
import { useEffect } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import {
  ATTACHMENT_PARSER_SERVICE,
  attachmentParserHealthNote,
  attachmentProcessingText,
} from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { Wells } from '../kit/data-panel.js';
import { PageHeader } from '../kit/page-header.js';
import { Button } from '../ui/Button.js';
import { Card } from '../ui/Card.js';
import { DataList, DataRow } from '../ui/DataList.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { PlatformChangeMeta, PlatformChangeTitle } from './PlatformChangeRow.js';
import { ServiceHealthStrip, serviceName } from './ServiceHealth.js';

export interface PlatformStatusPageProps {
  readonly http: CapabilityCaller;
}

/** design §9 P-C: "a stopped gate turns red within 30 s" — the page's own poll interval, not a
 *  push subscription (`platform_status` has no push kind of its own; every other governance page
 *  reload-on-push wires into `actionPending`/`actionUpdated`/`taskUpdated`, none of which fire for
 *  a service health flip). */
const AUTO_REFRESH_MS = 30_000;

/** The newest changes; the rest are under 「查看全部」. */
const RECENT_CHANGES = 10;

/**
 * components/platform/PlatformStatusPage: 运行状态 Status (`#/platform/status`, admin, read-only
 * — design doc §6.7) — `platform_status`: service health (kernel/postgres probed in-process;
 * llm-proxy/worker-supervisor via a 2s healthz probe; egress-proxy always `unknown`, loopback-only
 * by design; each `list_gate_instances` gate's last-checked health, not re-probed here), the
 * backup's freshness (D-28: the backup service's `last-success` marker — `BackupCard`), a 30-day
 * cross-workspace llm_usage rollup, and the newest platform changes (the rows
 * 概览 draws, `PlatformChangeRow.tsx`).
 *
 * Auto-refreshes every 30s while the tab is visible (design §9 P-C's own acceptance line) — paused
 * on `document.visibilityState !== 'visible'` and resumed (with an immediate reload, so switching
 * back never waits out a stale half-interval) on return; a manual 刷新 Refresh button covers the
 * rest. Uses `useCapability`'s own `reload()` (kept fresh via a ref so the interval's identity
 * never has to be rebuilt on every render) rather than a new capability-polling hook — this page is
 * the only place platform_status is read.
 */
export function PlatformStatusPage({ http }: PlatformStatusPageProps) {
  const t = useT();
  const status = useCapability<PlatformStatusWire>(http, 'platform_status');
  const reload = status.reload;
  // S10 U1: the update feed's freshness — its own read, so a failure here never blanks the page.
  const updates = useCapability<PlatformUpdatesWire>(http, 'platform_updates');
  const reloadUpdates = updates.reload;

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    function start(): void {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void reload();
        void reloadUpdates();
      }, AUTO_REFRESH_MS);
    }
    function stop(): void {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    }
    function onVisibilityChange(): void {
      if (document.visibilityState === 'visible') {
        void reload();
        void reloadUpdates();
        start();
      } else {
        stop();
      }
    }
    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [reload, reloadUpdates]);

  return (
    <div className="page" data-testid="platform-status-page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformStatus', t)}
        title={t('运行状态', 'Status')}
        description={t(
          '哪个服务不健康、备份多久了；页面开着时每 30 秒刷新一次。',
          'Which service is unhealthy, and how old the backup is; refreshes every 30s while the page is open.',
        )}
        actions={
          <Button
            variant="ghost"
            icon="refresh"
            onClick={() => {
              void status.reload();
              void updates.reload();
            }}
            loading={status.state.status === 'ready' && status.state.refreshing}
            data-testid="status-refresh"
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />

      {status.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载运行状态…', 'Loading platform status')}
          testId="status-loading"
        />
      ) : status.state.status === 'error' ? (
        <ErrorBanner
          error={status.state.error}
          title={t('无法加载运行状态', 'Could not load the platform status')}
          onRetry={() => void status.reload()}
          testId="status-error"
        />
      ) : (
        <StatusBody data={status.state.data} updates={updates} />
      )}
    </div>
  );
}

function StatusBody({
  data,
  updates,
}: {
  readonly data: PlatformStatusWire;
  readonly updates: Resource<PlatformUpdatesWire>;
}) {
  const t = useT();
  return (
    <>
      <Card title={t('服务健康', 'Health')}>
        <div className="overview-card-body">
          <p className="text-3 text-small">
            {t(
              `${data.health.length} 个服务 · 检查于 `,
              `${data.health.length} service(s) · checked `,
            )}
            <span data-volatile="">{formatDateTime(data.checkedAt)}</span>
          </p>
          <ServiceHealthStrip health={data.health} testId="status-health-strip" />
          <ul
            className="health-list"
            aria-label={t('各项服务', 'Each service')}
            data-testid="status-health"
          >
            {data.health.map((entry) => (
              // ui-audit ST2: the service name reads first, the chip second — a name-then-status
              // order matches every other status listing in the console (e.g. the workspaces
              // table's own 状态 column). The kernel's own `detail` opens from the chip (legacy
              // 1143); `EgressProxyUnknownNote` below writes out the one case ST2 named explicitly.
              <li key={entry.service} data-testid="status-health-entry">
                <span className="health-name">
                  {serviceName(entry.service, t)}
                  {entry.service === 'egress-proxy' && entry.status === 'unknown' ? (
                    <EgressProxyUnknownNote />
                  ) : null}
                  {entry.service === ATTACHMENT_PARSER_SERVICE ? (
                    <AttachmentParserNote status={entry.status} />
                  ) : null}
                  {entry.status === 'degraded' || entry.status === 'down' ? (
                    <ServicePageLink service={entry.service} />
                  ) : null}
                </span>
                <StatusChip
                  machine="serviceHealth"
                  status={entry.status}
                  size="s"
                  testId="status-health-chip"
                  tip={entry.detail}
                />
              </li>
            ))}
          </ul>
        </div>
      </Card>

      <div className="status-grid">
        <BackupCard backup={data.backup} />
        <UpdateFeedCard updates={updates} />
        <AttachmentProcessingCard processing={data.attachmentProcessing} />
        <UsageCard usage={data.llmUsage30d} />
      </div>

      <Card
        title={t('最近平台改动', 'Recent platform changes')}
        actions={<a href={hrefs.platformAudit()}>{t('查看全部', 'View all')}</a>}
        padded={false}
      >
        {data.recentAudit.length === 0 ? (
          <EmptyState
            icon="search"
            title={t('最近没有平台改动', 'No recent platform changes')}
            // Legacy 246 c: the kernel looks only at the newest 1000 platform audit records.
            body={t(
              '这里只看最近 1000 条平台审计记录里的改动；更早的在「查看全部」里。',
              'Only the newest 1000 platform audit records are checked for changes; older ones are under “View all”.',
            )}
            testId="status-audit-empty"
          />
        ) : (
          <div className="flush-list">
            <DataList
              ariaLabel={t('最近平台改动', 'Recent platform changes')}
              testId="status-audit-list"
            >
              {data.recentAudit.slice(0, RECENT_CHANGES).map((row) => (
                <DataRow
                  key={row.id}
                  testId="status-audit-row"
                  className="audit-row"
                  title={<PlatformChangeTitle row={row} />}
                  meta={<PlatformChangeMeta row={row} />}
                />
              ))}
            </DataList>
          </div>
        )}
      </Card>
    </>
  );
}

/** 30 days across every workspace, as the wells 概览 uses for its version facts. */
function UsageCard({ usage }: { readonly usage: PlatformStatusWire['llmUsage30d'] }) {
  const t = useT();
  return (
    <Card title={t('30 天用量', '30-day usage')}>
      <Wells
        testId="status-llm-usage"
        items={[
          { key: 'calls', label: t('调用次数', 'Calls'), value: usage.callCount.toLocaleString() },
          {
            key: 'cost',
            label: t('费用', 'Cost'),
            value: usage.totalCostUsd !== null ? `$${usage.totalCostUsd.toFixed(2)}` : '—',
          },
          {
            key: 'input',
            label: t('输入 tokens', 'Input tokens'),
            value: usage.totalInputTokens.toLocaleString(),
          },
          {
            key: 'output',
            label: t('输出 tokens', 'Output tokens'),
            value: usage.totalOutputTokens.toLocaleString(),
          },
        ]}
      />
    </Card>
  );
}

/**
 * Review 2026-10-02 D-28: the nightly backup's freshness, from the backup service's
 * `last-success` marker (`platform_status.backup`) — the console's only signal that backups have
 * silently stopped (C10). A status chip and one plain sentence; the last-success time and the
 * limit underneath; the kernel's own `detail` (a container path, an errno reason) stays behind
 * "技术细节" as before (S8 W1-A10 / audit S14).
 */
function BackupCard({ backup }: { readonly backup: PlatformStatusWire['backup'] }) {
  const t = useT();
  const hours = backup.maxAgeHours;
  const summary =
    backup.status === 'fresh'
      ? t(`最近一次备份在 ${hours} 小时以内。`, `The latest backup is within ${hours} hours.`)
      : backup.status === 'stale'
        ? t(
            `超过 ${hours} 小时没有成功的备份——请在主机上查看 backup 服务的日志。`,
            `No successful backup for more than ${hours} hours — check the backup service's logs on the host.`,
          )
        : t(
            '读不到备份记录：可能还没有成功过一次备份，或者内核没有挂载备份记录文件。',
            'No backup record could be read: no backup has succeeded yet, or the kernel cannot see the record file.',
          );
  return (
    <Card title={t('备份', 'Backup')}>
      <div className="row" data-testid="status-backup">
        <StatusChip
          machine="backupFreshness"
          status={backup.status}
          size="s"
          testId="status-backup-chip"
        />
        <span className="text-2">{summary}</span>
      </div>
      <dl className="definition-list" data-testid="status-backup-facts">
        <dt>{t('上次成功', 'Last success')}</dt>
        <dd className="tabular" title={backup.lastSuccessAt ?? undefined}>
          {backup.lastSuccessAt
            ? `${formatDateTime(backup.lastSuccessAt)} · ${formatRelative(backup.lastSuccessAt, t)}`
            : '—'}
        </dd>
        <dt>{t('过期阈值', 'Stale after')}</dt>
        <dd className="tabular">{t(`${hours} 小时`, `${hours} hours`)}</dd>
      </dl>
      <details className="disclosure">
        <summary>{t('技术细节', 'Technical details')}</summary>
        <p className="text-3 text-small" data-testid="status-backup-detail">
          {backup.detail}
        </p>
      </details>
    </Card>
  );
}

/**
 * S10 U1: the version feed's freshness (`platform_updates.feedFreshness`) — whether the host's
 * `update-feed` service is still bringing in `channel.json`, and whether the kernel accepts it.
 * Same shape as `BackupCard`: a chip and one plain sentence, the times and limit underneath, the
 * kernel's own `detail` behind "技术细节". Its own read: loading or failing only affects this card
 * ("取数断网 48 小时后 feedFreshness 变陈旧并在运行状态页可见").
 */
function UpdateFeedCard({ updates }: { readonly updates: Resource<PlatformUpdatesWire> }) {
  const t = useT();
  const title = t('版本信息', 'Update feed');
  if (updates.state.status === 'loading') {
    return (
      <Card title={title}>
        <SkeletonRows
          count={1}
          label={t('正在加载版本信息…', 'Loading update feed')}
          testId="status-update-feed-loading"
        />
      </Card>
    );
  }
  if (updates.state.status === 'error') {
    return (
      <Card title={title}>
        <ErrorBanner
          error={updates.state.error}
          title={t('无法加载版本信息', 'Could not load the update feed')}
          onRetry={() => void updates.reload()}
          testId="status-update-feed-error"
        />
      </Card>
    );
  }
  const feed = updates.state.data.feedFreshness;
  const hours = feed.maxAgeHours;
  const summary =
    feed.status === 'fresh'
      ? t(`版本信息在 ${hours} 小时以内。`, `The version information is within ${hours} hours.`)
      : feed.status === 'stale' && feed.staleCause === 'ci'
        ? t(
            '主机下载正常，但 CI 已经很久没有更新版本记录——请在 GitHub Actions 查看 pi drift / release channel 工作流。',
            'Downloads are recent, but CI has not rewritten the version record for too long — check the pi drift / release channel workflows in GitHub Actions.',
          )
        : feed.status === 'stale'
          ? t(
              `超过 ${hours} 小时没有取到新的版本信息——请在主机上查看 update-feed 服务的日志。`,
              `No fresh version information for more than ${hours} hours — check the update-feed service's logs on the host.`,
            )
          : feed.status === 'invalid'
            ? t(
                '内核拒绝了下载到的版本记录，暂时不会据此提醒升级——详情见技术细节。',
                'The kernel rejected the downloaded version record, so no upgrade reminders are shown from it for now — see the technical details.',
              )
            : t(
                '还没有取到版本信息：update-feed 服务可能还没成功取过一次。',
                'No version information yet: the update-feed service may not have fetched it successfully even once.',
              );
  return (
    <Card title={title}>
      <div className="row" data-testid="status-update-feed">
        <StatusChip
          machine="updateFeed"
          status={feed.status}
          size="s"
          testId="status-update-feed-chip"
        />
        <span className="text-2">{summary}</span>
      </div>
      <dl className="definition-list" data-testid="status-update-feed-facts">
        <dt>{t('上次取到', 'Last fetched')}</dt>
        <dd className="tabular" title={feed.fetchedAt ?? undefined}>
          {feed.fetchedAt
            ? `${formatDateTime(feed.fetchedAt)} · ${formatRelative(feed.fetchedAt, t)}`
            : '—'}
        </dd>
        <dt>{t('记录生成', 'Record generated')}</dt>
        <dd className="tabular" title={feed.generatedAt ?? undefined}>
          {feed.generatedAt ? formatDateTime(feed.generatedAt) : '—'}
        </dd>
        <dt>{t('陈旧阈值', 'Stale after')}</dt>
        <dd className="tabular">{t(`${hours} 小时`, `${hours} hours`)}</dd>
      </dl>
      <details className="disclosure">
        <summary>{t('技术细节', 'Technical details')}</summary>
        <p className="text-3 text-small" data-testid="status-update-feed-detail">
          {feed.detail}
        </p>
      </details>
    </Card>
  );
}

/** Design page 7 §03: an unhealthy service leads to the platform page that shows more of it, where
 *  there is one. A gate's entry carries its display name and no id, so it leads to the list. */
function ServicePageLink({ service }: { readonly service: string }) {
  const t = useT();
  const page = service.startsWith('gate:')
    ? { href: hrefs.platformIntegrations(), label: t('去「集成」看', 'Open Integrations') }
    : service === 'llm-proxy'
      ? {
          href: hrefs.platformModels(),
          label: t('去「模型与供应商」看', 'Open Models & providers'),
        }
      : service === 'worker-supervisor'
        ? { href: hrefs.platformRuntime(), label: t('去「运行层」看', 'Open Runtime') }
        : null;
  if (page === null) return null;
  return (
    <a className="text-small" href={page.href} data-testid="status-health-link">
      {page.label}
    </a>
  );
}

/**
 * ui-audit ST2 ("egress-proxy 健康'未知'无解释"): the kernel's own `detail` for this entry names
 * an internal file path (`packages/egress-proxy/src/index.ts`) — fine as a hover `title` (an
 * operator debugging this already has the source open), never as always-visible body text (F5).
 * This is the one always-visible line instead: egress-proxy's healthz is loopback-only *by
 * design* (the isolation boundary I10 relies on), so "unknown" here is the expected steady state,
 * not a symptom — worth saying inline since nothing else on this row makes that reading obvious.
 */
function EgressProxyUnknownNote() {
  const t = useT();
  return (
    <span className="text-3 text-small" data-testid="status-egress-proxy-unknown-note">
      {t('仅回环探测，按设计不对外暴露，不代表异常', 'loopback-only by design, not a fault')}
    </span>
  );
}

/** C-005 AT4d (docs/attachment-parser-design-2026-12-11.md 7.6): what the parser's state means for
 *  files, beside its chip — the same always-visible line as `EgressProxyUnknownNote`, since the
 *  kernel's `detail` is a hover only. Nothing when it is healthy. */
function AttachmentParserNote({
  status,
}: { readonly status: PlatformStatusWire['health'][number]['status'] }) {
  const t = useT();
  const note = attachmentParserHealthNote(status, t);
  if (note === null) return null;
  return (
    <span className="text-3 text-small" data-testid="status-attachment-parser-note">
      {note}
    </span>
  );
}

/**
 * C-005 AT4d (design 7.6): attachments still being read across every workspace, as the attachment
 * processor's last look found them — a count and how long the oldest had waited, never anything
 * about a file. A count that does not fall while the parser's chip goes up and down says some kind
 * of file keeps bringing it down; that reading is said here only while something waits.
 */
function AttachmentProcessingCard({
  processing,
}: {
  readonly processing: PlatformStatusWire['attachmentProcessing'];
}) {
  const t = useT();
  return (
    <Card title={t('附件处理', 'Attachment processing')}>
      <p className="text-2" data-testid="status-attachment-processing">
        {attachmentProcessingText(processing, t)}
      </p>
      {processing === null ? null : (
        <dl className="definition-list" data-testid="status-attachment-processing-facts">
          <dt>{t('在等着读', 'Waiting')}</dt>
          <dd className="tabular">{processing.processing.toLocaleString()}</dd>
          <dt>{t('最早上传', 'Oldest uploaded')}</dt>
          <dd className="tabular" title={processing.oldestCreatedAt ?? undefined}>
            {processing.oldestCreatedAt ? (
              <span data-volatile="">{formatDateTime(processing.oldestCreatedAt)}</span>
            ) : (
              '—'
            )}
          </dd>
          <dt>{t('上次查看', 'Last looked')}</dt>
          <dd className="tabular" title={processing.observedAt}>
            <span data-volatile="">
              {`${formatDateTime(processing.observedAt)} · ${formatRelative(processing.observedAt, t)}`}
            </span>
          </dd>
        </dl>
      )}
      {processing !== null && processing.processing > 0 ? (
        <p className="field-hint" data-testid="status-attachment-processing-stuck-hint">
          {t(
            '个数一直不降时，读卡住了。文档、表格和 PDF 先看上面 attachment-parser 的健康：时好时坏，多半是某类文件让它一再退出。',
            'A count that does not fall means reading is stuck. For documents, workbooks and PDFs, look at attachment-parser’s health above first: up and down by turns usually means some kind of file keeps bringing it down.',
          )}
        </p>
      ) : null}
    </Card>
  );
}
