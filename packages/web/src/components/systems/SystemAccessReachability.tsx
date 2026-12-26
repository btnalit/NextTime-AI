import type { ExecutionReadinessGateWire, ExecutionReadinessWire } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { InfoLabel } from '../kit/info-tip.js';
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
import { gateHealthDown } from '../readiness/useExecutionReadiness.js';

/**
 * components/systems/SystemAccessReachability: how 系统与授权 says whether someone's agent can use a
 * system, and what is missing when it cannot: the reader's own (the line under a system's
 * name) and each member's (their row in 「授权」). The wording is
 * `readiness-copy.ts`'s, so this page and the chat's readiness strip never say it two ways.
 */

const GATE_STATUS_TONE: Readonly<Record<ExecutionReadinessGateWire['status'], string>> = {
  direct: 'chip-ok',
  via_worker: 'chip-info',
  unreachable: 'chip-warn',
};

export function gateStatusLabel(
  status: ExecutionReadinessGateWire['status'],
  t: Translate,
): string {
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
 *  itself (`hrefs.systems()`/`hrefs.access()`) — and their actual fix is already a control in this
 *  system's detail (「发布清单」 under 「动作」, 「授权…」 under 「授权」), so the link is a same-page
 *  no-op. The other reasons (`excluded_by_policy`/`excluded_by_profile`/`no_worker`)
 *  send the reader to a genuinely different page and keep their link. */
const SELF_PAGE_HREFS: ReadonlySet<string> = new Set([hrefs.systems(), hrefs.access()]);

function isSelfPageHref(href: string | undefined): boolean {
  return href !== undefined && SELF_PAGE_HREFS.has(href);
}

/** `gateReasonText`, on this page: what it says elsewhere about a suspended gate points here for the
 *  reason, which is already in the notice under the system's name. */
function reasonHere(
  reason: ExecutionReadinessGateWire['reason'],
  t: Translate,
  about: ReasonSubject,
  mismatch: ExecutionReadinessGateWire['definitionMismatch'],
): string {
  if (reason === 'suspended_by_platform') {
    return t(
      '平台暂停了它，对它的每次调用都被拒绝。工作区里解除不了，要请平台管理员恢复。',
      'The platform suspended it, so every call to it is refused. Nothing in this workspace lifts it; ask a platform administrator to resume it.',
    );
  }
  return gateReasonText(reason, t, about, refusalKind(mismatch));
}

/** Legacy 872: the gate's health when it makes an access that reads usable (`direct` /
 *  `via_worker`) fail now — the gate does not answer or refuses the platform's credentials — the
 *  same rule the readiness strip counts a gate as unusable by (`gateHealthDown`). `undefined` when
 *  the access already reads unusable (its reason says why) or the gate is not known to be down. */
export function downNow(
  status: ExecutionReadinessGateWire['status'],
  health: string | undefined,
):
  | { readonly health: 'unreachable' | 'unauthorized'; readonly status: 'direct' | 'via_worker' }
  | undefined {
  if (status === 'unreachable' || !gateHealthDown(health)) return undefined;
  return { health, status };
}

/** Legacy 1185: an access that reads usable on a gate whose own configuration refuses some of its
 *  Operations — never 「可直接调用」 alone. The detail above the tabs names them. */
function ExceptRefused({ health }: { readonly health: string | undefined }) {
  const t = useT();
  return health === 'misconfigured' ? (
    <span className="text-3 text-small">
      {t('门自己不放行的操作除外', 'except the operations the gate itself refuses')}
    </span>
  ) : null;
}

/** The reader's own: the chip, then why not and who can fix it — written out, with a link where it
 *  leads somewhere else (`isSelfPageHref`) and the reader can make the fix (audit P1-5). Their
 *  status is on `gate` itself (`execution_readiness`'s own read), no extra lookup. */
export function MyReachability({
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
  // Legacy 872: a gate that is down now reads 「用不了」 here too, as on the readiness strip.
  const down = downNow(gate.status, health);
  const shown = down ? 'unreachable' : gate.status;
  return (
    <div className="row-wrap" data-testid="system-access-my-reachability">
      <span
        className={`chip chip-s ${GATE_STATUS_TONE[shown]}`}
        data-testid="gatekeeper-reachability"
        data-status={gate.status}
        data-health={down?.health}
      >
        {/* Legacy 245 e: whose it is, so it never reads as a member's or the system's own. */}
        {t(`你：${gateStatusLabel(shown, t)}`, `You: ${gateStatusLabel(shown, t)}`)}
      </span>
      {down ? (
        <span className="text-3 text-small">{gateDownText(down.health, down.status, t)}</span>
      ) : gate.status === 'unreachable' ? (
        <>
          <span className="text-3 text-small">
            {reasonHere(gate.reason, t, 'me', gate.definitionMismatch)}
          </span>
          {gate.reason !== undefined ? (
            <FixHint
              href={isSelfPageHref(href) ? undefined : href}
              label={gateReasonLink(gate.reason, t)}
              ask={gateReasonAsk(gate.reason, reader, t)}
            />
          ) : null}
        </>
      ) : (
        <ExceptRefused health={health} />
      )}
    </div>
  );
}

/** One member's reachability of this system, in their row of 「授权」: the chip, then why not and who
 *  can fix it. `readiness` is their own `execution_readiness`; `undefined` while it is read
 *  (`pending`) or when it could not be. */
export function MemberReachability({
  http,
  readiness,
  pending,
  gateId,
  health,
  isSelf,
}: {
  readonly http: CapabilityCaller;
  readonly readiness: ExecutionReadinessWire | undefined;
  readonly pending: boolean;
  readonly gateId: string;
  /** Legacy 872: the gate's own health — a gate that is down fails every member's calls, whatever
   *  their access reads. */
  readonly health: string | undefined;
  readonly isSelf: boolean;
}) {
  const t = useT();
  const reader = useReadinessReader(http);
  const gateStatus = readiness?.gates.find((entry) => entry.gateId === gateId);
  // #541 review R2: another member's reasons are about their entry agent, not the reader's — a
  // setting only they change gets no link to the reader's own page.
  const about: ReasonSubject = isSelf ? 'me' : 'them';
  const down = gateStatus !== undefined ? downNow(gateStatus.status, health) : undefined;
  return (
    <span className="access-reach" data-testid="system-access-reachability">
      {readiness === undefined ? (
        <span className="text-3 text-small">
          {pending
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
        <>
          <span className="chip chip-ok chip-s">{t('可直接调用', 'Callable directly')}</span>
          <ExceptRefused health={health} />
        </>
      ) : gateStatus.status === 'via_worker' ? (
        <>
          <InfoLabel
            className="chip chip-info chip-s"
            tip={t(
              '写操作由 Worker 去做，入口智能体不能直接调用。',
              'Writes go through a Worker; the entry agent cannot call it directly.',
            )}
          >
            {t('需委派', 'Via a Worker')}
          </InfoLabel>
          <ExceptRefused health={health} />
        </>
      ) : (
        <>
          <span className="chip chip-warn chip-s">{t('用不了', 'Not usable')}</span>
          <span className="text-3 text-small">
            {reasonHere(gateStatus.reason, t, about, gateStatus.definitionMismatch)}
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
    </span>
  );
}
