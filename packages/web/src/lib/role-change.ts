import type { Role } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/role-change (console redesign batch 5, design review P1-8): how heavy a confirmation a
 * workspace role change gets, and what it gives or takes away, in the reader's words.
 *
 * Roles are not a line: an owner holds everything; an operator (approvals) and a builder (the
 * catalog) each add their own part to a member's; an auditor only reads, but reads the whole
 * workspace's audit trail (`roleSatisfiesMinRole` in `@nexttime/shared`). So the tier follows what
 * the change gives, not a rank (#1670 review, credentials seat):
 *
 * - A service credential made owner: `irreversible`, as when one is created as owner (the key can
 *   then do everything an owner can).
 * - Any change that gives the person something they could not do before (`roleGains` is not
 *   empty — a move up, operator ↔ builder, anyone but an owner made auditor): `medium`, listing
 *   what they gain and lose.
 * - The reader changing their own role (only an owner edits roles, so it is always a step down):
 *   `medium`, listing what they lose — they cannot change it back themselves.
 * - Everything else (only taking powers away): `undoable` — a `medium` confirm too, and once saved an
 *   undo in the toast, unless undoing it would itself be `irreversible` (`members/RolePicker`). It
 *   was saved straight away while a 「保存」 button stood behind the picker; now that picking is the
 *   act, one arrow key in a closed list would do it (credentials review of batch 9a). The undo puts
 *   the role back, not what the change ended ({@link roleChangeEnds}).
 */

export type RoleChangeTier = 'undoable' | 'medium' | 'irreversible';

export function roleChangeTier(
  kind: string,
  from: Role,
  to: Role,
  isSelf: boolean,
): RoleChangeTier {
  if (from === to) return 'undoable';
  if (kind === 'service' && to === 'owner') return 'irreversible';
  if (gainedPowers(from, to).length > 0) return 'medium';
  if (isSelf) return 'medium';
  return 'undoable';
}

/** What a change that takes something away ends at once and for good (kernel `applyRoleChange`):
 *  the running Tasks and the keys that hold more than the new role covers. `null` when it takes
 *  nothing away. */
export function roleChangeEnds(from: Role, to: Role, t: Translate): string | null {
  if (roleLosses(from, to, t).length === 0) return null;
  return t(
    '超出新角色的运行中任务和会话凭证立即结束，把角色改回来也不恢复',
    'Running tasks and session credentials that hold more than the new role end at once, and putting the role back does not bring them back',
  );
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
    zh: '管理成员与凭证（添加、停用、改角色，签发 API key 与会话凭证）',
    en: 'Manage members and credentials: add, disable, change roles, issue API keys and session credentials',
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
    zh: '批准或拒绝动作请求',
    en: 'Approve or reject action requests',
  },
  {
    // The owner sees them too (it changes them): without it here, every change an owner makes
    // to someone else's role would "gain" this line and ask first.
    roles: ['owner', 'operator'],
    zh: '查看授权、策略和配额',
    en: 'See grants, policies and quotas',
  },
  {
    roles: ['owner', 'builder'],
    zh: '在能力目录里提议、发布和下线动作、Worker、Skill 与流程定义',
    en: 'Propose, publish and deprecate actions, Workers, Skills and procedures in the catalog',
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

function gainedPowers(from: Role, to: Role): readonly Power[] {
  return POWERS.filter((power) => power.roles.includes(to) && !power.roles.includes(from));
}

/** What `to` can do that `from` could not, one line each. */
export function roleGains(from: Role, to: Role, t: Translate): readonly string[] {
  return gainedPowers(from, to).map((power) => t(power.zh, power.en));
}

/** What `from` could do that `to` cannot, one line each. */
export function roleLosses(from: Role, to: Role, t: Translate): readonly string[] {
  return roleGains(to, from, t);
}
