import http from 'node:http';
import {
  ATTACHMENT_PARSER_CATEGORY_HEADER,
  ATTACHMENT_PARSER_HEALTH_PATH,
  ATTACHMENT_PARSER_LIMITS,
  ATTACHMENT_PARSER_PARSE_PATH,
  type AttachmentParseResult,
  type AttachmentParserCategory,
  attachmentParseResultSchemaFor,
} from '@nexttime/shared';

/**
 * adapters/attachment-parser (C-005 AT4c; docs/attachment-parser-design-2026-12-11.md §6.2, 7.2):
 * the kernel's client of the attachment parser — HTTP/1.1 on the Unix socket the parser's
 * container shares with the kernel read-only. One file per call; the processor sends one at a
 * time. The file's bytes and its category are all it sends: never its name, its uploader or its
 * workspace.
 *
 * The kernel asks before it sends the file (`Expect: 100-continue`), and sends it only once the
 * parser said 100. A parser that refuses (busy, over the size) closes the connection without
 * reading the body; a client already writing it could get a write error instead of the refusal,
 * and take a file nobody read for one that brought the parser down.
 *
 * What a call comes to ({@link AttachmentParseAttempt}) is what the processor decides by:
 *   - `answered`: a 200 whose body is the protocol's answer for this category
 *     (`attachmentParseResultSchemaFor`, strict) — not yet trusted beyond that (I-AP3);
 *   - `not_reached`: the parser did not take the file — no socket, the connection refused, lost or
 *     silent before the parser said 100, or an answer other than 200 (400, 413, 503 busy or
 *     starting: not about this file). The file is not counted as handed over;
 *   - `no_answer`: the parser took the file and no answer came back — the connection lost, or no
 *     answer within the read time. This file may be what brought the parser down, so it counts;
 *   - `bad_answer`: a 200 that is over `ATTACHMENT_PARSER_LIMITS.responseBytes` (never read past
 *     it), not JSON, or not the protocol. The file fails (`damaged`).
 *
 * Nothing here logs, and no attempt carries a message from the parser, the JSON reader or the
 * schema (I-AP6): each can echo the answer — a half-written answer's text, an extra key's name.
 * The kinds and numbers in an attempt are all a log line may name.
 */

export type AttachmentParseAttempt =
  | { readonly kind: 'answered'; readonly result: AttachmentParseResult }
  /** `not_taken`: connected, then lost or silent before the parser said 100. */
  | { readonly kind: 'not_reached'; readonly why: 'not_connected' | 'not_taken' }
  | { readonly kind: 'not_reached'; readonly why: 'status'; readonly status: number }
  | { readonly kind: 'no_answer'; readonly why: 'lost' | 'timed_out' }
  | {
      readonly kind: 'bad_answer';
      readonly why: 'too_large' | 'not_json' | 'not_the_protocol';
    };

/** The parser, as the kernel uses it (tests give a fake). */
export interface AttachmentParserPort {
  /** Hands one file to the parser (see the module comment). Never throws. */
  parse(category: AttachmentParserCategory, bytes: Uint8Array): Promise<AttachmentParseAttempt>;
  /** Whether the parser's own process answers `GET /healthz` with 200 (design 7.6). Never
   *  throws. */
  healthy(): Promise<boolean>;
}

export interface AttachmentParserClientOptions {
  /** The parser's socket, as the kernel's read-only mount shows it. */
  readonly socketPath: string;
  /** How long to wait for an answer once the request is out: the parse time plus a margin
   *  (`attachmentParseReadTimeoutMs`), so a slow file is the parser's `timed_out`. */
  readonly readTimeoutMs: number;
  /** The most of an answer read (`ATTACHMENT_PARSER_LIMITS.responseBytes`; tests pass less). */
  readonly maxResponseBytes?: number;
  /** How long `healthy()` waits. */
  readonly healthTimeoutMs?: number;
}

export const DEFAULT_ATTACHMENT_PARSER_HEALTH_TIMEOUT_MS = 5_000;

export function createAttachmentParserClient(
  options: AttachmentParserClientOptions,
): AttachmentParserPort {
  const maxResponseBytes = options.maxResponseBytes ?? ATTACHMENT_PARSER_LIMITS.responseBytes;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_ATTACHMENT_PARSER_HEALTH_TIMEOUT_MS;

  function parse(
    category: AttachmentParserCategory,
    bytes: Uint8Array,
  ): Promise<AttachmentParseAttempt> {
    return new Promise((resolve) => {
      let connected = false;
      // The parser said 100: from here on the file is being sent.
      let handedOver = false;
      let settled = false;
      const request = http.request({
        socketPath: options.socketPath,
        path: ATTACHMENT_PARSER_PARSE_PATH,
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          [ATTACHMENT_PARSER_CATEGORY_HEADER]: category,
          expect: '100-continue',
        },
      });
      const done = (attempt: AttachmentParseAttempt) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.destroy();
        resolve(attempt);
      };
      const unanswered = (why: 'lost' | 'timed_out') =>
        done(
          handedOver
            ? { kind: 'no_answer', why }
            : { kind: 'not_reached', why: connected ? 'not_taken' : 'not_connected' },
        );
      const lost = () => unanswered('lost');
      const timer = setTimeout(() => unanswered('timed_out'), options.readTimeoutMs);
      request.on('socket', (socket) => {
        if (!socket.connecting) connected = true;
        else
          socket.once('connect', () => {
            connected = true;
          });
      });
      request.on('continue', () => {
        if (settled) return;
        handedOver = true;
        request.end(bytes);
      });
      request.on('error', lost);
      request.on('close', lost);
      request.on('response', (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          done({ kind: 'not_reached', why: 'status', status });
          return;
        }
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxResponseBytes) {
          done({ kind: 'bad_answer', why: 'too_large' });
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxResponseBytes) {
            done({ kind: 'bad_answer', why: 'too_large' });
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', lost);
        response.on('end', () => {
          if (!response.complete) {
            lost();
            return;
          }
          let answer: unknown;
          try {
            answer = JSON.parse(Buffer.concat(chunks, received).toString('utf8'));
          } catch {
            done({ kind: 'bad_answer', why: 'not_json' });
            return;
          }
          const checked = attachmentParseResultSchemaFor(category).safeParse(answer);
          done(
            checked.success
              ? { kind: 'answered', result: checked.data }
              : { kind: 'bad_answer', why: 'not_the_protocol' },
          );
        });
      });
      request.flushHeaders();
    });
  }

  function healthy(): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const request = http.request({
        socketPath: options.socketPath,
        path: ATTACHMENT_PARSER_HEALTH_PATH,
        method: 'GET',
        agent: false,
      });
      const done = (answer: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.destroy();
        resolve(answer);
      };
      const timer = setTimeout(() => done(false), healthTimeoutMs);
      request.on('error', () => done(false));
      request.on('close', () => done(false));
      request.on('response', (response) => {
        response.resume();
        done(response.statusCode === 200);
      });
      request.end();
    });
  }

  return { parse, healthy };
}
