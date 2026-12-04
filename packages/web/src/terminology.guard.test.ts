import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * terminology.guard (legacy 1023, design review on #1671): one concept, one word, in every
 * console string. Auto-approval keys on an action's impact level (`blast_radius`), which every
 * approval chip, filter and policy row calls 「低 / 中 / 高影响」; the auto-approve switches said
 * 「低风险」 for the same `low`, so the switch and the chip beside the request it let through read
 * as two different things. A retired word is listed with the word that replaced it.
 */

/** `src`. */
const ROOT = fileURLToPath(new URL('.', import.meta.url));

const RETIRED: readonly { readonly word: string; readonly use: string }[] = [
  { word: '低风险', use: '低影响' },
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('console terminology guard', () => {
  it.each(RETIRED)('no console source says 「$word」 (say 「$use」)', ({ word }) => {
    const offenders = sources(ROOT)
      .filter((path) => readFileSync(path, 'utf8').includes(word))
      .map((path) => relative(ROOT, path));
    expect(offenders).toEqual([]);
  });
});
