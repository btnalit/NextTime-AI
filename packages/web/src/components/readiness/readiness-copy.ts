import {
  type DefinitionMismatchWire,
  type ExecutionReadinessMissingWire,
  type ExecutionReadinessWire,
  type GateUnreachableReason,
  type Role,
  getCapability,
  roleMayUseCapability,
} from '@nexttime/shared';
import type { Translate } from '../../lib/i18n.js';
import { capabilityHolders, holderRoles } from '../../lib/role-holders.js';
import { type CatalogTab, hrefs } from '../../lib/router.js';

/**
 * components/readiness/readiness-copy: the one place `ExecutionReadinessMissingWire.code` (and,
 * for `no_grant`, its `gateId`) turns into console copy — used by `ExecutionReadinessCard`
 * (「我的智能体」 on 今天, its only place since batch 14a) and, for the
 * per-gate reasons, `systems/SystemAccessReachability`, so they never drift on wording or on which page a
 * code sends the reader to. (J1's original hint bar, `ExecutionPrerequisiteBar`, was unmounted by
 * P3-5 and deleted with leftover 98.)
 * `missing.code` itself is never rendered — every caller goes through `missingCauseText` /
 * `missingLinkHref` / `missingLinkLabel` below (ui-audit S14 "内部术语外泄").
 *
 * `gateNames` resolves a `no_grant` item's optional `gateId` to a human name — callers build it
 * from the *same* `execution_readiness` response's own `gates[]` (each already carries `name`),
 * never a separate `resolve_refs` round trip: the one read already has everything this component
 * needs.
 */
export type GateNameLookup = ReadonlyMap<string, string>;

/** Legacy 301: what a gate's refused Operations (`definitionMismatch`) have in common — it runs
 *  another definition for them (`changed`), it no longer provides them at all (`dropped`,
 *  `droppedByGate`), or some of each (`mixed`). `definition_mismatch` copy says which: a gate that
 *  dropped everything is not "running another definition" (the drawer's own notice already says
 *  「门已经不再提供」). */
export type RefusalKind = 'changed' | 'dropped' | 'mixed';

export function refusalKind(entries: readonly DefinitionMismatchWire[]): RefusalKind {
  const dropped = entries.filter((entry) => entry.droppedByGate === true).length;
  if (dropped === 0) return 'changed';
  return dropped === entries.length ? 'dropped' : 'mixed';
}

/** Per gate id, `refusalKind` of its `definitionMismatch` — from the same `execution_readiness`
 *  response's own `gates[]`, like `GateNameLookup`. */
export type RefusalKindLookup = ReadonlyMap<string, RefusalKind>;

export function refusalKindsOf(
  gates: readonly {
    readonly gateId: string;
    readonly definitionMismatch: readonly DefinitionMismatchWire[];
  }[],
): RefusalKindLookup {
  return new Map(gates.map((gate) => [gate.gateId, refusalKind(gate.definitionMismatch)]));
}

const CATALOG_WORKERS_TAB: CatalogTab = 'workers';
const CATALOG_PACKS_TAB: CatalogTab = 'packs';
/** The pack this deployment ships with a general ops Worker (`packs/ops-base`). */
const OPS_BASE_PACK = 'ops-base';

/**
 * Console audit P1-4 / P1-5: who is reading a fix, so a fix link is offered only to someone the
 * kernel would let make it, and never points at the page the reader is already on.
 */
export interface ReadinessReader {
  /** The reader's workspace role once `get_workspace` said it; `null` while unknown — the link is
   *  then shown, and the page it opens says itself what this role cannot do. */
  readonly role: Role | null;
  /** `get_agent_policy.memberCanEditProfile` once read; `null` (or absent) while unknown — read
   *  like an unknown role: the link is shown and 我的智能体 says itself it is read-only. */
  readonly memberCanEditProfile?: boolean | null;
  /** The page the card sits on (`hrefs.*`): a fix link to it would only reload the same page. */
  readonly currentHref?: string;
  /** Legacy 245: `execution_readiness.owners` — whom an ask for what only an owner does names.
   *  Absent or empty, the ask says it without names. */
  readonly owners?: ExecutionReadinessWire['owners'];
}

/**
 * What makes a fix (#541 review R1): the registry capability that changes it, so whether the
 * reader gets a link is the kernel's own predicate (`roleMayUseCapability`, shared `roles.ts`)
 * rather than a hand-kept role table; `platform` for what only a platform administrator changes;
 * `member_self` for another member's own 我的智能体 setting, which no page of the reader's reaches
 * (review R2); `explained` for a state whose destination itself says whose step it is (a
 * definition mismatch: the system's drawer names the platform adoption or the workspace revision
 * still owed — #538), which any reader may open.
 */
type Fix =
  | { readonly kind: 'capability'; readonly name: FixCapability }
  | { readonly kind: 'platform' }
  | { readonly kind: 'member_self' }
  | { readonly kind: 'explained' };

type FixCapability =
  | 'request_connection'
  | 'grant_capability'
  | 'set_agent_policy'
  | 'install_pack'
  | 'publish_worker_definition'
  | 'publish_operation'
  | 'set_agent_profile'
  | 'reattach_gatekeeper';

const PLATFORM_FIX: Fix = { kind: 'platform' };
const MEMBER_SELF_FIX: Fix = { kind: 'member_self' };
const EXPLAINED_FIX: Fix = { kind: 'explained' };

function capabilityFix(name: FixCapability): Fix {
  return { kind: 'capability', name };
}

/** Whether `reader` may make `fix` — exactly what the kernel would authorize: the role predicate
 *  for the capability, plus `set_agent_profile`'s own rule (an owner edits anyone's profile; a
 *  member only their own, and only when the policy's `memberCanEditProfile` allows it). The reader
 *  fixing their own readiness is always editing their own profile. */
function readerCanFix(fix: Fix, reader: ReadinessReader | undefined): boolean {
  if (fix.kind === 'explained') return true;
  if (fix.kind !== 'capability') return false;
  const role = reader?.role ?? null;
  if (role === null) return true;
  if (!roleMayUseCapability(role, getCapability(fix.name))) return false;
  if (fix.name === 'set_agent_profile' && role !== 'owner') {
    return reader?.memberCanEditProfile !== false;
  }
  return true;
}

function linkFor(
  href: string | undefined,
  fix: Fix,
  reader: ReadinessReader | undefined,
): string | undefined {
  if (href === undefined || !readerCanFix(fix, reader)) return undefined;
  return href === reader?.currentHref ? undefined : href;
}

/** Legacy 245: the workspace's owners by the names they go by, for an ask only an owner answers —
 *  one without a name is 「所有者」, and a name said once. `undefined` when the read gave none. In
 *  Chinese a list with a name in it starts with a space, as the console's other sentences set a
 *  name apart. */
function ownerNames(reader: ReadinessReader, t: Translate): string | undefined {
  if (reader.owners === undefined || reader.owners.length === 0) return undefined;
  const nameless = t('所有者', 'an owner');
  const names = [...new Set(reader.owners.map((owner) => owner.displayName ?? nameless))];
  const last = names[names.length - 1] ?? nameless;
  const rest = names.slice(0, -1);
  const gap = reader.owners.some((owner) => owner.displayName !== null) ? ' ' : '';
  return t(`${gap}${names.join('、')}`, rest.length === 0 ? last : `${rest.join(', ')} or ${last}`);
}

/** What a reader who cannot make the fix themselves does instead — ask whoever can. */
function askFor(fix: Fix, reader: ReadinessReader, t: Translate): string | undefined {
  if (fix.kind === 'platform' || fix.kind === 'explained') return undefined;
  if (fix.kind === 'member_self') {
    return t('要这位成员自己重新勾选。', 'That member has to tick it again themselves.');
  }
  if (readerCanFix(fix, reader)) return undefined;
  const owners = ownerNames(reader, t);
  if (
    fix.name === 'set_agent_profile' &&
    reader.role !== null &&
    roleMayUseCapability(reader.role, getCapability(fix.name))
  ) {
    return t(
      `工作区策略不允许成员自己改「我的智能体」，请联系${owners ?? '工作区所有者'}。`,
      `The workspace policy does not let members edit My Agent themselves; ask ${owners ?? 'a workspace owner'}.`,
    );
  }
  // Who may, read from the registry (`lib/role-holders`), named with the console's role labels.
  // Where only an owner may, the owners are named (legacy 245); where another role may too, the
  // names would leave those people out, so the roles alone are said.
  const ownerOnly = holderRoles(fix.name).length === 0 ? owners : undefined;
  const who = capabilityHolders(fix.name, t, 'or');
  return t(
    `这一步要${who}来做，请联系${ownerOnly ?? '他们'}。`,
    `${who.charAt(0).toUpperCase()}${who.slice(1)} has to do this; ask ${ownerOnly ?? 'one of them'}.`,
  );
}

/** UX acceptance of #679 P3-4: with no Worker published, the shortest way to one is installing
 *  the ops-base pack, which ships a general ops Worker — but only an owner installs a pack
 *  (`install_pack`). Anyone else who may publish a Worker is sent to the 「Worker」 tab instead. */
function installsOpsBase(reader: ReadinessReader | undefined): boolean {
  return readerCanFix(capabilityFix('install_pack'), reader);
}

function missingFix(
  code: ExecutionReadinessMissingWire['code'],
  reader: ReadinessReader | undefined,
): Fix {
  switch (code) {
    case 'no_enabled_gate':
      return capabilityFix('request_connection');
    case 'no_grant':
      return capabilityFix('grant_capability');
    case 'excluded_by_policy':
      return capabilityFix('set_agent_policy');
    case 'no_published_worker':
      return capabilityFix(installsOpsBase(reader) ? 'install_pack' : 'publish_worker_definition');
    case 'no_worker_gate':
      return capabilityFix('publish_worker_definition');
    case 'excluded_by_profile':
      return capabilityFix('set_agent_profile');
    case 'disabled_by_platform':
      return PLATFORM_FIX;
    case 'definition_mismatch':
    // Legacy 675: the gate's own drawer says when, why, and that a platform administrator lifts it.
    case 'suspended_by_platform':
      return EXPLAINED_FIX;
    case 'detached':
      return capabilityFix('reattach_gatekeeper');
  }
}

/** Whose entry agent a gate reason is about: the reader's own (`me`) or another member's row on
 *  系统与授权's 「谁能用」 (`them`). */
export type ReasonSubject = 'me' | 'them';

function gateReasonFix(reason: GateUnreachableReason, about: ReasonSubject): Fix {
  switch (reason) {
    case 'excluded_by_profile':
      return about === 'me' ? capabilityFix('set_agent_profile') : MEMBER_SELF_FIX;
    case 'not_granted':
      return capabilityFix('grant_capability');
    case 'excluded_by_policy':
      return capabilityFix('set_agent_policy');
    case 'no_published_operation':
      return capabilityFix('publish_operation');
    case 'no_worker':
      return capabilityFix('publish_worker_definition');
    case 'disabled_by_platform':
      return PLATFORM_FIX;
    case 'definition_mismatch':
    case 'suspended_by_platform':
      return EXPLAINED_FIX;
    case 'detached':
      return capabilityFix('reattach_gatekeeper');
  }
}

/** For a reader who cannot fix `item` themselves: who to ask. `undefined` when they can (the link
 *  says where) or when nobody in the workspace can (`disabled_by_platform`'s own text says so). */
export function missingAsk(
  item: ExecutionReadinessMissingWire,
  reader: ReadinessReader,
  t: Translate,
): string | undefined {
  return askFor(missingFix(item.code, reader), reader, t);
}

/** `missingAsk` for one gate's `reason`. */
export function gateReasonAsk(
  reason: GateUnreachableReason,
  reader: ReadinessReader,
  t: Translate,
  about: ReasonSubject = 'me',
): string | undefined {
  return askFor(gateReasonFix(reason, about), reader, t);
}

/** One line explaining *why* this item is missing — never the raw `code`, never a bare id. */
export function missingCauseText(
  item: ExecutionReadinessMissingWire,
  gateNames: GateNameLookup,
  t: Translate,
  refusalKinds?: RefusalKindLookup,
): string {
  switch (item.code) {
    case 'no_enabled_gate':
      return t(
        '入口 agent 还没有任何可以作用的系统，先在系统接入启用一个门。',
        'Your entry agent has no system to act on yet — enable a gate under Systems first.',
      );
    case 'no_grant': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      if (name) {
        return t(
          `门「${name}」还没有授权给你的入口 agent。`,
          `Your entry agent has not been granted the “${name}” gate yet.`,
        );
      }
      // Audit P1-4: reads need no grant, so "no grant at all" next to a 可直接调用 chip read as a
      // contradiction — it is the write operations that are not granted.
      return t(
        '你的入口 agent 还没有任何门的写操作授权（只读操作不需要授权，可以直接用）。',
        'Your entry agent has no write grant on any gate yet (read operations need no grant and work already).',
      );
    }
    case 'no_published_worker':
      return t(
        '入口 agent 委派任务时找不到可用的 Worker。安装能力包 ops-base 就有一个通用运维 Worker，也可以自己发布一个 Worker 定义。',
        'Your entry agent finds no Worker to delegate to. Installing the ops-base pack adds a general ops Worker; a Worker definition of your own works too.',
      );
    case 'no_worker_gate':
      return t(
        '委派出去的 Worker 碰不到任何系统：在 Worker 定义里勾选已授权的门，再发布新版本。从能力包装的 Worker，可以在能力包页「把 Worker 接上系统」。',
        'A delegated Worker reaches no system: tick a granted gate in the Worker definition, then publish a new version. A Worker installed from a pack can be connected from the pack’s page (Connect the Worker to its systems).',
      );
    case 'excluded_by_profile': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      return name
        ? t(
            `门「${name}」在「我的智能体」里被取消了勾选，入口 agent 用不了它。`,
            `The “${name}” gate is unticked on My Agent, so your entry agent cannot use it.`,
          )
        : t(
            '有系统或 Worker 在「我的智能体」里被取消了勾选。',
            'A system or Worker is unticked on My Agent.',
          );
    }
    case 'excluded_by_policy': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      return name
        ? t(
            `门「${name}」已经授权给你，但工作区策略的门上限没有包含它。`,
            `The “${name}” gate is granted to you, but the workspace policy’s gate limit leaves it out.`,
          )
        : t(
            '工作区策略的门上限把一个已授权的系统排除在外。',
            'The workspace policy’s gate limit leaves a granted system out.',
          );
    }
    case 'disabled_by_platform': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      return name
        ? t(
            `门「${name}」的操作被平台管理员在「平台 · 集成」停用了，这不是工作区能修复的。`,
            `Operations on the “${name}” gate were disabled by a platform administrator under Platform · Integrations — a workspace cannot fix this.`,
          )
        : t(
            '一个系统的操作被平台管理员停用了，这不是工作区能修复的。',
            'A system’s operations were disabled by a platform administrator — a workspace cannot fix this.',
          );
    }
    case 'suspended_by_platform': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      return name
        ? t(
            `平台管理员暂停了门「${name}」，对它的每次调用都被拒绝。工作区里解除不了，要请平台管理员恢复。`,
            `A platform administrator suspended the “${name}” gate, so every call to it is refused. Nothing in this workspace lifts it; ask a platform administrator to resume it.`,
          )
        : t(
            '平台管理员暂停了一个系统，对它的每次调用都被拒绝。工作区里解除不了，要请平台管理员恢复。',
            'A platform administrator suspended a system, so every call to it is refused. Nothing in this workspace lifts it; ask a platform administrator to resume it.',
          );
    }
    // C-011: a published Worker still declares it.
    case 'detached': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      return name
        ? t(
            `工作区已断开「${name}」，但还有 Worker 在用它，对它的每次调用都被拒绝。`,
            `This workspace disconnected “${name}”, but a Worker still uses it, so every call to it is refused.`,
          )
        : t(
            '工作区断开了一个系统，但还有 Worker 在用它，对它的每次调用都被拒绝。',
            'This workspace disconnected a system a Worker still uses, so every call to it is refused.',
          );
    }
    case 'definition_mismatch': {
      const name = item.gateId ? gateNames.get(item.gateId) : undefined;
      const kind = item.gateId ? refusalKinds?.get(item.gateId) : undefined;
      if (kind === 'dropped') {
        return name
          ? t(
              `门「${name}」已不再提供其中一些已发布的操作，对它们的调用正被拒绝。`,
              `The “${name}” gate no longer provides some of its published operations, so calls to them are refused.`,
            )
          : t(
              '有系统已不再提供一些已发布的操作，对它们的调用正被拒绝。',
              'A system no longer provides some of its published operations, so calls to them are refused.',
            );
      }
      if (kind === 'mixed') {
        return name
          ? t(
              `门「${name}」已不再提供其中一些已发布的操作，另一些运行的定义和已发布的不一样，对它们的调用正被拒绝。`,
              `The “${name}” gate no longer provides some of its published operations and runs another definition for others, so calls to them are refused.`,
            )
          : t(
              '有系统已不再提供一些已发布的操作，另一些运行的定义和已发布的不一样，对它们的调用正被拒绝。',
              'A system no longer provides some of its published operations and runs another definition for others, so calls to them are refused.',
            );
      }
      return name
        ? t(
            `门「${name}」运行的定义和已发布的不一样，对其中的操作调用正被拒绝。`,
            `The “${name}” gate runs another definition than the published one, so calls to some of its operations are refused.`,
          )
        : t(
            '有系统运行的定义和已发布的不一样，对它的调用正被拒绝。',
            'A system runs another definition than the published one, so calls to it are refused.',
          );
    }
  }
}

/** Where "去修复" sends the reader for this missing item — `undefined` when there is nowhere a
 *  member or workspace owner can usefully go (`disabled_by_platform`: the only page that acts on it,
 *  平台 · 集成, refuses anyone who is not a platform admin outright — `routes.tsx`'s own
 *  `requireAdmin` — so this is text-only rather than a link most readers cannot open). */
export function missingLinkHref(
  item: ExecutionReadinessMissingWire,
  reader?: ReadinessReader,
): string | undefined {
  return linkFor(missingDestination(item, reader), missingFix(item.code, reader), reader);
}

function missingDestination(
  item: ExecutionReadinessMissingWire,
  reader: ReadinessReader | undefined,
): string | undefined {
  switch (item.code) {
    case 'no_enabled_gate':
      return hrefs.systems();
    case 'no_grant':
      return hrefs.access();
    case 'no_published_worker':
      return installsOpsBase(reader)
        ? hrefs.catalog(CATALOG_PACKS_TAB, OPS_BASE_PACK)
        : hrefs.catalog(CATALOG_WORKERS_TAB);
    case 'no_worker_gate':
      return hrefs.catalog(CATALOG_WORKERS_TAB);
    case 'excluded_by_profile':
      return hrefs.agent();
    case 'excluded_by_policy':
      return hrefs.modelsTab('agent');
    case 'disabled_by_platform':
      return undefined;
    // The system's own drawer says which Operations and whose step it is.
    case 'definition_mismatch':
    // Legacy 675: the drawer says when the platform suspended it and the reason it gave.
    case 'suspended_by_platform':
    // C-011: who disconnected it and when, and where an owner reconnects it.
    case 'detached':
      return item.gateId ? hrefs.gatekeeper(item.gateId) : hrefs.systems();
  }
}

/** The link's own label — names the destination page, never the internal code. `undefined` exactly
 *  when `missingLinkHref` is (`disabled_by_platform` — see that function's own doc comment). */
export function missingLinkLabel(
  item: ExecutionReadinessMissingWire,
  t: Translate,
  reader?: ReadinessReader,
): string | undefined {
  switch (item.code) {
    case 'no_enabled_gate':
      return t('去系统与授权', 'Go to Systems & access');
    case 'no_grant':
      return t('去系统与授权', 'Go to Systems & access');
    case 'no_published_worker':
      return installsOpsBase(reader)
        ? t('去安装 ops-base', 'Install ops-base')
        : t('去能力目录', 'Go to Catalog');
    case 'no_worker_gate':
      return t('去能力目录', 'Go to Catalog');
    case 'excluded_by_profile':
      return t('去我的智能体', 'Go to My Agent');
    case 'excluded_by_policy':
      return t('去模型与配额', 'Go to Models & Quotas');
    case 'disabled_by_platform':
      return undefined;
    case 'definition_mismatch':
      return t('看下一步', 'See what to do');
    case 'suspended_by_platform':
      return t('看暂停原因', 'See why it is suspended');
    case 'detached':
      return t('去重新接回', 'Reconnect it');
  }
}

/** Legacy 253 / 872: a gate the entry agent may reach (`direct` / `via_worker`) that does not answer
 *  now (`unreachable`) or refuses the platform's credentials (`unauthorized`) — calls to it fail,
 *  while the access itself is unchanged and works again once the gate does. One sentence for the
 *  readiness strip and the system card (the reader's chip and every member's row in 「谁能用」), so
 *  the two never disagree on a gate that is down. */
export function gateDownText(
  health: 'unreachable' | 'unauthorized',
  status: 'direct' | 'via_worker',
  t: Translate,
  about: ReasonSubject = 'me',
): string {
  const back =
    about === 'them'
      ? status === 'direct'
        ? t('这位成员的智能体照常可以直接调用它', 'their agent can call it directly again')
        : t(
            '这位成员的智能体照常可以委派 Worker 用它',
            'their agent can use it through a Worker again',
          )
      : status === 'direct'
        ? t('你的智能体照常可以直接调用它', 'your agent can call it directly again')
        : t('你的智能体照常可以委派 Worker 用它', 'your agent can use it through a Worker again');
  return health === 'unreachable'
    ? t(
        `门现在没有回应，调用它会失败；门恢复后，${back}。`,
        `The gate is not answering right now, so calls to it fail; once it is back, ${back}.`,
      )
    : t(
        `门拒绝了平台调用它用的凭据，调用它会失败；凭据对上后，${back}。`,
        `The gate rejects the credentials the platform calls it with, so calls to it fail; once they match again, ${back}.`,
      );
}

/** Console redesign M2: why one system is not usable by the entry agent (`gates[].reason`) — the
 *  same reason code `find_operations` hands the agent, so both say the same thing. `about` is whose
 *  entry agent: the reader's own (`me`, the default) or another member's row on 系统与授权's
 *  「谁能用」 (`them`), which must not say "you". */
export function gateReasonText(
  reason: GateUnreachableReason | undefined,
  t: Translate,
  about: ReasonSubject = 'me',
  /** `definition_mismatch` only: `refusalKind` of the gate's `definitionMismatch` (legacy 301). */
  refusal: RefusalKind = 'changed',
): string {
  if (about === 'them') {
    if (reason === 'not_granted') {
      return t(
        '写操作还没有授权给这位成员——需要工作区所有者授权（只读操作不需要授权）。',
        'Its write operations are not granted to this member yet — a workspace owner has to grant them (read operations need no grant).',
      );
    }
    if (reason === 'excluded_by_profile') {
      return t(
        '这位成员在自己的「我的智能体」里取消了勾选。',
        'This member unticked it on their own My Agent page.',
      );
    }
  }
  switch (reason) {
    case 'no_published_operation':
      return t('这个系统还没有已发布的操作。', 'This system has no published operation yet.');
    case 'not_granted':
      return t(
        '写操作还没有授权给你——需要工作区所有者授权（只读操作不需要授权）。',
        'Its write operations are not granted to you yet — a workspace owner has to grant them (read operations need no grant).',
      );
    case 'excluded_by_policy':
      return t(
        '工作区策略的门上限没有包含它。',
        'The workspace policy’s gate limit leaves it out.',
      );
    case 'excluded_by_profile':
      return t('你在「我的智能体」里取消了勾选。', 'You unticked it on My Agent.');
    case 'no_worker':
      return t(
        '没有能调用它的 Worker——需要发布一个挂了这个系统的 Worker。',
        'No Worker can call it — publish a Worker that includes this system.',
      );
    case 'disabled_by_platform':
      return t(
        '平台管理员在「平台 · 集成」停用了这个系统的操作，这不是工作区能修复的。',
        'A platform administrator disabled operations on this system under Platform · Integrations — a workspace cannot fix this.',
      );
    // Legacy 675: the gate's own drawer says when and why (`platformSuspension`).
    case 'suspended_by_platform':
      return t(
        '门被平台暂停：对它的每次调用都被拒绝，原因写在「系统与授权」里。工作区里解除不了，要请平台管理员恢复。',
        'The gate is suspended by the platform: every call to it is refused, and its details say why. Nothing in this workspace lifts it; ask a platform administrator to resume it.',
      );
    case 'detached':
      return t(
        '工作区已断开这个系统，对它的每次调用都被拒绝。',
        'This workspace disconnected the system, so every call to it is refused.',
      );
    case 'definition_mismatch':
      if (refusal === 'dropped') {
        return t(
          '门已不再提供这个系统已发布的操作，对它们的调用正被拒绝。',
          'The gate no longer provides this system’s published operations, so calls to them are refused.',
        );
      }
      if (refusal === 'mixed') {
        return t(
          '门已不再提供其中一些已发布的操作，其余运行的定义和已发布的不一样，对它们的调用正被拒绝。',
          'The gate no longer provides some of the published operations and runs another definition for the rest, so calls to them are refused.',
        );
      }
      return t(
        '门运行的定义和已发布的不一样，对它的调用正被拒绝。',
        'The gate runs another definition than the published one, so calls to it are refused.',
      );
    case undefined:
      return t('暂时用不了。', 'Not usable right now.');
  }
}

/** `undefined` for `disabled_by_platform` — see `missingLinkHref`'s own doc comment: 平台 · 集成
 *  refuses anyone who is not a platform admin, so a member or workspace owner reading this has
 *  nowhere useful to click through to. `definition_mismatch`, `suspended_by_platform` and `detached` link to
 *  the gate's own details only when `gateId` names it (the readiness strip, which lists every gate
 *  apart from its page); the system's own row and drawer, which already show them, pass none. */
export function gateReasonHref(
  reason: GateUnreachableReason,
  reader?: ReadinessReader,
  about: ReasonSubject = 'me',
  gateId?: string,
): string | undefined {
  return linkFor(gateReasonDestination(reason, gateId), gateReasonFix(reason, about), reader);
}

function gateReasonDestination(
  reason: GateUnreachableReason,
  gateId: string | undefined,
): string | undefined {
  switch (reason) {
    case 'no_published_operation':
      return hrefs.systems();
    case 'not_granted':
      return hrefs.access();
    case 'excluded_by_policy':
      return hrefs.modelsTab('agent');
    case 'excluded_by_profile':
      return hrefs.agent();
    case 'no_worker':
      return hrefs.catalog(CATALOG_WORKERS_TAB);
    case 'disabled_by_platform':
      return undefined;
    // Said on the system's own row and drawer (`DefinitionMismatchNotice`; legacy 675: the
    // 「平台已暂停」 tag and the suspension notice), so only a list of every gate links there.
    case 'definition_mismatch':
    case 'suspended_by_platform':
    case 'detached':
      return gateId !== undefined ? hrefs.gatekeeper(gateId) : undefined;
  }
}

export function gateReasonLink(reason: GateUnreachableReason, t: Translate): string | undefined {
  switch (reason) {
    case 'no_published_operation':
      return t('去系统与授权', 'Go to Systems & access');
    case 'not_granted':
      return t('去系统与授权', 'Go to Systems & access');
    case 'excluded_by_policy':
      return t('去模型与配额', 'Go to Models & Quotas');
    case 'excluded_by_profile':
      return t('去我的智能体', 'Go to My Agent');
    case 'no_worker':
      return t('去能力目录', 'Go to Catalog');
    case 'disabled_by_platform':
      return undefined;
    case 'definition_mismatch':
      return t('看下一步', 'See what to do');
    case 'suspended_by_platform':
      return t('看暂停原因', 'See why it is suspended');
    case 'detached':
      return t('去重新接回', 'Reconnect it');
  }
}

/** A stable React key for one `missing[]` entry — `code` alone collides when the same code
 *  appears without a `gateId` and with one (the handler already dedupes by `code:gateId`,
 *  `execution-readiness-handler.ts`'s own `missingByKey`, so this only needs to mirror that). */
export function missingKey(item: ExecutionReadinessMissingWire): string {
  return `${item.code}:${item.gateId ?? ''}`;
}
