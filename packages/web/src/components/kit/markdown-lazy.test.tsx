// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownLazy, isNestedTooDeep } from './markdown-lazy.js';

afterEach(cleanup);

/** The first render loads the chunk, which takes over a second on a cold cache. */
const LAZY_TIMEOUT = { timeout: 5000 };

describe('kit/markdown-lazy', () => {
  it.each([
    ['quotes', '> '.repeat(60)],
    ['quotes without spaces', '>'.repeat(60)],
    ['lists', '- '.repeat(60)],
    ['numbered lists', '1. '.repeat(60)],
    ['quotes in a footnote', `[^1]: ${'> '.repeat(60)}`],
    ['footnotes between lists', `[^1]: ${'- '.repeat(20)}`.repeat(3)],
  ])('shows a text nested too deep as it was written: %s', (_name, marks) => {
    const text = `# 标题\n${marks}x`;
    const { container } = render(<MarkdownLazy content={text} />);
    expect(container.querySelector('[data-markdown="too-deep"]')?.textContent).toBe(text);
  });

  it('shows a text whose lines nest too deep together as it was written', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const marks = '1. '.repeat(30);
    const text = [0, 1, 2].map((line) => `${' '.repeat(line * marks.length)}${marks}x`).join('\n');
    const { container } = render(<MarkdownLazy content={text} />);
    await waitFor(
      () =>
        expect(container.querySelector('[data-markdown="unavailable"]')?.textContent).toBe(text),
      LAZY_TIMEOUT,
    );
    logged.mockRestore();
  });

  it.each([['[^'], ['[^a'], ['\\[^']])('decides at once on a long run of %s', (unit) => {
    const text = unit.repeat(Math.ceil(128_000 / unit.length));
    const start = performance.now();
    expect(isNestedTooDeep(text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it('decides at once on a footnote label that is one long run of escapes', () => {
    const start = performance.now();
    expect(isNestedTooDeep(`[^${'\\a'.repeat(64_000)}`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it('renders ordinary nesting, rules and wide tables', async () => {
    const text = [
      '> > - 引用里的列表',
      '',
      '-'.repeat(200),
      '',
      `|${' a |'.repeat(80)}`,
      `|${' --- |'.repeat(80)}`,
      `|${' 1 |'.repeat(80)}`,
    ].join('\n');
    const { container } = render(<MarkdownLazy content={text} />);
    await waitFor(
      () => expect(container.querySelector('blockquote blockquote li')).toBeTruthy(),
      LAZY_TIMEOUT,
    );
    expect(container.querySelector('hr')).toBeTruthy();
    expect(container.querySelectorAll('th')).toHaveLength(80);
  });
});
