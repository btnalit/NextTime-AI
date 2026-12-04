import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * kit/info-tip.guard (design review §7): a "!" never sits inside a heading or a dialog title. Its
 * button's name joins theirs — 审计's <h1> read as 「审计 关于「审计」」 and the e2e gate could not
 * find the page's heading. A heading takes the "!" beside it: `PageHeader`'s or `DashboardCard`'s
 * `titleInfo`; a dialog title puts `InfoTip` next to it; a form field uses `kit/Field`'s `info`.
 */

/** `src/components`. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

/** `title={ <WithInfoTip`, `<SheetTitle><WithInfoTip`, `<h2 …><InfoTip` and the like. */
const TIP_INSIDE_TITLE =
  /(\btitle=\{\s*<(?:WithInfoTip|InfoTip)\b|<(?:h[1-6]|SheetTitle|DialogTitle|AlertDialogTitle|label)\b[^>]*>\s*(?:\{[^}]*\}\s*)?<(?:WithInfoTip|InfoTip)\b)/;

describe('kit/info-tip guard', () => {
  it('no component puts a "!" inside a heading, a label or a dialog title', () => {
    const offenders = sources(ROOT)
      .filter((path) => TIP_INSIDE_TITLE.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path));
    expect(offenders).toEqual([]);
  });

  it('the pattern catches the shapes it is meant to', () => {
    expect(TIP_INSIDE_TITLE.test("title={\n  <WithInfoTip topic='x' tip='y'>")).toBe(true);
    expect(TIP_INSIDE_TITLE.test('<SheetTitle>\n  <WithInfoTip')).toBe(true);
    expect(TIP_INSIDE_TITLE.test('<h1 className="x">\n  <InfoTip')).toBe(true);
    expect(TIP_INSIDE_TITLE.test("title={t('预算', 'Budget')}\ntitleInfo={x}")).toBe(false);
  });
});
