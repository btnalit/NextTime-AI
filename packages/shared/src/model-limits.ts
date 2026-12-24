/**
 * How much of a conversation a model takes, how long one answer may be, and where a conversation is
 * compacted (legacy 1193). llm-proxy works these out per model and writes them to `models.json`;
 * the console shows them with where each came from.
 *
 * Three quantities, each with its own sources, first one present wins:
 * - **context window**: the administrator's value, the provider's own, the default;
 * - **output limit**: the administrator's value, the provider's own up to
 *   {@link READ_OUTPUT_LIMIT_CAP_TOKENS}, the default;
 * - **compaction line**: the provider entry's value, the default. The line in effect is never
 *   closer to the context window than {@link compactionReserveTokens}.
 */

/** pi's own defaults for a model that says neither, and what every model had before this. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_OUTPUT_LIMIT_TOKENS = 16_384;

/** The most one answer may have when the limit was read from the provider rather than set by the
 *  administrator. A budget is judged before a call, never inside it, so one runaway answer is only
 *  bounded by this: a Task's default budget is 200,000. */
export const READ_OUTPUT_LIMIT_CAP_TOKENS = 32_768;

/** Maintainer, 2026-12-24: compact at 600K unless told otherwise. A longer history costs more on
 *  every call, however much the model could take. */
export const DEFAULT_COMPACT_AT_TOKENS = 600_000;

/** What a value may be, as typed by an administrator or reported by a provider. */
export const CONTEXT_WINDOW_MIN_TOKENS = 8_192;
export const CONTEXT_WINDOW_MAX_TOKENS = 100_000_000;
export const OUTPUT_LIMIT_MIN_TOKENS = 256;
export const OUTPUT_LIMIT_MAX_TOKENS = 10_000_000;
/** An entry agent's own instructions and tools take about 18,000 of it, and the summary and what is
 *  kept after it have to fit too, or every call compacts again. */
export const COMPACT_AT_MIN_TOKENS = 40_000;
export const COMPACT_AT_MAX_TOKENS = CONTEXT_WINDOW_MAX_TOKENS;

/** With less than this a model is no good as an entry agent: the agent's own instructions and tools
 *  take about 18,000, and what is left is compacted again and again. */
export const ENTRY_CONTEXT_WINDOW_MIN_TOKENS = 64_000;

/** pi's default `compaction.reserveTokens`: what it keeps free of the context window. */
const RESERVE_TOKENS = 16_384;

/** What is kept free above the compaction line: pi's own reserve, and a quarter of a window too
 *  small for it (under 65,536). */
export function compactionReserveTokens(contextWindowTokens: number): number {
  return Math.min(RESERVE_TOKENS, Math.floor(contextWindowTokens / 4));
}

/** Where a conversation is compacted: the line asked for, or earlier when the model's context
 *  window ends first. */
export function compactAtTokens(
  contextWindowTokens: number,
  lineTokens: number = DEFAULT_COMPACT_AT_TOKENS,
): number {
  return Math.min(lineTokens, contextWindowTokens - compactionReserveTokens(contextWindowTokens));
}
