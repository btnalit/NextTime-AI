import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type EffectiveModelLimits,
  LlmCompactAtWireSchema,
  LlmModelContextWindowWireSchema,
  LlmModelOutputLimitWireSchema,
  type ModelLimits,
  effectiveModelLimits,
} from '@nexttime/shared';
import { z } from 'zod';
import { writeFileAtomic } from './atomic-file.js';
import { Mutex } from './mutex.js';
import { ProviderStoreError } from './provider-store.js';
import { upstreamKey } from './upstream-key.js';

/**
 * model-limits: how much of a conversation each model takes, how long one answer may be, and where
 * a conversation with a provider's models is compacted (legacy 1193). Before this, `models.json`
 * said none of it, so pi took every model for a 128K one and compacted at about 111K.
 *
 * Per provider id the file keeps two lists apart, so neither ever overwrites the other:
 *   - `set`: what an administrator typed (the provider form), with the provider's compaction line;
 *   - `reported`: what the provider's own model list said when it was last read (admin-api.ts
 *     `readLimits`), replaced whole by the next answer.
 * What is in effect is worked out on reading (`effectiveModelLimits`, @nexttime/shared): set, else
 * reported, else the default.
 *
 * An entry is for one upstream (`upstream-key.ts`): the same model id at another address is another
 * model, so an entry for an upstream the provider no longer uses reads as empty.
 *
 * Why its own file, next to keys.json, and not fields of providers.json: that schema is
 * `.strict()`, so an older llm-proxy would refuse to start on a store with a new field, and a
 * rollback must not depend on it (tested-keys.ts, the same reasoning). An older version ignores
 * this file. It also covers a provider that exists only in the operator's yaml.
 *
 * A missing file is an empty one. An unreadable or invalid file is logged and read as empty — every
 * model falls back to the default limits, which work — rather than failing startup.
 */

export const MODEL_LIMITS_VERSION = 1;
export const MODEL_LIMITS_FILE_NAME = 'model-limits.json';

const LimitsSchema = z
  .object({
    id: z.string().min(1),
    context_window_tokens: LlmModelContextWindowWireSchema.optional(),
    output_limit_tokens: LlmModelOutputLimitWireSchema.optional(),
  })
  .strict();
type StoredLimits = z.infer<typeof LimitsSchema>;

const ProviderLimitsSchema = z
  .object({
    upstream: z.string(),
    compact_at_tokens: LlmCompactAtWireSchema.optional(),
    set: z.array(LimitsSchema),
    reported: z.array(LimitsSchema),
  })
  .strict();
type StoredProviderLimits = z.infer<typeof ProviderLimitsSchema>;

const ModelLimitsFileSchema = z
  .object({
    version: z.literal(MODEL_LIMITS_VERSION),
    providers: z.record(z.string(), ProviderLimitsSchema),
  })
  .strict();
type ModelLimitsFile = z.infer<typeof ModelLimitsFileSchema>;

const NUMBER_FIELDS: readonly unknown[] = [
  ...Object.keys(LimitsSchema.shape).filter((field) => field !== 'id'),
  'compact_at_tokens',
];

/** Takes the numbers `issues` are about out of `json`, the parsed file, and says which they were. */
function takeOutNumbers(json: unknown, issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.flatMap(({ path }) => {
    const field = path.at(-1);
    if (field === undefined || !NUMBER_FIELDS.includes(field)) return [];
    let holder = json as Record<PropertyKey, unknown>;
    for (const key of path.slice(0, -1)) holder = holder[key] as Record<PropertyKey, unknown>;
    delete holder[field];
    const [, provider, list] = path;
    return [[provider, list === field ? [] : [list, holder.id], field].flat().join(' ')];
  });
}

/** Where the file goes: next to the provider store, in the same read-write state directory. */
export function modelLimitsFile(providerStoreFile: string): string {
  return join(dirname(providerStoreFile), MODEL_LIMITS_FILE_NAME);
}

/** What is known of one provider's models at its current upstream, per source. */
export interface ProviderLimits {
  /** The administrator's compaction line; `undefined` = the default. */
  readonly compactAtTokens?: number;
  readonly set: ReadonlyMap<string, ModelLimits>;
  readonly reported: ReadonlyMap<string, ModelLimits>;
}

/** The administrator's side of it, as the provider form has it. */
export type ConfiguredLimits = Pick<ProviderLimits, 'compactAtTokens' | 'set'>;

export const NO_PROVIDER_LIMITS: ProviderLimits = { set: new Map(), reported: new Map() };

/** What applies to one of the provider's models, and why. */
export function modelLimitsInEffect(
  modelId: string,
  limits: ProviderLimits = NO_PROVIDER_LIMITS,
): EffectiveModelLimits {
  return effectiveModelLimits(
    limits.set.get(modelId),
    limits.reported.get(modelId),
    limits.compactAtTokens,
  );
}

function fromStored(entries: readonly StoredLimits[]): ReadonlyMap<string, ModelLimits> {
  return new Map(
    entries.map((entry) => [
      entry.id,
      {
        ...(entry.context_window_tokens !== undefined
          ? { contextWindowTokens: entry.context_window_tokens }
          : {}),
        ...(entry.output_limit_tokens !== undefined
          ? { outputLimitTokens: entry.output_limit_tokens }
          : {}),
      },
    ]),
  );
}

/** The entries that say something, sorted by id: the same limits always make the same file. */
function toStored(limits: ReadonlyMap<string, ModelLimits>): StoredLimits[] {
  return [...limits]
    .filter(
      ([, value]) =>
        value.contextWindowTokens !== undefined || value.outputLimitTokens !== undefined,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, value]) => ({
      id,
      ...(value.contextWindowTokens !== undefined
        ? { context_window_tokens: value.contextWindowTokens }
        : {}),
      ...(value.outputLimitTokens !== undefined
        ? { output_limit_tokens: value.outputLimitTokens }
        : {}),
    }));
}

export class ModelLimitsStore {
  private readonly filePath: string;
  private readonly log: (line: string) => void;
  private state: ModelLimitsFile = emptyFile();
  private readonly mutex = new Mutex();

  constructor(filePath: string, log: (line: string) => void = (line) => console.log(line)) {
    this.filePath = filePath;
    this.log = log;
  }

  async load(): Promise<void> {
    this.state = emptyFile();
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') this.warnUnread(code ?? 'unreadable');
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.warnUnread('invalid_json');
      return;
    }
    let parsed = ModelLimitsFileSchema.safeParse(json);
    if (!parsed.success) {
      const numbers = takeOutNumbers(json, parsed.error.issues);
      if (numbers.length > 0) this.warnNumbers(numbers);
      parsed = ModelLimitsFileSchema.safeParse(json);
    }
    if (!parsed.success) {
      this.warnUnread('invalid_shape');
      return;
    }
    this.state = parsed.data;
  }

  /** What is known of provider `id`'s models at `upstreamBaseUrl`. */
  get(id: string, upstreamBaseUrl: string): ProviderLimits {
    const entry = this.entry(id, upstreamKey(upstreamBaseUrl));
    if (!entry) return NO_PROVIDER_LIMITS;
    return {
      ...(entry.compact_at_tokens !== undefined
        ? { compactAtTokens: entry.compact_at_tokens }
        : {}),
      set: fromStored(entry.set),
      reported: fromStored(entry.reported),
    };
  }

  /** The administrator's side, whole (the provider form is a full replace). What the provider
   *  reported stays, unless this is another upstream. Throws when the file cannot be written; the
   *  previous values then stay in effect. */
  async configure(id: string, upstreamBaseUrl: string, limits: ConfiguredLimits): Promise<void> {
    const upstream = upstreamKey(upstreamBaseUrl);
    await this.mutex.runExclusive(async () => {
      await this.write(id, {
        upstream,
        ...(limits.compactAtTokens !== undefined
          ? { compact_at_tokens: limits.compactAtTokens }
          : {}),
        set: toStored(limits.set),
        reported: this.entry(id, upstream)?.reported ?? [],
      });
    });
  }

  /** What the provider's model list said, whole. Returns whether it differs from what was known
   *  (nothing is written when it does not). An answer that comes in while the provider is being
   *  given another upstream does not touch what the administrator set for that one. Throws like
   *  `configure`. */
  async report(
    id: string,
    upstreamBaseUrl: string,
    reported: ReadonlyMap<string, ModelLimits>,
  ): Promise<boolean> {
    const upstream = upstreamKey(upstreamBaseUrl);
    return this.mutex.runExclusive(async () => {
      const entry = this.entry(id, upstream);
      if (!entry && this.setsSomething(id)) return false;
      const next = toStored(reported);
      if (JSON.stringify(next) === JSON.stringify(entry?.reported ?? [])) return false;
      await this.write(id, { ...(entry ?? { upstream, set: [] }), reported: next });
      return true;
    });
  }

  /** Forgets the provider: deleted, or back to the operator's yaml entry. */
  async remove(id: string): Promise<void> {
    await this.mutex.runExclusive(async () => {
      if (Object.hasOwn(this.state.providers, id)) await this.write(id, undefined);
    });
  }

  private setsSomething(id: string): boolean {
    const entry = Object.hasOwn(this.state.providers, id) ? this.state.providers[id] : undefined;
    return entry !== undefined && (entry.compact_at_tokens !== undefined || entry.set.length > 0);
  }

  private entry(id: string, upstream: string): StoredProviderLimits | undefined {
    const entry = Object.hasOwn(this.state.providers, id) ? this.state.providers[id] : undefined;
    return entry?.upstream === upstream ? entry : undefined;
  }

  /** An entry that says nothing is left out. The state in memory changes only once the file has. */
  private async write(id: string, entry: StoredProviderLimits | undefined): Promise<void> {
    const { [id]: _previous, ...others } = this.state.providers;
    const says =
      entry !== undefined &&
      (entry.compact_at_tokens !== undefined || entry.set.length > 0 || entry.reported.length > 0);
    const next: ModelLimitsFile = {
      version: MODEL_LIMITS_VERSION,
      providers: says ? { ...others, [id]: entry } : others,
    };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    try {
      await writeFileAtomic(this.filePath, `${JSON.stringify(next, null, 2)}\n`, 0o644);
    } catch (err) {
      throw new ProviderStoreError(
        'unwritable',
        `the model limits file "${this.filePath}" could not be written`,
        { cause: err },
      );
    }
    this.state = next;
  }

  /** Their range can have been another one when they were written. The rest of the file, other
   *  providers' limits included, still holds. */
  private warnNumbers(numbers: readonly string[]): void {
    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'llm-proxy: model-limits.json has numbers out of the range this version takes — they read as not set',
        file: this.filePath,
        numbers,
      }),
    );
  }

  /** `reason` is an errno code or a fixed word. */
  private warnUnread(reason: string): void {
    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'llm-proxy: model-limits.json could not be read — every model has the default context window, output limit and compaction line until the providers are saved or tested again',
        file: this.filePath,
        reason,
      }),
    );
  }
}

function emptyFile(): ModelLimitsFile {
  return { version: MODEL_LIMITS_VERSION, providers: {} };
}
