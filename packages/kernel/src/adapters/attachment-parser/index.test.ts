import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ATTACHMENT_PARSER_CATEGORY_HEADER } from '@nexttime/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AttachmentParseAttempt, createAttachmentParserClient } from './index.js';

/**
 * adapters/attachment-parser (C-005 AT4c, design 6.2, 7.2): against a fake parser on a real Unix
 * socket. The file's bytes and category are all that is sent; what a call comes to is answered,
 * not reached (no socket, refused, not 200), no answer (lost after sending, or past the read time),
 * or a bad answer (too large, not JSON, not the protocol) — and an attempt carries no text of the
 * answer, so nothing a log line names from it can echo the file (I-P6).
 */

const PARSED = {
  protocol: 1,
  outcome: 'parsed',
  reason: null,
  units: [
    { kind: 'page', number: 1, text: 'one' },
    { kind: 'page', number: 2, text: 'two' },
  ],
};

type Handler = (request: http.IncomingMessage, response: http.ServerResponse) => void;

let dir: string;
let socketPath: string;
let server: http.Server | null = null;
let received: { headers: http.IncomingHttpHeaders; body: Buffer; url: string }[] = [];

async function serve(handler: Handler): Promise<void> {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        headers: request.headers,
        body: Buffer.concat(chunks),
        url: request.url ?? '',
      });
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
}

const json =
  (body: unknown, status = 200): Handler =>
  (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

const client = (overrides: { readTimeoutMs?: number; maxResponseBytes?: number } = {}) =>
  createAttachmentParserClient({ socketPath, readTimeoutMs: 2_000, ...overrides });

const bytes = Buffer.from('%PDF-1.7 fake file');

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'parser-client-'));
  socketPath = path.join(dir, 'parser.sock');
  received = [];
});

afterEach(async () => {
  const running = server;
  server = null;
  if (running !== null) {
    running.closeAllConnections();
    await new Promise<void>((resolve) => running.close(() => resolve()));
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('createAttachmentParserClient — parse', () => {
  it('sends the bytes and the category alone, and takes a protocol answer', async () => {
    await serve(json(PARSED));
    expect(await client().parse('pdf', bytes)).toEqual({ kind: 'answered', result: PARSED });
    const [request] = received;
    expect(request?.url).toBe('/v1/parse');
    expect(request?.body.equals(bytes)).toBe(true);
    expect(request?.headers['content-length']).toBe(String(bytes.length));
    expect(request?.headers['content-type']).toBe('application/octet-stream');
    expect(request?.headers[ATTACHMENT_PARSER_CATEGORY_HEADER]).toBe('pdf');
    // Nothing that names the file, its uploader or its workspace.
    expect(Object.keys(request?.headers ?? {}).sort()).toEqual(
      [
        'connection',
        'content-length',
        'content-type',
        'host',
        ATTACHMENT_PARSER_CATEGORY_HEADER,
      ].sort(),
    );
  });

  it('takes encrypted and unreadable as answers', async () => {
    await serve((request, response) => {
      const encrypted = received.length === 1;
      json(
        encrypted
          ? { protocol: 1, outcome: 'encrypted', reason: null, units: [] }
          : { protocol: 1, outcome: 'unreadable', reason: 'over_limit', units: [] },
      )(request, response);
    });
    expect(await client().parse('document', bytes)).toMatchObject({
      kind: 'answered',
      result: { outcome: 'encrypted' },
    });
    expect(await client().parse('table', bytes)).toMatchObject({
      kind: 'answered',
      result: { outcome: 'unreadable', reason: 'over_limit' },
    });
  });

  it('no socket, or a refused one, is not reached', async () => {
    expect(await client().parse('pdf', bytes)).toEqual({
      kind: 'not_reached',
      why: 'not_connected',
    });
    // A socket file nobody listens on (the parser's process gone, the file left).
    await serve(json(PARSED));
    const running = server as http.Server;
    server = null;
    await new Promise<void>((resolve) => running.close(() => resolve()));
    expect(await client().parse('pdf', bytes)).toMatchObject({ kind: 'not_reached' });
  });

  it('any answer but 200 is not reached — busy, starting, over the request size, sent wrong', async () => {
    let status = 503;
    await serve((request, response) => json({ busy: true }, status)(request, response));
    for (const next of [503, 413, 400, 500]) {
      status = next;
      expect(await client().parse('pdf', bytes)).toEqual({
        kind: 'not_reached',
        why: 'status',
        status: next,
      });
    }
  });

  it('a connection lost after sending, or an answer cut short, is no answer', async () => {
    await serve((request) => request.socket.destroy());
    expect(await client().parse('pdf', bytes)).toEqual({ kind: 'no_answer', why: 'lost' });
  });

  it('an answer cut short is no answer, never half an answer', async () => {
    await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      response.write('{"protocol":1,"outcome":"parsed"');
      setTimeout(() => response.socket?.destroy(), 20);
    });
    expect(await client().parse('pdf', bytes)).toEqual({ kind: 'no_answer', why: 'lost' });
  });

  it('no answer within the read time is no answer', async () => {
    await serve(() => {});
    const started = Date.now();
    expect(await client({ readTimeoutMs: 200 }).parse('pdf', bytes)).toEqual({
      kind: 'no_answer',
      why: 'timed_out',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('an answer over the most it reads is a bad answer, declared or streamed', async () => {
    const big = JSON.stringify({
      ...PARSED,
      units: [{ kind: 'page', number: 1, text: 'x'.repeat(5_000) }],
    });
    await serve(json(big));
    expect(await client({ maxResponseBytes: 1_000 }).parse('pdf', bytes)).toEqual({
      kind: 'bad_answer',
      why: 'too_large',
    });
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
    rmSync(socketPath, { force: true });
    await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      for (let part = 0; part < 10; part += 1) response.write('x'.repeat(500));
      response.end();
    });
    expect(await client({ maxResponseBytes: 1_000 }).parse('pdf', bytes)).toEqual({
      kind: 'bad_answer',
      why: 'too_large',
    });
  });

  it('an answer that is not JSON, or not the protocol, is a bad answer that names nothing of it', async () => {
    const MARKER = 'MARKER_7f3a_secret_text';
    const answers: unknown[] = [
      `{"protocol":1,"outcome":"parsed","units":[{"kind":"page","number":1,"text":"${MARKER}`,
      { ...PARSED, [MARKER]: true },
      { ...PARSED, units: [{ kind: 'page', number: 2, text: MARKER }] },
      { ...PARSED, units: [{ kind: 'sheet', ordinal: 1, name: MARKER, text: 'a' }] },
      { ...PARSED, protocol: 2 },
    ];
    let at = 0;
    await serve((request, response) => json(answers[at++])(request, response));
    const attempts: AttachmentParseAttempt[] = [];
    for (let index = 0; index < answers.length; index += 1) {
      attempts.push(await client().parse('pdf', bytes));
    }
    expect(attempts).toEqual([
      { kind: 'bad_answer', why: 'not_json' },
      { kind: 'bad_answer', why: 'not_the_protocol' },
      { kind: 'bad_answer', why: 'not_the_protocol' },
      { kind: 'bad_answer', why: 'not_the_protocol' },
      { kind: 'bad_answer', why: 'not_the_protocol' },
    ]);
    expect(JSON.stringify(attempts)).not.toContain(MARKER);
  });

  it('a table answer is checked as a table: units of another kind are not the protocol', async () => {
    await serve(json(PARSED));
    expect(await client().parse('table', bytes)).toEqual({
      kind: 'bad_answer',
      why: 'not_the_protocol',
    });
  });
});

describe('createAttachmentParserClient — healthy', () => {
  it('is true for a 200 from /healthz, false otherwise or with nothing there', async () => {
    expect(await client().healthy()).toBe(false);
    let status = 200;
    await serve((request, response) => json({}, status)(request, response));
    expect(await client().healthy()).toBe(true);
    expect(received.at(-1)?.url).toBe('/healthz');
    status = 503;
    expect(await client().healthy()).toBe(false);
  });

  it('is false when the parser does not answer in time', async () => {
    await serve(() => {});
    expect(
      await createAttachmentParserClient({
        socketPath,
        readTimeoutMs: 2_000,
        healthTimeoutMs: 100,
      }).healthy(),
    ).toBe(false);
  });
});
