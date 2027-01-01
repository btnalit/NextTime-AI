import { type ReactNode, useEffect, useId, useState } from 'react';
import {
  invalidateCapability,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import {
  type AgentPolicy,
  type AgentProfile,
  narrowByPolicyAllowList,
  policyLetsEditOwnProfile,
} from '../../lib/agent-profile.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToast, isForbiddenError } from '../../lib/errors.js';
import type { ModelRow } from '../../lib/governance.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { type ProviderStatus, describeProviderHealth } from '../../lib/provider-status.js';
import { hrefs } from '../../lib/router.js';
import { Icon } from '../kit/icon.js';
import { InfoTip } from '../kit/info-tip.js';
import { ModelHealthTag, ModelOption, modelHealth } from '../kit/model-health.js';
import { Notice } from '../kit/notice.js';
import { RouteLink } from '../kit/route-link.js';
import { Select } from '../kit/select.js';
import { useToast } from '../ui/Toast.js';

export interface ModelSwitcherProps {
  /** The HTTP client — `get_agent_profile` / `set_agent_profile` / `get_agent_policy` /
   *  `list_models` are HTTP-eligible groups. */
  readonly http: CapabilityCaller;
  /** A Turn is in progress on this chat: switching is disabled (console-completion-plan §5.1
   *  "切换只能在没有进行中 Turn 时允许", §10: leftover 44 binds a Turn to its container, so a
   *  change mid-Turn cannot land on it — the rule stays). */
  readonly turnRunning: boolean;
  /** The model the next Turn runs and its provider's health, whenever either changes — `null`
   *  while unknown (loading, or the catalog does not list it). `ChatPage` shows
   *  `ChatModelHealthNotice` above the composer with it (console audit #530 必修 3). */
  readonly onRunningModel?: (running: RunningModelHealth | null) => void;
  /** C-005 AT3: called once a switch is saved (`set_agent_profile` answered) — whether an image can
   *  be uploaded follows the model the next Turn runs (`model_no_vision`), so `ChatPage` reads the
   *  attachment limits again. */
  readonly onModelChosen?: () => void;
}

/** The model the next Turn runs, its provider's health and where the choice comes from. */
export interface RunningModelHealth {
  readonly modelId: string;
  readonly provider: string;
  readonly health: ProviderStatus;
  readonly source: 'override' | 'workspace_default';
  /** Whether any model this member may pick has a provider that passed its test — when none
   *  does, "pick a working model" is no advice (#530 audit P2). */
  readonly anyWorking: boolean;
}

/** `<option value>` for "inherit the workspace default" — `set_agent_profile{model: null}`. */
const WORKSPACE_DEFAULT = '';

/** "provider/model" when the catalog knows the id, else the raw id. */
function modelLabel(id: string, models: readonly ModelRow[]): string {
  const row = models.find((m) => m.id === id);
  return row ? `${row.provider}/${row.model}` : id;
}

/**
 * components/chat/ModelSwitcher (S6-A W2; batch 13c moved it from the header into the message box,
 * docs/console/chat-design-2026-12-24.md §10.5): which model answers the next message. The model is a
 * native `<select>` over the workspace AgentPolicy's `allowedModels` (the platform catalog
 * `list_models`, narrowed the way `AgentProfileForm` narrows it — an empty allow-list means
 * unrestricted, `narrowByPolicyAllowList`); choosing one is `set_agent_profile{model}` (or `null`
 * for 工作区默认, S3.13), which takes effect on the next Turn — the toast says so. A current override
 * no longer in the allow-list is listed, flagged, and still switchable away from. Disabled while a
 * Turn runs, and once `set_agent_profile` has been refused (a member whose policy has
 * `memberCanEditProfile: false` — `usePermissions`).
 *
 * What is seen is the short name of the choice (「工作区默认」, or the model); the select itself lies
 * over it, unseen, so its options can say more than fits there: which model the default is, whether
 * it takes images, how its provider does.
 */
export function ModelSwitcher({
  http,
  turnRunning,
  onRunningModel,
  onModelChosen,
}: ModelSwitcherProps) {
  const t = useT();
  const toast = useToast();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const { role } = useWorkspaceIdentity(http);
  const selectId = useId();
  const profile = useCapability<AgentProfile>(http, 'get_agent_profile');
  const policy = useCapability<AgentPolicy>(http, 'get_agent_policy');
  const catalog = useCapabilityList<ModelRow>(http, 'list_models');
  const [saving, setSaving] = useState(false);

  // The model the next Turn runs (`effective.model`: the override, else the workspace default).
  const profileData = profile.state.status === 'ready' ? profile.state.data : undefined;
  const runningRow =
    profileData && catalog.state.status === 'ready'
      ? catalog.state.data.items.find((m) => m.id === profileData.effective.model)
      : undefined;
  const runningId = runningRow?.id ?? null;
  const runningProvider = runningRow?.provider ?? '';
  const runningKind = modelHealth(runningRow)?.kind ?? null;
  const runningSource = profileData?.model == null ? 'workspace_default' : 'override';
  const policyAllowed =
    policy.state.status === 'ready' ? policy.state.data.allowedModels : undefined;
  const anyWorking =
    catalog.state.status === 'ready' &&
    narrowByPolicyAllowList(catalog.state.data.items, policyAllowed, (m) => m.id).some(
      (m) => modelHealth(m)?.usability === 'ok',
    );
  useEffect(() => {
    if (!onRunningModel) return;
    onRunningModel(
      runningId !== null && runningKind !== null
        ? {
            modelId: runningId,
            provider: runningProvider,
            health: describeProviderHealth(runningKind),
            source: runningSource,
            anyWorking,
          }
        : null,
    );
  }, [onRunningModel, runningId, runningProvider, runningKind, runningSource, anyWorking]);

  if (profile.state.status === 'loading') {
    return (
      <div className="chat-model-pill text-small text-3" data-testid="chat-model-line">
        {t('模型：加载中…', 'Model: Loading…')}
      </div>
    );
  }
  if (profile.state.status === 'error') {
    return (
      <div className="chat-model-pill text-small text-3" data-testid="chat-model-line">
        {t('模型：—', 'Model: —')}
      </div>
    );
  }

  const current = profile.state.data;
  const policyData = policy.state.status === 'ready' ? policy.state.data : undefined;
  const models = catalog.state.status === 'ready' ? catalog.state.data.items : [];
  // The catalog narrowed by policy; when the catalog read is unavailable, the policy's own
  // allow-list still names what may be chosen.
  const allowed =
    models.length > 0
      ? narrowByPolicyAllowList(models, policyData?.allowedModels, (m) => m.id)
      : (policyData?.allowedModels ?? []).map((id) => ({ id, provider: '', model: id }));
  const override = current.model;
  const overrideOutsideAllowList = override !== null && !allowed.some((m) => m.id === override);
  // #541 review M3: decided before the call, never by sending a switch the kernel must refuse —
  // the role first (an auditor reads only), then the workspace policy (a member may be barred
  // from changing their own agent), then what this session already learned from a 403.
  const roleRefused = role.kind === 'known' && can('set_agent_profile') === false;
  const policyRefused =
    policyLetsEditOwnProfile(policyData, role.kind === 'known' ? role.role : null) === false ||
    permissions.isDenied('set_agent_profile');
  const disabled = turnRunning || saving || roleRefused || policyRefused;
  const disabledReason = turnRunning
    ? t(
        'Turn 进行中不能切换模型 — 等本轮结束。',
        'Cannot switch while a turn is running — wait for it to finish.',
      )
    : roleRefused
      ? t(
          '你的角色只能查看，不能切换模型。',
          'Your role can only look — it cannot switch the model.',
        )
      : policyRefused
        ? t(
            '工作区策略不允许成员修改自己的模型；要换模型，需要工作区所有者处理。',
            'Workspace policy does not let members change their model; a workspace owner can.',
          )
        : undefined;

  async function choose(value: string): Promise<void> {
    const model = value === WORKSPACE_DEFAULT ? null : value;
    if (model === override) return;
    setSaving(true);
    try {
      const saved = await http.call<AgentProfile>('set_agent_profile', { model });
      invalidateCapability(http, 'get_agent_profile');
      profile.mutate(() => saved);
      onModelChosen?.();
      toast.push({
        tone: 'ok',
        title: t('下一轮生效', 'Takes effect next turn'),
        description: t(
          `模型：${modelLabel(saved.effective.model, models)}`,
          `Model: ${modelLabel(saved.effective.model, models)}`,
        ),
        key: 'chat-model-switch',
      });
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('set_agent_profile');
      toast.push({
        tone: 'danger',
        title: t('切换模型失败', 'Could not switch the model'),
        ...errorToast(err, t),
        key: 'chat-model-switch',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="chat-model-pill"
      data-testid="chat-model-line"
      data-source={override === null ? 'workspace_default' : 'override'}
    >
      <span className="chat-model-choice" data-disabled={disabled || undefined}>
        <Icon name="cpu" size="s" />
        <span className="chat-model-name" aria-hidden="true">
          {override === null ? t('工作区默认', 'Workspace default') : modelLabel(override, models)}
        </span>
        <Icon name="chevron-down" size="s" className="chat-model-chevron" />
        <Select
          aria-label={t(
            '切换模型（工作区允许的范围）',
            'Switch model (within the workspace allow-list)',
          )}
          value={override ?? WORKSPACE_DEFAULT}
          onChange={(event) => void choose(event.target.value)}
          disabled={disabled}
          // The name is cut with an ellipsis where the box is narrow; the whole of it is here.
          title={modelLabel(current.effective.model, models)}
          aria-describedby={disabledReason ? `${selectId}-why` : undefined}
          data-testid="chat-model-select"
        >
          <option value={WORKSPACE_DEFAULT}>
            {t('工作区默认', 'Workspace default')}
            {policyData?.defaultModel ? ` · ${modelLabel(policyData.defaultModel, models)}` : ''}
            {/* C-005 AT3: as the models below say it, whether the default takes images. */}
            {policyData?.defaultModel &&
            models.find((m) => m.id === policyData.defaultModel)?.vision === true
              ? ` · ${t('能看图', 'takes images')}`
              : ''}
          </option>
          {allowed.map((m) => (
            <ModelOption
              key={m.id}
              model={m}
              label={modelLabel(m.id, models)}
              selected={m.id === override}
            />
          ))}
          {overrideOutsideAllowList && override !== null ? (
            <option value={override} data-testid="chat-model-outside">
              {modelLabel(override, models)} {t('· 不在允许范围', 'not in the allow-list')}
            </option>
          ) : null}
        </Select>
      </span>
      {overrideOutsideAllowList ? (
        <span className="chip chip-s chip-warn" data-testid="chat-model-flag">
          {t('不在允许范围', 'Not in the allow-list')}
        </span>
      ) : null}
      {/* Audit P0-2: the provider of the model this chat runs when it is not known to work. Only
       *  for the workspace default — an override's option already carries the status (#530 P2:
       *  never twice); the reason and next step are ChatModelHealthNotice's, above the composer. */}
      {override === null ? <ModelHealthTag model={runningRow} testId="chat-model-health" /> : null}
      {/* Legacy 1143: a refusal that lasts is behind a "!"; a Turn under way ends by itself, and the
       *  line beside the box says to wait for it. */}
      {disabledReason && !turnRunning ? (
        <InfoTip topic={t('切换模型', 'Switch model')}>{disabledReason}</InfoTip>
      ) : null}
      {disabledReason ? (
        <span id={`${selectId}-why`} className="visually-hidden">
          {disabledReason}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The line above the composer when the model the next Turn runs is not known to work (console
 * audit #530 必修 3): the provider's status and why, and the next step for this member — switch
 * away from their own override, or ask whoever owns the workspace default and the provider.
 * Sending stays possible (health is the last test, not a live probe), but never silently.
 */
export function ChatModelHealthNotice({
  running,
  http,
}: {
  readonly running: RunningModelHealth | null;
  /** Whose role decides which of the two steps the reader takes themselves. */
  readonly http?: CapabilityCaller;
}) {
  const t = useT();
  const can = useRoleCan(http);
  if (!running || running.health.usability === 'ok') return null;
  const { health, provider, modelId } = running;
  const fails = health.usability === 'blocked';
  const status = t(
    `模型 ${modelId} 的供应商「${provider}」：${health.zh}（${health.detailZh}）。`,
    `Model ${modelId}, provider "${provider}": ${health.en} (${health.detailEn}).`,
  );
  // Legacy 1144: whoever holds the step is offered it; the others read who does.
  const providerStep = (
    <RouteLink
      href={hrefs.platformModelsProvider(provider)}
      className="link-inline"
      testId="chat-model-health-provider"
      refused={
        fails
          ? t('请平台管理员修复这个供应商', 'ask a platform administrator to fix the provider')
          : t('请平台管理员测试这个供应商', 'ask a platform administrator to test the provider')
      }
    >
      {fails ? t('修复这个供应商', 'fix the provider') : t('测试这个供应商', 'test the provider')}
    </RouteLink>
  );
  const defaultStep =
    can('set_agent_policy') === true ? (
      <RouteLink
        href={hrefs.modelsTab('agent')}
        className="link-inline"
        testId="chat-model-health-default"
      >
        {t('换工作区的默认模型', 'change the workspace’s default model')}
      </RouteLink>
    ) : (
      <span data-testid="chat-model-health-default">
        {t('请工作区所有者换默认模型', 'ask a workspace owner to change the default model')}
      </span>
    );
  let next: ReactNode;
  if (running.source === 'workspace_default') {
    next = (
      <>
        {fails
          ? t('发送会失败。要恢复：', 'Sending will fail. To get it working, ')
          : t('发送可能失败；要稳妥：', 'Sending may fail. To be safe, ')}
        {defaultStep}
        {t('，或', ', or ')}
        {providerStep}
        {t('。', '.')}
      </>
    );
  } else if (fails) {
    next = t(
      '这个模型现在调不通，发送会失败：在输入框左下角换一个模型，或选「工作区默认」。',
      'This model fails right now and sending will fail: pick another model in the message box, or choose Workspace default.',
    );
  } else if (running.anyWorking) {
    next = t(
      '发送可能失败；要稳妥，在输入框左下角换一个状态为可用的模型。',
      'Sending may fail; to be safe, pick a working model in the message box.',
    );
  } else {
    next = (
      <>
        {t(
          '发送可能失败；现在没有哪个模型确认可用：',
          'Sending may fail; no model is confirmed working right now: ',
        )}
        {providerStep}
        {t('。', '.')}
      </>
    );
  }
  return (
    <Notice tone="warn" testId="chat-model-health-notice">
      <span data-health={health.kind} data-source={running.source}>
        {status}
        {sentenceGap(t)}
        {next}
      </span>
    </Notice>
  );
}
