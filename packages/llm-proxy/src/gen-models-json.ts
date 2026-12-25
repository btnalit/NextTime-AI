import { writeFileAtomic } from './atomic-file.js';
import type { ProviderCatalog } from './catalog.js';
import { isRoutable } from './catalog.js';
import { DEFAULT_LLM_PROXY_PORT, loadProvidersFile } from './config.js';
import type { LlmProvidersFile, ModelCost, ProviderConfig } from './config.js';
import { type ProviderLimits, modelLimitsInEffect } from './model-limits.js';

/**
 * gen-models-json: derives pi's `models.json` (design doc §7.7 "同一份配置生成内核路由表与
 * models.json"; docs/development-tasks.md S1.7) from the same `llm-providers.yaml` this proxy
 * itself reads — one schema, no second copy to drift. `scripts/gen-models-json.ts` is the thin
 * CLI entry point (`make gen-models`); the actual logic lives here so it's typechecked and unit-
 * tested as part of this package (see gen-models-json.test.ts).
 *
 * Verified against pi 0.84.4's own `models.json` schema and resolution logic before writing this
 * (paths relative to the pi checkout, cited per detail below). Re-verified for the 0.87.1 upgrade
 * against the published package's `dist/core/{model-config,resolve-config-value,provider-
 * composer}.js`: every field emitted here (`baseUrl`/`apiKey`/`api`/`models[].{id,name,cost}`) is
 * unchanged; 0.85–0.87 only added optional fields (`inputLimits`, `promptCache`, new `compat`
 * keys) and dropped `compat` keys this generator never writes. Legacy 1012 adds `input` and
 * `inputLimits.images.resize` for a model that takes images, read against pi 1.1.0's
 * `docs/models.md` and `dist/core/model-config.js` (`ModelDefinitionSchema`) and
 * `provider-composer.js` (`input: definition.input ?? ["text"]`). Leaving `promptCache` unset also
 * keeps 0.86's prompt-cache warming inert for platform models (`modelFromJson` copies it only from
 * the definition; no lifetime -> no warm requests). Re-verified for the pi 1.11.0 upgrade
 * (docs/runbooks/pi-upgrade.md §2.7): every new field is optional, and pi's settings in the image
 * turn warming off as well:
 *
 *   - Shape (`packages/coding-agent/src/core/model-config.ts` `ProviderConfigSchema`/
 *     `ModelDefinitionSchema`/`ModelsConfigSchema`): `{ providers: { <id>: { baseUrl?, apiKey?,
 *     api?, models: [{ id, cost?, ... }] } } }`. `cost`'s own shape
 *     (`ModelCostSchema`/`ModelCostRatesSchema`) is exactly `config.ts`'s `ModelCostSchema` here —
 *     copied straight through, unmodified.
 *   - `api` kind literals (`packages/ai/src/models.ts`, e.g. the `hasApi(model,
 *     "anthropic-messages")` doc example): `"openai-completions"` / `"openai-responses"` /
 *     `"anthropic-messages"` — the exact three strings `config.ts`'s `ProviderApiKind` already
 *     uses, so `provider.api` is passed straight through as pi's `api` field.
 *   - `apiKey` may name an environment variable via `$VAR`/`${VAR}` template syntax
 *     (`packages/coding-agent/src/core/resolve-config-value.ts` `resolveConfigValue`/
 *     `parseConfigValueTemplate`) — resolved from the *container's own* env at call time
 *     (`resolveEnvConfigValue`: `env?.[name] || process.env[name]`). So `apiKey: "$CAPABILITY_HANDLE"`
 *     resolves inside the entry/Worker container to its own `CAPABILITY_HANDLE` env var (design
 *     doc §7.2/§7.3: every agent container's env includes exactly that var) — never a literal key.
 *   - `baseUrl` composition (`packages/coding-agent/src/core/provider-composer.ts`, and the
 *     official SDKs it wraps — `packages/ai/src/api/{openai-completions,openai-responses,
 *     anthropic-messages}.ts`, each constructing `new OpenAI({baseURL: model.baseUrl})` /
 *     `new Anthropic({baseURL: model.baseUrl})`): the `openai` SDK's `baseURL` must already end
 *     in `/v1` (it appends `/chat/completions` or `/responses`); `@anthropic-ai/sdk`'s must
 *     **not** (it appends `/v1/messages` itself) — see config.ts's own doc comment on
 *     `upstream_base_url` for the matching inbound-side rule this mirrors.
 */

/**
 * Legacy 1012 (C-005 AT3): how pi encodes an image for a model that takes images, before it keeps
 * it in the conversation (pi 1.1.0 `docs/models.md` "Describe model input and caching":
 * `inputLimits.images.resize`, `maxBytes` counting the base64 text). pi sends every earlier image of
 * a chat again with each request, and this proxy reads a request body whole up to
 * `MAX_REQUEST_BODY_BYTES` (10 MiB unless set), so pi's own default (4.5 MiB) would put two images
 * past it. 1568 pixels on the long side is where the common vision APIs scale an image down to
 * anyway.
 */
export const VISION_IMAGE_RESIZE = {
  maxWidth: 1568,
  maxHeight: 1568,
  maxBytes: 1024 * 1024,
} as const;

export interface PiModelDefinition {
  readonly id: string;
  /** pi's own optional display name (`ModelDefinitionSchema.name`, pi 0.84.4 model-config.ts;
   *  unchanged in 0.87.1) —
   *  S6-B writes the console's per-model display name here; absent when none was set. */
  readonly name?: string;
  readonly cost?: ModelCost;
  /** Legacy 1012: pi's `input` (pi 1.1.0 `ModelDefinitionSchema.input`, `["text"]` when absent) —
   *  written only for a model its administrator marked as taking images (`vision`), with
   *  {@link VISION_IMAGE_RESIZE} as its `inputLimits`. */
  readonly input?: readonly ['text', 'image'];
  readonly inputLimits?: { readonly images: { readonly resize: typeof VISION_IMAGE_RESIZE } };
  /** Legacy 1193: pi's own two fields (`model-limits.ts` says where the values come from). pi asks
   *  for at most `maxTokens` in one answer, and compacts by `contextWindow`. */
  readonly contextWindow: number;
  readonly maxTokens: number;
  /** Not one of pi's (it ignores what it does not know): where the platform compacts a conversation
   *  with this model. The container turns it into pi's settings when it starts (platform-extension
   *  `pi-settings.ts`), because pi has no such field per model. */
  readonly compactAtTokens: number;
}

export interface PiProviderConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly api: string;
  readonly models: readonly PiModelDefinition[];
}

export interface PiModelsJson {
  readonly providers: Record<string, PiProviderConfig>;
}

export interface BuildModelsJsonOptions {
  /** Compose service name the agent containers reach this proxy at. Default `'llm-proxy'`
   *  (design doc §10.2's own service name — never a host address, since only compose DNS
   *  resolves it). */
  readonly llmProxyHost?: string;
  /** Must match the running proxy's actual `LLM_PROXY_PORT` (config.ts) — defaults to the same
   *  `DEFAULT_LLM_PROXY_PORT` constant that default resolves to, so the two can never drift
   *  unless both are overridden independently. */
  readonly llmProxyPort?: number;
  /** Name of the in-container env var `apiKey` resolves from (S1.7 task brief: "apiKey 解析到容器的
   *  CAPABILITY_HANDLE env"). Default `'CAPABILITY_HANDLE'` — the exact name every entry/Worker
   *  container's env carries it under (docs/development-tasks.md S1.5/S2.8/S2.9). */
  readonly capabilityHandleEnvVar?: string;
}

/**
 * Pure transform, no I/O — unit-tested directly (gen-models-json.test.ts) against
 * `config/llm-providers.example.yaml`. `upstream_base_url`/`api_key_env`/`auth` are deliberately
 * **not** copied into `models.json` — those describe how this proxy reaches the *real* provider,
 * which an agent container must never see (I9); the container only ever talks to this proxy.
 */
export function buildModelsJson(
  providersFile: LlmProvidersFile,
  options: BuildModelsJsonOptions = {},
): PiModelsJson {
  return buildModelsJsonFromEntries(
    Object.entries(providersFile.providers).map(([name, config]) => ({ name, config })),
    options,
  );
}

export interface ModelsJsonEntry {
  readonly name: string;
  readonly config: ProviderConfig;
  /** Absent: every model has the default limits. */
  readonly limits?: ProviderLimits;
}

/** S6-B: the same transform over an explicit provider list — what `ProviderCatalog` feeds it
 *  (`buildModelsJsonFromCatalog`): file + store merged, *enabled* providers only, so a provider
 *  the administrator disabled disappears from pi's picker and from the kernel's projection the
 *  moment `models.json` is rewritten, matching proxy.ts's own 404 for it. */
export function buildModelsJsonFromEntries(
  entries: readonly ModelsJsonEntry[],
  options: BuildModelsJsonOptions = {},
): PiModelsJson {
  const host = options.llmProxyHost ?? 'llm-proxy';
  const port = options.llmProxyPort ?? DEFAULT_LLM_PROXY_PORT;
  const capabilityHandleEnvVar = options.capabilityHandleEnvVar ?? 'CAPABILITY_HANDLE';

  const providers: Record<string, PiProviderConfig> = {};
  for (const { name, config: provider, limits } of entries) {
    // See this module's own doc comment for why the two api-kind families need different
    // baseUrl shapes here.
    const baseUrl =
      provider.api === 'anthropic-messages'
        ? `http://${host}:${port}/${name}`
        : `http://${host}:${port}/${name}/v1`;

    providers[name] = {
      baseUrl,
      apiKey: `$${capabilityHandleEnvVar}`,
      api: provider.api,
      models: provider.models.map((model) => {
        const { contextWindow, outputLimit, effectiveCompactAtTokens } = modelLimitsInEffect(
          model.id,
          limits,
        );
        return {
          id: model.id,
          ...(model.display_name ? { name: model.display_name } : {}),
          ...(model.cost ? { cost: model.cost } : {}),
          ...(model.vision === true
            ? {
                input: ['text', 'image'] as const,
                inputLimits: { images: { resize: VISION_IMAGE_RESIZE } },
              }
            : {}),
          contextWindow: contextWindow.tokens,
          maxTokens: outputLimit.tokens,
          compactAtTokens: effectiveCompactAtTokens,
        };
      }),
    };
  }

  return { providers };
}

export function buildModelsJsonFromCatalog(
  catalog: ProviderCatalog,
  options: BuildModelsJsonOptions = {},
): PiModelsJson {
  return buildModelsJsonFromEntries(
    catalog
      .resolve()
      .filter(isRoutable)
      .map((provider) => ({
        name: provider.id,
        config: provider.config,
        limits: catalog.limitsOf(provider),
      })),
    options,
  );
}

export function serializeModelsJson(modelsJson: PiModelsJson): string {
  return `${JSON.stringify(modelsJson, null, 2)}\n`;
}

/**
 * S6-B: writes `models.json` atomically (`atomic-file.ts`: random temp file, fsync, `rename`), the
 * guarantee the Makefile's `gen-models` target gives with its own `.tmp` + `mv` (its comment:
 * "readers only ever see the old complete file or the new complete file, never a partial one").
 * The kernel re-reads this file on every `list_models` / `list_platform_models` call and
 * worker-supervisor bind-mounts it into every container it spawns, so a torn write would be
 * visible immediately. The temp file is removed on any failure so a failed rewrite leaves no
 * debris for `make gen-models` to trip over.
 */
export async function writeModelsJsonAtomic(
  outFile: string,
  modelsJson: PiModelsJson,
): Promise<void> {
  await writeFileAtomic(outFile, serializeModelsJson(modelsJson), 0o644);
}

export interface GenerateModelsJsonOptions extends BuildModelsJsonOptions {
  readonly providersFile: string;
  readonly outFile: string;
}

/** Reads+validates `providersFile`, derives `models.json`, and writes it to `outFile` (pretty-
 *  printed, trailing newline). Returns the written document. */
export async function generateModelsJson(
  options: GenerateModelsJsonOptions,
): Promise<PiModelsJson> {
  const providersFile = await loadProvidersFile(options.providersFile);
  const modelsJson = buildModelsJson(providersFile, options);
  await writeModelsJsonAtomic(options.outFile, modelsJson);
  return modelsJson;
}
