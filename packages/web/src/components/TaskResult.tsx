import type { OutputSchema } from '@nexttime/shared';
import { Fragment, type ReactNode } from 'react';
import { prettyJsonVisible, redactSensitive } from '../lib/format.js';
import { reviewCriterionWeightText, reviewScoreText } from '../lib/goal-review.js';
import { type Translate, useT } from '../lib/i18n.js';
import { outputTexts } from '../lib/output-text.js';
import { hrefs } from '../lib/router.js';
import {
  type RefusedFactView,
  type ResultContractView,
  type TaskReviewView,
  type TaskSummary,
  asResultContract,
  refusedFactReason,
  taskReview,
} from '../lib/tasks.js';
import { Icon } from './kit/icon.js';
import { KeyValue } from './kit/key-value.js';
import { OutputReader } from './kit/markdown-reader.js';
import { RedactedNote } from './kit/redacted-note.js';
import { RouteLink } from './kit/route-link.js';

/**
 * components/TaskResult (console batch 11b): what a Task handed back, first thing on its page.
 *
 *   - Any Task: its summary and findings, then the `output` a goal step asked for — short fields
 *     by name, what the step said each is under its value, a report as the document it is
 *     (`kit/markdown-reader`) — and what else came with it (facts, evidence, artifacts,
 *     proposals), of which only what there is.
 *   - A review Task: each criterion with the score and the reason the reviewer gave, its comment,
 *     and the way to the goal's 验收. Whether the review passed is worked out there from the
 *     scores and the plan's line; this page never says it.
 *   - A planning Task: the same as any, its proposal folded — the goal's page is where it is read
 *     and decided.
 *
 * A result that is not the S2.9 contract is shown as the JSON it is.
 */
export function TaskResult({ task }: { readonly task: TaskSummary }) {
  const t = useT();
  if (task.result === null || task.result === undefined) return null;
  const contract = asResultContract(task.result);
  const review = taskReview(task);
  return (
    <section className="stack-s" data-testid="task-result">
      <span className="section-title">
        {review ? t('评审打分', 'Review scores') : t('结果', 'Result')}
      </span>
      {contract === undefined ? (
        <>
          <pre className="code-block">{prettyJsonVisible(task.result)}</pre>
          <RedactedNote value={task.result} testId="task-result-redacted" />
        </>
      ) : (
        <>
          {review ? <ReviewScores review={review} t={t} /> : null}
          <p className="pre-wrap">{contract.summary}</p>
          {contract.findings.length > 0 ? (
            <ul className="finding-list">
              {contract.findings.map((finding) => (
                <li key={finding}>{finding}</li>
              ))}
            </ul>
          ) : null}
          {review && task.goalRun ? (
            <span className="text-small">
              <RouteLink
                href={hrefs.goalAcceptance(task.goalRun.goalRunId, task.goalRun)}
                className="link-inline"
                whenRefused="hide"
                testId="task-review-acceptance-link"
              >
                {t('去目标的验收看结论', 'See the verdict in the goal’s acceptance')}
              </RouteLink>
            </span>
          ) : null}
          {review || contract.output === undefined ? null : task.purpose === 'planning' ? (
            <details className="disclosure" data-testid="task-output">
              <summary>{t('规划器交回的提议', 'The proposal the planner handed back')}</summary>
              <div className="disclosure-body">
                <TaskOutput output={contract.output} schema={null} />
              </div>
            </details>
          ) : (
            <div data-testid="task-output">
              <TaskOutput output={contract.output} schema={task.outputSchema ?? null} />
            </div>
          )}
          <RedactedNote value={task.result} testId="task-result-redacted" />
          <ResultExtras contract={contract} t={t} />
        </>
      )}
    </section>
  );
}

function ReviewScores({
  review,
  t,
}: {
  readonly review: TaskReviewView;
  readonly t: Translate;
}) {
  return (
    <>
      <ol className="review-scores" data-testid="task-review-scores">
        {review.lines.map((line) => (
          <li key={line.criterion} data-testid="task-review-line" data-criterion={line.criterion}>
            <span className="review-scores-head">
              <span className="font-medium">{line.description ?? line.criterion}</span>
              <span className="tabular review-scores-score" data-testid="task-review-score">
                {reviewScoreText(line.score, t)}
              </span>
            </span>
            <span className="text-2 text-small">
              {line.weight !== null ? (
                <span className="text-3 tabular">
                  {reviewCriterionWeightText(line.weight, t)}
                  {' · '}
                </span>
              ) : null}
              {line.reason}
            </span>
          </li>
        ))}
      </ol>
      {review.comment !== null ? (
        <p className="pre-wrap" data-testid="task-review-comment">
          {t('总评：', 'Comment: ')}
          {review.comment}
        </p>
      ) : null}
    </>
  );
}

/** A field short enough to read beside its name; the rest is `OutputReader`'s. */
function isShortField(value: unknown): value is string | number | boolean | null {
  if (value !== null && typeof value === 'object') return false;
  return outputTexts(value).length === 0;
}

function TaskOutput({
  output,
  schema,
}: {
  readonly output: unknown;
  readonly schema: OutputSchema | null;
}) {
  const t = useT();
  const shown = redactSensitive(output);
  const fields =
    shown !== null && typeof shown === 'object' && !Array.isArray(shown)
      ? Object.entries(shown)
      : [];
  const short = fields.filter(([, value]) => isShortField(value));
  const rest = fields.filter(([, value]) => !isShortField(value));
  return (
    <div className="stack-s">
      {short.length > 0 ? (
        <KeyValue
          testId="task-output-short"
          className="task-output-short"
          items={short.map(([name, value]) => {
            const description = schema?.properties?.[name]?.description;
            return {
              key: name,
              label: <span className="mono">{name}</span>,
              value: (
                <>
                  {shortFieldText(value, t)}
                  {description === undefined ? null : (
                    <span className="text-3 text-small task-output-says">{description}</span>
                  )}
                </>
              ),
            };
          })}
        />
      ) : null}
      {rest.length > 0 || fields.length === 0 ? (
        <OutputReader
          value={fields.length === 0 ? shown : Object.fromEntries(rest)}
          fileName="output"
        />
      ) : null}
    </div>
  );
}

function shortFieldText(value: unknown, t: Translate): ReactNode {
  if (value === null || value === '') return <span className="text-3">{t('空', 'Empty')}</span>;
  if (typeof value === 'boolean') return value ? t('是', 'Yes') : t('否', 'No');
  return <span className="pre-wrap">{typeof value === 'string' ? value : String(value)}</span>;
}

/** Facts the report asserted that are not in the graph, by why: a reader who looks for them there
 *  finds nothing, so the page says it, with the way to have them written where there is one. */
function RefusedFacts({
  facts,
  t,
}: {
  readonly facts: readonly RefusedFactView[];
  readonly t: Translate;
}) {
  const byReason = new Map<string, Map<string, number>>();
  for (const { linkType, reason } of facts) {
    const counts = byReason.get(reason) ?? new Map<string, number>();
    byReason.set(reason, counts.set(linkType, (counts.get(linkType) ?? 0) + 1));
  }
  return (
    <details className="disclosure" data-testid="task-facts-refused">
      <summary>
        <Icon name="chevron-right" size="s" className="icon-chevron" />
        {t(
          `${facts.length} 条事实没有写进图谱`,
          `${facts.length} fact(s) not written to the graph`,
        )}
      </summary>
      <div className="disclosure-body stack-s">
        {[...byReason].map(([reason, counts]) => (
          <p
            key={reason}
            className="text-small wrap-anywhere"
            data-testid="task-facts-refused-reason"
          >
            {[...counts].map(([linkType, count], index) => (
              <Fragment key={linkType}>
                {index > 0 ? t('、', ', ') : null}
                <span className="mono">{linkType}</span>
                {count > 1 ? t(`（${count} 条）`, ` (${count})`) : null}
              </Fragment>
            ))}
            {t('：', ': ')}
            {refusedFactReason(reason, t)}
            {t('。', '.')}
          </p>
        ))}
      </div>
    </details>
  );
}

/** What came with the result, only what there is of it. */
function ResultExtras({
  contract,
  t,
}: {
  readonly contract: ResultContractView;
  readonly t: Translate;
}) {
  const { factIds, factsRejected, evidence, artifacts, proposedOperations, proposedSkill } =
    contract;
  const counts = [
    [factIds.length, t('条事实写进图谱', 'fact(s) written to the graph')],
    [evidence.length, t('条证据', 'evidence ref(s)')],
    [artifacts.length, t('个产物', 'artifact(s)')],
    [proposedOperations.length, t('个提议的操作', 'proposed Operation(s)')],
    [proposedSkill === undefined ? 0 : 1, t('个提议的技能', 'proposed Skill')],
  ] as const;
  const present = counts.filter(([count]) => count > 0);
  return (
    <>
      {present.length > 0 ? (
        <span className="text-small text-3" data-testid="task-result-counts">
          {present.map(([count, noun]) => `${count} ${noun}`).join(' · ')}
        </span>
      ) : null}
      {factsRejected.length > 0 ? <RefusedFacts facts={factsRejected} t={t} /> : null}
      {artifacts.length > 0 ? (
        <details className="disclosure" data-testid="task-artifacts">
          <summary>{t('产物', 'Artifacts')}</summary>
          <div className="disclosure-body stack-s">
            {artifacts.map((artifact, index) => (
              <div
                key={`${artifact.path}-${index}`}
                className="stack-s"
                data-testid="task-artifact-row"
              >
                <div className="row-wrap text-small">
                  <span className="mono">{artifact.path}</span>
                  {artifact.description ? (
                    <span className="text-3">— {artifact.description}</span>
                  ) : null}
                </div>
                {artifact.content !== undefined ? (
                  <pre className="code-block">{artifact.content}</pre>
                ) : (
                  <p className="text-3 text-small">
                    {t(
                      '未随结果提交内容，容器已退出，无法再读取。',
                      'No content was submitted with the result, and the container it ran in is gone — not retrievable.',
                    )}
                  </p>
                )}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </>
  );
}
