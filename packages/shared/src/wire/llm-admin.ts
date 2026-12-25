import { z } from 'zod';
import {
  COMPACT_AT_MAX_TOKENS,
  COMPACT_AT_MIN_TOKENS,
  CONTEXT_WINDOW_MAX_TOKENS,
  CONTEXT_WINDOW_MIN_TOKENS,
  OUTPUT_LIMIT_MAX_TOKENS,
  OUTPUT_LIMIT_MIN_TOKENS,
} from '../model-limits.js';

/**
 * wire/llm-admin: the S6-B provider-management shapes (docs/console-completion-plan.md §5.4 /
 * §6; docs/platform-admin-design.md §6.2). Two producers share them: the kernel's
 * `issue_llm_admin_token` result (`LlmAdminTokenWireSchema`), and llm-proxy's own admin endpoints
 * (`/api/llm-admin/providers*` via caddy), which validate their request bodies against
 * `LlmProviderInputWireSchema` and answer with `LlmProviderWireSchema` rows — the console types its
 * client (`packages/web/src/lib/llm-admin.ts`) off the same definitions, so the three cannot drift.
 *
 * Field names are camelCase (docs/wire-contract-conventions.md §2) even though llm-proxy's on-disk
 * `llm-providers.yaml` / `providers.json` keep the S1.7 snake_case (`upstream_base_url`,
 * `api_key_env`) — the translation happens once, inside llm-proxy's admin layer.
 *
 * What is deliberately absent: any field that could carry a provider key *back out*. `apiKeyEnv`
 * is the *name* of the env var llm-proxy reads the key from (`secrets/llm-proxy.env`, set by the
 * operator) — optional as of S7-A (docs/STATUS.md 维护者决定 2026-09-22 ①: console-written keys,
 * no approval flow): a store provider may have no env var at all and rely purely on the console
 * key. `credentialPresent` says whether *some* credential resolves (console key, then env var);
 * `credentialSource` says which one. Neither ever carries the value — the one write path that
 * does (`PUT /providers/:id/secret {key}`) takes the key in, never echoes it back out on any
 * response, log line, or audit row (llm-proxy's key-store.ts / admin-api.ts).
 */

/** The three upstream API kinds llm-proxy speaks (packages/llm-proxy/src/config.ts
 *  `ProviderConfigSchema.api`; verified against pi's own provider implementations there). */
export const LlmProviderApiKindWireSchema = z.enum([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
]);
export type LlmProviderApiKindWire = z.infer<typeof LlmProviderApiKindWireSchema>;

export const LlmProviderAuthHeaderWireSchema = z.enum(['authorization', 'x-api-key']);
export type LlmProviderAuthHeaderWire = z.infer<typeof LlmProviderAuthHeaderWireSchema>;

/** Provider ids are URL path segments on both sides (llm-proxy's `/<provider>/v1/*` inbound
 *  route and pi's `models.json` `baseUrl`) — lower-case slug, 1–63 chars. `admin` / `healthz` /
 *  `internal` are llm-proxy's own top-level segments and are refused by its store. */
export const LLM_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const LLM_PROVIDER_RESERVED_IDS: readonly string[] = ['admin', 'healthz', 'internal'];
export const LlmProviderIdWireSchema = z.string().regex(LLM_PROVIDER_ID_PATTERN);

/** Env-var name, never a value: `^[A-Z][A-Z0-9_]*$`. R-23: on a write, a name whose variable
 *  already holds a key is accepted only together with an upstream `llm-providers.yaml` or another
 *  provider already pairs it with (409 `api_key_env_not_allowed` otherwise) — the shape alone does
 *  not decide which of llm-proxy's environment variables a provider may send. */
export const LlmProviderApiKeyEnvWireSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);

const CostRates = {
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
};
export const LlmProviderModelCostWireSchema = z
  .object({
    ...CostRates,
    tiers: z.array(z.object({ inputTokensAbove: z.number(), ...CostRates }).strict()).optional(),
  })
  .strict();
export type LlmProviderModelCostWire = z.infer<typeof LlmProviderModelCostWireSchema>;

/** True when `value` has a C0 control character (0x00–0x1F), DEL (0x7F), or a UTF-16 surrogate
 *  without its pair. A char-code loop like `hasControlCharacter` below (biome's
 *  `noControlCharactersInRegex`); ES2022 has no `String.prototype.isWellFormed`. Postgres `jsonb`
 *  refuses U+0000 and an unpaired surrogate, so a name carrying one cannot be stored in the
 *  kernel's platform audit row (legacy 151); the rest are surely a paste mistake in a name. */
function hasControlOrUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    }
  }
  return false;
}

/** Longest model id a write accepts, and the longest one model discovery offers. */
export const LLM_PROVIDER_MODEL_ID_MAX_CHARS = 200;

/** A model id as a write, a probe or a test takes it: 1–200 characters, none of them a control
 *  character or an unpaired surrogate (legacy 151 — such an id would lose the audit row that names
 *  it). llm-proxy's model discovery offers only ids this accepts. Responses keep the plain
 *  `z.string()` shape, so a provider stored before this rule still reads. */
export const LlmProviderModelIdInputWireSchema = z
  .string()
  .min(1)
  .max(LLM_PROVIDER_MODEL_ID_MAX_CHARS)
  .refine(
    (value) => !hasControlOrUnpairedSurrogate(value),
    'model id must not contain control characters or unpaired surrogates',
  );

/** A model's context window and output limit in tokens (legacy 1193), as an administrator types
 *  them or a provider's model list reports them. */
export const LlmModelContextWindowWireSchema = z
  .number()
  .int()
  .min(CONTEXT_WINDOW_MIN_TOKENS)
  .max(CONTEXT_WINDOW_MAX_TOKENS);
export const LlmModelOutputLimitWireSchema = z
  .number()
  .int()
  .min(OUTPUT_LIMIT_MIN_TOKENS)
  .max(OUTPUT_LIMIT_MAX_TOKENS);
/** Where a conversation with a provider's models is compacted, in tokens (legacy 1193). */
export const LlmCompactAtWireSchema = z
  .number()
  .int()
  .min(COMPACT_AT_MIN_TOKENS)
  .max(COMPACT_AT_MAX_TOKENS);

export const LlmProviderModelWireSchema = z
  .object({
    id: z.string().min(1).max(LLM_PROVIDER_MODEL_ID_MAX_CHARS),
    /** Shown in the console and written to `models.json` as pi's `name`; `null` = use `id`. */
    displayName: z.string().min(1).max(120).nullable(),
    cost: LlmProviderModelCostWireSchema.nullable(),
    /**
     * Whether the model takes images (legacy 1012, C-005 AT3): an administrator says so, nothing
     * discovers it. Written to `models.json` as pi's `input: ["text", "image"]` (the model is
     * text-only otherwise, and pi gives it a placeholder for an image), and read by the kernel's
     * catalog (`ModelCatalogEntryWire.vision`): images sent in a chat (C-005 AT3) go only to a
     * model that takes them.
     */
    vision: z.boolean(),
    /** The administrator's own values (legacy 1193); `null` = not set, so what the provider
     *  reported or the default applies. What is in effect, and why, is in the provider's
     *  `modelLimits`: a row written back as it was read never turns a value the provider reported
     *  into one the administrator set. */
    contextWindowTokens: LlmModelContextWindowWireSchema.nullable(),
    outputLimitTokens: LlmModelOutputLimitWireSchema.nullable(),
  })
  .strict();
export type LlmProviderModelWire = z.infer<typeof LlmProviderModelWireSchema>;

/** A model as `POST /providers` and `PUT /providers/:id` take it: the response shape with the
 *  write's model id rule; `vision` absent is `false` (a full replace, as every other field). */
export const LlmProviderModelInputWireSchema = LlmProviderModelWireSchema.extend({
  id: LlmProviderModelIdInputWireSchema,
  vision: z.boolean().optional(),
  contextWindowTokens: LlmModelContextWindowWireSchema.nullable().optional(),
  outputLimitTokens: LlmModelOutputLimitWireSchema.nullable().optional(),
}).strict();

/** Where a limit in effect came from: typed by an administrator, reported by the provider's model
 *  list, or neither. */
export const LlmModelLimitSourceWireSchema = z.enum(['administrator', 'provider', 'default']);
export type LlmModelLimitSourceWire = z.infer<typeof LlmModelLimitSourceWireSchema>;

export const LlmModelLimitWireSchema = z
  .object({
    /** The value in effect. */
    tokens: z.number().int().positive(),
    source: LlmModelLimitSourceWireSchema,
    /** What the provider reported, in effect or not; `null` = it did not say, or was not asked. */
    reportedTokens: z.number().int().positive().nullable(),
  })
  .strict();
export type LlmModelLimitWire = z.infer<typeof LlmModelLimitWireSchema>;

/** One model's limits in effect (legacy 1193), as `models.json` has them. Read-only. */
export const LlmProviderModelLimitsWireSchema = z
  .object({
    modelId: z.string(),
    contextWindow: LlmModelLimitWireSchema,
    /** A value the provider reported is in effect only up to a platform cap
     *  (`READ_OUTPUT_LIMIT_CAP_TOKENS`); `reportedTokens` has it whole. */
    outputLimit: LlmModelLimitWireSchema,
    /** Where a conversation is compacted: the provider's `compactAtTokens` or the default, earlier
     *  when the context window ends first. */
    effectiveCompactAtTokens: z.number().int().positive(),
  })
  .strict();
export type LlmProviderModelLimitsWire = z.infer<typeof LlmProviderModelLimitsWireSchema>;

export const LlmProviderTestOutcomeWireSchema = z.enum(['ok', 'error', 'skipped']);

/** `POST /providers/:id/test` — plan §5.4 acceptance: one real completion **and** one tool-call
 *  round trip against the upstream (Workers and gate tools depend on the latter; "兼容零改动"
 *  is only proven once both pass). `toolCall` is `skipped` when the completion already failed. */
export const LlmProviderTestResultWireSchema = z
  .object({
    providerId: LlmProviderIdWireSchema,
    model: z.string(),
    completion: LlmProviderTestOutcomeWireSchema,
    toolCall: LlmProviderTestOutcomeWireSchema,
    latencyMs: z.number().int().nonnegative(),
    /** Upstream status / parse failure, sanitized (never a key, never a full body). */
    error: z.string().nullable(),
    testedAt: z.string(),
  })
  .strict();
export type LlmProviderTestResultWire = z.infer<typeof LlmProviderTestResultWireSchema>;

export const LlmProviderSourceWireSchema = z.enum(['file', 'store']);

/** S7-A: which of the two possible sources resolves a credential for this provider, in the order
 *  llm-proxy actually applies them — console key (key-store.ts) first, then the env var named by
 *  `apiKeyEnv`, else none. `credentialPresent` (below) is `credentialSource !== 'none'`. */
export const LlmProviderCredentialSourceWireSchema = z.enum(['console', 'env', 'none']);
export type LlmProviderCredentialSourceWire = z.infer<typeof LlmProviderCredentialSourceWireSchema>;

export const LlmProviderWireSchema = z
  .object({
    id: LlmProviderIdWireSchema,
    displayName: z.string(),
    api: LlmProviderApiKindWireSchema,
    upstreamBaseUrl: z.string(),
    authHeader: LlmProviderAuthHeaderWireSchema,
    authScheme: z.literal('Bearer').nullable(),
    /** `null` when this provider has no env var configured at all — S7-A: valid for a store
     *  provider whose key is set purely through the console. */
    apiKeyEnv: LlmProviderApiKeyEnvWireSchema.nullable(),
    /** Whether *some* credential resolves — console key or `process.env[apiKeyEnv]`. Never the
     *  value; see `credentialSource` for which one. */
    credentialPresent: z.boolean(),
    credentialSource: LlmProviderCredentialSourceWireSchema,
    /** `true` when the credential that resolves (`credentialSource`) contains a character an HTTP
     *  header cannot carry — a key stored before the console checked it, or an env / file key —
     *  so every call with it fails (llm-proxy answers 502 `upstream_key_invalid`). Absent or
     *  `false` otherwise. Never the value. */
    credentialInvalid: z.boolean().optional(),
    enabled: z.boolean(),
    /** `file`: from the operator-managed `llm-providers.yaml` (read-only base). `store`: from
     *  llm-proxy's own `providers.json`, written through this API. */
    source: LlmProviderSourceWireSchema,
    /** `true` when a store entry shadows a same-id file entry (editing / disabling a file provider
     *  creates such an override; deleting the override restores the file entry). */
    overridesFile: z.boolean(),
    models: z.array(LlmProviderModelWireSchema),
    /** One per entry of `models`, in the same order (legacy 1193). */
    modelLimits: z.array(LlmProviderModelLimitsWireSchema),
    /** The compaction line an administrator set for this provider's models; `null` = the default
     *  (`DEFAULT_COMPACT_AT_TOKENS`). */
    compactAtTokens: LlmCompactAtWireSchema.nullable(),
    lastTest: LlmProviderTestResultWireSchema.nullable(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  })
  .strict();
export type LlmProviderWire = z.infer<typeof LlmProviderWireSchema>;

export const LlmProviderListWireSchema = z
  .object({
    items: z.array(LlmProviderWireSchema),
    /** When llm-proxy last rewrote the merged catalog (`models.json`) in this process, `null`
     *  before the first mutation since start. */
    modelsJsonWrittenAt: z.string().nullable(),
    /** The last rewrite failure (sanitized), `null` when the last rewrite succeeded or none was
     *  attempted — the page turns a non-null value into the operator step (state directory /
     *  config directory ownership, docs/runbooks/operations.md 供应商管理). */
    modelsJsonError: z.string().nullable(),
    /** Whether llm-proxy can persist store entries at all (`false` = the state directory is not
     *  writable; reads still work, every mutation answers 503 `store_unwritable`). */
    storeWritable: z.boolean(),
  })
  .strict();
export type LlmProviderListWire = z.infer<typeof LlmProviderListWireSchema>;

/** Why `upstreamBaseUrl` is not a bare upstream base, or `null` when it is one. llm-proxy builds
 *  every upstream URL as `<base><path>` (`/v1/…`), so a base that is not a plain http(s) origin
 *  plus optional path would let its writer pick the request: a `?` turns the appended path into a
 *  query string and a `#` drops it, which makes the base an arbitrary-path request through the
 *  proxy (SSRF, #510 review); userinfo would put a second credential in the URL. Private and LAN
 *  hosts stay allowed — a local model server is a legitimate upstream, and each call is audited
 *  with its full URL. Enforced at write time by the wire schemas below and at use time by
 *  llm-proxy for rows saved before this rule existed. */
export function upstreamBaseUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must use http or https';
  if (url.username !== '' || url.password !== '') return 'must not contain a user name or password';
  // `search` / `hash` are '' for a bare trailing `?` / `#` too, so check the raw text as well.
  if (url.search !== '' || raw.includes('?')) return 'must not contain a query string (?)';
  if (url.hash !== '' || raw.includes('#')) return 'must not contain a fragment (#)';
  return null;
}

/** The kernel's limit on an llm-proxy platform audit row's `details`, as
 *  `JSON.stringify(details).length` (`POST /internal/llm-admin-audit`). A row over it is refused,
 *  so llm-proxy keeps every row it sends inside it (legacy 151). */
export const LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS = 4096;

/** Longest `upstreamBaseUrl` a write accepts (legacy 151). A real base is a host and a short path,
 *  well under 200 characters; the cap keeps an audit row that carries a base — twice, when a
 *  provider moves to another upstream — inside `LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS`. */
export const LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS = 1024;

export const LlmProviderUpstreamBaseUrlWireSchema = z
  .string()
  .max(LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS)
  .url()
  // `new URL` takes a NUL or an unpaired surrogate in the path and encodes it, but the base is
  // stored and audited as typed (legacy 151).
  .refine(
    (value) => !hasControlOrUnpairedSurrogate(value),
    'upstreamBaseUrl must not contain control characters or unpaired surrogates',
  )
  .superRefine((value, ctx) => {
    const problem = upstreamBaseUrlProblem(value);
    if (problem)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `upstreamBaseUrl ${problem}` });
  });

/** `POST /providers` (all fields) and `PUT /providers/:id` (same, `id` must match the path).
 *  `apiKeyEnv` optional (S7-A): omitted means "no env var" — the console key (if any) is this
 *  provider's only credential source. A full replace on `PUT` clears a previously-set `apiKeyEnv`
 *  when the field is left out, same as every other field here. R-23: a `PUT` whose
 *  `upstreamBaseUrl` differs from the provider's current one (case, default port and trailing
 *  slashes aside) also clears the provider's console key — it was entered for the old upstream. */
export const LlmProviderInputWireSchema = z
  .object({
    id: LlmProviderIdWireSchema,
    displayName: z.string().min(1).max(120).optional(),
    api: LlmProviderApiKindWireSchema,
    upstreamBaseUrl: LlmProviderUpstreamBaseUrlWireSchema,
    authHeader: LlmProviderAuthHeaderWireSchema,
    authScheme: z.literal('Bearer').nullable().optional(),
    apiKeyEnv: LlmProviderApiKeyEnvWireSchema.optional(),
    models: z.array(LlmProviderModelInputWireSchema).min(1).max(200),
    /** Legacy 1193; absent or `null` = the default line (a full replace, as every other field). */
    compactAtTokens: LlmCompactAtWireSchema.nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type LlmProviderInputWire = z.infer<typeof LlmProviderInputWireSchema>;

export const LlmProviderTestInputWireSchema = z
  .object({
    /** Defaults to the provider's first model. Must be one of the provider's models; no length
     *  cap of its own, since an operator's `llm-providers.yaml` sets none. */
    model: z
      .string()
      .min(1)
      .refine(
        (value) => !hasControlOrUnpairedSurrogate(value),
        'model must not contain control characters or unpaired surrogates',
      )
      .optional(),
  })
  .strict();
export type LlmProviderTestInputWire = z.infer<typeof LlmProviderTestInputWireSchema>;

/** Deliberately a char-code loop, not a `/[\x00-\x1f\x7f]/` regex (biome's
 *  `noControlCharactersInRegex` — same reasoning as `interfaces/explorer-contract/index.ts`'s
 *  `safeContentDispositionFilename`): avoids the lint without a suppression comment. C0 controls
 *  (0x00–0x1F: NUL, CR, LF, tab, …) plus DEL (0x7F) — the same "surely a mistake, not a real key"
 *  set a pasted-with-a-trailing-newline value would trip. */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True when every character of `value` is printable ASCII other than the space (0x21–0x7E) —
 *  the only characters a provider key is made of, and all an HTTP header carries as-is. A pasted
 *  full-width character or an inner space would otherwise be stored and then fail every call with
 *  a header error (STATUS leftover 138). Exported so the console checks the field the same way. */
export function isHeaderSafeProviderKey(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** S7-A: `PUT /providers/:id/secret` (set/replace) and `POST /providers/:id/secret` (alias, kept
 *  for the original design's route — plan §6/§12). `.trim()` runs during parsing so the stored
 *  value is exactly what the store persists; the control-character refine catches a pasted
 *  newline/tab a human would not otherwise notice. `DELETE /providers/:id/secret` (clear, falls
 *  back to `apiKeyEnv`) has no body. */
export const LLM_PROVIDER_SECRET_MAX_LENGTH = 4096;
export const LlmProviderSecretInputWireSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(LLM_PROVIDER_SECRET_MAX_LENGTH)
      .refine((value) => !hasControlCharacter(value), 'key must not contain control characters')
      .refine(isHeaderSafeProviderKey, 'key must be printable ASCII without spaces'),
  })
  .strict();
export type LlmProviderSecretInputWire = z.infer<typeof LlmProviderSecretInputWireSchema>;

/** `POST /model-discovery` — "从供应商获取模型": one `GET <upstreamBaseUrl>/v1/models` against the
 *  upstream the form describes, so the console can offer the provider's real model ids instead of
 *  making the administrator type them. Works before the provider exists (the create form) and for
 *  an existing one (the edit form). `id` is the provider id being created or edited — the audit
 *  correlation key, and for an existing provider whose upstream is unchanged, the id whose stored
 *  credential (console key, then `apiKeyEnv`) may be used when `key` is absent. The credential
 *  rules are the write path's own (R-23): `key` is the administrator's own input and goes only to
 *  the upstream named here; a stored console key only goes to the upstream it was entered for; an
 *  environment key only to an upstream the configured provider set already pairs it with. */
export const LlmProviderModelDiscoveryInputWireSchema = z
  .object({
    id: LlmProviderIdWireSchema,
    api: LlmProviderApiKindWireSchema,
    upstreamBaseUrl: LlmProviderUpstreamBaseUrlWireSchema,
    authHeader: LlmProviderAuthHeaderWireSchema,
    key: z
      .string()
      .trim()
      .min(1)
      .max(LLM_PROVIDER_SECRET_MAX_LENGTH)
      .refine((value) => !hasControlCharacter(value), 'key must not contain control characters')
      .refine(isHeaderSafeProviderKey, 'key must be printable ASCII without spaces')
      .optional(),
    apiKeyEnv: LlmProviderApiKeyEnvWireSchema.optional(),
  })
  .strict();
export type LlmProviderModelDiscoveryInputWire = z.infer<
  typeof LlmProviderModelDiscoveryInputWireSchema
>;

export const LlmProviderDiscoveredModelWireSchema = z
  .object({
    id: z.string().min(1).max(200),
    /** The upstream's own display name when it reports one (Anthropic's `display_name`). */
    displayName: z.string().max(120).nullable(),
    /** What the upstream's list says of the model's limits (legacy 1193); `null` = nothing. */
    contextWindowTokens: LlmModelContextWindowWireSchema.nullable(),
    outputLimitTokens: LlmModelOutputLimitWireSchema.nullable(),
  })
  .strict();
export type LlmProviderDiscoveredModelWire = z.infer<typeof LlmProviderDiscoveredModelWireSchema>;

/** Which credential the discovery call used: the administrator's typed key (`inline`), the
 *  provider's stored console key, or its environment key. Never the value. */
export const LlmProviderDiscoveryCredentialWireSchema = z.enum(['inline', 'console', 'env']);

export const LlmProviderModelDiscoveryResultWireSchema = z
  .object({
    models: z.array(LlmProviderDiscoveredModelWireSchema),
    credentialSource: LlmProviderDiscoveryCredentialWireSchema,
    /** `true` when the upstream listed more than the proxy returns (capped). */
    truncated: z.boolean(),
    latencyMs: z.number().int().nonnegative(),
  })
  .strict();
export type LlmProviderModelDiscoveryResultWire = z.infer<
  typeof LlmProviderModelDiscoveryResultWireSchema
>;

/** Most models one `POST /model-probe` checks — each costs two or three tiny upstream calls. */
export const LLM_PROVIDER_PROBE_MAX_MODELS = 6;

/** `POST /model-probe` — "验证所选模型": the provider test (a completion, then a tool call; llm-proxy
 *  provider-test.ts) run against each listed model, before or after the provider exists. Same
 *  upstream and credential fields and rules as `/model-discovery` (R-23, the bare-base rule); the
 *  models are the ones the administrator picked. Nothing is stored. */
export const LlmProviderModelProbeInputWireSchema = LlmProviderModelDiscoveryInputWireSchema.extend(
  {
    models: z
      .array(z.string().trim().pipe(LlmProviderModelIdInputWireSchema))
      .min(1)
      .max(LLM_PROVIDER_PROBE_MAX_MODELS),
  },
).strict();
export type LlmProviderModelProbeInputWire = z.infer<typeof LlmProviderModelProbeInputWireSchema>;

export const LlmProviderModelProbeOutcomeWireSchema = z
  .object({
    model: z.string(),
    completion: LlmProviderTestOutcomeWireSchema,
    toolCall: LlmProviderTestOutcomeWireSchema,
    latencyMs: z.number().int().nonnegative(),
    /** Sanitized like the provider test's own `error` (never a key, never a full body). */
    error: z.string().nullable(),
  })
  .strict();
export type LlmProviderModelProbeOutcomeWire = z.infer<
  typeof LlmProviderModelProbeOutcomeWireSchema
>;

export const LlmProviderModelProbeResultWireSchema = z
  .object({
    results: z.array(LlmProviderModelProbeOutcomeWireSchema),
    credentialSource: LlmProviderDiscoveryCredentialWireSchema,
  })
  .strict();
export type LlmProviderModelProbeResultWire = z.infer<typeof LlmProviderModelProbeResultWireSchema>;

export const DeleteLlmProviderResultWireSchema = z
  .object({
    id: LlmProviderIdWireSchema,
    deleted: z.literal(true),
    /** `true` when the deleted row was an override and the file entry is visible again. */
    restoredFileEntry: z.boolean(),
    /** P2 hotfix (post-v0.16.0 review): `true` when this delete also cleared a console key that
     *  had been set for this provider id (key-store.ts) — recreating the id later never silently
     *  reuses a stale key against a possibly different upstream. `false` when there was no console
     *  key to clear. */
    secretCleared: z.boolean(),
  })
  .strict();
export type DeleteLlmProviderResultWire = z.infer<typeof DeleteLlmProviderResultWireSchema>;

/** `issue_llm_admin_token` result — the browser presents `token` as `Authorization: Bearer` to
 *  `url` (same origin, caddy `/api/llm-admin/*`). `jti` is the audit correlation key (the
 *  kernel's `platform.llm_admin_token_issued` row and llm-proxy's audit lines both carry it). */
export const LlmAdminTokenWireSchema = z
  .object({
    token: z.string(),
    url: z.string(),
    jti: z.string(),
    expiresAt: z.string(),
  })
  .strict();
export type LlmAdminTokenWire = z.infer<typeof LlmAdminTokenWireSchema>;

/** llm-proxy admin error envelope — the same `{error: {code, message}}` shape its provider
 *  routes already answer with (packages/llm-proxy/src/proxy.ts `sendJson`). */
export const LlmAdminErrorWireSchema = z
  .object({
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
      })
      .strict(),
  })
  .strict();
export type LlmAdminErrorWire = z.infer<typeof LlmAdminErrorWireSchema>;
