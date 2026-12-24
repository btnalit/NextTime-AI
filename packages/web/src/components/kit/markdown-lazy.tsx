import { Component, type ReactNode, Suspense, lazy } from 'react';
import type { MarkdownProps } from './markdown.js';

/** `react-markdown` + `remark-gfm` would add ~191 kB raw / ~59 kB gzip to the single main chunk if
 *  imported eagerly (measured: main chunk 803.31 kB → 994.10 kB raw, 226.52 kB → 285.32 kB gzip —
 *  this app has no other code-split boundary yet), for a feature only a chat page with an
 *  assistant message, or a step output with a report in it, ever needs. `React.lazy` moves that weight into its own chunk instead
 *  (measured: `markdown-*.js` ≈189 kB raw / ≈57 kB gzip; the main chunk barely moves, 803.31 kB →
 *  805.58 kB raw), fetched only the first time a message actually needs rendering. The dynamic
 *  `import()` is memoized by `lazy()` itself, once per page load, so only the *first* assistant
 *  message on screen pays the fetch; every later one (this render or a future one) gets the
 *  already-resolved module synchronously. */
const Markdown = lazy(() => import('./markdown.js').then((mod) => ({ default: mod.Markdown })));

/** Legacy 880: the Markdown chunk is the one chunk loaded *inside* a page. Should it fail to load
 *  (a network change mid-fetch; the browser then keeps the failure for the page's lifetime), the
 *  text shows as it was written — what `Suspense` showed while it loaded — instead of the error
 *  reaching `RouteBoundary`, which would replace the whole page (on a chat, the composer's unsent
 *  draft with it). */
class PlainTextOnError extends Component<
  { readonly text: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error('[MarkdownLazy] Markdown failed to load or render; showing plain text', error);
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <span className="pre-wrap" data-markdown="unavailable">
          {this.props.text}
        </span>
      );
    }
    return this.props.children;
  }
}

/** Fifty quotes, lists or footnotes opened inside each other on one line. Nobody writes that, and
 *  the parser slows with every level; `kit/markdown` refuses a depth built up over several lines. A
 *  footnote's name holds no bare `[`, as in the parser: allowing one made every `[^` a new start. */
const NESTED_TOO_DEEP =
  /(?:(?:>|[*+-][ \t]|\d{1,9}[.)][ \t]|(?<!\\)\[\^(?:\\.|[^[\]\\\s]){1,999}\]:)[ \t]*){50}/;

export function isNestedTooDeep(text: string): boolean {
  return NESTED_TOO_DEEP.test(text);
}

/**
 * components/kit/markdown-lazy: `kit/markdown`, its chunk fetched the first time some text needs
 * it. The text shows as written (`.pre-wrap`) until the chunk has loaded, and stays that way when
 * it cannot be, or when it is nested too deep to render. Chat messages (`chat/MessageBody`) and step outputs (`kit/markdown-reader`) read
 * through it.
 */
export function MarkdownLazy(props: MarkdownProps) {
  if (isNestedTooDeep(props.content)) {
    return (
      <span className="pre-wrap" data-markdown="too-deep">
        {props.content}
      </span>
    );
  }
  return (
    <PlainTextOnError text={props.content}>
      <Suspense fallback={<span className="pre-wrap">{props.content}</span>}>
        <Markdown {...props} />
      </Suspense>
    </PlainTextOnError>
  );
}
