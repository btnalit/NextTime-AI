import type { PublishEvaluationReview } from '@nexttime/shared';
import { useState } from 'react';
import {
  type PublishCredentialReview,
  usePublishCredentialReview,
} from '../../lib/credential-review.js';
import { actionKindTagText } from '../../lib/format.js';
import type { OperationCatalogRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import {
  GovernanceChangeList,
  type OperationClassificationWire,
  firstPublishConsequence,
  firstPublishNeedsConfirm,
  governanceConsequences,
  governanceFieldsText,
  isLoosening,
} from '../connect/GovernanceChange.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { CredentialReview } from '../kit/credential-review.js';
import { Notice } from '../kit/notice.js';

/**
 * components/catalog/PublishConfirm: what a person sees and confirms before a draft in the
 * capability catalog is published, for all four publish paths (Operation, Skill, Procedure,
 * Worker) — the credential question in front of Publish (decision 2026-10-09 "二次确认"), the
 * governance-change and first-version confirms of an Operation, which draft a confirmation is for
 * (the subject key each tab's question is keyed by) and the params a confirmed publish carries.
 *
 * Split out of `components/CatalogPage.tsx` (docs/console/backlog.md C-001) so the credentials
 * seat reviews this file rather than the whole catalog page; `docs/state/review-map.json`'s
 * 「控制台的审批与授权决定」 rule lists it. The tabs still own the `publish_*` calls themselves —
 * they spread what the `*PublishParams` functions below return into them.
 */

/** Operation (legacy 174): the question is about one draft's content — keyed by its digest too,
 *  so a gate re-import that rewrites the draft in place drops the tick instead of confirming new
 *  content. S11 「门确认不存在」 B-a's question uses the same key. */
export function operationDraftKey(
  itemId: string | undefined,
  selected: Pick<OperationCatalogRow, 'draftDigest'> | undefined,
): string | null {
  return itemId ? `${itemId}@${selected?.draftDigest ?? ''}` : null;
}

/** Skill and Procedure: the version this detail shows (`id@version`). */
export function definitionVersionKey(
  row: { readonly id: string; readonly version: number } | undefined,
): string | null {
  return row ? `${row.id}@${row.version}` : null;
}

/** The credential question of the Operations tab, for the draft `itemId` selects. */
export function useOperationPublishReview(
  itemId: string | undefined,
  selected: Pick<OperationCatalogRow, 'draftDigest'> | undefined,
): PublishCredentialReview {
  return usePublishCredentialReview(operationDraftKey(itemId, selected));
}

/** The credential question of the Skills / Procedures tab, for the draft selected — keyed by its
 *  digest too, as an Operation's is. */
export function useDefinitionPublishReview(
  selected:
    | { readonly id: string; readonly version: number; readonly draftDigest?: string }
    | undefined,
): PublishCredentialReview {
  return usePublishCredentialReview(
    selected ? `${definitionVersionKey(selected)}@${selected.draftDigest ?? ''}` : null,
  );
}

/** The credential question of the Workers tab — `itemId` is the row's `id@version` (`workerKey`),
 *  so a new version asks afresh. */
export function useWorkerPublishReview(itemId: string | undefined): PublishCredentialReview {
  return usePublishCredentialReview(itemId ?? null);
}

/** What `publish_operation` adds for the draft this detail shows: the credential confirmation and
 *  (review #493 on #583) the draft's digest, not whatever replaced it since. */
export function operationPublishParams(
  row: Pick<OperationCatalogRow, 'draftDigest'>,
  review: PublishCredentialReview,
): { credentialsReviewed?: true; draftDigest?: string } {
  return {
    ...review.params(),
    ...(row.draftDigest !== undefined ? { draftDigest: row.draftDigest } : {}),
  };
}

/** What `publish_skill` adds: the credential confirmation, and (legacy 300) the version this
 *  detail shows, not a newer one proposed since — and (review #493 on #764, F1) its content, not
 *  another draft proposed under that version. `evaluationReview` (S10 E3-3a): the evaluation
 *  evidence the publish names. */
export function skillPublishParams(
  row: { readonly version: number; readonly draftDigest?: string },
  review: PublishCredentialReview,
  evaluationReview?: PublishEvaluationReview,
): Record<string, unknown> {
  return {
    ...review.params(),
    version: row.version,
    draftDigest: row.draftDigest,
    ...(evaluationReview !== undefined ? { evaluationReview } : {}),
  };
}

/** What `publish_procedure` adds — the same pinning as a Skill's (legacy 300, review #493 on
 *  #764 F1). */
export function procedurePublishParams(
  row: { readonly version: number; readonly draftDigest?: string },
  review: PublishCredentialReview,
): Record<string, unknown> {
  return { ...review.params(), version: row.version, draftDigest: row.draftDigest };
}

/** What `publish_worker_definition` adds: the version this detail shows and the confirmation. */
export function workerPublishParams(
  row: { readonly id: string; readonly version: number },
  review: PublishCredentialReview,
): Record<string, unknown> {
  return { definitionId: row.id, version: row.version, ...review.params() };
}

/** R-19 (decision D-17): Publish for a draft that changes the published version's mode / blast
 *  radius / auto-approvable — a `medium` confirm listing old → new from the kernel's own
 *  `governanceChange`, danger-styled with what it means when the kernel's direction loosens. A
 *  draft with no such change (a new Operation, or one whose classification is unchanged) keeps the
 *  plain one-click Publish. */
export function PublishGovernanceConfirm({
  row,
  change,
  busy,
  blocked,
  onConfirm,
  testId,
}: {
  readonly row: OperationCatalogRow;
  readonly change: NonNullable<OperationCatalogRow['governanceChange']>;
  readonly busy: boolean;
  /** An open credential question (`CredentialReview`) is unanswered. */
  readonly blocked: boolean;
  readonly onConfirm: () => Promise<void>;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const item = { name: row.name, ...change };
  const consequences = governanceConsequences(item, t, false);
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      anchor={
        // ux-lint-allow-disabled: the 「已核对凭据」 checkbox (CredentialReview) right above says why.
        <Button
          variant="primary"
          size="s"
          disabled={busy || blocked}
          aria-busy={busy || undefined}
          onClick={() => setOpen(true)}
          data-testid={`${testId}-trigger`}
        >
          {t('发布', 'Publish')}
        </Button>
      }
      title={t('发布这个 Operation', 'Publish this operation')}
      description={t(
        '这个草稿改了当前生效版本的治理字段——它们决定这个 Operation 要不要人工审批、要不要授权、调用方等不等审批结果，以及它的请求和同一个系统上的其他请求怎么排队。发布后替换当前版本。',
        'This draft changes governance fields of the version in effect — they decide whether this operation needs a person’s approval and a grant, whether the caller waits for the decision, and how its requests queue with other requests on the system. Publishing replaces the current version.',
      )}
      target={actionKindTagText(row.name)}
      confirmLabel={t('发布', 'Publish')}
      danger={isLoosening(change.direction)}
      onConfirm={onConfirm}
      testId={testId}
    >
      {/* Legacy 404 (UX acceptance of #653): the change being confirmed comes first, ahead of
       *  what loosening it means — on a short window it used to sit under the fold. */}
      <GovernanceChangeList items={[item]} single />
      {consequences.length > 0 ? (
        <Notice tone="warn" testId={`${testId}-loosens`}>
          <ul className="stack-s" style={{ margin: 0, paddingLeft: '1.2em' }}>
            {consequences.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </Confirm>
  );
}

/** Legacy 349 (UX acceptance of #612): an Operation's first version that writes or is high
 *  impact is confirmed before it is published — there is no version in effect to compare with, so
 *  the confirm says what publishing lets happen instead. */
export function PublishFirstVersionConfirm({
  row,
  fields,
  busy,
  blocked,
  onConfirm,
  testId,
}: {
  readonly row: OperationCatalogRow;
  readonly fields: OperationClassificationWire;
  readonly busy: boolean;
  /** An open credential question (`CredentialReview`) is unanswered. */
  readonly blocked: boolean;
  readonly onConfirm: () => Promise<void>;
  readonly testId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      anchor={
        // ux-lint-allow-disabled: the 「已核对凭据」 checkbox (CredentialReview) right above says why.
        <Button
          variant="primary"
          size="s"
          disabled={busy || blocked}
          aria-busy={busy || undefined}
          onClick={() => setOpen(true)}
          data-testid={`${testId}-trigger`}
        >
          {t('发布', 'Publish')}
        </Button>
      }
      title={t('发布这个 Operation', 'Publish this operation')}
      description={t(
        `这是它第一次发布，分类为「${governanceFieldsText(fields, t)}」。发布后它马上可以被调用；分类决定要不要授权、要不要人工审批，发布前请核对。`,
        `This is its first published version, classified “${governanceFieldsText(fields, t)}”. It can be called as soon as it is published; the classification decides whether it needs a grant and a person's approval — check it before publishing.`,
      )}
      target={actionKindTagText(row.name)}
      impact={[firstPublishConsequence(null, fields, t)]}
      confirmLabel={t('发布', 'Publish')}
      onConfirm={onConfirm}
      testId={testId}
    />
  );
}

/**
 * Which confirmation an Operation draft's Publish asks for — decided here, not in the tab, because
 * the kernel cannot decide it: `publish_operation` carries no "governance change seen" flag, so a
 * draft the console lets through in one click is published (#1659 review, credentials seat: a
 * condition narrowed to `loosened` would publish a `mixed` draft unasked).
 *
 * - `governance`: a revision whose governance fields move (`governanceChange.direction` is not
 *   `neutral`) — {@link PublishGovernanceConfirm};
 * - `first`: a first version whose classification needs a look (`firstPublishNeedsConfirm`) —
 *   {@link PublishFirstVersionConfirm};
 * - `none`: the plain Publish button (a neutral revision; a row from an older kernel without the
 *   three fields).
 */
export type OperationPublishConfirm = 'governance' | 'first' | 'none';

export function operationPublishConfirm(row: OperationCatalogRow): OperationPublishConfirm {
  if (row.governanceChange !== undefined) {
    return row.governanceChange.direction !== 'neutral' ? 'governance' : 'none';
  }
  const fields = governanceFieldsOf(row);
  return fields !== null && firstPublishNeedsConfirm(fields) ? 'first' : 'none';
}

/** The fields a first-publish confirm reads — `null` when the row does not carry all three (an
 *  older kernel), so it falls back to the plain button rather than guessing. */
export function governanceFieldsOf(row: OperationCatalogRow): OperationClassificationWire | null {
  if (row.mode === undefined || row.blastRadius === undefined || row.autoApprovable === undefined) {
    return null;
  }
  return {
    mode: row.mode as OperationClassificationWire['mode'],
    blastRadius: row.blastRadius as OperationClassificationWire['blastRadius'],
    autoApprovable: row.autoApprovable,
  };
}

/** The credential question in front of a draft's Publish (decision 2026-10-09 "二次确认") — open
 *  only after the kernel refused a publish of this draft (lib/credential-review.ts). */
export function PublishCredentialSlot({
  review,
  busy,
  fieldNames,
}: {
  readonly review: PublishCredentialReview;
  readonly busy: boolean;
  readonly fieldNames?: Readonly<Record<string, string>>;
}) {
  return (
    <CredentialReview
      count={review.count}
      paths={review.paths}
      fieldNames={fieldNames}
      subject="publish"
      checked={review.checked}
      onChange={review.setChecked}
      disabled={busy}
    />
  );
}
