import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Legacy 1144: 「请工作区所有者调高它」 read by the owner sends them to themselves. A sentence that
 * asks someone to ask a role is right only where the page knows the reader is not that role:
 *
 * - the page knows (a `platformAdmin`, `isOwner`, `can…` in the condition around it): the reader who
 *   can is told what to do, with the way there; the others are told whom to ask;
 * - the text does not know who reads it (an error map, a status line): it says who does it as a fact
 *   — 「需要平台管理员在「集成」里开放」, “a platform admin can …” — which reads right to both, and
 *   does not sound as if somebody had been told already (「由……处理」 does).
 *
 * `ASKED_ANYWAY` lists the sentences that stay, and why. It only shrinks: an entry that no longer
 * matches fails too.
 */

const SRC = fileURLToPath(new URL('.', import.meta.url));

interface Kept {
  /** Part of the sentence, enough to tell it from the file's others. */
  readonly text: string;
  readonly why: string;
}

const ASKED_ANYWAY: Readonly<Record<string, readonly Kept[]>> = {
  'components/LoginPage.tsx': [
    '忘了密码请平台管理员重置',
    'ask a platform administrator to reset',
    '请联系平台管理员',
    'contact a platform administrator',
    'Contact a platform administrator',
  ].map((text) => ({
    text,
    why: 'nobody is signed in, so whoever reads it cannot do it themselves',
  })),
};

const ZH =
  /(请|找|联系)(提议它的)?(本|那个|这个|你的)?(工作区)?的?(( ?owner|所有者|平台管理|管理员(?!智能体|提案)))/;
const EN =
  /\b(ask|contact|tell|see)\s+(the|a|an|your|this|that)?\s*((workspace|platform)(’s|'s)?\s+)?(owner|admin)/i;
/** A condition that settles who reads it. */
const READER =
  /platformAdmin|isAdmin|[iI]sOwner|[rR]eader|\bcan(\(|[A-Z]\w*)|[rR]ole\b|\bowner\b|\bmanages\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|test-(helpers|fixtures)/.test(entry.name)
      ? [path]
      : [];
  });
}

function knowsTheReader(node: ts.Node, file: ts.SourceFile): boolean {
  let child = node;
  for (let at = node.parent; at; child = at, at = at.parent) {
    if (ts.isConditionalExpression(at) && at.condition !== child) {
      if (READER.test(at.condition.getText(file))) return true;
    } else if (ts.isIfStatement(at) && at.expression !== child) {
      if (READER.test(at.expression.getText(file))) return true;
    } else if (ts.isBinaryExpression(at) && at.right === child) {
      if (READER.test(at.left.getText(file))) return true;
    } else if (ts.isJsxAttribute(at)) {
      // `RouteLink` shows `refused` only to a reader whose role cannot open the page.
      if (at.name.getText(file) === 'refused') return true;
    } else if (ts.isBlock(at)) {
      const before = at.statements.slice(0, at.statements.indexOf(child as ts.Statement));
      const settled = before.some(
        (s) =>
          ts.isIfStatement(s) &&
          READER.test(s.expression.getText(file)) &&
          /\breturn\b/.test(s.thenStatement.getText(file)),
      );
      if (settled) return true;
    }
  }
  return false;
}

interface Found {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function asks(name: string, source: string): Found[] {
  // Most files name no role at all: no need to parse them.
  if (!ZH.test(source) && !EN.test(source)) return [];
  const file = ts.createSourceFile(
    name,
    source,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isJsxText(node)) {
      // Of a template its own words only: a sentence in a `${…}` is visited by itself.
      const text = ts.isTemplateExpression(node)
        ? [node.head, ...node.templateSpans.map((span) => span.literal)]
            .map((part) => part.text)
            .join('…')
        : node.getText(file);
      if ((ZH.test(text) || EN.test(text)) && !knowsTheReader(node, file)) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        found.push({ file: name, line, text: text.replace(/\s+/g, ' ') });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('a sentence that sends the reader to a role (legacy 1144)', () => {
  it('finds the ones that do not know who reads them, and only those', () => {
    const found = (body: string) => asks('a.tsx', body).length;
    expect(found("t('请平台管理员处理。', 'x')")).toBe(1);
    expect(found("t('x', 'Ask the workspace owner to raise it.')")).toBe(1);
    expect(found("t('需要平台管理员在「集成」里开放。', 'A platform admin can allow it.')")).toBe(
      0,
    );
    expect(found("platformAdmin ? t('你可以处理。', 'x') : t('请平台管理员处理。', 'x')")).toBe(0);
    expect(
      found("function a() { if (canOpen) return 1; return t('找工作区所有者。', 'x'); }"),
    ).toBe(0);
    expect(found("<RouteLink refused={t('请平台管理员处理。', 'x')} />")).toBe(0);
  });

  it('every sentence says it as a fact, or knows the reader, or is listed with the reason', () => {
    const unused = new Map(
      Object.entries(ASKED_ANYWAY).map(([file, kept]) => [file, new Set(kept.map((k) => k.text))]),
    );
    const loose: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const name = relative(SRC, path).split(sep).join('/');
      for (const { line, text } of asks(name, readFileSync(path, 'utf8'))) {
        const kept = (ASKED_ANYWAY[name] ?? []).filter((k) => text.includes(k.text));
        for (const k of kept) unused.get(name)?.delete(k.text);
        if (kept.length === 0) loose.push(`${name}:${line} ${text}`);
      }
    }
    expect(loose).toEqual([]);
    expect([...unused].flatMap(([file, texts]) => [...texts].map((x) => `${file}: ${x}`))).toEqual(
      [],
    );
  });
});
