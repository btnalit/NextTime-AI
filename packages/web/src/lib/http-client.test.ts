// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CALLER_ROLE_CHANGED_EVENT,
  type CallerRoleChange,
  HttpClient,
  HttpError,
} from './http-client.js';

/**
 * http-client.test.ts: exercises `HttpClient` (lib/http-client.ts) against an injected `fetch`
 * fake — deterministic, no kernel required. Mirrors `platform-extension/src/kernel-client.test.ts`'s
 * coverage shape for the same envelope contract (packages/shared/src/http.ts).
 */

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function apiKeyClient(fetchImpl: typeof fetch): HttpClient {
  return new HttpClient({ auth: { kind: 'apiKey', apiKey: 'sk-test' }, fetchImpl });
}

describe('HttpClient (apiKey auth)', () => {
  it('POSTs to /api/cap/<name> with Authorization: Bearer <apiKey>, X-Requested-With, and the params as JSON', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { ok: true, result: { hello: 'world' } }),
    );
    const client = apiKeyClient(fetchImpl as typeof fetch);

    const result = await client.call('list_pending', { foo: 'bar' });

    expect(result).toEqual({ hello: 'world' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/cap/list_pending');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-test');
    expect(headers['x-requested-with']).toBe('nexttime');
    expect(headers['x-workspace-id']).toBeUndefined();
    expect(init.credentials).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual({ foo: 'bar' });
  });

  it('defaults params to {} when omitted', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ok: true, result: null }));
    const client = apiKeyClient(fetchImpl as typeof fetch);

    await client.call('list_pending');

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({});
  });

  it('throws a capability_error HttpError carrying the wire code on {ok:false}', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(403, { ok: false, error: { code: 'forbidden', message: 'nope' } }),
    );
    const client = apiKeyClient(fetchImpl as typeof fetch);

    const err = await client.call('approve', { actionRequestId: 'ar-1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe('capability_error');
    expect((err as HttpError).code).toBe('forbidden');
    expect((err as HttpError).message).toBe('nope');
  });

  it('carries the wire error.details when the kernel sends one', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        ok: false,
        error: {
          code: 'credentials_review_required',
          message: 'confirm',
          details: { subject: 'action_request', suspectedSecretValues: 2 },
        },
      }),
    );
    const client = apiKeyClient(fetchImpl as typeof fetch);
    const err = await client.call('approve', { actionRequestId: 'ar-1' }).catch((e: unknown) => e);
    expect((err as HttpError).details).toEqual({
      subject: 'action_request',
      suspectedSecretValues: 2,
    });
  });

  it('throws an invalid_response HttpError on a non-JSON body', async () => {
    const fetchImpl = vi.fn(async () => new Response('not json', { status: 200 }));
    const client = apiKeyClient(fetchImpl as typeof fetch);

    const err = await client.call('get_task', { taskId: 't1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe('invalid_response');
  });

  it('throws a network HttpError when fetch itself rejects', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('boom');
    });
    const client = apiKeyClient(fetchImpl as typeof fetch);

    const err = await client.call('get_task', { taskId: 't1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe('network');
  });

  it('R-16: an `unauthorized` answer calls onUnauthorized, then still rejects; other errors do not', async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, { ok: false, error: { code: 'unauthorized', message: 'unauthorized' } }),
    );
    const client = new HttpClient({
      auth: { kind: 'apiKey', apiKey: 'sk-test' },
      fetchImpl: fetchImpl as typeof fetch,
      onUnauthorized,
    });

    const err = await client.call('list_tasks').catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('unauthorized');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    fetchImpl.mockImplementationOnce(async () =>
      jsonResponse(403, { ok: false, error: { code: 'forbidden', message: 'nope' } }),
    );
    await client.call('approve').catch(() => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('HttpClient (cookie auth, S4.1)', () => {
  it('sends X-Workspace-Id + X-Requested-With + credentials:same-origin, never Authorization', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ok: true, result: null }));
    const client = new HttpClient({
      auth: { kind: 'cookie', workspaceId: 'ws-1' },
      fetchImpl: fetchImpl as typeof fetch,
    });

    await client.call('list_chats');

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-workspace-id']).toBe('ws-1');
    expect(headers['x-requested-with']).toBe('nexttime');
    expect(headers.authorization).toBeUndefined();
    expect(init.credentials).toBe('same-origin');
  });

  it('omits X-Workspace-Id when workspaceId is null', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ok: true, result: null }));
    const client = new HttpClient({
      auth: { kind: 'cookie', workspaceId: null },
      fetchImpl: fetchImpl as typeof fetch,
    });

    await client.call('get_workspace');

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-workspace-id']).toBeUndefined();
    expect(init.credentials).toBe('same-origin');
  });
});

describe('HttpClient roleGate (#541 acceptance must-fix 2)', () => {
  function roleClient(role: string | null) {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === '/api/cap/get_workspace') {
        return role === null
          ? jsonResponse(403, { ok: false, error: { code: 'workspace_required', message: 'x' } })
          : jsonResponse(200, { ok: true, result: { id: 'ws-1', caller: { id: 'p-1', role } } });
      }
      return jsonResponse(200, { ok: true, result: { items: [] } });
    });
    const client = new HttpClient({
      auth: { kind: 'apiKey', apiKey: 'sk-test' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      roleGate: true,
    });
    const sent = () => fetchImpl.mock.calls.map(([url]) => url);
    return { client, sent };
  }

  it('refuses locally, without a request, what the role may not use — the kernel predicate', async () => {
    const { client, sent } = roleClient('auditor');
    const err = await client.call('execution_readiness', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('forbidden');
    expect((err as HttpError).details).toEqual({ checkedLocally: true });
    expect(sent()).toEqual(['/api/cap/get_workspace']);
    // An auditor's own reads still go out; the role was read once.
    await client.call('audit_query', {});
    expect(sent()).toEqual(['/api/cap/get_workspace', '/api/cap/audit_query']);
  });

  it('sends a capability every role may use without reading the role first', async () => {
    const { client, sent } = roleClient('member');
    await client.call('list_gatekeepers', {});
    expect(sent()).toEqual(['/api/cap/list_gatekeepers']);
  });

  it('sends everything when the role cannot be read (no workspace selected)', async () => {
    const { client, sent } = roleClient(null);
    await client.call('list_pending', {});
    expect(sent()).toEqual(['/api/cap/get_workspace', '/api/cap/list_pending']);
  });

  it('a get_workspace made through the client refreshes the role it gates with', async () => {
    const { client, sent } = roleClient('operator');
    await client.call('get_workspace', {});
    await client.call('list_pending', {});
    const err = await client.call('list_connection_requests', {}).catch((e: unknown) => e);
    expect((err as HttpError).code).toBe('forbidden');
    expect(sent()).toEqual(['/api/cap/get_workspace', '/api/cap/list_pending']);
  });
});

describe('HttpClient roleGate follows a role change (#541 review M2)', () => {
  afterEach(() => vi.restoreAllMocks());

  function changingRoleClient(initial: string) {
    const state = { role: initial, kernelRole: initial };
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === '/api/cap/get_workspace') {
        return jsonResponse(200, {
          ok: true,
          result: { id: 'ws-1', caller: { id: 'p-1', role: state.role } },
        });
      }
      // The kernel decides by the role it holds now, whatever the client last read.
      if (url === '/api/cap/list_pending' && state.kernelRole === 'member') {
        return jsonResponse(403, { ok: false, error: { code: 'forbidden', message: 'no' } });
      }
      return jsonResponse(200, { ok: true, result: { items: [] } });
    });
    const client = new HttpClient({
      auth: { kind: 'apiKey', apiKey: 'sk-test' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      roleGate: true,
    });
    const sent = () => fetchImpl.mock.calls.map(([url]) => url);
    const changes: CallerRoleChange[] = [];
    const listener = (event: Event) =>
      changes.push((event as CustomEvent<CallerRoleChange>).detail);
    window.addEventListener(CALLER_ROLE_CHANGED_EVENT, listener);
    const stop = () => window.removeEventListener(CALLER_ROLE_CHANGED_EVENT, listener);
    return { client, sent, state, changes, stop };
  }

  it('announces a changed role from any get_workspace read, once, with the read itself', async () => {
    const { client, state, changes, stop } = changingRoleClient('member');
    await client.call('get_workspace', {});
    await client.call('get_workspace', {});
    expect(changes).toEqual([]);
    state.role = 'builder';
    await client.call('get_workspace', {});
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ client, from: 'member', to: 'builder' });
    expect((changes[0]?.workspace as { caller: { role: string } }).caller.role).toBe('builder');
    stop();
  });

  it('re-reads an old role before refusing on it, and sends when the new role may', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { client, sent, state, changes, stop } = changingRoleClient('member');
    await client.call('get_workspace', {});
    state.role = 'operator';
    state.kernelRole = 'operator';
    // Within a few seconds of the read: refused on it, no extra request.
    now.mockReturnValue(1_002_000);
    await expect(client.call('list_pending', {})).rejects.toMatchObject({ code: 'forbidden' });
    expect(sent()).toEqual(['/api/cap/get_workspace']);
    // Later: the role is read again first, and the call goes out under the new one.
    now.mockReturnValue(1_010_000);
    await client.call('list_pending', {});
    expect(sent()).toEqual([
      '/api/cap/get_workspace',
      '/api/cap/get_workspace',
      '/api/cap/list_pending',
    ]);
    expect(changes.map((change) => change.to)).toEqual(['operator']);
    stop();
  });

  it('a kernel refusal of what the last read allowed re-reads the role right away', async () => {
    const { client, sent, state, changes, stop } = changingRoleClient('operator');
    await client.call('get_workspace', {});
    state.role = 'member';
    state.kernelRole = 'member';
    await expect(client.call('list_pending', {})).rejects.toMatchObject({ code: 'forbidden' });
    await vi.waitFor(() => expect(changes.map((change) => change.to)).toEqual(['member']));
    expect(sent()).toEqual([
      '/api/cap/get_workspace',
      '/api/cap/list_pending',
      '/api/cap/get_workspace',
    ]);
    // Now refused locally, without a request.
    await expect(client.call('list_pending', {})).rejects.toMatchObject({
      details: { checkedLocally: true },
    });
    expect(sent()).toHaveLength(3);
    stop();
  });
});

describe('HttpClient attachments (C-005)', () => {
  const uploaded = {
    attachment: { id: 'att-1', chatId: 'chat-1', status: 'processing' },
    duplicate: false,
  };

  it('uploads the raw bytes to /api/attachments with the chat and the name in the query, and the same credentials', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, { ok: true, result: uploaded }));
    const client = new HttpClient({
      auth: { kind: 'cookie', workspaceId: 'ws-1' },
      fetchImpl: fetchImpl as typeof fetch,
    });
    const file = new Blob(['hello'], { type: 'text/plain' });
    const controller = new AbortController();

    const result = await client.uploadAttachment('chat-1', file, 'a b&c=d.txt', controller.signal);

    expect(result).toEqual(uploaded);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/attachments?chatId=chat-1&filename=a+b%26c%3Dd.txt');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    expect(init.signal).toBe(controller.signal);
    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['x-requested-with']).toBe('nexttime');
    expect(headers['x-workspace-id']).toBe('ws-1');
    expect(init.credentials).toBe('same-origin');

    const keyed = vi.fn(async () => jsonResponse(201, { ok: true, result: uploaded }));
    await apiKeyClient(keyed as typeof fetch).uploadAttachment('chat-1', file, 'n.txt');
    const [, keyedInit] = keyed.mock.calls[0] as unknown as [string, RequestInit];
    expect((keyedInit.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    expect(keyedInit.signal).toBeUndefined();
  });

  it('a refusal is the kernel’s code and details; a cancel is the AbortError itself; a dropped connection is a network error', async () => {
    const refused = vi.fn(async () =>
      jsonResponse(413, {
        ok: false,
        error: { code: 'too_large', message: 'over', details: { limitBytes: 1024 } },
      }),
    );
    const refusal = await apiKeyClient(refused as typeof fetch)
      .uploadAttachment('chat-1', new Blob(['x']), 'n.txt')
      .catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HttpError);
    expect((refusal as HttpError).kind).toBe('capability_error');
    expect((refusal as HttpError).code).toBe('too_large');
    expect((refusal as HttpError).details).toEqual({ limitBytes: 1024 });

    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const aborted = vi.fn(async () => {
      throw abort;
    });
    await expect(
      apiKeyClient(aborted as typeof fetch).uploadAttachment('chat-1', new Blob(['x']), 'n.txt'),
    ).rejects.toBe(abort);

    const dropped = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const network = await apiKeyClient(dropped as typeof fetch)
      .uploadAttachment('chat-1', new Blob(['x']), 'n.txt')
      .catch((e: unknown) => e);
    expect((network as HttpError).kind).toBe('network');
    expect((network as HttpError).message).toBe('attachment upload failed: Failed to fetch');

    const html = vi.fn(async () => new Response('<html>', { status: 502 }));
    const invalid = await apiKeyClient(html as typeof fetch)
      .uploadAttachment('chat-1', new Blob(['x']), 'n.txt')
      .catch((e: unknown) => e);
    expect((invalid as HttpError).kind).toBe('invalid_response');
    expect((invalid as HttpError).message).toBe(
      'attachment upload returned a non-JSON response (HTTP 502)',
    );
  });

  it('a file’s original downloads from its own path, the id as one segment', () => {
    const client = new HttpClient({
      auth: { kind: 'cookie', workspaceId: 'ws-1' },
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(client.attachmentContentUrl('att/1')).toBe('/api/attachments/att%2F1/content');
  });

  // Credentials review of #1733: a download is a plain navigation, which carries the session cookie
  // but could carry an API key only in its URL — so an API-key sign-in gets no link at all.
  it('an API-key sign-in has no download link (the key never goes in a URL)', () => {
    const client = apiKeyClient(vi.fn() as unknown as typeof fetch);
    expect(client.attachmentContentUrl('att-1')).toBeNull();
  });
});
