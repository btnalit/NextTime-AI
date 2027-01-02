import { CREDENTIAL_LEFT_ON_GATE_VALUES, type CredentialLeftOnGate } from '@nexttime/shared';
import { HttpError } from './http-client.js';
import type { Translate } from './i18n.js';
import { ownEntry } from './own.js';

/**
 * lib/platform-errors: the platform plane's stable wire codes → the bilingual one-liner the
 * console shows inline for them (P-A1; `application/gateway/platform-handlers.ts`'s
 * `PlatformAdminError` union is the source of truth for the code list, and
 * `interfaces/http/auth-routes.ts` reuses three of them on `POST /api/auth/bind-api-key`).
 *
 * Same shape `BindApiKeyForm` already established for its own three codes: a mapped code renders
 * as a `field-error` next to the control that caused it, anything unmapped falls through to
 * `ErrorBanner` (which always prints the kernel's own message plus the raw code, so an unmapped
 * failure is still diagnosable from a screenshot). Never a `switch` inside a page — the users
 * page alone can raise ten of these from six different forms.
 *
 * S8 W1-A10 (i18n remainder + audit S14): every entry is `{zh, en}` now (`platformErrorMessage`
 * takes `t` and picks one), and `protected_admin` no longer names the `NEXTTIME_PLATFORM_ADMINS`
 * env var inline — an ordinary admin cannot act on it either way, and the operator who set it
 * already knows the variable's name.
 */
const PLATFORM_ERROR_MESSAGES: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  user_not_found: { zh: '找不到该用户', en: 'No such user' },
  workspace_not_found: { zh: '找不到该工作区', en: 'No such workspace' },
  membership_not_found: {
    zh: '该用户不在这个工作区',
    en: 'That user is not a member of this workspace',
  },
  // Legacy 730: a removed membership keeps the role it was removed with (the panel shows it read-
  // only; this is for a page opened before it was removed).
  membership_removed: {
    zh: '这条成员资格已停用（被移出），角色不能再改，什么也没有改。要让这位用户回到这个工作区，在「加入工作区」里重新加入，会新建一条成员资格。',
    en: 'This membership is disabled (removed), so its role cannot change, and nothing changed. To bring the user back to this workspace, add them under “Add to a workspace”, which makes a new membership.',
  },
  // #1198 review: removed and the user added back while the call waited — the user is a member
  // there again, as another membership the caller has not seen yet.
  membership_replaced: {
    zh: '这个页面读到这条成员资格之后，它被移出了，这位用户又被重新加入了这个工作区，现在是一条新的成员资格。什么也没有改；列表已重新读取，如果还要改，请对新的那条再操作一次。',
    en: 'Since this page read the membership, it was removed and the user added back to this workspace, as a new membership. Nothing changed; the list has been read again, so act on the new one if you still need to.',
  },
  login_taken: { zh: '这个登录名已被占用', en: 'That login is already taken' },
  already_member: { zh: '已经是该工作区的成员', en: 'Already a member of that workspace' },
  already_claimed: {
    zh: '该账户已设置密码，不能被合并',
    en: 'That account already has a password — it cannot be merged',
  },
  last_admin: {
    zh: '平台至少要留一位启用的平台管理员，不能停用或降级最后一位',
    en: 'The last active administrator cannot be disabled or demoted',
  },
  // C10 (console-completion-plan §2b): the kernel split "you cannot disable yourself" out of
  // `last_admin` into its own code; until a kernel carrying that split is deployed the older
  // `last_admin` copy above still shows, with the kernel's own `message` as the secondary line
  // (`PlatformError.tsx`) so the two cases stay distinguishable either way.
  self_disable: { zh: '不能停用自己', en: 'You cannot disable your own account' },
  last_owner: {
    zh: '不能移出或降级工作区的最后一位有效的所有者',
    en: 'The last owner of a workspace cannot be removed or demoted',
  },
  protected_admin: {
    zh: '这是由主机环境配置指定的管理员，不能在控制台里改',
    en: 'This administrator is set by the host configuration — it cannot be changed here',
  },
  weak_password: {
    zh: '密码不满足平台的最短长度要求',
    en: 'Password is shorter than the platform minimum',
  },
  invalid_login: {
    zh: '登录名不合法：3–64 个字符，只能用小写字母、数字和 . _ -',
    en: 'Invalid login — 3–64 characters of a-z 0-9 . _ -, e.g. alice',
  },
  workspace_disabled: { zh: '该工作区已停用', en: 'That workspace is disabled' },
  // S11 AA3a: `update_platform_settings` naming a trial workspace as the default.
  trial_workspace: {
    zh: '试验工作区不能设为默认工作区：新用户都会加入默认工作区',
    en: 'A trial workspace cannot be the default workspace — every new user joins the default',
  },
  // P-A2 (workspace configuration): the four codes the workspace capabilities add.
  user_disabled: {
    zh: '该用户已停用，不能作为所有者',
    en: 'That user is disabled and cannot be made an owner',
  },
  default_workspace: {
    zh: '默认工作区不能停用',
    en: 'The platform default workspace cannot be disabled — point the default at another workspace first',
  },
  unknown_model: { zh: '模型不在目录里', en: 'No such model in the catalog' },
  entry_model_not_allowed: {
    zh: '允许的模型列表必须包含入口模型；限制模型前要先设置入口模型',
    en: 'A non-empty allowed list must contain the entry model, and an entry model must be set before restricting',
  },
  // S6-A A1 (`purge_workspace`, console-completion-plan §5.2): the two 409s of the
  // preconditions. `default_workspace` (above) and `workspace_not_found` (top) are reused by it
  // verbatim.
  workspace_active: {
    zh: '该工作区仍在启用中，先停用（停用满 7 天后可清除）或等临时工作区到期',
    en: 'The workspace is still active — disable it first (purgeable 7 days later), or wait for a temporary one to expire',
  },
  retention_not_elapsed: {
    zh: '停用未满 7 天，还不能清除',
    en: 'Disabled less than 7 days ago — not purgeable yet',
  },
  // P-B1 (集成 Integrations): connectors, gate instances, external runtimes, and the workspace
  // "enable from platform catalog" flow.
  connector_not_found: { zh: '找不到该接入包', en: 'No such connector' },
  connector_mode_not_allowed: {
    zh: '通用类接入包（cli/ssh）不能设为平台预置',
    en: 'A generic cli/ssh connector cannot be set to platform preset',
  },
  gate_not_found: { zh: '找不到该门实例', en: 'No such gate instance' },
  trust_not_applicable: {
    zh: '只有 MCP 类型的实例可以设置信任级别',
    en: 'Only an MCP instance can be marked vetted',
  },
  runtime_not_found: { zh: '找不到该外部运行时会话', en: 'No such external runtime session' },
  gate_not_enabled: {
    zh: '该门实例尚未启用，工作区不能启用它',
    en: 'That gate instance is not enabled — a workspace cannot enable it',
  },
  connector_not_preset: {
    zh: '该接入包不是平台预置模式，工作区不能从目录启用它',
    en: 'That connector is not in platform-preset mode — a workspace cannot enable it from the catalog',
  },
  // P-B2a（门宿主 gate host）：管理员建实例、录入凭证的失败码。
  gate_id_taken: { zh: '这个门 ID 已被占用', en: 'That gate id is already taken' },
  gate_in_use: {
    zh: '还有工作区启用着这个实例，先禁用它们再删除',
    en: 'A workspace still has this instance enabled — disable it there first',
  },
  gate_not_hosted: {
    zh: '只有门宿主实例才能这样操作；打包的门由它自己的容器管理',
    en: 'Only a gate-host instance supports this — a packaged gate manages itself',
  },
  credential_mode_mismatch: {
    zh: '该实例不需要每人的凭证',
    en: 'This instance does not take a per-member credential',
  },
  // P1：门宿主实例归到按系统命名的接入包。
  connector_kind_mismatch: {
    zh: '这个接入包是另一种类型的，不能放这个实例：换一个名字新建，或选同类型的接入包',
    en: 'That connector is of another kind and cannot hold this instance — name a new one, or pick one of the same kind',
  },
  connector_packaged: {
    zh: '这个接入包属于一个打包的门，不能放门宿主实例：换一个名字新建',
    en: 'That connector belongs to a packaged gate and cannot hold a gate-host instance — name a new one',
  },
  // S11 P1-F: `create_gate_instance` named a preset this platform version does not ship (the
  // console only offers what `list_connector_presets` lists — a stale tab after a downgrade).
  connector_preset_not_found: {
    zh: '这个平台版本没有这个接入预设，什么也没创建：刷新页面后重新选择',
    en: 'This platform version does not ship that connector preset — nothing was created; reload the page and choose again',
  },
  gate_not_ready: {
    zh: '门宿主尚未接管该实例，请稍候',
    en: 'The gate host has not taken over this instance yet — wait a moment',
  },
  gate_not_linked: {
    zh: '这个工作区还没有启用该实例',
    en: 'This workspace has not enabled that instance',
  },
  // S8 W2-U1 (audit J4): `preview_gate_instance_enable` blocks the confirm before this can fire in
  // the ordinary flow — kept as a defense-in-depth mapping for the race (another tab enables a
  // second matching Gatekeeper between the preview and the confirm).
  ambiguous_existing_gatekeeper: {
    zh: '工作区里有不止一个门与该实例端点相同，无法确定关联哪一个；先在已注册系统里合并或清理重复的注册',
    en: 'More than one gate in this workspace shares that endpoint — merge or clean up the duplicates in Registered systems first',
  },
  // L4-13 (S10 K4): the existing Gatekeeper at this endpoint is already linked to another gate
  // instance (the same endpoint redeployed under a new gate id). Nothing was written.
  gatekeeper_already_linked: {
    zh: '这个端点上已有的门已经关联到另一个平台门实例；一个门只能关联一个实例，本次没有写入任何内容。请先解除旧实例的关联',
    en: 'The existing gate at this endpoint is already linked to another platform gate instance — one gate takes one instance, and nothing was written. Remove the old instance’s link first',
  },
  // P0b (one landing path): `create_connection` at an address this workspace already connected —
  // a second Gatekeeper there was leftover 73's duplicate. Nothing was written, the minted secret
  // included (legacy 382): the gate there keeps its own.
  endpoint_already_connected: {
    zh: '这个工作区已经接入了这个地址上的门，没有再接一次，什么也没保存——这里生成的连接密钥也没有保存，那个门用的仍是它原来的密钥。到「系统与授权」打开它：要更新清单点「重新读取门的清单」；如果已经把这次的新密钥配到了门上，门会连不上，在「连接密钥」标签里「重新签发连接密钥」，把签发的密钥换到门上',
    en: 'This workspace already connected the gate at this address, so nothing was saved — not the connection secret generated here either; that gate still uses its own. Open it in Systems & access: “Re-read the gate’s manifest” updates its manifest; if you already put this new secret on the gate, it will not connect — use “Connection secret” → “Issue a new connection secret” and put that one on the gate instead',
  },
  // P0b (leftover 118 remainder ①): the platform administrator suspended this self-connected gate;
  // enabling the platform instance at its address (or re-reading its manifest) would get around
  // that. Nothing was written.
  self_connection_suspended: {
    zh: '平台管理员暂停了这个工作区自己接入的门，暂停期间不能启用同地址的平台实例，也不能重新读取它的清单；本次没有写入任何内容。需要平台管理员解除暂停',
    en: 'The platform administrator suspended this self-connected gate — while it is suspended, the platform instance at its address cannot be enabled and its manifest cannot be re-read. Nothing was written; the platform administrator can lift it',
  },
  // Legacy 377 (review #493 on #620): mostly the workspace enabled the catalog instance at that
  // address after this list was read, and the gate now comes from it; a purged workspace is the
  // other way it goes. The kernel does not say which, so the likely one leads.
  self_connection_not_found: {
    zh: '这个门已不在「自己接入的门」里：多半是工作区从目录启用了同地址的平台实例，它已改由那个实例接入（也可能是工作区已被清除）。本次没有写入任何内容；刷新列表，到「门实例」里看那个实例',
    en: 'This gate is no longer self-connected: most likely the workspace enabled the platform instance at the same address and the gate now comes from that instance (or the workspace was purged). Nothing was written; refresh the list and look at that instance under Gate instances',
  },
  // S8 W3-K1 (leftover 79, closing wave C6, G3); legacy 214 narrowed it: the Gatekeeper sits at a
  // platform gate instance's address but was never enabled from the catalog (a CLI registration),
  // so neither the instance's announcement nor the gate's own description is its manifest. A gate
  // the workspace connected itself re-syncs from its own description instead.
  no_announced_manifest: {
    zh: '这个门在平台门实例的地址上，但不是从能力目录启用的，没有可对齐的清单；请到能力目录启用这个平台门',
    en: 'This gate is at a platform gate instance’s address but was never enabled from the catalog, so there is no manifest to align with — enable that platform gate from the catalog',
  },
  // Legacy 214: re-reading the gate's own manifest was asked of a Gatekeeper enabled from a platform
  // gate instance (the link appeared between page load and the click). Nothing was written.
  gatekeeper_linked: {
    zh: '这个门是从平台门实例启用的，要按平台公告对齐，不能直接读门的清单；本次没有写入任何内容。请用「与门公告对齐」',
    en: 'This gate was enabled from a platform gate instance — it aligns with the platform’s announcement, not the gate’s own description, and nothing was written. Use “Align with the gate’s announcement”',
  },
  // R-18 (D-18): the manifest shown is no longer the one that would be applied — a workspace
  // enable / refresh after an administrator confirmed a newer manifest, or a platform confirm
  // after the gate announced again. Nothing was written; reload and look again.
  manifest_changed: {
    zh: '门的清单在你查看之后变了，没有写入任何内容；请重新打开查看',
    en: "The gate's manifest changed after you looked at it — nothing was written; open it again to review",
  },
  // Review #493 on #583: an Operation draft was revised in place (its proposer re-proposing, a gate
  // re-import) after it was read — discarding or publishing it would have acted on content the
  // reader never saw. Review #493 on #764 (F1): the same for a Skill / Procedure draft discarded
  // and proposed again under the version reviewed. Nothing was written; the catalog reloads it.
  draft_changed: {
    zh: '这份草稿在你查看之后被修改过，本次没有写入任何内容。请先看它现在的内容，再决定是否操作',
    en: 'This draft was changed after you looked at it — nothing was written. Look at what it says now before acting on it',
  },
  // Legacy 742: `publish_worker_definition` on a draft below the family's published version — it
  // would come after a newer one. Nothing was published; the page reloads and says so on the draft.
  draft_superseded: {
    zh: '这个定义已经发布了比这份草稿更新的版本，再发布它，旧内容会排到新版本后面，所以本次没有发布。要用这份内容，修改这份草稿并保存，它会成为下一版；不需要就丢弃它',
    en: 'This definition already has a published version newer than this draft; published now, the older content would come after it, so nothing was published. To use this content, edit the draft and save it — it becomes the next version; otherwise discard it',
  },
  // Legacy 300: a publish / install named the version the person looked at, and what it would
  // write now is a newer one (another draft under the same Skill or Procedure, a newer module
  // index). Nothing was written; the page reloads it.
  version_changed: {
    zh: '在你查看之后它有了新版本，本次没有写入任何内容。请先看最新版本，再决定是否操作',
    en: 'A newer version appeared after you looked at it — nothing was written. Look at the latest version before acting on it',
  },
  // Legacy 1153 (`update_gate_instance` `changeScopeAllowed`).
  change_scope_not_applicable: {
    zh: '这个门没有报告它能改动哪些项目，设不了；没有写入任何内容。门升级到同一版本并重新上报后再设',
    en: 'This gate does not report which projects it could change, so none can be set — nothing was written. Set them once the gate runs the same version and has announced itself again',
  },
  change_scope_platform_project: {
    zh: '选中的项目里有平台自己的 compose 项目，门永远不会改动它；没有写入任何内容。刷新页面会标出是哪一个，再重新勾选保存',
    en: "The selection includes the platform's own compose project, which the gate never changes — nothing was written. Reload the page to see which one it is, then pick and save again",
  },
  // Legacy 1164 (`update_gate_instance` `logScopeAllowed`).
  log_scope_not_applicable: {
    zh: '这个门的版本还不按名单限制日志，不能点名，只能从已有的名单里去掉；没有写入任何内容。门升级到同一版本并重新上报后再点名',
    en: 'This version of the gate does not limit logs by a list, so no service can be named — only taken off the list it has; nothing was written. Name services once the gate runs the same version and has announced itself again',
  },
  no_pending_manifest: {
    zh: '这个门实例没有待确认的公告清单',
    en: 'This gate instance has no announced manifest awaiting confirmation',
  },
  // R-60: the ontology draft was proposed against a published version that is no longer the
  // family's latest — publishing it would drop what the newer version added. Nothing was
  // published; the proposer proposes again from the current version (or discards this draft).
  ontology_base_moved: {
    zh: '这份草稿提出之后，该本体又发布了新版本；本次没有发布任何内容。请基于当前版本重新提议，或丢弃这份草稿',
    en: 'A newer version of this ontology was published after this draft was proposed — nothing was published. Propose the change again from the current version, or discard this draft',
  },
  // Legacy 530: a draft of the platform's own ontology family, which only the platform publishes.
  ontology_family_reserved: {
    zh: '这是平台自带的本体，只由平台升级时更新；本次没有写入任何内容。请把你的类型放进工作区自己的本体，并丢弃这份草稿',
    en: 'This is the platform’s own ontology, updated only by a platform upgrade — nothing was written. Declare your types in an ontology of the workspace’s own, and discard this draft',
  },
  // I-P1 (S10 P0): an ObjectType / ActionType name in this version is already declared by another
  // published ontology family of the workspace. Nothing was published; rename the type, or change
  // the family that owns it.
  ontology_namespace_conflict: {
    zh: '这个版本里有对象类型或动作类型与本工作区另一个已发布的本体族重名；本次没有发布任何内容。请改名，或改动拥有该类型的那个本体族',
    en: 'An object type or action type in this version is already declared by another published ontology family in this workspace — nothing was published. Rename it, or change the family that owns it',
  },
  // Legacy 303: a link type's domain or range names an object type no published ontology family
  // of the workspace declares — this version's own, or another family's naming a type this
  // version drops. Nothing was published.
  ontology_link_endpoint_undeclared: {
    zh: '这个版本里有关系类型的 domain 或 range 写的对象类型，工作区里没有任何已发布的本体声明它，或者这个版本去掉了别的本体的关系类型还在用的对象类型；本次没有发布任何内容。「技术细节」里写着是哪个关系类型和对象类型：改正关系类型或补上对象类型；是别的本体在用的，先改那个本体',
    en: 'A link type’s domain or range in this version names an object type no published ontology in this workspace declares, or this version drops an object type another ontology’s link type still uses — nothing was published. The technical details name the link type and object type: correct the link type or declare the object type; if another ontology uses it, change that ontology first',
  },
  // Legacy 705: installing a pack (or a module) whose link type ends on an object type of an
  // ontology family outside what the pack builds on — the platform's own ontology, its own
  // families, the packs it requires. Nothing was installed; the pack itself needs the requirement.
  ontology_link_endpoint_outside_requires: {
    zh: '这个能力包的关系类型连到了它没有声明依赖的本体里的对象类型；能力包只能连到平台自带的本体、它自己的本体和它依赖的能力包的本体，所以本次没有安装任何内容。「技术细节」里写着是哪个关系类型、哪个本体：这要改能力包本身（在 requires.packs 里加上那个能力包），需要平台管理员处理',
    en: 'A link type of this pack ends on an object type of an ontology it does not declare it builds on; a pack may only link to the platform’s own ontology, its own ontologies and those of the packs it requires, so nothing was installed. The technical details name the link type and the ontology: the pack itself needs changing (add that pack to its requires.packs); it needs a platform administrator',
  },
  // Legacy 938: a name this version gives an object, link or action type, or an identity key, that
  // the workspace has not published is blank, carries a character nobody can see (a line break
  // among them), or names an object type `*`. Nothing was written; the kernel's text, under the
  // technical details, says which name by where it is.
  invalid_ontology_name: {
    zh: '这个版本里有类型名或标识键是空白的、含有看不见的字符（换行、控制字符、零宽字符、会颠倒文字方向的字符），或者把对象类型叫作「*」（关系类型的两端把「*」当作任意对象类型），所以没有写入任何内容。「技术细节」里写着是哪一个：改成一行看得见的名字后重新提议。本工作区已经发布过的名字照常可用',
    en: 'A type name or identity key in this version is blank, carries a character you cannot see (a line break, a control, zero-width or text-reversing character), or names an object type “*” (a link type’s ends read “*” as any object type), so nothing was written. The technical details say which one: rename it to visible text on one line and propose it again. Names this workspace has already published keep working',
  },
  // Legacy 145: `propose_entry_template_upgrade`. Nothing was proposed in either.
  entry_template_current: {
    zh: '当前生效的入口定义已经和平台模板一致，没有可生成的草稿',
    en: 'The entry definition in use already matches the platform template — there is no draft to propose',
  },
  entry_template_changed: {
    zh: '在你查看之后，平台模板或当前生效的入口版本变了，本次没有生成草稿。已重新读取，请再看一遍差异',
    en: 'The platform template or the entry version in use changed after you looked — no draft was proposed. It has been read again; look at the difference once more',
  },
  // S11 P1-D: a Skill name another Skill already has published in this workspace (a Worker mounts
  // Skills by name, so a name has one Skill) — `publish_skill`, a pack's install review and
  // install. Nothing was published.
  skill_name_conflict: {
    zh: '工作区里已经有另一个同名的 Skill 在用；Worker 按名字挂载 Skill，同名会让它挂错，所以本次没有发布任何内容。请改名，或先停用另一个',
    en: 'Another Skill of this name is already in use in this workspace; a Worker mounts Skills by name, so two of one name would mix them up — nothing was published. Rename it, or deprecate the other one first',
  },
  // S11 W1a E2-0: `propose_skill{skillId}` / `propose_procedure{procedureId}` — the family's
  // latest version is still a draft, or a Skill's next version under another name. Nothing was
  // proposed.
  draft_pending: {
    zh: '它的最新版本还是一份没有发布、也没有丢弃的草稿；发布总是取最新版本，再提议一份会顶替那份草稿，所以这次没有提议。先发布那份草稿，或由它的提议者丢弃、由工作区所有者或在用版本的提议人拒绝，再提议新版本',
    en: 'Its latest version is still a draft that has been neither published nor discarded; publishing always takes the latest version, so another draft would take its place — nothing was proposed. Publish that draft first, or have its proposer discard it, or the workspace owner or the proposer of the version in use reject it, then propose the new version',
  },
  skill_name_changed: {
    zh: '新版本要沿用这个 Skill 的名称：Worker 按名称挂载 Skill，旧版本也仍是已发布的，换了名称挂载它的 Worker 就会停在旧版本，所以这次没有提议。要用别的名称，就另存为一个新的 Skill 再提议',
    en: 'A new version keeps this Skill’s name: a Worker mounts Skills by name and the earlier version stays published, so under another name the Workers that mount it would stay on the old version — nothing was proposed. To use another name, save it as a new Skill',
  },
  // S11 P1 (`application/change-plan`): the module install path's two refusals, and P1-B's install
  // record rollback. Nothing was written in any of them.
  change_confirmation_required: {
    zh: '这次改动里有会改变权限边界的项（例如新增或去掉一个动作类型），要逐项确认后才能进行；本次没有写入任何内容',
    en: 'Part of this change moves an authority boundary (such as adding or taking out an action type) and has to be confirmed item by item — nothing was written',
  },
  change_plan_changed: {
    zh: '在你查看之后，要改动的内容或工作区里的现状变了，本次没有写入任何内容。刷新后重新查看，再决定是否继续',
    en: 'What would change, or what the workspace has now, moved after you looked — nothing was written. Refresh, look again, then decide',
  },
  change_segment_not_found: {
    zh: '这个工作区里没有这条安装记录，它可能属于另一个工作区。回到「安装记录」重新选择',
    en: 'This workspace has no such install record — it may belong to another workspace. Pick it again from Install records',
  },
  change_segment_rolled_back: {
    zh: '这条安装记录已经撤销过了，本次没有写入任何内容。刷新后查看它现在的状态',
    en: 'This install record was already rolled back — nothing was written. Refresh to see where it stands now',
  },
  change_rollback_conflict: {
    zh: '其中有改动现在撤销不了（之后又被改过、要退回的那一版已经不在，或类型名已被别的本体占用），本次没有写入任何内容。刷新后按撤销预览里列出的原因处理',
    en: 'Some of its changes cannot be rolled back now (changed again since, the version to return to is gone, or a type name is taken by another ontology) — nothing was written. Refresh and deal with the reasons the rollback preview lists',
  },
  // S11 AA4a (`application/change-plan/admin-proposal-segments.ts`): the owner's review of an admin
  // proposal's segment in 审批中心 · 管理员提案. Nothing was written in any of them.
  admin_proposal_segment_not_found: {
    zh: '这个工作区没有这份管理员提案，它可能是发给另一个工作区的，本次没有写入任何内容。回到「管理员提案」重新选择',
    en: 'This workspace has no such admin proposal — it may be addressed to another workspace. Nothing was written. Pick it again from Admin proposals',
  },
  admin_proposal_segment_not_open: {
    zh: '这份管理员提案已经有了决定（应用、拒绝、被撤回或已撤销），本次没有写入任何内容。刷新后查看它现在的状态',
    en: 'This admin proposal has been decided already (applied, rejected, withdrawn or rolled back) — nothing was written. Refresh to see where it stands now',
  },
  admin_proposal_segment_blocked: {
    zh: '其中有内容在本工作区里对不上（名字已被占用、要用的系统没启用等），本次没有写入任何内容。按审阅里列出的原因处理后再应用，或拒绝它',
    en: 'Part of it does not fit this workspace (a name is taken, a system it needs is not enabled, …) — nothing was written. Deal with the reasons the review lists, then apply it, or reject it',
  },
  admin_proposal_segment_unchanged: {
    zh: '工作区里已经是它提议的样子，没有要应用的内容，本次没有写入任何内容。不需要它的话可以拒绝',
    en: 'The workspace already is as it proposes, so there is nothing to apply — nothing was written. Reject it if it is not needed',
  },
  // S11 AA5g-2: a segment asking for a pack install is answered by installing the pack.
  admin_proposal_segment_is_pack_install: {
    zh: '这份管理员提案请求安装一个能力包，要用能力包自己的安装审阅来安装，不能按普通提案应用。本次没有写入任何内容。在提案里点「安装…」',
    en: 'This admin proposal asks to install a pack, which installs through the pack’s own install review, not as an ordinary proposal. Nothing was written. Use Install… on the proposal',
  },
  admin_proposal_pack_mismatch: {
    zh: '这份管理员提案请求的是另一个能力包、另一个版本，或这个版本当时的内容（能力包可能已经有了新版本，或内容被换过），本次没有写入任何内容。可以拒绝它，或在「能力包」页安装现在的版本',
    en: 'This admin proposal asks for another pack, another version, or that version’s content as it was then (the pack may have a newer version or replaced content now) — nothing was written. Reject it, or install the current version from Packs',
  },
  platform_segment_not_applied: {
    zh: '这份管理员提案还有平台部分（例如新建一个门宿主实例），要等平台管理员先应用它；平台部分被拒绝或撤销后，这一部分就不能再应用了。本次没有写入任何内容',
    en: 'This admin proposal also has a platform part (a new gate-host instance, say) that a platform administrator has to apply first; once that part is rejected or rolled back, this one can no longer be applied. Nothing was written',
  },
  platform_segment_changed: {
    zh: '平台部分建好的门宿主实例之后在平台上被改过或删掉了，和你审阅的已经不一样，本次没有写入任何内容。可以拒绝它；要应用的话，需要平台管理员先改回原样',
    en: 'A gate-host instance its platform part created was changed or deleted on the platform since, so it is not what you reviewed — nothing was written. Reject it; a platform administrator can put it back as it was',
  },
  // S11 AA4b (`application/change-plan/admin-proposals.ts`, `platform-segments.ts`): 平台 · 管理员提案
  // and its 平台变更记录. Nothing was written in any of them.
  admin_proposal_not_found: {
    zh: '平台上没有这份管理员提案，本次没有写入任何内容。回到「管理员提案」重新选择',
    en: 'The platform has no such admin proposal — nothing was written. Pick it again from Admin proposals',
  },
  admin_proposal_not_open: {
    zh: '这份管理员提案已经没有待决定的部分（都已应用、拒绝、撤回或撤销），本次没有写入任何内容。刷新后查看它现在的状态',
    en: 'No part of this admin proposal is still awaiting a decision (each was applied, rejected, withdrawn or rolled back) — nothing was written. Refresh to see where it stands now',
  },
  platform_change_segment_not_found: {
    zh: '平台上没有这条平台变更记录，本次没有写入任何内容。回到「平台变更记录」重新选择',
    en: 'The platform has no such platform change record — nothing was written. Pick it again from Platform change records',
  },
  platform_change_drifted: {
    zh: '它建的门宿主实例在应用之后又被改过，和撤销预览里看到的不一样了，本次没有写入任何内容。刷新后看哪里改了：先在「集成 → 门实例」改回原样，或手动处理',
    en: 'A gate-host instance it created was changed after it was applied, so it is not what the rollback preview showed — nothing was written. Refresh to see what changed: put it back as it was under Integrations → Gate instances first, or deal with it by hand',
  },
  dependent_segments_applied: {
    zh: '这份管理员提案的工作区部分已经在工作区里应用了，它们要用这些门宿主实例，所以不能撤销，本次没有写入任何内容。请这些工作区的所有者先在「安装记录」撤销它们',
    en: 'Workspace parts of this admin proposal were applied and use these gate-host instances, so it cannot be rolled back — nothing was written. Ask those workspaces’ owners to roll theirs back in Install records first',
  },
  platform_change_segment_rolled_back: {
    zh: '这条平台变更记录已经撤销过了，本次没有写入任何内容。刷新后查看它现在的状态',
    en: 'This platform change record was already rolled back — nothing was written. Refresh to see where it stands now',
  },
  // S7-E (`application/platform/runtime.ts`): the 运行层 page's refusals. Nothing changed in any of
  // them. The allowlist is the host's configuration, so the operator is who widens it.
  image_not_in_inventory: {
    zh: '这个镜像不在已构建的镜像列表里，没有设为活动；先在主机或 CI 上构建它（见运维手册），再回来设置',
    en: 'That image is not in the list of built images, so it was not set active — build it on the host or in CI first (see the operations runbook), then come back',
  },
  image_not_allowed: {
    zh: '这个镜像不在运行层的镜像允许列表里，用它启动的容器都会被拒绝，所以没有改动；请能登录主机的人把它加进主机配置的允许列表后再试',
    en: 'That image is not in the runtime’s image allowlist — every container started from it would be refused, so nothing changed. Ask the operator to add it to the host’s allowlist, then retry',
  },
  // STATUS leftover 422: the image was built before the whitelist start's mount layout.
  runtime_image_incompatible: {
    zh: '这个镜像是本版之前构建的，和现在的挂载布局对不上，用它起不了任何容器，所以没有改动；把本版构建的镜像设为活动（清单里还没有的话，先在主机上构建运行层镜像）',
    en: 'That image was built before this release’s mount layout — no container can start from it, so nothing changed. Set an image built from this release active (build the runtime image on the host first if the list has none)',
  },
  runtime_unreachable: {
    zh: '连不上运行层（worker-supervisor），没有做任何改动；稍后重试，反复出现时到「运行状态」查看它是否在运行',
    en: 'The runtime (worker-supervisor) could not be reached, so nothing changed — retry shortly; if it keeps happening, check under Status whether it is running',
  },
  no_previous_settings_version: {
    zh: '平台设置的历史里没有另一个活动镜像可以回滚，没有改动',
    en: 'The platform settings history has no other active image to roll back to, so nothing changed',
  },
};

/** The bilingual message for a platform capability failure, or `null` when the code is not one of
 *  ours (a transport failure, a 403, an unmapped kernel code) and the caller should fall back to
 *  `ErrorBanner`. A pure helper, not a component — takes `t` from its caller. */
/** UX acceptance of #620 (P2-3): `endpoint_already_connected` naming the system already at that
 *  address (`details.gatekeeperName`) — the 系统与授权 cards show names, not addresses, so the
 *  sentence above alone cannot say which card. Without a name (`details` is additive,
 *  docs/wire-contract-conventions.md) it is that sentence. */
export function endpointAlreadyConnectedMessage(name: string | null, t: Translate): string {
  if (name === null) {
    const entry = ownEntry(PLATFORM_ERROR_MESSAGES, 'endpoint_already_connected');
    return entry ? t(entry.zh, entry.en) : '';
  }
  return t(
    `这个地址已经接入为「${name}」，没有再接一次，什么也没保存——这里生成的连接密钥也没有保存，「${name}」用的仍是它原来的密钥。在「系统与授权」里找到「${name}」：要更新清单点「重新读取门的清单」；如果已经把这次的新密钥配到了门上，门会连不上，在「连接密钥」标签里「重新签发连接密钥」，把签发的密钥换到门上`,
    `This address is already connected as “${name}”, so nothing was saved — not the connection secret generated here either; “${name}” still uses its own. Find “${name}” in Systems & access: “Re-read the gate’s manifest” updates its manifest; if you already put this new secret on the gate, it will not connect — use “Connection secret” → “Issue a new connection secret” and put that one on the gate instead`,
  );
}

/** UX review of #1769: a `create_connection` refusal whose credential may still be on the gate
 *  (`details.credentialLeftOnGate`), and which way; `null` for any other error, and for a value
 *  this console does not know. */
export function credentialLeftOnGateOf(err: unknown): CredentialLeftOnGate | null {
  const left = err instanceof HttpError ? err.details?.credentialLeftOnGate : undefined;
  return CREDENTIAL_LEFT_ON_GATE_VALUES.find((value) => value === left) ?? null;
}

/** The line shown under such a refusal: its own copy can say nothing was saved. */
export function credentialLeftOnGateMessage(left: CredentialLeftOnGate, t: Translate): string {
  return left === 'stored'
    ? t(
        '凭证已经存到门上，没能撤回：到门上清掉它，或者用同一个连接密钥再接一次，新存的会覆盖它。',
        'The credential was stored on the gate and could not be withdrawn: clear it on the gate, or connect again with the same connection secret — the new one overwrites it.',
      )
    : t(
        '门可能已经存下了凭证，没能撤回：到门上清掉它，或者用同一个连接密钥再接一次，新存的会覆盖它。',
        'The gate may have stored the credential, and it could not be withdrawn: clear it on the gate, or connect again with the same connection secret — the new one overwrites it.',
      );
}

/** #1198 UX P2: the membership acted on is not the one on screen any more — removed meanwhile
 *  (`membership_removed`) or removed and the user added back (`membership_replaced`). The caller
 *  reads the user again, so the row turns read-only (or becomes the new one) and the workspace is
 *  back in 加入工作区 — what the message points at. */
export function isStaleMembershipError(err: unknown): boolean {
  return (
    err instanceof HttpError &&
    err.kind === 'capability_error' &&
    (err.code === 'membership_removed' || err.code === 'membership_replaced')
  );
}

/** Legacy 733: refused because the membership was removed after the drawer read it — once the
 *  drawer has read the user again, the row's own read-only note says the same thing, so the row
 *  shows one line instead of the refusal and the note side by side. */
export function isMembershipRemovedError(err: unknown): boolean {
  return (
    err instanceof HttpError && err.kind === 'capability_error' && err.code === 'membership_removed'
  );
}

export function platformErrorMessage(err: unknown, t: Translate): string | null {
  if (!(err instanceof HttpError) || err.kind !== 'capability_error') return null;
  if (err.code === undefined) return null;
  const entry = err.code !== undefined ? ownEntry(PLATFORM_ERROR_MESSAGES, err.code) : undefined;
  return entry ? t(entry.zh, entry.en) : null;
}

/** The tooltip an env-listed administrator's disabled affordances carry (design §6.6: those
 *  accounts are always administrators and the page must say why it will not act on them). A pure
 *  helper, not a component — takes `t` from its caller. */
export function envAdminTitle(t: Translate): string {
  return t('由主机环境配置指定的管理员', 'Administrator set by the host configuration');
}

/** `create_user`'s login rule, mirrored client-side so the field can say so before the kernel
 *  does (`platform-handlers.ts` `LOGIN_PATTERN`). */
export const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;

/** `create_gate_instance`'s `gateId` rule, mirrored client-side (`capabilities.ts`'s own regex on
 *  that param — becomes the instance's `GATE_ID` and its gate-host path). */
export const GATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
