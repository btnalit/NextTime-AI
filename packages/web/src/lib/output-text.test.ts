import { describe, expect, it } from 'vitest';
import {
  looksLikeMarkdown,
  outputLeafCount,
  outputTextFileName,
  outputTexts,
} from './output-text.js';

describe('outputTexts', () => {
  it('finds texts with line breaks or a very long line, at their place in the output', () => {
    const long = '很长的一段话'.repeat(30);
    const value = {
      hosts: ['web-1', 'web-2'],
      report: '# 巡检\n\n一切正常',
      sections: [{ body: long }, { body: '短' }],
      count: 3,
      none: null,
    };
    expect(outputTexts(value)).toEqual([
      { path: 'report', text: '# 巡检\n\n一切正常' },
      { path: 'sections[0].body', text: long },
    ]);
  });

  it('a trailing line break alone does not make a value a document', () => {
    expect(outputTexts({ host: 'web-1\n', blank: '\n\n' })).toEqual([]);
  });

  it('the output itself may be the text', () => {
    expect(outputTexts('a\nb')).toEqual([{ path: '', text: 'a\nb' }]);
  });

  it('spells out unseen characters, keeping the line breaks', () => {
    expect(outputTexts({ report: 'one\n\u202Etwo' })[0]?.text).toBe('one\n\\u{202E}two');
  });
});

describe('outputLeafCount', () => {
  it('counts values, an empty list or object as one', () => {
    expect(outputLeafCount({ a: 'x', b: ['y', 'z'], c: {}, d: [] })).toBe(5);
    expect(outputLeafCount('x')).toBe(1);
  });
});

describe('looksLikeMarkdown', () => {
  it.each([
    ['a section heading', '# 标题\n\n## 结论\n正文'],
    ['a table', '| A | B |\n| --- | --- |\n| 1 | 2 |'],
    ['a table without outer pipes', 'A | B\n--- | ---\n1 | 2'],
    ['a code fence', '说明\n```\nx\n```'],
    ['bold words', '结论：**可以续期**\n下一步'],
  ])('%s', (_name, text) => {
    expect(looksLikeMarkdown(text)).toBe(true);
  });

  it('a log or a YAML file is not', () => {
    expect(looksLikeMarkdown('2026-12-23 12:00 started\n2026-12-23 12:01 done')).toBe(false);
    expect(looksLikeMarkdown('---\nname: web\nports:\n  - 80')).toBe(false);
    expect(
      looksLikeMarkdown(
        '# deploy settings\nservice:\n  # the live one\n  name: "a*b*"\n  env: __prod__',
      ),
    ).toBe(false);
  });

  it('answers at once for a terminal’s output padded with spaces', () => {
    const padded = Array.from({ length: 500 }, () => ' '.repeat(60)).join('\n');
    const start = performance.now();
    expect(looksLikeMarkdown(padded)).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('outputTextFileName', () => {
  it('names the step and the field, with no character a file system refuses', () => {
    expect(outputTextFileName('write-report', 'sections[0].body')).toBe(
      'write-report-sections-0-body.md',
    );
    expect(outputTextFileName('巡检', 'a/../b')).toBe('巡检-a-b.md');
    expect(outputTextFileName('', '')).toBe('output.md');
  });
});
