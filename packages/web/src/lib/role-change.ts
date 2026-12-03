import type { Role } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/role-change (console redesign batch 5, design review P1-8): how heavy a confirmation a
 * workspace role change gets, and what it gives or takes away, in the reader's words.
 *
 * Roles are not a line: an owner holds everything; an operator (approvals) and a builder (the
 * catalog) each add their own part to a member's; an auditor only reads (`roleSatisfiesMinRole`
 * in `@nexttime/shared`). The rank below is that lattice flattened — operator and builder share a
 * rank, so moving between them is sideways.
 *
 * - A service credential made owner: `irreversible`, as when one is created as owner (the key can
 *   then do everything an owner can).
 * - Any other move up a rank: `medium`, listing what the person gains.
 * - The reader changing their own role (only an owner edits roles, so it is always a step down):
 *   `medium`, listing what they lose — they cannot change it back themselves.
 * - Anyone but an owner made auditor: `medium`. It ranks lowest, but it opens the whole
 *   workspace's audit trail, provenance and replays to them (#1670 review, credentials seat).
 * - Everything else (a step down, sideways): saved straight away, with an undo in the toast —
 *   unless undoing it would itself be `irreversible` (`PrincipalDetail`).
 */

export type RoleChangeTier = 'direct' | 'medium' | 'irreversible';

const ROLE_RANK: Readonly<Record<Role, number>> = {
  auditor: 0,
  member: 1,
  operator: 2,
  builder: 2,
  owner: 3,
};

export function roleChangeTier(
  kind: string,
  from: Role,
  to: Role,
  isSelf: boolean,
): RoleChangeTier {
  if (from === to) return 'direct';
  if (kind === 'service' && to === 'owner') return 'irreversible';
  if (ROLE_RANK[to] > ROLE_RANK[from]) return 'medium';
  if (isSelf) return 'medium';
  if (to === 'auditor' && from !== 'owner') return 'medium';
  return 'direct';
}

interface Power {
  readonly roles: readonly Role[];
  readonly zh: string;
  readonly en: string;
}

/** What each role can do that matters when it is given or taken away, in the order a reader
 *  weighs them. Kept to what the roles' own descriptions (`lib/labels` `roleDescription`) say. */
const POWERS: readonly Power[] = [
  {
    roles: ['owner'],
    zh: '管理成员与凭证（添加、停用、改角色，签发 API key 与 Handle）',
    en: 'Manage members and credentials: add, disable, change roles, issue API keys and Handles',
  },
  {
    roles: ['owner'],
    zh: '修改授权、策略、配额与系统接入',
    en: 'Change grants, policies, quotas and system connections',
  },
  {
    roles: ['owner'],
    zh: '应用或驳回管理员提案，安装和升级能力包',
    en: 'Apply or reject admin proposals, install and upgrade packs',
  },
  {
    roles: ['owner', 'operator'],
    zh: '批准或驳回动作请求',
    en: 'Approve or reject action requests',
  },
  {
    roles: ['operator'],
    zh: '查看授权、策略和配额',
    en: 'See grants, policies and quotas',
  },
  {
    roles: ['owner', 'builder'],
    zh: '在能力目录里提议、发布和下线 Operation、Worker、Skill 与流程定义',
    en: 'Propose, publish and deprecate Operations, Workers, Skills and procedures in the catalog',
  },
  {
    roles: ['owner', 'auditor'],
    zh: '查看整个工作区的审计记录，导出溯源，回放过程（只读）',
    en: 'Read the whole workspace’s audit trail, export provenance, replay runs (read-only)',
  },
  {
    roles: ['owner', 'operator', 'builder', 'member'],
    zh: '用已授权的系统，申请接入新系统',
    en: 'Use the systems granted to them, request a new connection',
  },
  {
    // An auditor keeps a chat with its own agent, which reaches no system (`roles.ts` D-07).
    roles: ['owner', 'operator', 'builder', 'member', 'auditor'],
    zh: '和自己的智能体对话',
    en: 'Chat with their own agent',
  },
];

function powersOf(role: Role): ReadonlySet<Power> {
  return new Set(POWERS.filter((power) => power.roles.includes(role)));
}

/** What `to` can do that `from` could not, one line each. */
export function roleGains(from: Role, to: Role, t: Translate): readonly string[] {
  const had = powersOf(from);
  return POWERS.filter((power) => power.roles.includes(to) && !had.has(power)).map((power) =>
    t(power.zh, power.en),
  );
}

/** What `from` could do that `to` cannot, one line each. */
export function roleLosses(from: Role, to: Role, t: Translate): readonly string[] {
  return roleGains(to, from, t);
}
