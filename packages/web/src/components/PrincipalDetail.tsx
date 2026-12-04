import type { CapabilityName } from '@nexttime/shared';
import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { useState } from 'react';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError, isPrincipalRefusal } from '../lib/errors.js';
import { formatDateTime, formatRelative } from '../lib/format.js';
import {
  type PrincipalRow,
  type RotateApiKeyResult,
  apiKeyStatusLabel,
  ownerCredentialConfirmCopy,
} from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { principalKindLabel, roleDescription, roleLabel } from '../lib/labels.js';
import { roleChangeTier, roleGains, roleLosses } from '../lib/role-change.js';
import { hrefs } from '../lib/router.js';
import { Button } from './kit/button.js';
import { Confirm, type ConfirmNotify } from './kit/confirm.js';
import { CopyButton } from './kit/copy-button.js';
import { DrawerSection, DrawerSections } from './kit/drawer-section.js';
import { ErrorBanner } from './kit/error-banner.js';
import { Field } from './kit/field.js';
import { KeyValue, type KeyValueItem } from './kit/key-value.js';
import { Notice } from './kit/notice.js';
import { RefChip } from './kit/ref-chip.js';
import { RouteLink } from './kit/route-link.js';
import { Select } from './kit/select.js';
import { StatusChip } from './kit/status-chip.js';

export interface PrincipalDetailProps {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  readonly canManage: boolean;
  /** The drawer shows the caller's own Principal — the kernel refuses `self_disable`, so no
   *  「停用成员」 is offered (console legacy sweep 2026-10-16: an always-refused button is not shown). */
  readonly isSelf?: boolean;
  /** This is the workspace's last active human owner — the kernel refuses (`last_owner`) moving
   *  it off owner or disabling it, so neither is offered; the drawer says why instead. */
  readonly lastActiveOwner?: boolean;
  readonly onChanged: (principal: PrincipalRow) => void;
  readonly onForbidden: (capabilityName: CapabilityName) => void;
  /** The kernel refused because this member was disabled after the drawer read it
   *  (`set_principal_role` → `disabled`): the caller reads the members again, so the drawer shows
   *  it as disabled (#1198 UX P2). */
  readonly onStale?: () => void;
  /** Design review P1-8: a step down or sideways saves straight away and says so in a toast with
   *  「撤销」; the caller wires its own `useToast().push`. */
  readonly notify?: (input: ConfirmNotify) => void;
  /** The undo put the role back: the caller updates its list (the drawer may be closed by then). */
  readonly onReverted?: (principal: PrincipalRow) => void;
}

/**
 * components/PrincipalDetail (console redesign P3-4 part B, on `components/kit/*` only): one
 * Member's drawer body — `set_principal_role`, `rotate_api_key`, `disable_principal` (S3.11).
 * `disable_principal` keeps its same-drawer confirm step (a two-click local toggle; the drawer's
 * own `kit/confirm` `medium` tier would open a second popover inside an already-open `kit/sheet` —
 * kept as the existing simple toggle rather than layering another confirm surface) since it
 * revokes every Handle/session the member holds (S3.11 background: "撤销其全部 Handle 与入口会话").
 * The metadata section is `kit/key-value`; the Worker-definition reference and the on-drawer
 * identity are `kit/ref-chip` (S8 W1-A6, audit S10: this page loads no `list_worker_definitions`
 * directory, so the kit chip self-resolves its own name through `resolve_refs` instead of
 * degrading to a bare id).
 *
 * R-06 (review 2026-10-02, D-05): the edit section shows for a `human` member and a `service`
 * credential alike — the kernel disables, re-keys and re-roles both — and stays hidden for the
 * platform's own identities it refuses (`platform_managed`): a Worker's `agent` Principal and an
 * internal service Principal (`internal`, kernel-derived). Promoting a service credential to
 * owner goes through the same `kit/confirm tier="irreversible"` as creating one
 * (`CreatePrincipalForm`), so "create as member, then promote" cannot skip it.
 *
 * Design review P1-8 (`lib/role-change`): any other move up a rank asks first, `medium`, listing
 * what the person gains; an owner changing their own role asks first too, listing what they lose
 * and that they cannot change it back themselves. A step down or sideways saves straight away,
 * and the toast offers 「撤销」, which puts the role back.
 *
 * Review 2026-10-02 D-25 (L8a-11): "Rotate API key" is a service credential's control only — the
 * kernel refuses to mint a key for a person (a key the owner could use to act as the member), so a
 * human member's drawer says why there is no button instead.
 *
 * Legacy 730 / #1198 UX: a disabled member's role is history — no role picker, a line saying why
 * and, by kind, the way back (a person is added again by login, as a new membership; a service
 * account is replaced by a new one).
 */
export function PrincipalDetail({
  http,
  principal,
  canManage,
  isSelf = false,
  lastActiveOwner = false,
  onChanged,
  onForbidden,
  onStale,
  notify,
  onReverted,
}: PrincipalDetailProps) {
  const t = useT();
  const [role, setRole] = useState<Role>(principal.role);
  // The role read again (an undo, another owner's change): the picker follows it.
  const [seenRole, setSeenRole] = useState<Role>(principal.role);
  if (principal.role !== seenRole) {
    setSeenRole(principal.role);
    setRole(principal.role);
  }
  const [savingRole, setSavingRole] = useState(false);
  const [roleError, setRoleError] = useState<unknown | null>(null);
  const [confirming, setConfirming] = useState(false);

  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<unknown | null>(null);
  const [rotated, setRotated] = useState<RotateApiKeyResult | null>(null);

  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [disableError, setDisableError] = useState<unknown | null>(null);

  const tier = roleChangeTier(principal.kind, principal.role, role, isSelf);

  async function callSetRole(): Promise<void> {
    const updated = await http.call<PrincipalRow>('set_principal_role', {
      principalId: principal.id,
      role,
    });
    onChanged(updated);
  }

  async function saveRole(): Promise<void> {
    if (role === principal.role) return;
    setRoleError(null);
    if (tier !== 'direct') {
      setConfirming(true);
      return;
    }
    const before = principal.role;
    const after = role;
    setSavingRole(true);
    try {
      await callSetRole();
      notify?.({
        tone: 'ok',
        title: t(
          `已把「${principal.displayName}」改为${roleLabel(after, t)}`,
          `${principal.displayName} is now ${roleLabel(after, t)}`,
        ),
        key: `principal-role:${principal.id}`,
        // #1670 review (credentials seat): an undo that would itself need the irreversible
        // confirmation (a service credential back to owner) is not offered as one click.
        action:
          roleChangeTier(principal.kind, after, before, isSelf) === 'irreversible'
            ? undefined
            : { label: t('撤销', 'Undo'), onClick: () => void revert(before) },
      });
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('set_principal_role');
      setRoleError(err);
      setRole(principal.role);
      if (isPrincipalRefusal(err, 'disabled')) onStale?.();
    } finally {
      setSavingRole(false);
    }
  }

  /** The toast's 「撤销」: the role it had before, by the same capability. */
  async function revert(before: Role): Promise<void> {
    try {
      const updated = await http.call<PrincipalRow>('set_principal_role', {
        principalId: principal.id,
        role: before,
      });
      onReverted?.(updated);
      notify?.({
        tone: 'ok',
        title: t(
          `已把「${principal.displayName}」改回${roleLabel(before, t)}`,
          `${principal.displayName} is ${roleLabel(before, t)} again`,
        ),
        key: `principal-role:${principal.id}`,
      });
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('set_principal_role');
      notify?.({
        tone: 'danger',
        title: t('没能撤销角色修改', 'Could not undo the role change'),
        key: `principal-role:${principal.id}`,
      });
    }
  }

  async function confirmRoleChange(): Promise<void> {
    try {
      await callSetRole();
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('set_principal_role');
      if (isPrincipalRefusal(err, 'disabled')) {
        setConfirming(false);
        setRoleError(err);
        setRole(principal.role);
        onStale?.();
      }
      throw err;
    }
  }

  async function rotateKey(): Promise<void> {
    setRotating(true);
    setRotateError(null);
    try {
      const result = await http.call<RotateApiKeyResult>('rotate_api_key', {
        principalId: principal.id,
      });
      setRotated(result);
      onChanged({ ...principal, hasApiKey: true });
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('rotate_api_key');
      setRotateError(err);
      // Legacy 734: disabled since the drawer read it — read the members again, and the drawer
      // turns read-only with no rotate button.
      if (isPrincipalRefusal(err, 'disabled')) onStale?.();
    } finally {
      setRotating(false);
    }
  }

  async function disable(): Promise<void> {
    setDisabling(true);
    setDisableError(null);
    try {
      const updated = await http.call<PrincipalRow>('disable_principal', {
        principalId: principal.id,
      });
      onChanged(updated);
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('disable_principal');
      setDisableError(err);
    } finally {
      setDisabling(false);
      setConfirmingDisable(false);
    }
  }

  const disabled = Boolean(principal.disabledAt);
  const platformManaged = principal.kind === 'agent' || principal.internal === true;
  const ownerCopy = ownerCredentialConfirmCopy(t);
  const newRoleText = roleLabel(role, t);
  const lostByChange = roleLosses(principal.role, role, t);
  const confirmCopy =
    tier === 'irreversible'
      ? {
          title: t('把服务凭证提升为所有者', 'Promote a service credential to owner'),
          description: ownerCopy.description,
          impact: ownerCopy.impact,
          confirmLabel: t('提升为所有者', 'Promote to owner'),
        }
      : isSelf
        ? {
            title: t(`把你自己改为${newRoleText}`, `Make yourself ${newRoleText}`),
            description: t(
              '立即生效。你会失去下面这些权限，也不能自己改回来；要改回来，请另一位所有者操作。',
              'This takes effect at once. You lose what is listed below and cannot change it back yourself; another owner has to.',
            ),
            impact: roleLosses(principal.role, role, t),
            confirmLabel: t(`改为${newRoleText}`, `Make me ${newRoleText}`),
          }
        : {
            title: t(`把角色改为${newRoleText}`, `Change the role to ${newRoleText}`),
            description:
              lostByChange.length === 0
                ? t(
                    '立即生效，这个人将获得下面这些权限。',
                    'This takes effect at once; they gain what is listed below.',
                  )
                : t(
                    '立即生效，这个人的权限按下面这样变。',
                    'This takes effect at once; what they can do changes as listed below.',
                  ),
            impact: [
              ...roleGains(principal.role, role, t),
              ...lostByChange.map((power) => t(`不再能：${power}`, `No longer: ${power}`)),
            ],
            confirmLabel: t(`改为${newRoleText}`, `Make ${newRoleText}`),
          };

  const metadataItems: KeyValueItem[] = [
    {
      key: 'id',
      label: 'ID',
      value: <RefChip kind="principal" id={principal.id} name={principal.displayName} size="s" />,
    },
    { key: 'kind', label: t('类型', 'Kind'), value: principalKindLabel(principal.kind, t) },
    {
      key: 'status',
      label: t('状态', 'Status'),
      value: (
        <span
          className={`chip chip-s ${disabled ? 'chip-neutral' : 'chip-ok'}`}
          data-status={disabled ? 'disabled' : 'active'}
          data-testid="principal-status"
        >
          {disabled ? t('已停用', 'Disabled') : t('活跃', 'Active')}
        </span>
      ),
    },
    {
      key: 'apiKey',
      label: 'API key',
      value: apiKeyStatusLabel(principal, 'detail', t),
    },
    {
      key: 'createdAt',
      label: t('创建', 'Created'),
      value: (
        <time title={formatDateTime(principal.createdAt)}>
          {formatRelative(principal.createdAt, t)}
        </time>
      ),
    },
  ];
  if (principal.disabledAt) {
    metadataItems.push({
      key: 'disabledAt',
      label: t('停用于', 'Disabled'),
      value: (
        <time title={formatDateTime(principal.disabledAt)}>
          {formatRelative(principal.disabledAt, t)}
        </time>
      ),
    });
  }

  return (
    <div className="stack" data-testid="principal-detail">
      {/* S8 W1-A11 (audit L8): the drawer's fixed three sections — metadata / related links /
       *  edit form — replacing the old flat stack separated only by `.divider`s. */}
      <DrawerSections>
        <DrawerSection title={t('元数据', 'Metadata')}>
          <KeyValue items={metadataItems} />
        </DrawerSection>

        {principal.workerDefinitionId ? (
          <DrawerSection title={t('相关链接', 'Related links')}>
            <KeyValue
              items={[
                {
                  key: 'workerDefinition',
                  label: t('Worker 定义', 'Worker definition'),
                  value: (
                    <RefChip
                      kind="workerDefinition"
                      id={principal.workerDefinitionId}
                      http={http}
                      size="s"
                      testId="principal-worker-definition"
                    />
                  ),
                },
              ]}
            />
          </DrawerSection>
        ) : null}

        {/* Console redesign batch 5 (refactor plan §4.2): an owner opens a person's agent from
         *  here — it used to be a member picker on 我的智能体. The form is that page's own. */}
        {canManage && principal.kind === 'human' && !disabled ? (
          <DrawerSection title={t('智能体', 'Agent')}>
            <p className="text-3 text-small">
              {t(
                '这个人的入口智能体：模型、Skill、已接入系统和提示词附加。',
                'This person’s entry agent: model, Skills, connected systems and prompt addendum.',
              )}
            </p>
            {isSelf ? (
              <RouteLink
                href={hrefs.agent()}
                whenRefused="hide"
                className="link-inline"
                testId="principal-agent-link"
              >
                {t(
                  '在「设置 · 我的智能体」里查看和修改',
                  'View and change it in Settings · My Agent',
                )}
              </RouteLink>
            ) : (
              <RouteLink
                href={hrefs.memberAgent(principal.id)}
                whenRefused="hide"
                className="link-inline"
                testId="principal-agent-link"
              >
                {t('查看和修改这个人的智能体', 'View and change this person’s agent')}
              </RouteLink>
            )}
          </DrawerSection>
        ) : null}

        {canManage && !platformManaged ? (
          <DrawerSection title={t('编辑', 'Edit')}>
            {lastActiveOwner ? (
              <p className="text-3 text-small" data-testid="principal-last-owner">
                {t(
                  '这是工作区里最后一位有效的所有者，不能改成其他角色，也不能停用；请先把另一位成员设为所有者。',
                  "This is the workspace's last active owner, so the role cannot change and it cannot be disabled — make another member an owner first.",
                )}
              </p>
            ) : disabled ? (
              <div className="stack-s" data-testid="principal-disabled-readonly">
                <p className="text-3 text-small">
                  {principal.kind === 'human'
                    ? t(
                        '这个成员已停用，只留作审计溯源，角色不能再改。要让这个人回到这个工作区，按登录名重新添加成员，会新建一条成员资格。',
                        'This member is disabled and kept only for audit lineage, so the role cannot change. To bring the person back to this workspace, add them again by login, which makes a new membership.',
                      )
                    : t(
                        '这个服务账号已停用，只留作审计溯源，角色不能再改；需要时新建一个服务账号。',
                        'This service account is disabled and kept only for audit lineage, so the role cannot change. Create a new service account if you need one.',
                      )}
                </p>
              </div>
            ) : (
              <>
                <Field
                  id="principal-role"
                  label={t('角色', 'Role')}
                  hint={roleDescription(role, t) ?? undefined}
                >
                  <div className="row">
                    <Select
                      id="principal-role"
                      aria-label={t('角色', 'Role')}
                      className="select-fit"
                      value={role}
                      onChange={(event) => setRole(event.target.value as Role)}
                      disabled={savingRole || disabled}
                    >
                      {ROLE_VALUES.map((value) => (
                        <option key={value} value={value}>
                          {roleLabel(value, t)}
                        </option>
                      ))}
                    </Select>
                    <Confirm
                      tier={tier === 'irreversible' ? 'irreversible' : 'medium'}
                      open={confirming}
                      onOpenChange={setConfirming}
                      anchor={
                        // ux-lint-allow-disabled: the picked role is the current one.
                        <Button
                          variant="secondary"
                          onClick={() => void saveRole()}
                          aria-busy={savingRole}
                          disabled={role === principal.role || disabled}
                        >
                          {t('保存', 'Save')}
                        </Button>
                      }
                      title={confirmCopy.title}
                      description={confirmCopy.description}
                      target={principal.displayName}
                      impact={confirmCopy.impact}
                      confirmLabel={confirmCopy.confirmLabel}
                      danger={isSelf}
                      onConfirm={confirmRoleChange}
                      testId={
                        tier === 'irreversible'
                          ? 'principal-owner-confirm'
                          : 'principal-role-confirm'
                      }
                    />
                  </div>
                </Field>
                {isSelf ? (
                  <p className="text-3 text-small" data-testid="principal-self-role">
                    {t(
                      '这是你自己。改成别的角色后，你不能再管理成员，也不能自己改回来。',
                      'This is you. Once you take another role you can no longer manage members, and cannot change it back yourself.',
                    )}
                  </p>
                ) : null}
              </>
            )}
            {/* Outside the picker: kept when the refusal turns the drawer read-only. */}
            {roleError !== null ? (
              <ErrorBanner
                error={roleError}
                title={t('无法修改角色', 'Could not change the role')}
              />
            ) : null}

            <div className="row-wrap">
              <StatusChip machine="role" status={principal.role} size="s" />
              {principal.kind === 'human' ? (
                <span className="text-3 text-small" data-testid="principal-no-person-key">
                  {t(
                    '成员用密码登录，不签发 API key；自动化请用服务凭证。',
                    'People sign in with a password and get no API key — use a service credential for automation.',
                  )}
                </span>
              ) : rotated || disabled ? null : (
                // Legacy 734: no rotate for a disabled service account — nothing would sign in with
                // the new key, and the kernel refuses it (`disabled`).
                <Button
                  variant="secondary"
                  size="s"
                  onClick={() => void rotateKey()}
                  aria-busy={rotating}
                >
                  {t('轮换 API key', 'Rotate API key')}
                </Button>
              )}
            </div>
            {rotateError !== null ? (
              <ErrorBanner error={rotateError} title={t('无法轮换', 'Could not rotate the key')} />
            ) : null}
            {rotated ? (
              <div className="stack-s" data-testid="rotated-api-key">
                <Notice tone="warn">
                  {t(
                    '新 API key 只显示一次；旧 key 立即失效。',
                    'New API key shown once — the previous key stops working immediately.',
                  )}
                </Notice>
                <div className="code-block row" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{rotated.apiKey}</span>
                  <CopyButton value={rotated.apiKey} label={t('API key', 'API key')} />
                </div>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="secondary" size="s" onClick={() => setRotated(null)}>
                    {t('我已复制', "I've copied it")}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="divider" />

            {disabled || lastActiveOwner ? null : isSelf ? (
              <p className="text-3 text-small" data-testid="principal-self-no-disable">
                {t(
                  '这是你自己，不能在这里停用自己；需要时请另一位所有者来操作。',
                  'This is you — you cannot disable yourself here; ask another owner.',
                )}
              </p>
            ) : confirmingDisable ? (
              <div className="stack-s">
                <Notice tone="warn">
                  {t(
                    '停用会吊销该成员持有的全部 Handle 与入口会话，且不能从这里撤销。',
                    'Disabling revokes every Handle and entry session this member holds. This cannot be undone from here.',
                  )}
                  {/* Legacy 725: a person can be added back, as a new membership. */}
                  {principal.kind === 'human'
                    ? t(
                        '之后可以按登录名把这个人再加回来，但那是一条新的成员资格，看不到停用前的草稿和目标。',
                        ' The person can be added back by login later, but as a new membership that does not see the drafts and goals from before.',
                      )
                    : null}
                </Notice>
                {disableError !== null ? (
                  <ErrorBanner
                    error={disableError}
                    title={t('无法停用', 'Could not disable this member')}
                  />
                ) : null}
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="ghost" onClick={() => setConfirmingDisable(false)}>
                    {t('取消', 'Cancel')}
                  </Button>
                  <Button variant="danger" onClick={() => void disable()} aria-busy={disabling}>
                    {t('确认停用', 'Confirm disable')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Button variant="danger" onClick={() => setConfirmingDisable(true)}>
                  {t('停用成员', 'Disable member')}
                </Button>
              </div>
            )}
          </DrawerSection>
        ) : null}
      </DrawerSections>
    </div>
  );
}
