import { visibleLines } from '@nexttime/shared';

/**
 * lib/output-text: the long texts inside a JSON output (a step's `output`) — a report handed back
 * as one string field, which a JSON block shows on one line with every line break as `\n`. What a
 * person reads, copies or downloads of such a field is one and the same string: the value the page
 * was given (already masked), an unseen character spelled out as `\u{XXXX}` (`visibleLines`).
 */
export interface OutputText {
  /** Where the text sits in the output: `report`, `sections[0].body`; '' for the output itself. */
  readonly path: string;
  readonly text: string;
}

/** A text worth its own view: it breaks into lines, or a single line runs past a few rows. */
const LONG_LINE = 160;

function isLongText(value: string): boolean {
  const text = value.trim();
  return text.length >= LONG_LINE || /\S[^\S\n]*\n[\s]*\S/.test(text);
}

/** Every long text in `value`, in the order the JSON block lists them. */
export function outputTexts(value: unknown, path = ''): OutputText[] {
  if (typeof value === 'string') {
    return isLongText(value) ? [{ path, text: visibleLines(value) }] : [];
  }
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => outputTexts(item, `${path}[${index}]`));
  }
  return Object.entries(value).flatMap(([key, item]) =>
    outputTexts(item, path === '' ? key : `${path}.${key}`),
  );
}

/** How many values `value` holds, an empty object or list counting as one: more than its long texts
 *  means the output says something else too. */
export function outputLeafCount(value: unknown): number {
  if (value === null || typeof value !== 'object') return 1;
  const items = Object.values(value);
  return items.length === 0 ? 1 : items.reduce((sum, item) => sum + outputLeafCount(item), 0);
}

/** Whether a text is written as Markdown — it has a heading, a table, a code fence or bold words.
 *  A log or a configuration file usually has none of them and is shown as it was written; a single
 *  `#` does not count, since that is how a script or a YAML file writes a comment.
 *  Every blank run stays on its line and is matched once: this runs on each render, and `\s*` twice
 *  in a row took minutes over a terminal's output padded with spaces. */
export function looksLikeMarkdown(text: string): boolean {
  return /^#{2,6} \S|^[^\S\n]*(?:\|[^\S\n]*)?:?-{3,}:?[^\S\n]*\||^[^\S\n]*```|\*\*[^*\n]+\*\*/m.test(
    text,
  );
}

/** `<name>-<path>.md`, only characters every file system takes; `output.md` when nothing is left. */
export function outputTextFileName(name: string, path: string): string {
  const safe = `${name}-${path}`
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${safe || 'output'}.md`;
}
