import type {
  GateInstanceWire,
  PlatformOverviewWire,
  PlatformStatusWire,
  PlatformWorkspaceWire,
} from '@nexttime/shared';
import { useRef, useState } from 'react';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { attachmentProcessingText } from '../../lib/attachments.js';
import type { MeResult } from '../../lib/auth-api.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime } from '../../lib/format.js';
import { type Translate, useLang, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { isResidueWorkspace, residueWorkspacesHref } from '../../lib/platform-workspaces.js';
import { type ProviderStatusKind, describeProviderHealth } from '../../lib/provider-status.js';
import { hrefs } from '../../lib/router.js';
import { BindApiKeyForm } from '../BindApiKeyForm.js';
import { Meter, Ring, StatTile, type StatTileDeco, Wells } from '../kit/data-panel.js';
import { PageHeader } from '../kit/page-header.js';
import { DashboardCard } from '../kit/section.js';
import { Button } from '../ui/Button.js';
import { DataList, DataRow } from '../ui/DataList.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Icon, type IconName } from '../ui/Icon.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { UsageTrend } from '../usage/UsageTrend.js';
import { awaitingWorkspaceCount, awaitingWorkspacesTitle } from './AwaitingWorkspaces.js';
import { changesBlocked, changesBlockedTitle } from './GateChangeScope.js';
import { PlatformChangeMeta, PlatformChangeTitle } from './PlatformChangeRow.js';
import { ServiceHealthStrip, gateNameOf, gateServiceName, isGateService } from './ServiceHealth.js';
import { UpdateReminder } from './UpdateReminder.js';
import {
  hiddenFromWorkspaces,
  hiddenInstanceTitle,
  useConnectorsRead,
} from './integrations/connector-visibility.js';

export interface PlatformOverviewPageProps {
  readonly http: CapabilityCaller;
  /** The refreshed `{user, memberships}` `POST /api/auth/bind-api-key` answers with. `App` routes
   *  it back through its own cookie-auth path, so a platform-only admin (zero memberships, no WS)
   *  is upgraded to a real workspace session and can open the workspace it just bound without
   *  reloading. Optional — this page renders standalone in its own tests. */
  readonly onKeyBound?: (result: MeResult) => void;
}

type ChecklistItem = PlatformOverviewWire['checklist'][number];
type ServiceHealth = PlatformOverviewWire['health'][number];

/** `ChecklistItemWire.key` → bilingual label (design doc §4's five first-run steps). */
const CHECKLIST_LABELS: Readonly<
  Record<ChecklistItem['key'], { readonly zh: string; readonly en: string }>
> = {
  providers: { zh: '模型供应商', en: 'Model providers' },
  defaultWorkspace: { zh: '默认工作区', en: 'Default workspace' },
  integrations: { zh: '集成', en: 'Integrations' },
  users: { zh: '用户', en: 'Users' },
  runtime: { zh: '运行层', en: 'Runtime' },
};

/**
 * S8 W1-A10 (audit S14 "P-C…内部指标名…(s) 复数"): `item.detail` (`PlatformOverviewWire`) is
 * kernel-authored English prose with "(s)" plurals and, for `runtime`, the design doc's own
 * internal section number "P-C" — never rendered verbatim. This recomputes each key's meta line
 * client-side from `data.counts` (already on the wire) instead.
 *
 * `defaultWorkspace` (S8 W3 F1, leftover 85 "default workspace …" mixed-language line): W1-A10
 * left this one key reading the kernel's own `detail` verbatim — it alone carries the workspace's
 * *name*, not in `counts`. This page already loads `list_workspaces` for the residue banner
 * above, and `PlatformWorkspaceWire.isDefault` marks the same row the kernel's `detail` string
 * describes, so `defaultWorkspaceRow` (passed down from `PlatformOverviewPage`, found by
 * `isDefault`) recomputes the same message bilingually instead. `list_workspaces` is a second,
 * independent read from `platform_overview` and may still be loading when this renders —
 * `defaultWorkspaceRowsReady` distinguishes "not found because it hasn't loaded yet" (fall back to
 * the kernel's own `detail`, the pre-existing text, rather than flash a wrong "no default
 * workspace" line) from "loaded and genuinely none" (the kernel invariant says this cannot happen,
 * but the translated line is still correct if it ever does).
 */
function checklistDetail(
  item: ChecklistItem,
  counts: PlatformOverviewWire['counts'],
  providerHealthFile: PlatformOverviewWire['providerHealthFile'],
  modelsCatalog: PlatformOverviewWire['modelsCatalog'],
  defaultWorkspaceRow: PlatformWorkspaceWire | undefined,
  defaultWorkspaceRowsReady: boolean,
  t: Translate,
): string {
  switch (item.key) {
    case 'providers':
      if (item.done) {
        return t(
          `${counts.modelsAvailable} 个可用模型`,
          `${counts.modelsAvailable} model(s) available`,
        );
      }
      // Review M1: no readable health file — unknown, never available; the log says why.
      if (counts.modelsConfigured > 0 && providerHealthFile !== 'ok') {
        // #530 audit P2: a file that is there but unreadable is not "not written".
        return providerHealthFile === 'invalid'
          ? t(
              `已配置 ${counts.modelsConfigured} 个模型，但没读到供应商状态（llm-proxy 的状态文件写坏了或读不了，看它的日志）`,
              `${counts.modelsConfigured} model(s) configured, but the provider status could not be read (llm-proxy's status file is malformed or unreadable; check its log)`,
            )
          : t(
              `已配置 ${counts.modelsConfigured} 个模型，但没读到供应商状态（llm-proxy 没写出状态文件，看它的日志）`,
              `${counts.modelsConfigured} model(s) configured, but the provider status could not be read (llm-proxy has not written its status file; check its log)`,
            );
      }
      // Audit acceptance-537: a models.json the kernel cannot read is a broken file, not "no
      // provider yet" — adding a provider would not be the fix.
      if (modelsCatalog === 'unreadable') {
        return t(
          '模型配置文件读不了（缺失、写坏了或格式不对）——到「模型供应商」页重新保存一次供应商，或检查 llm-proxy 的日志',
          'The model configuration file cannot be read (missing, corrupt, or malformed) — re-save a provider on the model providers page, or check the llm-proxy log',
        );
      }
      // Audit P0-2: models configured but none whose provider passed a test is not "no provider".
      return counts.modelsConfigured > 0
        ? t(
            `已配置 ${counts.modelsConfigured} 个模型，但没有一个供应商测试通过——去测试或修复`,
            `${counts.modelsConfigured} model(s) configured, but no provider has passed a test — test or fix it`,
          )
        : t(
            '还没有模型供应商——在控制台添加一个（DeepSeek、Anthropic、OpenAI 等），填上密钥即可',
            'No model provider yet — add one in the console (DeepSeek, Anthropic, OpenAI, …); a key is all it needs',
          );
    case 'integrations':
      return item.done
        ? t(
            `工作区已接入 ${counts.gatekeepers} 个门`,
            `Workspaces use ${counts.gatekeepers} gate(s)`,
          )
        : t('还没有接入任何系统', 'No system connected yet');
    case 'users':
      return item.done
        ? t(`已有 ${counts.activeUsers} 个活跃用户`, `${counts.activeUsers} active user(s)`)
        : t('目前只有管理员——去创建用户', 'Only the administrator so far — create users');
    case 'runtime':
      return t(
        'pi / 运行时镜像一致性由 CI 检查',
        'pi / runtime image consistency is enforced by CI',
      );
    case 'defaultWorkspace':
      if (defaultWorkspaceRow) {
        return t(
          `默认工作区「${defaultWorkspaceRow.name}」${defaultWorkspaceRow.status === 'active' ? '' : '（已停用）'}`,
          `default workspace "${defaultWorkspaceRow.name}"${defaultWorkspaceRow.status === 'active' ? '' : ' (disabled)'}`,
        );
      }
      return defaultWorkspaceRowsReady
        ? t(
            '还没有默认工作区——请在平台设置中选择一个',
            'No default workspace — pick one in platform settings',
          )
        : item.detail;
  }
}

/** `ChecklistItemWire.key` → where "前往 Go" sends the admin. `runtime` has no page of its own yet
 *  (a later wave) — see this component's own render for its fallback text. `providers` used to be
 *  host-only (`llm-providers.yaml`) and had no link either; S7-A let the console write a provider's
 *  key too (ui-audit O2 "过期文案"), so it now points at 模型与供应商 like every other item. */
const CHECKLIST_LINKS: Readonly<Partial<Record<ChecklistItem['key'], string>>> = {
  providers: hrefs.platformModels(),
  defaultWorkspace: hrefs.platformSettings(),
  integrations: hrefs.systems(),
  users: hrefs.platformUsers(),
};

/**
 * components/platform/PlatformOverviewPage: 概览 Overview (`/platform/overview`, design doc §6.7)
 * — the administrator's landing page: kernel version/migrations, the first-run checklist (live
 * page state, never a wizard — §4), user/workspace/gatekeeper/model counts, a service-health
 * summary, and the most recent platform audit rows. Reachable only for `platformRole === 'admin'`
 * (gated one level up, in `App.tsx`'s `Routed`) — a session with zero workspace memberships still
 * lands here (`selectedWorkspaceId` undefined), so this page calls only `http` (`scope:'platform'`
 * capabilities ignore the workspace header entirely), never `session.ws`.
 *
 * `counts.pendingActivationUsers > 0` also surfaces `BindApiKeyForm` (S4.1 revised, shared with
 * the old `NoWorkspacePage`) — the "已有部署一次点击接管" path (§3.7): an admin binds a
 * pre-existing API key's workspace membership onto this account without leaving the overview. A
 * successful bind both re-reads this page (the checklist and the pending-activation count change)
 * and, via `onKeyBound`, refreshes the session itself.
 *
 * S6-A A1 / A6 (§5.9 "页面对照原型 — 控制塔 … 验收残留横幅"): the residue banner reads the
 * **unfiltered** `list_workspaces` (the only read that sees disabled and expired rows at once)
 * and counts `isResidueWorkspace` — the same predicate the workspaces page's residue preset
 * applies — linking to `#/platform/workspaces?residue=1`. A failed read simply shows no banner;
 * the version card is `platform_overview.version.kernel` (B1's real value lives in the kernel).
 * S10 U1: `UpdateReminder` sits above the residue banner — a newer platform release / pi, or a
 * stale version feed (its own `platform_updates` read; a loading or failed read shows nothing).
 *
 * S8 W2 U3a (ui-audit-2026-09-23 O1, §5.9 控制塔 "待处理 / 运行中 / 图谱新鲜度 / 费用四指标、
 * 「需要人处理」列表"): `platform_status`的 30-day cross-workspace `llmUsage30d` backs "费用"；
 * "需要人处理" 由 `platform_overview` 已有的数据在客户端拼出（`health` 里的 degraded/down 条目、
 * `counts.pendingActivationUsers`）——不额外发起读。遗留 909：llm-proxy 的健康取自同一次
 * `platform_status` 读到的探测结果，和「运行状态」页同源；`platform_overview` 只报内核和数据库。
 *
 * S8 W4-C (本车道补上的缺口): "待处理" / "运行中" / "图谱新鲜度" 现在直接来自
 * `platform_overview.counts.pendingActionRequests` / `runningTasks` / `graphFreshness`——
 * `platform-handlers.ts` 自己的按工作区循环（`computeCrossWorkspaceOverview`），限定在与
 * `gatekeepers` 同一个已排除验收残留的工作区集合上（ui-audit O3）。`graphFreshness.staleSourceCount`
 * 为 0 即读作"全部新鲜"——读成功后这个字段总是存在，不是给不存在的能力占位的 "—"。
 *
 * S8 W4-C (ui-audit O3 "计数与列表同口径，残留单独显示"): 工作区 卡片显示
 * `nonResidueWorkspaceCount`——由这里已经在读的、未过滤的 `list_workspaces`（残留横幅同一份数据）
 * 就地算出（`items.length - residue.length`），不是内核原始的 `counts.workspaces`——与工作区页
 * 默认（隐藏残留）视图的计数口径一致，残留只在横幅里单独出现。`counts.gatekeepers` 已在服务端
 * 排除残留（同一车道）；`counts.users` 仍统计全部用户（含验收残留的待激活账户）——要收窄它需要
 * 这个页面目前不发起的 `list_users` 读，留作后续（见本车道的 PR 报告）。
 *
 * S8 W4-C (ui-audit L1 "两段式"): 下面的 body 先渲染控制塔指标 + 服务健康 + 需要人处理，再是
 * 视觉上次要的区域（版本 / 开始使用 / 最近平台审计，审计最多 5 行）——绑定 API key 留在最后，
 * 已经不在第一屏视线里。
 */
export function PlatformOverviewPage({ http, onKeyBound }: PlatformOverviewPageProps) {
  const t = useT();
  const overview = useCapability<PlatformOverviewWire>(http, 'platform_overview');
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces');
  const status = useCapability<PlatformStatusWire>(http, 'platform_status');
  // Audit P0-4: gate instances discovered but never enabled are a decision only an administrator
  // can make, so they belong in 需要人处理 — and so does (UX acceptance of #538) an instance whose
  // new manifest waits to be adopted, since its gate may already refuse calls because of it. One
  // unfiltered read for both; like `list_workspaces` above, a failure leaves them out, and 需要人处理 says what was not read.
  const gateInstances = useCapabilityList<GateInstanceWire>(
    http,
    'list_gate_instances',
    ALL_GATE_INSTANCES,
  );
  const allGates = gateInstances.state.status === 'ready' ? gateInstances.state.data.items : [];
  const discoveredGates = allGates.filter((gate) => gate.status === 'discovered');
  const pendingManifestGates = allGates.filter((gate) => gate.pendingManifest);
  // Legacy 153 ⑥: an instance whose gate process stopped announcing itself — only whoever runs
  // the gate can bring it back.
  const lostGates = allGates.filter((gate) => gate.status === 'lost');
  // UX acceptance of #538 (out of scope there): an enabled instance whose connector is not
  // platform preset is in no workspace's catalog — a decision only an administrator can make.
  const { read: connectorsRead, byName: connectors } = useConnectorsRead(http);
  const hiddenGates = allGates.filter((gate) => hiddenFromWorkspaces(gate, connectors) !== null);
  // Legacy 223: an adopted manifest some workspaces have not aligned with yet.
  const awaitingGates = allGates.filter((gate) => awaitingWorkspaceCount(gate) > 0);
  // Legacy 1153: a gate that refuses every change until an administrator sets what it may change.
  const changesBlockedGates = allGates.filter((gate) => changesBlocked(gate) !== null);
  const residue =
    workspaces.state.status === 'ready'
      ? workspaces.state.data.items.filter((row) => isResidueWorkspace(row))
      : [];
  const defaultWorkspaceRow =
    workspaces.state.status === 'ready'
      ? workspaces.state.data.items.find((row) => row.isDefault)
      : undefined;
  // ui-audit O3: the same unfiltered read the residue banner above already counts — see this
  // file's own module doc comment.
  const nonResidueWorkspaceCount =
    workspaces.state.status === 'ready'
      ? workspaces.state.data.items.length - residue.length
      : undefined;

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformOverview', t)}
        title={t('概览', 'Overview')}
        description={t(
          '要处理的事、各项服务的健康、费用，以及最近的平台改动。',
          'What needs attention, the health of each service, cost, and recent platform changes.',
        )}
        actions={
          <Button
            variant="ghost"
            icon="refresh"
            onClick={() => {
              void overview.reload();
              void workspaces.reload();
              void status.reload();
              void gateInstances.reload();
              void connectorsRead.reload();
            }}
            loading={overview.state.status === 'ready' && overview.state.refreshing}
            data-testid="platform-overview-refresh"
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />
      <UpdateReminder http={http} />
      {overview.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载概览…', 'Loading overview')}
          testId="platform-overview-loading"
        />
      ) : overview.state.status === 'error' ? (
        <ErrorBanner
          error={overview.state.error}
          title={t('无法加载平台概览', 'Could not load the platform overview')}
          onRetry={() => void overview.reload()}
          testId="platform-overview-error"
        />
      ) : (
        <PlatformOverviewBody
          http={http}
          data={overview.state.data}
          status={status}
          defaultWorkspaceRow={defaultWorkspaceRow}
          defaultWorkspaceRowsReady={workspaces.state.status === 'ready'}
          residueCount={residue.length}
          discoveredGates={discoveredGates}
          lostGates={lostGates}
          pendingManifestGates={pendingManifestGates}
          hiddenGates={hiddenGates}
          awaitingGates={awaitingGates}
          changesBlockedGates={changesBlockedGates}
          allGates={allGates}
          nonResidueWorkspaceCount={nonResidueWorkspaceCount}
          attentionReads={[
            readOf(t('平台概览', 'the overview'), overview),
            readOf(t('各项服务的状态', 'service status'), status),
            readOf(t('门实例', 'gate instances'), gateInstances),
            readOf(t('接入包', 'connectors'), connectorsRead),
            readOf(t('工作区', 'workspaces'), workspaces),
          ]}
          onKeyBound={(result) => {
            onKeyBound?.(result);
            void overview.reload();
          }}
        />
      )}
    </div>
  );
}

const RECENT_AUDIT_LIMIT = 5;

/** One of the reads 需要人处理 is put together from. A refresh that failed counts as not read: the
 *  rows on show are from before it. */
interface AttentionRead {
  readonly name: string;
  readonly status: 'loading' | 'failed' | 'read';
  readonly reload: () => Promise<void>;
}

function readOf<T>(name: string, { state, reload }: Pick<Resource<T>, 'state' | 'reload'>) {
  const failed =
    state.status === 'error' || (state.status === 'ready' && state.refreshError !== null);
  const status = failed ? 'failed' : state.status === 'loading' ? 'loading' : 'read';
  return { name, status, reload } satisfies AttentionRead;
}

const ALL_GATE_INSTANCES: Readonly<Record<string, unknown>> = {};

function PlatformOverviewBody({
  http,
  data,
  status,
  defaultWorkspaceRow,
  defaultWorkspaceRowsReady,
  residueCount,
  discoveredGates,
  lostGates,
  pendingManifestGates,
  hiddenGates,
  awaitingGates,
  changesBlockedGates,
  allGates,
  attentionReads,
  nonResidueWorkspaceCount,
  onKeyBound,
}: {
  /** CB8-2: the cost-trend card makes its own read (`platform_llm_usage_daily`). */
  readonly http: CapabilityCaller;
  readonly data: PlatformOverviewWire;
  readonly status: Resource<PlatformStatusWire>;
  readonly defaultWorkspaceRow: PlatformWorkspaceWire | undefined;
  readonly defaultWorkspaceRowsReady: boolean;
  /** Workspaces of acceptance residue waiting to be purged (S6-A A6). */
  readonly residueCount: number;
  /** Gate instances that announced themselves but were never enabled (audit P0-4). */
  readonly discoveredGates: readonly GateInstanceWire[];
  /** Gate instances whose gate process is offline (`lost`). */
  readonly lostGates: readonly GateInstanceWire[];
  /** Gate instances holding a new manifest that waits to be adopted (`pendingManifest`). */
  readonly pendingManifestGates: readonly GateInstanceWire[];
  /** Enabled gate instances no workspace can see (connector not platform preset). */
  readonly hiddenGates: readonly GateInstanceWire[];
  /** Gate instances some workspaces have not aligned with yet (legacy 223). */
  readonly awaitingGates: readonly GateInstanceWire[];
  /** Legacy 1153: gate instances refusing every change until their change scope is set. */
  readonly changesBlockedGates: readonly GateInstanceWire[];
  readonly allGates: readonly GateInstanceWire[];
  /** What 需要人处理 was read from: 「没有」 is said only once all of it has been. */
  readonly attentionReads: readonly AttentionRead[];
  /** ui-audit O3 — `undefined` while `list_workspaces` is still loading; falls back to the
   *  kernel's raw `counts.workspaces` for that one frame (see this file's own module doc
   *  comment). */
  readonly nonResidueWorkspaceCount: number | undefined;
  readonly onKeyBound: (result: MeResult) => void;
}) {
  const t = useT();
  // C-005 AT4d, legacy 909: every service but the kernel and its database is probed, and only
  // `platform_status` says what the probe found. Batch 10b: the strip counts everything that read
  // lists, so it and 运行状态 give the same numbers; until it answers there is no count to show,
  // and if it fails only the two rows of `platform_overview`'s own are left, and the card says so.
  const statusData = status.state.status === 'ready' ? status.state.data : null;
  const answered = new Set(data.health.map((entry) => entry.service));
  const health = [
    ...data.health,
    ...(statusData?.health.filter((entry) => !answered.has(entry.service)) ?? []),
  ];
  const attentionItems = buildAttentionItems(
    data,
    health,
    residueCount,
    discoveredGates,
    lostGates,
    pendingManifestGates,
    hiddenGates,
    awaitingGates,
    changesBlockedGates,
    allGates,
    t,
  );
  const recentAudit = data.recentAudit.slice(0, RECENT_AUDIT_LIMIT);
  return (
    <>
      <AttentionPanel items={attentionItems} reads={attentionReads} />

      <div className="platform-tiles" data-testid="platform-counts">
        <CountTile
          testId="platform-count-pending-action-requests"
          icon="approvals"
          deco="blue"
          label={t('待审批', 'Pending approvals')}
          value={data.counts.pendingActionRequests}
          sub={t('跨全部工作区', 'Across all workspaces')}
        />
        <CountTile
          testId="platform-count-running-tasks"
          icon="tasks"
          deco="violet"
          label={t('运行中的任务', 'Running tasks')}
          value={data.counts.runningTasks}
          sub={t('跨全部工作区', 'Across all workspaces')}
        />
        <CountTile
          testId="platform-count-users"
          icon="badge"
          deco="pink"
          label={t('用户', 'Users')}
          value={data.counts.users}
          sub={t('平台账户', 'Platform accounts')}
          href={hrefs.platformUsers()}
        />
        <CountTile
          testId="platform-count-workspaces"
          icon="grid"
          deco="cyan"
          label={t('工作区', 'Workspaces')}
          value={nonResidueWorkspaceCount ?? data.counts.workspaces}
          sub={
            nonResidueWorkspaceCount === undefined
              ? undefined
              : t('不含验收残留', 'Without acceptance residue')
          }
          href={hrefs.platformWorkspaces()}
        />
      </div>

      <div className="overview-grid">
        <div className="overview-column">
          <HealthCard data={data} status={status} health={health} />
          <RecentChangesCard rows={data.recentAudit.slice(0, RECENT_AUDIT_LIMIT)} />
        </div>
        <div className="overview-column">
          <CostCard status={status} />
          <GettingStartedCard
            data={data}
            defaultWorkspaceRow={defaultWorkspaceRow}
            defaultWorkspaceRowsReady={defaultWorkspaceRowsReady}
          />
          <GraphFreshnessCard
            freshness={data.graphFreshness}
            workspaces={nonResidueWorkspaceCount}
          />
        </div>
      </div>

      {/* CB8-2 (C-031): the cost per UTC day across every workspace, and which workspaces and
       *  models it went to — `platform_llm_usage_daily`, its own read beside `platform_status`'s
       *  30-day total, so a failure here leaves the card above as it is. */}
      <DashboardCard title={t('费用趋势', 'Cost trend')}>
        <UsageTrend http={http} scope="platform" testId="platform-usage-trend" />
      </DashboardCard>

      {data.counts.pendingActivationUsers > 0 ? <BindApiKeyForm onBound={onKeyBound} /> : null}
    </>
  );
}

/** 需要人处理, one tinted box at the top (design page 10 §04): each item a line with its own way
 *  there, because they go to different pages. One quiet line when there is nothing — said only once
 *  everything it is put together from has been read; until then, or when a part could not be read,
 *  it says that instead. */
function AttentionPanel({
  items,
  reads,
}: {
  readonly items: readonly AttentionItem[];
  readonly reads: readonly AttentionRead[];
}) {
  const t = useT();
  const region = useRef<HTMLElement>(null);
  /** The names being read again after 重试: the line stays put, with a busy button, until all of
   *  them have answered. */
  const [retrying, setRetrying] = useState<readonly string[] | null>(null);
  const failed = reads.filter((read) => read.status === 'failed');
  const missing = retrying ?? failed.map((read) => read.name);
  const loading = reads.some((read) => read.status === 'loading');

  async function retry(): Promise<void> {
    setRetrying(missing);
    await Promise.all(failed.map((read) => read.reload()));
    setRetrying(null);
    // The button pressed is gone or was disabled meanwhile: what came of it takes the focus.
    region.current?.focus();
  }

  const names = missing.join(t('、', ', '));
  const notRead =
    missing.length > 0 ? (
      <div className="attention-unread" data-testid="platform-attention-unread">
        <p>
          <Icon name="alert" size="s" />
          <span>
            {items.length === 0
              ? t(
                  `没读到：${names}。还不能说有没有要处理的事。`,
                  `Could not read: ${names}. Whether anything needs attention is not known yet.`,
                )
              : t(
                  `没读到：${names}。上面的清单可能不全。`,
                  `Could not read: ${names}. The list above may be incomplete.`,
                )}
          </span>
        </p>
        <Button size="s" loading={retrying !== null} onClick={() => void retry()}>
          {t('重试', 'Retry')}
        </Button>
      </div>
    ) : loading ? (
      <p className="attention-clear" data-testid="platform-attention-loading">
        <Icon name="clock" size="s" />
        {items.length === 0
          ? t('正在读取有没有要处理的事…', 'Checking whether anything needs attention…')
          : t('还在读取，清单可能不全…', 'Still reading; the list may be incomplete…')}
      </p>
    ) : null;

  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-label={t('需要人处理', 'Needs attention')}
      className="attention"
      data-testid="platform-attention"
    >
      {items.length > 0 ? (
        <div className="attention-panel">
          <h2 className="attention-title">
            <Icon name="alert" />
            {t(`需要人处理 · ${items.length} 项`, `Needs attention · ${items.length}`)}
          </h2>
          <ul data-testid="platform-attention-items">
            {items.map((item) => (
              <li key={item.key} data-testid="platform-attention-item">
                <span id={`attention-${item.key}`}>{item.title}</span>
                <a
                  href={item.href}
                  id={`attention-go-${item.key}`}
                  aria-labelledby={`attention-go-${item.key} attention-${item.key}`}
                >
                  {t('前往', 'Go')}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notRead ??
        (items.length === 0 ? (
          <p className="attention-clear" data-testid="platform-attention-empty">
            <Icon name="check" size="s" />
            {t('没有需要人工处理的事项', 'Nothing needs attention right now')}
          </p>
        ) : null)}
    </section>
  );
}

/** 服务健康 with what this platform runs beneath it (design page 10 §04): the strip both pages
 *  share, then version, migrations, models and gates as wells. */
function HealthCard({
  data,
  status,
  health,
}: {
  readonly data: PlatformOverviewWire;
  readonly status: Resource<PlatformStatusWire>;
  readonly health: readonly ServiceHealth[];
}) {
  const t = useT();
  const statusData = status.state.status === 'ready' ? status.state.data : null;
  // Review M1: with no readable health file nothing is known to work — not "0". Acceptance-537:
  // nor with no readable models.json.
  const modelsUnknown =
    data.modelsCatalog === 'unreadable' ||
    (data.providerHealthFile !== 'ok' && data.counts.modelsConfigured > 0);
  return (
    <DashboardCard
      title={t('服务健康', 'Health')}
      headRule={false}
      padded={false}
      actions={<a href={hrefs.platformStatus()}>{t('运行状态', 'Status')}</a>}
    >
      <div className="overview-card-body px-4 pb-4" data-testid="platform-health">
        {status.state.status === 'loading' ? (
          <SkeletonRows
            count={1}
            label={t('正在检查各项服务…', 'Checking the services')}
            testId="platform-health-loading"
          />
        ) : (
          <>
            <p className="text-3 text-small">
              {t(`${health.length} 个服务`, `${health.length} service(s)`)}
              {statusData !== null ? (
                <>
                  {t(' · 检查于 ', ' · checked ')}
                  <span data-volatile="">{formatDateTime(statusData.checkedAt)}</span>
                </>
              ) : null}
            </p>
            <ServiceHealthStrip health={health} testId="platform-health-strip" />
            {statusData === null ? (
              <p className="text-3 text-small" data-testid="platform-health-partial">
                {t(
                  '只有内核和数据库：其他服务的状态这次没读到。',
                  'Kernel and database only: the other services could not be read this time.',
                )}
              </p>
            ) : null}
          </>
        )}
        <Wells
          items={[
            {
              key: 'kernel',
              label: t('内核版本', 'Kernel version'),
              value: data.version.kernel,
              testId: 'platform-version-kernel',
            },
            {
              key: 'migrations',
              label: t('已应用迁移', 'Migrations applied'),
              // Volatile: every new migration changes both, and the name's length moves the page.
              value: <span data-volatile="">{data.version.migrationsApplied}</span>,
              sub:
                data.version.latestMigration === null ? undefined : (
                  <>
                    {t('最新 ', 'Latest ')}
                    <span data-volatile="">{data.version.latestMigration}</span>
                  </>
                ),
              testId: 'platform-version-migrations',
            },
            {
              key: 'models',
              label: t('可用模型', 'Models available'),
              value: modelsUnknown ? '—' : data.counts.modelsAvailable,
              sub:
                data.modelsCatalog === 'unreadable'
                  ? t('模型配置文件读不了', 'Model configuration unreadable')
                  : modelsUnknown
                    ? t(
                        `已配置 ${data.counts.modelsConfigured} 个，状态未知`,
                        `${data.counts.modelsConfigured} configured; status unknown`,
                      )
                    : data.counts.modelsConfigured > data.counts.modelsAvailable
                      ? t(
                          `已配置 ${data.counts.modelsConfigured} 个，只计测试通过的`,
                          `${data.counts.modelsConfigured} configured; only tested ones count`,
                        )
                      : undefined,
              testId: 'platform-count-models',
            },
            {
              key: 'gates',
              label: t('工作区接入的门', 'Workspace gates'),
              value: data.counts.gatekeepers,
              testId: 'platform-count-gatekeepers',
            },
          ]}
        />
        {statusData?.attachmentProcessing ? (
          <p className="text-3 text-small" data-testid="platform-attachment-processing">
            {t('附件处理：', 'Attachment processing: ')}
            {attachmentProcessingText(statusData.attachmentProcessing, t)}
          </p>
        ) : null}
      </div>
    </DashboardCard>
  );
}

function RecentChangesCard({ rows }: { readonly rows: PlatformOverviewWire['recentAudit'] }) {
  const t = useT();
  return (
    <DashboardCard
      title={t('最近平台改动', 'Recent platform changes')}
      actions={<a href={hrefs.platformAudit()}>{t('查看全部', 'View all')}</a>}
      padded={false}
    >
      {rows.length === 0 ? (
        <EmptyState
          icon="search"
          title={t('最近没有平台改动', 'No recent platform changes')}
          // Legacy 246 c: the kernel looks only at the newest 1000 platform audit records.
          body={t(
            '这里只看最近 1000 条平台审计记录里的改动；更早的在「查看全部」里。',
            'Only the newest 1000 platform audit records are checked for changes; older ones are under “View all”.',
          )}
          testId="platform-overview-audit-empty"
        />
      ) : (
        <DataList
          ariaLabel={t('最近平台改动', 'Recent platform changes')}
          testId="platform-overview-audit"
        >
          {rows.map((row) => (
            <DataRow
              key={row.id}
              testId="platform-overview-audit-row"
              className="audit-row"
              title={<PlatformChangeTitle row={row} />}
              meta={<PlatformChangeMeta row={row} />}
            />
          ))}
        </DataList>
      )}
    </DashboardCard>
  );
}

/** 开始使用 (design page 10 §04): how far along as a ring, the steps left with where to do each,
 *  and the ones done folded away. */
function GettingStartedCard({
  data,
  defaultWorkspaceRow,
  defaultWorkspaceRowsReady,
}: {
  readonly data: PlatformOverviewWire;
  readonly defaultWorkspaceRow: PlatformWorkspaceWire | undefined;
  readonly defaultWorkspaceRowsReady: boolean;
}) {
  const t = useT();
  const total = data.checklist.length;
  const done = data.checklist.filter((item) => item.done);
  const left = data.checklist.filter((item) => !item.done);
  const row = (item: ChecklistItem) => (
    <DataRow
      key={item.key}
      testId="platform-checklist-item"
      leading={
        <Icon
          name={item.done ? 'check' : 'clock'}
          label={item.done ? t('已完成', 'Done') : t('待完成', 'To do')}
        />
      }
      title={t(CHECKLIST_LABELS[item.key].zh, CHECKLIST_LABELS[item.key].en)}
      meta={checklistDetail(
        item,
        data.counts,
        data.providerHealthFile,
        data.modelsCatalog,
        defaultWorkspaceRow,
        defaultWorkspaceRowsReady,
        t,
      )}
      trailing={checklistTrailing(item, data.counts, data.modelsCatalog, t)}
    />
  );
  return (
    <DashboardCard padded={false} data-testid="platform-checklist">
      <div className="setup-head">
        <Ring value={done.length} total={total} size={56} series={1}>
          {`${done.length}/${total}`}
        </Ring>
        <div>
          <h2 className="text-14 font-semibold text-text">{t('开始使用', 'Getting started')}</h2>
          <p className="text-3 text-small" data-testid="platform-checklist-left">
            {left.length === 0
              ? t(`${total} 步都做完了`, `All ${total} steps done`)
              : t(
                  `做完 ${done.length} 步，还差 ${left.length} 步`,
                  `${done.length} done, ${left.length} to go`,
                )}
          </p>
        </div>
      </div>
      {left.length > 0 ? (
        <DataList ariaLabel={t('还没做的步骤', 'Steps left')}>{left.map(row)}</DataList>
      ) : null}
      {done.length > 0 ? (
        <details className="setup-done" data-testid="platform-checklist-done">
          <summary>{t(`做完的 ${done.length} 步`, `${done.length} done`)}</summary>
          <DataList ariaLabel={t('做完的步骤', 'Steps done')}>{done.map(row)}</DataList>
        </details>
      ) : null}
    </DashboardCard>
  );
}

/** 图谱新鲜度 (design page 10 §04): how many workspaces have a source that stopped observing, out
 *  of the ones the kernel counts (acceptance residue left out on both sides). The bar waits for the
 *  workspace list; the words come from `platform_overview` alone. */
function GraphFreshnessCard({
  freshness,
  workspaces,
}: {
  readonly freshness: PlatformOverviewWire['graphFreshness'];
  readonly workspaces: number | undefined;
}) {
  const t = useT();
  const stale = freshness.affectedWorkspaceCount;
  const hours = Math.round(freshness.staleThresholdMs / 3_600_000);
  return (
    <DashboardCard
      title={t('图谱新鲜度', 'Graph freshness')}
      titleInfo={{
        topic: t('图谱新鲜度', 'Graph freshness'),
        text: t(
          `一个来源观测过、但超过 ${hours} 小时没有新的观测，就算陈旧。从没观测过的来源不算。`,
          `A source that has observed before but not in the last ${hours} hours is stale. One that never observed does not count.`,
        ),
      }}
      headRule={false}
      padded={false}
      data-testid="platform-graph-freshness"
    >
      <div className="overview-card-body px-4 pb-4">
        <p className="text-2 text-small" data-testid="platform-graph-freshness-text">
          {freshness.staleSourceCount === 0
            ? t('没有陈旧的来源', 'No stale source')
            : t(
                `${freshness.staleSourceCount} 个来源陈旧，在 ${stale} 个工作区里`,
                `${freshness.staleSourceCount} stale source(s), in ${stale} workspace(s)`,
              )}
        </p>
        {workspaces !== undefined && workspaces > 0 ? (
          <Meter
            label={t('工作区', 'Workspaces')}
            testId="platform-graph-freshness-meter"
            segments={[
              {
                key: 'fresh',
                label: t('没有陈旧来源的工作区', 'Workspaces without a stale source'),
                value: Math.max(0, workspaces - stale),
                display: t(
                  `${Math.max(0, workspaces - stale)} 个`,
                  `${Math.max(0, workspaces - stale)}`,
                ),
                series: 3,
              },
            ]}
            rest={{
              label: t('有陈旧来源的工作区', 'Workspaces with one'),
              value: stale,
              display: t(`${stale} 个`, `${stale}`),
            }}
          />
        ) : null}
      </div>
    </DashboardCard>
  );
}

interface AttentionItem {
  readonly key: string;
  readonly title: string;
  readonly href: string;
}

/** O1's "需要人处理" list — composed client-side from `platform_overview`'s own `health` (with the
 *  llm-proxy and attachment parser rows from the page's `platform_status` read added, AT4d and
 *  legacy 909), `modelProviders`
 *  and `counts`, never a separate read (see this file's own module doc comment for why). A degraded
 *  or down service and a pending-activation user count are both already surfaced elsewhere on
 *  this page (the health chips, the checklist's `users` row) — this list exists to pull the ones
 *  that need a *decision*, not just a status, into one place. */
function buildAttentionItems(
  data: PlatformOverviewWire,
  health: readonly ServiceHealth[],
  residueCount: number,
  discoveredGates: readonly GateInstanceWire[],
  lostGates: readonly GateInstanceWire[],
  pendingManifestGates: readonly GateInstanceWire[],
  hiddenGates: readonly GateInstanceWire[],
  awaitingGates: readonly GateInstanceWire[],
  changesBlockedGates: readonly GateInstanceWire[],
  allGates: readonly GateInstanceWire[],
  t: Translate,
): readonly AttentionItem[] {
  const items: AttentionItem[] = [];
  // Legacy K (UX acceptance of #538): first, since calls may already be refused because of it —
  // the same `refusedOperations` the instance's own notice reads.
  for (const gate of pendingManifestGates) {
    const refusing = (gate.pendingManifest?.refusedOperations.length ?? 0) > 0;
    items.push({
      key: `gate-pending-manifest-${gate.gateId}`,
      title: refusing
        ? t(
            `门「${gate.displayName}」公布了新清单，待采用（对它的调用正被拒绝）`,
            `Gate "${gate.displayName}" announced a new manifest to adopt (calls to it are being refused)`,
          )
        : t(
            `门「${gate.displayName}」公布了新清单，待采用`,
            `Gate "${gate.displayName}" announced a new manifest to adopt`,
          ),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  // Legacy 223: adopted, yet the gate still refuses some workspaces' calls until they align —
  // their owners' work, but only the administrator sees all of them, so it is listed here.
  for (const gate of awaitingGates) {
    items.push({
      key: `gate-awaiting-workspaces-${gate.gateId}`,
      title: awaitingWorkspacesTitle(gate, t),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  for (const gate of changesBlockedGates) {
    items.push({
      key: `gate-changes-blocked-${gate.gateId}`,
      title: changesBlockedTitle(gate, t),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  for (const gate of discoveredGates) {
    items.push({
      key: `gate-discovered-${gate.gateId}`,
      title: t(
        `门实例「${gate.displayName}」已发现，等待启用`,
        `Gate instance "${gate.displayName}" was discovered and awaits enabling`,
      ),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  for (const gate of lostGates) {
    items.push({
      key: `gate-lost-${gate.gateId}`,
      title: t(
        `门实例「${gate.displayName}」离线，先恢复它的门进程`,
        `Gate instance "${gate.displayName}" is offline; bring its gate process back`,
      ),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  for (const gate of hiddenGates) {
    items.push({
      key: `gate-hidden-${gate.gateId}`,
      title: hiddenInstanceTitle(gate, t),
      href: hrefs.platformGateInstance(gate.gateId),
    });
  }
  // Review M1: models.json was read but provider-health.json was not — every provider's status is
  // unknown. One item says so. Legacy 909: no health row stands for either file any more, so a
  // degraded or down llm-proxy is listed whatever the files say.
  const healthUnreadable = data.providerHealthFile !== 'ok' && data.counts.modelsConfigured > 0;
  const catalogUnreadable = data.modelsCatalog === 'unreadable';
  for (const [index, entry] of health.entries()) {
    if (entry.status !== 'degraded' && entry.status !== 'down') continue;
    if (isGateService(entry.service)) {
      // The row carries the gate's name only, and two gates may share one.
      const named = allGates.filter((gate) => gateServiceName(gate) === entry.service);
      const others = named.filter((gate) => gate.status !== 'lost');
      // A gate that went offline is listed as itself, above.
      if (named.length > 0 && others.length === 0) continue;
      const [only] = others;
      const name = gateNameOf(entry.service);
      items.push({
        key: `health-${entry.service}-${index}`,
        title:
          entry.status === 'down'
            ? t(`门实例「${name}」不可用`, `Gate instance "${name}" is down`)
            : t(`门实例「${name}」部分可用`, `Gate instance "${name}" is degraded`),
        href:
          only !== undefined && others.length === 1
            ? hrefs.platformGateInstance(only.gateId)
            : hrefs.platformStatus(),
      });
      continue;
    }
    items.push({
      key: `health-${entry.service}`,
      title:
        entry.status === 'down'
          ? t(`${entry.service} 服务离线`, `${entry.service} is down`)
          : t(`${entry.service} 服务异常`, `${entry.service} is degraded`),
      href: hrefs.platformStatus(),
    });
  }
  if (catalogUnreadable) {
    items.push({
      key: 'models-catalog-unreadable',
      title: t(
        '模型配置文件读不了，模型都用不了',
        'The model configuration file cannot be read; no model is usable',
      ),
      href: hrefs.platformModels(),
    });
  } else if (healthUnreadable) {
    items.push({
      key: 'model-provider-health-unreadable',
      title: t(
        `读不到模型供应商状态（${data.counts.modelsConfigured} 个模型状态未知）`,
        `Model provider status unreadable (${data.counts.modelsConfigured} model(s) with unknown status)`,
      ),
      href: hrefs.platformModels(),
    });
  } else {
    items.push(...providerAttentionItems(data.modelProviders, t));
  }
  if (data.counts.pendingActivationUsers > 0) {
    items.push({
      key: 'pending-activation',
      title: t(
        `${data.counts.pendingActivationUsers} 位用户待激活`,
        `${data.counts.pendingActivationUsers} user(s) awaiting activation`,
      ),
      href: hrefs.platformUsers(),
    });
  }
  // S6-A A6: housekeeping, so last.
  if (residueCount > 0) {
    items.push({
      key: 'residue',
      title: t(
        `验收残留 ${residueCount} 个工作区待清除（已停用或已到期的临时工作区）`,
        `${residueCount} workspace(s) of acceptance residue await purging (disabled, or ephemeral past expiry)`,
      ),
      href: residueWorkspacesHref(),
    });
  }
  return items;
}

/**
 * Audit P0-2: providers whose models a member can pick but whose calls fail, were never verified,
 * or have no status — one item per status (#530 P2: eleven single rows crowded the list), naming
 * the providers and linking straight to the one when there is only one. `disabled` is an
 * administrator's choice, not a to-do, and is not listed.
 */
function providerAttentionItems(
  providers: PlatformOverviewWire['modelProviders'],
  t: Translate,
): AttentionItem[] {
  const byStatus = new Map<ProviderStatusKind, { ids: string[]; models: number }>();
  for (const provider of providers) {
    const kind: ProviderStatusKind = provider.health?.status ?? 'unknown';
    if (kind === 'ok' || kind === 'disabled') continue;
    const group = byStatus.get(kind) ?? { ids: [], models: 0 };
    group.ids.push(provider.id);
    group.models += provider.models;
    byStatus.set(kind, group);
  }
  return [...byStatus].map(([kind, group]) => {
    const health = describeProviderHealth(kind);
    const [only] = group.ids;
    return {
      key: `model-provider-${kind}`,
      title:
        group.ids.length === 1
          ? t(
              `模型供应商「${only}」${health.zh}（${group.models} 个模型）`,
              `Model provider "${only}": ${health.en} (${group.models} model(s))`,
            )
          : t(
              `${health.zh}：${group.ids.length} 个模型供应商（${group.ids.join('、')}），共 ${group.models} 个模型`,
              `${health.en}: ${group.ids.length} model providers (${group.ids.join(', ')}), ${group.models} model(s)`,
            ),
      href:
        only !== undefined && group.ids.length === 1
          ? hrefs.platformModelsProvider(only)
          : hrefs.platformModels(),
    };
  });
}

/** O1's "费用" metric — `platform_status`'s 30-day cross-workspace `llmUsage30d` rollup (the one
 *  existing capability read this lane found backing any of §5.9's four metrics — see this file's
 *  own module doc comment for "待处理" / "运行中" / "图谱新鲜度", which have none). A separate
 *  `useCapability` from `platform_overview`'s own, so a `platform_status` failure degrades only
 *  this one card, never the whole page. */
function CostCard({ status }: { readonly status: Resource<PlatformStatusWire> }) {
  const t = useT();
  return (
    <DashboardCard
      title={t('费用（近 30 天）', 'Cost (30d)')}
      headRule={false}
      padded={false}
      actions={<a href={hrefs.platformStatus()}>{t('查看详情', 'View details')}</a>}
    >
      {status.state.status === 'loading' ? (
        <div className="px-4 pb-4">
          <SkeletonRows
            count={1}
            label={t('正在加载费用…', 'Loading cost')}
            testId="platform-cost-loading"
          />
        </div>
      ) : status.state.status === 'error' ? (
        <div className="px-4 pb-4">
          <ErrorBanner
            error={status.state.error}
            title={t('无法加载费用', 'Could not load cost')}
            onRetry={() => void status.reload()}
            testId="platform-cost-error"
          />
        </div>
      ) : (
        <div className="overview-card-body px-4 pb-4" data-testid="platform-cost">
          <p className="text-3 text-small">{t('全部工作区', 'All workspaces')}</p>
          <p className="cost-figure">
            <strong
              data-testid="platform-cost-value"
              data-none={status.state.data.llmUsage30d.totalCostUsd === null ? '' : undefined}
            >
              {status.state.data.llmUsage30d.totalCostUsd !== null
                ? `$${status.state.data.llmUsage30d.totalCostUsd.toFixed(2)}`
                : t('无费用记录', 'No cost recorded')}
            </strong>
            <span>
              {t(
                `${status.state.data.llmUsage30d.callCount.toLocaleString()} 次调用`,
                `${status.state.data.llmUsage30d.callCount.toLocaleString()} call(s)`,
              )}
            </span>
          </p>
          <TokenSplit usage={status.state.data.llmUsage30d} />
        </div>
      )}
    </DashboardCard>
  );
}

/** How the 30 days' tokens split between input and output — one meter, both series named in its
 *  legend and read out in its caption. Nothing is drawn before there are any tokens. */
function TokenSplit({ usage }: { readonly usage: PlatformStatusWire['llmUsage30d'] }) {
  const t = useT();
  const { lang } = useLang();
  const input = usage.totalInputTokens;
  const output = usage.totalOutputTokens;
  if (input + output <= 0) return null;
  const number = new Intl.NumberFormat(lang === 'en' ? 'en' : 'zh-CN', { notation: 'compact' });
  return (
    <Meter
      label={t('近 30 天的 tokens', 'Tokens, last 30 days')}
      testId="platform-token-split"
      segments={[
        {
          key: 'input',
          label: t('输入', 'Input'),
          value: input,
          display: number.format(input),
          series: 1,
        },
        {
          key: 'output',
          label: t('输出', 'Output'),
          value: output,
          display: number.format(output),
          series: 2,
        },
      ]}
    />
  );
}

function checklistTrailing(
  item: ChecklistItem,
  counts: PlatformOverviewWire['counts'],
  modelsCatalog: PlatformOverviewWire['modelsCatalog'],
  t: Translate,
) {
  // Audit acceptance-537: a broken models.json is fixed on the providers page (its error banner
  // says how), not by adding a provider.
  if (item.key === 'providers' && !item.done && modelsCatalog === 'unreadable') {
    return (
      <a
        href={hrefs.platformModels()}
        className="inline-flex min-h-9 items-center"
        data-testid="checklist-fix-models"
      >
        {t('去修复', 'Fix it')}
      </a>
    );
  }
  // Audit P0-2: models configured but none whose provider passed a test — the providers table,
  // where 测试 is, not a new provider.
  if (item.key === 'providers' && !item.done && counts.modelsConfigured > 0) {
    return (
      <a
        href={hrefs.platformModels()}
        className="inline-flex min-h-9 items-center"
        data-testid="checklist-test-provider"
      >
        {t('去测试供应商', 'Test the providers')}
      </a>
    );
  }
  // Audit P0-3: an undone 模型供应商 step opens 新增供应商 directly, named as what it does.
  if (item.key === 'providers' && !item.done) {
    return (
      <a
        href={hrefs.platformModelsNewProvider()}
        className="inline-flex min-h-9 items-center"
        data-testid="checklist-add-provider"
      >
        {t('添加供应商', 'Add a provider')}
      </a>
    );
  }
  const href = CHECKLIST_LINKS[item.key];
  // S8 W1-A8 (audit S6): a bare `<a>` here rendered a 45×21 hit area, under the §5.9 principle-6
  // 36px floor. `inline-flex min-h-9 items-center` is the same already-generated Tailwind
  // utility trio `kit/page-header.tsx`'s breadcrumb link uses for the identical problem — reused
  // here rather than adding a one-off CSS rule, since the classes exist in the build either way.
  if (href) {
    return (
      <a href={href} className="inline-flex min-h-9 items-center">
        {t('前往', 'Go')}
      </a>
    );
  }
  return undefined;
}

/** A count on the overview — the kit's `StatTile` (console redesign batch 1b, the data-panel
 *  board): label, figure, an optional context line, its decorative icon tile (`--deco-*`, a
 *  category, never good or bad). */
function CountTile({
  testId,
  icon,
  deco,
  label,
  value,
  sub,
  href,
}: {
  readonly testId: string;
  readonly icon: IconName;
  readonly deco: StatTileDeco;
  readonly label: string;
  readonly value: number | string;
  /** A line under the value qualifying it. */
  readonly sub?: string;
  /** Opens the list behind the number. */
  readonly href?: string;
}) {
  return (
    <StatTile
      testId={testId}
      icon={<Icon name={icon} />}
      deco={deco}
      label={label}
      value={value}
      sub={sub}
      href={href}
    />
  );
}
