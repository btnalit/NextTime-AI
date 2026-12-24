import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { visibilityKeyOf } from './draft-viewer.js';

/**
 * application/gateway/visibility-key.guard.test (pure, no DB): `get_entry_context`'s
 * `visibilityKey` (draft-viewer.ts) says that what a person may read of the graph may have become
 * less, and the entry extension then stops sending the state it wrote under the old value. It is
 * computed from the reader and a number for the read rules. That is enough only while a Fact, once
 * readable, does not become private by itself. A Fact is as private as the Sources behind it, so
 * three things are held here; when one turns red:
 *
 *   - a Source's `visibility` or `owner_principal_id` can change after it is registered: the key
 *     must change with it, for everyone who could read the Source before;
 *   - a migration rewrote `link_visible_to_caller`: raise `VISIBILITY_RULES` if it hides anything
 *     it did not hide before, then name that migration here;
 *   - another file records Sources on activities: make sure it cannot add one to an activity that
 *     already has Facts, which would hide them from their readers, then list it here.
 *
 * Otherwise the state already in people's sessions keeps naming Facts they may no longer read.
 */

const KERNEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** A statement that changes rows of `sources`: its assignments, up to the statement's end. */
const SOURCE_CHANGES = [
  /\bupdate\s+(?:only\s+)?(?:public\.)?"?sources"?\s[^;`]*?\bset\b([^;`]*)/gi,
  /\binsert\s+into\s+(?:public\.)?"?sources"?\s[^;`]*?\bdo\s+update\s+set\b([^;`]*)/gi,
];
const READERS_COLUMN = /"?\b(?:visibility|owner_principal_id)\b"?\s*(?:=(?!=)|,|\))/i;

function changesReaders(sql: string): boolean {
  return SOURCE_CHANGES.some((pattern) =>
    [...sql.matchAll(pattern)].some(([, assignments = '']) =>
      READERS_COLUMN.test(
        assignments
          .replace(/\(\s*select\b[^()]*\)/gi, '')
          .split(/\b(?:from|where|returning)\b/i)[0] as string,
      ),
    ),
  );
}

function filesUnder(dir: string, ending: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return filesUnder(full, ending);
    return entry.endsWith(ending) && !entry.endsWith('.test.ts') ? [full] : [];
  });
}

describe('visibilityKeyOf', () => {
  const viewer = { principalId: 'p-1', seesEveryDraft: true };
  const key = visibilityKeyOf('ws-1', viewer);

  it('is the same for the same reader, and names nobody', () => {
    expect(visibilityKeyOf('ws-1', { ...viewer })).toBe(key);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs by workspace, by person, and by whether every draft is visible', () => {
    const others = [
      visibilityKeyOf('ws-2', viewer),
      visibilityKeyOf('ws-1', { ...viewer, principalId: 'p-2' }),
      visibilityKeyOf('ws-1', { ...viewer, seesEveryDraft: false }),
    ];
    expect(new Set([key, ...others]).size).toBe(4);
  });
});

const SOURCES = filesUnder(path.join(KERNEL, 'src'), '.ts');
const MIGRATIONS = filesUnder(path.join(KERNEL, 'migrations'), '.sql');

function matching(files: string[], matches: (text: string) => boolean): string[] {
  return files
    .filter((file) => matches(readFileSync(file, 'utf8')))
    .map((file) => path.relative(KERNEL, file))
    .sort();
}

describe('a Fact’s readers never become fewer by themselves', () => {
  it('the rule that reads a Fact’s privacy is the one VISIBILITY_RULES stands for', () => {
    const defines =
      /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?link_visible_to_caller\b/i;
    expect(matching(MIGRATIONS, (text) => defines.test(text))).toEqual([
      'migrations/core/0013_link_visibility_security_definer.sql',
      'migrations/core/0042_definer_functions_bound_to_workspace.sql',
    ]);
  });

  it('only these files record a Source on an activity', () => {
    const records = /\brecordSourceObservation\b|\binsert\s+into\s+(?:public\.)?"?observations\b/i;
    expect(matching(SOURCES, (text) => records.test(text))).toEqual([
      'src/application/attachment/reads.ts',
      'src/application/eval/summary.ts',
      'src/application/gateway/fact-author.ts',
      'src/application/gateway/ingest-handlers.ts',
      'src/application/gateway/observed-facts.ts',
      'src/application/goal/platform-observation.ts',
      'src/application/task/gate-observation.ts',
      'src/application/task/result.ts',
      'src/substrate/epistemic/index.ts',
      'src/substrate/epistemic/sources.ts',
    ]);
  });
});

describe('a Source’s readers never change after it is registered', () => {
  it('no kernel statement and no migration changes sources.visibility or owner_principal_id', () => {
    expect(SOURCES.length + MIGRATIONS.length).toBeGreaterThan(100);
    expect(matching([...SOURCES, ...MIGRATIONS], changesReaders)).toEqual([]);
  });

  it.each([
    'update sources set visibility = $3 where workspace_id = $1 and id = $2',
    'UPDATE public.sources s\n   SET uri = $3,\n       owner_principal_id = p.id\n  FROM principals p',
    "update sources set uri = (select uri from other where id = $1), visibility = 'private'",
    'update "sources" set (uri, visibility) = ($3, $4) where id = $2',
    "insert into sources (id, visibility) values ($1, 'private')\n on conflict (id) do update set visibility = excluded.visibility",
  ])('recognizes %j', (sql) => {
    expect(changesReaders(sql)).toBe(true);
  });

  it.each([
    "update sources set name = $3 where visibility = 'private' and owner_principal_id = $1",
    'update principals set role = $2 where id = $1',
    'insert into sources (id, visibility) values ($1, $2) returning visibility',
  ])('leaves %j alone', (sql) => {
    expect(changesReaders(sql)).toBe(false);
  });
});
