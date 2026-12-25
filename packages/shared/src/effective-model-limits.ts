import {
  DEFAULT_COMPACT_AT_TOKENS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_OUTPUT_LIMIT_TOKENS,
  READ_OUTPUT_LIMIT_CAP_TOKENS,
  compactAtTokens,
} from './model-limits.js';
import type { LlmModelLimitWire } from './wire/llm-admin.js';

/** One model's limits from one source; absent = that source does not say. */
export interface ModelLimits {
  readonly contextWindowTokens?: number;
  readonly outputLimitTokens?: number;
}

/** One model's limits in effect, and why. */
export interface EffectiveModelLimits {
  readonly contextWindow: LlmModelLimitWire;
  readonly outputLimit: LlmModelLimitWire;
  readonly effectiveCompactAtTokens: number;
}

function effectiveLimit(
  set: number | undefined,
  reported: number | undefined,
  fallback: number,
  reportedCap = Number.POSITIVE_INFINITY,
): LlmModelLimitWire {
  const reportedTokens = reported ?? null;
  if (set !== undefined) return { tokens: set, source: 'administrator', reportedTokens };
  if (reported !== undefined) {
    return { tokens: Math.min(reported, reportedCap), source: 'provider', reportedTokens };
  }
  return { tokens: fallback, source: 'default', reportedTokens };
}

/** What applies to a model for which the administrator set `set` and the provider reported
 *  `reported`. llm-proxy decides with it, the provider form shows it before saving. */
export function effectiveModelLimits(
  set: ModelLimits = {},
  reported: ModelLimits = {},
  lineTokens: number = DEFAULT_COMPACT_AT_TOKENS,
): EffectiveModelLimits {
  const contextWindow = effectiveLimit(
    set.contextWindowTokens,
    reported.contextWindowTokens,
    DEFAULT_CONTEXT_WINDOW_TOKENS,
  );
  return {
    contextWindow,
    outputLimit: effectiveLimit(
      set.outputLimitTokens,
      reported.outputLimitTokens,
      DEFAULT_OUTPUT_LIMIT_TOKENS,
      READ_OUTPUT_LIMIT_CAP_TOKENS,
    ),
    effectiveCompactAtTokens: compactAtTokens(contextWindow.tokens, lineTokens),
  };
}
