import {
  COMPACT_AT_MAX_TOKENS,
  COMPACT_AT_MIN_TOKENS,
  CONTEXT_WINDOW_MAX_TOKENS,
  CONTEXT_WINDOW_MIN_TOKENS,
  DEFAULT_COMPACT_AT_TOKENS,
  ENTRY_CONTEXT_WINDOW_MIN_TOKENS,
  type EffectiveModelLimits,
  type LlmModelLimitWire,
  type LlmProviderDiscoveredModelWire,
  type LlmProviderModelWire,
  type LlmProviderWire,
  type ModelLimits,
  OUTPUT_LIMIT_MAX_TOKENS,
  OUTPUT_LIMIT_MIN_TOKENS,
  effectiveModelLimits,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/provider-limits: a model's context window and output limit in the provider form, and the
 * provider's compaction line (legacy 1193). llm-proxy reads both limits from the provider's model
 * list; the administrator fills in what it does not say. An empty field always means "use what was
 * read, or the default", so what was read never turns into a value the administrator set.
 */

export const MODEL_LIMIT_FIELDS = ['contextWindow', 'outputLimit'] as const;
export type ModelLimitField = (typeof MODEL_LIMIT_FIELDS)[number];

/** The limits as typed; an empty text is "not set". */
export type ModelLimitsDraft = Readonly<Record<ModelLimitField, string>>;

export const EMPTY_MODEL_LIMITS: ModelLimitsDraft = { contextWindow: '', outputLimit: '' };

const FIELD_RANGE: Readonly<Record<ModelLimitField, readonly [number, number]>> = {
  contextWindow: [CONTEXT_WINDOW_MIN_TOKENS, CONTEXT_WINDOW_MAX_TOKENS],
  outputLimit: [OUTPUT_LIMIT_MIN_TOKENS, OUTPUT_LIMIT_MAX_TOKENS],
};

export function tokensText(tokens: number): string {
  return tokens.toLocaleString('en-US');
}

/** The limits a stored model has, as the form shows them. */
export function modelLimitsDraft(model: LlmProviderModelWire | null): ModelLimitsDraft {
  const text = (tokens: number | null | undefined) =>
    typeof tokens === 'number' ? tokensText(tokens) : '';
  return {
    contextWindow: text(model?.contextWindowTokens),
    outputLimit: text(model?.outputLimitTokens),
  };
}

export type TokensReading =
  | { readonly kind: 'none' }
  | { readonly kind: 'set'; readonly tokens: number }
  | { readonly kind: 'invalid'; readonly problem: string };

/** Token counts as providers write them: `128000`, `128,000`, `200K`, `1M`, `1.5m`. */
const TOKENS_PATTERN = /^(\d+(?:\.\d+)?)([km]?)$/i;

function readTokens(
  text: string,
  [min, max]: readonly [number, number],
  t: Translate,
): TokensReading {
  const typed = text.replace(/[\s,，_]/g, '');
  if (typed.length === 0) return { kind: 'none' };
  const match = TOKENS_PATTERN.exec(typed);
  const unit = match?.[2]?.toLowerCase();
  const tokens = Math.round(
    Number(match?.[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1),
  );
  if (!match || tokens < min || tokens > max) {
    return {
      kind: 'invalid',
      problem: t(
        `填 token 数，${tokensText(min)} 到 ${tokensText(max)} 之间，也可以写 200K、1M。`,
        `Enter a number of tokens from ${tokensText(min)} to ${tokensText(max)}; 200K and 1M work too.`,
      ),
    };
  }
  return { kind: 'set', tokens };
}

export type ModelLimitsReading = Readonly<Record<ModelLimitField, TokensReading>>;

export function readModelLimits(draft: ModelLimitsDraft, t: Translate): ModelLimitsReading {
  return {
    contextWindow: readTokens(draft.contextWindow, FIELD_RANGE.contextWindow, t),
    outputLimit: readTokens(draft.outputLimit, FIELD_RANGE.outputLimit, t),
  };
}

export function modelLimitsInvalid(reading: ModelLimitsReading): boolean {
  return MODEL_LIMIT_FIELDS.some((field) => reading[field].kind === 'invalid');
}

export function readCompactAt(text: string, t: Translate): TokensReading {
  return readTokens(text, [COMPACT_AT_MIN_TOKENS, COMPACT_AT_MAX_TOKENS], t);
}

/** A reading as the wire has it: `null` = not set. */
export function tokensOrNull(reading: TokensReading): number | null {
  return reading.kind === 'set' ? reading.tokens : null;
}

/** What the provider says of one model: its list as just fetched into the form, else what
 *  llm-proxy read for the saved provider. */
export function reportedLimits(
  modelId: string,
  listed: readonly LlmProviderDiscoveredModelWire[] | null,
  saved: LlmProviderWire | undefined,
): ModelLimits {
  const model = listed?.find(({ id }) => id === modelId);
  // Absent from an llm-proxy of an earlier release.
  const read = saved?.modelLimits?.find((entry) => entry.modelId === modelId);
  const contextWindow = model?.contextWindowTokens ?? read?.contextWindow.reportedTokens;
  const outputLimit = model?.outputLimitTokens ?? read?.outputLimit.reportedTokens;
  return {
    ...(typeof contextWindow === 'number' ? { contextWindowTokens: contextWindow } : {}),
    ...(typeof outputLimit === 'number' ? { outputLimitTokens: outputLimit } : {}),
  };
}

/** The typed limits, as {@link ModelLimits} has them. */
export function typedLimits(reading: ModelLimitsReading): ModelLimits {
  const { contextWindow, outputLimit } = reading;
  return {
    ...(contextWindow.kind === 'set' ? { contextWindowTokens: contextWindow.tokens } : {}),
    ...(outputLimit.kind === 'set' ? { outputLimitTokens: outputLimit.tokens } : {}),
  };
}

function sourceText(limit: LlmModelLimitWire, t: Translate): string {
  if (limit.source === 'administrator') return t('管理员填写', 'set by an administrator');
  if (limit.source === 'default') return t('默认值', 'default');
  return limit.tokens === limit.reportedTokens
    ? t('供应商返回', 'from the provider')
    : t('平台上限', 'the platform’s cap');
}

/** A model's limits in one line, each with where it came from. */
export function modelLimitsText(limits: EffectiveModelLimits, t: Translate): string {
  const { contextWindow, outputLimit, effectiveCompactAtTokens } = limits;
  const [window, output, line] = [
    contextWindow.tokens,
    outputLimit.tokens,
    effectiveCompactAtTokens,
  ].map(tokensText);
  // Legacy 1243: in words, where the line's colour alone would say it.
  const [windowSource, outputSource] = MODEL_LIMIT_FIELDS.map((field) =>
    overReported(field, limits)
      ? t(
          `${sourceText(limits[field], t)}，比供应商返回的 ${tokensText(limits[field].reportedTokens ?? 0)} 大`,
          `${sourceText(limits[field], t)}, more than the provider’s ${tokensText(limits[field].reportedTokens ?? 0)}`,
        )
      : sourceText(limits[field], t),
  );
  return t(
    `上下文 ${window}（${windowSource}），单次最多输出 ${output}（${outputSource}），到 ${line} 自动压缩`,
    `Context ${window} (${windowSource}), at most ${output} per answer (${outputSource}), compacted at ${line}`,
  );
}

/** Whether nobody has said how long a context the model takes. */
export function contextWindowUnknown(limits: Pick<EffectiveModelLimits, 'contextWindow'>): boolean {
  return limits.contextWindow.source === 'default';
}

/** What to say of a model whose context window is too short for an entry agent. */
export function shortContextText(limits: EffectiveModelLimits, t: Translate): string | null {
  if (limits.contextWindow.tokens >= ENTRY_CONTEXT_WINDOW_MIN_TOKENS) return null;
  return t(
    `上下文不到 ${tokensText(ENTRY_CONTEXT_WINDOW_MIN_TOKENS)}，不适合作入口智能体：智能体自己的说明和工具就要占约 18,000，剩下的很快用完，会反复压缩。`,
    `A context under ${tokensText(ENTRY_CONTEXT_WINDOW_MIN_TOKENS)} does not suit an entry agent: its own instructions and tools take about 18,000, and what is left fills up and is compacted again and again.`,
  );
}

/** Whether the administrator's number is more than the provider says there is. */
export function overReported(field: ModelLimitField, limits: EffectiveModelLimits): boolean {
  const { tokens, source, reportedTokens } = limits[field];
  return source === 'administrator' && reportedTokens !== null && tokens > reportedTokens;
}

/** What to say under a field whose number is more than the provider's. */
export function overReportedText(
  field: ModelLimitField,
  limits: EffectiveModelLimits,
  t: Translate,
): string {
  const reported = tokensText(limits[field].reportedTokens ?? 0);
  return field === 'contextWindow'
    ? t(
        `供应商返回 ${reported}，这里填得更大：对话长过 ${reported} 后可能被拒绝。`,
        `The provider says ${reported}, less than this: a conversation longer than ${reported} may be refused.`,
      )
    : t(
        `供应商返回 ${reported}，这里填得更大：调用可能被拒绝。`,
        `The provider says ${reported}, less than this: calls may be refused.`,
      );
}

/** What applies while the field is empty, and why: the field's placeholder and the line under it. */
export function emptyLimit(
  field: ModelLimitField,
  limits: EffectiveModelLimits,
  t: Translate,
): { readonly tokens: string; readonly hint: string } {
  const { reportedTokens } = limits[field];
  const ofProvider =
    reportedTokens === null
      ? {}
      : { contextWindowTokens: reportedTokens, outputLimitTokens: reportedTokens };
  const unset = effectiveModelLimits({}, ofProvider)[field];
  const tokens = tokensText(unset.tokens);
  if (reportedTokens === null) {
    return {
      tokens,
      hint: t(
        `没有从供应商读到，留空就按 ${tokens} 算。`,
        `Not read from the provider; empty means ${tokens}.`,
      ),
    };
  }
  if (unset.tokens < reportedTokens) {
    const reported = tokensText(reportedTokens);
    return {
      tokens,
      hint: t(
        `供应商返回 ${reported}，留空时平台最多用 ${tokens}；要更多就填在这里。`,
        `The provider says ${reported}; while empty the platform uses at most ${tokens}. Enter a number here for more.`,
      ),
    };
  }
  return {
    tokens,
    hint: t(`供应商返回 ${tokens}，留空就用它。`, `The provider says ${tokens}; empty uses that.`),
  };
}

export function compactAtDraft(provider: LlmProviderWire | undefined): string {
  // Absent from an llm-proxy of an earlier release.
  return typeof provider?.compactAtTokens === 'number' ? tokensText(provider.compactAtTokens) : '';
}

export const DEFAULT_COMPACT_AT_TEXT = tokensText(DEFAULT_COMPACT_AT_TOKENS);
