import { TransportInvokeError, TransportOutcomeUnknownError } from '@nexttime/gatekeeper-base';
import type { Operation } from '@nexttime/shared';
import { describe, expect, it, vi } from 'vitest';
import { RagflowTransport } from './transport.js';

/**
 * `RagflowTransport` unit tests (S3.4) — no real network: `document.upload` calls are captured via
 * an injected `fetchImpl`; every other Operation is exercised through the same fake to confirm
 * delegation to the wrapped `HttpTransport` still produces a plain JSON request (unchanged from
 * before this file existed).
 */

const BASE_URL = 'https://ragflow.example.invalid';

const uploadOperation: Operation = {
  name: 'document.upload',
  binding: { kind: 'http', method: 'POST', path: '/api/v1/datasets/{dataset_id}/documents' },
  params_schema: { type: 'object' },
  mode: 'execute',
  blast_radius: 'medium',
  reversibility: false,
  auto_approvable: false,
  await_decision: true,
  reads: [],
  writes: ['Document'],
};

const parseOperation: Operation = {
  name: 'document.parse',
  binding: { kind: 'http', method: 'POST', path: '/api/v1/datasets/{dataset_id}/chunks' },
  params_schema: { type: 'object' },
  mode: 'execute',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: true,
  reads: ['Document'],
  writes: ['Document'],
};

const kbListOperation: Operation = {
  name: 'kb.list',
  binding: { kind: 'http', method: 'GET', path: '/api/v1/datasets' },
  params_schema: { type: 'object' },
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: ['KnowledgeBase'],
  writes: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('RagflowTransport', () => {
  describe('document.upload (multipart)', () => {
    it('sends a real multipart/form-data POST with the decoded content as the file body', async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        expect(init?.method).toBe('POST');
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        const file = form.get('file');
        expect(file).toBeInstanceOf(Blob);
        expect(await (file as Blob).text()).toBe('hello world');
        expect((file as File).name).toBe('note.txt');
        expect(init?.headers).toMatchObject({ authorization: 'Bearer test-token' });
        return jsonResponse({
          code: 0,
          data: [{ id: 'doc1', name: 'note.txt', dataset_id: 'ds1', size: 11, run: 'UNSTART' }],
        });
      });
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      const result = await transport.invoke(
        uploadOperation,
        { dataset_id: 'ds1', name: 'note.txt', content: 'hello world' },
        { credential: { token: 'test-token' } },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [calledUrl] = fetchImpl.mock.calls[0] as [URL, RequestInit];
      expect(calledUrl.toString()).toBe(`${BASE_URL}/api/v1/datasets/ds1/documents?type=local`);
      expect(result.data).toEqual({
        code: 0,
        data: [{ id: 'doc1', name: 'note.txt', dataset_id: 'ds1', size: 11, run: 'UNSTART' }],
      });
    });

    it('decodes base64 content into raw bytes', async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const form = init?.body as FormData;
        const file = form.get('file') as Blob;
        expect(await file.text()).toBe('hi');
        return jsonResponse({ code: 0, data: [] });
      });
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      await transport.invoke(
        uploadOperation,
        {
          dataset_id: 'ds1',
          name: 'note.txt',
          content: Buffer.from('hi', 'utf8').toString('base64'),
          encoding: 'base64',
        },
        {},
      );
    });

    it('throws on an unrecognized encoding without ever calling fetch', async () => {
      const fetchImpl = vi.fn();
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      await expect(
        transport.invoke(
          uploadOperation,
          { dataset_id: 'ds1', name: 'note.txt', content: 'x', encoding: 'gzip' },
          {},
        ),
      ).rejects.toThrow(/encoding/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    // R-22: `dataset_id` is a path segment here too — never `..` up to `/api/v1/documents`.
    it.each([['..'], ['%2e%2e'], ['a/../b'], ['.']])(
      'refuses dataset_id %j without ever calling fetch',
      async (datasetId) => {
        const fetchImpl = vi.fn();
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: fetchImpl as never,
        });
        await expect(
          transport.invoke(
            uploadOperation,
            { dataset_id: datasetId, name: 'note.txt', content: 'x' },
            {},
          ),
        ).rejects.toThrow(/path parameter "dataset_id"/);
        expect(fetchImpl).not.toHaveBeenCalled();
      },
    );

    it('throws when a required param is missing', async () => {
      const transport = new RagflowTransport({ baseUrl: BASE_URL });
      await expect(
        transport.invoke(uploadOperation, { dataset_id: 'ds1', content: 'x' }, {}),
      ).rejects.toThrow(/"name"/);
    });

    it('wraps a non-2xx response as TransportInvokeError', async () => {
      const fetchImpl = vi.fn(async () => jsonResponse({ code: 102, message: 'nope' }, 500));
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      await expect(
        transport.invoke(
          uploadOperation,
          { dataset_id: 'ds1', name: 'note.txt', content: 'x' },
          {},
        ),
      ).rejects.toThrow(/responded 500/);
    });

    // Legacy 287 (review of #586, #493 M3): an upload that may have reached RAGFlow and has no
    // verdict is outcome unknown; only a proven "not sent" and RAGFlow's own status are plain.
    const uploadParams = { dataset_id: 'ds1', name: 'note.txt', content: 'x' };
    async function uploadFailure(fetchImpl: unknown): Promise<Error> {
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });
      const thrown = await transport.invoke(uploadOperation, uploadParams, {}).then(
        () => undefined,
        (err: unknown) => err,
      );
      if (!(thrown instanceof Error)) throw new Error('expected the upload to fail');
      return thrown;
    }

    it('a refused connection was not sent: a plain failure', async () => {
      const err = await uploadFailure(async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
            syscall: 'connect',
          }),
        });
      });
      expect(err).toBeInstanceOf(TransportInvokeError);
      expect(err).not.toBeInstanceOf(TransportOutcomeUnknownError);
      expect(err.message).toBe(
        'ragflow transport: POST /api/v1/datasets/ds1/documents not sent — could not connect to the target (ECONNREFUSED); nothing reached it',
      );
    });

    it.each([
      [
        'a reset while sending',
        async () => {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
          });
        },
        /failed after the request may have reached the target \(UND_ERR_SOCKET\)/,
      ],
      [
        'an error nobody recognises',
        async () => {
          throw new Error('something new');
        },
        /failed after the request may have reached the target — it may have run/,
      ],
      [
        'an answer that could not be read',
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' }),
                );
              },
            }),
            { status: 200 },
          ),
        /answered \(status 200\) but its answer could not be read/,
      ],
    ])('%s is outcome unknown', async (_label, fetchImpl, message) => {
      const err = await uploadFailure(fetchImpl);
      expect(err).toBeInstanceOf(TransportOutcomeUnknownError);
      expect(err.message).toMatch(message);
    });

    // Legacy 1047 (#1727 X4): the upload sends its own request, so it masks its own credential in
    // what RAGFlow writes back, as `HttpTransport` does for every other Operation (legacy 961).
    // FAKE values only.
    describe("the answer leaves without this gate's own credential (legacy 961, 1047)", () => {
      const TOKEN = 'FAKE-ragflow-token-0123/abc+def=';
      const answering = (body: string, init?: ResponseInit) =>
        vi.fn(async () => new Response(body, init));
      // Legacy 1135: a body that records whether anything read it. `highWaterMark: 0` keeps the
      // stream from pulling on its own, so `pulled` is true only if the transport read the answer.
      const unreadBody = (text: string) => {
        const seen = { pulled: false, cancelled: false };
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              seen.pulled = true;
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
            cancel() {
              seen.cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return { stream, seen };
      };

      it('masks the echoed header, the token alone and its percent-encoding; logs only the count', async () => {
        const log = vi.fn();
        const fetchImpl = answering(
          JSON.stringify({
            code: 0,
            data: [{ id: 'doc1', name: 'note.txt' }],
            debug: {
              headers: { Authorization: `Bearer ${TOKEN}` },
              url: `${BASE_URL}/x?access_token=${encodeURIComponent(TOKEN)}`,
            },
          }),
        );
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: fetchImpl as never,
          log,
        });
        const result = await transport.invoke(uploadOperation, uploadParams, {
          credential: { token: TOKEN },
        });
        expect(result.data).toEqual({
          code: 0,
          data: [{ id: 'doc1', name: 'note.txt' }],
          debug: {
            headers: { Authorization: '[redacted]' },
            url: `${BASE_URL}/x?access_token=[redacted]`,
          },
        });
        expect(JSON.stringify(result.data)).not.toContain('FAKE-ragflow-token');
        expect(log.mock.calls).toEqual([
          [
            "ragflow transport: POST /api/v1/datasets/ds1/documents: the target's answer held this gate's own credential 2 times; masked before the answer left the gate (legacy 961)",
          ],
        ]);
      });

      it('masks it in an answer that is not JSON', async () => {
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: answering(`upstream said: token ${TOKEN}`) as never,
          log: () => {},
        });
        const result = await transport.invoke(uploadOperation, uploadParams, {
          credential: { token: TOKEN },
        });
        expect(result.data).toBe('upstream said: token [redacted]');
      });

      it('masks it where a redirect pointed', async () => {
        const log = vi.fn();
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: answering('', {
            status: 302,
            headers: { location: `/login/${encodeURIComponent(TOKEN)}/next` },
          }) as never,
          log,
        });
        const thrown = await transport
          .invoke(uploadOperation, uploadParams, { credential: { token: TOKEN } })
          .catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(TransportInvokeError);
        expect((thrown as Error).message).toContain('/login/[redacted]/next');
        expect((thrown as Error).message).not.toContain('FAKE-ragflow-token');
        expect(log).toHaveBeenCalledTimes(1);
      });

      // Legacy 1135 (#1824): RAGFlow's non-2xx answer is never read, so nothing it echoes there,
      // this gate's own token included, can reach the failure. Its body is released unread.
      it('never reads a non-2xx answer: what it echoes is not in the failure', async () => {
        const body = unreadBody(JSON.stringify({ code: 109, message: `bad token ${TOKEN}` }));
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: vi.fn(async () => new Response(body.stream, { status: 401 })) as never,
          log: () => {},
        });
        const thrown = await transport
          .invoke(uploadOperation, uploadParams, { credential: { token: TOKEN } })
          .catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(TransportInvokeError);
        expect((thrown as Error).message).toMatch(/responded 401/);
        expect(`${(thrown as Error).message} ${JSON.stringify(thrown)}`).not.toContain(
          'FAKE-ragflow-token',
        );
        expect(body.seen).toEqual({ pulled: false, cancelled: true });
      });

      it('leaves an answer as it was when the call carried no credential', async () => {
        const log = vi.fn();
        const body = { code: 0, echo: `Bearer ${TOKEN}` };
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: answering(JSON.stringify(body)) as never,
          log,
        });
        const result = await transport.invoke(uploadOperation, uploadParams, {});
        expect(result.data).toEqual(body);
        expect(log).not.toHaveBeenCalled();
      });

      it('refuses an answer nested past what the mask can walk rather than hand it back unread', async () => {
        const depth = 200_000;
        const transport = new RagflowTransport({
          baseUrl: BASE_URL,
          fetchImpl: answering(`${'['.repeat(depth)}"${TOKEN}"${']'.repeat(depth)}`) as never,
          log: () => {},
        });
        const thrown = await transport
          .invoke(uploadOperation, uploadParams, { credential: { token: TOKEN } })
          .catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(TransportOutcomeUnknownError);
        expect((thrown as Error).message).toContain(
          "its answer is nested too deep to check for this gate's credential",
        );
      });
    });

    it('simulate describes the upload without calling fetch (no side effects)', async () => {
      const fetchImpl = vi.fn();
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      const result = await transport.simulate(
        uploadOperation,
        { dataset_id: 'ds1', name: 'note.txt', content: 'hello' },
        {},
      );

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(result.description).toContain('would upload document "note.txt"');
      expect(result.description).toContain('dataset "ds1"');
      expect(result.detail).toMatchObject({ datasetId: 'ds1', name: 'note.txt', sizeBytes: 5 });
    });
  });

  describe('every other Operation delegates to HttpTransport unchanged', () => {
    it('document.parse invoke sends a plain JSON POST (no FormData)', async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        expect(init?.body).not.toBeInstanceOf(FormData);
        expect(typeof init?.body).toBe('string');
        return jsonResponse({ code: 0 });
      });
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      const result = await transport.invoke(
        parseOperation,
        { dataset_id: 'ds1', document_ids: ['doc1'] },
        {},
      );
      expect(result.data).toEqual({ code: 0 });
    });

    it('document.parse simulate describes the call without calling fetch', async () => {
      const fetchImpl = vi.fn();
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      const result = await transport.simulate(
        parseOperation,
        { dataset_id: 'ds1', document_ids: ['doc1'] },
        {},
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(result.description).toContain('would call POST');
    });

    it('R-22: document.parse with dataset_id ".." is refused, never a POST to /api/v1/chunks', async () => {
      const fetchImpl = vi.fn();
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });
      await expect(
        transport.invoke(parseOperation, { dataset_id: '..', document_ids: ['doc1'] }, {}),
      ).rejects.toThrow(/single path segment/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('kb.list invoke sends a plain GET', async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        expect(init?.method).toBe('GET');
        return jsonResponse({ code: 0, data: [] });
      });
      const transport = new RagflowTransport({ baseUrl: BASE_URL, fetchImpl: fetchImpl as never });

      await transport.invoke(kbListOperation, {}, {});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
