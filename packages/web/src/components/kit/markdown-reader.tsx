import { visibleText } from '@nexttime/shared';
import { useEffect, useState } from 'react';
import { downloadBlob } from '../../lib/download.js';
import { prettyJsonVisible } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import {
  type OutputText,
  looksLikeMarkdown,
  outputLeafCount,
  outputTextFileName,
  outputTexts,
} from '../../lib/output-text.js';
import { Button } from './button.js';
import { MarkdownLazy } from './markdown-lazy.js';
import { RedactedNote } from './redacted-note.js';
import { Tabs } from './tabs.js';

export interface OutputReaderProps {
  /** The output as the page shows it: masked before it gets here (`redactSensitive`). Reading,
   *  copying and downloading all use this value; nothing is read again from the kernel. */
  readonly value: unknown;
  /** First part of a downloaded file's name — the step's key. */
  readonly fileName: string;
  /** Test id of the note under a masked output (`RedactedNote`). */
  readonly redactedTestId?: string;
}

/**
 * components/kit/markdown-reader (plan 2026-12-23 B3, legacy 1183): an output with a report in it.
 * A JSON block shows a report on one endless line; here each long text field can be read as the
 * document it is, copied, or downloaded as a `.md` file. A text written as Markdown is rendered by
 * the restricted `kit/markdown` (no raw HTML, no images, http(s) and mailto links only); a log or
 * a configuration file is shown as it was written, since Markdown would eat its indents and its
 * `__names__`. 「原始数据」 is the JSON block as it always was, and all there is when the output has no
 * long text.
 */
export function OutputReader({ value, fileName, redactedTestId }: OutputReaderProps) {
  const t = useT();
  const texts = outputTexts(value);
  const [chosen, setChosen] = useState<'read' | 'raw' | null>(null);
  const view = texts.length === 0 ? 'raw' : (chosen ?? 'read');
  return (
    <div className="stack-s" data-testid="output-reader" data-view={view}>
      {texts.length > 0 ? (
        <Tabs
          ariaLabel={t('输出的显示方式', 'How the output is shown')}
          className="self-start"
          value={view}
          options={[
            { value: 'read', label: t('阅读', 'Read'), testId: 'output-reader-read' },
            { value: 'raw', label: t('原始数据', 'Raw data'), testId: 'output-reader-raw' },
          ]}
          onChange={setChosen}
        />
      ) : null}
      {view === 'read' ? (
        <>
          {texts.map((item, index) => (
            // Two fields can share a path (`{"a.b": …, "a": {"b": …}}`), so the path alone is no key.
            <ReadableText key={`${index}:${item.path}`} item={item} fileName={fileName} />
          ))}
          {outputLeafCount(value) > texts.length ? (
            <span className="text-3 text-small" data-testid="output-reader-rest">
              {t(
                '这里只列长文本，其他字段在「原始数据」里。',
                'Only the long texts are listed here; the other fields are under “Raw data”.',
              )}
            </span>
          ) : null}
        </>
      ) : (
        <pre className="code-block">{prettyJsonVisible(value)}</pre>
      )}
      <RedactedNote value={value} testId={redactedTestId} />
    </div>
  );
}

type Outcome = 'copied' | 'copy-failed' | 'download-failed';

/**
 * One long text with its own copy and download. Exported for a page that shows a single known text
 * without the rest of the output around it; `item.text` must already be masked (`redactSensitive`).
 */
export function ReadableText({
  item,
  fileName,
}: { readonly item: OutputText; readonly fileName: string }) {
  const t = useT();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const name = item.path === '' ? t('这段文本', 'this text') : visibleText(item.path);

  useEffect(() => {
    if (outcome !== 'copied') return;
    const timer = setTimeout(() => setOutcome(null), 2000);
    return () => clearTimeout(timer);
  }, [outcome]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(item.text);
      setOutcome('copied');
    } catch {
      setOutcome('copy-failed');
    }
  }

  function download(): void {
    const done = downloadBlob(
      outputTextFileName(fileName, item.path),
      item.text,
      'text/markdown;charset=utf-8',
    );
    setOutcome(done ? null : 'download-failed');
  }

  return (
    <article className="output-text" aria-label={name} data-testid="output-text">
      <header className="output-text-head">
        <span className="mono output-text-name">{item.path === '' ? null : name}</span>
        <span className="output-text-actions">
          {/* Always in the page, so its words are announced when they change. */}
          <output className="text-3 text-small" data-testid="output-text-outcome">
            {outcome === 'copied' ? t('已复制', 'Copied') : null}
            {outcome === 'copy-failed'
              ? t('浏览器不允许复制，可以下载', 'The browser refused to copy; download it instead')
              : null}
            {outcome === 'download-failed'
              ? t('这个浏览器不能下载，可以复制', 'This browser cannot download; copy it instead')
              : null}
          </output>
          <Button
            size="s"
            aria-label={t(`复制 ${name}`, `Copy ${name}`)}
            onClick={() => void copy()}
          >
            {t('复制', 'Copy')}
          </Button>
          <Button size="s" aria-label={t(`下载 ${name}`, `Download ${name}`)} onClick={download}>
            {t('下载', 'Download')}
          </Button>
        </span>
      </header>
      <div className="output-text-body">
        {looksLikeMarkdown(item.text) ? (
          <MarkdownLazy content={item.text} embedded />
        ) : (
          <pre className="output-text-plain">{item.text}</pre>
        )}
      </div>
    </article>
  );
}
