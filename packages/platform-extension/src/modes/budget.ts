/**
 * Legacy 967 stage 1 (`docs/tool-result-and-budget-design-2026-11-27.md` §4.2): a Worker is told
 * to wrap up before its Task's token budget runs out, so a run that would have hit the kernel's
 * hard stop (`failed: budget_exhausted`, no result) reports what it has instead.
 *
 * The extension keeps its own running count of what the kernel will count against this Task's
 * budget, so it never asks the kernel again before a model call:
 * - the starting point is `get_task`'s `tokensCounted` (a Task re-run carries the earlier runs'
 *   count), and every call is counted at `get_task`'s `cacheReadPermille`, through the same
 *   `countedTokens` the kernel stores (`packages/shared`, legacy 967 stage 2). A kernel before
 *   stage 2 gives neither and counts in full: the start is then `tokensUsed`, every count in full;
 * - every model call adds its usage, read from the assistant message pi finishes;
 * - a compaction call goes through `llm-proxy` and is charged too, but pi only reports its usage
 *   on `session_compact`, and not always: without it, the call is counted as the whole context
 *   before compaction plus the summary's output cap, per summarizing call;
 * - a cache-warming refresh (pi replays the last request while a long tool call runs) is counted
 *   as the kernel counts the replay on a warm cache: what the last request read from the cache and
 *   what it wrote there, both re-read at `cacheReadPermille`, its input past the cache mark in
 *   full, and one output token. pi 1.1.0 records the refresh's usage in the session (a
 *   `cache_warm` usage entry) but sends the extension no event for it; reading that entry before
 *   the next call waits until a real Worker run shows a refresh. A cache evicted before the
 *   refresh is written anew and counts in full there, so this counts that refresh low.
 * Each estimate aims at what the kernel will count, not above it (legacy 967 stage 3, pi seat on
 * #1789): a notice given early ends the run with a handoff the kernel judges not near its line
 * (`packages/shared` `BUDGET_HINT_CALLS`), and the work is not continued. A compaction pi gives no
 * usage for is the one estimate that stays above: its output cap, not the summary's length.
 *
 * The notice goes in once the budget left is less than `HINT_CALLS` times the last call's charge
 * (each call re-reads the whole conversation, so later calls cost more; a fixed percentage left
 * too little room on a long run). It is said once and stays where it was said (`worker.ts`).
 */

import { BUDGET_HINT_CALLS, LLM_USAGE_TOKENS_MAX, countedTokens } from '@nexttime/shared';

/** The notice goes in when the budget left is less than this many times the last call's charge.
 *  Shared with the kernel, whose near-line judgment of a report (legacy 967 stage 3) is set
 *  against it. */
export const HINT_CALLS = BUDGET_HINT_CALLS;

/** One fixed text, said once: a number left would be out of date on the next call. What is still to
 *  do goes in `unfinished` (legacy 967 stage 3), the handoff the platform can continue the work
 *  from; W3-3d: the values that work needs go in `findings`, since whoever continues it reads only
 *  the report. */
export const BUDGET_HINT_TEXT =
  '## NextTime budget notice\n' +
  'This Task’s token budget is nearly used up. Call report_result now with the conclusions you ' +
  'already have, list what is still to do in unfinished, and put in findings the values the rest ' +
  'of the work will need: whoever continues it reads only your report.';

/** pi's default compaction `reserveTokens` (`DEFAULT_COMPACTION_SETTINGS`, pi 1.1.0); the summary
 *  call's output is capped at 80% of it, and at the model's own limit. */
const DEFAULT_RESERVE_TOKENS = 16_384;

/** The weight that counts a cache re-read in full: a kernel before legacy 967 stage 2. */
const FULL_WEIGHT = 1000;

/** One of pi's counts as a whole number from 0 to `LLM_USAGE_TOKENS_MAX` (the most the kernel
 *  records): anything not a positive number is 0, a fraction rounds up. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.ceil(value), LLM_USAGE_TOKENS_MAX)
    : 0;
}

function isPermille(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000;
}

function isStartingCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** What the kernel counts against a Task's budget for one model call's usage (pi's `Usage`
 *  shape), a cache re-read at `cacheReadPermille` thousandths (a whole number from 0 to 1000). */
export function chargedTokens(usage: unknown, cacheReadPermille: number): number {
  const fields = recordOf(usage);
  if (!fields) return 0;
  return countedTokens(
    {
      inputTokens: count(fields.input),
      outputTokens: count(fields.output),
      cacheReadTokens: count(fields.cacheRead),
      cacheWriteTokens: count(fields.cacheWrite),
    },
    cacheReadPermille,
  );
}

/** What replaying one call's request is charged when its cache is still warm: what it read from
 *  the cache and what it wrote there are both read back, its input past the cache mark is sent
 *  again, and one token comes out. */
export function refreshTokens(usage: unknown, cacheReadPermille: number): number {
  const fields = recordOf(usage);
  return countedTokens(
    {
      inputTokens: fields ? count(fields.input) : 0,
      outputTokens: 1,
      cacheReadTokens: fields ? count(fields.cacheRead) + count(fields.cacheWrite) : 0,
      cacheWriteTokens: 0,
    },
    cacheReadPermille,
  );
}

/** The charge assumed for a compaction pi gives no usage for (`CompactionPreparation`). `maxTokens` is
 *  the model's, which caps the summary too: with a compaction line far below the context window the
 *  reserve alone would allow a summary of several hundred thousand tokens (legacy 1193). */
export function compactionEstimate(preparation: unknown, maxTokens?: unknown): number {
  const fields = recordOf(preparation);
  if (!fields) return 0;
  const before = count(fields.tokensBefore);
  const reserve = count(recordOf(fields.settings)?.reserveTokens) || DEFAULT_RESERVE_TOKENS;
  const summary = Math.min(Math.floor(0.8 * reserve), count(maxTokens) || Number.POSITIVE_INFINITY);
  const lengthOf = (value: unknown) => (Array.isArray(value) ? value.length : 0);
  // A split turn summarizes the history and the turn's prefix in two calls (pi's `compact`).
  const calls =
    fields.isSplitTurn === true &&
    lengthOf(fields.turnPrefixMessages) > 0 &&
    lengthOf(fields.messagesToSummarize) > 0
      ? 2
      : 1;
  return calls * (before + summary);
}

export class BudgetTracker {
  /** The Task's budget, once `get_task` gave one; `undefined` means no notice is ever given. */
  private budget: number | undefined;
  /** What the kernel had counted when `get_task` was read. */
  private startingCharge = 0;
  /** The weight of a cache re-read, from `get_task`; in full until then and for an older kernel. */
  private cacheReadPermille = FULL_WEIGHT;
  /** What this run's own calls are charged, counted here. */
  private runCharge = 0;
  private lastCall: unknown;
  private lastCallCharge = 0;
  private pendingCompaction: number | undefined;
  private hinting = false;

  /** Reads `get_task`'s `tokenBudget` and what the kernel has counted: `tokensCounted` with its
   *  `cacheReadPermille` when it gives both readable, else `tokensUsed` with every count in full
   *  (a kernel before stage 2). A budget of `null`, or no count it can read, leaves the notice off
   *  for the run. Calls this run made before the read are kept on top of the kernel's count, which
   *  may hold some of them already, and stay counted in full: an earlier notice, never a later
   *  one. */
  start(task: {
    readonly tokenBudget?: unknown;
    readonly tokensUsed?: unknown;
    readonly tokensCounted?: unknown;
    readonly cacheReadPermille?: unknown;
  }): void {
    const { tokenBudget, tokensUsed, tokensCounted, cacheReadPermille } = task;
    if (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget <= 0)
      return;
    if (isStartingCount(tokensCounted) && isPermille(cacheReadPermille)) {
      this.budget = tokenBudget;
      this.startingCharge = tokensCounted;
      this.cacheReadPermille = cacheReadPermille;
      return;
    }
    if (!isStartingCount(tokensUsed)) return;
    this.budget = tokenBudget;
    this.startingCharge = tokensUsed;
  }

  /** A finished model call (`message_end` of an assistant message). */
  recordCall(usage: unknown): void {
    const charge = chargedTokens(usage, this.cacheReadPermille);
    this.runCharge += charge;
    if (charge > 0) {
      this.lastCall = usage;
      this.lastCallCharge = charge;
    }
  }

  /** `session_before_compact`: what to count if the compaction ends without usage. */
  compactionStarting(preparation: unknown, maxTokens?: unknown): void {
    this.pendingCompaction = compactionEstimate(preparation, maxTokens);
  }

  /** `session_compact`, with the compaction entry's `usage` when pi had one. */
  compactionEnded(usage: unknown): void {
    const charge = chargedTokens(usage, this.cacheReadPermille);
    this.runCharge += charge > 0 ? charge : (this.pendingCompaction ?? 0);
    this.pendingCompaction = undefined;
  }

  /** `session_compact_failed`: a call may have been made and charged all the same. */
  compactionFailed(): void {
    this.runCharge += this.pendingCompaction ?? 0;
    this.pendingCompaction = undefined;
  }

  /** `cache_warming_decision` with `action: "warm"`: pi is about to replay the last request. */
  warmingRefresh(): void {
    this.runCharge += refreshTokens(this.lastCall, this.cacheReadPermille);
  }

  get charged(): number {
    return this.startingCharge + this.runCharge;
  }

  get limit(): number | undefined {
    return this.budget;
  }

  /** Whether the next model call carries the notice. Once it does, every later call does. */
  shouldHint(): boolean {
    if (this.hinting) return true;
    if (this.budget === undefined) return false;
    const left = this.budget - this.charged;
    this.hinting = left < HINT_CALLS * this.lastCallCharge || left <= 0;
    return this.hinting;
  }
}
