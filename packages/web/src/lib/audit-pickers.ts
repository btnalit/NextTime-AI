import type { CapabilityName } from '@nexttime/shared';
import type {
  ActionRequestWire,
  AuditRecordWire,
  ChatWire,
  ConnectionRequestWire,
  DecisionWire,
  GatekeeperSummaryWire,
  GoalRunWire,
  ObjectWire,
  OperationSummaryWire,
  PrincipalWire,
  ProcedureSummaryWire,
  ResolvedRefWire,
  SkillSummaryWire,
  TaskWire,
  WorkerDefinitionWire,
} from '@nexttime/shared';
import { CAPABILITY_REGISTRY } from '@nexttime/shared';
import { actionLabel } from './capability-labels.js';
import type { CapabilityCaller } from './clients.js';
import { addressText, gateEnableRequestText } from './connections.js';
import { noVisibleRecentDecisionsText } from './decision-visibility.js';
import { actionKindLabel, actionKindTagText, excerpt, formatRelative, shortId } from './format.js';
import { objectDisplayName } from './graph-view.js';
import type { Translate } from './i18n.js';
import {
  auditResourceTypeLabel,
  decisionStatusLabel,
  objectTypeLabel,
  principalShownName,
  roleLabel,
  transportKindLabel,
  workerDefinitionKindLabel,
} from './labels.js';
import { ownEntry } from './own.js';
import { sameNameIds, withSameNameId } from './same-name.js';
import { type StatusMachine, labelText, statusChipStyle } from './status-tone.js';
import { unnamedDefinitionLabel } from './tasks.js';

/**
 * lib/audit-pickers: where the audit pages' id / name filters get their candidates from, so a
 * reader picks a value that already exists instead of typing it (field-inventory §11: "资源 id /
 * 节点 id / 对象 id / 动作种类 are bare text boxes"). Each `PickerSource` wraps one existing
 * read capability — no new kernel surface — and maps its rows to `{id, label, detail}`;
 * `lib/audit-id-picker.tsx` renders them. Every source that needs a role the caller may lack
 * carries a `fallback` the audit audience can always read (`audit_query`: ids that actually
 * appear in the audit log for that resource type).
 */

export interface PickerOption {
  /** The value the filter / capability receives. */
  readonly id: string;
  /** What the reader recognises (a name, a summary). */
  readonly label: string;
  /** A second, muted fact (status, kind, relative time). */
  readonly detail?: string;
}

export interface PickerSource {
  /** Identifies the request for the dedupe cache — same key and query, same call. */
  readonly key: string;
  /** `true`: the typed text is sent to the capability as its search parameter; `false`: the
   *  list is loaded once and filtered in the browser. */
  readonly searchable: boolean;
  readonly load: (http: CapabilityCaller, query: string) => Promise<readonly PickerOption[]>;
  /** Used when `load` is refused (403) — a source the caller can still read. */
  readonly fallback?: PickerSource;
  /** Replaces the picker's "nothing to pick yet" line when `load` returns nothing. */
  readonly emptyNote?: string;
}

/** One page is enough for a picker: past this the reader types to narrow (searchable sources)
 *  or pastes the id. */
export const PICKER_LIMIT = 50;
/** How many audit rows the "seen in the audit log" sources scan for distinct ids. */
export const AUDIT_SCAN_LIMIT = 200;

interface Page<T> {
  readonly items: readonly T[];
}

function dedupe(options: readonly PickerOption[]): readonly PickerOption[] {
  const seen = new Set<string>();
  const out: PickerOption[] = [];
  for (const option of options) {
    if (option.id === '' || seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out;
}

function withQuery(base: Record<string, unknown>, key: string, query: string) {
  const trimmed = query.trim();
  return trimmed === '' ? base : { ...base, [key]: trimmed };
}

/** Best-effort `resolve_refs` names for `ids` (auditor- and member-readable). A failure leaves
 *  the ids unnamed rather than failing the picker. */
async function resolveNames(
  http: CapabilityCaller,
  ids: readonly string[],
  t: Translate,
): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map();
  try {
    const page = await http.call<Page<ResolvedRefWire>>('resolve_refs', {
      ids: ids.slice(0, AUDIT_SCAN_LIMIT),
    });
    const names = new Map<string, string>();
    for (const ref of page.items) {
      if (!ref.name) continue;
      // An internal service Principal by what it is, never its reserved `__…__` name.
      names.set(
        ref.id,
        ref.kind === 'principal' ? (principalShownName(ref.name, t) ?? ref.name) : ref.name,
      );
    }
    return names;
  } catch {
    return new Map();
  }
}

/** A state-machine value as its chip label (legacy sweep, console batch, 2026-10-16) — a
 *  picker's `detail` is plain text, so it reads the label `<StatusChip>` would render. */
function statusText(machine: StatusMachine, status: string, t: Translate): string {
  return labelText(statusChipStyle(machine, status), t);
}

/** What the goals the caller can list ask for (`list_goals`: every goal for the owner, their own
 *  for anyone else). A goal not among them, or a failed read, stays unnamed. */
async function goalNames(http: CapabilityCaller): Promise<ReadonlyMap<string, string>> {
  try {
    const page = await http.call<Page<GoalRunWire>>('list_goals', { limit: PICKER_LIMIT });
    return new Map(page.items.map((goal) => [goal.id, excerpt(goal.statement, 60) ?? '']));
  } catch {
    return new Map();
  }
}

/** Ids of `resourceType` that appear in the newest audit rows (`audit_query`, auditor), newest
 *  first: each by its name when `resolve_refs` (or, for a goal, `list_goals`) gives one, else by
 *  its kind and short id, since the box shows the label once it is picked. What last touched it
 *  (`actionLabel`, never the raw name) is the detail. */
export function auditRecentSource(resourceType: string, t: Translate): PickerSource {
  return {
    key: `audit_query:resource:${resourceType}`,
    searchable: false,
    load: async (http) => {
      const page = await http.call<Page<AuditRecordWire>>('audit_query', {
        filter: { resourceType },
        limit: AUDIT_SCAN_LIMIT,
      });
      const rows = page.items.filter((row) => row.resourceId);
      const ids = [...new Set(rows.map((row) => row.resourceId ?? ''))];
      const names =
        resourceType === 'goal_run' ? await goalNames(http) : await resolveNames(http, ids, t);
      return withSameNameIds(
        dedupe(
          rows.map((row) => {
            const id = row.resourceId ?? '';
            return {
              id,
              label: names.get(id) || `${auditResourceTypeLabel(resourceType, t)} ${shortId(id)}`,
              detail: `${actionLabel(row.action, t)} · ${formatRelative(row.createdAt, t)}`,
            };
          }),
        ),
      );
    },
  };
}

/** Principals that acted in the newest audit rows — the actor filter's candidates when
 *  `list_principals` (operator) is refused, e.g. for an auditor. Names via `resolve_refs`. */
export function auditActorSource(t: Translate): PickerSource {
  return {
    key: 'audit_query:actors',
    searchable: false,
    load: async (http) => {
      const page = await http.call<Page<AuditRecordWire>>('audit_query', {
        limit: AUDIT_SCAN_LIMIT,
      });
      const ids = [...new Set(page.items.map((row) => row.actorPrincipalId))];
      const names = await resolveNames(http, ids, t);
      return withSameNameIds(
        dedupe(
          page.items.map((row) => ({
            id: row.actorPrincipalId,
            label: names.get(row.actorPrincipalId) ?? t('未知成员', 'Unknown member'),
            detail: t(
              `最近：${formatRelative(row.createdAt, t)}`,
              `Last seen ${formatRelative(row.createdAt, t)}`,
            ),
          })),
        ),
      );
    },
  };
}

/** Recent Decisions (`query_decisions`, member + auditor). */
export function decisionSource(t: Translate): PickerSource {
  return {
    key: 'query_decisions:recent',
    searchable: false,
    // Legacy 421: an empty list may hide Decisions the reader may not see; it says so.
    emptyNote: noVisibleRecentDecisionsText(t),
    load: async (http) => {
      const page = await http.call<Page<DecisionWire>>('query_decisions', {
        limit: PICKER_LIMIT,
      });
      return dedupe(
        page.items.map((decision) => ({
          id: decision.id,
          label: decisionPickerLabel(decision, t),
          detail: `${decisionStatusLabel(decision.status, t)} · ${formatRelative(decision.createdAt, t)}`,
        })),
      );
    },
  };
}

/** UX P3 on #672: a Decision about an ActionRequest carries the kernel's English summary
 *  (`approve action_request <uuid>`, `reconcile action_request <uuid>: …`). Its rationale names
 *  the request (and, for an approval, the action kind), so the label reads 「批准动作请求 1a2b3c4d ·
 *  <动作>」; any other Decision keeps its own summary. */
export function decisionPickerLabel(decision: DecisionWire, t: Translate): string {
  const rationale = decision.rationale ?? {};
  const requestId = rationale.actionRequestId;
  const summary = decision.summary ?? '';
  const verb =
    rationale.decision === 'reconcile'
      ? t('核对', 'Reconcile')
      : rationale.decision === 'reexecute'
        ? t('重新执行', 'Re-execute')
        : summary.startsWith('approve ')
          ? t('批准', 'Approve')
          : summary.startsWith('reject ')
            ? t('拒绝', 'Reject')
            : undefined;
  if (typeof requestId !== 'string' || verb === undefined) {
    return decision.summary ?? t('（无摘要）', '(no summary)');
  }
  const kind =
    typeof rationale.actionKind === 'string' ? ` · ${actionKindLabel(rationale.actionKind)}` : '';
  return t(
    `${verb}动作请求 ${shortId(requestId)}${kind}`,
    `${verb} action request ${shortId(requestId)}${kind}`,
  );
}

/** Graph Objects (`search{query}`, member + auditor) — an empty query browses the most recently
 *  updated ones. */
export function objectSource(t: Translate): PickerSource {
  return {
    key: 'search:objects',
    searchable: true,
    load: async (http, query) => {
      const page = await http.call<Page<ObjectWire>>('search', {
        query: query.trim(),
        limit: PICKER_LIMIT,
      });
      return dedupe(
        page.items.map((object) => {
          const type = objectTypeLabel(object.objectType, t);
          return { id: object.id, label: objectPickerLabel(object, type), detail: type };
        }),
      );
    },
  };
}

/** Legacy 153 ②: a name made only of identity values with no letters in them (a published
 *  WorkerDefinition with no `name` is identified by `{definitionId, version}`, and the id is left
 *  out as a UUID, so its "name" is the bare version, `1`) says nothing by itself — it is shown
 *  after the type, `Worker 定义 1`. */
function objectPickerLabel(object: ObjectWire, type: string): string {
  const name = objectDisplayName(object);
  if (name === undefined) return type;
  return /[\p{L}]/u.test(name) ? name : `${type} ${name}`;
}

async function gatekeeperNames(http: CapabilityCaller): Promise<ReadonlyMap<string, string>> {
  try {
    const page = await http.call<Page<GatekeeperSummaryWire>>('list_gatekeepers', {});
    return new Map(page.items.map((gate) => [gate.id, gate.name]));
  } catch {
    return new Map();
  }
}

/** Operation names (`list_operations{q}`, member + auditor) — the value a Decision's
 *  `actionKind` (and so `find_precedents{actionKindTag}`) carries. One option per name; the
 *  detail lists the gates that offer it. */
export function operationNameSource(): PickerSource {
  return {
    key: 'list_operations:names',
    searchable: true,
    load: async (http, query) => {
      const [page, gates] = await Promise.all([
        http.call<Page<OperationSummaryWire>>('list_operations', withQuery({}, 'q', query)),
        gatekeeperNames(http),
      ]);
      const byName = new Map<string, Set<string>>();
      for (const op of page.items) {
        const set = byName.get(op.name) ?? new Set<string>();
        set.add(gates.get(op.gatekeeperId) ?? op.gatekeeperId.slice(0, 8));
        byName.set(op.name, set);
      }
      return [...byName.entries()].map(([name, gateSet]) => ({
        id: name,
        label: actionKindTagText(name),
        detail: [...gateSet].join(', '),
      }));
    },
  };
}

/** The explain / causal-chain node kinds and where their recent ids come from: Decisions from
 *  `query_decisions`; Facts and Activities from the audit log (no list capability exists). */
export type ProvenanceNodeKind = 'decision' | 'fact' | 'activity';

export function provenanceNodeSource(kind: ProvenanceNodeKind, t: Translate): PickerSource {
  return kind === 'decision' ? decisionSource(t) : auditRecentSource(kind, t);
}

type SourceFactory = (t: Translate) => PickerSource;

/** Two options that read the same (two Workers both named `ops-runner`, two members both called
 *  张三, two gates both called `orders`) carry their short id in the label, so the picker never offers indistinguishable rows (#554 acceptance P2). */
function withSameNameIds(options: readonly PickerOption[]): PickerOption[] {
  const same = sameNameIds(
    options,
    (option) => option.id,
    (option) => option.label,
  );
  return options.map((option) =>
    same.has(option.id)
      ? { ...option, label: withSameNameId(option.label, option.id, same) }
      : option,
  );
}

function listSource<T>(
  name: CapabilityName,
  params: Record<string, unknown>,
  map: (row: T, t: Translate) => PickerOption,
  searchParam?: string,
  finish: (options: readonly PickerOption[]) => readonly PickerOption[] = (options) => options,
): SourceFactory {
  return (t) => ({
    key: `${name}:${JSON.stringify(params)}`,
    searchable: searchParam !== undefined,
    load: async (http, query) => {
      const page = await http.call<Page<T>>(
        name,
        searchParam ? withQuery(params, searchParam, query) : params,
      );
      return finish(dedupe(page.items.map((row) => map(row, t))));
    },
  });
}

/** `resourceType` → the list capability that names its ids (field-inventory §11 mapping). Types
 *  missing here (fact, activity, policy, …) use the audit log itself. */
const RESOURCE_SOURCES: Readonly<Record<string, SourceFactory>> = {
  gatekeeper: listSource<GatekeeperSummaryWire>(
    'list_gatekeepers',
    {},
    (gate, t) => ({ id: gate.id, label: gate.name, detail: transportKindLabel(gate.kind, t) }),
    'q',
    withSameNameIds,
  ),
  principal: listSource<PrincipalWire>(
    'list_principals',
    { limit: PICKER_LIMIT },
    (principal, t) => ({
      id: principal.id,
      label: principalShownName(principal.displayName, t) ?? principal.id.slice(0, 8),
      detail: roleLabel(principal.role, t),
    }),
    'q',
    withSameNameIds,
  ),
  skill: listSource<SkillSummaryWire>('list_skills', { limit: PICKER_LIMIT }, (skill, t) => ({
    id: skill.id,
    label: skill.name,
    detail: statusText('publishable', skill.status, t),
  })),
  procedure: listSource<ProcedureSummaryWire>(
    'list_procedures',
    { limit: PICKER_LIMIT },
    (procedure, t) => ({
      id: procedure.id,
      label: procedure.name,
      detail: statusText('publishable', procedure.status, t),
    }),
  ),
  worker_definition: listSource<WorkerDefinitionWire>(
    'list_worker_definitions',
    { limit: PICKER_LIMIT },
    (definition, t) => {
      const name = definition.definition.name;
      return {
        id: definition.id,
        // Legacy 485: an unnamed one reads as its kind (an entry definition is the entry agent's,
        // legacy 472), never a bare id prefix; two alike carry their short id (`withSameNameIds`).
        label:
          typeof name === 'string' && name !== ''
            ? name
            : unnamedDefinitionLabel(definition.kind, t),
        detail: workerDefinitionKindLabel(definition.kind, t),
      };
    },
    undefined,
    withSameNameIds,
  ),
  action_request: listSource<ActionRequestWire>(
    'list_action_requests',
    { limit: PICKER_LIMIT },
    (request, t) => ({
      id: request.id,
      label: request.actionKindTag,
      detail: statusText('actionRequest', request.status, t),
    }),
    undefined,
    withSameNameIds,
  ),
  chat: listSource<ChatWire>(
    'list_chats',
    { includeArchived: true },
    (chat, t) => ({
      id: chat.id,
      label: chat.title ?? t('未命名对话', 'Untitled chat'),
      detail: formatRelative(chat.lastActivityAt, t),
    }),
    undefined,
    withSameNameIds,
  ),
  object: (t) => objectSource(t),
  connection_request: listSource<ConnectionRequestWire>(
    'list_connection_requests',
    {},
    (request, t) => ({
      id: request.id,
      // Legacy 254: a request to enable a platform gate instance has no address.
      label:
        request.target !== undefined
          ? addressText(request.target, t)
          : request.gateInstance !== undefined
            ? gateEnableRequestText(request.gateInstance, t)
            : request.id,
      detail: statusText('connectionRequest', request.status, t),
    }),
  ),
  task: (t) => ({
    key: 'list_tasks:named',
    searchable: false,
    load: async (http) => {
      const page = await http.call<Page<TaskWire>>('list_tasks', { limit: PICKER_LIMIT });
      const names = await resolveNames(
        http,
        page.items.map((task) => task.id),
        t,
      );
      return withSameNameIds(
        dedupe(
          page.items.map((task) => ({
            id: task.id,
            // The Worker it was given to: a Task has no name of its own.
            label: names.get(task.id) ?? `${auditResourceTypeLabel('task', t)} ${shortId(task.id)}`,
            detail: `${statusText('task', task.status, t)} · ${formatRelative(task.createdAt, t)}`,
          })),
        ),
      );
    },
  }),
  decision: (t) => decisionSource(t),
};

/** Kinds named by a key, not an id: the kernel records the key in the payload (`resourceRef`) and
 *  leaves the row's `resourceId` empty, so there is nothing to filter one of them by. */
const KEYED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['module', 'ontology_type']);

/** The audit filter's resource-id candidates for `resourceType` — its list capability with the
 *  audit log as the fallback, or the audit log alone. `null` until a type with ids is chosen. */
export function resourceIdSource(resourceType: string, t: Translate): PickerSource | null {
  if (resourceType.trim() === '' || KEYED_RESOURCE_TYPES.has(resourceType)) return null;
  const recent = auditRecentSource(resourceType, t);
  const factory = ownEntry(RESOURCE_SOURCES, resourceType);
  return factory ? { ...factory(t), fallback: recent } : recent;
}

/**
 * Platform audit actions the kernel writes outside a capability dispatch (every one with
 * `workspaceId: null`): workspace creation, purges, identity claims and gate / LLM-admin events.
 * `platform.llm_*` mirrors `interfaces/http/internal/llm-admin-audit.ts`'s event enum prefixed by
 * `application/platform/llm-admin-audit.ts`. Suggestions only — the filter stays free text.
 */
export const PLATFORM_LIFECYCLE_ACTIONS = [
  'workspace.created',
  // Legacy 735: the bootstrap after `create_workspace`'s first step failed; nothing was made.
  'workspace.create_failed',
  'platform.user_purged',
  'platform.workspace_purged',
  'platform.llm_admin_token_issued',
  'platform.llm_provider_created',
  'platform.llm_provider_updated',
  'platform.llm_provider_deleted',
  'platform.llm_provider_tested',
  'platform.llm_provider_secret_set',
  'platform.llm_provider_secret_cleared',
  'platform.llm_provider_models_listed',
  'platform.llm_provider_models_probed',
  'user.identity_claimed',
  // Legacy 965: a self-service password change.
  'user.password_changed',
  // Legacy 1248: wrong passwords locked an account; the platform's own act, no actor.
  'user.login_locked',
  'principal.user_rebound',
  // Legacy 719: `merge_user` of a disabled user, one row per membership that is usable again.
  'platform.membership_restored',
  'gate_instance.manifest_confirmed',
  // S11 AA3c-1: an admin proposal's platform part, applied and rolled back.
  'gate_instance.created',
  'gate_instance.disabled',
  'connector.entry_handles_revoked',
  'connector.created',
  // Legacy 245 a (same sweep): written with `workspaceId: null` too — a self connection's
  // suspension revoking entry Handles, and the host CLI's own actions.
  'self_connection.entry_handles_revoked',
  // Legacy 701: `approve_gate_address_change` records the move it applies under its own action,
  // with `workspaceId: null` — the platform's decision about a workspace's gate.
  'gatekeeper.address_changed',
  'cli.workspace_created',
  'cli.principal_added',
  'cli.service_handle_issued',
  'cli.platform_admin_created',
  'cli.password_set',
  'cli.observations_compacted',
  'cli.raw_secrets_scrubbed',
] as const;

/** Every `scope: 'platform'` capability name (a platform dispatch is audited under its own name)
 *  plus the lifecycle actions above, sorted — the platform audit page's action suggestions. */
export function platformAuditActionSuggestions(): readonly string[] {
  const names = new Set<string>(PLATFORM_LIFECYCLE_ACTIONS);
  for (const capability of CAPABILITY_REGISTRY) {
    if (capability.scope === 'platform') names.add(capability.name);
  }
  return [...names].sort();
}

/** Quick "since" presets for the provenance tools' time filter. */
export const SINCE_PRESETS = [
  { key: '1h', ms: 60 * 60 * 1000, zh: '最近 1 小时', en: 'Last hour' },
  { key: '24h', ms: 24 * 60 * 60 * 1000, zh: '最近 24 小时', en: 'Last 24 hours' },
  { key: '7d', ms: 7 * 24 * 60 * 60 * 1000, zh: '最近 7 天', en: 'Last 7 days' },
] as const;

/** Case-insensitive match of `text` against an option's id, label and detail. */
export function optionMatches(option: PickerOption, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (needle === '') return true;
  return [option.id, option.label, option.detail ?? ''].some((value) =>
    value.toLowerCase().includes(needle),
  );
}
