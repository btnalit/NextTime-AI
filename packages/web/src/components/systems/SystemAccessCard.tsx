import type {
  ExecutionReadinessGateWire,
  ExecutionReadinessWire,
  PublishManifestResultWire,
  RefreshOperationGovernanceResultWire,
  Role,
  RotateConnectionSecretResultWire,
} from '@nexttime/shared';
import { useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { DraftAsRead, ManifestPublishPlan } from '../../lib/connections.js';
import { isDraftChangedError } from '../../lib/errors.js';
import { actionKindTagText, shortId } from '../../lib/format.js';
import {
  type GatekeeperDetail,
  gateGrantMakesApprover,
  operationKey,
} from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { transportKindLabel } from '../../lib/labels.js';
import { hrefs, navigate } from '../../lib/router.js';
import { GrantGateDrawer } from '../access/GrantGateDrawer.js';
import { ConnectionSecretReveal } from '../connect/ConnectionSecretReveal.js';
import { DefinitionMismatchNotice } from '../connect/DefinitionDrift.js';
import { ManifestPublishResultNotice } from '../connect/GateOwnedParams.js';
import { type FirstPublish, firstPublishConsequence } from '../connect/GovernanceChange.js';
import { RefreshOperationGovernanceConfirm } from '../connect/RefreshOperationGovernanceConfirm.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { RefChip } from '../kit/ref-chip.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';
import { StatusChip } from '../kit/status-chip.js';
import { FixHint, useReadinessReader } from '../readiness/FixHint.js';
import {
  type ReadinessReader,
  type ReasonSubject,
  gateDownText,
  gateReasonAsk,
  gateReasonHref,
  gateReasonLink,
  gateReasonText,
  refusalKind,
} from '../readiness/readiness-copy.js';
import { announceReadinessChange, gateHealthDown } from '../readiness/useExecutionReadiness.js';
import { GateAddressChangeSheet } from './GateAddressChangeSheet.js';
import { GovernanceDriftNotice } from './GovernanceDriftNotice.js';

/** A plain "more actions" glyph — this file is not `components/kit/*`, but its own overflow
 *  trigger only needs `kit/button`'s bare label slot, not `components/ui/Icon` (which would add a
 *  fresh `components/ui/*` import this already-migrated page has no other reason to carry — see
 *  `scripts/guards/legacy-ui-importers.json`). Hand-rolled the same way `kit/ref-chip`/`kit/toast`
 *  draw their own icons rather than importing the legacy set. */
function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

export interface SystemAccessGranteeRow {
  readonly grantId: string;
  readonly principalId: string;
  /** Known from the owner/operator directory read; omitted for the self-only row a plain member
   *  sees (`RefChip` then self-resolves it through `resolve_refs`). */
  readonly principalName?: string;
  /** From the same directory read — drives the R-39 approver disclosure (`gateGrantMakesApprover`):
   *  an operator grantee is also an approver of every action on this gate. Omitted with the name. */
  readonly principalRole?: Role;
}

export interface SystemAccessHealth {
  /** Linked to a platform gate instance (`list_available_gate_instances`) — `false` for a gate
   *  registered directly (`create_connection`/`直接注册门`). */
  readonly linked: boolean;
  /** A linked gate's instance health (the catalog's stored value); legacy 253: for a gate the
   *  workspace connected itself, its live probe (`execution_readiness` with `includeGateHealth`)
   *  once that read is back — given only for a gate the reader's agent can reach (its reachability
   *  chip says why for any other), never for one the platform suspended. Absent while unknown. */
  readonly health?: string;
  /** `AvailableGateInstanceWire.transportKind` (`ssh`/`http`/`mcp`/`cli`) — `undefined` for a
   *  legacy (`!linked`) registration, which carries no transport signal either. */
  readonly transportKind?: string;
  /** `AvailableGateInstanceWire.gateId` — the *platform* gate instance id (distinct from this
   *  card's own `gate.gateId`, which is the Gatekeeper Object id) — only present when `linked`.
   *  Closing wave C6 (G3): what `preview_gate_instance_enable`/`RefreshOperationGovernanceConfirm`
   *  read the announced manifest from. */
  readonly platformGateId?: string;
}

export interface SystemAccessCardProps {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly healthInfo: SystemAccessHealth;
  /** This gate's drafts as the page's `list_operations` read saw them — what 「发布清单」 publishes
   *  (review #493 on #592: the kernel publishes nothing when one changed since). */
  readonly drafts: readonly DraftAsRead[];
  /** How many of them 「发布清单」 actually publishes — the gate's own drafts, not proposals or
   *  ones held back for a gate-owned param, suspected credentials or answers that mean "does not
   *  exist" (`lib/connections` `manifestPublishPlan`); defaults to every draft. */
  readonly publishableCount?: number;
  /** Legacy 349: the first versions among them that write or are high impact — 「发布清单」
   *  confirms these before it publishes, as the catalog's own Publish does. */
  readonly firstPublishes?: readonly FirstPublish[];
  /** UX acceptance of #1377 (P3): the gate's own drafts 「发布清单」 leaves for a person to publish
   *  in the catalog (suspected credentials, answers that mean "does not exist") — named in the
   *  menu, so a greyed 「发布清单」 does not leave them unmentioned. */
  readonly heldForAPerson?: readonly string[];
  /** Legacy 490: the gate's own drafts 「发布清单」 leaves as drafts, by why (`manifestPublishPlan`)
   *  — named in its confirm before the click, not only in the result after it. */
  readonly heldBack?: Pick<ManifestPublishPlan, 'gateOwned' | 'credentials' | 'absentAnswers'>;
  readonly canPublish: boolean;
  readonly onPublished: () => void;
  /** `workerDefinitionId -> name`, from the same baseline `execution_readiness` read this card's
   *  own `gate` came from (`gate.workerDefinitionIds`) — see the module doc comment for the
   *  per-viewer caveat this carries. */
  readonly workerNames: ReadonlyMap<string, string>;
  readonly rows: readonly SystemAccessGranteeRow[];
  /** `true` once an owner/operator directory (`list_grants`/`list_principals`) was actually read
   *  — `rows` is then every grantee. `false` degrades to the signed-in member's own row only
   *  (`rows` has exactly one entry, no `grantId`-backed revoke). */
  readonly directory: boolean;
  /** Grant/revoke affordances — owner-only per the kernel (`grant_capability`/`revoke_capability`
   *  are `minRole:'owner'`; `list_grants` itself is operator-readable, so an operator can see
   *  `directory` rows without being able to act on them). */
  readonly canManage: boolean;
  readonly readinessByPrincipal: ReadonlyMap<string, ExecutionReadinessWire>;
  readonly readinessLoading: boolean;
  readonly onOpenDetail: (gatekeeperId: string) => void;
  /** May throw — `Confirm` (`medium` tier) keeps its popover open and renders the error inline. */
  readonly onRevoke: (grantId: string) => Promise<void>;
  readonly onGranted: () => void;
  readonly selfPrincipalId: string | null;
  /** `session.user?.platformRole === 'admin'` — a refused call that waits on the platform adopting
   *  the gate's new manifest then links to the gate instance (UX acceptance of #538). */
  readonly platformAdmin?: boolean;
  /** UX acceptance of #620 (P2-3): the card a refused duplicate connection pointed at
   *  (「在列表里找到它」), marked the way a current row is (`aria-current`). */
  readonly current?: boolean;
  /** Legacy 716: this gate's move to a new address awaits a platform administrator
   *  (`list_gatekeepers`' `addressChangePending`, owners only) — the card says so, and opens the
   *  move sheet, where the proposal stands with 撤回. */
  readonly addressChangePending?: boolean;
  /** Legacy 716: the move sheet closed — a proposal may have been made or withdrawn in it, so the
   *  page reads the marks again. */
  readonly onAddressChangeClosed?: () => void;
}

/** Console redesign P3-3 (V5): one line per grantee, up to two names — the full roster (with
 *  revoke) lives in the detail sheet this text opens. */
function whoCanUseSummary(
  rows: readonly SystemAccessGranteeRow[],
  directory: boolean,
  t: Translate,
): string {
  if (!directory) return t('你', 'You');
  if (rows.length === 0) return t('还没有人被授权', 'No one granted yet');
  const names = rows.map((row) => row.principalName).filter((name): name is string => !!name);
  const preview = names.slice(0, 2);
  const rest = rows.length - preview.length;
  if (preview.length === 0) return t(`${rows.length} 人已授权`, `${rows.length} people`);
  return rest > 0
    ? t(`${preview.join('、')} 等 ${rows.length} 人`, `${preview.join(', ')} +${rest} more`)
    : preview.join('、');
}

const GATE_STATUS_TONE: Readonly<Record<ExecutionReadinessGateWire['status'], string>> = {
  direct: 'chip-ok',
  via_worker: 'chip-info',
  unreachable: 'chip-warn',
};

function gateStatusLabel(status: ExecutionReadinessGateWire['status'], t: Translate): string {
  switch (status) {
    case 'direct':
      return t('可直接调用', 'Direct');
    case 'via_worker':
      return t('需委派', 'Via a Worker');
    case 'unreachable':
      return t('用不了', 'Unusable');
  }
}

/** Bugfix (PR #324 review, "remove the reason link that points to the page you are already
 *  on"): `no_published_operation`'s and `not_granted`'s fix-it links both resolve to 系统与授权
 *  itself (`hrefs.systems()`/`hrefs.access()`) — and their actual fix is already a control on this
 *  very row ("发布清单" in the overflow menu, "授权" as the primary action), so the link is a
 *  same-page no-op. The other reasons (`excluded_by_policy`/`excluded_by_profile`/`no_worker`)
 *  send the reader to a genuinely different page and keep their link. */
const SELF_PAGE_HREFS: ReadonlySet<string> = new Set([hrefs.systems(), hrefs.access()]);

function isSelfPageHref(href: string | undefined): boolean {
  return href !== undefined && SELF_PAGE_HREFS.has(href);
}

/** Legacy 872: the gate's health when it makes an access that reads usable (`direct` /
 *  `via_worker`) fail now — the gate does not answer or refuses the platform's credentials — the
 *  same rule the readiness strip counts a gate as unusable by (`gateHealthDown`). `undefined` when
 *  the access already reads unusable (its reason says why) or the gate is not known to be down. */
function downNow(
  status: ExecutionReadinessGateWire['status'],
  health: string | undefined,
):
  | { readonly health: 'unreachable' | 'unauthorized'; readonly status: 'direct' | 'via_worker' }
  | undefined {
  if (status === 'unreachable' || !gateHealthDown(health)) return undefined;
  return { health, status };
}

/** "Reachability for me" (V5): the viewing principal's own status is already on `gate` itself
 *  (`execution_readiness`'s baseline, self read) — no extra lookup, unlike a grantee row's, which
 *  needs a per-principal `execution_readiness` read (`readinessByPrincipal`, see `GranteeRow`).
 *
 * Bugfix (PR #324 review, "system rows are too busy"): the row itself now renders only the chip
 * — the full reason sentence is the chip's own `title` tooltip, and the fully-spelled-out
 * version (+ fix-it link) moved into the "谁能用" detail sheet (`SystemAccessCard`'s own "你的
 * 可达性" section) so it is available on demand without crowding the row. */
function MyReachability({
  gate,
  health,
}: {
  readonly gate: ExecutionReadinessGateWire;
  readonly health: string | undefined;
}) {
  const t = useT();
  // Legacy 872: a gate that is down now reads 「用不了」 here too, as on the readiness strip — the
  // health chip beside it says which, the title why and that the access itself is unchanged.
  const down = downNow(gate.status, health);
  const shown = down ? 'unreachable' : gate.status;
  const reason = down
    ? gateDownText(down.health, down.status, t)
    : gate.status === 'unreachable'
      ? gateReasonText(gate.reason, t, 'me', refusalKind(gate.definitionMismatch))
      : undefined;
  return (
    <span
      className={`chip chip-s ${GATE_STATUS_TONE[shown]}`}
      data-testid="gatekeeper-reachability"
      data-status={gate.status}
      data-health={down?.health}
      title={reason}
    >
      {/* Legacy 245 e: it sits right after 「谁能用」's summary (「张三等 2 人」), so it says whose it
       *  is — never reads as 「张三 可直接调用」. */}
      {t(`你：${gateStatusLabel(shown, t)}`, `You: ${gateStatusLabel(shown, t)}`)}
    </span>
  );
}

/** Legacy K (UX acceptance of #538): the gate refuses calls to some of this system's Operations
 *  — it runs another definition — while the system itself still reads usable through the others.
 *  When every one is refused the reachability chip already says so (`definition_mismatch`). The
 *  drawer's `DefinitionMismatchNotice` says which, and whose step it is. Review #501 on #583: an
 *  Operation the gate dropped (`droppedByGate`) is not running another definition — it is named as
 *  no longer provided. */
function RefusedOperationsChip({ gate }: { readonly gate: ExecutionReadinessGateWire }) {
  const t = useT();
  const count = gate.definitionMismatch.length;
  if (count === 0 || gate.reason === 'definition_mismatch') return null;
  const names = (dropped: boolean, separator: string) =>
    gate.definitionMismatch
      .filter((entry) => (entry.droppedByGate === true) === dropped)
      .map((entry) => actionKindTagText(entry.operation))
      .join(separator);
  const changed = names(false, '、');
  const gone = names(true, '、');
  const title = [
    changed.length > 0
      ? t(
          `门运行的定义和已发布的不一样：${changed}`,
          `The gate runs another definition than the published one: ${names(false, ', ')}`,
        )
      : null,
    gone.length > 0
      ? t(`门已不再提供：${gone}`, `The gate no longer provides: ${names(true, ', ')}`)
      : null,
  ]
    .filter((line): line is string => line !== null)
    .join(t('；', '; '));
  return (
    <span
      className="chip chip-s chip-warn"
      data-testid="gatekeeper-refused-operations"
      title={title}
    >
      {t(`${count} 个 Operation 调用被拒`, `${count} operation(s) refused`)}
    </span>
  );
}

/** The drawer's own, fuller rendering of the same reachability — full sentence + a fix-it link
 *  when it points somewhere actually useful (see `isSelfPageHref`) and the reader can make the
 *  fix, else who to ask (audit P1-5). */
function MyReachabilityDetail({
  gate,
  health,
  reader,
}: {
  readonly gate: ExecutionReadinessGateWire;
  readonly health: string | undefined;
  readonly reader: ReadinessReader;
}) {
  const t = useT();
  const href = gate.reason !== undefined ? gateReasonHref(gate.reason, reader) : undefined;
  const down = downNow(gate.status, health);
  const shown = down ? 'unreachable' : gate.status;
  return (
    <div className="row-wrap" data-testid="system-access-my-reachability">
      <span className={`chip chip-s ${GATE_STATUS_TONE[shown]}`}>{gateStatusLabel(shown, t)}</span>
      {down ? (
        <span className="text-3 text-small">{gateDownText(down.health, down.status, t)}</span>
      ) : gate.status === 'unreachable' ? (
        <>
          <span className="text-3 text-small">
            {gateReasonText(gate.reason, t, 'me', refusalKind(gate.definitionMismatch))}
          </span>
          {gate.reason !== undefined ? (
            <FixHint
              href={isSelfPageHref(href) ? undefined : href}
              label={gateReasonLink(gate.reason, t)}
              ask={gateReasonAsk(gate.reason, reader, t)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * components/systems/SystemAccessCard (console redesign P2, docs/console-redesign-plan-
 * 2026-09-25.md §4; P3-3 V5 redesign): one row per system in the artboard's list
 * (`Integrations.dc.html`) — name + kind/legacy chip, a one-line capability + health summary,
 * "谁能用" (count/short names, click to open the full roster) and "reachability for me" inline,
 * row actions primary "授权" + an overflow menu ("健康与操作", "发布清单"). The always-expanded
 * "谁能用" list (with revoke), "哪些 Worker 覆盖" and per-member reachability rows that the old
 * per-system card carried inline now live in a `kit/sheet` detail drawer instead — kept behind the
 * "谁能用" summary text as the fewest new controls this needed.
 *
 * Kept unchanged from the pre-redesign card: `data-testid="gatekeeper-card"` /
 * `gatekeeper-grant-button` (every e2e journey that asserts a system got registered, or opens its
 * grant drawer, keeps working unchanged) and the legacy / publish-manifest affordances.
 *
 * Reachability per grantee reuses `readiness-copy.ts`'s exact chip wording and reason copy (the
 * same three states, same fix links `ExecutionReadinessCard` uses) — this card and the 对话
 * readiness strip never say it two different ways.
 */
export function SystemAccessCard({
  http,
  gate,
  healthInfo,
  drafts,
  publishableCount,
  firstPublishes = [],
  heldForAPerson = [],
  heldBack = NO_HELD_BACK,
  canPublish,
  onPublished,
  workerNames,
  rows,
  directory,
  canManage,
  readinessByPrincipal,
  readinessLoading,
  onOpenDetail,
  onRevoke,
  onGranted,
  selfPrincipalId,
  platformAdmin = false,
  current = false,
  addressChangePending = false,
  onAddressChangeClosed,
}: SystemAccessCardProps) {
  const t = useT();
  const reader = useReadinessReader(http);
  const [grantOpen, setGrantOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const draftCount = publishableCount ?? drafts.length;
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // and its banner, above the pinned action row, below the fold — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(publishError);
  const [publishResult, setPublishResult] = useState<PublishManifestResultWire | null>(null);
  // R-01 (D-01): a gate the workspace connected itself (not a catalog instance) authenticates the
  // kernel with its own connection secret; the owner can issue a new one here — also how a gate
  // connected before per-connection secrets gets its first. Shown once, in the sheet below.
  const canRotateSecret = canManage && !healthInfo.linked;
  // One confirm hangs off the ⋯ menu; which one is open — the secret rotation, or (legacy 349)
  // 「发布清单」 when it would publish a first version that writes or is high impact.
  const [menuConfirm, setMenuConfirm] = useState<'rotate' | 'publish' | null>(null);
  // Legacy 490: what 「发布清单」 leaves as drafts is said before the click too — so it confirms
  // whenever there are some, not only for a first version that writes or is high impact.
  const heldBackLines = heldBackText(heldBack, t);
  const confirmsPublish = firstPublishes.length > 0 || heldBackLines.length > 0;
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  // Legacy 701: moving the same gate to a new address — the same owner, the same gates as a
  // secret rotation (a catalog gate's address is the platform instance's).
  const [addressChangeOpen, setAddressChangeOpen] = useState(false);
  // Review #501 of #1156: a secret issued while a move waits for approval is replaced by the one
  // made for the move once it is approved — the confirm says so. Read when it opens (owners only,
  // as `get_gatekeeper` gives the open proposal to them; so is the rotation).
  const rotateRead = useCapability<GatekeeperDetail>(
    http,
    'get_gatekeeper',
    { gatekeeperId: gate.gateId },
    { enabled: menuConfirm === 'rotate' },
  );
  // Review #501 of #1158 (P3): a read cached from an earlier look at this gate (its drawer, the
  // move sheet, an earlier confirm) comes back as ready + refreshing — still checking, not
  // checked; a refresh that fails keeps the old data but is no answer either.
  const rotateState = rotateRead.state;
  const rotateChecking =
    rotateState.status === 'loading' || (rotateState.status === 'ready' && rotateState.refreshing);
  const rotateCheckFailed =
    rotateState.status === 'error' ||
    (rotateState.status === 'ready' && rotateState.refreshError !== null);
  const pendingMove =
    menuConfirm === 'rotate' &&
    rotateState.status === 'ready' &&
    !rotateChecking &&
    !rotateCheckFailed
      ? (rotateState.data.pendingAddressChange ?? null)
      : null;
  // Review #501 of #1158: 签发 waits for that read (it is quick), so the line is there before the
  // secret is issued; a read that fails does not hold a rotation up — the confirm says it could
  // not tell, and what a waiting move would mean.
  const pendingMoveLine = (): string | null => {
    if (menuConfirm !== 'rotate') return null;
    if (rotateChecking) {
      return t(
        '正在确认这个门有没有等平台管理员批准的更换地址申请…',
        'Checking whether a move of this gate is waiting for a platform administrator…',
      );
    }
    if (rotateCheckFailed) {
      return t(
        '没能确认这个门有没有等批准的更换地址申请；有的话，批准后门改用为那次更换生成的密钥，这次签发的密钥随之作废',
        'Could not check whether a move of this gate is waiting for approval; if one is, approving it gives the gate the secret made for the move, and the one issued now stops working',
      );
    }
    if (pendingMove === null) return null;
    return t(
      `这个门有一个等平台管理员批准的更换地址申请（换到 ${pendingMove.toEndpoint}）：批准后门改用为那次更换生成的密钥，这次签发的密钥随之作废`,
      `This gate has a proposal to move to ${pendingMove.toEndpoint} awaiting a platform administrator: once it is approved the gate uses the secret made for the move, and the one issued now stops working`,
    );
  };

  async function publish(): Promise<void> {
    setPublishing(true);
    setPublishError(null);
    setPublishResult(null);
    try {
      setPublishResult(
        await http.call<PublishManifestResultWire>('publish_manifest', {
          gatekeeperId: gate.gateId,
          drafts,
        }),
      );
      announceReadinessChange(http);
      onPublished();
    } catch (err) {
      setPublishError(err);
      // A draft changed after this page read it: nothing was published; read the drafts again so
      // the next 「发布清单」 names what is there now.
      if (isDraftChangedError(err)) onPublished();
    } finally {
      setPublishing(false);
    }
  }

  const workers = gate.workerDefinitionIds;

  function moreMenu() {
    return (
      // `modal={false}` when the menu hands off to a confirm (same reason as
      // graph/FactRow.tsx's menu: a modal menu keeps its outside-pointer lock while the next
      // surface opens).
      <DropdownMenu modal={canRotateSecret || confirmsPublish ? false : undefined}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="s"
            aria-label={t('更多操作', 'More actions')}
            data-testid="gatekeeper-more"
          >
            <MoreIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => onOpenDetail(gate.gateId)}>
            {t('健康与操作', 'Health & operations')}
          </DropdownMenuItem>
          {canPublish ? (
            <DropdownMenuItem
              disabled={publishing || draftCount === 0}
              onSelect={() => (confirmsPublish ? setMenuConfirm('publish') : void publish())}
              data-testid="gatekeeper-publish-manifest"
            >
              {t('发布清单', 'Publish manifest')}
              {draftCount > 0 ? ` (${draftCount})` : ''}
            </DropdownMenuItem>
          ) : null}
          {canPublish && heldForAPerson.length > 0 ? (
            <DropdownMenuItem
              onSelect={() =>
                navigate(
                  hrefs.catalog(
                    'operations',
                    heldForAPerson.length === 1
                      ? operationKey({ gatekeeperId: gate.gateId, name: heldForAPerson[0] ?? '' })
                      : undefined,
                  ),
                )
              }
              data-testid="gatekeeper-held-drafts"
            >
              {t(
                `${heldForAPerson.length} 个草稿等人在能力目录里核对后发布`,
                `${heldForAPerson.length} draft(s) wait for a person to check and publish in the catalog`,
              )}
            </DropdownMenuItem>
          ) : null}
          {canManage && !healthInfo.linked ? (
            // Legacy 214: the re-sync lives in the drawer, next to who can use the gate.
            <DropdownMenuItem
              onSelect={() => setDetailOpen(true)}
              data-testid="gatekeeper-resync-open"
            >
              {t('重新读取门的清单', 'Re-read the gate’s manifest')}
            </DropdownMenuItem>
          ) : null}
          {canRotateSecret ? (
            <DropdownMenuItem
              onSelect={() => setMenuConfirm('rotate')}
              data-testid="gatekeeper-rotate-secret"
            >
              {t('重新签发连接密钥', 'Issue a new connection secret')}
            </DropdownMenuItem>
          ) : null}
          {canRotateSecret ? (
            <DropdownMenuItem
              onSelect={() => setAddressChangeOpen(true)}
              data-testid="gatekeeper-change-address"
            >
              {t('更换地址', 'Move to a new address')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <li
      className="data-row"
      data-testid="gatekeeper-card"
      data-gatekeeper-id={gate.gateId}
      aria-current={current ? 'true' : undefined}
      // Legacy 385: 「在列表里找到它」 moves focus here (`SystemsPage`'s `focusPointedCard`). Always
      // -1, not only while `current`: the mark clears after a few seconds, and an element that
      // stops being focusable while focused drops focus to the page.
      tabIndex={-1}
    >
      <div className="data-row-main">
        <div className="data-row-title">
          <strong>{gate.name}</strong>
          {healthInfo.transportKind !== undefined ? (
            <span className="tag">{transportKindLabel(healthInfo.transportKind, t)}</span>
          ) : null}
          {/* UX acceptance of #612 (P2-3): a gate the workspace connected itself is a first-class
              system with its own resync, not something being phased out — never 「旧注册」. */}
          {!healthInfo.linked ? (
            <span
              className="tag"
              data-testid="gatekeeper-self-connected-tag"
              title={t(
                '工作区自己接入的门，不经平台门实例目录；门改了清单后用「重新读取门的清单」同步',
                'Connected by this workspace, outside the platform gate-instance catalog — re-sync it with “Re-read the gate’s manifest” after the gate changes',
              )}
            >
              {t('自己接入', 'Self-connected')}
            </span>
          ) : null}
          {/* Legacy 675: the platform suspended this gate — said on the row itself, not only as
              「你：用不了」; the drawer (「健康与操作」) says when and the reason it gave. */}
          {gate.reason === 'suspended_by_platform' ? (
            <span
              className="tag text-warn"
              data-testid="gatekeeper-platform-suspended-tag"
              title={t(
                '平台管理员暂停了这个门：对它的每次调用都被拒绝，暂停原因在「健康与操作」里。工作区里解除不了，要请平台管理员恢复',
                'A platform administrator suspended this gate: every call to it is refused, and “Health & operations” says why. Nothing in this workspace lifts it; ask a platform administrator to resume it',
              )}
            >
              {t('平台已暂停', 'Suspended by the platform')}
            </span>
          ) : null}
        </div>
        <div className="data-row-meta" data-testid="gatekeeper-ops-summary">
          <span>
            {/* The short id differs on every run: data-volatile masks it in the screenshot gate.
                Monospace (legacy 1126, #1833 UX): every card's id is the same width, so whether the
                link after it wraps does not depend on which id a gate happened to get. */}
            gate{' '}
            <span className="mono" data-volatile="">
              {shortId(gate.gateId)}
            </span>
            {t(
              ` · ${gate.observeOperationCount} 个只读操作 · ${gate.executeOperationCount} 个写操作`,
              ` · ${gate.observeOperationCount} read op(s) · ${gate.executeOperationCount} write op(s)`,
            )}
          </span>
          {healthInfo.health !== undefined ? (
            <StatusChip
              machine="gateHealth"
              status={healthInfo.health}
              size="s"
              testId="gatekeeper-card-health"
            />
          ) : null}
          <a href={hrefs.catalog('operations')} className="link-inline">
            {t('去能力目录看 Operation', 'See in Catalog')}
          </a>
        </div>
      </div>

      <div className="data-row-trailing">
        <Button
          variant="ghost"
          size="s"
          onClick={() => setDetailOpen(true)}
          data-testid="system-access-summary"
        >
          {whoCanUseSummary(rows, directory, t)}
        </Button>
        <MyReachability gate={gate} health={healthInfo.health} />
        <RefusedOperationsChip gate={gate} />
        {canRotateSecret && addressChangePending ? (
          <Button
            variant="ghost"
            size="s"
            onClick={() => setAddressChangeOpen(true)}
            title={t(
              '这个门有一个等平台管理员批准的更换地址申请：点开查看它，或撤回',
              'A move of this gate to a new address awaits a platform administrator: open it to see where it stands, or withdraw it',
            )}
            data-testid="gatekeeper-address-change-pending"
          >
            <span
              className="chip chip-info chip-s"
              data-testid="gatekeeper-address-change-pending-label"
            >
              {t('换地址待审批', 'Move awaiting approval')}
            </span>
            {/* #1187 UX P3: the chip alone reads as a status like the ones beside it, and a touch
                screen shows no title — say it opens. */}
            <span aria-hidden="true">{t('查看 ›', 'View ›')}</span>
          </Button>
        ) : null}
        {canManage ? (
          // Batch 5 (one primary per page, visual spec V7): the page's primary is 「接入一个系统」 in
          // its header; a per-card action is secondary, or a list of N systems shows N primaries.
          <Button
            variant="secondary"
            size="s"
            onClick={() => setGrantOpen(true)}
            data-testid="gatekeeper-grant-button"
          >
            {t('授权', 'Grant')}
          </Button>
        ) : null}
        {menuConfirm === 'publish' ? (
          <Confirm
            tier="medium"
            open
            onOpenChange={(open) => {
              if (!open) setMenuConfirm(null);
            }}
            anchor={moreMenu()}
            title={t('发布清单', 'Publish manifest')}
            description={
              firstPublishes.length > 0 && heldBackLines.length > 0
                ? t(
                    `将发布 ${draftCount} 个 Operation。下面先列出其中第一次发布、会写入系统或影响高的，发布后马上可以被调用，请先核对它们的分类；再列出留作草稿、不会发布的。`,
                    `Publishes ${draftCount} operation(s). Listed below first are the ones published for the first time that write to the system or are high impact — they can be called as soon as they are published, so check how they are classified; then the ones that stay drafts and are not published.`,
                  )
                : firstPublishes.length > 0
                  ? t(
                      `将发布 ${draftCount} 个 Operation。其中下面这些是第一次发布，会写入系统或影响高；发布后马上可以被调用，请先核对它们的分类。`,
                      `Publishes ${draftCount} operation(s). These are published for the first time and write to the system or are high impact; they can be called as soon as they are published — check how they are classified first.`,
                    )
                  : t(
                      `将发布 ${draftCount} 个 Operation；下面这些留作草稿，不会发布。`,
                      `Publishes ${draftCount} operation(s); the ones below stay drafts and are not published.`,
                    )
            }
            target={gate.name}
            impact={[
              ...firstPublishes.map((op) => firstPublishConsequence(op.name, op.fields, t)),
              ...heldBackLines,
            ]}
            confirmLabel={t('发布', 'Publish')}
            onConfirm={publish}
            testId="gatekeeper-publish-manifest-confirm"
          />
        ) : canRotateSecret ? (
          <Confirm
            tier="medium"
            danger
            open={menuConfirm === 'rotate'}
            onOpenChange={(open) => setMenuConfirm(open ? 'rotate' : null)}
            anchor={moreMenu()}
            title={t('重新签发连接密钥', 'Issue a new connection secret')}
            target={gate.name}
            impact={[
              t(
                '旧密钥立即失效：在门里换上新密钥并重启之前，内核调不通这个门',
                'The old secret stops working now — the kernel cannot reach this gate until it holds the new one and restarts',
              ),
              t('新密钥只显示一次', 'The new secret is shown once'),
              ...(pendingMoveLine() !== null ? [pendingMoveLine() as string] : []),
            ]}
            confirmLabel={t('签发', 'Issue')}
            confirmDisabled={menuConfirm === 'rotate' && rotateChecking}
            onConfirm={async () => {
              const result = await http.call<RotateConnectionSecretResultWire>(
                'rotate_connection_secret',
                { gatekeeperId: gate.gateId },
              );
              setRotatedSecret(result.connectionSecret);
            }}
            testId="gatekeeper-rotate-secret-confirm"
          />
        ) : (
          moreMenu()
        )}
      </div>

      {canManage && healthInfo.linked && healthInfo.platformGateId !== undefined ? (
        <GovernanceDriftNotice
          http={http}
          gatekeeperId={gate.gateId}
          platformGateId={healthInfo.platformGateId}
          gateDisplayName={gate.name}
          platformAdmin={platformAdmin}
          onAligned={() => onPublished()}
        />
      ) : null}
      {publishError !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={publishError}
            title={t('无法发布清单', 'Could not publish the manifest')}
          />
        </div>
      ) : null}
      {publishResult !== null ? (
        <ManifestPublishResultNotice
          result={publishResult}
          fix={healthInfo.linked ? 'align' : 'resync'}
          testId="gatekeeper-publish-result"
        />
      ) : null}

      <Sheet
        open={rotatedSecret !== null}
        onOpenChange={(open) => {
          if (!open) setRotatedSecret(null);
        }}
      >
        <SheetContent data-testid="gatekeeper-rotated-secret">
          <SheetHeader>
            <SheetTitle>{t('新的连接密钥', 'New connection secret')}</SheetTitle>
            <SheetDescription>{gate.name}</SheetDescription>
          </SheetHeader>
          <div className="stack">
            {rotatedSecret !== null ? <ConnectionSecretReveal secret={rotatedSecret} /> : null}
            <div className="row overlay-actions" style={{ justifyContent: 'flex-end' }}>
              <Button variant="primary" size="s" onClick={() => setRotatedSecret(null)}>
                {t('我已复制', "I've copied it — Done")}
              </Button>
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {canRotateSecret ? (
        <GateAddressChangeSheet
          http={http}
          open={addressChangeOpen}
          onOpenChange={(open) => {
            setAddressChangeOpen(open);
            if (!open) onAddressChangeClosed?.();
          }}
          gatekeeperId={gate.gateId}
          gateName={gate.name}
        />
      ) : null}

      <GrantGateDrawer
        http={http}
        open={grantOpen}
        onOpenChange={setGrantOpen}
        lockedGatekeeper={{ id: gate.gateId, name: gate.name }}
        onGranted={onGranted}
      />

      <Sheet open={detailOpen} onOpenChange={setDetailOpen}>
        <SheetContent data-testid="system-access-drawer">
          <SheetHeader>
            <SheetTitle>{gate.name}</SheetTitle>
            <SheetDescription>
              {t(
                '谁能用它、用不了差哪一步，哪些 Worker 覆盖它。',
                'Who can use it, what is missing when they cannot, and which Workers cover it.',
              )}
            </SheetDescription>
          </SheetHeader>

          <div className="stack">
            <DefinitionMismatchNotice
              mismatch={gate.definitionMismatch}
              platformAdmin={platformAdmin}
              platformGateId={healthInfo.platformGateId}
              canManage={canManage}
              testId="system-definition-mismatch"
            />
            <div className="stack-s">
              <span className="field-label">{t('你的可达性', 'Your reachability')}</span>
              <MyReachabilityDetail gate={gate} health={healthInfo.health} reader={reader} />
            </div>

            <div className="stack-s" data-testid="system-access-list">
              <span className="field-label">
                {t(
                  '谁被授权（写操作；只读不需要授权）',
                  'Who is granted (writes; reads need no grant)',
                )}
              </span>
              <p className="field-hint" data-testid="system-access-approver-hint">
                {t(
                  '授权给操作员时，这位成员同时成为这个门上所有动作的审批者，能批准或驳回其他成员的写操作；所有者本来就能审批一切。',
                  'A grant to an operator also makes them an approver of every action on this gate — they can approve or reject other members’ writes. Owners can approve everything anyway.',
                )}
              </p>
              {rows.length === 0 ? (
                <EmptyState
                  variant="inline"
                  title={t('还没有成员被授权', 'No one is granted yet')}
                  testId="system-access-empty"
                />
              ) : (
                rows.map((row) => (
                  <GranteeRow
                    key={row.grantId || row.principalId}
                    http={http}
                    row={row}
                    readiness={readinessByPrincipal.get(row.principalId)}
                    readinessPending={
                      readinessLoading && !readinessByPrincipal.has(row.principalId)
                    }
                    gateId={gate.gateId}
                    health={healthInfo.health}
                    isSelf={row.principalId === selfPrincipalId}
                    canRevoke={canManage && directory}
                    onRevoke={onRevoke}
                  />
                ))
              )}
            </div>

            <div className="stack-s" data-testid="system-worker-coverage">
              <span className="field-label">{t('哪些 Worker 覆盖', 'Covered by Workers')}</span>
              {workers.length === 0 ? (
                <EmptyState
                  variant="inline"
                  title={t('还没有 Worker 覆盖这个系统', 'No Worker covers this system yet')}
                  testId="system-worker-empty"
                />
              ) : (
                <div className="row-wrap">
                  {workers.map((id) => (
                    <RefChip
                      key={id}
                      kind="workerDefinition"
                      id={id}
                      name={workerNames.get(id)}
                      href={hrefs.catalog('workers')}
                      http={http}
                      size="s"
                    />
                  ))}
                </div>
              )}
            </div>

            {canManage && healthInfo.linked && healthInfo.platformGateId !== undefined ? (
              <div className="stack-s" data-testid="system-governance-align">
                <span className="field-label">
                  {t('已部署 Operation 的治理字段', 'Deployed operations’ governance fields')}
                </span>
                <RefreshOperationGovernanceConfirm
                  http={http}
                  gatekeeperId={gate.gateId}
                  platformGateId={healthInfo.platformGateId}
                  gateDisplayName={gate.name}
                  platformAdmin={platformAdmin}
                  onRefreshed={() => onPublished()}
                  testId="system-governance-refresh"
                />
              </div>
            ) : null}
            {canManage && !healthInfo.linked ? (
              // Legacy 214: a gate the workspace connected itself, rebuilt or with a changed
              // manifest, is re-synced here — the gate is asked what it runs now, the diff is
              // shown, and the revisions it needs are opened as drafts to publish.
              <div className="stack-s" data-testid="system-gate-resync">
                <span className="field-label">{t('门的清单', 'The gate’s manifest')}</span>
                <p className="field-hint">
                  {t(
                    '门重建或改了清单之后，对它的调用可能被拒绝。重新读取门现在运行的清单，看清和已发布的哪里不同，再为变了的打开修订草稿、把新增的导入为草稿，到能力目录发布。',
                    'After the gate is rebuilt or its manifest changes, calls to it can be refused. Re-read what the gate runs now, see how it differs from what is published, then open revision drafts for what changed and import what is new, and publish them in the catalog.',
                  )}
                </p>
                <RefreshOperationGovernanceConfirm
                  http={http}
                  gatekeeperId={gate.gateId}
                  gateDisplayName={gate.name}
                  onRefreshed={() => onPublished()}
                  testId="system-gate-resync-refresh"
                />
              </div>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </li>
  );
}

function GranteeRow({
  http,
  row,
  readiness,
  readinessPending,
  gateId,
  health,
  isSelf,
  canRevoke,
  onRevoke,
}: {
  readonly http: CapabilityCaller;
  readonly row: SystemAccessGranteeRow;
  readonly readiness: ExecutionReadinessWire | undefined;
  readonly readinessPending: boolean;
  readonly gateId: string;
  /** Legacy 872: the gate's own health (the card's) — a gate that is down fails every member's
   *  calls, whatever their access reads. */
  readonly health: string | undefined;
  readonly isSelf: boolean;
  readonly canRevoke: boolean;
  readonly onRevoke: (grantId: string) => Promise<void>;
}) {
  const t = useT();
  const reader = useReadinessReader(http);
  const [revokeConfirmOpen, setRevokeConfirmOpen] = useState(false);
  const gateStatus = readiness?.gates.find((entry) => entry.gateId === gateId);
  // #541 review R2: another member's reasons are about their entry agent, not the reader's — a
  // setting only they change gets no link to the reader's own page.
  const about: ReasonSubject = isSelf ? 'me' : 'them';
  const down = gateStatus !== undefined ? downNow(gateStatus.status, health) : undefined;
  const approver = row.principalRole !== undefined && gateGrantMakesApprover(row.principalRole);

  return (
    <div className="row-wrap" data-testid="system-access-row" data-principal-id={row.principalId}>
      <RefChip
        kind="principal"
        id={row.principalId}
        name={row.principalName}
        http={row.principalName ? undefined : http}
        size="s"
      />
      {isSelf ? <span className="tag">{t('你', 'You')}</span> : null}
      {approver ? (
        <span
          className="tag"
          title={t(
            '这份授权也让这位成员成为这个门上所有动作的审批者',
            'This grant also makes them an approver of every action on this gate',
          )}
          data-testid="system-access-approver-tag"
        >
          {t('也是审批者', 'Also an approver')}
        </span>
      ) : null}
      {readiness === undefined ? (
        <span className="text-3 text-small">
          {readinessPending
            ? t('正在检查可达性…', 'Checking reachability…')
            : t('无法读取可达性', 'Could not read reachability')}
        </span>
      ) : gateStatus === undefined ? (
        <span className="chip chip-warn chip-s">{t('用不了', 'Not usable')}</span>
      ) : down ? (
        <>
          <span className="chip chip-warn chip-s" data-health={down.health}>
            {t('用不了', 'Not usable')}
          </span>
          <span className="text-3 text-small">
            {gateDownText(down.health, down.status, t, about)}
          </span>
        </>
      ) : gateStatus.status === 'direct' ? (
        <span className="chip chip-ok chip-s">{t('可直接调用', 'Callable directly')}</span>
      ) : gateStatus.status === 'via_worker' ? (
        <span className="chip chip-info chip-s">{t('需委派', 'Via a Worker')}</span>
      ) : (
        <>
          <span className="chip chip-warn chip-s">{t('用不了', 'Not usable')}</span>
          <span className="text-3 text-small">
            {gateReasonText(
              gateStatus.reason,
              t,
              about,
              refusalKind(gateStatus.definitionMismatch),
            )}
          </span>
          {gateStatus.reason !== undefined ? (
            <FixHint
              href={
                isSelfPageHref(gateReasonHref(gateStatus.reason, reader, about))
                  ? undefined
                  : gateReasonHref(gateStatus.reason, reader, about)
              }
              label={gateReasonLink(gateStatus.reason, t)}
              ask={gateReasonAsk(gateStatus.reason, reader, t, about)}
            />
          ) : null}
        </>
      )}
      {canRevoke && row.grantId ? (
        <Confirm
          tier="medium"
          open={revokeConfirmOpen}
          onOpenChange={setRevokeConfirmOpen}
          anchor={
            <Button
              variant="ghost"
              size="s"
              onClick={() => setRevokeConfirmOpen(true)}
              data-testid={`gatekeeper-revoke-${row.grantId}`}
            >
              {t('撤销', 'Revoke')}
            </Button>
          }
          title={t('撤销授权', 'Revoke this grant')}
          description={
            approver
              ? t(
                  '该成员将不能再经 Worker 对这个系统执行写操作，也不再是这个门上动作的审批者；只读操作不需要授权，不受影响。',
                  'This member will no longer be able to act on this system through a Worker, and is no longer an approver of actions on this gate; read operations need no grant and are unaffected.',
                )
              : t(
                  '该成员将不能再经 Worker 对这个系统执行写操作；只读操作不需要授权，不受影响。',
                  'This member will no longer be able to act on this system through a Worker; read operations need no grant and are unaffected.',
                )
          }
          danger
          confirmLabel={t('撤销', 'Revoke')}
          onConfirm={() => onRevoke(row.grantId)}
          testId={`gatekeeper-revoke-confirm-${row.grantId}`}
        />
      ) : null}
    </div>
  );
}

const NO_HELD_BACK: Pick<ManifestPublishPlan, 'gateOwned' | 'credentials' | 'absentAnswers'> = {
  gateOwned: [],
  credentials: [],
  absentAnswers: [],
};

/** Legacy 490: one line per reason 「发布清单」 leaves a draft unpublished, naming the drafts — the
 *  same reasons, in the kernel's order, as its result lists them afterwards. */
function heldBackText(
  held: Pick<ManifestPublishPlan, 'gateOwned' | 'credentials' | 'absentAnswers'>,
  t: Translate,
): string[] {
  const names = (list: readonly string[]) =>
    list.map((name) => actionKindTagText(name)).join(t('、', ', '));
  // UX acceptance of #1492 P3: one draft reads in the singular in English.
  const one = (list: readonly string[]) => list.length === 1;
  const lines: string[] = [];
  if (held.gateOwned.length > 0) {
    lines.push(
      t(
        `${names(held.gateOwned)} 留作草稿：声明了只能由门自己设置的参数，要等门的维护者去掉后才能发布`,
        one(held.gateOwned)
          ? `${names(held.gateOwned)} stays a draft: it declares params only the gate sets, and can be published only once the gate's maintainer drops them`
          : `${names(held.gateOwned)} stay drafts: they declare params only the gate sets, and can be published only once the gate's maintainer drops them`,
      ),
    );
  }
  if (held.credentials.length > 0) {
    lines.push(
      t(
        `${names(held.credentials)} 留作草稿：定义里疑似带凭据，要人在能力目录里核对后发布`,
        one(held.credentials)
          ? `${names(held.credentials)} stays a draft: its definition looks like it carries credentials, so a person checks and publishes it in the catalog`
          : `${names(held.credentials)} stay drafts: their definitions look like they carry credentials, so a person checks and publishes them in the catalog`,
      ),
    );
  }
  if (held.absentAnswers.length > 0) {
    lines.push(
      t(
        `${names(held.absentAnswers)} 留作草稿：声明了表示不存在的回答，要人在能力目录里确认门用的凭据看得到要查的东西后发布`,
        one(held.absentAnswers)
          ? `${names(held.absentAnswers)} stays a draft: it declares answers that mean absent, so a person confirms in the catalog that the gate's credentials can see what it looks up, then publishes it`
          : `${names(held.absentAnswers)} stay drafts: they declare answers that mean absent, so a person confirms in the catalog that the gate's credentials can see what they look up, then publishes them`,
      ),
    );
  }
  return lines;
}
