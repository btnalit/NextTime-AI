import { LLM_USAGE_PURPOSE_VALUES, type LlmUsagePurpose } from './enums.js';

/**
 * model-call-purpose (E4-1b; docs/e4-entry-memory-plan-2026-12-10.md §5.3): the header an agent's
 * model call says what it is for with, when it is not the agent working in a Turn. One definition
 * for the side that sends it (the platform extension's entry mode, on the memory package's
 * background calls) and the side that reads it (llm-proxy).
 *
 * **A label, not an authority.** Whatever runs in the container can send it, so llm-proxy copies it
 * into the usage record and decides nothing by it: the budget, the allowed models and every refusal
 * are what they would be without it. The kernel takes it only from an entry agent's session
 * (`governance/llm-usage`), and llm-proxy never sends it on to a provider.
 */
export const MODEL_CALL_PURPOSE_HEADER = 'x-nexttime-purpose' as const;

/**
 * The purpose a request names, or `undefined` for none: exactly one of `LLM_USAGE_PURPOSE_VALUES`.
 * Anything else — another case, a header sent twice (Node joins the two with a comma), a value
 * only a newer release knows — reads as no purpose, so the call is an ordinary one.
 */
export function modelCallPurpose(
  raw: string | readonly string[] | undefined,
): LlmUsagePurpose | undefined {
  return LLM_USAGE_PURPOSE_VALUES.find((value) => value === raw);
}
