import { ATTACHMENT_FILENAME_MAX_CHARS, ATTACHMENT_FILE_BYTES_CEILING } from '@nexttime/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withWorkspace } from '../../adapters/db/pool.js';
import {
  AttachmentUploadError,
  attachmentParserConfigured,
  downloadAttachment,
  isAttachmentFilename,
  kickAttachmentProcessing,
  pushAttachment,
  uploadAttachment,
} from '../../application/attachment/index.js';
import {
  ForbiddenError,
  type ResolveCallerDeps,
  resolveRequestCaller,
} from '../../application/gateway/index.js';
import {
  CSRF_HEADER,
  WORKSPACE_COOKIE,
  WORKSPACE_HEADER,
  parseCookieHeader,
} from '../../application/identity/index.js';
import { type ErrorMapping, mapCapabilityError } from './capability-route.js';

/**
 * interfaces/http/attachment-route (C-005 AT1; docs/console-backend-followup-design-2026-12-03.md
 * §4.10): the two attachment routes a capability call cannot be — the bytes of a file do not fit a
 * JSON body.
 *
 *   - `POST /api/attachments?chatId=…&filename=…`: the raw bytes of one file, into the caller's own
 *     Chat (`application/attachment` `uploadAttachment`). Answers `{ok: true, result:
 *     AttachmentUploadResultWire}`, or `{ok: false, error}` at the contract's statuses
 *     (`ATTACHMENT_UPLOAD_ERROR_STATUS`: 415 unsupported_type, 413 too_large, 409 quota_exceeded;
 *     404 not_found and 409 chat_archived for the Chat; 400 invalid_params for the query, and
 *     credentials_in_text / redacted_text_submitted for a file name holding a suspected
 *     credential or the mark a read put where one stood).
 *   - `GET /api/attachments/:id/content`: the original, to its uploader alone, as a download the
 *     browser neither sniffs nor renders (`X-Content-Type-Options: nosniff`, `Content-Disposition:
 *     attachment`, `Cache-Control: no-store`). Errors as the capability route answers them.
 *
 * Both are a person's: credentials as `/api/cap/*` (an API key, or the console session with the
 * workspace selector), and a Handle is refused (403) — an agent never uploads, and reads content
 * only through `read_attachment` (AT2). The upload, a write, needs the CSRF header on the cookie
 * path; the download is a navigation a browser cannot add a header to, and writes nothing but its
 * audit row. The caller is resolved before the upload's body is read, so nobody unauthenticated
 * makes the kernel receive a file. Agent containers never reach either: the `workers` plane guard
 * admits only `/api/cap/*` (interfaces/source-binding).
 *
 * Every content type is read as raw bytes here (this scope's only parser): a browser that sends a
 * text file as `text/plain` must not have it decoded, and what the file is is judged from its
 * bytes, never from the header (`application/attachment/sniff.ts`). The route's body limit is the
 * ceiling any setting may raise a file's limit to; the platform's limit for the file's category is
 * held after the body is read (413 too_large either way).
 */

export type AttachmentRouteDeps = ResolveCallerDeps;

interface UploadCaller {
  readonly workspaceId: string;
  readonly principalId: string;
}

const uploadCallers = new WeakMap<FastifyRequest, UploadCaller>();

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function personCaller(
  request: FastifyRequest,
  deps: AttachmentRouteDeps,
  requireCsrfHeader: boolean,
): Promise<UploadCaller> {
  const caller = await resolveRequestCaller(
    {
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
      workspaceId:
        firstHeaderValue(request.headers[WORKSPACE_HEADER]) ??
        parseCookieHeader(request.headers.cookie).get(WORKSPACE_COOKIE),
      requestedWith: firstHeaderValue(request.headers[CSRF_HEADER]),
      requireCsrfHeader,
    },
    deps,
  );
  if (caller.channel !== 'human') {
    throw new ForbiddenError('attachments are uploaded and downloaded by a person, not an agent');
  }
  return { workspaceId: caller.principal.workspaceId, principalId: caller.principal.id };
}

function mapAttachmentRouteError(err: unknown): ErrorMapping {
  if (err instanceof AttachmentRouteParamError) return err.mapping;
  if (err instanceof AttachmentUploadError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: { ...err.details } } : {}),
    };
  }
  if ((err as { code?: unknown }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return {
      status: 413,
      code: 'too_large',
      message: `the file is larger than ${ATTACHMENT_FILE_BYTES_CEILING} bytes`,
      details: { limitBytes: ATTACHMENT_FILE_BYTES_CEILING },
    };
  }
  return mapCapabilityError(err, 'upload_attachment');
}

function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  err: unknown,
): FastifyReply {
  const mapped = mapAttachmentRouteError(err);
  // As the capability route: the error's class, code and status — never its message or the body.
  request.log.error({
    route,
    errorName: err instanceof Error ? err.name : typeof err,
    code: mapped.code,
    status: mapped.status,
  });
  return reply.code(mapped.status).send({
    ok: false,
    error:
      mapped.details === undefined
        ? { code: mapped.code, message: mapped.message }
        : { code: mapped.code, message: mapped.message, details: mapped.details },
  });
}

const invalidParams = (message: string): ErrorMapping => ({
  status: 400,
  code: 'invalid_params',
  message,
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `filename*=` (RFC 6266 / 8187) carries the name as it was uploaded; `filename=` an ASCII
 *  stand-in for a client that reads only that. Neither can end the header: the name has no
 *  control character (core 0067), and the quoted one no quote or backslash. */
export function attachmentContentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function registerAttachmentRoutes(app: FastifyInstance, deps: AttachmentRouteDeps): void {
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: ATTACHMENT_FILE_BYTES_CEILING },
      (_request, body, done) => done(null, body),
    );
    scope.setErrorHandler((err, request, reply) =>
      sendError(request, reply, 'attachment.upload', err),
    );

    scope.post(
      '/api/attachments',
      {
        bodyLimit: ATTACHMENT_FILE_BYTES_CEILING,
        // Who is asking, before a byte of the body is read.
        onRequest: async (request, reply) => {
          try {
            uploadCallers.set(request, await personCaller(request, deps, true));
          } catch (err) {
            return sendError(request, reply, 'attachment.upload', err);
          }
        },
      },
      async (request, reply) => {
        const caller = uploadCallers.get(request);
        if (caller === undefined) throw new Error('attachment upload: no caller resolved');
        const query = request.query as Record<string, unknown>;
        const chatId = query.chatId;
        const filename = query.filename;
        if (typeof chatId !== 'string' || !UUID_PATTERN.test(chatId)) {
          return sendError(request, reply, 'attachment.upload', invalidError('chatId'));
        }
        if (typeof filename !== 'string' || !isAttachmentFilename(filename)) {
          return sendError(request, reply, 'attachment.upload', invalidError('filename'));
        }
        const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        try {
          const outcome = await withWorkspace(deps.pool, caller, (client) =>
            uploadAttachment(
              client,
              caller.workspaceId,
              caller.principalId,
              { chatId, filename, bytes },
              { parserConfigured: attachmentParserConfigured() },
            ),
          );
          if (outcome.created) {
            pushAttachment(outcome.attachment);
            // C-005 AT2: screened and read now, after the upload committed (`processing.ts`).
            kickAttachmentProcessing({
              workspaceId: caller.workspaceId,
              attachmentId: outcome.attachment.id,
              uploadedBy: caller.principalId,
              category: outcome.attachment.category,
            });
          }
          return reply.code(200).send({
            ok: true,
            result: { attachment: outcome.attachment, duplicate: outcome.duplicate },
          });
        } catch (err) {
          return sendError(request, reply, 'attachment.upload', err);
        }
      },
    );

    scope.get('/api/attachments/:id/content', async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const caller = await personCaller(request, deps, false);
        if (!UUID_PATTERN.test(id)) {
          return sendError(request, reply, 'attachment.download', invalidError('id'));
        }
        const content = await withWorkspace(deps.pool, caller, (client) =>
          downloadAttachment(client, caller.workspaceId, caller.principalId, id),
        );
        return reply
          .code(200)
          .header('Content-Type', content.attachment.mediaType)
          .header('Content-Length', String(content.bytes.length))
          .header('Content-Disposition', attachmentContentDisposition(content.attachment.filename))
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'no-store')
          .send(content.bytes);
      } catch (err) {
        return sendError(request, reply, 'attachment.download', err);
      }
    });
  });
}

/** A query or path parameter the route does not take — 400 `invalid_params`, nothing read. */
class AttachmentRouteParamError extends Error {
  readonly mapping: ErrorMapping;
  constructor(mapping: ErrorMapping) {
    super(mapping.message);
    this.name = 'AttachmentRouteParamError';
    this.mapping = mapping;
  }
}

function invalidError(param: 'chatId' | 'filename' | 'id'): AttachmentRouteParamError {
  return new AttachmentRouteParamError(
    invalidParams(
      param === 'filename'
        ? `filename: 1 to ${ATTACHMENT_FILENAME_MAX_CHARS} characters, no control character and no / or \\`
        : `${param}: a uuid`,
    ),
  );
}
