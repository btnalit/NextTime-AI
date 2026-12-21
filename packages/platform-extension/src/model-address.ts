import { readFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type StopRuntime, stopRuntime } from './runtime-stop.js';

/** Where the platform's `models.json` (worker-supervisor's read-only mount) says a provider is:
 *  its llm-proxy route (`packages/llm-proxy/src/gen-models-json.ts`, one `baseUrl` per provider). */
function platformAddress(modelsFile: string, provider: string): string | undefined {
  const { providers } = JSON.parse(readFileSync(modelsFile, 'utf8')) as {
    providers: Record<string, { baseUrl?: string }>;
  };
  return Object.hasOwn(providers, provider) ? providers[provider]?.baseUrl : undefined;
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
 * provider key, the model allowlist, the budget and the usage record are. pi takes the address from
 * its config directory, which has to stay writable (`pi-agent-dir.ts`), so before each request —
 * a Turn's, a retry, a compaction — this compares it with the platform's own read-only copy
 * (`NEXTTIME_PI_MODELS`) and stops the runtime when it is anything else, or cannot be told.
 *
 * This is hardening inside the container, not a boundary: the agent's tools run as the same user as
 * pi. Only in an agent container, where `entrypoint.sh` sets the variable.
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
        if (address === platformAddress(modelsFile, ctx.model.provider)) return;
        reason = 'not_the_platform_address';
      }
    } catch {
      // Not verified is not allowed: stop below.
    }
    stop('model_address', reason);
  });
}
