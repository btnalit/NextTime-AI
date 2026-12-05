import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as shared from '@nexttime/shared';
import { PLATFORM_SOURCE_KINDS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';

/**
 * substrate/epistemic/platform-source-kinds.guard.test (pure, no DB): the platform finds its own
 * Sources again by kind and a name or metadata it chose (a gate's id, a WorkerRun's id, a file's
 * id), so a caller's Source of that kind registered first would stand in for it — the credentials
 * review of #1732 found exactly that for `gatekeeper`. `register_source` refuses every kind in
 * `PLATFORM_SOURCE_KINDS` and `submit_observations` refuses a Source of one; this guard keeps that
 * list complete:
 *
 *  1. Every registration the kernel makes itself (`registerSource` / `registerPrivateSource`)
 *     names its kind by one of `@nexttime/shared`'s `*_SOURCE_KIND` constants, and each such
 *     constant is in `PLATFORM_SOURCE_KINDS`. The one exception is `register_source`'s own
 *     handler, which registers the caller's kind after refusing the platform's.
 *  2. Every kind in the list is one the kernel registers (the list carries no stale kind).
 *  3. Nothing but `substrate/epistemic/sources.ts` writes a Source row with its own SQL.
 *
 * A new kind the platform registers for itself is added to `PLATFORM_SOURCE_KINDS`
 * (packages/shared/src/source-kinds.ts) with a constant of its own.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Where the Source rows are written: the two functions themselves. */
const SOURCES_MODULE = 'substrate/epistemic/sources.ts';
/** `register_source`'s handler: the caller's kind, after `isPlatformSourceKind` refused theirs. */
const CALLER_KIND_REGISTRATION = {
  file: 'application/gateway/ingest-handlers.ts',
  kind: 'params.kind',
};

const REGISTER_CALL = /\b(?:registerSource|registerPrivateSource)\(/g;
const KIND_PROPERTY = /\bkind:\s*([A-Za-z_][A-Za-z0-9_.]*)/;

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return productionFiles(full);
    return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [full] : [];
  });
}

function importsFromShared(text: string, name: string): boolean {
  return new RegExp(
    `import\\s*(?:type\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'@nexttime/shared'`,
  ).test(text);
}

interface Registration {
  readonly file: string;
  readonly kind: string | undefined;
}

describe("the platform's own Source kinds are all reserved (credentials review of #1732)", () => {
  const files = productionFiles(SRC).map((full) => ({
    relative: path.relative(SRC, full).split(path.sep).join('/'),
    text: readFileSync(full, 'utf8'),
  }));

  const registrations: Registration[] = files
    .filter((file) => file.relative !== SOURCES_MODULE)
    .flatMap((file) =>
      [...file.text.matchAll(REGISTER_CALL)].map((match) => {
        // The call's arguments up to the end of its object literal: `kind` is a direct property.
        const call = file.text.slice(match.index, file.text.indexOf('});', match.index));
        return { file: file.relative, kind: KIND_PROPERTY.exec(call)?.[1] };
      }),
    );

  it('finds the registrations it guards (a rename of the two functions would empty this list)', () => {
    expect(registrations.length).toBeGreaterThanOrEqual(6);
  });

  it("every registration but register_source's names a shared *_SOURCE_KIND constant in PLATFORM_SOURCE_KINDS", () => {
    const sharedValues = shared as unknown as Record<string, unknown>;
    const problems: string[] = [];
    for (const registration of registrations) {
      if (
        registration.file === CALLER_KIND_REGISTRATION.file &&
        registration.kind === CALLER_KIND_REGISTRATION.kind
      ) {
        continue;
      }
      const name = registration.kind;
      if (name === undefined || !/^[A-Z_]+_SOURCE_KIND$/.test(name)) {
        problems.push(
          `${registration.file}: kind ${name ?? '(none found)'} is not a *_SOURCE_KIND constant`,
        );
        continue;
      }
      const text = files.find((file) => file.relative === registration.file)?.text ?? '';
      if (!importsFromShared(text, name)) {
        problems.push(`${registration.file}: ${name} is not imported from @nexttime/shared`);
        continue;
      }
      const value = sharedValues[name];
      if (
        typeof value !== 'string' ||
        !(PLATFORM_SOURCE_KINDS as readonly string[]).includes(value)
      ) {
        problems.push(
          `${registration.file}: ${name} (${String(value)}) is not in PLATFORM_SOURCE_KINDS`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it('register_source registers the caller’s kind in exactly one place, its own handler', () => {
    const callerKinds = registrations.filter(
      (registration) => !/^[A-Z_]+_SOURCE_KIND$/.test(registration.kind ?? ''),
    );
    expect(callerKinds).toEqual([CALLER_KIND_REGISTRATION]);
  });

  it('every kind in PLATFORM_SOURCE_KINDS is one the kernel registers', () => {
    const sharedValues = shared as unknown as Record<string, unknown>;
    const registered = new Set(
      registrations
        .map((registration) => (registration.kind ? sharedValues[registration.kind] : undefined))
        .filter((value): value is string => typeof value === 'string'),
    );
    expect([...PLATFORM_SOURCE_KINDS].filter((kind) => !registered.has(kind))).toEqual([]);
  });

  it('no file but substrate/epistemic/sources.ts inserts a Source row itself', () => {
    const writers = files
      .filter((file) => /\binsert\s+into\s+sources\b/i.test(file.text))
      .map((file) => file.relative);
    expect(writers).toEqual([SOURCES_MODULE]);
  });
});
