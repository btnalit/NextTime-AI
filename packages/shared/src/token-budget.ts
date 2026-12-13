/**
 * What a model call used, and what it counts toward a token budget (legacy 967 stage 2,
 * `docs/tool-result-and-budget-design-2026-11-27.md` §4.3, N3).
 *
 * - **Used** is the fact: the four counts of one call in full — input (net of the cached part,
 *   as llm-proxy and pi report it), output, cache read, cache write. They do not overlap. A Task's
 *   `tokensUsed` adds these up.
 * - **Counted** is governance's reading of it: new tokens in full, a cache re-read at
 *   `cacheReadPermille` thousandths, rounded up per call. Every call re-reads the whole context
 *   before it, so counting re-reads in full made a run's charge grow with the square of its calls.
 *   Every token budget is judged on this amount: a Task's, a goal's, the workspace's daily one.
 *
 * The kernel computes the counted amount once, when it stores a usage record, and keeps it on the
 * record (`llm_usage.counted_tokens`); every budget reads the stored amounts, so a later weight
 * changes only later records. The platform extension's running count of a Worker's own calls
 * calls the same function with the weight `get_task` gives (`cacheReadPermille`).
 *
 * Whole numbers throughout: the re-read part is worked out on integers, never as `read * 0.1`
 * (30 × 0.1 is 3.0000000000000004 in floating point, which rounds up to 4).
 */

/** V1 (design §9): a cache re-read counts one tenth, in thousandths. */
export const CACHE_READ_PERMILLE = 100;

/** Legacy 967 stage 1 (design §4.2): the platform extension tells a Worker to wrap up once the
 *  budget left is less than this many times its last call's charge. Here, not in the extension
 *  alone, because the kernel's near-line judgment (stage 3, §4.6) is set against it: a report made
 *  after the notice is judged near the line on numbers both sides agree on, and the kernel's
 *  multiple of its recent calls, at least twice this (`application/task/handoff.ts`), leaves room
 *  for the extension counting up to three of its latest calls more than the kernel. So the
 *  extension counts what the kernel will count, a cache-warming refresh included, and estimates
 *  above it only where pi gives it no usage (a compaction: by its output cap). Where it counts
 *  low (a refresh whose cache was evicted), its notice comes later, and the run may reach the hard
 *  stop instead, as before stage 1 — never a report the kernel judges not near. */
export const BUDGET_HINT_CALLS = 3;

/** One model call's four counts (the kernel's `llm_usage` names; a missing cache count is 0). */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
}

function tokenCount(value: number | null | undefined, name: string): number {
  if (value === null || value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a whole number from 0, got ${String(value)}`);
  }
  return value;
}

function safeSum(total: number): number {
  if (!Number.isSafeInteger(total)) {
    throw new RangeError('the token counts add up past what can be counted exactly');
  }
  return total;
}

/** The new tokens of a call: everything but the cache re-read. */
function newTokens(usage: TokenUsage): number {
  return safeSum(
    tokenCount(usage.inputTokens, 'inputTokens') +
      tokenCount(usage.outputTokens, 'outputTokens') +
      tokenCount(usage.cacheWriteTokens, 'cacheWriteTokens'),
  );
}

/** What one call used: the four counts in full. */
export function usedTokens(usage: TokenUsage): number {
  return safeSum(newTokens(usage) + tokenCount(usage.cacheReadTokens, 'cacheReadTokens'));
}

/**
 * What one call counts toward a token budget: its new tokens plus `ceil(cacheRead ×
 * cacheReadPermille / 1000)`. Never below the new tokens, never above {@link usedTokens}.
 * `cacheReadPermille` is a whole number from 0 to 1000.
 */
export function countedTokens(
  usage: TokenUsage,
  cacheReadPermille: number = CACHE_READ_PERMILLE,
): number {
  if (!Number.isInteger(cacheReadPermille) || cacheReadPermille < 0 || cacheReadPermille > 1000) {
    throw new RangeError(
      `cacheReadPermille must be a whole number from 0 to 1000, got ${String(cacheReadPermille)}`,
    );
  }
  const read = tokenCount(usage.cacheReadTokens, 'cacheReadTokens');
  // read = 1000·q + r, so read × p / 1000 = q·p + r·p / 1000: every product stays below
  // 2^53 for any safe `read`.
  const thousands = Math.floor(read / 1000);
  const rest = read % 1000;
  const reread = thousands * cacheReadPermille + Math.ceil((rest * cacheReadPermille) / 1000);
  return safeSum(newTokens(usage) + reread);
}
