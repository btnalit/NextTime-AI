import type {
  OutcomeTallyWire,
  SkillFailureGroupWire,
  SkillPublishVerdictWire,
  SkillStatsSegmentWire,
  SkillStatsWire,
  SkillUsageWire,
  SkillVersionStatsWire,
} from '@nexttime/shared';
import { useCapability } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import { formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { taskFailureText } from '../../lib/labels.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import {
  EnvironmentLabel,
  EnvironmentNote,
  ReviewSuggestedChip,
  runNumbers,
  versionList,
} from './usage-common.js';

/**
 * components/catalog/SkillUsage (S11 W1a E2-1): 「使用情况」 on a Skill's detail — how each version
 * of the family has done, from `get_skill_stats` (counted when read; every rule is in
 * `@nexttime/shared` `wire/skill-stats.ts`). Numbers only (coordinator decision 2026-10-29, fork
 * 7 = a): the counts span every conversation and goal in the workspace, so nothing here links to a
 * Turn, Task or goal. Shown to builders and up (`can('get_skill_stats')`, the read held on it);
 * nothing for anyone else, or on a 403.
 *
 *   - one block per version that has been loaded: runs, Task results, the attainment rate with its
 *     sample size, proxy outcomes apart, last used, 「建议复核」;
 *   - legacy 1238: in how many of those runs the version's text reached the Worker — in its system
 *     prompt, or by opening the file when it was too long for that — and, beside the rate and
 *     outside it, the outcomes of Tasks whose Worker is not known to have had it;
 *   - RS4-2: what the evaluation the version was published on had found, on the line above its rate
 *     and never compared with it;
 *   - under it, the same numbers per run environment (unknown is its own segment), the review
 *     suggestion on the segment it comes from;
 *   - failed Tasks grouped by Skill version × WorkerDefinition version × failure category × what
 *     refused them.
 */
export function SkillUsageSection({
  http,
  skillId,
}: {
  readonly http: CapabilityCaller;
  readonly skillId: string;
}) {
  const t = useT();
  const can = useRoleCan(http);
  // Builders and up (fork 7 = a): a member's detail has no such section, and asks for nothing.
  const allowed = can('get_skill_stats') === true;
  const stats = useCapability<SkillStatsWire | null>(
    http,
    'get_skill_stats',
    { skillId },
    { enabled: allowed },
  );
  const state = stats.state;
  if (!allowed || (state.status === 'error' && isForbiddenError(state.error))) return null;

  return (
    <div className="stack-s" data-testid="skill-usage">
      <span className="section-title">{t('使用情况', 'Usage')}</span>
      {state.status === 'loading' ? (
        <SkeletonRows count={2} label="Loading usage" testId="skill-usage-loading" />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法读取使用情况', 'Could not read usage')}
          onRetry={() => void stats.reload()}
          testId="skill-usage-error"
        />
      ) : state.data === null ? (
        <span className="text-3">—</span>
      ) : (
        <UsageBody stats={state.data} t={t} />
      )}
    </div>
  );
}

function UsageBody({ stats, t }: { readonly stats: SkillStatsWire; readonly t: Translate }) {
  const loaded = stats.versions.filter((version) => version.usage.runs > 0);
  // A draft is never loaded (only a published version is mounted), so it is not listed as unused
  // (UX acceptance of #781, P3-1).
  const neverLoaded = stats.versions.filter(
    (version) => version.usage.runs === 0 && version.status !== 'draft',
  );
  if (loaded.length === 0) {
    return (
      <span className="text-3" data-testid="skill-usage-empty">
        {t(
          '还没有运行加载过这个 Skill 的任何版本。',
          'No run has loaded any version of this Skill yet.',
        )}
      </span>
    );
  }
  return (
    <div className="stack">
      <span className="text-3 text-small" data-testid="skill-usage-attribution">
        {t(
          '统计整个工作区。达成率是联合归因：记的是 Task 所在的对话轮、目标步骤或目标被判达成，不是这个 Skill 让它达成；只算请求人确认和平台验收检查，而且只算 Worker 拿到过正文的 Task（正文在它的系统提示里，或它自己打开读过）；其余的单独列出。不到 10 个结果时只写个数。',
          'Counted across the workspace. Attainment is joint: it records that the conversation turn, goal step or goal a Task ran in was judged achieved, not that this Skill achieved it; only the requester’s word and the platform’s checks count, and only for Tasks whose Worker had the Skill’s text (in its system prompt, or read by opening it); the others are listed apart. Below 10 outcomes it is given in counts only.',
        )}
      </span>
      {loaded.map((version) => (
        <VersionBlock
          key={version.version}
          version={version}
          reviewStreak={stats.reviewStreak}
          t={t}
        />
      ))}
      {neverLoaded.length > 0 ? (
        <span className="text-3 text-small" data-testid="skill-usage-never-loaded">
          {t(
            `${versionList(neverLoaded, t)} 还没有被运行加载过。`,
            `${versionList(neverLoaded, t)}: not loaded by any run yet.`,
          )}
        </span>
      ) : null}
      <FailureGroups groups={stats.failureGroups} t={t} />
    </div>
  );
}

function ReviewSuggested({
  reviewStreak,
  t,
  testId,
}: {
  readonly reviewStreak: number;
  readonly t: Translate;
  readonly testId: string;
}) {
  return (
    <ReviewSuggestedChip
      reason={t(
        `同一运行环境下最近 ${reviewStreak} 个结果都未达成`,
        `The latest ${reviewStreak} outcomes in one run environment were all not achieved`,
      )}
      t={t}
      testId={testId}
    />
  );
}

/** `runNumbers`, with whether the version's text reached the Worker (legacy 1238): the runs by it,
 *  and the outcomes, proxy ones too, left out of the rate for want of it. */
function skillNumbers(
  {
    usage,
    outcomes,
    outcomesWithoutText,
  }: {
    readonly usage: SkillUsageWire;
    readonly outcomes: OutcomeTallyWire;
    readonly outcomesWithoutText: OutcomeTallyWire;
  },
  t: Translate,
  publishEvidence?: SkillPublishVerdictWire | null,
): KeyValueItem[] {
  const { inPrompt, read, notRead, unknown } = usage.text;
  const { primary, proxy } = outcomesWithoutText;
  const leftOut = primary.total + proxy.total > 0;
  const [runs, ...rest] = runNumbers(usage, outcomes, t, 'skill-usage', leftOut);
  return [
    ...(runs ? [runs] : []),
    {
      key: 'text',
      label: t('正文', 'Skill text'),
      value: (
        <span data-testid="skill-usage-text">
          {t(
            `放进系统提示 ${inPrompt} 次 · Worker 自己读到 ${read} 次 · 没读 ${notRead} 次 · 无法确定 ${unknown} 次`,
            `in the system prompt of ${inPrompt} run(s) · read by the Worker in ${read} · not read in ${notRead} · unknown in ${unknown}`,
          )}
        </span>
      ),
    },
    ...rest.flatMap((item) =>
      item.key === 'attainment' && publishEvidence !== undefined
        ? [
            {
              key: 'publish-verdict',
              label: t('发布时的评测', 'Evaluation at publish'),
              value: <PublishVerdict evidence={publishEvidence} t={t} />,
            },
            item,
          ]
        : [item],
    ),
    ...(leftOut
      ? [
          {
            key: 'without-text',
            label: t('未计入达成率', 'Not in the rate'),
            value: (
              <span className="row-wrap" data-testid="skill-usage-without-text">
                {primary.total > 0 ? (
                  <span>
                    {t(
                      `达成 ${primary.achieved} · 未达成 ${primary.notAchieved}`,
                      `${primary.achieved} achieved · ${primary.notAchieved} not achieved`,
                    )}
                  </span>
                ) : null}
                {proxy.total > 0 ? (
                  <span data-testid="skill-usage-without-text-proxy">
                    {t(
                      `代理指标：达成 ${proxy.achieved} · 未达成 ${proxy.notAchieved}`,
                      `Proxy signals: ${proxy.achieved} achieved · ${proxy.notAchieved} not achieved`,
                    )}
                  </span>
                ) : null}
                <span className="text-3 text-small">
                  {t(
                    'Worker 没有拿到正文，或无法确定',
                    'the Worker did not have the text, or it is unknown whether it did',
                  )}
                </span>
              </span>
            ),
          },
        ]
      : []),
  ];
}

/** The verdict, or why there is none to show. */
function PublishVerdict({
  evidence,
  t,
}: {
  readonly evidence: SkillPublishVerdictWire | null;
  readonly t: Translate;
}) {
  const verdict = evidence?.evaluation?.verdict;
  return (
    <span data-testid="skill-usage-publish-verdict">
      {verdict ? (
        <StatusChip machine="draftEvaluation" status={verdict} size="s" />
      ) : (
        <span className="text-3">
          {evidence === null
            ? t('没有记录', 'Not recorded')
            : evidence.evaluation === null
              ? t('没有评测过', 'Not evaluated')
              : t('评测没有给出结果', 'It gave no result')}
        </span>
      )}
    </span>
  );
}

function VersionBlock({
  version,
  reviewStreak,
  t,
}: {
  readonly version: SkillVersionStatsWire;
  readonly reviewStreak: number;
  readonly t: Translate;
}) {
  const testId = `skill-usage-version-${version.version}`;
  return (
    <div className="stack-s" data-testid={testId}>
      <div className="row-wrap">
        <StatusChip machine="publishable" status={version.status} size="s" />
        <strong>v{version.version}</strong>
        {version.reviewSuggested ? (
          <ReviewSuggested reviewStreak={reviewStreak} t={t} testId={`${testId}-review`} />
        ) : null}
      </div>
      <KeyValue
        items={skillNumbers(
          version,
          t,
          // A draft has not been published on anything yet.
          version.status === 'draft' ? undefined : version.publishEvidence,
        )}
        testId={`${testId}-numbers`}
      />
      {version.segments.length > 0 ? (
        <details
          className="disclosure"
          open={version.segments.some((segment) => segment.reviewSuggested)}
          data-testid={`${testId}-segments`}
        >
          <summary>
            {t(
              `按运行环境（${version.segments.length} 段）`,
              `By run environment (${version.segments.length})`,
            )}
          </summary>
          <div className="disclosure-body stack">
            <EnvironmentNote t={t} testId={`${testId}-segments-note`} />
            {version.segments.map((segment) => (
              <SegmentBlock
                key={segment.environmentDigest ?? 'unknown'}
                segment={segment}
                reviewStreak={reviewStreak}
                t={t}
                testId={`${testId}-segment-${segment.environmentDigest ?? 'unknown'}`}
              />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function SegmentBlock({
  segment,
  reviewStreak,
  t,
  testId,
}: {
  readonly segment: SkillStatsSegmentWire;
  readonly reviewStreak: number;
  readonly t: Translate;
  readonly testId: string;
}) {
  return (
    <div className="stack-s" data-testid={testId}>
      <div className="row-wrap">
        <EnvironmentLabel digest={segment.environmentDigest} t={t} />
        {segment.reviewSuggested ? (
          <ReviewSuggested reviewStreak={reviewStreak} t={t} testId={`${testId}-review`} />
        ) : null}
      </div>
      <KeyValue items={skillNumbers(segment, t)} />
    </div>
  );
}

function FailureGroups({
  groups,
  t,
}: {
  readonly groups: readonly SkillFailureGroupWire[];
  readonly t: Translate;
}) {
  return (
    <div className="stack-s" data-testid="skill-usage-failures">
      <span className="text-small">
        <strong>{t('失败分组', 'Failure groups')}</strong>
      </span>
      {groups.length === 0 ? (
        <span className="text-3 text-small">{t('没有失败的 Task。', 'No failed Tasks.')}</span>
      ) : (
        <ul className="stack-s">
          {groups.map((group) => {
            const worker = group.workerDefinition;
            const workerName = worker.name ?? t('未命名的定义', 'Unnamed definition');
            return (
              <li
                key={`${group.skillVersion}:${worker.id}:${worker.version}:${group.category}:${group.refusal}:${group.textReached}`}
                className="stack-s"
                data-testid="skill-usage-failure-group"
              >
                <span>
                  {t(
                    `v${group.skillVersion} · Worker ${workerName} v${worker.version} · ${group.tasks} 个 Task · 最近一次 ${formatRelative(group.lastFailedAt, t)}`,
                    `v${group.skillVersion} · Worker ${workerName} v${worker.version} · ${group.tasks} Task(s) · last failed ${formatRelative(group.lastFailedAt, t)}`,
                  )}
                </span>
                <span className="text-3 text-small">{taskFailureText(group, t)}</span>
                {group.textReached ? null : (
                  <span
                    className="text-3 text-small"
                    data-testid="skill-usage-failure-without-text"
                  >
                    {t(
                      'Worker 没有拿到这个 Skill 的正文，或无法确定',
                      'The Worker did not have this Skill’s text, or it is unknown whether it did',
                    )}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
