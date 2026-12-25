import { visibleLines, visibleText } from '@nexttime/shared';
import { type ComponentProps, type ReactNode, createContext, useContext, useRef } from 'react';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '../../lib/cn.js';
import { useT } from '../../lib/i18n.js';
import { cellForClipboard } from '../../lib/table-copy.js';
import { CopyTextButton } from './copy-text-button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './table.js';

/**
 * components/kit/markdown (S8 W1-A2, docs/development-tasks.md §5e decision F3; audit C2): the
 * one Markdown renderer for assistant chat messages — headings, bold/italic, lists, links, inline
 * code, fenced code blocks, GFM tables (via `remark-gfm`) and blockquotes, on the §5.9 tokens.
 * Deliberately restricted, not a general Markdown viewer:
 *
 * - **Never renders raw HTML.** No `rehype-raw` is wired in, and `skipHtml={false}` is passed
 *   explicitly (react-markdown's own default) so any literal HTML in the source — `<script>`,
 *   `<img onerror=…>`, a stray `<div>` — becomes an inert *text* node instead of a real element
 *   (react-markdown's `transform`: a `raw` hast node becomes `{type:'text', value}` unless
 *   `skipHtml` drops it entirely; text nodes are always React-escaped, never `dangerouslySet…`).
 *   `skipHtml` is kept `false` rather than `true` on purpose — the audit wants the raw markup
 *   *visible* as text (so a self-test report showing `##`/`**`/`` ` `` is still legible once this
 *   lands), not silently deleted.
 * - **No images.** The CSP (`deploy/caddy/Caddyfile`, read-only for this lane) already sets
 *   `img-src 'self' data:`, so a remote `![alt](https://…)` would be blocked by the browser
 *   anyway — `Img` below never emits an `<img>` at all and renders the alt text (or nothing, if
 *   there is none) as plain text instead, so the failure mode is "shows as text" rather than "a
 *   broken image icon".
 * - **Links are allowlisted by scheme**, not just sanitized: `urlTransform` accepts only
 *   `http:`/`https:`/`mailto:` (react-markdown's own `defaultUrlTransform` additionally allows
 *   `irc(s):`/`xmpp:`/relative URLs — narrower here since a chat message has no legitimate
 *   relative link target). A rejected URL becomes `''`, and `Anchor` below renders *no* `<a>` at
 *   all when `href` is empty — the link text still shows, just as plain inert text, matching the
 *   "others rendered as text" requirement (covers `javascript:`, `data:`, `vbscript:`, bare/
 *   relative paths, and anything else not on the allowlist).
 * - **Code blocks and tables stand in a frame of the renderer's own** (`Framed`): its head — the
 *   fence's language or the row count, and 「复制」 — is not part of the content, and what it copies
 *   is the text on screen.
 * - **Monospace font is inherited, not re-declared.** `styles/base.css`'s `code, pre { font-family:
 *   var(--font-mono); font-size: var(--fs-13); }` is unlayered CSS; per the CSS Cascading Layers
 *   spec (see `packages/web/README.md` "No preflight, existing pages unaffected") an unlayered
 *   declaration always beats a Tailwind utility (which lives in `layer(utilities)`) for the same
 *   property — so adding `font-mono`/`text-13` utility classes here would be silently overridden
 *   dead code. Only the properties that rule does *not* set (background, border, radius, padding,
 *   horizontal scroll) are styled with Tailwind below.
 */
export interface MarkdownProps {
  readonly content: string;
  readonly className?: string;
  /** The text sits inside a page that has its own h1 and section titles: its headings become
   *  h3–h6, at the size their level has anywhere else, so the page's outline stays one outline. An
   *  unseen character written as an entity (`&#x202E;`) reads `\u{202E}`, as it does in the text. */
  readonly embedded?: boolean;
  /** `false` for a text that is still being written: its code blocks and tables offer no copy. What
   *  can be copied is only ever a stored text — the live one may still hold a value the kernel has
   *  not replaced yet. */
  readonly copyable?: boolean;
}

const Copyable = createContext(true);

const ALLOWED_URL = /^(https?|mailto):/i;

function urlTransform(url: string): string {
  return ALLOWED_URL.test(url) ? url : '';
}

type Props<Tag extends keyof JSX.IntrinsicElements> = ComponentProps<Tag> & ExtraProps;

function Anchor({ href, children, node: _node, ...rest }: Props<'a'>) {
  if (!href) return <>{children}</>;
  return (
    <a
      {...rest}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent underline underline-offset-2 hover:text-accent-hover"
    >
      {children}
    </a>
  );
}

function Img({ alt }: Props<'img'>) {
  // Never render <img> from message content — see the module doc comment above.
  return alt ? <>{alt}</> : null;
}

/** Fenced block vs. inline span: a fenced block's `<code>` always sits inside our `Pre` (structural
 *  signal from CommonMark itself — an inline span never has a `pre` parent), and also usually
 *  carries a `language-xxx` className when a fence names a language, or spans multiple lines when
 *  it does not. The one miss (a one-line fenced block with no language tag) still renders inside
 *  `Pre`'s scroll/border box, just with the inline span's own small padding too — a cosmetic edge
 *  case, not a policy one. */
function Code({ className, children, node: _node, ...rest }: Props<'code'>) {
  const isBlock = /language-/.test(className ?? '') || String(children).includes('\n');
  if (isBlock) {
    return (
      <code {...rest} className={className}>
        {children}
      </code>
    );
  }
  return (
    <code {...rest} className={cn('md-code', className)}>
      {children}
    </code>
  );
}

/** The frame of a code block or a table: a head the renderer adds — a name and 「复制」 — above the
 *  content, which scrolls sideways inside the frame. */
function Framed({
  kind,
  title,
  copyName,
  read,
  children,
}: {
  readonly kind: 'code' | 'table';
  /** `null`: no head (a small table). */
  readonly title: string | null;
  readonly copyName: string;
  readonly read: (frame: HTMLElement) => string;
  readonly children: ReactNode;
}) {
  const copyable = useContext(Copyable);
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div className="md-frame" data-kind={kind} ref={ref}>
      {title !== null ? (
        <div className="md-frame-head">
          <span className="md-frame-title">{title}</span>
          {copyable ? (
            <CopyTextButton
              name={copyName}
              read={() => (ref.current === null ? '' : read(ref.current))}
            />
          ) : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

const codeOf = (frame: HTMLElement) =>
  (frame.querySelector('pre')?.textContent ?? '').replace(/\n$/, '');

/** Tab-separated, one line per row: what a spreadsheet takes as cells. */
const cellsOf = (frame: HTMLElement) =>
  [...frame.querySelectorAll('tr')]
    .map((row) =>
      [...row.querySelectorAll('th, td')]
        .map((cell) => cellForClipboard(cell.textContent ?? ''))
        .join('\t'),
    )
    .join('\n');

/** The language a fence names, as written; a fence without one is just 「代码」. */
function fenceLanguage(node: ExtraProps['node']): string | null {
  const code = node?.children.find((child) => child.type === 'element');
  const names = code?.type === 'element' ? code.properties.className : undefined;
  const named = Array.isArray(names)
    ? names.find((name) => String(name).startsWith('language-'))
    : undefined;
  return named === undefined
    ? null
    : visibleText(String(named).slice('language-'.length)).slice(0, 40);
}

function Pre({ children, node, ...rest }: Props<'pre'>) {
  const t = useT();
  return (
    <Framed
      kind="code"
      title={fenceLanguage(node) ?? t('代码', 'Code')}
      copyName={t('复制代码', 'Copy the code')}
      read={codeOf}
    >
      <pre {...rest}>{children}</pre>
    </Framed>
  );
}

function Blockquote({ children, node: _node, ...rest }: Props<'blockquote'>) {
  return (
    <blockquote {...rest} className="border-l-2 border-border-strong pl-3.5 text-text-2">
      {children}
    </blockquote>
  );
}

/** Shared prop shape for every heading level — `ComponentProps<'h1'>` through `'h6'` are
 *  structurally identical (`HTMLAttributes<HTMLHeadingElement>`). */
type HeadingProps = Props<'h1'>;

/** Sized by the level it was written with (`data-level`, styles/ui.css `.markdown-body`), whatever
 *  element `embedded` makes it. */
function heading(level: 1 | 2 | 3 | 4 | 5 | 6, embedded = false) {
  const Tag = `h${embedded ? (Math.min(6, level + 2) as 3 | 4 | 5 | 6) : level}` as const;
  return function Heading({ children, node: _node, ...rest }: HeadingProps) {
    return (
      <Tag {...rest} data-level={level}>
        {children}
      </Tag>
    );
  };
}

function Paragraph({ children, node: _node, ...rest }: Props<'p'>) {
  return <p {...rest}>{children}</p>;
}

function UnorderedList({ children, node: _node, ...rest }: Props<'ul'>) {
  return (
    <ul {...rest} className="list-disc pl-5">
      {children}
    </ul>
  );
}

function OrderedList({ children, node: _node, ...rest }: Props<'ol'>) {
  return (
    <ol {...rest} className="list-decimal pl-5">
      {children}
    </ol>
  );
}

function ListItem({ children, node: _node, ...rest }: Props<'li'>) {
  return <li {...rest}>{children}</li>;
}

type TableNode = NonNullable<ExtraProps['node']>;

function rowsIn(node: TableNode, section: 'thead' | 'tbody'): readonly TableNode[] {
  return node.children.flatMap((part) =>
    part.type === 'element' && part.tagName === section
      ? part.children.filter((row): row is TableNode => row.type === 'element')
      : [],
  );
}

function MarkdownTable({ children, node, ...rest }: Props<'table'>) {
  const t = useT();
  const rows = node ? rowsIn(node, 'tbody').length : 0;
  const columns = node
    ? (rowsIn(node, 'thead')[0]?.children.filter((cell) => cell.type === 'element').length ?? 0)
    : 0;
  // Three columns and four rows are taken in at a glance; a head over them is noise.
  const small = columns <= 3 && rows <= 4;
  return (
    <Framed
      kind="table"
      title={small ? null : t(`表格 · ${rows} 行`, `Table · ${rows} row${rows === 1 ? '' : 's'}`)}
      copyName={t('复制表格', 'Copy the table')}
      read={cellsOf}
    >
      <Table {...rest}>{children}</Table>
    </Framed>
  );
}

function MarkdownThead({ children, node: _node, ...rest }: Props<'thead'>) {
  return <TableHeader {...rest}>{children}</TableHeader>;
}

function MarkdownTbody({ children, node: _node, ...rest }: Props<'tbody'>) {
  return <TableBody {...rest}>{children}</TableBody>;
}

function MarkdownTr({ children, node: _node, ...rest }: Props<'tr'>) {
  return <TableRow {...rest}>{children}</TableRow>;
}

function MarkdownTh({ children, node: _node, ...rest }: Props<'th'>) {
  return <TableHead {...rest}>{children}</TableHead>;
}

function MarkdownTd({ children, node: _node, ...rest }: Props<'td'>) {
  return <TableCell {...rest}>{children}</TableCell>;
}

const components: Components = {
  a: Anchor,
  img: Img,
  code: Code,
  pre: Pre,
  blockquote: Blockquote,
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(4),
  h5: heading(5),
  h6: heading(6),
  p: Paragraph,
  ul: UnorderedList,
  ol: OrderedList,
  li: ListItem,
  table: MarkdownTable,
  thead: MarkdownThead,
  tbody: MarkdownTbody,
  tr: MarkdownTr,
  th: MarkdownTh,
  td: MarkdownTd,
};

interface TreeNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
}

/** Spells out the unseen characters that parsing brought back from entities: the text was made
 *  visible before it was parsed (`lib/output-text`). */
function spellOutUnseen(node: TreeNode): void {
  if (node.value !== undefined) node.value = visibleLines(node.value);
  for (const name of ['alt', 'title']) {
    const value = node.properties?.[name];
    if (node.properties && typeof value === 'string') node.properties[name] = visibleLines(value);
  }
  for (const child of node.children ?? []) spellOutUnseen(child);
}

/** A list in a list is two levels of the tree. A browser tab can crash on a page some thousand
 *  levels deep, so a tree past this many is not rendered: `kit/markdown-lazy` then shows the text as
 *  it was written. */
const MAX_TREE_DEPTH = 100;

function refuseTooDeep() {
  return (tree: TreeNode): void => {
    let level: readonly TreeNode[] = [tree];
    for (let depth = 0; level.length > 0; depth += 1) {
      if (depth > MAX_TREE_DEPTH) throw new Error('Markdown nested too deep to render');
      level = level.flatMap((node) => node.children ?? []);
    }
  };
}

const embeddedPlugins = [() => spellOutUnseen];

/** In a chat only code is spelled out, since it is copied to be run: a bidi override in it makes
 *  the screen read otherwise than what is copied. Prose keeps its joined emoji. */
function spellOutUnseenInCode(node: TreeNode): void {
  if (node.tagName === 'code') spellOutUnseen(node);
  else for (const child of node.children ?? []) spellOutUnseenInCode(child);
}

const chatPlugins = [() => spellOutUnseenInCode];

const embeddedComponents: Components = {
  ...components,
  h1: heading(1, true),
  h2: heading(2, true),
  h3: heading(3, true),
  h4: heading(4, true),
  h5: heading(5, true),
  h6: heading(6, true),
};

/** Renders `content` as the restricted Markdown subset described above. Safe to call with a
 *  partial, still-streaming string (an unclosed fenced code block, a half-written table row) —
 *  `remark-parse` treats unterminated constructs as plain text/best-effort rather than throwing,
 *  so a partial render never crashes; it just looks momentarily unfinished until the next chunk
 *  completes it. */
export function Markdown({ content, className, embedded = false, copyable = true }: MarkdownProps) {
  return (
    <Copyable.Provider value={copyable}>
      <ReactMarkdown
        className={cn('markdown-body break-words', className)}
        remarkPlugins={[remarkGfm, refuseTooDeep]}
        rehypePlugins={embedded ? embeddedPlugins : chatPlugins}
        skipHtml={false}
        urlTransform={urlTransform}
        components={embedded ? embeddedComponents : components}
      >
        {content}
      </ReactMarkdown>
    </Copyable.Provider>
  );
}
