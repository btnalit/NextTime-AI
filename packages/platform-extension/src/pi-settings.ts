import { readFileSync, writeFileSync } from 'node:fs';

/**
 * pi's settings inside an agent container: the image's own (`deploy/worker-runtime/pi-settings*.json`)
 * and, for each model of the mounted `models.json`, where its conversations are compacted (legacy
 * 1193).
 *
 * llm-proxy works that line out (`@nexttime/shared` model-limits.ts) and writes it to `models.json` as
 * `compactAtTokens`, which pi ignores there. pi's own per-model setting is
 * `compaction.modelOverrides["<provider>/<model>"]`: it compacts above `contextWindow` less
 * `reserveTokens`, and keeps the latest `keepRecentTokens` as they are.
 *
 * `entrypoint.sh` runs this through `write-pi-settings.ts` before pi starts, and `pi-agent-dir.ts`
 * runs it again whenever pi replaces its session. Node's own modules only: every container start
 * waits for it, and loading `@nexttime/shared` takes half a second.
 */

/** pi's default `keepRecentTokens`. */
const KEEP_RECENT_TOKENS = 20_000;

interface CompactionOverride {
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isTokens(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** The compaction settings `models.json` asks for, by `<provider>/<model>`. A model without a line,
 *  or with one pi could not use (it refuses to run on an invalid setting), is left to pi's defaults;
 *  so is every model of a file that cannot be parsed. */
export function compactionOverrides(modelsJson: string): Record<string, CompactionOverride> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(modelsJson);
  } catch {
    return {};
  }
  const overrides: Record<string, CompactionOverride> = {};
  for (const [provider, config] of Object.entries(recordOf(recordOf(parsed).providers))) {
    const { models } = recordOf(config);
    for (const model of Array.isArray(models) ? models : []) {
      const { id, contextWindow, compactAtTokens } = recordOf(model);
      if (typeof id !== 'string' || !isTokens(contextWindow) || !isTokens(compactAtTokens))
        continue;
      if (compactAtTokens >= contextWindow) continue;
      overrides[`${provider}/${id}`] = {
        reserveTokens: contextWindow - compactAtTokens,
        // What stays has to leave room under the line, or the next call compacts again.
        keepRecentTokens: Math.min(KEEP_RECENT_TOKENS, Math.floor(compactAtTokens / 3)),
      };
    }
  }
  return overrides;
}

/** What `models.json` holds; nothing when it cannot be read. pi reads the same file next, and is the
 *  one to say what is wrong with it. */
function readModels(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** Writes pi's `settings.json` to `target`; returns how many models have a compaction line of their
 *  own. With none, the file is the image's, byte for byte. */
export function writePiSettings(
  imageSettingsPath: string,
  modelsPath: string,
  target: string,
): number {
  const image = readFileSync(imageSettingsPath, 'utf8');
  const overrides = compactionOverrides(readModels(modelsPath));
  const count = Object.keys(overrides).length;
  if (count === 0) {
    writeFileSync(target, image);
    return 0;
  }
  const settings = recordOf(JSON.parse(image));
  const compaction = { ...recordOf(settings.compaction), modelOverrides: overrides };
  writeFileSync(target, `${JSON.stringify({ ...settings, compaction }, null, 2)}\n`);
  return count;
}
