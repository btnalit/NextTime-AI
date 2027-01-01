import type { ConflictWire, FactWire } from '@nexttime/shared';
import { type MouseEvent, useId, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatSeen, shortId, zhJoin } from '../../lib/format.js';
import { freshnessOf } from '../../lib/graph-freshness.js';
import { type FactDirection, factDirection, neighbourId } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { epistemicStatusLabel } from '../../lib/labels.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { Field, describedBy } from '../kit/field.js';
import { RowMenu } from '../kit/row-menu.js';
import { Textarea } from '../kit/textarea.js';
import { useToast } from '../kit/toast.js';
import { AttestFactDialog } from './AttestFactDialog.js';
import { FreshnessChip } from './FreshnessChip.js';
import { useGraphObjects, useResolvedObjects } from './GraphObjectsContext.js';
import { SupersedeFactDialog } from './SupersedeFactDialog.js';

export interface FactRowProps {
  readonly fact: FactWire;
  /** The focused Object — decides which end is "the neighbour". */
  readonly objectId: string;
  readonly asOf: number;
  /** Open Conflicts this Fact is a side of (`lib/graph-view.ts` `conflictsByFactId`). */
  readonly conflicts?: readonly ConflictWire[];
  /** A click on the neighbour's name: walk to it (its own neighbours load; the trail grows). */
  readonly onExpand: (neighbourObjectId: string) => void;
  /** "溯源 Provenance": open the drawer with `explain{nodeId: fact.id}`. */
  readonly onProvenance: (fact: FactWire) => void;
  /** S8 W4-A (ui-audit epistemic gap "verify_fact"): present only when the row can offer its
   *  write actions (验证, and in the menu 附人工确认 / 取代 / 作废) — omitted (e.g. a read-only
   *  rendering, a test fixture) simply hides them. */
  readonly http?: CapabilityCaller;
  /** Called after a write that changes the Fact row itself (`verify_fact`, `supersede_fact`,
   *  `invalidate_fact`) — the caller re-reads `state_at` so the Object's Facts reflect it without
   *  a full page reload. An attestation changes no Fact field and does not call it. */
  readonly onFactChanged?: (factId: string) => void;
}

const DIRECTION_GLYPH: Readonly<Record<FactDirection, string>> = {
  out: '→',
  in: '←',
  self: '↺',
};

const DIRECTION_LABEL: Readonly<
  Record<FactDirection, { readonly zh: string; readonly en: string }>
> = {
  out: { zh: '指向', en: 'to' },
  in: { zh: '来自', en: 'from' },
  self: { zh: '指向', en: 'to' },
};

/**
 * components/graph/FactRow (docs/console/modules-design-2026-12-24.md 11.6 图谱): one Fact (Link)
 * touching the focused Object, on two lines — the relation, its direction and the neighbour; under
 * them how the platform knows it and when it was last seen — with one mark (its freshness, or that
 * it is in conflict). 「验证」 stands on the row; 溯源 and the three rarer writes are in its menu.
 * Validity, confidence and the Fact's id are in the 溯源 drawer.
 */
export function FactRow({
  fact,
  objectId,
  asOf,
  conflicts,
  onExpand,
  onProvenance,
  http,
  onFactChanged,
}: FactRowProps) {
  const t = useT();
  const toast = useToast();
  const { nameOf, hrefFor } = useGraphObjects();
  const direction = factDirection(fact, objectId);
  const otherId = neighbourId(fact, objectId);
  // Only a rendered row asks for its neighbour's name — collapsed groups cost nothing.
  useResolvedObjects(otherId === objectId ? [] : [otherId]);
  const inConflict = conflicts !== undefined && conflicts.length > 0;
  const [verifyOpen, setVerifyOpen] = useState(false);
  // STATUS leftover 89 + coverage gap G2: the menu's three writes — each its own surface.
  const [attestOpen, setAttestOpen] = useState(false);
  const [supersedeOpen, setSupersedeOpen] = useState(false);
  const [invalidateOpen, setInvalidateOpen] = useState(false);
  const [invalidateReason, setInvalidateReason] = useState('');
  const reasonId = useId();
  // Only an active Fact can be attested, superseded or invalidated (the kernel refuses the rest:
  // `attest_fact`'s FactNotActiveError, the Fact lifecycle table for the other two).
  const isActive = fact.supersededAt === null && fact.invalidatedAt === null;
  // #541 review M3: the menu's writes only for a role that may make them (not the auditor).
  const can = useRoleCan(http);
  const canChange =
    http !== undefined &&
    isActive &&
    can('attest_fact') !== false &&
    can('supersede_fact') !== false &&
    can('invalidate_fact') !== false;
  const neighbourLabel =
    otherId === objectId ? t('自身', 'self') : (nameOf(otherId) ?? shortId(otherId));
  // How a person reads this Fact in a dialog: the relation, then the Object on the other end.
  const factLabel = `${fact.linkType} ${DIRECTION_GLYPH[direction]} ${neighbourLabel}`;
  // "验证 Verify" is offered only for an active, not-yet-verified Fact (I3.6's own `verify_fact`
  // check — no Evidence on file — is discovered at confirm time via the 409 the call returns, not
  // pre-checked here: this console has no read for "does this Fact have Evidence" cheaper than
  // just trying the write, and every other write-gap in this app degrades the same way, through
  // the confirm's own inline error rather than a second round trip first).
  const canVerify =
    http !== undefined &&
    isActive &&
    fact.epistemicStatus !== 'verified' &&
    can('verify_fact') !== false;
  const freshness = freshnessOf(
    {
      lastObservedAt: fact.lastObservedAt,
      supersededAt: fact.supersededAt,
      invalidatedAt: fact.invalidatedAt,
      invalidationReason: fact.invalidationReason,
      epistemicStatus: fact.epistemicStatus,
      inConflict,
    },
    asOf,
  );
  const seen = formatSeen(fact.lastObservedAt, t, asOf);
  const recorded = formatSeen(fact.recordedAt, t, asOf);
  // When it was last seen; without an observation, that nobody has checked it, or since when the
  // platform holds it.
  const clock = fact.lastObservedAt
    ? seen
    : isActive && fact.epistemicStatus !== 'verified' && fact.epistemicStatus !== 'contradicted'
      ? t('还没验证', 'not verified yet')
      : t(zhJoin(recorded, '记录'), `recorded ${recorded}`);

  function walk(event: MouseEvent<HTMLAnchorElement>): void {
    // A new tab or window is the browser's own business.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    onExpand(otherId);
  }

  const actions = [
    {
      id: 'provenance',
      label: t('溯源', 'Provenance'),
      onSelect: () => onProvenance(fact),
      testId: 'graph-fact-provenance',
    },
    ...(canChange
      ? [
          {
            id: 'attest',
            label: t('附人工确认', 'Add a human attestation'),
            onSelect: () => setAttestOpen(true),
            testId: 'graph-fact-attest',
          },
          {
            id: 'supersede',
            label: t('取代…', 'Supersede…'),
            onSelect: () => setSupersedeOpen(true),
            testId: 'graph-fact-supersede',
          },
          {
            id: 'invalidate',
            label: t('作废…', 'Invalidate…'),
            onSelect: () => setInvalidateOpen(true),
            danger: true,
            testId: 'graph-fact-invalidate',
          },
        ]
      : []),
  ];

  return (
    <li
      className="graph-fact-row"
      data-testid="graph-fact-row"
      data-fact-id={fact.id}
      data-direction={direction}
      data-freshness={freshness.kind}
    >
      <div className="graph-fact-main">
        <div className="graph-fact-line">
          <span className="graph-fact-relation">{fact.linkType}</span>{' '}
          <span className="graph-fact-direction" aria-hidden>
            {DIRECTION_GLYPH[direction]}
          </span>
          <span className="visually-hidden">
            {t(DIRECTION_LABEL[direction].zh, DIRECTION_LABEL[direction].en)}
          </span>{' '}
          {otherId === objectId ? (
            <span data-testid="graph-fact-neighbour">{neighbourLabel}</span>
          ) : (
            <a
              className="graph-fact-neighbour"
              href={hrefFor(otherId)}
              title={otherId}
              onClick={walk}
              data-testid="graph-fact-neighbour"
            >
              {neighbourLabel}
            </a>
          )}
        </div>
        <div className="graph-fact-facts">
          <span data-testid="graph-fact-epistemic-status">
            {epistemicStatusLabel(fact.epistemicStatus, t)}
          </span>
          <span title={formatDateTime(fact.lastObservedAt ?? fact.recordedAt)}>{clock}</span>
          {conflicts !== undefined && conflicts.length > 1 ? (
            <span data-testid="graph-fact-conflicts">
              {t(`${conflicts.length} 个冲突`, `${conflicts.length} Conflicts`)}
            </span>
          ) : null}
        </div>
      </div>
      <FreshnessChip freshness={freshness} size="s" testId="graph-fact-freshness" />
      <div className="graph-fact-tools">
        {canVerify ? (
          <Confirm
            tier="medium"
            open={verifyOpen}
            onOpenChange={setVerifyOpen}
            anchor={
              <Button
                variant="ghost"
                size="s"
                onClick={() => setVerifyOpen(true)}
                data-testid="graph-fact-verify"
              >
                {t('验证', 'Verify')}
              </Button>
            }
            title={t('把该事实标记为已验证', 'Mark this Fact as verified')}
            description={t(
              '把认知状态提升为“已验证”——需要该事实已经附有证据（机器证据，或这一行菜单里的「附人工确认」），否则会被拒绝。此操作会写入审计。',
              'Promotes the epistemic status to “verified” — the Fact must already have Evidence on file (machine evidence, or Add a human attestation in this row’s menu), or the call is refused. Recorded in the audit log.',
            )}
            confirmLabel={t('验证', 'Verify')}
            onConfirm={async () => {
              await (http as CapabilityCaller).call('verify_fact', { factId: fact.id });
              toast.push({ tone: 'ok', title: t('已验证', 'Verified'), description: factLabel });
              onFactChanged?.(fact.id);
            }}
            errorOverrides={{
              conflict: t(
                '没有验证：这条事实还没有证据，或者它的状态刚变过（例如别人已经验证，或它有了矛盾）。没有证据时，先附人工确认再验证；有证据就刷新后再看。',
                'Not verified: the Fact has no Evidence yet, or its status just changed (someone else verified it, or it is now contradicted). Without Evidence, add a human attestation first; otherwise refresh and look again.',
              ),
            }}
            testId="graph-fact-verify-confirm"
          />
        ) : null}
        {canChange ? (
          <Confirm
            tier="medium"
            danger
            open={invalidateOpen}
            onOpenChange={(open) => {
              setInvalidateOpen(open);
              if (!open) setInvalidateReason('');
            }}
            anchor={<RowMenu rowName={factLabel} items={actions} testId="graph-fact-menu" />}
            title={t('作废该事实', 'Invalidate this Fact')}
            target={factLabel}
            impact={[
              t(
                '该事实标记为失效，不再出现在当前图谱中（按时间点仍可回看）',
                'The Fact is marked invalid and leaves the current graph (still visible as of an earlier time)',
              ),
              t(
                '不能撤回：之后只能由新的断言或观测重新写入',
                'Cannot be undone — only a new assertion or observation can bring it back',
              ),
              t(
                '原因记为它的失效原因，并写入审计',
                'The reason is kept as its invalidation reason and recorded in the audit log',
              ),
            ]}
            confirmLabel={t('作废', 'Invalidate')}
            confirmDisabled={invalidateReason.trim() === ''}
            onConfirm={async () => {
              await (http as CapabilityCaller).call('invalidate_fact', {
                factId: fact.id,
                reason: invalidateReason.trim(),
              });
              toast.push({ tone: 'ok', title: t('已作废', 'Invalidated'), description: factLabel });
              onFactChanged?.(fact.id);
            }}
            testId="graph-fact-invalidate-confirm"
          >
            <Field id={reasonId} label={t('原因', 'Reason')} required>
              <Textarea
                id={reasonId}
                aria-label={t('原因', 'Reason')}
                value={invalidateReason}
                onChange={(event) => setInvalidateReason(event.target.value)}
                minRows={2}
                maxRows={5}
                aria-required
                aria-describedby={describedBy(reasonId, false, false)}
                data-testid="graph-fact-invalidate-reason"
              />
            </Field>
          </Confirm>
        ) : (
          <Button
            variant="ghost"
            size="s"
            onClick={() => onProvenance(fact)}
            data-testid="graph-fact-provenance"
          >
            {t('溯源', 'Provenance')}
          </Button>
        )}
      </div>
      {http !== undefined ? (
        <>
          <AttestFactDialog
            http={http}
            fact={attestOpen ? fact : null}
            factLabel={factLabel}
            onClose={() => setAttestOpen(false)}
            onAttested={() =>
              toast.push({
                tone: 'ok',
                title: t('已附人工确认', 'Human attestation recorded'),
                description:
                  fact.epistemicStatus === 'verified'
                    ? factLabel
                    : t('现在可以「验证」该事实。', 'The Fact can now be verified.'),
              })
            }
          />
          <SupersedeFactDialog
            http={http}
            fact={supersedeOpen ? fact : null}
            factLabel={factLabel}
            onClose={() => setSupersedeOpen(false)}
            onSuperseded={() => {
              toast.push({ tone: 'ok', title: t('已取代', 'Superseded'), description: factLabel });
              onFactChanged?.(fact.id);
            }}
          />
        </>
      ) : null}
    </li>
  );
}
