import type { OutcomeTallyWire, SkillUsageWire, WorkerDefinitionUsageWire } from '@nexttime/shared';
import { formatRelative, shortDigest } from '../../lib/format.js';
import { sharePercent } from '../../lib/goal-results.js';
import type { Translate } from '../../lib/i18n.js';
import type { KeyValueItem } from '../kit/key-value.js';

/**
 * components/catalog/usage-common (S11 W1a E2-1, E2-2, GO16a): what the Skill, Procedure and
 * Worker 「使用情况」 sections show the same way.
 */

/** The attainment rate with its sample — 「40%（4 / 10）」, and only the counts below ten, as 目标 →
 *  成效 does (`sharePercent`) — or that there is no outcome yet. RS3:
 *  beside it, how many of those outcomes are goals their requester marked as not achieved after
 *  they ended; nothing when there are none. `leftOut`: outcomes exist, listed apart, that the rate
 *  does not count — with none that it does, the words must not say there are no outcomes. */
export function AttainmentValue({
  outcomes: { primary, refuted },
  leftOut = false,
  t,
  testId,
}: {
  readonly outcomes: Pick<OutcomeTallyWire, 'primary' | 'refuted'>;
  readonly leftOut?: boolean;
  readonly t: Translate;
  readonly testId: string;
}) {
  const counts = t(
    `${primary.achieved} / ${primary.total}`,
    `${primary.achieved} of ${primary.total}`,
  );
  const percent = sharePercent(primary.achieved, primary.total, t);
  return primary.total > 0 ? (
    <span className="row-wrap">
      <span data-testid={testId}>
        {percent === null ? counts : t(`${percent}（${counts}）`, `${percent} (${counts})`)}
      </span>
      {refuted > 0 ? (
        <span className="text-3 text-small" data-testid={`${testId}-refuted`}>
          {t(
            `其中 ${refuted} 个结果事后标为没达成`,
            `${refuted} of these ${refuted === 1 ? 'was' : 'were'} marked as not achieved afterwards`,
          )}
        </span>
      ) : null}
    </span>
  ) : (
    <span className="text-3">
      {leftOut
        ? t('没有可计入的结果', 'No outcomes that count')
        : t('还没有结果', 'No outcomes yet')}
    </span>
  );
}

/** 「v3、v1」 in Chinese, 「v3, v1」 in English (UX acceptance of #781, P3-1). */
export function versionList(versions: readonly { readonly version: number }[], t: Translate) {
  const names = versions.map((version) => `v${version.version}`);
  return t(names.join('、'), names.join(', '));
}

/** 「建议复核」 with its reason in words beside it, not only on hover — keyboard and touch readers
 *  see it too (legacy 495). The chip carries `testId`, the reason `${testId}-reason`. */
export function ReviewSuggestedChip({
  reason,
  t,
  testId,
}: {
  readonly reason: string;
  readonly t: Translate;
  readonly testId: string;
}) {
  return (
    <>
      <span className="chip chip-warn chip-s" data-testid={testId}>
        {t('建议复核', 'Review suggested')}
      </span>
      <span className="text-3 text-small" data-testid={`${testId}-reason`}>
        {reason}
      </span>
    </>
  );
}

/** What a run environment's fingerprint stands for, said once above the list of environments
 *  (legacy 495: it was only on each label's hover). */
export function EnvironmentNote({ t, testId }: { readonly t: Translate; readonly testId: string }) {
  return (
    <span className="text-3 text-small" data-testid={testId}>
      {t(
        '指纹相同的运行，定义版本、模型、镜像、平台版本和系统提示（不含 Skill 正文）都相同。',
        'Runs with the same fingerprint ran the same definition version, model, image, platform version and system prompt (Skill text aside).',
      )}
    </span>
  );
}

/** A run environment: its short fingerprint with the whole one under it, or 「环境未知」 with
 *  what that means — in words, not only on hover (legacy 495). */
export function EnvironmentLabel({
  digest,
  t,
}: {
  readonly digest: string | null;
  readonly t: Translate;
}) {
  return digest !== null ? (
    <span className="stack-s">
      <strong className="text-small mono">
        {t(`环境 ${shortDigest(digest)}`, `Environment ${shortDigest(digest)}`)}
      </strong>
      <span className="text-3 text-small mono wrap-anywhere" data-testid="usage-environment-digest">
        {digest}
      </span>
    </span>
  ) : (
    <span className="stack-s">
      <strong className="text-small">{t('环境未知', 'Environment unknown')}</strong>
      <span className="text-3 text-small" data-testid="usage-environment-unknown">
        {t(
          '有运行没有上报环境，或用了默认模型、平台没读到模型配置。',
          'A run reported nothing, or used the default model and the platform could not read its model configuration.',
        )}
      </span>
    </span>
  );
}

/** Runs, Task results, the attainment rate and the proxy signals apart — the same rows for a
 *  version and for each of its slices, in the Skill's and the Worker's sections; `testIdPrefix`
 *  names the section (`skill-usage`, `worker-usage`). */
export function runNumbers(
  usage: SkillUsageWire | WorkerDefinitionUsageWire,
  outcomes: OutcomeTallyWire,
  t: Translate,
  testIdPrefix: string,
  leftOut = false,
): KeyValueItem[] {
  const { completed, failed, cancelled, inProgress } = usage.tasks;
  const { primary, proxy } = outcomes;
  const items: KeyValueItem[] = [
    {
      key: 'runs',
      label: t('运行', 'Runs'),
      value: t(
        `${usage.runs} 次 · 最近一次 ${formatRelative(usage.lastUsedAt, t)}`,
        `${usage.runs} · last run ${formatRelative(usage.lastUsedAt, t)}`,
      ),
    },
    {
      key: 'tasks',
      label: 'Task',
      value: t(
        `完成 ${completed} · 失败 ${failed} · 取消 ${cancelled} · 进行中 ${inProgress}`,
        `${completed} completed · ${failed} failed · ${cancelled} cancelled · ${inProgress} in progress`,
      ),
    },
    {
      key: 'attainment',
      label: t('达成率', 'Attainment'),
      value: (
        <AttainmentValue
          outcomes={outcomes}
          leftOut={leftOut}
          t={t}
          testId={`${testIdPrefix}-attainment`}
        />
      ),
    },
  ];
  if (proxy.total > 0) {
    items.push({
      key: 'proxy',
      label: t('代理指标', 'Proxy signals'),
      value: (
        <span className="row-wrap" data-testid={`${testIdPrefix}-proxy`}>
          <span>
            {t(
              `达成 ${proxy.achieved} · 未达成 ${proxy.notAchieved}`,
              `${proxy.achieved} achieved · ${proxy.notAchieved} not achieved`,
            )}
          </span>
          <span className="text-3 text-small">
            {t(
              'Agent 自报与独立评审，不计入达成率',
              'Agent reports and independent reviews, not counted toward attainment',
            )}
          </span>
        </span>
      ),
    });
  }
  return items;
}
