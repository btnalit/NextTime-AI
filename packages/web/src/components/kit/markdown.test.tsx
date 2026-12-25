// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from './markdown.js';

afterEach(cleanup);

describe('kit/Markdown', () => {
  it('renders headings, bold, lists and inline code as real elements', () => {
    const { container } = render(
      <Markdown content={'# 标题\n\n**加粗** 与 `inline code`\n\n- 第一项\n- 第二项'} />,
    );
    expect(container.querySelector('h1')?.textContent).toBe('标题');
    expect(container.querySelector('strong')?.textContent).toBe('加粗');
    expect(container.querySelector('code')?.textContent).toBe('inline code');
    expect(container.querySelectorAll('li')).toHaveLength(2);
  });

  it('embedded: headings start at h3, so a page keeps one h1; their level still sets the size', () => {
    const { container } = render(<Markdown content={'# 标题\n\n## 小节\n\n##### 细节'} embedded />);
    expect(container.querySelector('h1, h2')).toBeNull();
    expect(
      [...container.querySelectorAll('[data-level]')].map((el) => [
        el.tagName,
        el.getAttribute('data-level'),
      ]),
    ).toEqual([
      ['H3', '1'],
      ['H4', '2'],
      ['H6', '5'],
    ]);
  });

  it('renders a GFM table as real <table> elements', () => {
    const content = ['| A | B |', '| --- | --- |', '| 1 | 2 |'].join('\n');
    const { container } = render(<Markdown content={content} />);
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelectorAll('th')).toHaveLength(2);
    expect(container.querySelectorAll('td')).toHaveLength(2);
  });

  it('renders a fenced code block in a frame that names its language and copies its text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const content = ['```json', '{"a": 1}', '```', '', '```', 'plain', '```'].join('\n');
    const { container } = render(<Markdown content={content} />);
    const [json, plain] = container.querySelectorAll('.md-frame');
    expect(json?.querySelector('.md-frame-title')?.textContent).toBe('json');
    expect(plain?.querySelector('.md-frame-title')?.textContent).toBe('代码');
    expect(json?.querySelector('pre code')?.textContent).toContain('{"a": 1}');
    const copy = screen.getAllByRole('button', { name: '复制代码' })[0] as HTMLElement;
    fireEvent.click(copy);
    await waitFor(() => expect(copy.textContent).toBe('已复制'));
    expect(writeText).toHaveBeenCalledWith('{"a": 1}');
    vi.unstubAllGlobals();
  });

  it('a table past a glance has a head with its rows and copies as cells; a small one has none', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const small = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    const wide = '| a | b | c | d |\n| --- | --- | --- | --- |\n| 1 | **2** | 3 |  |';
    const { container } = render(<Markdown content={`${small}\n\nand\n\n${wide}`} />);
    const frames = container.querySelectorAll('.md-frame[data-kind="table"]');
    expect(frames[0]?.querySelector('.md-frame-head')).toBeNull();
    expect(frames[1]?.querySelector('.md-frame-title')?.textContent).toBe('表格 · 1 行');
    fireEvent.click(screen.getByRole('button', { name: '复制表格' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('a\tb\tc\td\n1\t2\t3\t'));
    vi.unstubAllGlobals();
  });

  it('copies what the screen shows: an unseen character in code is spelled out, in both', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { container } = render(
      <Markdown content={'```sh\nls \u202eab\u202c\n```\n\n👨\u200d💻'} />,
    );
    expect(container.querySelector('pre')?.textContent).toBe('ls \\u{202E}ab\\u{202C}\n');
    expect(container.querySelector('p')?.textContent).toBe('👨\u200d💻');
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ls \\u{202E}ab\\u{202C}'));
    vi.unstubAllGlobals();
  });

  it('a cell a spreadsheet would run goes to the clipboard as text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const head = '| a | b | c | d |\n| --- | --- | --- | --- |';
    render(<Markdown content={`${head}\n| =A1 | +SUM(A1) | -5% | --force |`} />);
    fireEvent.click(screen.getByRole('button', { name: '复制表格' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("a\tb\tc\td\n'=A1\t'+SUM(A1)\t-5%\t--force"),
    );
    vi.unstubAllGlobals();
  });

  it('`copyable={false}` leaves the frames without a copy button', () => {
    render(<Markdown content={'```sh\nls\n```'} copyable={false} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('sh')).toBeTruthy();
  });

  it('wraps a wide GFM table in a horizontal scroll container so it never pushes the chat column', () => {
    const header = Array.from({ length: 12 }, (_, i) => `列${i}`).join(' | ');
    const sep = Array.from({ length: 12 }, () => '---').join(' | ');
    const row = Array.from({ length: 12 }, (_, i) => `值${i}`).join(' | ');
    const content = [`| ${header} |`, `| ${sep} |`, `| ${row} |`].join('\n');
    const { container } = render(<Markdown content={content} />);
    const table = container.querySelector('table');
    const scrollParent = table?.parentElement;
    expect(scrollParent?.className).toContain('overflow-x-auto');
  });

  describe('never renders raw HTML — inert text instead', () => {
    it('a <script> tag is inert text, never an executable element', () => {
      const { container } = render(<Markdown content={'before <script>alert(1)</script> after'} />);
      expect(container.querySelector('script')).toBeNull();
      expect(container.textContent).toContain('<script>alert(1)</script>');
    });

    it('an <img onerror=…> tag never becomes a real <img> element', () => {
      const { container } = render(<Markdown content={'<img src=x onerror="alert(1)">'} />);
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toContain('onerror');
    });

    it('a Markdown ![]() image never renders an <img> — alt text only', () => {
      const { container } = render(<Markdown content={'![danger](https://evil.example/x.png)'} />);
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toContain('danger');
    });
  });

  describe('links are scheme-allowlisted; everything else renders as inert text', () => {
    it('keeps an https link as a real, safely-attributed <a>', () => {
      const { container } = render(<Markdown content={'[ok](https://example.com/path)'} />);
      const a = container.querySelector('a');
      expect(a).toBeTruthy();
      expect(a?.getAttribute('href')).toBe('https://example.com/path');
      expect(a?.getAttribute('target')).toBe('_blank');
      expect(a?.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('keeps a mailto: link', () => {
      const { container } = render(<Markdown content={'[mail](mailto:a@example.com)'} />);
      expect(container.querySelector('a')?.getAttribute('href')).toBe('mailto:a@example.com');
    });

    it('a javascript: link renders no <a> — the label is plain text', () => {
      const { container } = render(<Markdown content={'[click](javascript:alert(1))'} />);
      expect(container.querySelector('a')).toBeNull();
      expect(container.textContent).toContain('click');
    });

    it('a data: link renders no <a>', () => {
      const { container } = render(
        <Markdown content={'[x](data:text/html,<script>alert(1)</script>)'} />,
      );
      expect(container.querySelector('a')).toBeNull();
    });
  });

  describe('streaming: partial Markdown never throws', () => {
    it('an unclosed fenced code block renders without throwing', () => {
      expect(() => render(<Markdown content={'answer:\n\n```json\n{"a": 1, "b'} />)).not.toThrow();
      expect(screen.getByText(/answer:/)).toBeTruthy();
    });

    it('an unclosed table row renders without throwing', () => {
      expect(() => render(<Markdown content={'| A | B |\n| --- | --- |\n| 1 |'} />)).not.toThrow();
    });

    it('an unclosed bold/emphasis marker renders without throwing', () => {
      expect(() =>
        render(<Markdown content={'partial **bold text that never closes'} />),
      ).not.toThrow();
    });

    it('re-rendering with growing content across several chunks never throws', () => {
      const [first, ...rest] = [
        '# Rep',
        '# Report\n\n- one',
        '# Report\n\n- one\n- two\n\n```js\nconst x =',
      ];
      const { rerender } = render(<Markdown content={first} />);
      for (const content of rest) {
        expect(() => rerender(<Markdown content={content} />)).not.toThrow();
      }
    });
  });

  it('spells out an unseen character written as an entity in an embedded text only', () => {
    const text = '甲&#x202E;乙 [链接](https://x.test "题&#x200B;名")';
    const embedded = render(<Markdown content={text} embedded />).container;
    expect(embedded.textContent).toContain('甲\\u{202E}乙');
    expect(embedded.querySelector('a')?.title).toBe('题\\u{200B}名');
    const chat = render(<Markdown content={text} />).container;
    expect(chat.textContent).toContain('甲\u202E乙');
  });
});
