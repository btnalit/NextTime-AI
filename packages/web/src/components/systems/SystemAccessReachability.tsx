import type { ExecutionReadinessGateWire, ExecutionReadinessWire } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { GateRefusal } from '../../lib/governance.js';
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
      return t('用不了', 'Not usable');
  }
}

/** Legacy 874: one word for a gate the platform suspended, in the list and in its detail. It is so
 *  for everyone, so it names no reader. */
export function gateSuspendedLabel(t: Translate): string {
  return t('平台已暂停', 'Suspended');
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
      '平台暂停了它，对它的每次调用都被拒绝。工作区里解除不了，需要平台管理员恢复。',
      'The platform suspended it, so every call to it is refused. Nothing in this workspace lifts it; a platform administrator can resume it.',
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
function ExceptRefused({ refusal }: { readonly refusal: GateRefusal | undefined }) {
  const t = useT();
  return refusal !== undefined ? (
    <span className="text-3 text-small">
      {t('门自己不放行的动作除外', 'except the actions the gate itself refuses')}
    </span>
  ) : null;
}

/** Legacy 1185: the refusal when it leaves nothing of an access that reads usable — all of the
 *  gate's Operations, or the reads that make it `direct`. Its writes may still go through then, so
 *  the chip says which part is unusable. */
export function refusedNow(
  status: ExecutionReadinessGateWire['status'],
  refusal: GateRefusal | undefined,
): 'all' | 'reads' | undefined {
  if (status === 'unreachable') return undefined;
  if (refusal === 'all') return 'all';
  return refusal === 'reads' && status === 'direct' ? 'reads' : undefined;
}

function refusedLabel(refused: 'all' | 'reads', t: Translate): string {
  return refused === 'all' ? t('用不了', 'Not usable') : t('只读用不了', 'Reads not usable');
}

function refusedText(refused: 'all' | 'reads', t: Translate): string {
  return refused === 'all'
    ? t(
        '门自己的配置不放行它的任何动作，每次调用都会被拒绝；授权解决不了。',
        'The gate’s own configuration refuses every one of its actions; no grant changes that.',
      )
    : t(
        '门自己的配置不放行它的任何只读动作，每次调用都会被拒绝。',
        'The gate’s own configuration refuses every one of its reads.',
      );
}

/** The reader's own: the chip, then why not and who can fix it — written out, with a link where it
 *  leads somewhere else (`isSelfPageHref`) and the reader can make the fix (audit P1-5). Their
 *  status is on `gate` itself (`execution_readiness`'s own read), no extra lookup. */
export function MyReachability({
  gate,
  health,
  refusal,
  reader,
}: {
  readonly gate: ExecutionReadinessGateWire;
  readonly health: string | undefined;
  /** Legacy 1185: what the gate's own configuration refuses of it. */
  readonly refusal: GateRefusal | undefined;
  readonly reader: ReadinessReader;
}) {
  const t = useT();
  const href = gate.reason !== undefined ? gateReasonHref(gate.reason, reader) : undefined;
  // Legacy 872: a gate that is down now reads 「用不了」 here too, as on the readiness strip.
  const down = downNow(gate.status, health);
  const refused = refusedNow(gate.status, refusal);
  const shown = down || refused ? 'unreachable' : gate.status;
  const label = refused ? refusedLabel(refused, t) : gateStatusLabel(shown, t);
  return (
    <div className="row-wrap" data-testid="system-access-my-reachability">
      <span
        className={`chip chip-s ${GATE_STATUS_TONE[shown]}`}
        data-testid="gatekeeper-reachability"
        data-status={gate.status}
        data-health={down?.health ?? (refused ? health : undefined)}
      >
        {/* Legacy 245 e: whose it is, so it never reads as a member's or the system's own. */}
        {gate.reason === 'suspended_by_platform'
          ? gateSuspendedLabel(t)
          : t(`你：${label}`, `You: ${label}`)}
      </span>
      {down ? (
        <span className="text-3 text-small">{gateDownText(down.health, down.status, t)}</span>
      ) : refused ? (
        <span className="text-3 text-small">{refusedText(refused, t)}</span>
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
        <ExceptRefused refusal={refusal} />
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
  refusal,
  isSelf,
}: {
  readonly http: CapabilityCaller;
  readonly readiness: ExecutionReadinessWire | undefined;
  readonly pending: boolean;
  readonly gateId: string;
  /** Legacy 872: the gate's own health — a gate that is down fails every member's calls, whatever
   *  their access reads. */
  readonly health: string | undefined;
  /** Legacy 1185: what the gate's own configuration refuses of it, for every member alike. */
  readonly refusal: GateRefusal | undefined;
  readonly isSelf: boolean;
}) {
  const t = useT();
  const reader = useReadinessReader(http);
  const gateStatus = readiness?.gates.find((entry) => entry.gateId === gateId);
  // #541 review R2: another member's reasons are about their entry agent, not the reader's — a
  // setting only they change gets no link to the reader's own page.
  const about: ReasonSubject = isSelf ? 'me' : 'them';
  const down = gateStatus !== undefined ? downNow(gateStatus.status, health) : undefined;
  const refused = gateStatus !== undefined ? refusedNow(gateStatus.status, refusal) : undefined;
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
      ) : refused ? (
        <>
          <span className="chip chip-warn chip-s" data-health={health}>
            {refusedLabel(refused, t)}
          </span>
          <span className="text-3 text-small">{refusedText(refused, t)}</span>
        </>
      ) : gateStatus.status === 'direct' ? (
        <>
          <span className="chip chip-ok chip-s">{t('可直接调用', 'Callable directly')}</span>
          <ExceptRefused refusal={refusal} />
        </>
      ) : gateStatus.status === 'via_worker' ? (
        <>
          <InfoLabel
            className="chip chip-info chip-s"
            tip={t(
              '执行类动作由 Worker 去做，智能体不能直接调用。',
              'Writes go through a Worker; the agent cannot call it directly.',
            )}
          >
            {t('需委派', 'Via a Worker')}
          </InfoLabel>
          <ExceptRefused refusal={refusal} />
        </>
      ) : (
        <>
          <span className="chip chip-warn chip-s">
            {gateStatus.reason === 'suspended_by_platform'
              ? gateSuspendedLabel(t)
              : t('用不了', 'Not usable')}
          </span>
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
