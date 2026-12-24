// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactSensitive } from '../../lib/format.js';
import { OutputReader } from './markdown-reader.js';

const REPORT =
  '# 巡检报告\n\n**一切正常**\n\n口令是 [redacted]\n\n<b>原样</b> ![图](https://x.test/a.png)';

const downloads: { name: string; blob: Blob }[] = [];

beforeEach(() => {
  downloads.length = 0;
  let last: Blob | null = null;
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => {
        last = blob;
        return 'blob:x';
      },
      revokeObjectURL: () => {},
    }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    if (last) downloads.push({ name: this.download, blob: last });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
}

describe('kit/markdown-reader OutputReader', () => {
  it('an output with no long text is the JSON block alone', () => {
    render(<OutputReader value={{ hosts: ['web-1'] }} fileName="scan" />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByTestId('output-reader').querySelector('pre')?.textContent).toContain(
      'web-1',
    );
  });

  it('a report opens rendered, and 原始数据 shows the whole JSON', async () => {
    render(<OutputReader value={{ report: REPORT, risk: 'low' }} fileName="scan" />);
    const text = await screen.findByTestId('output-text');
    await waitFor(() => expect(text.querySelector('h3')?.textContent).toBe('巡检报告'));
    // No raw HTML, no image: both read as text.
    expect(text.querySelector('b, img')).toBeNull();
    expect(text.textContent).toContain('<b>原样</b>');
    expect(screen.getByTestId('output-reader-rest')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '原始数据' }));
    expect(screen.queryByTestId('output-text')).toBeNull();
    const raw = screen.getByTestId('output-reader').querySelector('pre');
    expect(raw?.textContent).toContain('"risk": "low"');
    expect(raw?.textContent).toContain('# 巡检报告\\n\\n');
  });

  it('a text that is not Markdown reads exactly as it was written, beside a report too', async () => {
    const log = 'def __init__(self):\n    self.state = "*ok*"   # 12:01\n\n- done';
    render(<OutputReader value={{ report: REPORT, log }} fileName="scan" />);
    expect(screen.getByTestId('output-reader').getAttribute('data-view')).toBe('read');
    const [report, plain] = screen.getAllByTestId('output-text');
    await waitFor(() => expect(report?.querySelector('h3')).toBeTruthy());
    expect(plain?.querySelector('pre')?.textContent).toBe(log);
    expect(plain?.querySelector('em, strong, li')).toBeNull();
    expect(screen.queryByTestId('output-reader-rest')).toBeNull();
  });

  it('copies and downloads exactly the masked text the page was given', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    // A field named after a secret is masked before the reader sees it, long or not.
    const value = redactSensitive({
      report: REPORT,
      api_token: `line one\n${'s3cr3t'.repeat(40)}`,
    });
    render(<OutputReader value={value} fileName="scan" redactedTestId="masked" />);
    expect(screen.getAllByTestId('output-text')).toHaveLength(1);
    expect(screen.getByTestId('masked')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^复制 report$/ }));
    await waitFor(() =>
      expect(screen.getByTestId('output-text-outcome').textContent).toBe('已复制'),
    );
    expect(writeText).toHaveBeenCalledWith(REPORT);

    fireEvent.click(screen.getByRole('button', { name: /^下载 report$/ }));
    expect(downloads.map((item) => item.name)).toEqual(['scan-report.md']);
    expect(downloads[0]?.blob.type).toBe('text/markdown;charset=utf-8');
    expect(await readBlob(downloads[0]?.blob as Blob)).toBe(REPORT);
  });

  it('spells out an unseen character written as an entity', async () => {
    const report = '## 报告\n\n甲&#x202E;乙 ![图&#x200B;](https://x.test/a.png)';
    render(<OutputReader value={{ report }} fileName="scan" />);
    const text = await screen.findByTestId('output-text');
    await waitFor(() => expect(text.querySelector('h4')).toBeTruthy());
    expect(text.textContent).toContain('甲\\u{202E}乙 图\\u{200B}');
  });

  it('shows both of two fields that share a path', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <OutputReader value={{ 'a.b': '# 甲\n正文', a: { b: '# 乙\n正文' } }} fileName="scan" />,
    );
    expect(await screen.findAllByTestId('output-text')).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });

  it('says so when the browser refuses to copy', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    render(<OutputReader value={{ report: REPORT }} fileName="scan" />);
    const text = screen.getByTestId('output-text');
    fireEvent.click(within(text).getByRole('button', { name: /^复制 report$/ }));
    await waitFor(() => expect(text.textContent).toContain('浏览器不允许复制，可以下载'));
  });
});
