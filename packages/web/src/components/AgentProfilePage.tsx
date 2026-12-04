import type { GateHealthWire } from '@nexttime/shared';
import { Fragment, useMemo, useState } from 'react';
import { invalidateCapability, useCapability, useCapabilityList } from '../hooks/useCapability.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../hooks/useWorkspaceIdentity.js';
import type { AgentPolicy, AgentProfile } from '../lib/agent-profile.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import type { ModelRow, PrincipalRow, SkillRow } from '../lib/governance.js';
import { type Translate, useT } from '../lib/i18n.js';
import { breadcrumbFor } from '../lib/nav.js';
import { hrefs } from '../lib/router.js';
import { sameNameIds, withSameNameId } from '../lib/same-name.js';
import { type WorkerDefinitionSummary, distinctDefinitionName } from '../lib/tasks.js';
import { AgentProfileForm, GateHealthChip, gateHealthMark } from './AgentProfileForm.js';
import { useGatekeeperDirectory } from './approvals/useDirectoryNames.js';
import { Button } from './kit/button.js';
import { EmptyState } from './kit/empty-state.js';
import { ErrorBanner } from './kit/error-banner.js';
import { Field } from './kit/field.js';
import { KeyValue } from './kit/key-value.js';
import { ModelHealthTag } from './kit/model-health.js';
import { Notice } from './kit/notice.js';
import { PageHeader } from './kit/page-header.js';
import { RefChip } from './kit/ref-chip.js';
import { DashboardCard } from './kit/section.js';
import { Select } from './kit/select.js';
import { SkeletonRows } from './kit/skeleton.js';
import { StatusChip } from './kit/status-chip.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not
// `kit/toast`'s own, separate context), so switching this one import would silently make
// `toast.push(...)` below a no-op. Not this lane's scope (App shell wiring).
import { WorkspaceContext, useWorkspaceName } from './settings/WorkspaceContext.js';
import { useToast } from './ui/Toast.js';

export interface AgentProfilePageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/AgentProfilePage: 我的智能体 My Agent (`/me/agent`, S3.13) — per-user model, Skills,
 * connected systems, Worker definitions, prompt addendum, and low-risk auto-approve, all a
 * subset-only projection of the caller's own Grants and the workspace's AgentPolicy (never wider —
 * §S3.13 "Profile 是 Grant 的子集投影，永不扩权"). `get_agent_profile` / `set_agent_profile` /
 * `get_agent_policy` shipped with the S3.13 kernel half; B6 (console-completion-plan §2) removed
 * the "该能力尚未上线" branches this page carried through the parallel rollout, so a `not_found`
 * renders as an ordinary error banner (for the owner's principal picker it genuinely means "no
 * such principal").
 *
 * An owner may switch the target principal via a dropdown seeded from `list_principals`.
 *
 * S8 W1-C (#243) made `list_skills` / `list_worker_definitions` / `list_principals` keyset-
 * paginated. Every one of them backs a checklist or a picker on this page (never a browsable list
 * of its own) — `{ autoLoadAll: true }` walks every page up front so a workspace with more than
 * the default 100 rows still offers all of them, instead of a checklist silently missing some.
 *
 * Console redesign P3-3 (V4): two columns at ≥1280px — form sections (`AgentProfileForm`, each its
 * own `DashboardCard`) left, a sticky "当前生效" summary (`EffectivePanel`, also a `DashboardCard`,
 * over `kit/key-value`) right; one column below 1280px (`.agent-profile-layout`,
 * `styles/pages.css`).
 */
export function AgentProfilePage({ http }: AgentProfilePageProps) {
  const t = useT();
  const toast = useToast();
  const { role } = useWorkspaceIdentity(http);
  const can = useRoleCan(http);
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string | undefined>(undefined);
  // Console redesign batch 2 (design review P2-7): an agent is a workspace's — the header says whose.
  const workspaceName = useWorkspaceName(http);

  const models = useCapabilityList<ModelRow>(http, 'list_models');
  const skills = useCapabilityList<SkillRow>(http, 'list_skills', {}, { autoLoadAll: true });
  // G7 (closing wave C6): the shared name/row directory — was its own
  // `useCapabilityList<GatekeeperListRow>(http, 'list_gatekeepers')` (see `useDirectoryNames.tsx`'s
  // own doc comment on why this is one of the seven call sites it consolidates).
  const gatekeepers = useGatekeeperDirectory(http);
  // S8 W4 (audit M1 "把入口定义当 Worker 展示"): `kind: 'worker'` excludes the workspace's own
  // `kind: 'entry'` definition — `enabledWorkerDefinitions` narrows which Workers a principal may
  // `invoke_worker`, never the entry definition itself, and an entry row typically has no
  // `definition.name` (it is not authored through the catalog's name field), so an unfiltered read
  // showed it in this checklist as a bare, unlabelled id.
  const workerDefinitions = useCapabilityList<WorkerDefinitionSummary>(
    http,
    'list_worker_definitions',
    { kind: 'worker' },
    { autoLoadAll: true },
  );
  // Only the owner's picker needs the roster — no other role is asked for it (#541 review M3:
  // operator may read it, builder / member / auditor may not, and none of them gets the picker).
  const principals = useCapabilityList<PrincipalRow>(
    http,
    'list_principals',
    {},
    { autoLoadAll: true, enabled: can('list_principals') === true && role.role === 'owner' },
  );
  const policy = useCapability<AgentPolicy>(http, 'get_agent_policy');
  // The form reads the profile without the gates' health, so it renders at once (the chat
  // header's model switcher reads the same key, so opening a chat probes no gate).
  const profileParams = selectedPrincipalId ? { principalId: selectedPrincipalId } : undefined;
  const profile = useCapability<AgentProfile>(http, 'get_agent_profile', profileParams);
  // Legacy 200 / 812 / 816: a gate that is offline must not look usable. This page alone also asks
  // for each offered gate's health (`includeGateHealth`: a platform gate's stored health, a
  // self-connected gate probed live, up to ~3s) — as a second read beside the first, so a slow
  // probe only delays the health tags, never the form (legacy 816).
  const healthRead = useCapability<AgentProfile>(http, 'get_agent_profile', {
    ...profileParams,
    includeGateHealth: true,
  });
  const gateHealth = useMemo(() => {
    const map = new Map<string, GateHealthWire>();
    if (healthRead.state.status === 'ready') {
      for (const gate of healthRead.state.data.availableGatekeepers) {
        if (gate.health !== undefined) map.set(gate.gatekeeperId, gate.health);
      }
    }
    return map;
  }, [healthRead.state]);

  // B3 (§5.8 "id → 名称"): the effective panel's ids resolve against the lists this page already
  // loads for the form — the same rows, no extra read (a `kit/ref-chip` self-resolve would add a
  // `resolve_refs` round trip for data already in hand).
  const skillNames = nameMap(
    skills.state.status === 'ready' ? skills.state.data.items : undefined,
    (s) => s.name,
  );
  const gatekeeperNames = gatekeepers.names;
  const workerDefinitionRows =
    workerDefinitions.state.status === 'ready' ? workerDefinitions.state.data.items : undefined;
  // Same-name definitions carry their short id here too, as in the checklist (#554 acceptance P2).
  const workerDefinitionNames = nameMap(workerDefinitionRows, (w) =>
    distinctDefinitionName(workerDefinitionRows, w.id, w.version),
  );

  // Only an owner may read another member's agent (get_agent_profile); offering the picker to
  // anyone else only leads to a refusal (console audit P1-1).
  const canPickPrincipal = principals.state.status === 'ready' && role.role === 'owner';
  const humanPrincipals =
    principals.state.status === 'ready'
      ? principals.state.data.items.filter((p) => p.kind === 'human')
      : [];
  const humanSame = sameNameIds(
    humanPrincipals,
    (p) => p.id,
    (p) => p.displayName,
  );

  function handleSaved(saved: AgentProfile): void {
    invalidateCapability(http, 'get_agent_profile');
    // A save changes what the agent uses, not how the gates stand: the health read stays as it is.
    profile.mutate(() => saved);
    // #1394 review P3-1: a read still in flight (a remount shows the cached profile while it
    // reloads) started before the save and would land the profile from before it. Read again, so
    // the newest read is one made after the save.
    if (profile.state.status === 'ready' && profile.state.refreshing) void profile.reload();
    toast.push({ tone: 'ok', title: t('已保存', 'Saved') });
  }

  // #541 review M3: a role that may not `set_agent_profile` at all (the read-only auditor) sees
  // its configuration read-only and why, before any Save; then the workspace policy's own rule.
  const roleForbidsEdit = role.kind === 'known' && can('set_agent_profile') === false;
  const editForbidden =
    roleForbidsEdit ||
    (selectedPrincipalId === undefined &&
      policy.state.status === 'ready' &&
      !policy.state.data.memberCanEditProfile &&
      role.role !== 'owner');

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('agent', t)}
        title={t('我的智能体', 'My Agent')}
        description={
          <>
            {workspaceName !== null
              ? t(
                  `你在「${workspaceName}」的入口智能体：模型、Skill、已接入系统、提示词附加。它能做的不会超过工作区给的上限。`,
                  `Your entry agent in ${workspaceName}: model, Skills, connected systems, prompt addendum. It never goes past what the workspace allows.`,
                )
              : t(
                  '每个用户各自的 Agent 配置——模型、Skill、已接入系统、提示词附加。',
                  'Per-user Agent configuration — model, Skills, connected systems, prompt addendum.',
                )}
            {policy.state.status === 'ready' ? (
              <PolicyChangedLine http={http} policy={policy.state.data} />
            ) : null}
          </>
        }
        actions={
          canPickPrincipal && humanPrincipals.length > 1 ? (
            <div className="row-wrap">
              <WorkspaceContext http={http} />
              <Field id="ap-principal" label={t('查看/编辑', 'View / edit')}>
                <Select
                  id="ap-principal"
                  aria-label={t('查看/编辑', 'View / edit')}
                  value={selectedPrincipalId ?? ''}
                  onChange={(event) => setSelectedPrincipalId(event.target.value || undefined)}
                >
                  <option value="">{t('我自己', 'Myself')}</option>
                  {humanPrincipals.map((p) => (
                    <option key={p.id} value={p.id}>
                      {withSameNameId(p.displayName, p.id, humanSame)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          ) : (
            <WorkspaceContext http={http} />
          )
        }
      />

      {profile.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载 Agent profile…', 'Loading Agent profile')}
          testId="agent-profile-loading"
        />
      ) : profile.state.status === 'error' ? (
        isForbiddenError(profile.state.error) ? (
          <EmptyState
            title={t('无权查看这个智能体', 'You cannot view this agent')}
            body={t(
              '只有工作区所有者能查看其他成员的智能体。你可以查看和修改自己的。',
              'Only the workspace owner can view other members’ agents. You can view and edit your own.',
            )}
            action={
              selectedPrincipalId !== undefined ? (
                <Button
                  variant="secondary"
                  onClick={() => setSelectedPrincipalId(undefined)}
                  data-testid="agent-profile-back-to-own"
                >
                  {t('查看我自己的', 'View my own')}
                </Button>
              ) : undefined
            }
            testId="agent-profile-forbidden"
          />
        ) : (
          <ErrorBanner
            error={profile.state.error}
            title={t('无法加载该 Agent profile', 'Could not load this Agent profile')}
            onRetry={() => void profile.reload()}
            testId="agent-profile-error"
          />
        )
      ) : (
        <>
          {policy.state.status === 'error' ? (
            <Notice tone="warn" testId="agent-policy-load-warning">
              {t(
                '无法加载工作区 AgentPolicy —— 下面的选项按未收窄显示。',
                'Could not load workspace AgentPolicy — options below are shown unnarrowed.',
              )}
            </Notice>
          ) : null}

          {/* Console redesign P3-3 (V4): two columns at ≥1280px — form sections left, a sticky
           *  "当前生效" summary right; one column below 1280 (`.agent-profile-layout`,
           *  `styles/pages.css`). */}
          <div className="agent-profile-layout">
            <div className="agent-profile-main stack">
              <AgentProfileForm
                key={profile.state.data.principalId}
                http={http}
                principalId={profile.state.data.principalId}
                profile={profile.state.data}
                policy={policy.state.status === 'ready' ? policy.state.data : undefined}
                models={models.state.status === 'ready' ? models.state.data.items : []}
                skills={skills.state.status === 'ready' ? skills.state.data.items : []}
                gatekeepers={gatekeepers.rows ?? []}
                gateHealth={gateHealth}
                gateHealthStatus={healthRead.state.status}
                onRetryGateHealth={() => void healthRead.reload()}
                workerDefinitions={
                  workerDefinitions.state.status === 'ready'
                    ? workerDefinitions.state.data.items
                    : []
                }
                editForbidden={editForbidden}
                forbiddenBy={roleForbidsEdit ? 'role' : 'policy'}
                onSaved={handleSaved}
              />
            </div>
            <aside className="agent-profile-summary">
              <EffectivePanel
                profile={profile.state.data}
                skillNames={skillNames}
                gatekeeperNames={gatekeeperNames}
                gateHealth={{ status: healthRead.state.status, byId: gateHealth }}
                workerDefinitionNames={workerDefinitionNames}
                models={models.state.status === 'ready' ? models.state.data.items : []}
              />
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

/** Design review P1-6: who last changed the workspace's AgentPolicy, and when — the ceiling this
 *  page's choices sit under (`get_agent_policy`'s `updatedBy` / `updatedAt`). A policy never set
 *  has no such change to name. */
function PolicyChangedLine({
  http,
  policy,
}: {
  readonly http: CapabilityCaller;
  readonly policy: AgentPolicy;
}) {
  const t = useT();
  // A fresh workspace runs on the defaults: nobody has changed the policy, so there is no line.
  if (!policy.updatedBy || !policy.updatedAt) return null;
  return (
    <span className="agent-policy-changed" data-testid="agent-policy-changed">
      {t('工作区策略上次由', 'The workspace policy was last changed by')}{' '}
      <RefChip kind="principal" id={policy.updatedBy} http={http} size="s" /> {t('修改于', 'on')}{' '}
      <time dateTime={policy.updatedAt} data-volatile="">
        {formatDateTime(policy.updatedAt)}
      </time>
      {t('。', '.')}
    </span>
  );
}

/** Builds an id → name `Map` from a list this page already loaded (`list_skills` /
 *  `list_gatekeepers` / `list_worker_definitions`) — a plain lookup, not a `resolve_refs` self-
 *  resolve (`kit/ref-chip`'s own `http` prop), since the names are already in hand. Not memoized:
 *  these lists are workspace-scoped and small, and the caller (`pick`) is a fresh closure every
 *  render anyway. */
function nameMap<T extends { readonly id: string }>(
  items: readonly T[] | undefined,
  pick: (row: T) => string | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const row of items ?? []) {
    const name = pick(row);
    if (name !== undefined && !map.has(row.id)) map.set(row.id, name);
  }
  return map;
}

/** Legacy 816: the gates' health from the separate health read, and where that read stands. */
interface GateHealthView {
  readonly status: 'loading' | 'error' | 'ready';
  readonly byId: ReadonlyMap<string, GateHealthWire>;
}

/** Legacy 200 / 816: a system's health mark in the effective panel, as the checklist shows it. */
function EffectiveGateHealth({
  id,
  health,
}: { readonly id: string; readonly health: GateHealthView }) {
  const mark = gateHealthMark(health.status, health.byId.get(id)).health;
  return mark === undefined ? null : (
    <GateHealthChip health={mark} testId={`agent-profile-effective-health-${id}`} />
  );
}

/** Console redesign P3-3 (V4): an empty ref list reads "跟随授权" (this field tracks grants /
 *  publications automatically — §S3.13, `AgentProfileForm`'s own doc comment — there is simply
 *  nothing granted or published yet), never a bare "—". */
function EffectiveRefs({
  ids,
  kind,
  names,
  href,
  readOnlyIds,
  health,
}: {
  readonly ids: readonly string[];
  readonly kind: 'object' | 'gatekeeper' | 'workerDefinition';
  readonly names: ReadonlyMap<string, string>;
  readonly href: (id: string) => string;
  /** Systems the agent reads without a Grant (leftover 98) — each chip gets a 只读 tag. */
  readonly readOnlyIds?: ReadonlySet<string>;
  /** Legacy 200 / 816: each system's health mark, and where the health read stands. */
  readonly health?: GateHealthView;
}) {
  const t = useT();
  if (ids.length === 0) {
    return (
      <span className="text-3 text-small">
        {t('跟随授权，当前没有', 'Follows your grants — none right now')}
      </span>
    );
  }
  return (
    <span className="row-wrap">
      {ids.map((id) => (
        <Fragment key={id}>
          <RefChip kind={kind} id={id} name={names.get(id) ?? null} href={href(id)} size="s" />
          {readOnlyIds?.has(id) ? <span className="tag">{t('只读', 'Read only')}</span> : null}
          {health !== undefined ? <EffectiveGateHealth id={id} health={health} /> : null}
        </Fragment>
      ))}
    </span>
  );
}

/** Console redesign P3-3 bugfix (main-session review of PR #324): the 模型 row rendered empty
 *  whenever `effective.model` came back falsy (an unset workspace default) — it must always show
 *  *something*, and say whether it is inherited. `profile.model === null` means this principal has
 *  no override (`AgentProfile`'s own doc comment: "缺省 = 继承 AgentPolicy 默认"). */
function effectiveModelText(profile: AgentProfile, t: Translate): string {
  const { model: override, effective } = profile;
  if (override !== null) return effective.model || override;
  return effective.model
    ? t(`继承工作区默认 · ${effective.model}`, `Inherits workspace default · ${effective.model}`)
    : t(
        '继承工作区默认（工作区未设置默认模型）',
        'Inherits workspace default (no workspace default model set)',
      );
}

function EffectivePanel({
  profile,
  skillNames,
  gatekeeperNames,
  gateHealth,
  workerDefinitionNames,
  models,
}: {
  readonly profile: AgentProfile;
  readonly skillNames: ReadonlyMap<string, string>;
  readonly gatekeeperNames: ReadonlyMap<string, string>;
  readonly gateHealth: GateHealthView;
  readonly workerDefinitionNames: ReadonlyMap<string, string>;
  /** `list_models`, for the effective model's provider health (audit P0-2). */
  readonly models: readonly ModelRow[];
}) {
  const t = useT();
  const effective = profile.effective;
  // Leftover 98: the systems the agent uses now, as the kernel decides it (`inUse`) — granted
  // ones (read + write; the same set as `effective.enabledGatekeepers`) and the ones it reads
  // without a Grant, tagged 只读.
  const systemsInUse = profile.availableGatekeepers.filter((g) => g.inUse);
  return (
    <DashboardCard
      title={t('当前生效', 'Currently effective')}
      data-testid="agent-profile-effective"
    >
      <KeyValue
        items={[
          {
            key: 'model',
            label: t('模型', 'Model'),
            value: (
              <span className="row-wrap">
                <span className="mono">{effectiveModelText(profile, t)}</span>
                <ModelHealthTag
                  model={models.find((m) => m.id === effective.model)}
                  testId="agent-profile-effective-model-health"
                />
              </span>
            ),
          },
          {
            key: 'skills',
            label: 'Skills',
            value: (
              <EffectiveRefs
                ids={effective.enabledSkills}
                kind="object"
                names={skillNames}
                href={() => hrefs.catalog('skills')}
              />
            ),
          },
          {
            key: 'systems',
            label: t('系统接入', 'Systems'),
            value: (
              <EffectiveRefs
                ids={systemsInUse.map((g) => g.gatekeeperId)}
                kind="gatekeeper"
                names={gatekeeperNames}
                href={(id) => hrefs.gatekeeper(id)}
                readOnlyIds={
                  new Set(systemsInUse.filter((g) => !g.granted).map((g) => g.gatekeeperId))
                }
                health={gateHealth}
              />
            ),
          },
          {
            key: 'workers',
            label: t('Worker 定义', 'Worker definitions'),
            value: (
              <EffectiveRefs
                ids={effective.enabledWorkerDefinitions}
                kind="workerDefinition"
                names={workerDefinitionNames}
                href={() => hrefs.catalog('workers')}
              />
            ),
          },
          {
            key: 'prompt',
            label: t('提示词附加', 'Prompt addendum'),
            value:
              effective.promptAddendum.length > 0 ? (
                <span className="pre-wrap">{effective.promptAddendum}</span>
              ) : (
                <span className="text-3 text-small">{t('未设置', 'Not set')}</span>
              ),
          },
          {
            key: 'auto-approve',
            label: t('自动批准低风险', 'Auto-approve low risk'),
            value: effective.autoApproveLow ? t('是', 'Yes') : t('否', 'No'),
          },
        ]}
      />
    </DashboardCard>
  );
}
