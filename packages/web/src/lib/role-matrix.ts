import {
  CAPABILITY_REGISTRY,
  type Capability,
  type CapabilityGroup,
  type CapabilityName,
  type Role,
  capabilityHasSideEffects,
  roleMayUseCapability,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/role-matrix (console redesign batch 9a, design round 4 page 6 §03): 「角色与权限」, what each of
 * the five roles may do. Nothing about a role is written here: every cell is the kernel's own
 * predicate (`roleMayUseCapability`) over the capability registry. This file only says which row a
 * capability is told under, by its registry group, so a new capability lands in a row by itself.
 */

export type RoleMatrixRowId =
  | 'chat'
  | 'goals'
  | 'approve'
  | 'use_systems'
  | 'graph'
  | 'catalog'
  | 'evaluation'
  | 'packs'
  | 'manage'
  | 'audit'
  | 'own';

/** The groups that are a workspace role's business: the rest are the platform administrator's
 *  (`platform`) or only an admin agent's (`platform_state`, `admin_proposal`). */
type MatrixGroup = Exclude<CapabilityGroup, 'platform' | 'platform_state' | 'admin_proposal'>;

const ROW_OF_GROUP: Readonly<Record<MatrixGroup, RoleMatrixRowId>> = {
  chat: 'chat',
  attachment: 'chat',
  agent_profile: 'chat',
  notification: 'chat',
  goal: 'goals',
  task: 'goals',
  trigger: 'goals',
  gate: 'use_systems',
  connection: 'use_systems',
  graph: 'graph',
  epistemic: 'graph',
  ingest: 'graph',
  meta: 'catalog',
  worker: 'catalog',
  ontology: 'catalog',
  evaluation: 'evaluation',
  modules: 'packs',
  governance: 'manage',
  members: 'manage',
  audit: 'audit',
};

/** In these rows a capability only an owner holds is told under 「管理…」 instead: lifting a hold,
 *  connecting a system or setting a policy is running the workspace, not using it. */
const OWNER_ONLY_GOES_TO_MANAGE: ReadonlySet<RoleMatrixRowId> = new Set([
  'chat',
  'goals',
  'use_systems',
  'evaluation',
]);

/** Capabilities told under another row than their registry group's. */
const ROW_OF_CAPABILITY: Readonly<Partial<Record<CapabilityName, RoleMatrixRowId>>> = {
  approve: 'approve',
  reject: 'approve',
  list_pending: 'approve',
  get_action: 'approve',
  list_action_requests: 'approve',
  set_auto_approved_action_kind: 'approve',
  request_action: 'use_systems',
  // C-017: following one's own requests is using a system, not approving.
  list_my_action_requests: 'use_systems',
  execution_readiness: 'use_systems',
  assert_fact: 'graph',
  supersede_fact: 'graph',
  invalidate_fact: 'graph',
  approve_step_trial: 'evaluation',
  get_workspace: 'own',
  resolve_refs: 'own',
  list_models: 'own',
  list_capability_names: 'own',
  list_handles: 'own',
  revoke_handle: 'own',
  rotate_api_key: 'own',
};

function rowLabels(t: Translate): readonly (readonly [RoleMatrixRowId, string])[] {
  return [
    ['chat', t('和自己的智能体对话', 'Chat with their own agent')],
    ['goals', t('目标、任务与定时任务', 'Goals, tasks and scheduled tasks')],
    ['approve', t('批准、驳回动作', 'Approve and reject actions')],
    ['use_systems', t('用已接入的系统，申请接入', 'Use systems, request a connection')],
    ['graph', t('图谱：查询、核实、裁决冲突', 'Graph: query, verify, settle conflicts')],
    ['catalog', t('写和发布 Skill、流程、Worker', 'Write and publish Skills, procedures, Workers')],
    ['evaluation', t('跑评测', 'Run evaluations')],
    ['packs', t('装能力包，应用提案', 'Install packs, apply proposals')],
    [
      'manage',
      t('管成员、系统、授权、配额、策略', 'Manage members, systems, grants, quotas, policies'),
    ],
    ['audit', t('看审计，重建历史，导出 PROV', 'Audit trail, rebuild history, export PROV')],
    ['own', t('工作区信息和自己的凭证', 'Workspace information and their own credentials')],
  ];
}

function rowOf(capability: Capability): RoleMatrixRowId | null {
  // What only an admin agent may read or propose, and the `<gate>.<operation>` name patterns, are
  // no role's to hold.
  if (capability.adminAgentOnly === true || capability.name.includes('<')) return null;
  const own = ROW_OF_CAPABILITY[capability.name as CapabilityName];
  if (own !== undefined) return own;
  const row = (ROW_OF_GROUP as Readonly<Record<string, RoleMatrixRowId | undefined>>)[
    capability.group
  ];
  if (row === undefined) return null;
  return capability.minRole === 'owner' && OWNER_ONLY_GOES_TO_MANAGE.has(row) ? 'manage' : row;
}

/** `all`: everything in the row. `read`: only things that change nothing. `some`: part of it.
 *  `none`: nothing. */
export type RoleMatrixCellKind = 'all' | 'read' | 'some' | 'none';

export interface RoleMatrixCell {
  readonly role: Role;
  readonly kind: RoleMatrixCellKind;
  readonly allowed: number;
}

export interface RoleMatrixCapability {
  readonly name: string;
  readonly roles: ReadonlySet<Role>;
}

export interface RoleMatrixRow {
  readonly id: RoleMatrixRowId;
  readonly label: string;
  readonly cells: readonly RoleMatrixCell[];
  readonly capabilities: readonly RoleMatrixCapability[];
}

/** The columns: a member first, the owner last, as the design draws them. */
export const MATRIX_ROLES = [
  'member',
  'operator',
  'builder',
  'auditor',
  'owner',
] as const satisfies readonly Role[];

export function roleMatrix(t: Translate): readonly RoleMatrixRow[] {
  const byRow = new Map<RoleMatrixRowId, Capability[]>();
  for (const capability of CAPABILITY_REGISTRY) {
    const id = rowOf(capability);
    if (id === null) continue;
    const row = byRow.get(id);
    if (row) row.push(capability);
    else byRow.set(id, [capability]);
  }
  return rowLabels(t).map(([id, label]) => {
    const capabilities = byRow.get(id) ?? [];
    return {
      id,
      label,
      cells: MATRIX_ROLES.map((role) => {
        const allowed = capabilities.filter((capability) => roleMayUseCapability(role, capability));
        return { role, allowed: allowed.length, kind: cellKind(allowed, capabilities.length) };
      }),
      capabilities: capabilities.map((capability) => ({
        name: capability.name,
        roles: new Set(MATRIX_ROLES.filter((role) => roleMayUseCapability(role, capability))),
      })),
    };
  });
}

function cellKind(allowed: readonly Capability[], total: number): RoleMatrixCellKind {
  if (allowed.length === 0) return 'none';
  if (allowed.length === total) return 'all';
  return allowed.some((capability) => capabilityHasSideEffects(capability)) ? 'some' : 'read';
}
