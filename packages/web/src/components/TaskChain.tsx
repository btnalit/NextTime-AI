import type { TaskChainSegmentWire, TaskChainWire } from '@nexttime/shared';
import { useEffect, useState } from 'react';
import type { CapabilityCaller } from '../lib/clients.js';
import { formatDateTime, formatRelative } from '../lib/format.js';
import { type Translate, useT } from '../lib/i18n.js';
import { hrefs } from '../lib/router.js';
import {
  handoffText,
  mayHaveChain,
  notContinuedText,
  singleSegmentText,
} from '../lib/task-chain.js';
import { type TaskSummary, isTerminalTaskStatus } from '../lib/tasks.js';
import { Notice } from './kit/notice.js';
import { RouteLink } from './kit/route-link.js';
import { StatusChip } from './kit/status-chip.js';

/**
 * components/TaskChain (legacy 967 stage 3, W3-4; design §4.6 「能看见」): one piece of work the
 * platform carried on in segments, shown on the Task detail of any of them.
 *
 * - {@link useTaskChain} reads the chain from `get_task` — only for a Task that continues one, is
 *   continued, or reported work left (`mayHaveChain`); every other detail makes no extra call.
 * - {@link TaskChainLead}, under the title of a segment that was carried on: which segment this
 *   is, and a link to the last one, whose result stands.
 * - {@link TaskChainSegments}: every segment, the last first — what it counted against its budget
 *   and used, how the kernel judged its handoff, and what came after it (the next segment, or why
 *   the platform did not carry it on). A Task that is the only segment of its chain — it handed back
 *   work left and nothing continued it — is no segments to speak of: what happened to that work, in
 *   a sentence (UX on W3-4).
 */

/** The chain of `task`, read once per Task and again when its status or successor changes. */
export function useTaskChain(task: TaskSummary, http: CapabilityCaller): TaskChainWire | undefined {
  const [read, setRead] = useState<{ taskId: string; chain: TaskChainWire | undefined }>();
  const need = mayHaveChain(task);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `status` and `continuedBy` only re-run the read — a change in either is a new segment or a new decision to show.
  useEffect(() => {
    if (!need) return;
    let live = true;
    http.call<TaskSummary>('get_task', { taskId: task.id }).then(
      (fresh) => {
        if (live) setRead({ taskId: task.id, chain: fresh.chain });
      },
      () => {
        if (live) setRead({ taskId: task.id, chain: undefined });
      },
    );
    return () => {
      live = false;
    };
  }, [http, task.id, task.status, task.continuedBy, need]);
  if (task.chain !== undefined) return task.chain;
  return read?.taskId === task.id ? read.chain : undefined;
}

function indexOf(chain: TaskChainWire, taskId: string): number {
  return chain.segments.findIndex((segment) => segment.taskId === taskId);
}

/** Under the title of a segment the platform carried on: which segment this is, and where the
 *  work's result is. Nothing for the last segment, nor for a Task that is no chain. */
export function TaskChainLead({
  chain,
  taskId,
}: {
  readonly chain: TaskChainWire | undefined;
  readonly taskId: string;
}) {
  const t = useT();
  if (!chain) return null;
  const index = indexOf(chain, taskId);
  const segment = chain.segments[index];
  const last = chain.segments[chain.segments.length - 1];
  if (!segment || !last || segment.next?.kind !== 'continued') return null;
  const count = chain.segments.length;
  const number = index + 1;
  return (
    <Notice testId="task-chain-lead">
      {t(
        `这份工作平台分了 ${count} 段来做，这是第 ${number} 段：它快用完 Token 预算时还有没做完的事，由第 ${number + 1} 段接着做。这份工作的结果看最后一段。`,
        `The platform did this work in ${count} segments, and this is segment ${number}: it neared its token budget with work left, and segment ${number + 1} carried on. The work's result is the last segment's.`,
      )}{' '}
      <RouteLink href={hrefs.task(last.taskId)} testId="task-chain-last-link">
        {t(`查看第 ${count} 段`, `Open segment ${count}`)}
      </RouteLink>
    </Notice>
  );
}

/** Every segment of the chain, the last first. */
export function TaskChainSegments({
  chain,
  taskId,
}: {
  readonly chain: TaskChainWire | undefined;
  readonly taskId: string;
}) {
  const t = useT();
  if (!chain) return null;
  const count = chain.segments.length;
  if (count === 1) {
    const [only] = chain.segments;
    const text = only ? singleSegmentText(only, t) : undefined;
    if (text === undefined) return null;
    return (
      <section className="stack-s" data-testid="task-chain">
        <span className="section-title">{t('没做完的事', 'Work left')}</span>
        <span className="text-small" data-testid="task-chain-single">
          {text}
        </span>
      </section>
    );
  }
  const counted = chain.segments.reduce((sum, segment) => sum + segment.tokensCounted, 0);
  const used = chain.segments.reduce((sum, segment) => sum + segment.tokensUsed, 0);
  const newestFirst = chain.segments.map((segment, index) => ({ segment, number: index + 1 }));
  newestFirst.reverse();
  return (
    <section className="stack-s" data-testid="task-chain">
      <span className="section-title">{t(`分段（共 ${count} 段）`, `Segments (${count})`)}</span>
      <span className="text-3 text-small">
        {t(
          '一段快用完 Token 预算、还有没做完的事时，平台以同一个人的身份起下一段接着做，每段有自己的预算。最后一段在最上面，它的结果就是这份工作的结果。',
          'When a segment neared its token budget with work left, the platform started the next for the same person, each with its own budget. The last segment is at the top; its result is the work’s.',
        )}
      </span>
      <div className="table-scroll">
        <table className="data-table data-table-cards" data-testid="task-chain-table">
          <thead>
            <tr>
              <th>{t('段', 'Segment')}</th>
              <th>{t('状态', 'Status')}</th>
              <th>{t('计入 / 预算', 'Counted / budget')}</th>
              <th>{t('用量', 'Used')}</th>
              <th>{t('交接', 'Handoff')}</th>
              <th>{t('之后', 'After it')}</th>
            </tr>
          </thead>
          <tbody>
            {newestFirst.map(({ segment, number }) => (
              <SegmentRow
                key={segment.taskId}
                segment={segment}
                number={number}
                current={segment.taskId === taskId}
                t={t}
              />
            ))}
          </tbody>
        </table>
      </div>
      <span className="text-small text-3 tabular" data-testid="task-chain-totals">
        {t(
          `合计：计入 ${counted.toLocaleString()}，用量 ${used.toLocaleString()}`,
          `In all: ${counted.toLocaleString()} tokens counted, ${used.toLocaleString()} used`,
        )}
      </span>
    </section>
  );
}

function SegmentRow({
  segment,
  number,
  current,
  t,
}: {
  readonly segment: TaskChainSegmentWire;
  readonly number: number;
  readonly current: boolean;
  readonly t: Translate;
}) {
  const label = t(`第 ${number} 段`, `Segment ${number}`);
  return (
    <tr data-testid="task-chain-segment" data-task-id={segment.taskId}>
      <td>
        {current ? (
          <span>
            {label}
            <span className="text-3">{t('（本段）', ' (this one)')}</span>
          </span>
        ) : (
          <RouteLink href={hrefs.task(segment.taskId)}>{label}</RouteLink>
        )}
        <br />
        <time className="text-3 text-small" title={formatDateTime(segment.createdAt)}>
          {formatRelative(segment.createdAt, t)}
        </time>
      </td>
      <td data-label={t('状态', 'Status')}>
        <StatusChip machine="task" status={segment.status} size="s" />
      </td>
      <td className="tabular" data-label={t('计入 / 预算', 'Counted / budget')}>
        {segment.tokensCounted.toLocaleString()} /{' '}
        {segment.tokenBudget === null
          ? t('无预算', 'no budget')
          : segment.tokenBudget.toLocaleString()}
      </td>
      <td className="tabular" data-label={t('用量', 'Used')}>
        {segment.tokensUsed.toLocaleString()}
      </td>
      <td data-label={t('交接', 'Handoff')} data-testid="task-chain-handoff">
        {segment.handoff ? (
          handoffText(segment.handoff, t)
        ) : isTerminalTaskStatus(segment.status) ? (
          <span className="text-3">{t('没有交回没做完的事', 'Handed back no work left')}</span>
        ) : (
          <span className="text-3">{t('进行中', 'In progress')}</span>
        )}
      </td>
      <td data-label={t('之后', 'After it')} data-testid="task-chain-next">
        {segment.next?.kind === 'continued' ? (
          t(`由第 ${number + 1} 段接着做`, `Carried on by segment ${number + 1}`)
        ) : segment.next?.kind === 'not_continued' ? (
          <span className="text-warn">
            {t('没有续作：', 'Not carried on: ')}
            {notContinuedText(segment.next, t)}
          </span>
        ) : (
          <span className="text-3">—</span>
        )}
      </td>
    </tr>
  );
}
