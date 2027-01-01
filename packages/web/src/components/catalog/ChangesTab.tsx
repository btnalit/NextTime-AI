import {
  CHANGE_ROLLBACK_IN_USE_CAP,
  type ChangeItemWire,
  type ChangePrincipalRefWire,
  type ChangeRollbackItemWire,
  type ChangeRollbackPreviewWire,
  type ChangeSegmentDetailWire,
  type ChangeSegmentWire,
  type ChangeWideningReasonWire,
  type OntologyTypeNamesWire,
  type OperationFieldChangeWire,
  type ReceivedAdminProposalSegmentWire,
} from '@nexttime/shared';
import { useEffect, useState } from 'react';
import {
  invalidateCapability,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import { formatDateTime, formatRelative, shortId, zhJoin } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { operationFieldLabel, principalShownName } from '../../lib/labels.js';
import { ontologyLinkEndsText } from '../../lib/ontology-link-ends.js';
import { type NavigateOptions, hrefs } from '../../lib/router.js';
import { BLAST_RADIUS_TONES, labelText } from '../../lib/status-tone.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { KeyValue } from '../kit/key-value.js';
import { List } from '../kit/list-row.js';
import { MasterDetail } from '../kit/master-detail.js';
import { Notice } from '../kit/notice.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { StillNeeded } from '../kit/still-needed.js';
import { announceReadinessChange } from '../readiness/useExecutionReadiness.js';
import { CATALOG_LIST, CatalogFold, CatalogRow } from './CatalogLayout.js';
import { ChangeVerificationSection } from './ChangeVerification.js';

export interface ChangesTabProps {
  readonly http: CapabilityCaller;
  /** The selected install record's id (`#/govern/catalog/changes/<id>`). */
  readonly itemId: string | undefined;
  readonly onSelectItem: (itemId: string | null, options?: NavigateOptions) => void;
  /** A roll-back changed what is installed: 能力包 reads its packs again (its other tabs list and
   *  count them). */
  readonly onPacksChanged?: () => void;
}

/** 「能力包 ops-assets v2」 — what an install record installed: a pack (S11 P1-C: a module is a
 *  pack with one ontology part, so a module install before P1-C reads the same), or (S11 AA3b-2)
 *  「管理员提案 ops-tuning」 — a segment of an admin proposal, by the source name it proposed under
 *  (its version is the proposal's id, never shown as a number). */
export function sourceLabel(segment: Pick<ChangeSegmentWire, 'source'>, t: Translate): string {
  const { kind, name, version } = segment.source;
  if (kind === 'admin_proposal') return t(`管理员提案 ${name}`, `Admin proposal ${name}`);
  return t(`能力包 ${name} v${version}`, `Pack ${name} v${version}`);
}

/** S11 AA3b-2: who proposed an admin proposal's segment — the platform administrator whose admin
 *  agent wrote it, by the name they had then. */
function adminProposerText(segment: ChangeSegmentWire, t: Translate): string | null {
  const proposer = segment.adminProposal?.proposedBy;
  if (!proposer) return null;
  const name = proposer.displayName || shortId(proposer.userId);
  return t(`平台管理员 ${name} 的管理员智能体`, `${name}'s admin agent (platform administrator)`);
}

function principalName(ref: ChangePrincipalRefWire, t: Translate): string {
  return principalShownName(ref.displayName, t) ?? shortId(ref.id);
}

/** Who applied it, as one phrase. `platform`: the platform installed it with the workspace (it is
 *  recorded under the first owner, who did nothing themselves). */
function appliedByText(segment: ChangeSegmentWire, t: Translate): string {
  return segment.channel === 'platform'
    ? t('创建工作区时由平台安装', 'Installed by the platform with the workspace')
    : t(
        `由 ${principalName(segment.appliedBy, t)} 应用`,
        `Applied by ${principalName(segment.appliedBy, t)}`,
      );
}

const SECTION_LABEL: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  objectTypes: { zh: '对象类型', en: 'object type' },
  linkTypes: { zh: '关系类型', en: 'link type' },
  actionTypes: { zh: '动作类型', en: 'action type' },
};

const REASON_LABEL: Readonly<
  Record<ChangeWideningReasonWire['reason'], { readonly zh: string; readonly en: string }>
> = {
  added: { zh: '新增', en: 'added' },
  removed: { zh: '去掉', en: 'taken out' },
  loosened: { zh: '放宽', en: 'loosened' },
  changed: { zh: '改变', en: 'changed' },
  unrecognized: { zh: '无法识别', en: 'not recognized' },
};

const WIDENING_PATH = /^(objectTypes|linkTypes|actionTypes)\[([^\]]+)\](?:\.(.+))?$/;

/** A Skill's or Worker's field name for people (S11 P1-D; an unknown one as it is). */
export function contentFieldText(field: string, t: Translate): string {
  switch (field) {
    case 'name':
      return t('名称', 'name');
    case 'description':
      return t('说明', 'description');
    case 'markdown':
      return t('正文', 'body');
    case 'applicable':
      return t('适用范围', 'applies to');
    case 'systemPrompt':
      return t('系统提示词', 'system prompt');
    case 'model':
      return t('模型', 'model');
    case 'skills':
      return t('挂载的 Skill', 'mounted Skills');
    case 'capabilities':
      return t('能力范围', 'capabilities');
    case 'gates':
      return t('可操作的系统', 'systems it may act on');
    case 'egressDeny':
      return t('禁止访问的地址', 'denied hosts');
    case 'tokenBudget':
      return t('Token 预算', 'token budget');
    default:
      return field;
  }
}

/** 「Worker 挂载的 Skill 增加」 — a Skill's or Worker's widening reason (path `skill` / `worker`,
 *  or one of its fields). A list loosens by growing, except the hosts a Worker is denied. */
function contentWideningText(
  subject: 'skill' | 'worker',
  field: string | undefined,
  reason: ChangeWideningReasonWire['reason'],
  t: Translate,
): string {
  const noun = subject === 'skill' ? 'Skill' : 'Worker';
  if (field === undefined) {
    return subject === 'skill'
      ? t(
          '新增这个 Skill：挂载它的 Worker 会读到它的全文',
          'adds this Skill: a Worker that mounts it reads all of it',
        )
      : t(
          '新增这个 Worker：能委派任务的助手都可以调用它',
          'adds this Worker: any agent that delegates may invoke it',
        );
  }
  const label = contentFieldText(field, t);
  switch (reason) {
    case 'loosened':
      return field === 'egressDeny'
        ? t(`${noun} ${zhJoin(label, '减少')}`, `${noun} ${label}: fewer`)
        : t(`${noun} ${zhJoin(label, '增加')}`, `${noun} ${label}: more`);
    case 'unrecognized':
      return t(`${noun} 字段 ${field}：无法识别`, `${noun} field ${field}: not recognized`);
    default:
      return t(`${noun} ${zhJoin(label, '有改动')}`, `${noun} ${label} changed`);
  }
}

const CONTENT_WIDENING_PATH = /^(skill|worker)(?:\.(.+))?$/;

/** 「Operation 改为可自动批准」 — an Operation's widening reason (path `operation` or one of its
 *  fields, S11 P1-E): the looser way of each governance field in words, other fields by label. */
function operationWideningText(
  field: string | undefined,
  reason: ChangeWideningReasonWire['reason'],
  t: Translate,
): string {
  if (field === undefined) {
    return t(
      '新增这个 Operation：助手可以请求调用它',
      'adds this Operation: agents may request calls of it',
    );
  }
  if (reason === 'loosened') {
    switch (field) {
      case 'auto_approvable':
        return t('Operation 改为可自动批准', 'Operation becomes auto-approvable');
      case 'await_decision':
        return t('Operation 不再等审批结果', 'Operation no longer waits for the decision');
      case 'blast_radius':
        return t('Operation 影响级调低', 'Operation blast radius lowered');
      case 'reads':
        return t('Operation 读取的资源增加', 'Operation reads more');
      case 'writes':
        return t('Operation 写入的资源增加', 'Operation writes more');
      case 'target':
        return t(
          'Operation 改为按目标排队：别的目标上的请求不再等它',
          'Operation queues per target: requests on other targets no longer wait for it',
        );
    }
  }
  const label = operationFieldLabel(field, t);
  return reason === 'unrecognized'
    ? t(`Operation 字段 ${field}：无法识别`, `Operation field ${field}: not recognized`)
    : reason === 'loosened'
      ? t(`Operation ${zhJoin(label, '放宽')}`, `Operation ${label} loosened`)
      : t(`Operation ${zhJoin(label, '有改动')}`, `Operation ${label} changed`);
}

const OPERATION_WIDENING_PATH = /^operation(?:\.(.+))?$/;

/** One widening reason as a sentence: 「去掉动作类型 restart」, 「动作类型 restart 的 mode 放宽」,
 *  「Skill 正文有改动」. */
export function wideningText(widening: ChangeWideningReasonWire, t: Translate): string {
  const reason = REASON_LABEL[widening.reason];
  const content = CONTENT_WIDENING_PATH.exec(widening.path);
  if (content?.[1] === 'skill' || content?.[1] === 'worker') {
    return contentWideningText(content[1], content[2], widening.reason, t);
  }
  const operation = OPERATION_WIDENING_PATH.exec(widening.path);
  if (operation) return operationWideningText(operation[1], widening.reason, t);
  const match = WIDENING_PATH.exec(widening.path);
  const section = match?.[1] ? SECTION_LABEL[match[1]] : undefined;
  if (!match || !section) {
    return t(`字段 ${widening.path}：${reason.zh}`, `field ${widening.path}: ${reason.en}`);
  }
  const name = match[2] ?? '';
  const field = match[3];
  if (field) {
    return t(
      `${section.zh} ${name} 的 ${field}${reason.zh}`,
      `${section.en} ${name}: ${field} ${reason.en}`,
    );
  }
  return t(`${reason.zh}${section.zh} ${name}`, `${section.en} ${name} ${reason.en}`);
}

/** What a change item changes, by kind: 「本体 ops-assets」, 「Skill docker-triage」, 「Worker
 *  ops-runner」 (S11 P1-D), 「Operation container.restart（门 docker）」 (P1-E). */
export type ChangeSubject =
  | { readonly kind: 'ontology_version'; readonly target: { readonly family: string } }
  | {
      readonly kind: 'skill_version' | 'worker_definition_version';
      readonly target: { readonly name: string };
    }
  | {
      readonly kind: 'operation_version';
      readonly target: { readonly name: string; readonly gatekeeperName: string };
    };

export function changeSubjectText(item: ChangeSubject, t: Translate): string {
  switch (item.kind) {
    case 'ontology_version':
      return t(`本体 ${item.target.family}`, `Ontology ${item.target.family}`);
    case 'skill_version':
      return `Skill ${item.target.name}`;
    case 'worker_definition_version':
      return `Worker ${item.target.name}`;
    case 'operation_version':
      return t(
        `Operation ${item.target.name}（门 ${item.target.gatekeeperName}）`,
        `Operation ${item.target.name} (gate ${item.target.gatekeeperName})`,
      );
  }
}

/** The family's own version noun: 本体 / Skill / Worker / Operation 版本. */
function familyNoun(kind: ChangeItemWire['kind'], t: Translate): string {
  switch (kind) {
    case 'ontology_version':
      return t('本体', 'Ontology');
    case 'skill_version':
      return 'Skill';
    case 'worker_definition_version':
      return 'Worker';
    case 'operation_version':
      return 'Operation';
  }
}

/** 「是」, 「高影响」, 「Container、Host」 — one governance field's value on an Operation version
 *  (also the admin proposal review's, `AdminProposalsTab`). */
export function operationValueText(
  field: OperationFieldChangeWire['field'],
  value: OperationFieldChangeWire['before'],
  t: Translate,
): string {
  if (value === null) return t('未设置', 'not set');
  if (typeof value === 'boolean') return value ? t('是', 'yes') : t('否', 'no');
  if (Array.isArray(value)) return value.length > 0 ? value.join(t('、', ', ')) : t('无', 'none');
  if (field === 'blast_radius' && Object.hasOwn(BLAST_RADIUS_TONES, value)) {
    return labelText(BLAST_RADIUS_TONES[value as keyof typeof BLAST_RADIUS_TONES], t);
  }
  return value;
}

/** The rollback preview's boundary confirmation names which way the change goes (UX on #1052): the
 *  reasons below it are what the rollback does, from the version now installed back to the one
 *  before it, so 「Skill 正文有改动」 alone does not say whether it is the install or its undoing. */
function rollbackWideningLead(
  item: ChangeSubject & {
    readonly from: { readonly version: number } | null;
    readonly to: { readonly version: number } | null;
  },
  t: Translate,
): string {
  const subject = changeSubjectText(item, t);
  if (item.to === null) {
    return t(
      `我确认撤销会改变权限边界（${zhJoin('撤销后工作区里不再有', subject)}）：`,
      `I confirm the rollback moves an authority boundary (afterwards the workspace no longer has ${subject}): `,
    );
  }
  return t(
    `我确认撤销会改变权限边界（${zhJoin(zhJoin('撤销后', subject), `从${versionText(item.from, t)}回到${versionText(item.to, t)}`)}）：`,
    `I confirm the rollback moves an authority boundary (afterwards ${subject} goes from ${versionText(item.from, t)} back to ${versionText(item.to, t)}): `,
  );
}

function versionText(version: { readonly version: number } | null, t: Translate): string {
  return version === null
    ? t('未安装', 'not installed')
    : t(`第 ${version.version} 版`, `v${version.version}`);
}

type WorkerItemGates = Extract<ChangeItemWire, { kind: 'worker_definition_version' }>['gates'];
type ChangeGateRef = NonNullable<WorkerItemGates['after']>[number];

/** The gates in `from` that `to` has not, by id. */
function gatesMissing(
  from: readonly ChangeGateRef[],
  to: readonly ChangeGateRef[],
): readonly ChangeGateRef[] {
  const kept = new Set(to.map((gate) => gate.id));
  return from.filter((gate) => !kept.has(gate.id));
}

function gateNamesText(gates: readonly ChangeGateRef[], t: Translate): string {
  return gates.map((gate) => gate.name).join(t('、', ', '));
}

/** How many names of one kind `typeNamesText` spells out before 「等 N 个」. */
const TYPE_NAMES_SHOWN = 5;

/** 「对象类型 A、B；关系类型 c」 — type names by kind (the first few of each kind, then how many in
 *  all), or `null` for none: what a rollback takes out, what an install adds, takes out or
 *  changes (`PacksTab`). */
export function typeNamesText(names: OntologyTypeNamesWire, t: Translate): string | null {
  const parts: string[] = [];
  for (const key of ['objectTypes', 'linkTypes', 'actionTypes'] as const) {
    const named = names[key];
    const section = SECTION_LABEL[key];
    if (named.length === 0 || !section) continue;
    const shown = named.slice(0, TYPE_NAMES_SHOWN);
    const more = named.length - shown.length;
    parts.push(
      more > 0
        ? t(
            `${section.zh} ${shown.join('、')} 等 ${named.length} 个`,
            `${section.en}s ${shown.join(', ')} and ${more} more`,
          )
        : t(`${section.zh} ${shown.join('、')}`, `${section.en}s ${shown.join(', ')}`),
    );
  }
  return parts.length > 0 ? parts.join(t('；', '; ')) : null;
}

/**
 * components/catalog/ChangesTab: 能力包 · 安装记录 (`#/govern/catalog/changes`, S11 P1-B). Every
 * pack install or upgrade since the ChangePlan core is one **安装记录** (a ChangePlan segment);
 * what it changed are its **改动项** (a new version of an ontology family, a Skill or a Worker,
 * P1-D; a revision of an Operation's approval settings, P1-E). Members read the list
 * (`list_change_segments`) and a record (`get_change_segment`: each change, whether it is still in
 * effect, and its latest 核验 — `ChangeVerification.tsx`); the owner can verify it again
 * (`verify_change_segment`) and roll it back — `preview_roll_back_change_segment` first,
 * inside the confirm, then `roll_back_change_segment` with each authority-widening change ticked.
 * A pack installed before records were kept, or published some other way, has no record and is
 * not here (its 能力包 pane says so, per component).
 */
export function ChangesTab({ http, itemId, onSelectItem, onPacksChanged }: ChangesTabProps) {
  const t = useT();
  const canInstall = useRoleCan(http)('install_pack') === true;
  const segments = useCapabilityList<ChangeSegmentWire>(http, 'list_change_segments', {});
  const proposalTitles = useAdminProposalTitles(
    http,
    segments.state.status === 'ready' &&
      segments.state.data.items.some((segment) => segment.adminProposal !== null),
  );

  function refresh(): void {
    invalidateCapability(http, 'list_change_segments');
    invalidateCapability(http, 'get_change_segment');
    invalidateCapability(http, 'list_packs');
    void segments.reload();
    onPacksChanged?.();
  }

  const rows = segments.state.status === 'ready' ? segments.state.data.items : [];
  // UX P3-4 (#929): a record an admin proposal left is found again by the proposal's title, which
  // is what its owner remembers; the source name moves to the second line.
  const rowTitle = (segment: ChangeSegmentWire): string =>
    (segment.adminProposal !== null
      ? proposalTitles.get(segment.adminProposal.proposalSegmentId)
      : undefined) ?? sourceLabel(segment, t);
  const list =
    segments.state.status === 'loading' ? (
      <SkeletonRows count={4} label={t('正在加载安装记录…', 'Loading install records')} />
    ) : segments.state.status === 'error' ? (
      <ErrorBanner
        error={segments.state.error}
        title={t('无法加载安装记录', 'Could not load install records')}
        onRetry={() => void segments.reload()}
        testId="catalog-changes-error"
      />
    ) : (
      <div className="stack-s">
        {rows.length === 0 ? (
          <EmptyState
            title={t('还没有安装记录', 'No install records yet')}
            // Design review P3-9: installing is the workspace owner's.
            body={
              canInstall
                ? t(
                    '安装或升级一个能力包后，这里会出现它的安装记录。',
                    'Install or upgrade a pack and its install record shows up here.',
                  )
                : t(
                    '工作区所有者安装或升级能力包后，这里会出现安装记录。',
                    'Install records show up here once a workspace owner installs or upgrades a pack.',
                  )
            }
            testId="catalog-changes-empty"
          />
        ) : (
          <List
            ariaLabel={t('安装记录', 'Install records')}
            testId="catalog-changes-list"
            className={CATALOG_LIST}
          >
            {rows.map((segment) => (
              <CatalogRow
                key={segment.id}
                testId={`catalog-change-row-${segment.id}`}
                selected={segment.id === itemId}
                onSelect={() => onSelectItem(segment.id)}
                name={rowTitle(segment)}
                mark={<StatusChip machine="changeSegment" status={segment.status} size="s" />}
                line={
                  <span>
                    {rowTitle(segment) !== sourceLabel(segment, t) ? (
                      <>
                        {sourceLabel(segment, t)}
                        {' · '}
                      </>
                    ) : null}
                    {appliedByText(segment, t)}
                    {' · '}
                    <time
                      dateTime={segment.appliedAt}
                      title={formatDateTime(segment.appliedAt)}
                      data-volatile=""
                    >
                      {formatRelative(segment.appliedAt, t)}
                    </time>
                  </span>
                }
              />
            ))}
          </List>
        )}
        {segments.state.data.nextCursor !== undefined ? (
          <div className="row" style={{ justifyContent: 'center' }}>
            <Button
              variant="secondary"
              aria-busy={segments.loadingMore || undefined}
              disabled={segments.loadingMore}
              onClick={() => void segments.loadMore()}
            >
              {t('加载更多', 'Load more')}
            </Button>
          </div>
        ) : null}
        {segments.loadMoreError !== null ? (
          <ErrorBanner
            error={segments.loadMoreError}
            title={t('无法加载更多安装记录', 'Could not load more install records')}
            testId="catalog-changes-load-more-error"
          />
        ) : null}
        <CatalogFold
          title={t('安装记录里有什么', 'What install records hold')}
          testId="catalog-changes-about"
        >
          <p className="catalog-detail-text text-3">
            {t(
              '每次安装或升级能力包会留下一条安装记录，应用管理员提案也会留下一条：谁做的，改了什么（每个改动项是这次写入的一处变化：一个本体、Skill 或 Worker 的新版本），需要时可以整条撤销。启用安装记录之前装上的能力包不在这里。',
              'Each pack install or upgrade leaves an install record, and so does applying an admin proposal: who did it and what changed (each change is one thing it wrote: a new version of an ontology, a Skill or a Worker); the whole record can be rolled back if needed. Packs installed before records were kept are not here.',
            )}
          </p>
        </CatalogFold>
      </div>
    );

  const detail =
    itemId !== undefined ? (
      <ChangeSegmentDetail http={http} segmentId={itemId} onRolledBack={refresh} />
    ) : rows.length > 0 ? (
      <EmptyState
        title={t(
          '选择左侧一条安装记录，查看它改了什么',
          'Select an install record on the left to see what it changed',
        )}
        testId="catalog-detail-empty"
      />
    ) : null;

  return (
    <MasterDetail
      list={list}
      autoSelect={{ firstId: rows[0]?.id, selectedId: itemId, select: onSelectItem }}
      detail={detail}
      open={itemId !== undefined}
      onClose={() => onSelectItem(null)}
      sheetTitle={t('安装记录', 'Install record')}
      detailTestId="catalog-detail"
    />
  );
}

function ChangeSegmentDetail({
  http,
  segmentId,
  onRolledBack,
}: {
  readonly http: CapabilityCaller;
  readonly segmentId: string;
  readonly onRolledBack: () => void;
}) {
  const t = useT();
  const detail = useCapability<ChangeSegmentDetailWire>(http, 'get_change_segment', { segmentId });
  // The record this pane just rolled back: says so where the 撤销 control was (its trigger is gone).
  const [rolledBackHere, setRolledBackHere] = useState<string | null>(null);

  if (detail.state.status === 'loading') {
    return <SkeletonRows count={3} label={t('正在加载安装记录…', 'Loading install record')} />;
  }
  if (detail.state.status === 'error') {
    return (
      <ErrorBanner
        error={detail.state.error}
        title={t('无法加载这条安装记录', 'Could not load this install record')}
        onRetry={() => void detail.reload()}
        testId="catalog-change-error"
      />
    );
  }
  const { segment, items, verification } = detail.state.data;
  const itemSubject = (ordinal: number): string => {
    const item = items.find((candidate) => candidate.ordinal === ordinal);
    return item ? changeSubjectText(item, t) : `#${ordinal}`;
  };
  return (
    <div className="catalog-detail" data-testid="catalog-change-detail">
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <h2 className="catalog-detail-title" data-testid="catalog-change-title">
          {segment.source.kind === 'admin_proposal' ? (
            <>
              {t('管理员提案 ', 'Admin proposal ')}
              <span className="mono wrap-anywhere">{segment.source.name}</span>
            </>
          ) : (
            <>
              {t('能力包 ', 'Pack ')}
              <span className="mono wrap-anywhere">{segment.source.name}</span>
              {` v${segment.source.version}`}
            </>
          )}
        </h2>
        <StatusChip
          machine="changeSegment"
          status={segment.status}
          testId="catalog-change-status"
        />
      </div>
      <KeyValue
        items={[
          ...(adminProposerText(segment, t) !== null
            ? [
                {
                  key: 'proposer',
                  label: t('提议人', 'Proposed by'),
                  value: (
                    <span data-testid="catalog-change-proposer">
                      {adminProposerText(segment, t)}
                    </span>
                  ),
                },
              ]
            : []),
          { key: 'how', label: t('方式', 'How'), value: appliedByText(segment, t) },
          {
            key: 'when',
            label: t('时间', 'When'),
            value: <span data-volatile="">{formatDateTime(segment.appliedAt)}</span>,
          },
          {
            key: 'items',
            label: t('改动项', 'Changes'),
            value:
              segment.wideningItemCount > 0
                ? t(
                    `${segment.itemCount} 项，其中 ${segment.wideningItemCount} 项改变了权限边界`,
                    `${segment.itemCount}, ${segment.wideningItemCount} of them moving an authority boundary`,
                  )
                : t(`${segment.itemCount} 项`, `${segment.itemCount}`),
          },
          ...(segment.rolledBackBy && segment.rolledBackAt
            ? [
                {
                  key: 'rolledBack',
                  label: t('撤销', 'Rolled back'),
                  value: (
                    <span>
                      {t(
                        `由 ${principalName(segment.rolledBackBy, t)} 撤销于 `,
                        `By ${principalName(segment.rolledBackBy, t)}, `,
                      )}
                      <span data-volatile="">{formatDateTime(segment.rolledBackAt)}</span>
                    </span>
                  ),
                },
              ]
            : []),
        ]}
      />
      {segment.adminProposal !== null ? (
        <AdminProposalOrigin
          http={http}
          proposalSegmentId={segment.adminProposal.proposalSegmentId}
        />
      ) : null}
      {segment.channel === 'platform' ? (
        <p className="text-3 text-small">
          {t(
            `这是平台在创建工作区时代为安装的，记在第一位所有者 ${principalName(segment.appliedBy, t)} 名下。`,
            `The platform installed this when it created the workspace; it is recorded under the first owner, ${principalName(segment.appliedBy, t)}.`,
          )}
        </p>
      ) : null}

      <span className="section-title">{t('改了什么', 'What changed')}</span>
      <div className="stack-s" data-testid="catalog-change-items">
        {items.map((item) => (
          <ChangeItemView key={item.id} item={item} segment={segment} />
        ))}
      </div>

      <ChangeVerificationSection
        http={http}
        segment={segment}
        verification={verification}
        itemSubject={itemSubject}
        onVerified={() => {
          void detail.reload();
          onRolledBack();
        }}
      />

      {segment.status !== 'rolled_back' ? (
        <RollBackSegment
          http={http}
          segment={segment}
          items={items}
          onRolledBack={() => {
            setRolledBackHere(segment.id);
            void detail.reload();
            onRolledBack();
          }}
        />
      ) : rolledBackHere === segment.id ? (
        <output className="block">
          <Notice testId="catalog-change-rolled-back">
            {segment.source.kind === 'admin_proposal'
              ? t(
                  '已撤销。这次应用写入的版本已停用，工作区回到了应用之前的样子；已有的对象和事实都保留着。',
                  'Rolled back. The versions this apply wrote are deprecated and the workspace is back to how it was before; existing objects and Facts are kept.',
                )
              : t(
                  '已撤销。这次安装写入的版本已停用，能力包回到了安装之前的样子；已有的对象和事实都保留着。',
                  'Rolled back. The versions this install wrote are deprecated and the pack is back to how it was before; existing objects and Facts are kept.',
                )}
          </Notice>
        </output>
      ) : null}
    </div>
  );
}

/** The titles of the admin proposals whose segments addressed here this owner can still read, by
 *  segment id (`list_admin_proposal_segments`, owners only — `enabled` is false for anyone else, and
 *  until a record from an admin proposal is listed). */
function useAdminProposalTitles(
  http: CapabilityCaller,
  enabled: boolean,
): ReadonlyMap<string, string> {
  const can = useRoleCan(http);
  const owner = can('list_admin_proposal_segments') === true;
  const segments = useCapabilityList<ReceivedAdminProposalSegmentWire>(
    http,
    'list_admin_proposal_segments',
    {},
    { enabled: owner && enabled },
  );
  return new Map(
    segments.state.status === 'ready'
      ? segments.state.data.items.map((row) => [row.id, row.proposal.title] as const)
      : [],
  );
}

/**
 * S11 AA4a (legacy 602 item 4): what the admin proposal an install record applied said about itself
 * — its title and description, with a way back to it under 管理员提案. Read from the owner's own
 * list of segments addressed here (`list_admin_proposal_segments`, owners only: anyone else reads
 * the record as before). The proposal goes when the trial workspace it came from is purged; the
 * record keeps who proposed it and what changed.
 */
function AdminProposalOrigin({
  http,
  proposalSegmentId,
}: {
  readonly http: CapabilityCaller;
  readonly proposalSegmentId: string;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const owner = can('list_admin_proposal_segments') === true;
  const segments = useCapabilityList<ReceivedAdminProposalSegmentWire>(
    http,
    'list_admin_proposal_segments',
    {},
    { enabled: owner },
  );
  if (!owner || segments.state.status !== 'ready') return null;
  const proposal = segments.state.data.items.find((row) => row.id === proposalSegmentId);
  if (proposal === undefined) {
    return (
      <p className="text-3 text-small" data-testid="catalog-change-proposal-gone">
        {t(
          '这份管理员提案的原文已经读不到了（提议它的试验工作区可能已被清除，或它不在最新的 100 条里）；这条记录照样保留着谁提议的、改了什么。',
          'The text of this admin proposal can no longer be read (the trial workspace it came from may have been purged, or it is not among the newest 100); this record still keeps who proposed it and what changed.',
        )}
      </p>
    );
  }
  return (
    <div className="stack-s" data-testid="catalog-change-proposal">
      <span className="text-small">
        <strong className="wrap-anywhere">{proposal.proposal.title}</strong>
      </span>
      {proposal.proposal.description ? (
        <span className="text-3 text-small pre-wrap wrap-anywhere">
          {proposal.proposal.description}
        </span>
      ) : null}
      <RouteLink href={hrefs.approvalsTab('proposals', proposal.id)}>
        {t('在「管理员提案」查看', 'Open it under Admin proposals')}
      </RouteLink>
    </div>
  );
}

function ChangeItemView({
  item,
  segment,
}: {
  readonly item: ChangeItemWire;
  readonly segment: ChangeSegmentWire;
}) {
  const t = useT();
  // Legacy 603: what a rolled-back record wrote and is no longer there went with the roll-back —
  // not 「replaced since」 by some other change.
  const tookBack = segment.status === 'rolled_back' && item.state !== 'in_effect';
  return (
    <div className="card card-padded stack-s" data-testid={`catalog-change-item-${item.ordinal}`}>
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <span>{changeSubjectText(item, t)}</span>
        {tookBack ? (
          <span
            className="chip chip-s"
            data-testid={`catalog-change-item-${item.ordinal}-took-back`}
          >
            {t('已随撤销退回', 'Taken back by the roll-back')}
          </span>
        ) : (
          <StatusChip machine="changeItemState" status={item.state} size="s" />
        )}
      </div>
      <span className="text-3 text-small">
        {segment.source.kind === 'admin_proposal'
          ? t(
              `${zhJoin(zhJoin('管理员提案带来的', familyNoun(item.kind, t)), '版本')}：${versionText(item.before, t)} → ${versionText(item.after, t)}`,
              `${familyNoun(item.kind, t)} version the admin proposal brought: ${versionText(item.before, t)} → ${versionText(item.after, t)}`,
            )
          : t(
              `${zhJoin(zhJoin(`能力包 v${segment.source.version} 带来的`, familyNoun(item.kind, t)), '版本')}（与能力包版本分开编号）：${versionText(item.before, t)} → ${versionText(item.after, t)}`,
              `${familyNoun(item.kind, t)} version pack v${segment.source.version} brought (numbered apart from the pack's): ${versionText(item.before, t)} → ${versionText(item.after, t)}`,
            )}
      </span>
      {item.kind === 'operation_version' && item.fields.length > 0 ? (
        <div className="stack-s" data-testid={`catalog-change-item-${item.ordinal}-fields`}>
          {item.fields.map((change) => (
            <span className="text-3 text-small" key={change.field}>
              {`${operationFieldLabel(change.field, t)}${t('：', ': ')}${operationValueText(change.field, change.before, t)} → ${operationValueText(change.field, change.after, t)}`}
            </span>
          ))}
          {/* Legacy 420: a description reads masked, as on the Operations tab; the line says what
              `[redacted]` is. */}
          <RedactedNote
            value={item.fields.map((change) => [change.before, change.after])}
            testId={`catalog-change-item-${item.ordinal}-redacted`}
          />
        </div>
      ) : null}
      {item.kind === 'worker_definition_version' ? (
        <WorkerItemGatesLine
          gates={item.gates}
          testId={`catalog-change-item-${item.ordinal}-gates`}
        />
      ) : null}
      {item.widening.length > 0 ? (
        <span className="text-small">
          {t('改变了权限边界：', 'Moved an authority boundary: ')}
          {item.widening.map((w) => wideningText(w, t)).join(t('；', '; '))}
          {item.confirmedBy
            ? t(
                `（${principalName(item.confirmedBy, t)} 已逐项确认）`,
                ` (confirmed by ${principalName(item.confirmedBy, t)})`,
              )
            : null}
        </span>
      ) : null}
      {tookBack ? (
        item.replacedBy ? (
          <span className="text-small" data-testid={`catalog-change-item-${item.ordinal}-replaced`}>
            {t(
              '现在生效的是另一条安装记录写入的版本：',
              'What is in effect now was written by another install record: ',
            )}
            <RouteLink href={hrefs.catalog('changes', item.replacedBy.segmentId)}>
              {t('查看那条记录', 'Open that record')}
            </RouteLink>
          </span>
        ) : null
      ) : item.state === 'replaced' ? (
        <span className="text-small" data-testid={`catalog-change-item-${item.ordinal}-replaced`}>
          {item.replacedBy ? (
            <>
              {t('之后被另一条安装记录改过：', 'Changed again since by another install record: ')}
              <RouteLink href={hrefs.catalog('changes', item.replacedBy.segmentId)}>
                {t('查看那条记录', 'Open that record')}
              </RouteLink>
            </>
          ) : item.kind === 'operation_version' ? (
            t(
              '之后在安装记录之外被改过（例如在「Operation」页改了说明，或直接发布了新版本），这里没有它的记录。',
              'Changed again since outside an install record (such as its description edited on the Operations tab, or a version published directly); there is no record of it here.',
            )
          ) : (
            t(
              '之后在能力包安装之外被改过（例如直接发布了新版本），这里没有它的记录。',
              'Changed again since outside a pack install (such as a version published directly); there is no record of it here.',
            )
          )}
        </span>
      ) : null}
    </div>
  );
}

/**
 * A Worker item's systems (UX acceptance of #705, P2-1): the gates the version it published may act
 * on — what a person ticked in the review — and, when the version it replaced had others, those.
 * Read from those versions now; nothing is said when the published one no longer holds what was
 * recorded.
 */
function WorkerItemGatesLine({
  gates,
  testId,
}: {
  readonly gates: WorkerItemGates;
  readonly testId: string;
}) {
  const t = useT();
  if (gates.after === null) return null;
  const before = gates.before;
  // Against the version it replaced, when the gates differ: what the Worker acted on before.
  const changed =
    before !== null &&
    (gatesMissing(gates.after, before).length > 0 || gatesMissing(before, gates.after).length > 0);
  return (
    <span className="text-3 text-small" data-testid={testId}>
      {gates.after.length > 0
        ? t(
            `接上的系统：${gateNamesText(gates.after, t)}`,
            `Acts on: ${gateNamesText(gates.after, t)}`,
          )
        : t('接上的系统：没有', 'Acts on: no system')}
      {changed
        ? before.length > 0
          ? t(`（之前：${gateNamesText(before, t)}）`, ` (before: ${gateNamesText(before, t)})`)
          : t('（之前没有）', ' (none before)')
        : null}
    </span>
  );
}

const BLOCKER_TEXT: Readonly<
  Record<
    NonNullable<ChangeRollbackItemWire['blocker']>,
    { readonly zh: string; readonly en: string }
  >
> = {
  replaced: {
    zh: '之后又被改过，撤销会把后来的改动一起盖掉，所以不撤销。',
    en: 'It was changed again since; rolling it back would overwrite the later change, so it is not rolled back.',
  },
  not_installed: {
    zh: '它已经不在工作区里了，没有可撤销的。',
    en: 'It is no longer installed; there is nothing to roll back.',
  },
  restored_version_missing: {
    zh: '要退回的那一版已经不在了（被弃用），无法退回。',
    en: 'The version to return to is gone (deprecated), so it cannot go back to it.',
  },
  namespace_conflict: {
    zh: '要退回的那一版里有类型名已被别的本体占用，退回会让两个本体重名。',
    en: 'A type name in the version to return to is now taken by another ontology; going back would give it two owners.',
  },
  revision_pending: {
    zh: '这个 Operation 有一份待审的修订草稿，撤销会越过它，所以不撤销。先在「Operation」页发布或丢弃那份草稿。',
    en: 'This Operation has a revision draft under review; rolling back would go past it, so it is not rolled back. Publish or discard that draft on the Operations tab first.',
  },
  // Legacy 303: afterwards a link type would start or end at an object type no ontology declares.
  link_endpoint_undeclared: {
    zh: '撤销后会有关系类型指向工作区里没有任何本体声明的对象类型：要么是要退回的那一版用到的类型已经不在了，要么是撤销会去掉别的本体的关系类型还在用的类型。先改动那个本体，或先撤销用到它的那条记录。',
    en: 'Afterwards a link type would point at an object type no ontology in the workspace declares: either the version to return to uses a type that is gone, or the rollback would take away a type another ontology’s link type still uses. Change that ontology first, or roll back the record that uses it.',
  },
};

/** Legacy 303, UX acceptance of #1141 (legacy 668): a rollback blocked by
 *  `link_endpoint_undeclared`, said by the ends it names, as the install review says its
 *  refusal — this item's own ends (the version to return to names a type that is gone) and other
 *  ontologies' ends (the rollback takes away a type they use), each with its own remedy only.
 *  Null when the preview names no end: the general sentence then says both. */
function linkEndpointBlockerText(
  item: Extract<ChangeRollbackItemWire, { kind: 'ontology_version' }>,
  t: Translate,
): string | null {
  if (item.blocker !== 'link_endpoint_undeclared' || item.linkEnds.length === 0) return null;
  const ownId = item.target.ontologyId;
  const own = item.linkEnds.filter((end) => end.ontologyId === ownId);
  const others = item.linkEnds.filter((end) => end.ontologyId !== ownId);
  const zh: string[] = [];
  const en: string[] = [];
  if (own.length > 0) {
    zh.push(
      `要退回的那一版里有关系类型指向工作区里已经没有本体声明的对象类型：${ontologyLinkEndsText(own, t, ownId)}。`,
    );
    en.push(
      `A link type in the version to return to points at an object type no ontology in the workspace declares any more: ${ontologyLinkEndsText(own, t, ownId)}.`,
    );
  }
  if (others.length > 0) {
    zh.push(`撤销会去掉别的本体的关系类型还在用的对象类型：${ontologyLinkEndsText(others, t)}。`);
    en.push(
      `Rolling back would take away an object type another ontology’s link type still uses: ${ontologyLinkEndsText(others, t)}.`,
    );
  }
  zh.push('所以不撤销。');
  en.push('So it is not rolled back.');
  if (own.length > 0) {
    zh.push('要撤销，先让工作区里有本体声明这些类型（例如装上提供它们的能力包）。');
    en.push(
      'To roll it back, first have an ontology in the workspace declare those types (for example, install the pack that provides them).',
    );
  }
  if (others.length > 0) {
    zh.push(
      own.length > 0
        ? '还要先改动那个本体，或先撤销装上那个本体的记录。'
        : '要撤销，先改动那个本体，或先撤销装上那个本体的记录。',
    );
    en.push(
      own.length > 0
        ? 'Also change that other ontology, or roll back the record that installed it, first.'
        : 'To roll it back, first change that ontology, or roll back the record that installed it.',
    );
  }
  return t(zh.join(''), en.join(' '));
}

function workerGatesOf(items: readonly ChangeItemWire[], ordinal: number): WorkerItemGates | null {
  const item = items.find((candidate) => candidate.ordinal === ordinal);
  return item?.kind === 'worker_definition_version' ? item.gates : null;
}

/** What rolling a Worker item back does to the systems it acts on (UX acceptance of #705, P3-4):
 *  it goes back to the gates of the version before, so it loses the ones the item connected and
 *  gets back the ones it disconnected. Nothing is said when either side is no longer known. */
function WorkerRollbackGatesLine({
  gates,
  testId,
}: {
  readonly gates: WorkerItemGates | null;
  readonly testId: string;
}) {
  const t = useT();
  if (gates === null || gates.before === null || gates.after === null) return null;
  const lost = gatesMissing(gates.after, gates.before);
  const regained = gatesMissing(gates.before, gates.after);
  if (lost.length === 0 && regained.length === 0) return null;
  return (
    <span className="text-3 text-small" data-testid={testId}>
      {lost.length > 0
        ? t(
            `撤销后 Worker 不能再操作：${gateNamesText(lost, t)}`,
            `Afterwards the Worker can no longer act on: ${gateNamesText(lost, t)}`,
          )
        : null}
      {lost.length > 0 && regained.length > 0 ? t('；', '; ') : null}
      {regained.length > 0
        ? t(
            `撤销后 Worker 又能操作：${gateNamesText(regained, t)}`,
            `Afterwards the Worker can act on again: ${gateNamesText(regained, t)}`,
          )
        : null}
    </span>
  );
}

function RollBackSegment({
  http,
  segment,
  items,
  onRolledBack,
}: {
  readonly http: CapabilityCaller;
  readonly segment: ChangeSegmentWire;
  /** The record's items: what a Worker item's gates were on each side (P3-4). */
  readonly items: readonly ChangeItemWire[];
  readonly onRolledBack: () => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly data: ChangeRollbackPreviewWire }
    | { readonly status: 'error'; readonly error: unknown }
  >({ status: 'loading' });
  const [confirmed, setConfirmed] = useState<ReadonlySet<number>>(new Set());
  // An owner-only read: run once the role is known to allow it, never on a guess.
  const canPreview = can('preview_roll_back_change_segment') === true;

  useEffect(() => {
    if (!open || !canPreview) return;
    let cancelled = false;
    setPreview({ status: 'loading' });
    setConfirmed(new Set());
    http
      .call<ChangeRollbackPreviewWire>('preview_roll_back_change_segment', {
        segmentId: segment.id,
      })
      .then((data) => {
        if (!cancelled) setPreview({ status: 'ready', data });
      })
      .catch((error: unknown) => {
        if (isForbiddenError(error)) permissions.markDenied('preview_roll_back_change_segment');
        if (!cancelled) setPreview({ status: 'error', error });
      });
    return () => {
      cancelled = true;
    };
  }, [open, canPreview, http, segment.id, permissions]);

  if (can('roll_back_change_segment') === false) return null;

  const data = preview.status === 'ready' ? preview.data : null;
  const widening = data
    ? data.items.filter(
        (item) => item.blocker === null && item.classification === 'authority_widening',
      )
    : [];
  const unconfirmed = widening.filter((item) => !confirmed.has(item.ordinal)).length;
  const allConfirmed = unconfirmed === 0;

  async function rollBack(): Promise<void> {
    try {
      await http.call('roll_back_change_segment', {
        segmentId: segment.id,
        ...(widening.length > 0 ? { confirmedOrdinals: widening.map((item) => item.ordinal) } : {}),
      });
    } catch (error) {
      if (isForbiddenError(error)) permissions.markDenied('roll_back_change_segment');
      throw error;
    }
    permissions.markAllowed('roll_back_change_segment');
    // Legacy 425: rolling back a pack's Worker can take away the one the readiness hint counts.
    announceReadinessChange(http);
    onRolledBack();
  }

  const inUse = data?.inUse;
  const inUseCount = (count: number) =>
    inUse?.capped && count >= CHANGE_ROLLBACK_IN_USE_CAP
      ? t(`至少 ${count}`, `at least ${count}`)
      : String(count);

  return (
    <div className="stack-s" data-testid="catalog-change-rollback">
      <span className="section-title">{t('撤销', 'Roll back')}</span>
      <p className="text-3 text-small">
        {segment.source.kind === 'admin_proposal'
          ? t(
              '把这条记录退回到应用之前：每一项回到上一版，首次安装的则不再安装。已经写入的数据保留。撤销后这份管理员提案不能再应用；之后要再用，需由平台管理员的管理员智能体重新提出。',
              "Returns this record to what was there before: each item goes back a version, or a first install is no longer installed. Data already written stays. The admin proposal cannot be applied again afterwards; to use it again, a platform administrator's admin agent has to propose it again.",
            )
          : t(
              '把这条记录退回到安装之前：每一项回到上一版，首次安装的则不再安装。已经写入的数据保留。之后可以在「可安装」里重新安装。',
              'Returns this record to what was there before: each item goes back a version, or a first install is no longer installed. Data already written stays. You can install again under Available.',
            )}
      </p>
      <Confirm
        tier="medium"
        open={open}
        onOpenChange={setOpen}
        anchor={
          <Button
            variant="secondary"
            onClick={() => setOpen(true)}
            data-testid="catalog-change-rollback-trigger"
          >
            {t('撤销这条安装记录…', 'Roll back this install record…')}
          </Button>
        }
        title={t('撤销这条安装记录', 'Roll back this install record')}
        target={sourceLabel(segment, t)}
        confirmLabel={t('撤销', 'Roll back')}
        danger
        confirmDisabled={data === null || !data.possible || !allConfirmed}
        onConfirm={rollBack}
        testId="catalog-change-rollback-confirm"
      >
        {preview.status === 'loading' ? (
          <SkeletonRows
            count={2}
            label={t('正在检查能否撤销…', 'Checking whether it can be rolled back')}
          />
        ) : preview.status === 'error' ? (
          <ErrorBanner
            error={preview.error}
            title={t('无法检查能否撤销', 'Could not check whether it can be rolled back')}
            testId="catalog-change-preview-error"
          />
        ) : (
          <div className="stack-s" data-testid="catalog-change-preview">
            {preview.data.items.map((item) => (
              <div
                className="stack-s"
                key={item.ordinal}
                data-testid={`catalog-change-preview-${item.ordinal}`}
              >
                <span>
                  {t(
                    `${changeSubjectText(item, t)}：${versionText(item.from, t)} → ${versionText(item.to, t)}`,
                    `${changeSubjectText(item, t)}: ${versionText(item.from, t)} → ${versionText(item.to, t)}`,
                  )}
                </span>
                {item.blocker !== null ? (
                  <Notice tone="warn" testId={`catalog-change-blocker-${item.ordinal}`}>
                    {(item.kind === 'ontology_version' ? linkEndpointBlockerText(item, t) : null) ??
                      t(BLOCKER_TEXT[item.blocker].zh, BLOCKER_TEXT[item.blocker].en)}
                    {item.kind === 'ontology_version' &&
                    item.blocker === 'namespace_conflict' &&
                    item.conflicts.length > 0
                      ? t(
                          `（${item.conflicts.map((c) => `${c.kind === 'object' ? '对象类型' : '动作类型'} ${c.name}`).join('、')}）`,
                          ` (${item.conflicts.map((c) => `${c.kind} type ${c.name}`).join(', ')})`,
                        )
                      : null}
                    {item.blocker === 'replaced' ? (
                      item.blockedBy ? (
                        <>
                          {' '}
                          <RouteLink href={hrefs.catalog('changes', item.blockedBy.segmentId)}>
                            {t('先撤销后来的那条记录', 'Roll back the later record first')}
                          </RouteLink>
                        </>
                      ) : item.kind === 'operation_version' ? (
                        t(
                          '后来的改动不在任何安装记录里（例如在「Operation」页改了说明），这里撤销不了。',
                          ' The later change is in no install record (such as its description edited on the Operations tab), so it cannot be rolled back here.',
                        )
                      ) : (
                        t(
                          '后来的改动不在任何安装记录里，这里撤销不了。',
                          ' The later change is in no install record, so it cannot be rolled back here.',
                        )
                      )
                    ) : null}
                  </Notice>
                ) : (
                  <>
                    {item.kind === 'ontology_version' && typeNamesText(item.removes, t) ? (
                      <span className="text-3 text-small">
                        {t('撤销后本体里不再有：', 'Afterwards the ontology no longer has: ')}
                        {typeNamesText(item.removes, t)}
                      </span>
                    ) : item.kind === 'operation_version' ? (
                      <span className="text-3 text-small">
                        {t(
                          `撤销会把第 ${item.to.version} 版的审批设置作为新的一版重新发布；停用的版本不会再启用。`,
                          `Rolling back publishes v${item.to.version}'s approval settings again as a new version; a retired version is never re-enabled.`,
                        )}
                      </span>
                    ) : item.kind === 'worker_definition_version' && item.to !== null ? (
                      <WorkerRollbackGatesLine
                        gates={workerGatesOf(items, item.ordinal)}
                        testId={`catalog-change-preview-${item.ordinal}-gates`}
                      />
                    ) : item.kind !== 'ontology_version' && item.to === null ? (
                      <span className="text-3 text-small">
                        {item.kind === 'skill_version'
                          ? t(
                              '撤销后工作区里不再有这个 Skill，Worker 不会再挂载它。',
                              'Afterwards the workspace no longer has this Skill; no Worker mounts it.',
                            )
                          : t(
                              '撤销后工作区里不再有这个 Worker，助手不能再调用它。',
                              'Afterwards the workspace no longer has this Worker; no agent can invoke it.',
                            )}
                      </span>
                    ) : null}
                    {item.classification === 'authority_widening' ? (
                      <label className="checkbox">
                        <input
                          type="checkbox"
                          checked={confirmed.has(item.ordinal)}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setConfirmed((prev) => {
                              const next = new Set(prev);
                              if (checked) next.add(item.ordinal);
                              else next.delete(item.ordinal);
                              return next;
                            });
                          }}
                          data-testid={`catalog-change-confirm-item-${item.ordinal}`}
                        />
                        <span>
                          {rollbackWideningLead(item, t)}
                          {item.widening.map((w) => wideningText(w, t)).join(t('；', '; '))}
                        </span>
                      </label>
                    ) : null}
                  </>
                )}
              </div>
            ))}
            {preview.data.inUse.objects + preview.data.inUse.links > 0 ? (
              <Notice testId="catalog-change-in-use">
                {t(
                  `工作区里有 ${inUseCount(preview.data.inUse.objects)} 个对象、${inUseCount(preview.data.inUse.links)} 条有效关系用到撤销后不再有的类型。它们会保留，不会被删除，但会被算作不符合本体；之后再写入用到这些类型的关系，会按工作区的本体检查设置被拒绝或记一条告警。`,
                  `${inUseCount(preview.data.inUse.objects)} objects and ${inUseCount(preview.data.inUse.links)} active links in this workspace use types the rollback takes out. They stay — nothing is deleted — but count as not fitting the ontology, and a new link written with those types is refused or flagged, as the workspace's ontology check is set.`,
                )}
              </Notice>
            ) : null}
            <StillNeeded
              items={
                preview.data.possible && unconfirmed > 0
                  ? [
                      t(
                        `勾选 ${unconfirmed} 项权限边界确认`,
                        `tick ${unconfirmed} authority-boundary confirmation${unconfirmed > 1 ? 's' : ''}`,
                      ),
                    ]
                  : []
              }
              reason={
                preview.data.possible
                  ? null
                  : t(
                      '有改动项现在不能撤销，原因见上',
                      'Some changes cannot be rolled back now; see above',
                    )
              }
              testId="catalog-change-missing"
            />
          </div>
        )}
      </Confirm>
    </div>
  );
}
