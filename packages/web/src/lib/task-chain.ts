import type {
  HandoffJudgmentReason,
  TaskChainSegmentWire,
  TaskNotContinuedReason,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';
import type { TaskSummary } from './tasks.js';

/**
 * lib/task-chain: a chain as the Tasks page shows it (legacy 967 stage 3, W3-4;
 * docs/tool-result-and-budget-design-2026-11-27.md §4.6 「能看见」: 控制台把一条链显示成一个任务的几段，
 * 最后一段的结论在最上面，每段的用量、计入量、为什么续或为什么停都能看到。请求人看到的是一个结果，不是四张卡片).
 *
 * A chain is one piece of work the platform carried on in segments: a Task that stopped near its
 * token budget with work left, the Task that continued it, and so on. The list shows its last
 * segment only, numbered; the detail reads the whole chain from `get_task` (`chain.segments`, first
 * to last) and shows it newest first.
 */

/** The rows the list shows: a Task another Task continues is folded into that one — named so by
 *  its own `continuedBy`, or by a Task at hand (`allRows`) that continues it, since a push can
 *  bring the next segment before the earlier one is read again. */
export function chainHeads(
  rows: readonly TaskSummary[],
  allRows: readonly TaskSummary[] = rows,
): readonly TaskSummary[] {
  const continued = new Set<string>();
  for (const task of allRows)
    if (task.continuedFrom !== undefined) continued.add(task.continuedFrom);
  return rows.filter((task) => task.continuedBy === undefined && !continued.has(task.id));
}

/** Which segment of its chain a Task is, counted back along `continuedFrom` through the Tasks at
 *  hand — 1 for a Task that continues none. One whose earlier segment is not at hand counts it all
 *  the same, so it reads at least 2. */
export function segmentNumber(task: TaskSummary, byId: ReadonlyMap<string, TaskSummary>): number {
  let number = 1;
  let current: TaskSummary | undefined = task;
  const seen = new Set<string>();
  while (current?.continuedFrom !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    number += 1;
    current = byId.get(current.continuedFrom);
  }
  return number;
}

/** Whether the detail reads the chain: the Task continues one, is continued, or reported work left
 *  — only then can there be one. Every other Task's detail makes no extra call. */
export function mayHaveChain(task: TaskSummary): boolean {
  if (task.chain !== undefined) return false;
  if (task.continuedFrom !== undefined || task.continuedBy !== undefined) return true;
  const result = task.result;
  if (typeof result !== 'object' || result === null) return false;
  const unfinished = (result as { unfinished?: unknown }).unfinished;
  return Array.isArray(unfinished) && unfinished.length > 0;
}

const JUDGMENT: Readonly<Record<HandoffJudgmentReason, readonly [string, string]>> = {
  budget_share: ['快到预算线：剩下的预算已不多', 'Near its budget’s line: little of it was left'],
  recent_calls: [
    '快到预算线：剩下的不够再调用几次模型',
    'Near its budget’s line: what was left would not cover a few more calls',
  ],
  not_near: [
    '离预算线还远：按收尾交付，不续作',
    'Far from its budget’s line: delivered as a wrap-up, not carried on',
  ],
  no_budget: ['没有 Token 预算：不续作', 'No token budget: not carried on'],
};

// The same reasons the task's audit (任务未续作) and the no-progress notification name. Each reads
// after a colon, so the English starts in lower case, as the audit page's does.
const NOT_CONTINUED: Readonly<Record<TaskNotContinuedReason, readonly [string, string]>> = {
  continuations: ['续作次数已到上限', 'its continuations ran out'],
  same_unfinished: [
    '交回的未完成事项和上一段一样',
    'it handed back the same unfinished items as the segment before',
  ],
  no_progress: [
    '和之前几段相比没有新的门调用，也没有新观察到的事实',
    'no gate call and no observed fact its earlier segments had not made',
  ],
  authority: ['请求人已没有起这个 Worker 的权限', 'its requester may no longer start this Worker'],
  quota: ['配额不允许（如日成本上限）', 'a quota refused it (such as the daily cost budget)'],
  concurrency: ['请求人的并发一直是满的', 'its requester’s concurrency stayed full'],
};

/** How the kernel judged a segment's handoff, in a line. */
export function handoffText(
  handoff: NonNullable<TaskChainSegmentWire['handoff']>,
  t: Translate,
): string {
  if (handoff.state === 'pending') return t('交接待判定', 'Handoff awaiting judgment');
  const [zh, en] = JUDGMENT[handoff.reason] ?? [handoff.reason, handoff.reason];
  return t(zh, en);
}

/** Why the platform did not carry a segment on, in a line — for `continuations`, with the limit it
 *  ran into, so a limit of 0 reads as continuations turned off, as the audit page says it. */
export function notContinuedText(
  next: { readonly reason: TaskNotContinuedReason; readonly maxContinuations?: number },
  t: Translate,
): string {
  if (next.reason === 'continuations' && next.maxContinuations !== undefined) {
    return next.maxContinuations === 0
      ? t(
          '这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）',
          'this workspace turned continuations off (Max continuations is 0 under Models & Quotas)',
        )
      : t(
          `续作次数已到上限（${next.maxContinuations} 次）`,
          `its continuations ran out (limit ${next.maxContinuations})`,
        );
  }
  const [zh, en] = NOT_CONTINUED[next.reason] ?? [next.reason, next.reason];
  return t(zh, en);
}

/** A Task that handed back work left and is the only segment of its chain (UX on W3-4): what
 *  happened to that work, in a sentence — no segments to speak of. Nothing when it handed none
 *  back. */
export function singleSegmentText(segment: TaskChainSegmentWire, t: Translate): string | undefined {
  const handoff = segment.handoff;
  if (!handoff) return undefined;
  if (handoff.state === 'pending') {
    return t(
      '这个任务交回了没做完的事，平台还在判定要不要接着做。',
      'This task handed back work left; the platform is still judging whether to carry it on.',
    );
  }
  if (!handoff.nearLine) {
    return handoff.reason === 'no_budget'
      ? t(
          '这个任务交回了没做完的事，但它没有 Token 预算，按收尾交付，平台不接着做。',
          'This task handed back work left but had no token budget, so it is delivered as a wrap-up and the platform does not carry it on.',
        )
      : t(
          '这个任务交回了没做完的事，但离预算线还远，按收尾交付，平台不接着做。',
          'This task handed back work left but was far from its budget’s line, so it is delivered as a wrap-up and the platform does not carry it on.',
        );
  }
  if (segment.next?.kind === 'not_continued') {
    const why = notContinuedText(segment.next, t);
    return t(
      `这个任务快用完 Token 预算时交回了没做完的事，平台没有接着做：${why}。`,
      `This task handed back work left as it neared its token budget, and the platform did not carry it on: ${why}.`,
    );
  }
  return t(
    '这个任务快用完 Token 预算时交回了没做完的事，平台还没决定是否接着做。',
    'This task handed back work left as it neared its token budget; the platform has not yet decided whether to carry it on.',
  );
}
