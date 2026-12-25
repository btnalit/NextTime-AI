import { visibleLines } from '@nexttime/shared';
import { cellForClipboard, isFormula } from './table-copy.js';

/**
 * lib/message-copy: what of a chat's message goes to the clipboard and into the message box (batch
 * 13b, docs/console/chat-design-2026-12-24.md §10.4). A reply is copied as it is read — a table's
 * cells apart by tabs, no `**` or `#` — with its formatting beside it for where that can be pasted.
 * Only a text that is stored is ever read here: the live one may hold a value the kernel has not
 * replaced yet, and has no action to copy it.
 */

export interface RenderedCopy {
  readonly text: string;
  /** The same as HTML, or `null` when there is only the text. */
  readonly html: string | null;
}

/** What the page put around the content, and is not part of it. */
const CHROME = '.md-frame-head, button, output, .visually-hidden';
const BLOCKS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'PRE',
  'TABLE',
  'BLOCKQUOTE',
  'DIV',
  'HR',
  'SECTION',
]);

/** Rendered Markdown (`.markdown-body` elements, in order) as the text a person reads, and as HTML
 *  without the page's own classes and buttons. */
export function renderedCopy(roots: readonly Element[]): RenderedCopy {
  const bodies = roots.map((root) => {
    const body = root.cloneNode(true) as Element;
    for (const el of [...body.querySelectorAll(CHROME)]) el.remove();
    spellOut(body);
    for (const cell of body.querySelectorAll('th, td')) asText(cell);
    return body;
  });
  return {
    text: bodies.map((body) => blockText(body)).join('\n\n'),
    html: bodies.map((body) => cleanHtml(body)).join('\n'),
  };
}

/** A cell a spreadsheet would run becomes a text one, in both forms. */
function asText(cell: Element): void {
  if (isFormula(cell.textContent ?? '')) cell.prepend("'");
}

/** A reply's text on its way to the clipboard or the message box, in any form: an unseen character
 *  is spelled out, so nothing travels that a reader cannot see. Only what joins an emoji or a
 *  letter stays. */
export function seenText(text: string): string {
  return text
    .split(/([\u200c\u200d])/)
    .map((part) => (/^[\u200c\u200d]$/.test(part) ? part : visibleLines(part)))
    .join('');
}

function spellOut(node: Node): void {
  if (node.nodeType === Node.TEXT_NODE) node.nodeValue = seenText(node.nodeValue ?? '');
  for (const child of node.childNodes) spellOut(child);
}

function blockText(parent: Element): string {
  const parts: string[] = [];
  let inline = '';
  const flush = () => {
    if (inline.trim() !== '') parts.push(inline.trim());
    inline = '';
  };
  for (const node of parent.childNodes) {
    if (!(node instanceof Element) || !BLOCKS.has(node.tagName)) {
      inline += inlineText(node);
      continue;
    }
    flush();
    const text = textOfBlock(node);
    if (text !== '') parts.push(text);
  }
  flush();
  return parts.join('\n\n');
}

function textOfBlock(el: Element): string {
  switch (el.tagName) {
    case 'PRE':
      return (el.textContent ?? '').replace(/\n+$/, '');
    case 'TABLE':
      return [...el.querySelectorAll('tr')]
        .map((row) =>
          [...row.children].map((cell) => cellForClipboard(inlineText(cell))).join('\t'),
        )
        .join('\n');
    case 'UL':
    case 'OL':
      return listText(el);
    case 'HR':
      return '';
    default:
      return blockText(el);
  }
}

function listText(list: Element): string {
  const first = Number(list.getAttribute('start') ?? 1);
  return [...list.children]
    .map((item, index) => {
      const mark = list.tagName === 'OL' ? `${first + index}. ` : '• ';
      const [head = '', ...rest] = blockText(item).replaceAll('\n\n', '\n').split('\n');
      return [mark + head, ...rest.map((line) => `  ${line}`)].join('\n');
    })
    .join('\n');
}

/** Text in a line. A line break in the source reads as a space, as it does on screen. */
function inlineText(node: Node): string {
  if (node instanceof Element) {
    if (node.tagName === 'BR') return '\n';
    if (node instanceof HTMLInputElement) return node.checked ? '[x]' : '[ ]';
    return [...node.childNodes].map(inlineText).join('');
  }
  return node.nodeType === Node.TEXT_NODE ? (node.textContent ?? '').replace(/\s*\n\s*/g, ' ') : '';
}

const KEPT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  A: ['href'],
  OL: ['start'],
  INPUT: ['type', 'checked', 'disabled'],
};

function cleanHtml(body: Element): string {
  for (const el of [...body.querySelectorAll('*')]) {
    if (el.tagName === 'DIV') {
      el.replaceWith(...el.childNodes);
      continue;
    }
    const kept = KEPT_ATTRIBUTES[el.tagName] ?? [];
    for (const { name } of [...el.attributes]) if (!kept.includes(name)) el.removeAttribute(name);
  }
  return body.innerHTML;
}

/** Puts it on the clipboard: both forms, or the text alone where the browser takes no other.
 *  Rejects when the browser refuses. */
export async function writeToClipboard(copy: string | RenderedCopy): Promise<void> {
  const { text, html } = typeof copy === 'string' ? { text: copy, html: null } : copy;
  if (html !== null && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return;
    } catch {
      // Only the text, then.
    }
  }
  await navigator.clipboard.writeText(text);
}

/** `text` as a quotation in the message box, with room to go on below it. */
export function asQuote(text: string): string {
  const lines = text.trim().split('\n');
  return `${lines.map((line) => (line.trim() === '' ? '>' : `> ${line}`)).join('\n')}\n\n`;
}

/** The draft with `text` after what is there already: nothing a person wrote is replaced. */
export function addToDraft(draft: string, text: string): string {
  return draft.trim() === '' ? text : `${draft.trimEnd()}\n\n${text}`;
}

/** The selected text, when the selection begins and ends inside `roots`. */
export function selectionWithin(roots: readonly Element[]): string | null {
  const selection = document.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const { startContainer, endContainer } = selection.getRangeAt(0);
  const inside = (node: Node) => roots.some((root) => root.contains(node));
  const text = selection.toString().trim();
  return text !== '' && inside(startContainer) && inside(endContainer) ? text : null;
}
