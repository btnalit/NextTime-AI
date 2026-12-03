import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as auth from './auth.js';
import * as gateway from './index.js';

/**
 * application/gateway/api-key-shape.guard.test (pure, no DB) — legacy 906: a platform API key
 * minted before the `ntk_` prefix never authenticates. Only a key's hash is stored, so the
 * database cannot tell an old key from a new one; the key presented can. The one check is
 * auth.ts's `isPlatformApiKeyShape`, inside `lookupPrincipalByApiKey`, the only exported way from
 * a raw key to a Principal (the lookup by hash is not exported). What could bypass it is a new
 * place that hashes a raw key itself and looks the hash up, so every production call of
 * `hashApiKey` is pinned here with what it is for:
 *
 *  - auth.ts: `lookupPrincipalByApiKey` (after the shape check) and `authenticateHuman` (the hash
 *    of a key that already resolved, for the caller's `apiKeyHash`);
 *  - minting a key (`generateApiKey`'s output, always of the shape): the bootstrap CLI's
 *    `add-principal`, `create_principal` and `rotate_api_key`, a new workspace's owner;
 *  - the upgrade scrub's `liveApiKeys`, which hashes keys found in stored text of both formats to
 *    count the ones still issued — a comparison that resolves no caller.
 *
 * A new call changes this list in review, with what it is for.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const HASH_API_KEY_CALLERS: Readonly<Record<string, number>> = {
  'application/gateway/auth.ts': 2,
  'application/gateway/members-handlers.ts': 2,
  'application/platform/scrub-raw-secrets.ts': 1,
  'application/workspace/create.ts': 1,
  'cli/bootstrap.ts': 1,
};

/** A call of `hashApiKey`, not its declaration (`function hashApiKey(`). */
const HASH_API_KEY_CALL = /(?<!function )\bhashApiKey\(/g;

/** The calls in `text`'s code lines — a line of a doc or line comment names it, never calls it. */
function callsIn(text: string): number {
  return text
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
    .reduce((count, line) => count + (line.match(HASH_API_KEY_CALL)?.length ?? 0), 0);
}

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return productionFiles(full);
    return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [full] : [];
  });
}

describe('legacy 906: a raw API key reaches a Principal only through the shape check', () => {
  it('every production call of hashApiKey is one of the pinned ones', () => {
    const calls: Record<string, number> = {};
    for (const full of productionFiles(SRC)) {
      const count = callsIn(readFileSync(full, 'utf8'));
      if (count > 0) calls[path.relative(SRC, full).split(path.sep).join('/')] = count;
    }
    expect(calls).toEqual(HASH_API_KEY_CALLERS);
  });

  it('the gateway exports no lookup by hash', () => {
    expect(Object.keys(gateway)).toContain('lookupPrincipalByApiKey');
    expect(Object.keys(gateway)).not.toContain('lookupPrincipalByApiKeyHash');
    expect(Object.keys(auth)).not.toContain('lookupPrincipalByApiKeyHash');
  });
});
