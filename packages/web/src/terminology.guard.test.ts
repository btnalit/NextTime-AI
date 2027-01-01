import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { TERMS } from './terminology.js';

/**
 * terminology.guard (legacy 1023, 1145): no console text says a concept by a word `terminology.ts`
 * retired. It reads what people read — string literals, templates and JSX text — so a type name, a
 * capability name or a comment may keep the code's own word. A text with Chinese in it is held to
 * the `zh` side; any other text only where it is the English half of a pair: an argument of `t()`,
 * an `en` field, or JSX text.
 */

const SRC = fileURLToPath(new URL('.', import.meta.url));

/** Texts that keep a retired word, each with its reason. It only shrinks: an entry that no longer
 *  matches fails too. */
const KEPT: Readonly<Record<string, readonly { readonly text: string; readonly why: string }[]>> = {
  'components/ModelsPage.tsx': [
    { text: '审批策略', why: 'the tab’s own name; texts that point to it quote it' },
  ],
};

const CJK = /[一-鿿]/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$|test-(helpers|fixtures)|^terminology\.ts$/.test(entry.name)
      ? [path]
      : [];
  });
}

interface Found {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly say: string;
}

/** A literal some code compares, looks up or types with: never shown. */
function isCode(node: ts.Node): boolean {
  const { parent } = node;
  return (
    ts.isLiteralTypeNode(parent) ||
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isCaseClause(parent) ||
    ts.isElementAccessExpression(parent) ||
    (ts.isBinaryExpression(parent) &&
      /^[!=]==?$|^in$/.test(ts.tokenToString(parent.operatorToken.kind) ?? ''))
  );
}

function retiredIn(name: string, source: string): Found[] {
  // Most files hold none of these words anywhere: no need to parse them.
  if (!TERMS.some(({ retired: { zh, en } }) => zh?.test(source) || en?.test(source))) return [];
  const file = ts.createSourceFile(
    name,
    source,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Found[] = [];
  // `within` is the language of the `t()` argument or the `zh` / `en` property the text sits in: the
  // Chinese one may be all Latin letters, as in t(`Action ${name}`, …).
  const visit = (node: ts.Node, within: 'zh' | 'en' | undefined): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isJsxText(node)) {
      // Of a template its own words only: a literal in a `${…}` is visited by itself.
      const text = ts.isTemplateExpression(node)
        ? [node.head, ...node.templateSpans.map((span) => span.literal)]
            .map((part) => part.text)
            .join('…')
        : node.text;
      const side = CJK.test(text)
        ? 'zh'
        : ts.isJsxText(node)
          ? 'en'
          : isCode(node)
            ? undefined
            : within;
      if (side !== undefined) {
        for (const term of TERMS) {
          if (!term.retired[side]?.test(text)) continue;
          const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
          found.push({ file: name, line, text: text.replace(/\s+/g, ' ').trim(), say: term[side] });
        }
      }
    }
    if (ts.isCallExpression(node) && /(^|\.)t$/.test(node.expression.getText(file))) {
      node.arguments.forEach((argument, index) => visit(argument, index === 0 ? 'zh' : 'en'));
      return;
    }
    const language = ts.isPropertyAssignment(node)
      ? /^((zh|en)(Hint)?|tip(Zh|En))$/.exec(node.name.getText(file))
      : null;
    if (ts.isPropertyAssignment(node) && language !== null) {
      visit(node.initializer, /zh/i.test(language[0]) ? 'zh' : 'en');
      return;
    }
    // The English half of a ['中文', 'English'] pair.
    if (ts.isArrayLiteralExpression(node) && node.elements.length === 2) {
      const [zh, en] = node.elements;
      if (zh && en && CJK.test(zh.getText(file)) && !CJK.test(en.getText(file))) {
        visit(zh, 'zh');
        visit(en, 'en');
        return;
      }
    }
    // A column heading or a name given as it is, without `t()`: read in both languages.
    if (
      ((ts.isPropertyAssignment(node) && node.name.getText(file) === 'header') ||
        (ts.isJsxAttribute(node) &&
          /^(aria-label|label|title|placeholder)$/.test(node.name.getText(file)))) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer)
    ) {
      visit(node.initializer, 'zh');
      return;
    }
    ts.forEachChild(node, (child) => visit(child, within));
  };
  visit(file, undefined);
  return found;
}

describe('console terminology guard', () => {
  const found = sourceFiles(SRC).flatMap((path) =>
    retiredIn(relative(SRC, path).split(sep).join('/'), readFileSync(path, 'utf8')),
  );
  const keeps = (at: Found) => (KEPT[at.file] ?? []).some(({ text }) => at.text.includes(text));

  it('no console text says a concept by a word the glossary retired', () => {
    expect(
      found
        .filter((at) => !keeps(at))
        .map(({ file, line, text, say }) => `${file}:${line} say 「${say}」: ${text}`),
    ).toEqual([]);
  });

  it('every kept text is still there', () => {
    const stale = Object.entries(KEPT).flatMap(([file, entries]) =>
      entries
        .filter(({ text }) => !found.some((at) => at.file === file && at.text.includes(text)))
        .map(({ text }) => `${file}: ${text}`),
    );
    expect(stale).toEqual([]);
  });

  it('reads text in either language, and leaves the code’s own words alone', () => {
    const texts = (source: string) => retiredIn('a.tsx', source).map(({ say }) => say);
    expect(texts(`t('发布这个 ${'Operation'}', 'Publish this action')`)).toEqual(['动作']);
    expect(texts("t('发布这个动作', 'Publish this Operation')")).toEqual(['action']);
    expect(texts('t(`Action ${name}`, `Action ${name}`)')).toEqual(['动作']);
    expect(texts("const label = { zh: 'Agent', en: 'Agent' }")).toEqual(['智能体']);
    expect(texts("const column = { header: 'Operation' }")).toEqual(['动作']);
    expect(texts("const kind = ['门动作', 'Operation']")).toEqual(['action']);
    expect(texts('<p>Gatekeeper</p>')).toEqual(['gate']);
    expect(texts('t(`${n} 个夹具门`, `${n} test system(s)`)')).toEqual(['模拟系统、模拟规则']);
    expect(texts("if (kind === 'Operation') call('Gatekeeper') // 操作员")).toEqual([]);
    expect(texts("t('此操作不可逆', 'Cannot be undone')")).toEqual([]);
  });

  it('no term retires its own word', () => {
    const own = TERMS.filter(
      ({ zh, en, retired }) => retired.zh?.test(zh) || retired.en?.test(en),
    ).map(({ concept }) => concept);
    expect(own).toEqual([]);
  });
});
