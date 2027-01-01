import {
  type CapabilityGrantWire,
  DISPLAY_NAME_MAX_LENGTH,
  ROLE_VALUES,
  type Role,
} from '@nexttime/shared';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useCapabilityList } from '../hooks/useCapability.js';
import { useFocusWhenLost } from '../hooks/useFocusWhenLost.js';
import type { CapabilityCaller } from '../lib/clients.js';
import {
  type CreatePrincipalResult,
  type GatekeeperListRow,
  gateGrantMakesApprover,
  ownerCredentialConfirmCopy,
} from '../lib/governance.js';
import { type Translate, useT } from '../lib/i18n.js';
import { RESERVED_PRINCIPAL_DISPLAY_NAME, roleDescription, roleLabel } from '../lib/labels.js';
import { nameOverflow, nameTooLongText } from '../lib/name-input.js';
import { sameNameIds, withSameNameId } from '../lib/same-name.js';
import { Button } from './kit/button.js';
import { Confirm } from './kit/confirm.js';
import { CopyButton } from './kit/copy-button.js';
import { useGuardedClose } from './kit/discard-guard.js';
import { ErrorBanner } from './kit/error-banner.js';
import { Field, describedBy } from './kit/field.js';
import { Notice } from './kit/notice.js';
import { Select } from './kit/select.js';
import { StillNeeded } from './kit/still-needed.js';
import { announceReadinessChange } from './readiness/useExecutionReadiness.js';

export interface CreatePrincipalFormProps {
  readonly http: CapabilityCaller;
  /** Called once the reader has acknowledged the one-time key and the drawer should close. */
  readonly onDone: (principal: CreatePrincipalResult['principal']) => void;
  readonly onCancel: () => void;
  /** The account exists (its key is on screen): the list has one more, however the drawer closes. */
  readonly onCreated?: (principal: CreatePrincipalResult['principal']) => void;
  /** Its systems are being granted: the drawer must stay, or a refused grant is never seen. */
  readonly onGranting?: (granting: boolean) => void;
}

/**
 * components/CreatePrincipalForm (console redesign P3-4 part B, on `components/kit/*` only):
 * `create_principal{role, displayName}` (S3.11; relabelled in P-A1) — always a `kind: 'service'`
 * principal: an automation credential for scripts and acceptance harnesses, never a person.
 * People join a workspace through `add_member` (`AddMemberForm`) / `add_membership`, which mint
 * no key at all (design doc §5, and `create_principal`'s own capability description).
 *
 * Three steps (console redesign batch 9a, design round 4 page 6 §04): name and role → the systems
 * it may use (may be left empty) → the returned API key, shown exactly once
 * (`docs/development-tasks.md` §S3.11: "API key 只显示一次"). Nothing is created before the second
 * step is submitted; then the account is created first and the key shown at once, and the systems
 * are granted under it one by one (`grant_capability`), so a grant that is refused never costs the
 * reader the key: it says which system, and offers to try again. The key never touches
 * `lib/session.ts`/`sessionStorage` and is dropped from this component's own state the moment the
 * drawer closes (mirrors `CompleteConnectionForm`'s credential-clearing discipline for the
 * shared-credential field).
 *
 * R-06 (review 2026-10-02, D-05): an owner-role credential is allowed, but submitting one goes
 * through `kit/confirm tier="irreversible"` first (retype the display name + acknowledge), which
 * spells out what an owner-level key can do; the call only runs from that confirm, so cancelling
 * creates nothing. Every other role submits straight away, as before.
 */
export function CreatePrincipalForm({
  http,
  onDone,
  onCancel,
  onCreated,
  onGranting,
}: CreatePrincipalFormProps) {
  // Legacy 497: in a drawer whose form was edited, 取消 asks before discarding it.
  const guardedClose = useGuardedClose();
  const t = useT();
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // and its banner, above the pinned action row, below the fold — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(error);
  const [created, setCreated] = useState<CreatePrincipalResult | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmingOwner, setConfirmingOwner] = useState(false);
  const [step, setStep] = useState<'account' | 'systems'>('account');
  const stepRef = useRef<HTMLDivElement>(null);
  // The button that moved on is gone with its step: focus goes to the new step's first control.
  const seenStep = useRef(step);
  useEffect(() => {
    if (seenStep.current === step) return;
    seenStep.current = step;
    const first = [...(stepRef.current?.querySelectorAll<HTMLElement>('input, select') ?? [])].find(
      (field) => field.closest('[hidden]') === null,
    );
    (first ?? stepRef.current)?.focus();
  }, [step]);
  const gatekeepers = useCapabilityList<GatekeeperListRow>(
    http,
    'list_gatekeepers',
    {},
    { autoLoadAll: true, enabled: step === 'systems' },
  );
  // C-011: a disconnected system takes no grant until it is reconnected.
  const systems =
    gatekeepers.state.status === 'ready'
      ? gatekeepers.state.data.items.filter((row) => row.detached !== true)
      : [];
  const same = sameNameIds(
    systems,
    (row) => row.id,
    (row) => row.name,
  );
  /** The systems picked are still being granted: leaving now would hide one that is refused. */
  const [submittingGrants, setSubmittingGrants] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const ownerCopy = ownerCredentialConfirmCopy(t);
  // Legacy 362: say so while typing instead of after a refused submit.
  const reservedName = RESERVED_PRINCIPAL_DISPLAY_NAME.test(displayName.trim());
  const displayNameOver = nameOverflow(displayName, DISPLAY_NAME_MAX_LENGTH);
  const nameInvalid = reservedName || displayNameOver > 0;

  async function createPrincipal(trimmed: string): Promise<void> {
    const result = await http.call<CreatePrincipalResult>('create_principal', {
      role,
      displayName: trimmed,
    });
    setCreated(result);
    onCreated?.(result.principal);
  }

  function toggleSystem(id: string): void {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = displayName.trim();
    if (!trimmed || nameInvalid || submitting) return;
    if (step === 'account') {
      setStep('systems');
      return;
    }
    if (role === 'owner') {
      setError(null);
      setConfirmingOwner(true);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await createPrincipal(trimmed);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  if (created) {
    return (
      <div className="stack" data-testid="create-principal-key" data-shown-once="">
        <Steps current="key" />
        <Notice tone="warn">
          {t(
            '这个 API key 只显示一次：现在复制并交给这个凭证的持有者，控制台不会再显示。',
            'This API key is shown once. Copy it now and hand it to whoever will use it — the console never displays it again.',
          )}
        </Notice>
        <div className="code-block row" style={{ justifyContent: 'space-between' }}>
          <span className="mono" data-testid="created-api-key">
            {created.apiKey}
          </span>
          <CopyButton value={created.apiKey} label={t('API key', 'API key')} />
        </div>
        {chosen.size > 0 ? (
          <GrantSystems
            http={http}
            principalId={created.principal.id}
            onRunning={(running) => {
              setSubmittingGrants(running);
              onGranting?.(running);
            }}
            systems={systems
              .filter((row) => chosen.has(row.id))
              .map((row) => ({ id: row.id, name: withSameNameId(row.name, row.id, same) }))}
          />
        ) : null}
        <div className="row overlay-actions" style={{ justifyContent: 'flex-end' }}>
          {/* ux-lint-allow-disabled: already acknowledged — the key is no longer shown. */}
          <Button
            variant="primary"
            aria-busy={submittingGrants || undefined}
            aria-disabled={submittingGrants || undefined}
            onClick={() => {
              if (submittingGrants) return;
              setAcknowledged(true);
              onDone(created.principal);
            }}
            disabled={acknowledged}
          >
            {t('我已复制', "I've copied it — Done")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
      data-testid="create-principal-form"
    >
      <Steps current={step} />
      <div className="stack" ref={stepRef} tabIndex={-1}>
        {/* Kept in the page behind the second step: what it holds is still unsaved, so the drawer
         *  asks before it closes (`kit/discard-guard` counts the fields that are there). */}
        <div hidden={step !== 'account'}>
          <div className="stack">
            <Field
              id="cp-name"
              label={t('显示名', 'Display name')}
              required
              error={
                reservedName
                  ? t(
                      '前后各带两个下划线的显示名留给平台内部的身份，换一个名字。',
                      'Names with two underscores at each end are reserved for the platform’s internal identities; choose another.',
                    )
                  : nameTooLongText(displayNameOver, DISPLAY_NAME_MAX_LENGTH, t)
              }
            >
              <input
                id="cp-name"
                className="input"
                value={displayName}
                aria-invalid={nameInvalid || undefined}
                aria-describedby={describedBy('cp-name', false, nameInvalid)}
                onChange={(event) => setDisplayName(event.target.value)}
                disabled={submitting}
              />
            </Field>

            <Field
              id="cp-role"
              label={t('角色', 'Role')}
              required
              hint={`${roleDescription(role, t) ?? ''}${t('之后可在成员行里修改。', " Can be changed later from the member's row.")}`}
            >
              <Select
                id="cp-role"
                aria-label={t('角色', 'Role')}
                className="select-fit"
                value={role}
                onChange={(event) => setRole(event.target.value as Role)}
                disabled={submitting}
              >
                {ROLE_VALUES.map((value) => (
                  <option key={value} value={value}>
                    {roleLabel(value, t)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </div>
        {step === 'systems' ? (
          <>
            <Field
              id="cp-systems"
              label={t('能用哪些系统', 'Systems it may use')}
              hint={systemsHint(role, t)}
            >
              <div className="stack-s" id="cp-systems" data-testid="create-principal-systems">
                {gatekeepers.state.status === 'loading' ? (
                  <p className="text-3 text-small">{t('正在读取系统…', 'Loading systems…')}</p>
                ) : gatekeepers.state.status === 'error' ? (
                  <ErrorBanner
                    error={gatekeepers.state.error}
                    title={t(
                      '读不到系统列表，可以先创建，以后再授权',
                      'Could not load the systems; you can create the account now and grant later',
                    )}
                    onRetry={() => void gatekeepers.reload()}
                  />
                ) : systems.length === 0 ? (
                  <p className="text-3 text-small">
                    {t(
                      '这个工作区还没有接入系统。',
                      'No system is connected to this workspace yet.',
                    )}
                  </p>
                ) : (
                  systems.map((row) => (
                    <label className="checkbox" key={row.id}>
                      <input
                        type="checkbox"
                        checked={chosen.has(row.id)}
                        onChange={() => toggleSystem(row.id)}
                        disabled={submitting}
                      />
                      <span>{withSameNameId(row.name, row.id, same)}</span>
                    </label>
                  ))
                )}
              </div>
            </Field>
            {chosen.size > 0 && gateGrantMakesApprover(role) ? (
              <Notice tone="warn">
                {t(
                  `角色是${roleLabel(role, t)}：授权的同时，它也能审批这些系统上允许自动批准的动作。`,
                  `With the ${roleLabel(role, t)} role, a grant also lets it approve the actions on these systems that may be approved automatically.`,
                )}
              </Notice>
            ) : null}
          </>
        ) : null}
      </div>

      {error !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={error}
            title={t('无法创建', 'Could not create this service credential')}
          />
        </div>
      ) : null}

      <div className="row overlay-actions" style={{ justifyContent: 'flex-end' }}>
        <StillNeeded
          items={
            !displayName.trim()
              ? [t('填写显示名', 'enter a display name')]
              : reservedName
                ? [
                    t(
                      '换一个不是前后双下划线的显示名',
                      'a display name without two underscores at each end',
                    ),
                  ]
                : displayNameOver > 0
                  ? [t('缩短显示名', 'shorten the display name')]
                  : []
          }
          hidden={submitting}
          testId="create-principal-missing"
        />
        {step === 'account' ? (
          <Button variant="ghost" onClick={() => guardedClose(onCancel)}>
            {t('取消', 'Cancel')}
          </Button>
        ) : (
          <Button variant="ghost" onClick={() => setStep('account')} disabled={submitting}>
            {t('上一步', 'Back')}
          </Button>
        )}
        <Confirm
          tier="irreversible"
          open={confirmingOwner}
          onOpenChange={setConfirmingOwner}
          anchor={
            <Button
              type="submit"
              variant="primary"
              aria-busy={submitting}
              disabled={!displayName.trim() || nameInvalid}
            >
              {step === 'account' ? t('下一步', 'Next') : t('创建', 'Create')}
            </Button>
          }
          title={t('创建所有者级服务凭证', 'Create an owner-level service credential')}
          description={ownerCopy.description}
          target={displayName.trim()}
          impact={ownerCopy.impact}
          confirmLabel={t('创建', 'Create')}
          onConfirm={() => createPrincipal(displayName.trim())}
          testId="create-principal-owner-confirm"
        />
      </div>
    </form>
  );
}

/** What a grant changes for the role picked: nothing for an auditor (D-07, uses no system at all),
 *  and not everything for an owner (a task they start themselves is not held to the grants). */
function systemsHint(role: Role, t: Translate): string {
  if (role === 'auditor') {
    return t(
      '审计员不能用任何系统，授权了也不行；改成别的角色后，授权才起作用。',
      'An auditor uses no system, granted or not; a grant takes effect only with another role.',
    );
  }
  const later = t(
    '可以不选，以后在「系统与授权」里再授权。',
    ' You may pick none and grant later under Systems & access.',
  );
  return role === 'owner'
    ? `${t(
        '所有者直接启动的任务不看授权；通过智能体执行动作的才授权。',
        'Tasks an owner starts directly need no grant; grant a system an agent must act on.',
      )}${later}`
    : `${t(
        '不授权也能用已接入系统的只读动作；要执行动作的才授权。',
        'Reads of connected systems need no grant; grant a system it must act on.',
      )}${later}`;
}

type Step = 'account' | 'systems' | 'key';

function Steps({ current }: { readonly current: Step }) {
  const t = useT();
  const steps: readonly { readonly step: Step; readonly label: string }[] = [
    { step: 'account', label: t('显示名与角色', 'Display name and role') },
    { step: 'systems', label: t('授权', 'Grants') },
    { step: 'key', label: t('API key', 'API key') },
  ];
  return (
    <ol className="wizard-steps" aria-label={t('新建服务账号的步骤', 'Steps')}>
      {steps.map((entry, index) => (
        <li
          key={entry.step}
          className={`wizard-step${entry.step === current ? ' wizard-step-active' : ''}`}
          aria-current={entry.step === current ? 'step' : undefined}
        >
          {index + 1} · {entry.label}
        </li>
      ))}
    </ol>
  );
}

/** Grants the new account its systems, one call each, as soon as its key is on screen. */
function GrantSystems({
  http,
  principalId,
  onRunning,
  systems,
}: {
  readonly http: CapabilityCaller;
  readonly principalId: string;
  readonly onRunning: (running: boolean) => void;
  readonly systems: readonly { readonly id: string; readonly name: string }[];
}) {
  const t = useT();
  const [granted, setGranted] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<{ readonly name: string; readonly error: unknown } | null>(
    null,
  );
  const [running, setRunning] = useState(true);
  const done = useRef(new Set<string>());

  async function run(): Promise<void> {
    setRunning(true);
    onRunning(true);
    setFailure(null);
    let failed: { readonly name: string; readonly error: unknown } | null = null;
    for (const system of systems) {
      if (done.current.has(system.id)) continue;
      try {
        await http.call<CapabilityGrantWire>('grant_capability', {
          principalId,
          resourceType: 'gatekeeper',
          resourceId: system.id,
        });
        done.current.add(system.id);
        setGranted(new Set(done.current));
      } catch (error) {
        failed ??= { name: system.name, error };
      }
    }
    if (done.current.size > 0) announceReadinessChange(http);
    setFailure(failed);
    setRunning(false);
    onRunning(false);
  }
  const start = useRef(run);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start.current();
  }, []);

  return (
    <div className="stack-s" data-testid="create-principal-grants">
      <p className="text-small" aria-live="polite">
        {running
          ? t(
              `正在授权 ${granted.size}/${systems.length} 个系统，完成后才能关闭…`,
              `Granting ${granted.size} of ${systems.length} systems; this can be closed once done…`,
            )
          : granted.size === systems.length
            ? t(
                `已授权：${systems.map((system) => system.name).join('、')}`,
                `Granted: ${systems.map((system) => system.name).join(', ')}`,
              )
            : t(
                `授权了 ${granted.size} 个，还有没授权的：${systems
                  .filter((system) => !granted.has(system.id))
                  .map((system) => system.name)
                  .join('、')}`,
                `Granted ${granted.size}; not granted: ${systems
                  .filter((system) => !granted.has(system.id))
                  .map((system) => system.name)
                  .join(', ')}`,
              )}
      </p>
      {failure !== null ? (
        <ErrorBanner
          error={failure.error}
          title={t(`没能授权「${failure.name}」`, `Could not grant “${failure.name}”`)}
          onRetry={() => void run()}
          testId="create-principal-grant-error"
        />
      ) : null}
    </div>
  );
}
