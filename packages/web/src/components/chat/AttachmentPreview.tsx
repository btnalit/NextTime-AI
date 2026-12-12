import type { AttachmentLocator, AttachmentReadWire, AttachmentWire } from '@nexttime/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import {
  attachmentErrorText,
  isAttachmentErrorCode,
  locatorStartText,
  locatorText,
} from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToastText } from '../../lib/errors.js';
import { HttpError } from '../../lib/http-client.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';

/**
 * components/chat/AttachmentPreview (C-005 AT4d): the text of the uploader's own ready file, as the
 * agent reads it — `read_attachment`, a part at a time, from the start, and on from its `next`.
 *
 * The text is what the uploader wrote (or what a document, table or PDF was read as), so it is shown
 * as the characters it holds and never as markup: plain React text in a `<pre>`, with no Markdown,
 * no HTML and no links (docs/console-backend-followup-design-2026-12-03.md, 「附件的预览不当作 HTML
 * 执行」). This file is on review-map's 「控制台的内容渲染边界」: a change here is reviewed as one.
 *
 * Only its uploader may read it (anyone else is 403, a workspace owner included), and only once it
 * is ready, so the row offers it only then. Each read is the uploader's own call and is recorded in
 * its audit row, like any other; nothing is read until the preview is opened.
 */

export interface AttachmentPreviewProps {
  readonly http: CapabilityCaller;
  readonly attachment: AttachmentWire;
  /** The region's id, for the toggle's `aria-controls`. */
  readonly id: string;
}

export function AttachmentPreview({ http, attachment, id }: AttachmentPreviewProps) {
  const t = useT();
  const can = useRoleCan(http);
  const [parts, setParts] = useState<readonly AttachmentReadWire[]>([]);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Closed while a read is out: its answer lands nowhere.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const readPart = useCallback(
    async (locator: AttachmentLocator | undefined) => {
      // The row offers the preview only then; held here too, at the call.
      if (can('read_attachment') === false) return;
      setReading(true);
      setError(null);
      try {
        const part = await http.call<AttachmentReadWire>(
          'read_attachment',
          locator === undefined
            ? { attachmentId: attachment.id }
            : { attachmentId: attachment.id, locator },
        );
        if (live.current) setParts((before) => [...before, part]);
      } catch (err) {
        if (live.current) setError(readRefusalText(err, t));
      } finally {
        if (live.current) setReading(false);
      }
    },
    [can, http, attachment.id, t],
  );

  // Opened: the first part. The effect runs once a mount (a reopened preview reads afresh).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void readPart(undefined);
  }, [readPart]);

  // Reading on hides its button while it reads, so focus would fall to the sheet: once the part
  // is in, it moves to where that part begins (or to why it was refused). Opening the preview
  // leaves focus on its toggle.
  const readingOn = useRef(false);
  const lastWhere = useRef<HTMLParagraphElement>(null);
  const why = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: parts.length marks a part come in
  useEffect(() => {
    if (reading || !readingOn.current) return;
    readingOn.current = false;
    (error !== null ? why.current : lastWhere.current)?.focus();
  }, [reading, error, parts.length]);

  const next = parts.length === 0 ? null : (parts[parts.length - 1]?.next ?? null);
  return (
    <section
      id={id}
      className="attachment-preview"
      aria-label={t(`${attachment.filename} 的文字`, `Text of ${attachment.filename}`)}
      data-testid="attachment-preview"
    >
      <p className="attachment-preview-note">
        {t(
          '智能体读到的就是这些文字（不带格式），只有你能看到。',
          'This is the text the agent reads (no formatting); only you can see it.',
        )}
      </p>
      {parts.map((part, index) => (
        <div
          // Parts only ever append, so a part's place is its identity.
          // biome-ignore lint/suspicious/noArrayIndexKey: append-only list
          key={index}
          className="attachment-preview-part"
          data-testid="attachment-preview-part"
        >
          <p
            className="attachment-preview-where"
            tabIndex={-1}
            ref={index === parts.length - 1 ? lastWhere : undefined}
          >
            {locatorText(part.locator, t)}
          </p>
          {part.text === '' ? (
            <p className="attachment-preview-note">
              {t('这一段没有读出文字。', 'No text was read from this part.')}
            </p>
          ) : (
            <pre
              className="code-block pre-wrap attachment-preview-text"
              data-testid="attachment-preview-text"
            >
              {part.text}
            </pre>
          )}
        </div>
      ))}
      {reading ? (
        <p className="attachment-preview-note" aria-live="polite">
          {t('正在读…', 'Reading…')}
        </p>
      ) : null}
      {error !== null ? (
        <p className="chat-file-why" role="alert" tabIndex={-1} ref={why}>
          {error}
        </p>
      ) : null}
      {!reading && next !== null ? (
        <Button
          variant="ghost"
          size="s"
          onClick={() => {
            readingOn.current = true;
            void readPart(next);
          }}
          data-testid="attachment-preview-next"
        >
          {t(`从${locatorStartText(next, t)}读下去`, `Read on from ${locatorStartText(next, t)}`)}
        </Button>
      ) : null}
    </section>
  );
}

/** Why a read was refused: the attachment's own sentence for its codes (removed since, say), else
 *  the generic line. */
function readRefusalText(err: unknown, t: Translate): string {
  if (err instanceof HttpError && err.kind === 'capability_error' && err.code !== undefined) {
    if (isAttachmentErrorCode(err.code)) return attachmentErrorText(err.code, err.details, t);
  }
  return errorToastText(err, t);
}
