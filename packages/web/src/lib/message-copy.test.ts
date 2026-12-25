// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addToDraft,
  asQuote,
  renderedCopy,
  seenText,
  selectionWithin,
  writeToClipboard,
} from './message-copy.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function rendered(html: string): Element {
  const body = document.createElement('div');
  body.className = 'markdown-body';
  body.innerHTML = html;
  document.body.append(body);
  return body;
}

describe('renderedCopy (batch 13b): a reply as it is read', () => {
  it('headings, paragraphs, inline code and links, without Markdown’s marks', () => {
    const body = rendered(
      '<h3 class="x">Cause</h3>\n<p>The <strong>disk</strong> on\n<code>web-1</code> is full, see <a href="https://a.example/x" target="_blank" rel="noopener" class="y">the page</a>.</p>',
    );
    expect(renderedCopy([body])).toEqual({
      text: 'Cause\n\nThe disk on web-1 is full, see the page.',
      html: '<h3>Cause</h3>\n<p>The <strong>disk</strong> on\n<code>web-1</code> is full, see <a href="https://a.example/x">the page</a>.</p>',
    });
  });

  it('lists keep their marks and depth', () => {
    const body = rendered(
      '<ol start="3"><li>one</li><li><p>two</p><ul><li>deep</li></ul></li></ol><ul><li><input type="checkbox" checked disabled> done</li></ul>',
    );
    expect(renderedCopy([body]).text).toBe('3. one\n4. two\n  • deep\n\n• [x] done');
  });

  it('a table’s cells are apart by tabs, code keeps its lines, and the page’s own heads stay out', () => {
    const body = rendered(
      '<div class="md-frame"><div class="md-frame-head"><span>yaml</span><button>复制</button><output>已复制</output></div><pre><code>a:\n  b: 1\n</code></pre></div>' +
        '<div class="md-frame"><div class="md-frame-head"><span>表格</span></div><div><table><thead><tr><th>name</th><th>n</th></tr></thead><tbody><tr><td>web <b>1</b></td><td>2</td></tr></tbody></table></div></div>',
    );
    const copy = renderedCopy([body]);
    expect(copy.text).toBe('a:\n  b: 1\n\nname\tn\nweb 1\t2');
    expect(copy.html).toBe(
      '<pre><code>a:\n  b: 1\n</code></pre><table><thead><tr><th>name</th><th>n</th></tr></thead><tbody><tr><td>web <b>1</b></td><td>2</td></tr></tbody></table>',
    );
    // The page itself is not touched.
    expect(body.querySelectorAll('.md-frame-head')).toHaveLength(2);
  });

  it('a cell a spreadsheet would run is a text in both forms', () => {
    const body = rendered(
      '<table><tbody><tr><td><code>=A1</code></td><td>-5%</td></tr></tbody></table>',
    );
    expect(renderedCopy([body])).toEqual({
      text: "'=A1\t-5%",
      html: "<table><tbody><tr><td>'<code>=A1</code></td><td>-5%</td></tr></tbody></table>",
    });
  });

  it('white space inside a cell does not make it two', () => {
    const body = rendered(
      '<table><tbody><tr><td>x\t=A1</td><td>x&#13;=A1</td><td>x&#10;=A1</td></tr></tbody></table>',
    );
    expect(renderedCopy([body]).text).toBe('x =A1\tx\\u{D}=A1\tx =A1');
  });

  it('every form of a reply spells out what a reader cannot see', () => {
    expect(seenText('`ls \u202eab\u001b[2J`\r\n\n👨\u200d💻\u2028')).toBe(
      '`ls \\u{202E}ab\\u{1B}[2J`\r\n\n👨\u200d💻\\u{2028}',
    );
    const copy = renderedCopy([rendered('<p>pay \u202etxt\u200b 👨\u200d💻</p>')]);
    expect(copy.text).toBe('pay \\u{202E}txt\\u{200B} 👨\u200d💻');
    expect(copy.html).toBe('<p>pay \\u{202E}txt\\u{200B} 👨\u200d💻</p>');
  });

  it('a reply stored in parts is one text', () => {
    expect(renderedCopy([rendered('<p>a</p>'), rendered('<p>b</p>')]).text).toBe('a\n\nb');
  });
});

describe('writeToClipboard', () => {
  it('writes both forms, and only the text where the browser takes no other', async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { clipboard: { write, writeText } });
    await writeToClipboard({ text: 'a', html: '<p>a</p>' });
    expect(writeText).toHaveBeenLastCalledWith('a');
    vi.stubGlobal(
      'ClipboardItem',
      class {
        readonly forms: Record<string, Blob>;
        constructor(forms: Record<string, Blob>) {
          this.forms = forms;
        }
      },
    );
    await writeToClipboard({ text: 'b', html: '<p>b</p>' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys((write.mock.calls[0]?.[0][0] as { forms: object }).forms)).toEqual([
      'text/plain',
      'text/html',
    ]);
    expect(writeText).toHaveBeenCalledTimes(1);
    write.mockRejectedValueOnce(new Error('no'));
    await writeToClipboard({ text: 'c', html: '<p>c</p>' });
    expect(writeText).toHaveBeenLastCalledWith('c');
  });
});

describe('into the message box', () => {
  it('quotes line by line, and never replaces a draft', () => {
    expect(asQuote('a\n\nb\n')).toBe('> a\n>\n> b\n\n');
    expect(addToDraft('  ', '> a\n\n')).toBe('> a\n\n');
    expect(addToDraft('mine\n', '> a\n\n')).toBe('mine\n\n> a\n\n');
  });

  it('takes the selection only when all of it is in the message', () => {
    const inside = rendered('<p>first</p><p>second</p>');
    const outside = rendered('<p>other</p>');
    const select = (from: Node, to: Node) => {
      const range = document.createRange();
      range.setStart(from, 0);
      range.setEnd(to, 1);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
    };
    expect(selectionWithin([inside])).toBeNull();
    select(inside.children[0] as Node, inside.children[0] as Node);
    expect(selectionWithin([inside])).toBe('first');
    select(inside.children[1] as Node, outside.children[0] as Node);
    expect(selectionWithin([inside])).toBeNull();
  });
});
