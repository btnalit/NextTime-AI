import { readFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type StopRuntime, stopRuntime } from './runtime-stop.js';

interface PlatformProvider {
  readonly baseUrl?: string;
  readonly api?: string;
}

/** What the platform's `models.json` (worker-supervisor's read-only mount) gives for a provider: its
 *  llm-proxy route and the protocol spoken there (`packages/llm-proxy/src/gen-models-json.ts`, one
 *  `baseUrl` and one `api` per provider). */
function platformProvider(modelsFile: string, provider: string): PlatformProvider | undefined {
  const { providers } = JSON.parse(readFileSync(modelsFile, 'utf8')) as {
    providers: Record<string, PlatformProvider>;
  };
  return Object.hasOwn(providers, provider) ? providers[provider] : undefined;
}

/** Where pi is about to send the current model's request: the model's own address, unless the
 *  provider's login replaces it (`dist/core/model-runtime.js` `prepareRequest`). */
async function requestAddress(ctx: ExtensionContext): Promise<string | undefined> {
  const { model, modelRegistry } = ctx;
  if (!model) return undefined;
  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  return auth.ok ? (auth.baseUrl ?? model.baseUrl) : undefined;
}

/**
 * Every model request of an agent container goes to the platform's llm-proxy: that is where the
 * provider key, the model allowlist, the budget and the usage record are. Before each request — a
 * Turn's, a retry, a compaction — this compares its address with the one the platform's read-only
 * `models.json` gives (`NEXTTIME_PI_MODELS`) and stops the runtime when it is anything else, or
 * cannot be told. The `api` has to be the platform's too: it picks the client in pi that sends the
 * request, and only the platform's own kinds are known to send it to that address.
 *
 * This is hardening inside the container; the boundary stays llm-proxy, egress-proxy and source
 * binding. Only in an agent container, where `entrypoint.sh` sets the variable.
 */
export function stopOnOtherModelAddress(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  stop: StopRuntime = stopRuntime,
): void {
  const modelsFile = env.NEXTTIME_PI_MODELS;
  if (!modelsFile) return;
  pi.on('before_provider_headers', async (_event, ctx) => {
    let reason = 'unverifiable';
    try {
      const address = await requestAddress(ctx);
      if (address !== undefined && ctx.model) {
        const platform = platformProvider(modelsFile, ctx.model.provider);
        if (address === platform?.baseUrl && ctx.model.api === platform.api) return;
        reason = 'not_the_platform_address';
      }
    } catch {
      // Not verified is not allowed: stop below.
    }
    stop('model_address', reason);
  });
}
