import type {
  AvailableGateInstanceWire,
  ExecutionReadinessGateWire,
  GatekeeperDetachResultWire,
  OperationSummaryWire,
  PublishManifestResultWire,
  RotateConnectionSecretResultWire,
} from '@nexttime/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import type { ResourceState } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { DraftAsRead, ManifestPublishPlan } from '../../lib/connections.js';
import { isDraftChangedError } from '../../lib/errors.js';
import { actionKindTagText, formatDateTime, formatTime, shortId } from '../../lib/format.js';
import { type GatekeeperDetail, gateRefusal, operationKey } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { transportKindLabel } from '../../lib/labels.js';
import { type SystemView, hrefs } from '../../lib/router.js';
import { DefinitionMismatchNotice } from '../connect/DefinitionDrift.js';
import { ManifestPublishResultNotice } from '../connect/GateOwnedParams.js';
import { type FirstPublish, firstPublishConsequence } from '../connect/GovernanceChange.js';
import { RefreshOperationGovernanceConfirm } from '../connect/RefreshOperationGovernanceConfirm.js';
import { UnusableOperationsNotice } from '../connect/UnusableOperations.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { InfoLabel } from '../kit/info-tip.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { useReadinessReader } from '../readiness/FixHint.js';
import { announceReadinessChange } from '../readiness/useExecutionReadiness.js';
import {
  DisconnectSystemSection,
  DisconnectSystemSheet,
  DisconnectedNotice,
  ReconnectSystem,
} from './DisconnectSystem.js';
import {
  GateAddressChangeOutcome,
  GateAddressChangeSheet,
  PendingGateAddressChange,
} from './GateAddressChangeSheet.js';
import { GovernanceDriftNotice } from './GovernanceDriftNotice.js';
import {
  type SystemAccessDirectory,
  SystemAccessGrants,
  type SystemAccessMembers,
} from './SystemAccessGrants.js';
import { GateSuspensionNotice, SystemAccessOperations } from './SystemAccessOperations.js';
import { MyReachability } from './SystemAccessReachability.js';
import { plural } from './plural.js';

export interface SystemAccessHealth {
  /** Linked to a platform gate instance (`list_available_gate_instances`) — `false` for a gate
   *  the workspace connected itself (`create_connection`). */
  readonly linked: boolean;
  /** A linked gate's instance health (the catalog's stored value); legacy 253: for a gate the
   *  workspace connected itself, its live probe (`execution_readiness` with `includeGateHealth`)
   *  once that read is back — given only for a gate the reader's agent can reach, never for one the
   *  platform suspended. Absent while unknown. Once the detail probed the gate itself, that answer
   *  takes its place, in the list too. */
  readonly health?: string;
  /** `AvailableGateInstanceWire.transportKind` (`ssh`/`http`/`mcp`/`cli`) — `undefined` for a
   *  gate that is not linked, which carries no transport signal. */
  readonly transportKind?: string;
  /** `AvailableGateInstanceWire.gateId` — the *platform* gate instance id (distinct from
   *  `gate.gateId`, the Gatekeeper Object id) — only present when `linked`. Closing wave C6 (G3):
   *  what `preview_gate_instance_enable`/`RefreshOperationGovernanceConfirm` read the announced
   *  manifest from. */
  readonly platformGateId?: string;
  readonly credentialMode?: AvailableGateInstanceWire['credentialMode'];
}

/** What 「发布清单」 would publish on this gate and what it leaves, from the page's
 *  `list_operations` read (`lib/connections` `manifestPublishPlan`). */
export interface SystemPublishPlan {
  /** This gate's drafts as that read saw them (review #493 on #592: the kernel publishes nothing
   *  when one changed since). */
  readonly drafts: readonly DraftAsRead[];
  /** How many of them 「发布清单」 actually publishes — the gate's own drafts, not proposals or ones
   *  held back for a gate-owned param, suspected credentials or answers that mean "does not
   *  exist". */
  readonly publishableCount: number;
  /** Legacy 349: the first versions among them that write or are high impact — 「发布清单」 confirms
   *  these before it publishes, as the catalog's own Publish does. */
  readonly firstPublishes: readonly FirstPublish[];
  /** UX acceptance of #1377 (P3): the gate's own drafts 「发布清单」 leaves for a person to publish
   *  in the catalog (suspected credentials, answers that mean "does not exist"). */
  readonly heldForAPerson: readonly string[];
  /** Legacy 490: the gate's own drafts 「发布清单」 leaves as drafts, by why — named in its confirm
   *  before the click, not only in the result after it. */
  readonly heldBack: Pick<ManifestPublishPlan, 'gateOwned' | 'credentials' | 'absentAnswers'>;
}

export interface SystemAccessDetailProps {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly healthInfo: SystemAccessHealth;
  readonly view: SystemView;
  readonly onView: (view: SystemView) => void;
  readonly plan: SystemPublishPlan;
  readonly operations: ResourceState<readonly OperationSummaryWire[]>;
  readonly onRetryOperations: () => void;
  readonly canPublish: boolean;
  readonly onPublished: () => void;
  /** `workerDefinitionId -> name`, from the same `execution_readiness` read `gate` came from. */
  readonly workerNames: ReadonlyMap<string, string>;
  readonly directory: SystemAccessDirectory;
  readonly members: SystemAccessMembers;
  /** Grant/revoke affordances — owner-only per the kernel (`grant_capability`/`revoke_capability`
   *  are `minRole:'owner'`; `list_grants` itself is operator-readable, so an operator can see who
   *  is granted without being able to act on them). */
  readonly canManage: boolean;
  /** C-011: may disconnect the system from the workspace, and reconnect it (owners). */
  readonly canDisconnect: boolean;
  readonly canReconnect: boolean;
  /** It was disconnected or reconnected here; resolves once the page's own reads say so. */
  readonly onConnectionChanged: () => Promise<void>;
  readonly onGrant: () => void;
  readonly onRevoke: (grantId: string) => Promise<void>;
  readonly selfPrincipalId: string | null;
  /** `session.user?.platformRole === 'admin'` — a refused call that waits on the platform adopting
   *  the gate's new manifest then links to the gate instance (UX acceptance of #538). */
  readonly platformAdmin?: boolean;
  /** Legacy 716: a proposal to move the gate may have been made or withdrawn here, so the page
   *  reads its marks again. */
  readonly onAddressChanged?: () => void;
  /** The gate's live probe, as `get_gatekeeper` answered it. */
  readonly onHealthRead?: (gatekeeperId: string, health: string) => void;
  /** The new secret, to be shown once. The page shows it, not this component: a rotation that
   *  answers after the reader opened another system or tab must not lose it. */
  readonly onSecretIssued: (issued: IssuedConnectionSecret) => void;
}

export interface IssuedConnectionSecret {
  readonly gateName: string;
  readonly secret: string;
}

/**
 * components/systems/SystemAccessDetail: one system of 系统与授权, beside the list (round-4 design):
 * what it is and whether it answers, then four tabs. 「动作」 what it can do, its manifest and the
 * Workers that cover it; 「授权」 who may do it (`SystemAccessGrants`); 「连接密钥」 and 「地址」 for the
 * owner of a gate the workspace connected itself: a catalog gate's are the platform instance's, so
 * those tabs would hold nothing but that sentence.
 *
 * `get_gatekeeper` probes the gate on every read, so 「测试连接」 is that read again, and the health
 * beside it says when it was checked.
 */
export function SystemAccessDetail(props: SystemAccessDetailProps) {
  const {
    http,
    gate,
    healthInfo,
    view,
    onView,
    directory,
    onPublished,
    platformAdmin = false,
    onAddressChanged,
    onHealthRead,
  } = props;
  const t = useT();
  const reader = useReadinessReader(http);
  const detail = useCapability<GatekeeperDetail>(http, 'get_gatekeeper', {
    gatekeeperId: gate.gateId,
  });
  const read = detail.state.status === 'ready' ? detail.state.data : undefined;
  const checking =
    detail.state.status === 'loading' ||
    (detail.state.status === 'ready' && detail.state.refreshing);
  const checkedAt = useCheckedAt(detail.state);
  const probed = checking ? undefined : read?.health;
  useEffect(() => {
    if (probed !== undefined) onHealthRead?.(gate.gateId, probed);
  }, [probed, gate.gateId, onHealthRead]);
  const health = read?.health ?? healthInfo.health;
  // Legacy 1185: when it is every read, nobody can call it directly, whatever their access reads.
  const refusal = gateRefusal(health, read, gate.definitionMismatch);
  const suspended = gate.reason === 'suspended_by_platform' || read?.platformSuspension;
  // C-011: while it is disconnected nothing about it is managed here but bringing it back.
  const detached = read?.detachment !== undefined || gate.reason === 'detached';
  const canManage = props.canManage && !detached;
  const cutOff = suspended || detached;
  const [disconnecting, setDisconnecting] = useState(false);
  const [ended, setEnded] = useState<GatekeeperDetachResultWire | null>(null);
  // The button pressed goes with what it did, so focus moves on to what took its place.
  const noticeRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  async function readAgain(): Promise<void> {
    await Promise.all([detail.reload(), props.onConnectionChanged()]);
  }

  // R-01 (D-01): a gate the workspace connected itself (not a catalog instance) authenticates the
  // kernel with its own connection secret, and has an address of its own; its owner renews the one
  // and moves the other here.
  const ownConnection = canManage && !healthInfo.linked;
  const shownView: SystemView =
    (view === 'secret' || view === 'address') && !ownConnection ? 'access' : view;
  // Review #501 of #1158: a proposal just withdrawn is gone at once, not after the read again.
  const [withdrawnId, setWithdrawnId] = useState<string | null>(null);
  const pendingMove =
    read?.pendingAddressChange && read.pendingAddressChange.id !== withdrawnId
      ? read.pendingAddressChange
      : null;

  return (
    <article className="system-detail" data-gatekeeper-id={gate.gateId}>
      <header className="system-detail-head">
        <div className="system-detail-top">
          <h2 className="system-detail-title" ref={titleRef} tabIndex={-1}>
            {gate.name}
          </h2>
          {cutOff ? null : (
            <Button
              variant="secondary"
              size="s"
              // Not `disabled`: the button the reader just pressed would lose the keyboard focus.
              onClick={() => {
                if (!checking) void detail.reload();
              }}
              aria-disabled={checking}
              className="aria-disabled:opacity-55"
              data-testid="system-test-connection"
            >
              {checking ? t('正在检查…', 'Checking…') : t('测试连接', 'Test connection')}
            </Button>
          )}
        </div>
        <div className="system-detail-meta">
          {healthInfo.transportKind !== undefined ? (
            <span className="tag">{transportKindLabel(healthInfo.transportKind, t)}</span>
          ) : null}
          {/* UX acceptance of #612 (P2-3): a gate the workspace connected itself is a first-class
              system with its own resync, not something being phased out — never 「旧注册」. */}
          {!healthInfo.linked ? (
            <InfoLabel
              className="tag"
              testId="gatekeeper-self-connected-tag"
              tip={t(
                '工作区自己接入的门，不经平台门实例目录；门改了清单后，在「动作」里重新读取',
                'Connected by this workspace, outside the platform gate-instance catalog. After the gate’s manifest changes, re-read it under “Actions”',
              )}
            >
              {t('自己接入', 'Self-connected')}
            </InfoLabel>
          ) : null}
          <span>
            {t('门', 'Gate')}{' '}
            {healthInfo.platformGateId !== undefined ? (
              <span className="mono">{healthInfo.platformGateId}</span>
            ) : (
              <span className="mono" data-volatile="">
                {shortId(gate.gateId)}
              </span>
            )}
          </span>
          {/* What the last check found; announced, since 「测试连接」 changes nothing else. */}
          <output className="system-detail-health">
            {suspended ? (
              // Legacy 872: the platform suspended it — the kernel does not contact it then.
              <span className="text-3" data-testid="gatekeeper-health-not-checked">
                {t('平台暂停期间不检查', 'Not checked while the platform suspends it')}
              </span>
            ) : detached ? (
              <span className="text-3" data-testid="gatekeeper-health-not-checked">
                {t('断开期间不检查', 'Not checked while it is disconnected')}
              </span>
            ) : health !== undefined ? (
              <StatusChip
                machine="gateHealth"
                status={health}
                size="s"
                testId="gatekeeper-health"
              />
            ) : null}
            {checkedAt !== null && !cutOff && !checking ? (
              <time title={formatDateTime(checkedAt)} data-volatile="">
                {t(`${formatTime(checkedAt)} 检查`, `checked ${formatTime(checkedAt)}`)}
              </time>
            ) : null}
          </output>
          {pendingMove !== null && ownConnection ? (
            <Button
              variant="ghost"
              size="s"
              onClick={() => onView('address')}
              data-testid="gatekeeper-address-change-pending"
            >
              {t('换地址待审批，查看', 'Move awaiting approval: view')}
            </Button>
          ) : null}
        </div>
        {/* The notice below says nobody here can use it, and who brings it back. */}
        {detached ? null : (
          <MyReachability gate={gate} health={health} refusal={refusal} reader={reader} />
        )}
      </header>

      {detail.state.status === 'error' ? (
        <ErrorBanner
          error={detail.state.error}
          title={t('没能读取这个系统的状态', 'Could not read this system’s state')}
          onRetry={() => void detail.reload()}
          testId="gatekeeper-detail-error"
        />
      ) : detail.state.status === 'ready' && detail.state.refreshError !== null ? (
        <ErrorBanner
          error={detail.state.refreshError}
          title={t(
            '这次没检查成，上面是上一次的结果',
            'This check did not go through; above is the last result',
          )}
          onRetry={() => void detail.reload()}
          testId="gatekeeper-detail-stale"
        />
      ) : null}
      {read?.platformSuspension ? (
        <GateSuspensionNotice suspension={read.platformSuspension} />
      ) : null}
      {detached ? (
        <div ref={noticeRef} tabIndex={-1}>
          <DisconnectedNotice detachment={read?.detachment} ended={ended}>
            {props.canReconnect ? (
              <ReconnectSystem
                http={http}
                gatekeeperId={gate.gateId}
                gateName={gate.name}
                onReconnected={async () => {
                  await readAgain();
                  setEnded(null);
                  titleRef.current?.focus();
                }}
              />
            ) : null}
          </DisconnectedNotice>
        </div>
      ) : (
        <>
          <UnusableOperationsNotice
            health={read?.health}
            operations={read?.unusableOperations}
            operationCount={gate.observeOperationCount + gate.executeOperationCount}
            transportKind={healthInfo.transportKind}
            reader={platformAdmin ? 'keeper' : 'member'}
            testId="system-unusable-operations"
          />
          <DefinitionMismatchNotice
            mismatch={gate.definitionMismatch}
            platformAdmin={platformAdmin}
            platformGateId={healthInfo.platformGateId}
            canManage={canManage}
            testId="system-definition-mismatch"
          />
        </>
      )}
      {canManage && healthInfo.linked && healthInfo.platformGateId !== undefined ? (
        <GovernanceDriftNotice
          http={http}
          gatekeeperId={gate.gateId}
          platformGateId={healthInfo.platformGateId}
          gateDisplayName={gate.name}
          platformAdmin={platformAdmin}
          onAligned={() => onPublished()}
        />
      ) : null}

      <Tabs<SystemView>
        variant="page"
        ariaLabel={t(`${gate.name} 的内容`, `Sections of ${gate.name}`)}
        value={shownView}
        onChange={onView}
        options={[
          {
            value: 'actions',
            label: t('动作', 'Actions'),
            count: gate.observeOperationCount + gate.executeOperationCount,
            testId: 'system-view-actions',
          },
          {
            value: 'access',
            label: t('授权', 'Access'),
            ...(directory.status === 'ready' ? { count: directory.rows.length } : {}),
            testId: 'system-view-access',
          },
          ...(ownConnection
            ? [
                {
                  value: 'secret' as const,
                  label: t('连接密钥', 'Connection secret'),
                  testId: 'system-view-secret',
                },
                {
                  value: 'address' as const,
                  label: t('地址', 'Address'),
                  testId: 'system-view-address',
                },
              ]
            : []),
        ]}
      />

      {shownView === 'actions' ? (
        <ActionsView
          {...props}
          canManage={canManage}
          canPublish={props.canPublish && !detached}
          detail={detail.state}
        />
      ) : shownView === 'access' && detached ? (
        <EmptyState
          variant="inline"
          title={t('断开时，授权都撤销了', 'Its grants were revoked when it was disconnected')}
          body={t(
            '重新接回之后，在这里授权成员。',
            'Grant members access here once it is reconnected.',
          )}
          testId="system-access-detached"
        />
      ) : shownView === 'access' ? (
        <SystemAccessGrants
          http={http}
          gate={gate}
          health={health}
          refusal={refusal}
          refusedOperations={read?.unusableOperations}
          directory={directory}
          members={props.members}
          operations={props.operations}
          onRetryOperations={props.onRetryOperations}
          credentialMode={healthInfo.credentialMode}
          canManage={canManage}
          selfPrincipalId={props.selfPrincipalId}
          onGrant={props.onGrant}
          onRevoke={props.onRevoke}
        />
      ) : shownView === 'secret' ? (
        <SecretView
          http={http}
          gate={gate}
          onSecretIssued={(issued) => {
            props.onSecretIssued(issued);
            // The old secret stopped working just now: ask the gate again, so the health above does
            // not stay at the answer it gave before.
            void detail.reload();
          }}
        />
      ) : (
        <AddressView
          http={http}
          gate={gate}
          platformAdmin={platformAdmin}
          detail={detail.state}
          pendingMove={pendingMove}
          onWithdrawn={(id) => {
            setWithdrawnId(id);
            void detail.reload();
            onAddressChanged?.();
          }}
          onSheetClosed={() => {
            void detail.reload();
            onAddressChanged?.();
          }}
        />
      )}
      {props.canDisconnect && !detached ? (
        <DisconnectSystemSection onOpen={() => setDisconnecting(true)} />
      ) : null}
      <DisconnectSystemSheet
        http={http}
        open={disconnecting}
        onOpenChange={setDisconnecting}
        gatekeeperId={gate.gateId}
        gateName={gate.name}
        onDisconnected={async (result) => {
          setEnded(result);
          await readAgain();
          setDisconnecting(false);
        }}
        onCloseAutoFocus={(event) => {
          if (noticeRef.current === null) return;
          event.preventDefault();
          noticeRef.current.focus();
        }}
      />
    </article>
  );
}

/** When the read on screen came back, by this browser's clock: what 「测试连接」 is about. */
function useCheckedAt(state: ResourceState<GatekeeperDetail>): string | null {
  const data =
    state.status === 'ready' && !state.refreshing && state.refreshError === null
      ? state.data
      : null;
  const [checked, setChecked] = useState<{ data: GatekeeperDetail; at: string } | null>(null);
  if (data !== null && checked?.data !== data) {
    setChecked({ data, at: new Date().toISOString() });
  }
  return checked?.at ?? null;
}

/** 「动作」: the Operations the gate offers, the manifest they come from and who can carry them out. */
function ActionsView({
  http,
  gate,
  healthInfo,
  detail,
  plan,
  operations,
  onRetryOperations,
  canPublish,
  canManage,
  onPublished,
  workerNames,
  platformAdmin = false,
}: SystemAccessDetailProps & { readonly detail: ResourceState<GatekeeperDetail> }) {
  const t = useT();
  const workers = gate.workerDefinitionIds;
  return (
    <div className="stack system-actions" data-testid="system-actions">
      {canPublish ? (
        <PublishManifest
          http={http}
          gate={gate}
          plan={plan}
          operations={operations}
          onRetryOperations={onRetryOperations}
          fix={healthInfo.linked ? 'align' : 'resync'}
          onPublished={onPublished}
        />
      ) : null}
      {detail.status === 'loading' ? (
        <SkeletonRows
          count={3}
          label={t('正在加载动作…', 'Loading actions')}
          testId="gatekeeper-detail-loading"
        />
      ) : detail.status === 'ready' ? (
        <SystemAccessOperations gate={detail.data} counts={gate} />
      ) : null}

      <section className="stack-s" data-testid="system-worker-coverage">
        <h3 className="field-label">{t('哪些 Worker 覆盖', 'Covered by Workers')}</h3>
        {workers.length === 0 ? (
          <EmptyState
            variant="inline"
            title={t('还没有 Worker 覆盖这个系统', 'No Worker covers this system yet')}
            testId="system-worker-empty"
          />
        ) : (
          <div className="row-wrap">
            {workers.map((id) => (
              <RefChip
                key={id}
                kind="workerDefinition"
                id={id}
                name={workerNames.get(id)}
                href={hrefs.catalog('workers')}
                http={http}
                size="s"
              />
            ))}
          </div>
        )}
      </section>

      {canManage && healthInfo.linked && healthInfo.platformGateId !== undefined ? (
        <section className="stack-s" data-testid="system-governance-align">
          <h3 className="field-label">
            {t('已部署 Operation 的治理字段', 'Deployed operations’ governance fields')}
          </h3>
          <div className="row">
            <RefreshOperationGovernanceConfirm
              http={http}
              gatekeeperId={gate.gateId}
              platformGateId={healthInfo.platformGateId}
              gateDisplayName={gate.name}
              platformAdmin={platformAdmin}
              onRefreshed={() => onPublished()}
              testId="system-governance-refresh"
            />
          </div>
        </section>
      ) : null}
      {canManage && !healthInfo.linked ? (
        // Legacy 214: a gate the workspace connected itself, rebuilt or with a changed manifest, is
        // re-synced here — the gate is asked what it runs now, the diff is shown, and the revisions
        // it needs are opened as drafts to publish.
        <section className="stack-s" data-testid="system-gate-resync">
          <h3 className="field-label">{t('门的清单', 'The gate’s manifest')}</h3>
          <p className="field-hint">
            {t(
              '门重建或改了清单之后，对它的调用可能被拒绝。重新读取门现在运行的清单，看清和已发布的哪里不同，再为变了的打开修订草稿、把新增的导入为草稿，到能力目录发布。',
              'After the gate is rebuilt or its manifest changes, calls to it can be refused. Re-read what the gate runs now, see how it differs from what is published, then open revision drafts for what changed and import what is new, and publish them in the catalog.',
            )}
          </p>
          <div className="row">
            <RefreshOperationGovernanceConfirm
              http={http}
              gatekeeperId={gate.gateId}
              gateDisplayName={gate.name}
              onRefreshed={() => onPublished()}
              testId="system-gate-resync-refresh"
            />
          </div>
        </section>
      ) : null}
    </div>
  );
}

/** 「发布清单」 and the drafts it leaves. Nothing at all when the gate has no draft. */
function PublishManifest({
  http,
  gate,
  plan,
  operations,
  onRetryOperations,
  fix,
  onPublished,
}: {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly plan: SystemPublishPlan;
  readonly operations: ResourceState<readonly OperationSummaryWire[]>;
  readonly onRetryOperations: () => void;
  readonly fix: 'align' | 'resync';
  readonly onPublished: () => void;
}) {
  const t = useT();
  const { drafts, publishableCount: draftCount, firstPublishes, heldForAPerson, heldBack } = plan;
  const [submitting, setSubmitting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [publishError, setPublishError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(publishError);
  const [publishResult, setPublishResult] = useState<PublishManifestResultWire | null>(null);
  // Legacy 490: what 「发布清单」 leaves as drafts is said before the click too — so it confirms
  // whenever there are some, not only for a first version that writes or is high impact.
  const heldBackLines = heldBackText(heldBack, t);
  const confirmsPublish = firstPublishes.length > 0 || heldBackLines.length > 0;

  async function publish(): Promise<void> {
    setSubmitting(true);
    setPublishError(null);
    setPublishResult(null);
    try {
      setPublishResult(
        await http.call<PublishManifestResultWire>('publish_manifest', {
          gatekeeperId: gate.gateId,
          drafts,
        }),
      );
      announceReadinessChange(http);
      onPublished();
    } catch (err) {
      setPublishError(err);
      // A draft changed after this page read it: nothing was published; read the drafts again so
      // the next 「发布清单」 names what is there now.
      if (isDraftChangedError(err)) onPublished();
    } finally {
      setSubmitting(false);
    }
  }

  if (operations.status === 'error') {
    return (
      <ErrorBanner
        error={operations.error}
        title={t(
          '没能读取有没有等发布的草稿',
          'Could not read whether drafts are waiting to be published',
        )}
        onRetry={onRetryOperations}
        testId="system-drafts-error"
      />
    );
  }
  const button = (
    <Button
      variant="secondary"
      size="s"
      disabled={submitting}
      onClick={() => (confirmsPublish ? setConfirmOpen(true) : void publish())}
      data-testid="gatekeeper-publish-manifest"
    >
      {t(`发布清单 (${draftCount})`, `Publish manifest (${draftCount})`)}
    </Button>
  );
  return (
    <>
      {draftCount > 0 || heldForAPerson.length > 0 ? (
        <Notice testId="system-drafts">
          <span className="access-drafts">
            <span className="stack-s">
              {draftCount > 0 ? (
                <span>
                  {t(
                    `有 ${draftCount} 个动作还是草稿，发布后才能被请求。`,
                    `Still drafts: ${plural(draftCount, 'action')}, requestable once published.`,
                  )}
                </span>
              ) : null}
              {heldForAPerson.length > 0 ? (
                <RouteLink
                  href={hrefs.catalog(
                    'operations',
                    heldForAPerson.length === 1
                      ? operationKey({ gatekeeperId: gate.gateId, name: heldForAPerson[0] ?? '' })
                      : undefined,
                  )}
                  testId="gatekeeper-held-drafts"
                >
                  {t(
                    `${heldForAPerson.length} 个草稿等人在能力目录里核对后发布`,
                    `Waiting for a person to check and publish in the catalog: ${plural(heldForAPerson.length, 'draft')}`,
                  )}
                </RouteLink>
              ) : null}
            </span>
            {draftCount === 0 ? null : confirmsPublish ? (
              <Confirm
                tier="medium"
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                anchor={button}
                title={t('发布清单', 'Publish manifest')}
                description={
                  firstPublishes.length > 0 && heldBackLines.length > 0
                    ? t(
                        `将发布 ${draftCount} 个 Operation。下面先列出其中第一次发布、会写入系统或影响高的，发布后马上可以被调用，请先核对它们的分类；再列出留作草稿、不会发布的。`,
                        `Publishes ${plural(draftCount, 'operation')}. Listed below first are the ones published for the first time that write to the system or are high impact — they can be called as soon as they are published, so check how they are classified; then the ones that stay drafts and are not published.`,
                      )
                    : firstPublishes.length > 0
                      ? t(
                          `将发布 ${draftCount} 个 Operation。其中下面这些是第一次发布，会写入系统或影响高；发布后马上可以被调用，请先核对它们的分类。`,
                          `Publishes ${plural(draftCount, 'operation')}. These are published for the first time and write to the system or are high impact; they can be called as soon as they are published — check how they are classified first.`,
                        )
                      : t(
                          `将发布 ${draftCount} 个 Operation；下面这些留作草稿，不会发布。`,
                          `Publishes ${plural(draftCount, 'operation')}; the ones below stay drafts and are not published.`,
                        )
                }
                target={gate.name}
                impact={[
                  ...firstPublishes.map((op) => firstPublishConsequence(op.name, op.fields, t)),
                  ...heldBackLines,
                ]}
                confirmLabel={t('发布', 'Publish')}
                onConfirm={publish}
                testId="gatekeeper-publish-manifest-confirm"
              />
            ) : (
              button
            )}
          </span>
        </Notice>
      ) : null}
      {publishError !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={publishError}
            title={t('无法发布清单', 'Could not publish the manifest')}
          />
        </div>
      ) : null}
      {publishResult !== null ? (
        <ManifestPublishResultNotice
          result={publishResult}
          fix={fix}
          testId="gatekeeper-publish-result"
        />
      ) : null}
    </>
  );
}

/** 「连接密钥」 of a gate the workspace connected itself: issue a new one, also how a gate connected
 *  before per-connection secrets gets its first. The current one is never shown again. */
function SecretView({
  http,
  gate,
  onSecretIssued,
}: {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly onSecretIssued: (issued: IssuedConnectionSecret) => void;
}) {
  const t = useT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Review #501 of #1156: a secret issued while a move waits for approval is replaced by the one
  // made for the move once it is approved — the confirm says so. Read when it opens (owners only,
  // as `get_gatekeeper` gives the open proposal to them; so is the rotation).
  const rotateRead = useCapability<GatekeeperDetail>(
    http,
    'get_gatekeeper',
    { gatekeeperId: gate.gateId },
    { enabled: confirmOpen },
  );
  // Review #501 of #1158 (P3): a read cached from an earlier look at this gate (its drawer, the
  // move sheet, an earlier confirm) comes back as ready + refreshing — still checking, not
  // checked; a refresh that fails keeps the old data but is no answer either.
  const rotateState = rotateRead.state;
  const rotateChecking =
    rotateState.status === 'loading' || (rotateState.status === 'ready' && rotateState.refreshing);
  const rotateCheckFailed =
    rotateState.status === 'error' ||
    (rotateState.status === 'ready' && rotateState.refreshError !== null);
  const pendingMove =
    confirmOpen && rotateState.status === 'ready' && !rotateChecking && !rotateCheckFailed
      ? (rotateState.data.pendingAddressChange ?? null)
      : null;
  // Review #501 of #1158: 签发 waits for that read (it is quick), so the line is there before the
  // secret is issued; a read that fails does not hold a rotation up — the confirm says it could
  // not tell, and what a waiting move would mean.
  const pendingMoveLine = (): string | null => {
    if (!confirmOpen) return null;
    if (rotateChecking) {
      return t(
        '正在确认这个门有没有等平台管理员批准的更换地址申请…',
        'Checking whether a move of this gate is waiting for a platform administrator…',
      );
    }
    if (rotateCheckFailed) {
      return t(
        '没能确认这个门有没有等批准的更换地址申请；有的话，批准后门改用为那次更换生成的密钥，这次签发的密钥随之作废',
        'Could not check whether a move of this gate is waiting for approval; if one is, approving it gives the gate the secret made for the move, and the one issued now stops working',
      );
    }
    if (pendingMove === null) return null;
    return t(
      `这个门有一个等平台管理员批准的更换地址申请（换到 ${pendingMove.toEndpoint}）：批准后门改用为那次更换生成的密钥，这次签发的密钥随之作废`,
      `This gate has a proposal to move to ${pendingMove.toEndpoint} awaiting a platform administrator: once it is approved the gate uses the secret made for the move, and the one issued now stops working`,
    );
  };

  return (
    <div className="stack" data-testid="system-secret">
      <p className="text-2">
        {t(
          '内核用连接密钥向这个门证明自己。密钥只在签发时显示一次，之后谁都看不到；丢了，或怀疑泄露，就重新签发一个。',
          'The kernel proves itself to this gate with the connection secret. It is shown once, when issued, and to no one afterwards. If it is lost or may have leaked, issue a new one.',
        )}
      </p>
      <div className="row">
        <Confirm
          tier="medium"
          danger
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          anchor={
            <Button
              variant="secondary"
              size="s"
              onClick={() => setConfirmOpen(true)}
              data-testid="gatekeeper-rotate-secret"
            >
              {t('重新签发连接密钥…', 'Issue a new connection secret…')}
            </Button>
          }
          title={t('重新签发连接密钥', 'Issue a new connection secret')}
          target={gate.name}
          impact={[
            t(
              '旧密钥立即失效：在门里换上新密钥并重启之前，内核调不通这个门',
              'The old secret stops working now — the kernel cannot reach this gate until it holds the new one and restarts',
            ),
            t('新密钥只显示一次', 'The new secret is shown once'),
            ...(pendingMoveLine() !== null ? [pendingMoveLine() as string] : []),
          ]}
          confirmLabel={t('签发', 'Issue')}
          confirmDisabled={confirmOpen && rotateChecking}
          onConfirm={async () => {
            const result = await http.call<RotateConnectionSecretResultWire>(
              'rotate_connection_secret',
              { gatekeeperId: gate.gateId },
            );
            onSecretIssued({ gateName: gate.name, secret: result.connectionSecret });
          }}
          testId="gatekeeper-rotate-secret-confirm"
        />
      </div>
    </div>
  );
}

/** 「地址」 of a gate the workspace connected itself (legacy 701, 715): where the kernel calls it, an
 *  open proposal to move it with 撤回, or how the last one ended; 「更换地址」 opens the steps. */
function AddressView({
  http,
  gate,
  platformAdmin,
  detail,
  pendingMove,
  onWithdrawn,
  onSheetClosed,
}: {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly platformAdmin: boolean;
  readonly detail: ResourceState<GatekeeperDetail>;
  readonly pendingMove: NonNullable<GatekeeperDetail['pendingAddressChange']> | null;
  readonly onWithdrawn: (changeId: string) => void;
  readonly onSheetClosed: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  let body: ReactNode = null;
  if (detail.status === 'loading') {
    body = <SkeletonRows count={2} label={t('正在加载地址…', 'Loading the address')} />;
  } else if (detail.status === 'ready') {
    const read = detail.data;
    body = (
      <>
        {pendingMove !== null ? (
          <PendingGateAddressChange
            http={http}
            change={pendingMove}
            onWithdrawn={() => onWithdrawn(pendingMove.id)}
          />
        ) : null}
        {/* Legacy 715: how the last proposal ended, while none is open (a proposal just withdrawn
            here is still in this read, so nothing older shows in its place). */}
        {!read.pendingAddressChange && read.lastAddressChangeOutcome ? (
          <GateAddressChangeOutcome outcome={read.lastAddressChangeOutcome} health={read.health} />
        ) : null}
        <dl className="definition-list">
          <dt>{t('现在的地址', 'Address now')}</dt>
          <dd className="mono wrap-anywhere" data-testid="gatekeeper-endpoint">
            {read.endpoint ?? '—'}
          </dd>
        </dl>
      </>
    );
  }
  return (
    <div className="stack" data-testid="system-address">
      {body}
      <div className="row">
        <Button
          variant="secondary"
          size="s"
          onClick={() => setOpen(true)}
          data-testid="gatekeeper-change-address"
        >
          {t('更换地址…', 'Move to a new address…')}
        </Button>
      </div>
      <GateAddressChangeSheet
        http={http}
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onSheetClosed();
        }}
        gatekeeperId={gate.gateId}
        gateName={gate.name}
        platformAdmin={platformAdmin}
      />
    </div>
  );
}

export const NO_HELD_BACK: Pick<
  ManifestPublishPlan,
  'gateOwned' | 'credentials' | 'absentAnswers'
> = {
  gateOwned: [],
  credentials: [],
  absentAnswers: [],
};

/** Legacy 490: one line per reason 「发布清单」 leaves a draft unpublished, naming the drafts — the
 *  same reasons, in the kernel's order, as its result lists them afterwards. */
function heldBackText(
  held: Pick<ManifestPublishPlan, 'gateOwned' | 'credentials' | 'absentAnswers'>,
  t: Translate,
): string[] {
  const names = (list: readonly string[]) =>
    list.map((name) => actionKindTagText(name)).join(t('、', ', '));
  // UX acceptance of #1492 P3: one draft reads in the singular in English.
  const one = (list: readonly string[]) => list.length === 1;
  const lines: string[] = [];
  if (held.gateOwned.length > 0) {
    lines.push(
      t(
        `${names(held.gateOwned)} 留作草稿：声明了只能由门自己设置的参数，要等门的维护者去掉后才能发布`,
        one(held.gateOwned)
          ? `${names(held.gateOwned)} stays a draft: it declares params only the gate sets, and can be published only once the gate's maintainer drops them`
          : `${names(held.gateOwned)} stay drafts: they declare params only the gate sets, and can be published only once the gate's maintainer drops them`,
      ),
    );
  }
  if (held.credentials.length > 0) {
    lines.push(
      t(
        `${names(held.credentials)} 留作草稿：定义里疑似带凭据，要人在能力目录里核对后发布`,
        one(held.credentials)
          ? `${names(held.credentials)} stays a draft: its definition looks like it carries credentials, so a person checks and publishes it in the catalog`
          : `${names(held.credentials)} stay drafts: their definitions look like they carry credentials, so a person checks and publishes them in the catalog`,
      ),
    );
  }
  if (held.absentAnswers.length > 0) {
    lines.push(
      t(
        `${names(held.absentAnswers)} 留作草稿：声明了表示不存在的回答，要人在能力目录里确认门用的凭据看得到要查的东西后发布`,
        one(held.absentAnswers)
          ? `${names(held.absentAnswers)} stays a draft: it declares answers that mean absent, so a person confirms in the catalog that the gate's credentials can see what it looks up, then publishes it`
          : `${names(held.absentAnswers)} stay drafts: they declare answers that mean absent, so a person confirms in the catalog that the gate's credentials can see what they look up, then publishes them`,
      ),
    );
  }
  return lines;
}
