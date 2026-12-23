import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Every `DataTable` column says what it holds (victor 2026-12-23: 平台 · 用户's 管理 column stood
 * under a blank header, as did the action column of four more platform tables). A column with
 * nothing to show in its header (a checkbox) still names itself to assistive technology, in a
 * `visually-hidden` span.
 */
const BLANK_HEADER = /^\s*header:\s*(''|""|``|null|undefined),/m;

const SRC = fileURLToPath(new URL('.', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [path] : [];
  });
}

describe('table headers', () => {
  it('no table column has a blank header', () => {
    const blank = sourceFiles(SRC)
      .filter((path) => BLANK_HEADER.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path));
    expect(blank).toEqual([]);
  });
});
