import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { EncryptedFile, ParseFailure, TextBudget } from './failure.js';
import { readPdf } from './pdf.js';
import { pdf } from './testing/pdf.js';

const outcomeOf = async (bytes: Buffer, budget = new TextBudget()): Promise<unknown> => {
  try {
    return await readPdf(bytes, budget);
  } catch (error) {
    if (error instanceof EncryptedFile) return 'encrypted';
    if (error instanceof ParseFailure) return error.reason;
    throw error;
  }
};

describe('a PDF’s text layer, page by page (design §5, §7.3, §8)', () => {
  it('is each page’s text, a line ending where pdf.js marks one, an empty page empty', async () => {
    const bytes = pdf([
      { lines: ['Hello (world)', 'Second line'] },
      { lines: ['Page two'], cjk: '中文文本' },
      {},
    ]);
    expect(await outcomeOf(bytes)).toEqual([
      { kind: 'page', number: 1, text: 'Hello (world)\nSecond line' },
      { kind: 'page', number: 2, text: 'Page two\n中文文本' },
      { kind: 'page', number: 3, text: '' },
    ]);
  });

  it('reads the pages the tree has, not the count it claims', async () => {
    expect(await outcomeOf(pdf([{ lines: ['only'] }], { claimedCount: 1_000_000 }))).toEqual([
      { kind: 'page', number: 1, text: 'only' },
    ]);
  });

  it(`is over_limit past pdfPages (${ATTACHMENT_PARSER_LIMITS.pdfPages}), before reading a page`, async () => {
    const pages = Array.from({ length: ATTACHMENT_PARSER_LIMITS.pdfPages + 1 }, () => ({}));
    expect(await outcomeOf(pdf(pages))).toBe('over_limit');
  });

  it('is damaged with no pages, and for bytes that are not a PDF', async () => {
    expect(await outcomeOf(pdf([], { claimedCount: 0 }))).toBe('damaged');
    expect(await outcomeOf(Buffer.from('%PDF-1.7\nnot really'))).toBe('damaged');
    expect(await outcomeOf(Buffer.alloc(0))).toBe('damaged');
    const whole = pdf([{ lines: ['cut'] }]);
    expect(await outcomeOf(whole.subarray(0, 40))).toBe('damaged');
  });

  it('is encrypted when it needs a password to open, and read when only its owner has one', async () => {
    expect(
      await outcomeOf(pdf([{ lines: ['secret'] }], { encrypt: { user: 'open-me', owner: 'own' } })),
    ).toBe('encrypted');
    expect(
      await outcomeOf(
        pdf([{ lines: ['readable'], cjk: '中文' }], { encrypt: { user: '', owner: 'own' } }),
      ),
    ).toEqual([{ kind: 'page', number: 1, text: 'readable\n中文' }]);
  });

  it('is over_limit past the text budget, counting each line’s end', async () => {
    const bytes = pdf([{ lines: ['abcd', 'efgh'] }, { lines: ['ijkl'] }]);
    // Three lines of four characters, each ended: fifteen characters, three lines.
    expect(await outcomeOf(bytes, new TextBudget(15, 3))).toHaveLength(2);
    expect(await outcomeOf(bytes, new TextBudget(14, 3))).toBe('over_limit');
    expect(await outcomeOf(bytes, new TextBudget(15, 2))).toBe('over_limit');
  });
});

const require = createRequire(import.meta.url);
const PDFJS_ROOT = dirname(require.resolve('pdfjs-dist/package.json'));

describe('pdf.js generates no code from a file (design §6.4; CVE-2024-4367)', () => {
  it('has no eval or new Function in its builds; Function() only as the global-object fallback', () => {
    for (const build of ['legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs']) {
      const source = readFileSync(join(PDFJS_ROOT, build), 'utf8');
      expect(source.match(/\beval\s*\(/g), build).toBeNull();
      expect(source.match(/\bnew\s+Function\b/g), build).toBeNull();
      // core-js's `globalThis` lookup, reached only where there is no `globalThis`.
      expect(source.match(/\bFunction\s*\(/g), build).toEqual(['Function(']);
      expect(source).toContain("|| Function('return this')();");
    }
  });

  it('reads a page, CJK included, in a Node that refuses code generation from strings', () => {
    const script = `
      import { readFileSync } from 'node:fs';
      const pdfjs = await import(${JSON.stringify(pathToFileURL(join(PDFJS_ROOT, 'legacy/build/pdf.mjs')).href)});
      pdfjs.GlobalWorkerOptions.workerSrc = ${JSON.stringify(join(PDFJS_ROOT, 'legacy/build/pdf.worker.mjs'))};
      for (const m of ['log', 'warn', 'error', 'info']) console[m] = () => {};
      const task = pdfjs.getDocument({
        data: new Uint8Array(readFileSync(0)),
        disableFontFace: true, useSystemFonts: false, enableXfa: false, stopAtErrors: true,
        cMapUrl: ${JSON.stringify(`${join(PDFJS_ROOT, 'cmaps')}/`)}, cMapPacked: true,
        standardFontDataUrl: ${JSON.stringify(`${join(PDFJS_ROOT, 'standard_fonts')}/`)},
      });
      const document = await task.promise;
      const content = await (await document.getPage(1)).getTextContent();
      process.stdout.write(content.items.map((item) => item.str).join('|'));
      await task.destroy();
    `;
    const run = spawnSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script],
      { input: pdf([{ lines: ['Latin'], cjk: '中文' }]), encoding: 'utf8', timeout: 60_000 },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('Latin||中文');
    // The flag is in force: a string turned into code fails.
    const refused = spawnSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '-e', "new Function('return 1')"],
      { encoding: 'utf8' },
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('EvalError');
  });
});
