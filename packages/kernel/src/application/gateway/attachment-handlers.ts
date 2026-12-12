import { type AttachmentLocator, attachmentSheetOrdinalRef } from '@nexttime/shared';
import {
  type AttachmentReader,
  type AttachmentViewer,
  attachmentParserConfigured,
  getAttachment,
  getAttachmentLimits,
  listChatAttachments,
  pushAttachment,
  readAttachmentPart,
  removeAttachment,
} from '../../application/attachment/index.js';
import { currentPrincipalId } from '../../application/chat/index.js';
import { callingTurnId } from './calling-turn.js';
import type { CapabilityHandler, CapabilityHandlerContext } from './capability-handler.js';

/**
 * application/gateway/attachment-handlers (C-005 AT1): the `attachment` group's capabilities —
 * `application/attachment` decides who may and what each does; this file resolves the caller and
 * pushes a change. The upload and the download of the original are HTTP routes of their own
 * (`interfaces/http/attachment-route.ts`), not capabilities.
 *
 * The metadata reads run on both channels: on the human channel the viewer is the authenticated
 * person, who reads any Chat they may read (a workspace owner every Chat's); on the handle channel
 * the Handle's `obo`, and only their own Chats' (§4.12). Removal and the limits are the human
 * channel's. The AuditRecord of each call is `dispatch.ts`'s; a removal also writes its own
 * (`attachment.remove`), and is pushed (`chat.attachment`) once it has committed.
 */

async function attachmentViewer(
  client: Parameters<CapabilityHandler>[0],
  ctx: CapabilityHandlerContext | undefined,
): Promise<AttachmentViewer> {
  if (ctx?.principal) return { principalId: ctx.principal.id, ownChatsOnly: false };
  return {
    principalId: ctx?.principalId || (await currentPrincipalId(client)),
    ownChatsOnly: true,
  };
}

export const listChatAttachmentsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { chatId, limit, cursor } = params as { chatId: string; limit?: number; cursor?: string };
  const viewer = await attachmentViewer(client, ctx);
  const result = await listChatAttachments(client, workspaceId, viewer, {
    chatId,
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  });
  return { result, resourceType: 'chat', resourceId: chatId };
};

export const getAttachmentHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { attachmentId } = params as { attachmentId: string };
  const viewer = await attachmentViewer(client, ctx);
  const result = await getAttachment(client, workspaceId, viewer, attachmentId);
  return { result, resourceType: 'attachment', resourceId: attachmentId };
};

/** `read_attachment` (AT2): its uploader on the human channel, or an agent for them; a read through
 *  an agent's own session is recorded on its running Turn (`callingTurnId`, `reads.ts`). */
export const readAttachmentHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { attachmentId, locator } = params as {
    attachmentId: string;
    locator?: AttachmentLocator;
  };
  const reader: AttachmentReader =
    ctx?.channel === 'human' && ctx.principal
      ? { principalId: ctx.principal.id, channel: 'human' }
      : { principalId: ctx?.principalId || (await currentPrincipalId(client)), channel: 'handle' };
  const turnId =
    reader.channel === 'handle'
      ? await callingTurnId(client, workspaceId, reader.principalId, ctx)
      : undefined;
  const { answer, sheetOrdinal } = await readAttachmentPart(
    client,
    workspaceId,
    reader,
    { attachmentId, ...(locator !== undefined ? { locator } : {}) },
    turnId,
  );
  return {
    result: answer,
    resourceType: 'attachment',
    resourceId: attachmentId,
    // The worksheet it found, by place: the audit copy holds no name (design 7.4 item 5).
    ...(locator?.kind === 'rows' && sheetOrdinal !== null
      ? {
          auditedParams: {
            ...(params as Record<string, unknown>),
            locator: { ...locator, sheet: attachmentSheetOrdinalRef(sheetOrdinal) },
          },
        }
      : {}),
  };
};

export const removeAttachmentHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { attachmentId } = params as { attachmentId: string };
  if (!ctx?.principal) {
    throw new Error(
      'remove_attachment: no resolved human principal in context (this capability is channel:"human"-only)',
    );
  }
  const { attachment, changed } = await removeAttachment(
    client,
    workspaceId,
    { principalId: ctx.principal.id, role: ctx.principal.role },
    attachmentId,
  );
  return {
    result: attachment,
    resourceType: 'attachment',
    resourceId: attachmentId,
    ...(changed
      ? {
          afterCommit: async () => {
            pushAttachment(attachment);
            return attachment;
          },
        }
      : {}),
  };
};

/** `get_attachment_limits`, for the person asking: whether they may upload an image depends on
 *  their entry agent's model (AT3); a document, table or PDF on this kernel's parser (AT4c). */
export const getAttachmentLimitsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  _params,
  ctx,
) => {
  if (!ctx?.principal) {
    throw new Error(
      'get_attachment_limits: no resolved human principal in context (this capability is channel:"human"-only)',
    );
  }
  return {
    result: await getAttachmentLimits(
      client,
      workspaceId,
      ctx.principal.id,
      attachmentParserConfigured(),
    ),
  };
};
