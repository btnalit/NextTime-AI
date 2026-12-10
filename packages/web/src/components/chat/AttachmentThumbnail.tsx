import type { AttachmentWire } from '@nexttime/shared';
import { useState } from 'react';
import { fitWithin } from '../../lib/attachments.js';
import { useT } from '../../lib/i18n.js';

/** How large a thumbnail is drawn: under the message that carried the image, and in the box. */
const BOXES = {
  message: { width: 200, height: 150 },
  draft: { width: 48, height: 48 },
} as const;

export interface AttachmentThumbnailProps {
  readonly attachment: AttachmentWire;
  /** Where its original downloads for this viewer (`AttachmentTransport.attachmentContentUrl`). */
  readonly url: string;
  readonly size: keyof typeof BOXES;
}

/**
 * components/chat/AttachmentThumbnail (C-005 AT3): an image's own picture, small, so the person
 * sees which image a message carries — drawn from the same address its download is, so only where
 * that downloads: for its uploader, once it is ready, signed in with an account (the address is the
 * page's own origin, which the console's content policy already lets images load from). The
 * stored original is what is drawn, not what the model was given (only the picture, design 4.16).
 * Drawn at the width × height its check read, scaled to fit, so nothing jumps as it loads; if it
 * does not load, nothing is drawn and the file's name still says what it is.
 */
export function AttachmentThumbnail({ attachment, url, size }: AttachmentThumbnailProps) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  const box = BOXES[size];
  const width = attachment.summary?.width ?? null;
  const height = attachment.summary?.height ?? null;
  const drawn = width !== null && height !== null ? fitWithin(width, height, box) : null;
  return (
    <img
      className={`attachment-thumb attachment-thumb-${size}`}
      src={url}
      alt={t(`图片：${attachment.filename}`, `Image: ${attachment.filename}`)}
      width={drawn?.width}
      height={drawn?.height}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      data-testid="attachment-thumb"
    />
  );
}
