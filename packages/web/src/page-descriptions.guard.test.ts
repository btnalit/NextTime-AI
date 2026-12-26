import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Console redesign batch 8b guard (docs/console/modules-design-2026-12-24.md 11.5 rule 1): a page
 * header says one thing, in at most 40 Chinese characters. What it leaves out goes to the header's
 * `more`, behind 「了解更多」. The pages below still have a longer one and are rewritten with their
 * own batch: the list only gets shorter.
 */
const SRC = fileURLToPath(new URL('.', import.meta.url));
const MAX = 40;
const STILL_LONG = [
  'components/AgentProfilePage.tsx', // 14d
  'components/AuditPage.tsx', // 9
  'components/CatalogPage.tsx', // 14b
  'components/evaluation/EvaluationPage.tsx', // 14d
  'components/goals/GoalsPage.tsx', // 11
  'components/members/MemberAgentPage.tsx', // 9
  'components/platform/PlatformAdminProposalsPage.tsx', // 10
  'components/platform/PlatformAuditPage.tsx', // 10
  'components/platform/PlatformIntegrationsPage.tsx', // 10
  'components/platform/PlatformModelsPage.tsx', // 10
  'components/platform/PlatformModulesPage.tsx', // 10
  'components/platform/PlatformResiduePage.tsx', // 10
  'components/settings/SettingsConnectionsPage.tsx', // 14d
  'components/triggers/TriggerFormPage.tsx', // 12
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [path] : [];
  });
}

/** The value of `description={…}` in each `<PageHeader …>`, braces balanced. */
function headerDescriptions(text: string): string[] {
  return [...text.matchAll(/<PageHeader\b/g)].flatMap(({ index }) => {
    const rest = text.slice(index);
    let depth = 0;
    let from = -1;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '{') {
        if (depth === 0 && /\bdescription=$/.test(rest.slice(0, i))) from = i;
        depth += 1;
      } else if (rest[i] === '}') {
        depth -= 1;
        if (depth === 0 && from !== -1) return [rest.slice(from + 1, i)];
      } else if (depth === 0 && rest.startsWith('/>', i)) return [];
    }
    return [];
  });
}

/** The Chinese sentences in a piece of source; what a template fills in counts as nothing. */
function sentences(source: string): string[] {
  return [...source.matchAll(/'([^'\n]*)'|`([^`]*)`/g)]
    .map(([, quoted, template]) => (quoted ?? template ?? '').replace(/\$\{[^}]*\}/g, ''))
    .filter((text) => /\p{Script=Han}/u.test(text));
}

const tooLong = (text: string) =>
  headerDescriptions(text)
    .flatMap(sentences)
    .some((sentence) => sentence.length > MAX);

describe('page descriptions (console redesign batch 8b)', () => {
  it('a page header says at most 40 characters', () => {
    const files = sourceFiles(SRC).map((path) => ({
      path: relative(SRC, path).split('\\').join('/'),
      text: readFileSync(path, 'utf8'),
    }));
    // The pattern still finds the headers there are.
    expect(files.filter(({ text }) => headerDescriptions(text).length > 0).length).toBeGreaterThan(
      25,
    );
    expect(files.filter(({ text }) => tooLong(text)).map(({ path }) => path)).toEqual(STILL_LONG);
  });

  it('reads the description only, not the `more` after it', () => {
    const long = '很长'.repeat(21);
    const header = (description: string, more: string) =>
      `<PageHeader title={t('通知', 'News')} description={t('${description}', 'x')} more={t('${more}', 'y')} />`;
    expect(tooLong(header('短句。', long))).toBe(false);
    expect(tooLong(header(long, '短句。'))).toBe(true);
  });
});
