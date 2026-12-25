import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { MessageBody } from './MessageBody.js';

/** components/chat/UserMessageText: what a person sent, as they typed it. Past eight lines it is
 *  cut (`.message-clamp`, pages.css) with 「展开」 under it — a pasted log does not push the reply
 *  off the screen. Whether it runs past is measured, since a line is as long as the column. */
export function UserMessageText({ text }: { readonly text: string }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `text` is what is measured
  useLayoutEffect(() => {
    const el = box.current?.querySelector('.message-text');
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);

  return (
    <div className="message-user-body" data-clamped={!open || undefined} ref={box}>
      <MessageBody messageRole="user" text={text} />
      {long ? (
        <button
          type="button"
          className="text-action"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          data-testid="message-expand"
        >
          {open ? t('收起', 'Show less') : t('展开', 'Show all')}
        </button>
      ) : null}
    </div>
  );
}
