import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Console redesign batch 8a guard: what a table row can do goes to `DataTable`'s `rowActions`,
 * never into a column of its own. Seven tables had such a column, each with another header (blank,
 * 「操作」), another width and another place in the row; a blank header is one a screen reader
 * cannot say. A column is a fact about the row, so it always has a name.
 */
const SRC = fileURLToPath(new URL('.', import.meta.url));

/** A column definition: an object literal with an `id` and, right after it, a `header`. */
const COLUMN = /\bid:\s*(['"`])([^'"`]*)\1,\s*(?:\/\/[^\n]*\n\s*)*header:\s*([^\n]*)/g;
const BLANK_HEADER = /^(?:''|""|``|null|undefined|<><\/>)\s*,?/;
const ACTION_HEADER = /^t\(\s*'操作'/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [path] : [];
  });
}

/** The ids of the columns that hold a row's actions or have no header. */
function actionColumns(text: string): string[] {
  return [...text.matchAll(COLUMN)]
    .filter(
      ([, , id = '', header = '']) =>
        /^actions?$/.test(id) || BLANK_HEADER.test(header) || ACTION_HEADER.test(header),
    )
    .map(([, , id = '']) => id);
}

describe('table actions (console redesign batch 8a)', () => {
  it('no table has a column of actions, or a column without a header', () => {
    const files = sourceFiles(SRC).map((path) => ({
      path: relative(SRC, path).split('\\').join('/'),
      text: readFileSync(path, 'utf8'),
    }));
    // The pattern still finds the columns there are.
    const columns = files.reduce((sum, { text }) => sum + [...text.matchAll(COLUMN)].length, 0);
    expect(columns).toBeGreaterThan(40);
    expect(
      files.flatMap(({ path, text }) => actionColumns(text).map((id) => `${path}: ${id}`)),
    ).toEqual([]);
  });

  it('the pattern catches a column named actions, a blank header, and 「操作」', () => {
    expect(actionColumns("{\n  id: 'actions',\n  header: t('操作', 'Actions'),\n}")).toEqual([
      'actions',
    ]);
    expect(actionColumns("{ id: 'manage', header: '', priority: 'high' }")).toEqual(['manage']);
    expect(
      actionColumns("{\n  id: 'manage',\n  // why\n  header: t('操作', 'Actions'),\n}"),
    ).toEqual(['manage']);
    expect(actionColumns("{\n  id: 'action',\n  header: t('动作', 'Action'),\n}")).toEqual([
      'action',
    ]);
    expect(actionColumns("{\n  id: 'status',\n  header: t('状态', 'Status'),\n}")).toEqual([]);
  });
});
