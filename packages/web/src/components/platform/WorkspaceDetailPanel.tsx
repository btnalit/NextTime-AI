import type {
  OntologyEnforcementWire,
  PlatformLlmUsageDailyWire,
  PlatformWorkspaceWire,
  UserMembershipWire,
} from '@nexttime/shared';
import { useRef, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import type { ModelRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { useLang, useT } from '../../lib/i18n.js';
import { daysDisabled, isExpiredEphemeral, purgeRetention } from '../../lib/platform-workspaces.js';
import { hrefs } from '../../lib/router.js';
import { SavedNote } from '../../lib/saved-note.js';
import { formatCost, formatCount } from '../../lib/usage-daily.js';
import { DrawerSection, DrawerSections } from '../kit/drawer-section.js';
import { RouteLink } from '../kit/route-link.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { CopyId } from '../ui/CopyId.js';
import { Field, Input, Select } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { StatusChip } from '../ui/StatusChip.js';
import { PlatformError } from './PlatformError.js';
import { UserPicker } from './UserPicker.js';
import { AllowedModelsChecklist, EntryModelSelect } from './WorkspaceModelControls.js';

export interface WorkspaceDetailPanelProps {
  readonly http: CapabilityCaller;
  readonly workspace: PlatformWorkspaceWire;
  /** The llm-proxy catalog (`list_platform_models`). */
  readonly models: readonly ModelRow[];
  /** Whether `models` is the catalog rather than "not read yet / the read failed". A workspace
   *  that does not restrict its models draws the entry-model options from the catalog, so an
   *  empty one would leave the saved `entryModel` with no matching `<option>` — the select would
   *  read 平台默认 and the next interaction would clear it. Both model controls stay disabled
   *  until the catalog is actually known. */
  readonly modelsReady: boolean;
  /** A capability answered with a fresh `PlatformWorkspaceWire` for this row. */
  readonly onChanged: (workspace: PlatformWorkspaceWire) => void;
  /** An owner was delegated — `add_membership`/`set_membership_role` answer with a membership,
   *  not a workspace, so the list has to be re-read to pick up `owners`/`memberCount`. */
  readonly onDelegated: () => void;
  /** The signed-in administrator is a member of this workspace and asked to open its own
   *  configuration pages; `undefined` when they are not a member (P-A2 does not implement acting
   *  in a workspace without a membership). */
  readonly onOpenWorkspaceConfig?: () => void;
  /** S6-A A1: open the page's `PurgeWorkspaceDrawer` for this workspace. The entry renders only
   *  when `purgeable` and never for the platform default; the drawer is the page's (one focus
   *  trap at a time), this panel only asks for it. */
  readonly onPurge?: () => void;
  /** S11 AA4e (#501 P3 on #947): the reader has a membership here — 管理员智能体 lists only the
   *  reader's own trial workspaces, so a trial workspace links there only then. */
  readonly readerIsMember?: boolean;
}

/**
 * components/platform/WorkspaceDetailPanel: one workspace's drawer body (P-A2, design §2
 * "工作区配置归管理面" / §5 "工作区配置" row) — `update_workspace` (rename + entry model +
 * ontology enforcement), `set_allowed_models`, `set_workspace_status`, and owner delegation
 * through the platform's own `add_membership` / `set_membership_role`.
 *
 * S8 W4-C (ui-audit PW3 "配置抽屉里 4 个独立'保存'"): name / entry model / ontology enforcement
 * share one draft and one `update_workspace` call behind one 保存 button (`saveBasics`) — the
 * three used to be independent saves, two of them firing on `<select>` change with no visible
 * button at all. `set_allowed_models` stays its own write (see this file's own note on
 * `saveAllowedModels`'s call site below for why).
 *
 * The 本体强制 select is S5.1's rollout switch (`workspaces.ontology_enforcement`,
 * `ontology-guard.ts`): `reject` (default) fails a Link write the workspace's published ontology
 * does not license; `warn` writes it anyway and audits it, for a host whose writers were never
 * validated against the ontology yet — the hint text stays in product language (no `/internal/
 * metrics` or invariant id; an administrator reads it as "watch the audit for a while, then
 * switch back").
 *
 * 用途 (S5.3 `workspaces.purpose` / `expires_at`) is read-only here: it is decided at creation
 * (`create-workspace --purpose ephemeral --ttl <n>h`). S6-A A1: an expired ephemeral workspace, or
 * one disabled for 7 days (`disabledAt`, §12 决定 3), is `purgeable` — the panel's last section
 * shows the retention clock and, once the kernel says so, the 清除 Purge entry (`onPurge` → the
 * page's `PurgeWorkspaceDrawer`: preview, then the irreversible confirm).
 *
 * Disabling gets a same-drawer confirm step (the shape `UserDetailPanel` established for
 * `set_user_status`) because it is the most destructive thing on this page: every session in the
 * workspace dies at once. The platform default workspace cannot be disabled at all — the kernel
 * refuses it with `default_workspace`, and this panel says so up front rather than offering a
 * button that can only fail.
 *
 * The entry-model options come from the workspace's **saved** `allowedModels`, never from the
 * checklist's draft: the two are separate writes, and `set_allowed_models` is exactly where the
 * kernel's `entry_model_not_allowed` rule is meant to be met and shown.
 */
export function WorkspaceDetailPanel({
  http,
  workspace,
  models,
  modelsReady,
  onChanged,
  onDelegated,
  onOpenWorkspaceConfig,
  onPurge,
  readerIsMember = false,
}: WorkspaceDetailPanelProps) {
  const t = useT();
  const [name, setName] = useState(workspace.name);
  // S8 W4-C (ui-audit PW3 "配置抽屉里 4 个独立'保存'"): name / entry model / ontology enforcement
  // used to be three independent writes (two of them silent "save on change", no undo before the
  // request fired) — now one draft, one `update_workspace` call, one 保存 button. `allowedModels`
  // stays its own write below: `set_allowed_models` is a different capability with its own
  // validation (`entry_model_not_allowed`), and the entry-model options here are read from the
  // workspace's *saved* allow-list, not this draft — batching them would make the two controls
  // silently reorder-dependent.
  const [entryModelDraft, setEntryModelDraft] = useState<string | null>(workspace.entryModel);
  const [ontologyEnforcementDraft, setOntologyEnforcementDraft] = useState<OntologyEnforcementWire>(
    workspace.ontologyEnforcement,
  );
  const [savingBasics, setSavingBasics] = useState(false);
  const [basicsError, setBasicsError] = useState<unknown | null>(null);
  // Inline "已保存" — set when a save lands, cleared on the next edit of that section.
  const [basicsSaved, setBasicsSaved] = useState(false);

  const [allowedModels, setAllowedModels] = useState<readonly string[]>(workspace.allowedModels);
  const [savingAllowed, setSavingAllowed] = useState(false);
  const [allowedError, setAllowedError] = useState<unknown | null>(null);
  const [allowedSaved, setAllowedSaved] = useState(false);

  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const [statusError, setStatusError] = useState<unknown | null>(null);
  // Every button of the status section goes away with what it does: focus left with it goes to the section.
  const statusSection = useRef<HTMLElement>(null);
  const cancelDisable = useRef<HTMLButtonElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const focusStatusSection = () =>
    focusAfterRender(() =>
      document.activeElement === document.body ? statusSection.current : null,
    );

  const [ownerUserId, setOwnerUserId] = useState('');
  const [delegating, setDelegating] = useState(false);
  const [delegateError, setDelegateError] = useState<unknown | null>(null);
  const [delegated, setDelegated] = useState(false);

  const nameDirty = name.trim() !== workspace.name && name.trim().length > 0;
  const entryModelDirty = entryModelDraft !== null && entryModelDraft !== workspace.entryModel;
  const ontologyEnforcementDirty = ontologyEnforcementDraft !== workspace.ontologyEnforcement;
  const basicsDirty = nameDirty || entryModelDirty || ontologyEnforcementDirty;
  const allowedDirty =
    allowedModels.length !== workspace.allowedModels.length ||
    allowedModels.some((model) => !workspace.allowedModels.includes(model));
  const entryModelOptions =
    workspace.allowedModels.length > 0 ? workspace.allowedModels : models.map((model) => model.id);

  /** One `update_workspace` call for whichever of name / entry model / ontology enforcement
   *  actually changed — never a field that did not (an unchanged `entryModel` would otherwise
   *  re-assert the current value pointlessly, and `entryModel` specifically cannot carry `null`:
   *  the drawer offers no "clear" choice, same invariant the three separate savers used to keep
   *  independently). */
  async function saveBasics(): Promise<void> {
    if (!basicsDirty || savingBasics) return;
    setSavingBasics(true);
    setBasicsError(null);
    setBasicsSaved(false);
    try {
      onChanged(
        await http.call<PlatformWorkspaceWire>('update_workspace', {
          workspaceId: workspace.id,
          ...(nameDirty ? { name: name.trim() } : {}),
          ...(entryModelDirty && entryModelDraft !== null ? { entryModel: entryModelDraft } : {}),
          ...(ontologyEnforcementDirty ? { ontologyEnforcement: ontologyEnforcementDraft } : {}),
        }),
      );
      setBasicsSaved(true);
    } catch (err) {
      setBasicsError(err);
    } finally {
      setSavingBasics(false);
    }
  }

  async function saveAllowedModels(): Promise<void> {
    if (!allowedDirty || savingAllowed) return;
    setSavingAllowed(true);
    setAllowedError(null);
    setAllowedSaved(false);
    try {
      onChanged(
        await http.call<PlatformWorkspaceWire>('set_allowed_models', {
          workspaceId: workspace.id,
          allowedModels: [...allowedModels],
        }),
      );
      setAllowedSaved(true);
    } catch (err) {
      setAllowedError(err);
    } finally {
      setSavingAllowed(false);
    }
  }

  async function setStatus(status: 'active' | 'disabled'): Promise<void> {
    if (changingStatus || (status === 'disabled' && workspace.isDefault)) return;
    setChangingStatus(true);
    setStatusError(null);
    try {
      onChanged(
        await http.call<PlatformWorkspaceWire>('set_workspace_status', {
          workspaceId: workspace.id,
          status,
        }),
      );
      setConfirmingDisable(false);
    } catch (err) {
      setStatusError(err);
    } finally {
      setChangingStatus(false);
      focusStatusSection();
    }
  }

  /** 委托 owner. A user who is already in the workspace with some other role is not an error to
   *  the administrator's eye — `add_membership` answers 409 `already_member` for exactly that, so
   *  promote them in place instead. `set_membership_role` is keyed by `{userId, workspaceId}`, so
   *  finding their Principal first is not needed. */
  async function delegateOwner(): Promise<void> {
    if (ownerUserId === '' || delegating) return;
    const params = { userId: ownerUserId, workspaceId: workspace.id, role: 'owner' };
    setDelegating(true);
    setDelegateError(null);
    setDelegated(false);
    try {
      try {
        await http.call<UserMembershipWire>('add_membership', params);
      } catch (err) {
        if (!(err instanceof HttpError) || err.code !== 'already_member') throw err;
        await http.call<UserMembershipWire>('set_membership_role', params);
      }
      setOwnerUserId('');
      setDelegated(true);
      onDelegated();
    } catch (err) {
      setDelegateError(err);
    } finally {
      setDelegating(false);
    }
  }

  return (
    <div className="stack" data-testid="workspace-detail">
      {/* S8 W1-A11 (audit L8): the drawer's fixed three sections — metadata / related links /
       *  edit form — replacing the old flat stack of dl / form / action blocks separated only by
       *  `.divider`s. Every edit control here still saves independently (unchanged behaviour);
       *  only the grouping and heading style change. */}
      <DrawerSections>
        <DrawerSection title={t('元数据', 'Metadata')}>
          <dl className="definition-list">
            <dt>ID</dt>
            <dd>
              <CopyId id={workspace.id} label={t('工作区', 'workspace')} />
            </dd>
            <dt>{t('状态', 'Status')}</dt>
            <dd>
              <WorkspaceStatusChip workspace={workspace} testId="workspace-detail-status" />
              {workspace.isDefault ? (
                <span className="tag" data-testid="workspace-detail-default">
                  {t('默认', 'Default')}
                </span>
              ) : null}
            </dd>
            <dt>{t('成员数', 'Members')}</dt>
            <dd className="mono">{workspace.memberCount}</dd>
            <dt>{t('用量（近 30 天）', 'Usage (30 days)')}</dt>
            <dd data-testid="workspace-detail-usage">
              <WorkspaceUsage http={http} workspaceId={workspace.id} />
            </dd>
            <dt>{t('创建', 'Created')}</dt>
            <dd>
              <time title={formatDateTime(workspace.createdAt)}>
                {formatRelative(workspace.createdAt, t)}
              </time>
            </dd>
            <dt>{t('用途', 'Purpose')}</dt>
            <dd>
              <StatusChip
                machine="workspacePurpose"
                status={workspace.purpose}
                size="s"
                testId="workspace-detail-purpose"
              />
              {workspace.purpose === 'admin_trial' ? (
                <div className="text-3" data-testid="workspace-detail-purpose-note">
                  {t(
                    '管理员智能体只在这里操作；结果要经人应用管理员提案才进入正式工作区。不能设为默认。',
                    'The admin agent acts only here; what it makes reaches other workspaces only through an admin proposal a person applies. It cannot be the default.',
                  )}
                </div>
              ) : null}
            </dd>
            {workspace.status === 'disabled' || workspace.purpose === 'ephemeral' ? (
              <>
                <dt>{t('清除', 'Purge')}</dt>
                <dd data-testid="workspace-detail-lifecycle">
                  <WorkspaceLifecycle workspace={workspace} />
                </dd>
              </>
            ) : null}
          </dl>

          <div className="stack-s">
            <span>{t('负责人（所有者）', 'Owners')}</span>
            {workspace.owners.length === 0 ? (
              <span className="text-3">{t('还没有所有者', 'No owner yet')}</span>
            ) : (
              <div className="row-wrap" data-testid="workspace-owners">
                {workspace.owners.map((owner) => (
                  <span
                    key={owner.userId}
                    className="chip chip-s chip-info"
                    title={owner.displayName}
                    data-testid="workspace-owner-chip"
                    data-volatile=""
                  >
                    {owner.login}
                  </span>
                ))}
              </div>
            )}
          </div>
        </DrawerSection>

        <DrawerSection title={t('相关链接', 'Related links')}>
          {/* S11 AA4e (journey ⑨, UX P2-1 on #945): a trial workspace's next steps are on 管理员智能体,
              on its own card — for its members only, that page listing the reader's own memberships
              (#501 P3 on #947). */}
          {workspace.purpose === 'admin_trial' && readerIsMember ? (
            <RouteLink
              href={hrefs.platformAdminAgent(workspace.id)}
              testId="workspace-detail-admin-agent-link"
            >
              {t(
                '去管理员智能体：选目标工作区、打开管理员对话',
                'Go to the admin agent: choose target workspaces, open the admin chat',
              )}
            </RouteLink>
          ) : null}
          {workspace.status === 'disabled' ? (
            <Notice testId="workspace-disabled-no-entry">
              {t(
                '工作区停用期间谁都进不去。启用后，它的成员才能再打开它的配置页。',
                'Nobody can enter a disabled workspace. Once it is enabled again, its members can open its configuration pages.',
              )}
            </Notice>
          ) : onOpenWorkspaceConfig ? (
            <Button
              variant="secondary"
              size="s"
              icon="arrow-left"
              onClick={onOpenWorkspaceConfig}
              data-testid="open-workspace-config"
            >
              {t('打开工作区配置', 'Open workspace config')}
            </Button>
          ) : (
            <Notice testId="workspace-no-membership">
              {t(
                '把自己加为所有者后即可进入该工作区的配置页（成员、访问、能力目录…）。',
                "Add yourself as an owner to reach this workspace's own configuration pages.",
              )}
            </Notice>
          )}
        </DrawerSection>

        <DrawerSection title={t('编辑', 'Edit')}>
          <Field id="wd-name" label={t('名称', 'Name')} required>
            <Input
              id="wd-name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setBasicsSaved(false);
              }}
              disabled={savingBasics}
            />
          </Field>

          <EntryModelSelect
            id="wd-entry-model"
            options={entryModelOptions}
            models={models}
            value={entryModelDraft}
            allowPlatformDefault={false}
            onChange={(next) => {
              setEntryModelDraft(next);
              setBasicsSaved(false);
            }}
            disabled={savingBasics || !modelsReady}
            testId="workspace-entry-model"
          />

          <Field
            id="wd-ontology-enforcement"
            label={t('本体强制', 'Ontology enforcement')}
            hint={t(
              '写入的关系必须符合这个工作区已发布的本体；"记录并放行" 只审计、不拒绝写入——用于刚上线、还不确定既有写入者是否都符合本体的过渡期，观察一段时间没有异常审计后再切回"拒绝"。',
              '"Log and allow" only audits a write that breaks the published ontology, it still goes through — use it during a rollout window, then switch back to "Reject" once nothing shows up as an exception.',
            )}
          >
            <Select
              id="wd-ontology-enforcement"
              value={ontologyEnforcementDraft}
              onChange={(event) => {
                setOntologyEnforcementDraft(event.target.value as OntologyEnforcementWire);
                setBasicsSaved(false);
              }}
              disabled={savingBasics}
              data-testid="workspace-ontology-enforcement"
            >
              <option value="reject">{t('拒绝', 'Reject')}</option>
              <option value="warn">{t('记录并放行', 'Log and allow')}</option>
            </Select>
          </Field>

          <PlatformError
            error={basicsError}
            title={t('无法保存', 'Could not save')}
            testId="workspace-basics-error"
          />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {basicsSaved ? <SavedNote testId="workspace-basics-saved" /> : null}
            {/* ux-lint-allow-disabled: nothing changed yet — the fields above show the saved values. */}
            <Button
              variant="secondary"
              onClick={() => void saveBasics()}
              loading={savingBasics}
              disabled={!basicsDirty}
              data-testid="workspace-save-basics"
            >
              {t('保存', 'Save')}
            </Button>
          </div>

          <div className="divider" />

          <AllowedModelsChecklist
            models={models}
            selected={allowedModels}
            onChange={(next) => {
              setAllowedModels(next);
              setAllowedSaved(false);
            }}
            disabled={savingAllowed || !modelsReady}
            testId="workspace-allowed-models"
          />
          <p className="field-hint" data-testid="workspace-allowed-models-effect">
            {t(
              '选了范围外模型的成员，下一轮回到上面的入口模型。',
              'A member who picked a model outside this list goes back to the entry model above on their next turn.',
            )}
          </p>
          <PlatformError
            error={allowedError}
            title={t('无法设置允许的模型', 'Could not set the allowed models')}
            testId="workspace-allowed-models-error"
          />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {allowedSaved ? <SavedNote testId="workspace-allowed-models-saved" /> : null}
            {/* ux-lint-allow-disabled: unchanged, or the model list above is still loading. */}
            <Button
              variant="secondary"
              onClick={() => void saveAllowedModels()}
              loading={savingAllowed}
              disabled={!allowedDirty || !modelsReady}
            >
              {t('保存允许的模型', 'Save allowed models')}
            </Button>
          </div>

          <div className="divider" />

          <UserPicker
            http={http}
            id="wd-delegate-owner"
            label={t('委托所有者', 'Delegate an owner')}
            hint={t(
              '该用户将以所有者身份加入这个工作区，之后能用「切换工作区」进去。已经是成员的会就地升为所有者。',
              'The user joins this workspace as an owner; an existing member is promoted in place.',
            )}
            value={ownerUserId}
            onChange={(next) => {
              setOwnerUserId(next);
              setDelegated(false);
            }}
            disabled={delegating}
            exclude={workspace.owners.map((owner) => owner.userId)}
            testId="delegate-owner"
          />
          <PlatformError
            error={delegateError}
            title={t('无法委托所有者', 'Could not delegate an owner')}
          />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {delegated ? (
              <output className="text-3" data-testid="delegate-owner-done">
                {t('已委托为所有者', 'Delegated as owner')}
              </output>
            ) : null}
            <StillNeeded
              items={
                ownerUserId === '' ? [t('选择要委托的所有者', 'pick the owner to delegate')] : []
              }
              hidden={delegating}
              testId="delegate-owner-missing"
            />
            <Button
              variant="primary"
              icon="plus"
              onClick={() => void delegateOwner()}
              loading={delegating}
              disabled={ownerUserId === ''}
            >
              {t('委托', 'Delegate')}
            </Button>
          </div>

          <div className="divider" />

          <section
            ref={statusSection}
            className="stack-s"
            aria-label={t('工作区状态', 'Workspace status')}
            data-testid="workspace-status-section"
            tabIndex={-1}
          >
            <PlatformError
              error={statusError}
              title={t('无法修改状态', 'Could not change the status')}
            />
            {workspace.status === 'disabled' ? (
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Button
                  variant="secondary"
                  onClick={() => void setStatus('active')}
                  loading={changingStatus}
                  data-testid="workspace-status-toggle"
                >
                  {t('启用', 'Enable')}
                </Button>
              </div>
            ) : confirmingDisable ? (
              <div className="stack-s" data-testid="workspace-disable-confirm">
                <Notice tone="warn">
                  {t(
                    '该工作区所有会话立即失效、成员登录后不可见、数据保留。',
                    "Every session in it dies immediately, it disappears from its members' logins, and the data is kept.",
                  )}
                </Notice>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button
                    ref={cancelDisable}
                    variant="ghost"
                    onClick={() => {
                      setConfirmingDisable(false);
                      focusStatusSection();
                    }}
                  >
                    {t('取消', 'Cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => void setStatus('disabled')}
                    loading={changingStatus}
                  >
                    {t('确认停用', 'Confirm disable')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {workspace.isDefault ? (
                  <Notice testId="workspace-default-undisablable">
                    {t(
                      '这是平台默认工作区，不能停用；先把默认工作区指到别处。',
                      'This is the platform default workspace — point the default at another workspace before disabling it.',
                    )}
                  </Notice>
                ) : null}
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  {/* ux-lint-allow-disabled: the Notice right above says the default workspace cannot be disabled. */}
                  <Button
                    variant="danger"
                    onClick={() => {
                      setConfirmingDisable(true);
                      focusAfterRender(() => cancelDisable.current);
                    }}
                    disabled={workspace.isDefault}
                    data-testid="workspace-status-toggle"
                  >
                    {t('停用', 'Disable')}
                  </Button>
                </div>
              </>
            )}
          </section>

          {workspace.purgeable && !workspace.isDefault ? (
            <>
              <div className="divider" />
              <div className="stack-s" data-testid="workspace-purge-section">
                <Notice tone="warn">
                  {t(
                    '现在可以清除：工作区和里面的数据全部删除，不能恢复，平台审计里的记录保留。下一步先看会删掉什么、有没有服务账号还在用，再键入工作区名确认。',
                    'It can be purged now: the workspace and everything in it are deleted for good; the platform audit keeps its record. Next you see what goes and whether a service account still uses it, then retype the name to confirm.',
                  )}
                </Notice>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="danger" onClick={onPurge} data-testid="workspace-purge">
                    {t('清除…', 'Purge…')}
                  </Button>
                </div>
              </div>
            </>
          ) : workspace.status === 'disabled' && !workspace.isDefault ? (
            <p className="text-3 text-small" data-testid="workspace-purge-retention">
              {t(
                '停用满 7 天后才能清除；临时工作区到期就可以。',
                'It can be purged once disabled for 7 days; a temporary workspace, once expired.',
              )}
            </p>
          ) : null}
        </DrawerSection>
      </DrawerSections>
    </div>
  );
}

/** What its model calls cost over the last 30 days. The read names the 20 workspaces that cost most
 *  and adds the rest up, so one of the rest is said to be that, never $0. */
function WorkspaceUsage({
  http,
  workspaceId,
}: {
  readonly http: CapabilityCaller;
  readonly workspaceId: string;
}) {
  const t = useT();
  const { lang } = useLang();
  const { state } = useCapability<PlatformLlmUsageDailyWire>(
    http,
    'platform_llm_usage_daily',
    USAGE_BY_WORKSPACE,
  );
  if (state.status === 'loading')
    return <span className="text-3">{t('正在读取…', 'Reading…')}</span>;
  if (state.status === 'error') return <span className="text-3">{t('没读到', 'Not read')}</span>;
  const own = state.data.groups.find(
    (group) => group.kind === 'workspace' && group.workspaceId === workspaceId,
  );
  if (own === undefined) {
    return (
      <span className="text-3">
        {state.data.groups.some((group) => group.kind === 'others')
          ? t('不在花费最多的 20 个工作区里', 'Not among the 20 workspaces that cost most')
          : t('没有模型调用', 'No model calls')}
      </span>
    );
  }
  const calls = formatCount(own.calls, lang);
  const unpriced = formatCount(own.unpricedCalls, lang);
  return (
    <>
      {t(
        `${formatCost(own.costUsd)} · ${calls} 次调用`,
        `${formatCost(own.costUsd)} · ${calls} calls`,
      )}
      {own.unpricedCalls > 0 ? (
        <span className="text-3">
          {t(`（${unpriced} 次没有价格，没算进去）`, ` (${unpriced} without a price, not counted)`)}
        </span>
      ) : null}
    </>
  );
}

const USAGE_BY_WORKSPACE = { groupBy: 'workspace' } as const;

/** A workspace's status, and how long it has been disabled: 「停用 9 天」. */
export function WorkspaceStatusChip({
  workspace,
  testId,
}: {
  readonly workspace: PlatformWorkspaceWire;
  readonly testId: string;
}) {
  const t = useT();
  const days = workspace.status === 'disabled' ? daysDisabled(workspace.disabledAt) : null;
  const chip = (
    <StatusChip
      machine="workspaceStatus"
      status={workspace.status}
      size="s"
      testId={testId}
      text={
        days === null
          ? undefined
          : days === 0
            ? t('今天停用', 'Disabled today')
            : t(`停用 ${days} 天`, `Disabled ${days} ${days === 1 ? 'day' : 'days'}`)
      }
    />
  );
  return workspace.disabledAt === null ? (
    chip
  ) : (
    <time dateTime={workspace.disabledAt} title={formatDateTime(workspace.disabledAt)}>
      {chip}
    </time>
  );
}

/**
 * When a workspace can be purged, written out where it stands: nothing for one in use, else what
 * is still missing. `purgeable` is the kernel's own answer; the days left only explain it.
 */
export function WorkspaceLifecycle({ workspace }: { readonly workspace: PlatformWorkspaceWire }) {
  const t = useT();
  const expired = isExpiredEphemeral(workspace);
  const retention = purgeRetention(workspace.disabledAt);
  const expiry =
    workspace.purpose === 'ephemeral' && workspace.expiresAt !== null ? (
      <time
        dateTime={workspace.expiresAt}
        title={formatDateTime(workspace.expiresAt)}
        data-testid="workspace-expires"
        data-expired={expired || undefined}
      >
        {expired
          ? t(
              `临时工作区，${formatRelative(workspace.expiresAt, t)}已到期`,
              `Temporary, expired ${formatRelative(workspace.expiresAt, t)}`,
            )
          : t(
              `临时工作区，${formatRelative(workspace.expiresAt, t)}到期`,
              `Temporary, expires ${formatRelative(workspace.expiresAt, t)}`,
            )}
      </time>
    ) : null;
  const purge = workspace.isDefault ? (
    workspace.status === 'disabled' ? (
      t('默认工作区，不能清除', 'The default workspace cannot be purged')
    ) : null
  ) : workspace.purgeable ? (
    t('可以清除了', 'Can be purged now')
  ) : workspace.status === 'disabled' && retention.purgeableAt !== null ? (
    <time
      dateTime={new Date(retention.purgeableAt).toISOString()}
      title={formatDateTime(new Date(retention.purgeableAt).toISOString())}
    >
      {t(
        `再过 ${retention.daysRemaining} 天才能清除`,
        `Can be purged in ${retention.daysRemaining} ${retention.daysRemaining === 1 ? 'day' : 'days'}`,
      )}
    </time>
  ) : null;
  if (expiry === null && purge === null) return null;
  return (
    <span className="workspace-lifecycle">
      {expiry}
      {purge === null ? null : <span data-testid="workspace-purge-when">{purge}</span>}
    </span>
  );
}
