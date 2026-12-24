// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownLazy } from './markdown-lazy.js';

afterEach(cleanup);

describe('kit/markdown-lazy', () => {
  it.each([
    ['quotes', '> '.repeat(60)],
    ['quotes without spaces', '>'.repeat(60)],
    ['lists', '- '.repeat(60)],
    ['numbered lists', '1. '.repeat(60)],
  ])('shows a text nested too deep as it was written: %s', (_name, marks) => {
    const text = `# 标题\n${marks}x`;
    const { container } = render(<MarkdownLazy content={text} />);
    expect(container.querySelector('[data-markdown="too-deep"]')?.textContent).toBe(text);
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
    await waitFor(() => expect(container.querySelector('blockquote blockquote li')).toBeTruthy());
    expect(container.querySelector('hr')).toBeTruthy();
    expect(container.querySelectorAll('th')).toHaveLength(80);
  });
});
