import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import type { AgentPolicy, SetAgentPolicyParams } from '../lib/agent-profile.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { describeError } from '../lib/errors.js';
import { shortId } from '../lib/format.js';
import type { GatekeeperListRow, ModelRow, SkillRow } from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { sameNameIds } from '../lib/same-name.js';
import {
  ModelHealthNote,
  ModelHealthTag,
  ModelOption,
  withModelHealthNote,
} from './kit/model-health.js';
import { FormCard, FormCardSection } from './kit/section.js';
import { announceReadinessChange } from './readiness/useExecutionReadiness.js';
import { Button } from './ui/Button.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input, Select, describedBy } from './ui/Field.js';

export interface AgentPolicyFormProps {
  readonly http: CapabilityCaller;
  readonly policy: AgentPolicy;
  readonly models: readonly ModelRow[];
  readonly skills: readonly SkillRow[];
  readonly gatekeepers: readonly GatekeeperListRow[];
  readonly onSaved: (policy: AgentPolicy) => void;
}

interface FormState {
  readonly allowedModels: readonly string[];
  /** `''` = not set (sent as `null`). */
  readonly defaultModel: string;
  readonly memberCanEditProfile: boolean;
  readonly maxPromptAddendumChars: string;
  readonly allowedSkills: readonly string[];
  readonly allowedGatekeepers: readonly string[];
  readonly allowMemberAutoApproveLow: boolean;
}

function initialState(policy: AgentPolicy): FormState {
  return {
    allowedModels: policy.allowedModels,
    defaultModel: policy.defaultModel ?? '',
    memberCanEditProfile: policy.memberCanEditProfile,
    maxPromptAddendumChars: String(policy.maxPromptAddendumChars),
    allowedSkills: policy.allowedSkills,
    allowedGatekeepers: policy.allowedGatekeepers,
    allowMemberAutoApproveLow: policy.allowMemberAutoApproveLow,
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function toggle(list: readonly string[], id: string): readonly string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

/**
 * S8 W4 (audit GM1 "'全不勾 = 不限制'是反向语义"): an allow-list here has only two domain states —
 * `[]` (unrestricted) or a non-empty explicit list — so unchecking the last box used to *loosen*
 * the policy, the opposite of what unchecking a box usually means. This wraps the same underlying
 * `[]`-means-unrestricted state behind an explicit "不限制" toggle (UI-only `restricted` state,
 * seeded from whether the incoming policy already had an explicit list) so loosening to
 * unrestricted is a deliberate flip, not an emergent side effect of deselecting everything; if a
 * reader still empties the list while `restricted` stays on, an inline note explains the
 * equivalence rather than silently reinterpreting it.
 */
function AllowListField({
  legend,
  options,
  selected,
  onChange,
  disabled,
  error,
  testId,
}: {
  readonly legend: string;
  readonly options: readonly {
    readonly id: string;
    readonly label: string;
    /** Shown after the label (a model's provider health). */
    readonly note?: ReactNode;
    /** Tells an option apart from a same-named one (a gate's short id) — masked per run. */
    readonly detail?: string;
  }[];
  readonly selected: readonly string[];
  readonly onChange: (next: readonly string[]) => void;
  readonly disabled: boolean;
  readonly error?: string;
  readonly testId: string;
}) {
  const t = useT();
  const [restricted, setRestricted] = useState(selected.length > 0);

  function setRestrictedMode(next: boolean): void {
    setRestricted(next);
    if (!next) {
      onChange([]);
    } else if (selected.length === 0) {
      // Seed with everything currently available — switching into restricted mode must not
      // silently change effective behavior at the moment of the toggle.
      onChange(options.map((option) => option.id));
    }
  }

  return (
    <fieldset className="field">
      <legend className="field-label">{legend}</legend>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={!restricted}
          onChange={(event) => setRestrictedMode(!event.target.checked)}
          disabled={disabled}
        />
        <span>{t('不限制（全部可用）', 'Unrestricted (everything available)')}</span>
      </label>
      {restricted ? (
        <div className="stack-s" data-testid={testId} style={{ paddingTop: 8 }}>
          {options.map((option) => (
            <div className="checkbox-with-note" key={option.id}>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={selected.includes(option.id)}
                  onChange={() => onChange(toggle(selected, option.id))}
                  disabled={disabled}
                />
                <span>{option.label}</span>
                {option.detail !== undefined ? (
                  <span className="mono text-3" title={option.id} data-volatile="">
                    {option.detail}
                  </span>
                ) : null}
              </label>
              {/* Beside the label, not in it: a status tag is a control of its own (it opens), and
                  the checkbox's name is the option. */}
              {option.note ?? null}
            </div>
          ))}
          {/* A read that failed or has not landed leaves no option to tick: what is chosen stays, and
           *  is said, rather than looking like nothing. */}
          {options.length === 0 && selected.length > 0 ? (
            <p className="field-hint">
              {t(
                `没读到可选项；已选的 ${selected.length} 项保持不变。`,
                `The options could not be read; the ${selected.length} already chosen stay as they are.`,
              )}
            </p>
          ) : null}
          {selected.length === 0 ? (
            <p className="field-hint">
              {t(
                '未勾选任何项等价于"不限制"。',
                'Selecting nothing here has the same effect as "unrestricted".',
              )}
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function fieldForPolicyError(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (lower.includes('maxpromptaddendumchars')) return 'maxPromptAddendumChars';
  if (lower.includes('defaultmodel')) return 'defaultModel';
  if (lower.includes('membercaneditprofile')) return 'memberCanEditProfile';
  if (lower.includes('allowmemberautoapprovelow')) return 'allowMemberAutoApproveLow';
  if (lower.includes('gatekeeper')) return 'allowedGatekeepers';
  if (lower.includes('skill')) return 'allowedSkills';
  if (lower.includes('model')) return 'allowedModels';
  return undefined;
}

/**
 * components/AgentPolicyForm: the owner-only AgentPolicy editor on 模型与配额 Models & Quotas
 * (`/govern/models`, S3.13 deliverable 2) — the workspace-wide ceiling every `/me/agent`
 * AgentProfile is narrowed against. Every allow-list (`allowedModels`/`allowedSkills`/
 * `allowedGatekeepers`) is a plain checklist with **no** "inherit" affordance (unlike
 * `AgentProfileForm`'s checklists) — `AgentPolicy` has no parent to inherit from; an empty list
 * here means "unrestricted", not "unset", so it is sent as `[]` verbatim rather than mapped to a
 * sentinel.
 */
export function AgentPolicyForm({
  http,
  policy,
  models,
  skills,
  gatekeepers,
  onSaved,
}: AgentPolicyFormProps) {
  const t = useT();
  const [state, setState] = useState<FormState>(() => initialState(policy));
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [submitError, setSubmitError] = useState<unknown | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Every control is disabled while it saves, and a browser drops the focus of a disabled one to
  // <body>: once the answer is in, 「保存」 takes it back, unless the person has moved on.
  const saveRef = useRef<HTMLButtonElement>(null);
  const wasSubmitting = useRef(false);
  useEffect(() => {
    if (wasSubmitting.current && !submitting) {
      const focused = document.activeElement;
      if (focused === null || focused === document.body) saveRef.current?.focus();
    }
    wasSubmitting.current = submitting;
  }, [submitting]);

  const publishedSkills = skills.filter((s) => s.status === 'published');
  const gateSame = sameNameIds(
    gatekeepers,
    (g) => g.id,
    (g) => g.name,
  );

  const restrictedModels = state.allowedModels.length > 0;
  const defaultModelOptions = restrictedModels ? state.allowedModels : models.map((m) => m.id);
  // Audit P0-1: the select shows exactly what is stored. "Not set" is a real option while the
  // model list is unrestricted (the kernel allows `null` then); with an explicit allow-list the
  // kernel requires a default inside it (`modelPolicyViolation`), so a default that is unset or
  // was just un-ticked shows as "请选择" and blocks the save with a field error — it is never
  // replaced by the first option, on screen or on submit. A stored default the catalog no longer
  // lists stays visible as its own option rather than silently becoming another model.
  // The one exception is derivable, not a guess: when the allow-list leaves a single model, that
  // model is the only valid default, and the select shows it.
  const defaultModelValue =
    state.defaultModel === '' || defaultModelOptions.includes(state.defaultModel)
      ? restrictedModels && state.defaultModel === '' && defaultModelOptions.length === 1
        ? (defaultModelOptions[0] as string)
        : state.defaultModel
      : restrictedModels
        ? defaultModelOptions.length === 1
          ? (defaultModelOptions[0] as string)
          : ''
        : state.defaultModel;
  const defaultModelMissing = restrictedModels && defaultModelValue === '';
  const [noChanges, setNoChanges] = useState(false);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setState((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    setFieldErrors({});
    setSubmitError(null);
    setNoChanges(false);

    const maxChars = Number(state.maxPromptAddendumChars);
    if (!Number.isInteger(maxChars) || maxChars <= 0) {
      setFieldErrors({
        maxPromptAddendumChars: t('请输入大于 0 的整数', 'Enter a whole number above 0.'),
      });
      return;
    }

    // The kernel's `modelPolicyViolation` refuses a non-empty allow-list without a default
    // inside it; say so on the field instead of picking one on the owner's behalf.
    if (defaultModelMissing) {
      setFieldErrors({
        defaultModel: t(
          '限定了可选模型时必须从中选一个默认模型',
          'With a restricted model list, pick a default from it.',
        ),
      });
      return;
    }

    // `set_agent_policy` is a partial update: send only what the owner changed, so saving one
    // toggle never rewrites a field the form merely displayed.
    const original = initialState(policy);
    const params: {
      -readonly [K in keyof SetAgentPolicyParams]: SetAgentPolicyParams[K];
    } = {};
    if (!sameList(state.allowedModels, original.allowedModels))
      params.allowedModels = state.allowedModels;
    if (defaultModelValue !== original.defaultModel)
      params.defaultModel = defaultModelValue === '' ? null : defaultModelValue;
    if (state.memberCanEditProfile !== original.memberCanEditProfile)
      params.memberCanEditProfile = state.memberCanEditProfile;
    if (maxChars !== policy.maxPromptAddendumChars) params.maxPromptAddendumChars = maxChars;
    if (!sameList(state.allowedSkills, original.allowedSkills))
      params.allowedSkills = state.allowedSkills;
    if (!sameList(state.allowedGatekeepers, original.allowedGatekeepers))
      params.allowedGatekeepers = state.allowedGatekeepers;
    if (state.allowMemberAutoApproveLow !== original.allowMemberAutoApproveLow)
      params.allowMemberAutoApproveLow = state.allowMemberAutoApproveLow;
    if (Object.keys(params).length === 0) {
      setNoChanges(true);
      return;
    }

    setSubmitting(true);
    try {
      const saved = await http.call<AgentPolicy>('set_agent_policy', params);
      announceReadinessChange(http);
      onSaved(saved);
    } catch (err) {
      const described = describeError(err);
      const field =
        described.code === 'invalid_params' ? fieldForPolicyError(described.message) : undefined;
      // P1-1: the field says where, in the viewer's language; the banner below carries the
      // kernel's own text under 「技术细节」.
      if (field) {
        setFieldErrors({
          [field]: t(
            '这一项没有通过校验，原因见下方「技术细节」。',
            'This field did not pass validation; see the technical details below.',
          ),
        });
      }
      setSubmitError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate data-testid="agent-policy-form">
      <FormCard>
        <FormCardSection
          title={t('模型', 'Models')}
          description={t(
            '成员的智能体只能用这里允许的模型；没选过的人用默认模型。',
            'A member’s agent may use only the models allowed here; whoever has not chosen one uses the default.',
          )}
        >
          <Field
            id="ap-default-model"
            label={t('默认模型', 'Default model')}
            error={fieldErrors.defaultModel}
          >
            <Select
              id="ap-default-model"
              value={defaultModelValue}
              onChange={(event) => update('defaultModel', event.target.value)}
              disabled={submitting}
              invalid={!!fieldErrors.defaultModel}
              aria-describedby={withModelHealthNote(
                describedBy('ap-default-model', false, !!fieldErrors.defaultModel),
                'ap-default-model-health',
                models.filter((m) => defaultModelOptions.includes(m.id)),
                defaultModelValue,
              )}
              data-testid="agent-policy-default-model"
            >
              {restrictedModels ? (
                <option value="" disabled>
                  {t('请选择默认模型', 'Choose a default model')}
                </option>
              ) : (
                <option value="">
                  {t(
                    '不设置（使用入口 Worker 的模型或运行时默认）',
                    "Not set (the entry Worker's model or the runtime default)",
                  )}
                </option>
              )}
              {defaultModelValue !== '' && !defaultModelOptions.includes(defaultModelValue) ? (
                <option value={defaultModelValue}>
                  {t(
                    `${defaultModelValue}（目录中已没有）`,
                    `${defaultModelValue} (no longer listed)`,
                  )}
                </option>
              ) : null}
              {defaultModelOptions.map((id) => (
                <ModelOption
                  key={id}
                  model={models.find((m) => m.id === id) ?? { id, provider: '' }}
                  selected={id === defaultModelValue}
                />
              ))}
            </Select>
            <ModelHealthNote
              models={models.filter((m) => defaultModelOptions.includes(m.id))}
              selectedId={defaultModelValue}
              canFix={false}
              testId="agent-policy-default-model-health"
              id="ap-default-model-health"
            />
          </Field>
          <AllowListField
            legend={t('可选模型', 'Allowed models')}
            options={models.map((m) => ({
              id: m.id,
              label: m.id,
              note: <ModelHealthTag model={m} />,
            }))}
            selected={state.allowedModels}
            onChange={(next) => update('allowedModels', next)}
            disabled={submitting}
            error={fieldErrors.allowedModels}
            testId="agent-policy-allowed-models"
          />
        </FormCardSection>

        <FormCardSection title={t('成员能改什么', 'What members may change')}>
          <div className="checkbox-block">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={state.memberCanEditProfile}
                onChange={(event) => update('memberCanEditProfile', event.target.checked)}
                disabled={submitting}
                aria-describedby="ap-member-edit-hint"
              />
              <span>
                {t('成员可以改自己的智能体配置', 'Members may edit their own agent profile')}
              </span>
            </label>
            <p className="checkbox-hint" id="ap-member-edit-hint">
              {t(
                '关掉后，成员在「我的智能体」里只能看，不能改。',
                'While off, members can look at My Agent but not change it.',
              )}
            </p>
          </div>
          <div className="checkbox-block">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={state.allowMemberAutoApproveLow}
                onChange={(event) => update('allowMemberAutoApproveLow', event.target.checked)}
                disabled={submitting}
                aria-describedby="ap-auto-low-hint"
              />
              <span>{t('低影响动作可以自动批准', 'Low-impact actions may be auto-approved')}</span>
            </label>
            {/* R-21 / D-16: an enforced narrowing — the runtime reads exactly this. */}
            <p
              className="checkbox-hint"
              id="ap-auto-low-hint"
              data-testid="agent-policy-auto-approve-low-hint"
            >
              {t(
                '关闭后强制生效：工作区内所有人发起的低影响动作都要人工审批，个人的「我的智能体」设置不能改回。开启时，每个人仍可在「我的智能体」里为自己关闭。',
                'Off is enforced: every low-impact action anyone in this workspace requests needs human approval, and no personal My Agent setting can turn it back on. While on, each person can still turn it off for themselves on My Agent.',
              )}
            </p>
          </div>
          <Field
            id="ap-max-prompt-chars"
            label={t(
              '给智能体的附加说明，最长多少字',
              'Extra instructions to an agent, most characters',
            )}
            error={fieldErrors.maxPromptAddendumChars}
          >
            <Input
              id="ap-max-prompt-chars"
              type="number"
              min={1}
              value={state.maxPromptAddendumChars}
              onChange={(event) => update('maxPromptAddendumChars', event.target.value)}
              disabled={submitting}
              invalid={!!fieldErrors.maxPromptAddendumChars}
              aria-describedby={describedBy(
                'ap-max-prompt-chars',
                false,
                !!fieldErrors.maxPromptAddendumChars,
              )}
            />
          </Field>
        </FormCardSection>

        <FormCardSection
          title={t('能用的 Skill 和系统', 'Skills and systems on offer')}
          description={t(
            '只收窄，不授权：系统能不能用，还要看「系统与授权」里给没给。',
            'This only narrows: whether someone may use a system is still decided under Systems & access.',
          )}
        >
          <AllowListField
            legend={t('可选 Skill', 'Allowed Skills')}
            options={publishedSkills.map((s) => ({ id: s.id, label: s.name }))}
            selected={state.allowedSkills}
            onChange={(next) => update('allowedSkills', next)}
            disabled={submitting}
            error={fieldErrors.allowedSkills}
            testId="agent-policy-allowed-skills"
          />
          <AllowListField
            legend={t('可选系统', 'Allowed systems')}
            options={gatekeepers.map((g) => ({
              id: g.id,
              label: g.name,
              ...(gateSame.has(g.id) ? { detail: shortId(g.id) } : {}),
            }))}
            selected={state.allowedGatekeepers}
            onChange={(next) => update('allowedGatekeepers', next)}
            disabled={submitting}
            error={fieldErrors.allowedGatekeepers}
            testId="agent-policy-allowed-gatekeepers"
          />
        </FormCardSection>

        <div className="agent-policy-foot">
          {submitError !== null ? (
            <ErrorBanner
              error={submitError}
              title={t('无法保存智能体策略', 'Could not save the agent policy')}
            />
          ) : null}
          {noChanges ? (
            <output className="field-hint" data-testid="agent-policy-no-changes">
              {t('没有改动，无需保存。', 'Nothing changed, so nothing was saved.')}
            </output>
          ) : null}
          <div className="agent-policy-foot-row">
            <p className="field-hint">
              {t(
                '保存后立即对所有成员的智能体生效，并记入审计；个人配置只能在此范围内再收窄。',
                'Saving takes effect at once for every member’s agent and is audited; a personal profile can only narrow further within it.',
              )}
            </p>
            <Button ref={saveRef} type="submit" variant="primary" loading={submitting}>
              {t('保存', 'Save')}
            </Button>
          </div>
        </div>
      </FormCard>
    </form>
  );
}
