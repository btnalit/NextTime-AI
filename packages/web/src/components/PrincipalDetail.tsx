import type { CapabilityName } from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { useFocusWhenLost } from '../hooks/useFocusWhenLost.js';
import { auditHref } from '../lib/audit.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError, isPrincipalRefusal } from '../lib/errors.js';
import {
  type PrincipalRow,
  type RotateApiKeyResult,
  apiKeyStatusLabel,
} from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { infoTip } from '../lib/info-tips.js';
import { roleLabel } from '../lib/labels.js';
import { HandlesList } from './handles/HandlesList.js';
import { Button } from './kit/button.js';
import { Confirm, type ConfirmNotify } from './kit/confirm.js';
import { CopyButton } from './kit/copy-button.js';
import { DrawerSection, DrawerSections } from './kit/drawer-section.js';
import { ErrorBanner } from './kit/error-banner.js';
import { KeyValue } from './kit/key-value.js';
import { Notice } from './kit/notice.js';
import { RefChip } from './kit/ref-chip.js';
import { RouteLink } from './kit/route-link.js';
import { MemberAccess } from './members/MemberAccess.js';
import { RolePicker } from './members/RolePicker.js';

export interface PrincipalDetailProps {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  /** As the list shows it: with a short id where someone else has the same name. */
  readonly name?: string;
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
   *  「撤销」; the caller wires its own `useToast().push`. The undo may run once the drawer is
   *  closed, so `onChanged` only updates the caller's rows. */
  readonly notify?: (input: ConfirmNotify) => void;
  /** Opens 「角色与权限」 from the role layer. */
  readonly onCompareRoles?: () => void;
  /** Opened by the row's 「停用…」: the disable question is asked at once. */
  readonly askDisable?: boolean;
  /** Opens 「添加成员」 from a disabled person's drawer. */
  readonly onAddAgain?: () => void;
}

/**
 * components/PrincipalDetail: one member's drawer body (console redesign batch 9a, design round 4
 * page 6 §01): the role, what it lets them do in effect (`members/MemberAccess`), a service
 * account's API key and session Handles, and at the end 「停用…」.
 *
 * A person's session Handles are theirs: the kernel never returns them to anyone else, so the
 * drawer only says so. A service account's are its owner's to end, so they stand beside its key.
 *
 * R-06 (review 2026-10-02, D-05): the controls show for a `human` member and a `service`
 * credential alike — the kernel disables, re-keys and re-roles both — and stay hidden for the
 * platform's own identities it refuses (`platform_managed`): a Worker's `agent` Principal and an
 * internal service Principal (`internal`, kernel-derived). How a role change is confirmed is
 * `members/RolePicker`'s.
 *
 * `disable_principal` keeps its same-drawer confirm step (a two-click local toggle rather than a
 * second surface over the open drawer), since it revokes every Handle and session the member holds.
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
  name = principal.displayName,
  canManage,
  isSelf = false,
  lastActiveOwner = false,
  onChanged,
  onForbidden,
  onStale,
  notify,
  onCompareRoles,
  askDisable = false,
  onAddAgain,
}: PrincipalDetailProps) {
  const t = useT();
  const [roleError, setRoleError] = useState<unknown | null>(null);

  const [confirmingRotate, setConfirmingRotate] = useState(false);
  const [rotateError, setRotateError] = useState<unknown | null>(null);
  const [rotated, setRotated] = useState<RotateApiKeyResult | null>(null);
  // The button that asked goes once there is a new key: focus goes to the key.
  const rotatedRef = useFocusWhenLost<HTMLDivElement>(rotated);

  const [confirmingDisable, setConfirmingDisable] = useState(
    askDisable && !isSelf && !lastActiveOwner && !principal.disabledAt,
  );
  const [disabling, setDisabling] = useState(false);
  const [disableError, setDisableError] = useState<unknown | null>(null);

  async function rotateKey(): Promise<void> {
    setRotateError(null);
    try {
      const result = await http.call<RotateApiKeyResult>('rotate_api_key', {
        principalId: principal.id,
      });
      setRotated(result);
      setConfirmingRotate(false);
      onChanged({ ...principal, hasApiKey: true });
    } catch (err) {
      if (isForbiddenError(err)) onForbidden('rotate_api_key');
      // Legacy 734: disabled since the drawer read it — read the members again, and the drawer
      // turns read-only with no rotate button; the question goes with it, so the page says why.
      if (isPrincipalRefusal(err, 'disabled')) {
        setConfirmingRotate(false);
        setRotateError(err);
        onStale?.();
      }
      throw err;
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
      setConfirmingDisable(false);
    } catch (err) {
      // The question stays open with why it was refused under it.
      if (isForbiddenError(err)) onForbidden('disable_principal');
      setDisableError(err);
    } finally {
      setDisabling(false);
    }
  }

  // 「停用…」 and what it asks stand in each other's place: focus goes along, both ways.
  const cancelDisableRef = useRef<HTMLButtonElement>(null);
  const disableRef = useRef<HTMLButtonElement>(null);
  const askedDisable = useRef(false);
  useEffect(() => {
    if (confirmingDisable === askedDisable.current) return;
    askedDisable.current = confirmingDisable;
    (confirmingDisable ? cancelDisableRef : disableRef).current?.focus();
  }, [confirmingDisable]);

  const disabled = Boolean(principal.disabledAt);
  const platformManaged = principal.kind === 'agent' || principal.internal === true;
  const editable = canManage && !platformManaged;
  const auditLink = (
    <RouteLink
      href={auditHref({ actorPrincipalId: principal.id })}
      whenRefused="hide"
      className="link-inline"
      testId="principal-audit-link"
    >
      {isSelf
        ? t('查看自己的审计记录', 'View your own audit records')
        : t('查看 TA 的审计记录', 'View their audit records')}
    </RouteLink>
  );

  return (
    <div className="stack" data-testid="principal-detail">
      <DrawerSections>
        {editable ? (
          <DrawerSection title={t('角色', 'Role')}>
            {lastActiveOwner ? (
              <p className="text-3 text-small" data-testid="principal-last-owner">
                {t(
                  '这是工作区里最后一位有效的所有者，不能改成其他角色，也不能停用；请先把另一位成员设为所有者。',
                  "This is the workspace's last active owner, so the role cannot change and it cannot be disabled — make another member an owner first.",
                )}
              </p>
            ) : disabled ? (
              <div className="stack-s" data-testid="principal-disabled-readonly">
                <p>{roleLabel(principal.role, t)}</p>
                <p className="text-3 text-small">
                  {principal.kind === 'human'
                    ? t(
                        '这个成员已停用，只留作审计溯源，角色不能再改。要让这个人回到这个工作区，按登录名重新添加成员，会新建一条成员资格，看不到停用前的草稿和目标。',
                        'This member is disabled and kept only for audit lineage, so the role cannot change. To bring the person back to this workspace, add them again by login, which makes a new membership that does not see the drafts and goals from before.',
                      )
                    : t(
                        '这个服务账号已停用，只留作审计溯源，角色不能再改；需要时新建一个服务账号。',
                        'This service account is disabled and kept only for audit lineage, so the role cannot change. Create a new service account if you need one.',
                      )}
                </p>
                {principal.kind === 'human' && onAddAgain ? (
                  <div className="row">
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={onAddAgain}
                      data-testid="principal-add-again"
                    >
                      {t('重新添加…', 'Add again…')}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="member-role">
                <RolePicker
                  http={http}
                  principal={principal}
                  name={name}
                  isSelf={isSelf}
                  id="principal-role"
                  label={t('角色', 'Role')}
                  describedBy="principal-role-hint"
                  onChanged={onChanged}
                  onRefused={setRoleError}
                  onForbidden={onForbidden}
                  onStale={onStale}
                  notify={notify}
                />
                <p id="principal-role-hint" className="text-3 text-small">
                  {isSelf
                    ? t(
                        '这是你自己。改成别的角色后，你不能再管理成员，也不能自己改回来。',
                        'This is you. Once you take another role you can no longer manage members, and cannot change it back yourself.',
                      )
                    : t(
                        '选了新角色先请你确认，确认后立即生效。',
                        'Picking a new role asks you first, then takes effect at once.',
                      )}
                </p>
              </div>
            )}
            {/* Outside the picker: kept when the refusal turns the drawer read-only. */}
            {roleError !== null ? (
              <ErrorBanner
                error={roleError}
                title={t('无法修改角色', 'Could not change the role')}
              />
            ) : null}
          </DrawerSection>
        ) : null}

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

        {disabled || platformManaged ? null : (
          <DrawerSection
            title={t('实际能做什么', 'What they can do')}
            titleInfo={infoTip('memberAccess', t)}
          >
            <MemberAccess
              http={http}
              principal={principal}
              canManage={canManage}
              isSelf={isSelf}
              onCompareRoles={onCompareRoles}
            />
          </DrawerSection>
        )}

        {principal.kind === 'service' && editable ? (
          <DrawerSection title={t('API key 与会话凭证', 'API key and session credentials')}>
            <div className="member-key-row">
              <span>
                {t('API key：', 'API key: ')}
                {apiKeyStatusLabel(principal, 'detail', t)}
              </span>
              {rotated || disabled ? null : (
                // Legacy 734: no rotate for a disabled service account — nothing would sign in with
                // the new key, and the kernel refuses it (`disabled`).
                <Confirm
                  tier="medium"
                  open={confirmingRotate}
                  onOpenChange={setConfirmingRotate}
                  title={t('轮换 API key', 'Rotate the API key')}
                  description={t(
                    '旧 key 立即失效，用它的自动化会立即被拒绝，直到换上新 key。新 key 只显示一次。',
                    'The current key stops working at once, and automation that uses it is refused until it has the new one. The new key is shown once.',
                  )}
                  target={name}
                  confirmLabel={t('轮换', 'Rotate')}
                  danger
                  onConfirm={rotateKey}
                  testId="rotate-api-key-confirm"
                  anchor={
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={() => {
                        setRotateError(null);
                        setConfirmingRotate(true);
                      }}
                    >
                      {t('轮换 API key…', 'Rotate API key…')}
                    </Button>
                  }
                />
              )}
            </div>
            {rotateError !== null ? (
              <ErrorBanner error={rotateError} title={t('无法轮换', 'Could not rotate the key')} />
            ) : null}
            {rotated ? (
              <div
                className="stack-s"
                data-testid="rotated-api-key"
                data-shown-once=""
                ref={rotatedRef}
                tabIndex={-1}
              >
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
            {disabled ? null : (
              <HandlesList http={http} scope="service" serviceAccountId={principal.id} />
            )}
          </DrawerSection>
        ) : null}

        <DrawerSection title={t('记录', 'Records')}>
          {principal.kind === 'human' && !disabled ? (
            <Notice testId="principal-no-person-key">
              {isSelf
                ? null
                : t(
                    '会话凭证只有本人能看和撤销；停用会立即结束这个人的全部会话与凭证。',
                    'Only they can see and revoke their session credentials; disabling ends all of their sessions and credentials at once. ',
                  )}
              {t(
                '成员用密码登录，不签发 API key；自动化请用服务账号。',
                'People sign in with a password and get no API key — use a service account for automation.',
              )}
            </Notice>
          ) : null}
          <div className="row-wrap">
            {auditLink}
            <RefChip kind="principal" id={principal.id} name={principal.displayName} size="s" />
          </div>
        </DrawerSection>
      </DrawerSections>
      {editable && !disabled && !lastActiveOwner ? (
        <div className="member-drawer-end">
          {isSelf ? (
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
                  '停用会吊销该成员的全部会话凭证和对话，且不能从这里撤销。',
                  'Disabling revokes every session credential and entry session this member holds. This cannot be undone from here.',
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
                <Button
                  variant="ghost"
                  ref={cancelDisableRef}
                  onClick={() => {
                    setDisableError(null);
                    setConfirmingDisable(false);
                  }}
                >
                  {t('取消', 'Cancel')}
                </Button>
                <Button variant="danger" onClick={() => void disable()} aria-busy={disabling}>
                  {t('确认停用', 'Confirm disable')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="row">
              <Button variant="danger" ref={disableRef} onClick={() => setConfirmingDisable(true)}>
                {t('停用…', 'Disable…')}
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
