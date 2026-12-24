import { memo } from 'react';
import type { ChatMessage } from '../../lib/ws-client.js';
import { MarkdownLazy } from '../kit/markdown-lazy.js';

/**
 * components/chat/MessageBody (S8 W1-A2, audit C2): the `.message-bubble` content for one chat
 * row. `messageRole === 'assistant'` renders through `components/kit/markdown` — an LLM reply commonly
 * *contains* Markdown syntax (audit C2: a self-test report showed raw `##`/`**`/table pipes/
 * backticks). Every other role (`user`/`tool`/`system`) stays plain text: a user's own message is
 * verbatim keyboard input from the composer's `<textarea>`, not Markdown-authored, so rendering it
 * as Markdown would be both pointless and wrong (a literal `*` the user typed would turn into
 * emphasis it never meant); `tool`/`system` rows reaching this fallback (past
 * `isPendingCardMessage`/`systemStatusLineFromMessage` in `ChatPage.tsx`) are already-formatted
 * system copy, same reasoning.
 *
 * `.message-bubble` (styles/pages.css, unlayered) sets `white-space: pre-wrap` so a *plain-text*
 * message's own literal line breaks survive without a `<br>`. Markdown semantics disagree — a
 * single `\n` inside one paragraph is a soft break (collapses to a space; CommonMark), not a hard
 * one — so the assistant branch resets it back to `white-space: normal` with an inline `style`
 * (the one override that can beat an unlayered rule: `style` attributes sit outside every CSS
 * layer and always win). Markdown's own block elements (`<p>`, `<li>`, `<pre>`, …) still wrap and
 * lay out normally; `overflow-wrap: anywhere` (also on `.message-bubble`) is left alone, still
 * wrapping any long unbroken token (an id, a URL) either way. The `Suspense` fallback below
 * (before the Markdown chunk has loaded) renders the same raw text with `.pre-wrap` — so the very
 * first assistant message on a freshly-loaded page shows its text immediately, un-rendered, for
 * the one chunk-load instant, rather than nothing.
 */
export interface MessageBodyProps {
  // Named `messageRole`, not `role` — biome's `lint/a11y/useValidAriaRole` flags a JSX attribute
  // literally named `role` on *any* element, custom components included, and "assistant" etc.
  // are obviously not ARIA roles; renaming sidesteps the false positive instead of an `ignore` at
  // every call site.
  readonly messageRole: ChatMessage['role'];
  readonly text: string;
  /** The reply still being written: a breathing dot stands at its end (`.message-streaming`,
   *  styles/pages.css) and its code blocks and tables offer no copy — only a stored text, which the
   *  kernel has gone through, may reach the clipboard. */
  readonly live?: boolean;
}

/** Memoized: ChatPage re-renders on every streamed delta, and without this every earlier
 *  assistant message re-parses its Markdown each time. A history row's props (`messageRole`,
 *  `text`) keep their identity; the live row's `text` changes per delta anyway. */
export const MessageBody = memo(function MessageBody({
  messageRole,
  text,
  live = false,
}: MessageBodyProps) {
  if (messageRole !== 'assistant') {
    return <div className="message-bubble message-text">{text}</div>;
  }
  return (
    <div className="message-bubble message-text" style={{ whiteSpace: 'normal' }}>
      <MarkdownLazy content={text} copyable={!live} />
    </div>
  );
});
