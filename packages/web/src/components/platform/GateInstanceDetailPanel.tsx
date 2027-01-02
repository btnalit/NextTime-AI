import type {
  AvailableGateInstanceWire,
  ConnectorWire,
  GateCredentialMode,
  GateHostTokenWire,
  GateInstanceWire,
  GateTrustWire,
} from '@nexttime/shared';
import { useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { addressText } from '../../lib/connections.js';
import { actionKindTagText, formatDateTime, formatRelative } from '../../lib/format.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { transportKindLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { deriveGateInstanceStatus } from '../../lib/status-tone.js';
import { GateOwnedParamsMark } from '../connect/GateOwnedParams.js';
import { UnusableOperationsNotice } from '../connect/UnusableOperations.js';
import { Confirm } from '../kit/confirm.js';
import { DrawerSection, DrawerSections } from '../kit/drawer-section.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { CopyId } from '../ui/CopyId.js';
import { Field, Input } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { RefChip } from '../ui/RefChip.js';
import { StatusChip } from '../ui/StatusChip.js';
import { AwaitingWorkspaces } from './AwaitingWorkspaces.js';
import { ChangesBlockedNotice, GateChangeScope } from './GateChangeScope.js';
import { GateCredentialEntry } from './GateCredentialEntry.js';
import { GateLogScope } from './GateLogScope.js';
import { PendingManifestReview } from './PendingManifestReview.js';
import { PlatformError } from './PlatformError.js';
import {
  canBePlatformPreset,
  hiddenInstanceExplanation,
  hiddenInstanceLead,
} from './integrations/connector-visibility.js';

/** `GateInstanceTestResultWireSchema`'s shape (`packages/shared/src/wire/platform.ts`) — no
 *  `export type` alongside that schema, so it is redefined locally the way `lib/governance.ts`
 *  redefines every S3.11 shape it codes against. `health` is `GateInstanceWire['health']` rather
 *  than a re-import of the (also unexported) `GateHealthWireSchema`'s inferred type. */
interface GateInstanceTestResult {
  readonly gateId: string;
  readonly health: GateInstanceWire['health'];
  readonly unusableOperations?: GateInstanceWire['unusableOperations'];
  readonly describedOperationCount: number | null;
  readonly checkedAt: string;
}

export interface GateInstanceDetailPanelProps {
  readonly http: CapabilityCaller;
  readonly instance: GateInstanceWire;
  /** A capability answered with a fresh `GateInstanceWire` for this row. */
  readonly onChanged: (instance: GateInstanceWire) => void;
  /** `delete_gate_instance` succeeded — the caller drops the row and closes this drawer. */
  readonly onDeleted: (gateId: string) => void;
  /** This instance's connector (`list_connectors`) — `undefined` while unknown, and then nothing
   *  is said about workspace visibility. */
  readonly connector?: ConnectorWire;
  /** Opens the 接入包 tab, where the connector's mode is switched. */
  readonly onShowConnectors?: () => void;
}

/**
 * components/platform/GateInstanceDetailPanel: one gate instance's drawer body (P-B1, design
 * §6.3 "门实例") — `update_gate_instance` (rename / enable-disable / MCP trust) and
 * `test_gate_instance` (probes health + re-describes Operations without changing anything else).
 * R-18 (D-18): a held re-announced manifest (`pendingManifest`) renders under the announced
 * Operations with its review-and-adopt confirm (`PendingManifestReview`).
 *
 * Legacy 1153: a gate that holds its changes to a list of compose projects (`changeScope`, the
 * Docker gate) has that list under 编辑 (`GateChangeScope`), and a notice at the top while it refuses
 * every change (`ChangesBlockedNotice`). Legacy 1164: beside it, which of the platform's own services
 * the gate may read the log of (`GateLogScope`) — shown for such a gate even when it reports no log
 * scope, because that is the one that reads them all.
 *
 * Trust (`vetted`) only applies to `transportKind === 'mcp'` — the kernel refuses anything else
 * with `trust_not_applicable` — so the control (and its explanation) render only for an MCP
 * instance rather than offering a toggle that can only fail. Enabling/disabling is comparatively
 * low-stakes here (design §6.3: a disabled instance just disappears from the workspace catalog —
 * an existing workspace link keeps working until its own Operations are disabled), so this panel,
 * unlike `WorkspaceDetailPanel`/`UserDetailPanel`, acts directly rather than behind a confirm step.
 *
 * R-46 (review 2026-10-02): deleting a hosted instance makes the gate host drop it and wipe its
 * stored credentials (the shared slot and every member's connected-account slot; gate-host data is
 * not in the backup, so they cannot be restored). The delete button is disabled while any
 * workspace still has the instance enabled (`enabledWorkspaceCount` — the same count the kernel's
 * `gate_in_use` refusal uses); otherwise it opens `kit/confirm tier="irreversible"` — retype the
 * gate id — that says the credentials are destroyed.
 *
 * S6-C: B7 (docs/console-completion-plan.md §4 "接入三层": 启用 only appears in `discovered`) —
 * the status control is one button whose meaning follows the machine: `discovered` → 启用,
 * `enabled` → 禁用, `disabled` → 重新启用, `lost` → 启用 (the kernel accepts it — a gate that
 * announced once and fell silent is enabled on its return; the CI seed is exactly that), derived
 * `awaiting_host` → 启用 disabled with a hint. And §5.6's
 * instance ↔ connection links: the workspaces using this instance (`enabledWorkspaceCount` — the
 * wire carries the count, not the list) plus, when this session has a workspace in scope, that
 * workspace's own Gatekeeper for it (`list_available_gate_instances`, a workspace-plane read that
 * simply yields nothing on a platform-only session) linking to its 系统接入 detail.
 */
export function GateInstanceDetailPanel({
  http,
  instance,
  onChanged,
  onDeleted,
  connector,
  onShowConnectors,
}: GateInstanceDetailPanelProps) {
  const t = useT();
  // UX acceptance of #538 (out of scope there): a workspace sees this instance only while its
  // connector is platform preset — said here, before and after enabling it.
  const hiddenMode =
    connector !== undefined && connector.mode !== 'platform_preset' ? connector.mode : null;
  const [displayName, setDisplayName] = useState(instance.displayName);
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<unknown | null>(null);

  const [changingStatus, setChangingStatus] = useState(false);
  const [statusError, setStatusError] = useState<unknown | null>(null);

  const [changingTrust, setChangingTrust] = useState(false);
  const [trustError, setTrustError] = useState<unknown | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GateInstanceTestResult | null>(null);
  const [testError, setTestError] = useState<unknown | null>(null);
  const currentInstance = useRef(instance);
  currentInstance.current = instance;

  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const changeScopeRef = useRef<HTMLFieldSetElement>(null);

  const nameDirty = displayName.trim() !== instance.displayName && displayName.trim().length > 0;

  async function saveName(): Promise<void> {
    if (!nameDirty || savingName) return;
    setSavingName(true);
    setNameError(null);
    try {
      onChanged(
        await http.call<GateInstanceWire>('update_gate_instance', {
          gateId: instance.gateId,
          displayName: displayName.trim(),
        }),
      );
    } catch (err) {
      setNameError(err);
    } finally {
      setSavingName(false);
    }
  }

  async function setStatus(status: 'enabled' | 'disabled'): Promise<void> {
    if (changingStatus) return;
    setChangingStatus(true);
    setStatusError(null);
    try {
      onChanged(
        await http.call<GateInstanceWire>('update_gate_instance', {
          gateId: instance.gateId,
          status,
        }),
      );
    } catch (err) {
      setStatusError(err);
    } finally {
      setChangingStatus(false);
    }
  }

  async function setTrust(trust: GateTrustWire): Promise<void> {
    if (changingTrust) return;
    setChangingTrust(true);
    setTrustError(null);
    try {
      onChanged(
        await http.call<GateInstanceWire>('update_gate_instance', {
          gateId: instance.gateId,
          trust,
        }),
      );
    } catch (err) {
      setTrustError(err);
    } finally {
      setChangingTrust(false);
    }
  }

  async function test(): Promise<void> {
    if (testing) return;
    setTesting(true);
    setTestError(null);
    try {
      const result = await http.call<GateInstanceTestResult>('test_gate_instance', {
        gateId: instance.gateId,
      });
      setTestResult(result);
      // The kernel stored what the test found: this drawer and the list behind it say the same
      // (legacy 1185). Onto the row as it is now — a rename may have come back meanwhile.
      onChanged({
        ...currentInstance.current,
        health: result.health,
        unusableOperations: result.unusableOperations,
        lastCheckedAt: result.checkedAt,
      });
    } catch (err) {
      setTestError(err);
    } finally {
      setTesting(false);
    }
  }

  /** `kit/confirm`'s `onConfirm`: throws on failure so the tier keeps itself open with the error
   *  inline (`gate_in_use` when a workspace enabled it after this drawer was read). */
  async function deleteInstance(): Promise<void> {
    await http.call('delete_gate_instance', { gateId: instance.gateId });
    onDeleted(instance.gateId);
  }

  const inUseCount = instance.enabledWorkspaceCount;

  return (
    <div className="stack" data-testid="gate-instance-detail">
      {/* S8 W1-A11 (audit L8): the drawer's fixed three sections — metadata / related links /
       *  edit form — replacing the old flat stack of dl / form / action blocks separated only by
       *  `.divider`s in whatever order each one was written. The hosted-instance block (metadata,
       *  credential entry, delete) is kept as one unit inside Edit form — it is dominated by its
       *  two actions (enter the credential, delete), and its own unit test reaches the credential
       *  entry's token button through `gate-instance-hosted-definition`, so it cannot split across
       *  sections without breaking that lookup. */}
      {instance.hosted && instance.definition ? (
        <HostedNextSteps instance={instance} credentialMode={instance.definition.credentialMode} />
      ) : null}
      <UnusableOperationsNotice
        health={instance.health}
        operations={instance.unusableOperations}
        operationCount={instance.operationCount}
        transportKind={instance.transportKind}
        reader="keeper"
        testId="gate-instance-unusable-operations"
      />
      <ChangesBlockedNotice
        instance={instance}
        onGoToSetting={() => {
          changeScopeRef.current?.scrollIntoView?.({ block: 'start' });
          changeScopeRef.current?.focus({ preventScroll: true });
        }}
      />
      <DrawerSections>
        <DrawerSection title={t('元数据', 'Metadata')}>
          <dl className="definition-list">
            <dt>{t('门 ID', 'Gate id')}</dt>
            <dd>
              {/* S8 W1-A6 (audit S10): gate ids are short human-readable slugs
                  (`gatekeeper-quickbooks`, …), not UUIDs — CopyId's default 8-char truncation
                  turned one into the meaningless "gatekeep". `full` shows it whole; slugs are
                  already short enough (migrations/core/0023_gate_instances.sql caps them at 64
                  chars). */}
              <CopyId id={instance.gateId} label={t('门', 'gate')} full />
            </dd>
            <dt>{t('接入包', 'Connector')}</dt>
            <dd className="mono">{instance.connector}</dd>
            <dt>{t('种类', 'Transport')}</dt>
            <dd>{transportKindLabel(instance.transportKind, t)}</dd>
            <dt>{t('目标', 'Target')}</dt>
            <dd className="mono">{addressText(instance.target, t)}</dd>
            <dt>{t('端点', 'Endpoint')}</dt>
            <dd className="mono">{addressText(instance.endpoint, t)}</dd>
            <dt>{t('健康', 'Health')}</dt>
            <dd>
              <StatusChip
                machine="gateHealth"
                status={instance.health}
                size="s"
                testId="gate-instance-detail-health"
              />
            </dd>
            <dt>{t('最近心跳', 'Last seen')}</dt>
            <dd>
              {instance.lastSeenAt === null ? (
                t('从未', 'Never')
              ) : (
                <time title={formatDateTime(instance.lastSeenAt)}>
                  {formatRelative(instance.lastSeenAt, t)}
                </time>
              )}
            </dd>
            <dt>{t('启用它的工作区数', 'Enabling workspaces')}</dt>
            <dd className="mono">{instance.enabledWorkspaceCount}</dd>
          </dl>

          <div className="stack-s">
            <span>
              {t(
                `生效清单中的动作（${instance.operations.length}）`,
                `Actions in effect (${instance.operations.length})`,
              )}
            </span>
            {instance.operations.length === 0 ? (
              <p className="text-3">{t('这个实例还没有公布任何动作。', 'No actions announced.')}</p>
            ) : (
              <div className="table-scroll">
                <table
                  className="data-table data-table-cards"
                  data-testid="gate-instance-operations-table"
                >
                  <thead>
                    <tr>
                      <th>{t('名称', 'Name')}</th>
                      <th>{t('模式', 'Mode')}</th>
                      <th>{t('影响级别', 'Impact')}</th>
                      <th>{t('提示', 'Hints')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {instance.operations.map((operation) => (
                      <tr key={operation.name}>
                        <td>
                          <span className="mono">{actionKindTagText(operation.name)}</span>
                          <GateOwnedParamsMark
                            params={operation.gateOwnedParams}
                            testId={`gate-instance-operation-held-${operation.name}`}
                          />
                        </td>
                        <td data-label={t('模式', 'Mode')}>
                          <StatusChip machine="operationMode" status={operation.mode} size="s" />
                        </td>
                        <td data-label={t('影响级别', 'Impact')}>
                          <div className="row-wrap">
                            <StatusChip
                              machine="blastRadius"
                              status={operation.blastRadius}
                              size="s"
                            />
                            {operation.autoApprovable ? (
                              <StatusChip machine="autoApprovable" status="true" size="s" />
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t('提示', 'Hints')}>
                          {[
                            operation.readOnlyHint ? t('只读', 'read-only') : null,
                            operation.destructiveHint ? t('破坏性', 'destructive') : null,
                            operation.idempotentHint ? t('幂等', 'idempotent') : null,
                          ]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {instance.pendingManifest ? (
            <PendingManifestReview
              http={http}
              gateId={instance.gateId}
              displayName={instance.displayName}
              pending={instance.pendingManifest}
              enablingWorkspaces={instance.enablingWorkspaces ?? []}
              enabledWorkspaceCount={instance.enabledWorkspaceCount}
              onConfirmed={onChanged}
            />
          ) : null}
          <AwaitingWorkspaces instance={instance} />
        </DrawerSection>

        <DrawerSection title={t('相关链接', 'Related links')}>
          <WorkspacesUsingSection http={http} instance={instance} />
        </DrawerSection>

        <DrawerSection title={t('编辑', 'Edit')}>
          <Field id="gid-display-name" label={t('名称', 'Display name')}>
            <Input
              id="gid-display-name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              disabled={savingName}
            />
          </Field>
          <PlatformError
            error={nameError}
            title={t('无法重命名', 'Could not rename this instance')}
          />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {/* ux-lint-allow-disabled: nothing changed yet — the field shows the saved name. */}
            <Button
              variant="secondary"
              onClick={() => void saveName()}
              loading={savingName}
              disabled={!nameDirty}
            >
              {t('保存', 'Save')}
            </Button>
          </div>

          {instance.changeScope ? (
            <>
              <div className="divider" />
              <GateChangeScope
                http={http}
                gateId={instance.gateId}
                scope={instance.changeScope}
                onChanged={onChanged}
                fieldsetRef={changeScopeRef}
              />
            </>
          ) : null}
          {instance.changeScope || instance.logScope ? (
            <>
              <div className="divider" />
              <GateLogScope
                http={http}
                gateId={instance.gateId}
                scope={instance.logScope ?? null}
                onChanged={onChanged}
              />
            </>
          ) : null}

          <div className="divider" />

          {hiddenMode !== null && connector !== undefined ? (
            <Notice tone="warn" testId="gate-instance-hidden-from-workspaces">
              <span className="stack-s">
                <span>
                  {hiddenInstanceLead(instance, t)}
                  {hiddenInstanceExplanation(connector, hiddenMode, t)}
                </span>
                {onShowConnectors && canBePlatformPreset(connector.name) ? (
                  <span>
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={onShowConnectors}
                      data-testid="gate-instance-show-connectors"
                    >
                      {t('去接入包', 'Open connectors')}
                    </Button>
                  </span>
                ) : null}
              </span>
            </Notice>
          ) : null}
          <PlatformError
            error={statusError}
            title={t('无法修改状态', 'Could not change the status')}
          />
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <StatusChip
              machine="gateInstance"
              status={deriveGateInstanceStatus(instance)}
              size="s"
              testId="gate-instance-detail-status"
            />
            <StatusToggle
              instance={instance}
              busy={changingStatus}
              onChange={(status) => void setStatus(status)}
            />
          </div>

          {instance.transportKind === 'mcp' ? (
            <>
              <div className="divider" />
              <Notice>
                {t(
                  '只对 MCP 类型生效：标记为 vetted 后，非破坏性、幂等的工具调用可以被自动批准；随时可以撤销，并且每次审批决策都会重新读取这个标记。',
                  'MCP only — marking an instance vetted allows auto-approval of non-destructive, idempotent tool calls; it is revocable any time and read fresh at every approval decision.',
                )}
              </Notice>
              <PlatformError
                error={trustError}
                title={t('无法设置信任级别', 'Could not set the trust level')}
              />
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <StatusChip
                  machine="gateTrust"
                  status={instance.trust}
                  size="s"
                  testId="gate-instance-detail-trust"
                />
                <Button
                  variant="secondary"
                  onClick={() => void setTrust(instance.trust === 'vetted' ? 'byo' : 'vetted')}
                  loading={changingTrust}
                  data-testid="gate-instance-trust-toggle"
                >
                  {instance.trust === 'vetted'
                    ? t('撤销 vetted', 'Revoke vetted')
                    : t('标记为 vetted', 'Mark vetted')}
                </Button>
              </div>
            </>
          ) : null}

          <div className="divider" />

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="secondary"
              icon="refresh"
              onClick={() => void test()}
              loading={testing}
              data-testid="gate-instance-test"
            >
              {t('测试连接', 'Test connection')}
            </Button>
          </div>
          <PlatformError
            error={testError}
            title={t('无法测试连接', 'Could not test this connection')}
          />
          {testResult ? (
            <div className="stack-s" data-testid="gate-instance-test-result">
              <dl className="definition-list">
                {/* "状态", not "健康": the `ok` tone's own label text is also "健康" — pairing a
                 *  "健康" row label with a "健康" chip value read as a stutter ("健康健康") once
                 *  the raw enum stopped being shown verbatim. "状态" describes the field, the chip
                 *  still carries the actual health value (`data-status`, e2e's own stable hook). */}
                <dt>{t('状态', 'Status')}</dt>
                <dd>
                  <StatusChip
                    machine="gateHealth"
                    status={testResult.health}
                    size="s"
                    testId="gate-instance-test-health"
                  />
                </dd>
                <dt>{t('描述的动作数', 'Described actions')}</dt>
                <dd className="mono">{testResult.describedOperationCount ?? '—'}</dd>
                <dt>{t('检查时间', 'Checked')}</dt>
                <dd>
                  <time title={formatDateTime(testResult.checkedAt)}>
                    {formatRelative(testResult.checkedAt, t)}
                  </time>
                </dd>
              </dl>
              {testResult.health === 'misconfigured' ? (
                <p className="text-3 text-small" data-testid="gate-instance-test-misconfigured">
                  {t(
                    '门在运行，但不放行它自己的一些动作：是哪些、怎么改，见上方的提示。',
                    'The gate is running but refuses some of its own actions — the notice above says which, and what to change.',
                  )}
                </p>
              ) : testResult.health !== 'ok' ? (
                <p className="text-3 text-small" data-testid="gate-instance-test-no-reason">
                  {testResult.health === 'unreachable'
                    ? t(
                        '连不上这个门：请检查目标地址、端口和网络是否可达。',
                        'Could not reach this gate — check the target address, port and network.',
                      )
                    : testResult.health === 'unauthorized'
                      ? t(
                          '门拒绝了凭证：请重新录入共享凭证，或检查目标系统上的权限。',
                          'The gate refused the credential — re-enter the shared credential or check the permissions on the target system.',
                        )
                      : t('探测没有得出结论。', 'The probe was inconclusive.')}
                  {sentenceGap(t)}
                  {t(
                    '服务端目前不返回具体错误，详情请查看门宿主（或门服务）的日志。',
                    'The server does not return the underlying error yet — see the gate host (or gate service) logs for details.',
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          {instance.hosted && instance.definition ? (
            <>
              <div className="divider" />
              <div className="stack-s" data-testid="gate-instance-hosted-definition">
                <span className="tag" data-testid="gate-instance-hosted-tag">
                  {t('宿主', 'hosted')}
                </span>
                <dl className="definition-list">
                  <dt>{t('种类', 'Transport')}</dt>
                  <dd data-testid="gate-instance-hosted-transport">
                    {transportKindLabel(instance.definition.transportKind, t)}
                  </dd>
                  <dt>{t('目标', 'Target')}</dt>
                  <dd className="mono">{addressText(instance.definition.target, t)}</dd>
                  <dt>{t('凭证模式', 'Credential mode')}</dt>
                  <dd>
                    {instance.definition.credentialMode === 'shared'
                      ? t('共享', 'Shared')
                      : t('按人', 'Connected account')}
                  </dd>
                  <dt>{t('清单来源', 'Manifest source')}</dt>
                  {instance.definition.preset ? (
                    // S11 P1-F (UX acceptance of #715, P3-4): an instance made from a preset has no
                    // manifest URL — its Operations come with the preset.
                    <dd data-testid="gate-instance-hosted-preset">
                      {t('接入预设 ', 'Connector preset ')}
                      <span className="mono">{instance.definition.preset}</span>
                      {t(
                        '：动作随预设下发，不从目标导入',
                        ': its actions come with the preset, never imported from the target',
                      )}
                    </dd>
                  ) : (
                    <dd className="mono">
                      {instance.definition.manifestSource
                        ? addressText(instance.definition.manifestSource, t)
                        : '—'}
                    </dd>
                  )}
                </dl>

                {instance.definition.credentialMode === 'shared' ? (
                  <div className="stack-s">
                    <span className="field-label">
                      {t('录入共享凭证', 'Enter shared credential')}
                    </span>
                    <GateCredentialEntry
                      requestToken={() =>
                        http.call<GateHostTokenWire>('issue_gate_host_token', {
                          gateId: instance.gateId,
                        })
                      }
                      tokenButtonLabel={t('获取 5 分钟令牌', 'Get a 5-minute token')}
                    />
                  </div>
                ) : null}

                <div className="divider" />
                {inUseCount > 0 ? (
                  <p className="text-3 text-small" data-testid="gate-instance-delete-blocked">
                    {t(
                      `${inUseCount} 个工作区启用着这个实例，要先在这些工作区停用它才能删除。`,
                      `${inUseCount} workspace(s) have this instance enabled — disable it there before deleting it.`,
                    )}
                  </p>
                ) : null}
                <Confirm
                  tier="irreversible"
                  open={confirmingDelete}
                  onOpenChange={setConfirmingDelete}
                  anchor={
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      {/* ux-lint-allow-disabled: the paragraph above says which workspaces still enable it. */}
                      <Button
                        variant="danger"
                        size="s"
                        onClick={() => setConfirmingDelete(true)}
                        disabled={inUseCount > 0}
                        data-testid="gate-instance-delete"
                      >
                        {t('删除', 'Delete')}
                      </Button>
                    </div>
                  }
                  title={t(
                    `删除门实例 ${instance.displayName}`,
                    `Delete gate instance ${instance.displayName}`,
                  )}
                  description={t(
                    '门宿主下一次拉取定义时会丢弃这个实例，并销毁它存储的全部凭证。凭证不在备份里，无法恢复；以后用同一个门 ID 新建也不会继承。',
                    'On its next definition pull the gate host drops this instance and destroys every credential it stored. The credentials are not in any backup and cannot be restored; a new instance with the same gate id does not inherit them.',
                  )}
                  target={instance.gateId}
                  impact={[
                    instance.definition.credentialMode === 'shared'
                      ? t('销毁共享凭证', 'The shared credential is destroyed')
                      : t(
                          '销毁每个成员录入的连接账号凭证',
                          "Every member's connected-account credential is destroyed",
                        ),
                    t(
                      '这个实例从门实例目录中移除',
                      'The instance is removed from the gate-instance catalog',
                    ),
                  ]}
                  confirmLabel={t('删除', 'Delete')}
                  onConfirm={deleteInstance}
                  testId="gate-instance-delete-confirm"
                />
              </div>
            </>
          ) : null}
        </DrawerSection>
      </DrawerSections>
    </div>
  );
}

/**
 * UX acceptance of #715 (P3-4): a hosted instance not enabled yet says at the top of its drawer
 * what comes next and which step it is at — the gate host takes it over, the shared credential is
 * entered (under 编辑, beside the definition), then it is enabled; the controls stay where they
 * are. Nothing for an instance already enabled, disabled or lost.
 */
function HostedNextSteps({
  instance,
  credentialMode,
}: {
  readonly instance: GateInstanceWire;
  readonly credentialMode: GateCredentialMode;
}) {
  const t = useT();
  const display = deriveGateInstanceStatus(instance);
  if (display !== 'awaiting_host' && display !== 'discovered') return null;
  const shared = credentialMode === 'shared';
  const steps = [
    t(
      '门宿主接管：创建后，门宿主下一轮拉取定义时自动完成。',
      'The gate host takes it over: automatic, on its next definition pull after the create.',
    ),
    shared
      ? t(
          '录入共享凭证：在下面「编辑」里的「录入共享凭证」。',
          'Enter the shared credential: under Edit below, at Enter shared credential.',
        )
      : null,
    t(
      '启用：在下面「编辑」里点「启用」，之后工作区才能从平台目录启用它。',
      'Enable it: under Edit below. Workspaces can then enable it from the platform catalog.',
    ),
  ].filter((step): step is string => step !== null);
  const now =
    display === 'awaiting_host'
      ? t(
          '现在：等门宿主接管，这一步不用你做什么。',
          'Now: waiting for the gate host to take it over; nothing to do for this step.',
        )
      : shared
        ? t(
            '现在：门宿主已接管。还没录入共享凭证的话先录入，然后启用。',
            'Now: the gate host has taken it over. Enter the shared credential if you have not yet, then enable it.',
          )
        : t(
            '现在：门宿主已接管，可以启用；凭证由每个成员在工作区里各自录入。',
            'Now: the gate host has taken it over and it can be enabled; each member enters their own credential in their workspace.',
          );
  return (
    <Notice testId="gate-instance-next-steps">
      <span className="stack-s">
        <span>{t('接下来：', 'Next:')}</span>
        <ol style={{ margin: 0, paddingInlineStart: '1.25em' }}>
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <span data-testid="gate-instance-next-steps-now">{now}</span>
      </span>
    </Notice>
  );
}

/** B7: the one status button, labelled by the machine (see the module doc comment). Keeps the
 *  `gate-instance-status-toggle` test id and the exact `禁用 Disable` text two e2e specs branch on. */
function StatusToggle({
  instance,
  busy,
  onChange,
}: {
  readonly instance: GateInstanceWire;
  readonly busy: boolean;
  readonly onChange: (status: 'enabled' | 'disabled') => void;
}) {
  const t = useT();
  const display = deriveGateInstanceStatus(instance);
  if (display === 'awaiting_host') {
    return (
      <span className="row-wrap">
        <StillNeeded
          reason={t('等待门宿主接管后再启用', 'Wait for the gate host to take it over')}
          testId="gate-instance-status-missing"
        />
        <Button variant="secondary" disabled data-testid="gate-instance-status-toggle">
          {t('启用', 'Enable')}
        </Button>
      </span>
    );
  }
  if (display === 'discovered' || display === 'lost') {
    return (
      <Button
        variant="secondary"
        onClick={() => onChange('enabled')}
        loading={busy}
        data-testid="gate-instance-status-toggle"
      >
        {t('启用', 'Enable')}
      </Button>
    );
  }
  if (display === 'disabled') {
    return (
      <Button
        variant="secondary"
        onClick={() => onChange('enabled')}
        loading={busy}
        data-testid="gate-instance-status-toggle"
      >
        {t('重新启用', 'Re-enable')}
      </Button>
    );
  }
  return (
    <Button
      variant="danger"
      onClick={() => onChange('disabled')}
      loading={busy}
      data-testid="gate-instance-status-toggle"
    >
      {t('禁用', 'Disable')}
    </Button>
  );
}

/** §5.6 instance → connection link. S8 W4-C (ui-audit PI3 "'4 个工作区已启用'但不列出是哪 4 个"):
 *  the platform wire now also exposes `enablingWorkspaces` (W1-C, leftover 48) — up to
 *  `ENABLING_WORKSPACES_LIMIT` names, newest link first; `enabledWorkspaceCount` stays the true
 *  total even when the list is shorter (kernel-side truncation, never guessed). Also shows a link
 *  to the workspace 系统接入 page, and — for the session's own workspace, when it has one — that
 *  workspace's Gatekeeper for this instance as a `RefChip`. The workspace read fails quietly
 *  (403 / no workspace on a platform-only session): nothing is rendered for it. */
function WorkspacesUsingSection({
  http,
  instance,
}: {
  readonly http: CapabilityCaller;
  readonly instance: GateInstanceWire;
}) {
  const t = useT();
  const available = useCapabilityList<AvailableGateInstanceWire>(
    http,
    'list_available_gate_instances',
    {},
  );
  const own =
    available.state.status === 'ready'
      ? available.state.data.items.find((row) => row.gateId === instance.gateId)
      : undefined;
  const enablingWorkspaces = instance.enablingWorkspaces ?? [];
  const unlistedCount = instance.enabledWorkspaceCount - enablingWorkspaces.length;
  return (
    <div className="stack-s" data-testid="gate-instance-workspaces">
      <span className="section-title">{t('启用它的工作区', 'Workspaces using it')}</span>
      {instance.enabledWorkspaceCount === 0 ? (
        <p className="text-2">{t('还没有工作区启用它。', 'No workspace has enabled it yet.')}</p>
      ) : enablingWorkspaces.length > 0 ? (
        <>
          <ul data-testid="gate-instance-enabling-workspaces">
            {enablingWorkspaces.map((workspace) => (
              <li key={workspace.id} className="text-2">
                {workspace.name}
              </li>
            ))}
          </ul>
          {unlistedCount > 0 ? (
            <p className="text-3 text-small">
              {t(`另有 ${unlistedCount} 个未列出`, `${unlistedCount} more not shown`)}
            </p>
          ) : null}
        </>
      ) : (
        // `enablingWorkspaces` omitted or empty while `enabledWorkspaceCount > 0` (a pre-W1-C
        // fixture, or the kernel-side list came back empty for another reason) — the count-only
        // sentence this section rendered before W4-C, kept as a fallback.
        <p className="text-2">
          {t(
            `${instance.enabledWorkspaceCount} 个工作区已启用（各自的连接在该工作区的「系统与授权」页）。`,
            `${instance.enabledWorkspaceCount} workspace${instance.enabledWorkspaceCount === 1 ? '' : 's'} enabled it — each connection lives on that workspace's own Systems page.`,
          )}
        </p>
      )}
      {own?.gatekeeperId ? (
        <div className="row-wrap" data-testid="gate-instance-own-workspace">
          <span className="text-3">{t('当前工作区', 'Current workspace:')}</span>
          <RefChip
            kind="gatekeeper"
            id={own.gatekeeperId}
            name={own.displayName}
            href={hrefs.gatekeeper(own.gatekeeperId)}
            size="s"
            testId="gate-instance-own-gatekeeper"
          />
        </div>
      ) : null}
      <a href={hrefs.systems()} data-testid="gate-instance-systems-link">
        {t('打开工作区「系统与授权」页', 'Open the workspace’s Systems & access page')}
      </a>
    </div>
  );
}
