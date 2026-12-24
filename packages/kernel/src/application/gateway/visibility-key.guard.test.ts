import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { visibilityKeyOf } from './draft-viewer.js';

/**
 * application/gateway/visibility-key.guard.test (pure, no DB): `get_entry_context`'s
 * `visibilityKey` (draft-viewer.ts) says that what a person may read of the graph may have become
 * less, and the entry extension then stops sending the state it wrote under the old value. It is
 * computed from the reader alone. That is enough only while a Fact, once readable, does not become
 * private by itself: a Fact is as private as the Sources behind it, and nothing changes a Source's
 * `visibility` or `owner_principal_id` after it is registered.
 *
 * If this turns red, somebody gave Sources such a change. `visibilityKeyOf` must then change with
 * it (for everyone who could read the Source before), or the state already in their sessions keeps
 * naming those Facts.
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
      READERS_COLUMN.test(assignments.split(/\b(?:from|where|returning)\b/i)[0] as string),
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

describe('a Source’s readers never change after it is registered', () => {
  it('no kernel statement and no migration changes sources.visibility or owner_principal_id', () => {
    const files = [
      ...filesUnder(path.join(KERNEL, 'src'), '.ts'),
      ...filesUnder(path.join(KERNEL, 'migrations'), '.sql'),
    ];
    expect(files.length).toBeGreaterThan(100);
    expect(
      files
        .filter((file) => changesReaders(readFileSync(file, 'utf8')))
        .map((file) => path.relative(KERNEL, file)),
    ).toEqual([]);
  });

  it.each([
    'update sources set visibility = $3 where workspace_id = $1 and id = $2',
    'UPDATE public.sources s\n   SET uri = $3,\n       owner_principal_id = p.id\n  FROM principals p',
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
