import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { LlmProviderInputWireSchema, type LlmProviderWire } from '@nexttime/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsWebSocket } from 'ws';

/**
 * interfaces/accept-driver.test: exercises `deploy/accept/driver.mjs` (the shared JSON-RPC/HTTP
 * driver behind every acceptance/drill script — its own header comment documents every subcommand
 * and the KEY=value output contract) by spawning it as a real child process against an in-process
 * fake kernel built with `node:http` + `ws`. Not DB-gated: this must run in every CI job.
 */

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);
const DRIVER_PATH = path.join(REPO_ROOT, 'deploy', 'accept', 'driver.mjs');

interface RecordedCapRequest {
  method: string;
  path: string;
  authorization?: string;
  cookie?: string;
  csrf?: string;
  workspaceHeader?: string;
  body: unknown;
}

/** S11 AA4d: what the fake kernel saw of a console login / logout. */
interface RecordedAuthRequest {
  path: string;
  csrf?: string;
  cookie?: string;
  body: unknown;
}

/** A console session cookie the fake kernel issues for {@link GOOD_PASSWORD}. */
const SESSION_PAIR = 'nexttime_console_session=sess-123';
const GOOD_PASSWORD = 'pw-good';

/** Legacy 1207: a provider as llm-proxy's admin API answers it. */
const PROVIDER_ROW: LlmProviderWire = {
  id: 'p1',
  displayName: 'Provider one',
  api: 'openai-completions',
  upstreamBaseUrl: 'https://llm.example/v1',
  authHeader: 'authorization',
  authScheme: 'Bearer',
  apiKeyEnv: 'P1_API_KEY',
  source: 'store',
  credentialPresent: true,
  credentialSource: 'env',
  enabled: true,
  overridesFile: false,
  models: [
    {
      id: 'm1',
      displayName: null,
      cost: null,
      vision: false,
      contextWindowTokens: null,
      outputLimitTokens: null,
    },
  ],
  modelLimits: [],
  compactAtTokens: null,
  lastTest: null,
  createdAt: null,
  updatedAt: null,
};

interface RecordedMcpRequest {
  accept?: string;
  body: unknown;
}

/** C-005 AT3: what the fake kernel saw of one `POST /api/attachments`. */
interface RecordedUpload {
  query: Record<string, string>;
  contentType?: string;
  authorization?: string;
  cookie?: string;
  csrf?: string;
  bytes: Buffer;
}

/** The chunk types of a PNG, in order, each checked against its CRC; throws on a bad signature
 *  or CRC. */
type PngChunk = { type: string; data: Buffer };

function pngChunks(bytes: Buffer): PngChunk[] {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(signature)) throw new Error('not a PNG signature');
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (data: Buffer) => {
    let c = 0xffffffff;
    for (const byte of data) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunks: { type: string; data: Buffer }[] = [];
  let at = 8;
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const typeAndData = bytes.subarray(at + 4, at + 8 + length);
    if (crc32(typeAndData) !== bytes.readUInt32BE(at + 8 + length)) {
      throw new Error(`bad CRC at ${at}`);
    }
    chunks.push({
      type: typeAndData.subarray(0, 4).toString('latin1'),
      data: typeAndData.subarray(4),
    });
    at += 12 + length;
  }
  return chunks;
}

/** Legacy 160: one stored tool-call record as `get_turn_tool_calls` returns it (the
 *  `ChatMessageWire` of a `role: 'tool'` row; only `content` is read by the driver). */
function toolRecord(toolCallId: string, name: string | null, outcome: string): unknown {
  const content = {
    kind: 'tool_call',
    text: name ?? '',
    toolCallId,
    name,
    outcome,
    redactedValues: 0,
    startedAt: null,
    endedAt: null,
  };
  return {
    id: `m-${toolCallId}`,
    role: 'tool',
    text: name ?? '',
    content,
    kind: 'tool_call',
    createdAt: '2026-12-18T00:00:00.000Z',
    sequence: 1,
    turnId: 'turn-1',
  };
}

/** Parses the driver's `KEY=value` stdout lines into a map — last occurrence wins, matching the
 *  shell side's own `parse_kv` (see the driver's header comment). */
function parseKv(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return out;
}

async function runDriver(
  args: string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number; kv: Map<string, string> }> {
  try {
    const { stdout, stderr } = await execFileAsync('node', [DRIVER_PATH, ...args], {
      env: { ...process.env, ...env },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0, kv: parseKv(stdout) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      code: e.code ?? 1,
      kv: parseKv(e.stdout ?? ''),
    };
  }
}

describe('deploy/accept/driver.mjs (against an in-process fake kernel)', () => {
  let server: http.Server;
  let wss: WebSocketServer;
  let baseUrl: string;
  let wsUrl: string;
  let gateTokenFile: string;
  const capRequests: RecordedCapRequest[] = [];
  const mcpRequests: RecordedMcpRequest[] = [];
  const wsAuthTokens: unknown[] = [];
  const wsAuthParams: unknown[] = [];
  const wsUpgradeCookies: (string | undefined)[] = [];
  const newChatParams: unknown[] = [];
  const authRequests: RecordedAuthRequest[] = [];
  const uploads: RecordedUpload[] = [];
  const providerPuts: { authorization?: string; csrf?: string; body: unknown }[] = [];
  let providerDeletes = 0;
  let providerRow = PROVIDER_ROW;
  const sendChatParams: Record<string, unknown>[] = [];
  let listTasksCallCount = 0;
  let listTasksMode: 'progress' | 'always-running' = 'progress';
  /** Legacy 160: what `get_turn_tool_calls` answers, one reply per call in order; the last one
   *  repeats. Empty: a Turn with no records. */
  let turnToolCallsReplies: { status: number; body: unknown }[] = [];

  function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const bodyBytes = await readBody(req);
        const bodyText = bodyBytes.toString('utf8');

        if (url.pathname === '/api/attachments' && req.method === 'POST') {
          uploads.push({
            query: Object.fromEntries(url.searchParams),
            contentType: req.headers['content-type'],
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
            csrf: req.headers['x-requested-with'] as string | undefined,
            bytes: bodyBytes,
          });
          const filename = url.searchParams.get('filename');
          if (filename === 'no-vision.png') {
            sendJson(res, 409, {
              ok: false,
              error: {
                code: 'model_no_vision',
                message: "your agent's model cannot see images",
                details: { category: 'image' },
              },
            });
            return;
          }
          if (filename === 'turned-off.png') {
            sendJson(res, 415, {
              ok: false,
              error: {
                code: 'unsupported_type',
                message: 'image files cannot be uploaded now',
                details: { category: 'image', reason: 'turned_off' },
              },
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            result: { attachment: { id: 'att-1', status: 'processing' }, duplicate: false },
          });
          return;
        }

        const capMatch = url.pathname.match(/^\/api\/cap\/(.+)$/);
        if (capMatch && req.method === 'POST') {
          const name = capMatch[1];
          const parsedBody =
            bodyText.length > 0 ? JSON.parse(bodyText) : ({} as Record<string, unknown>);
          capRequests.push({
            method: req.method,
            path: url.pathname,
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
            csrf: req.headers['x-requested-with'] as string | undefined,
            workspaceHeader: req.headers['x-workspace-id'] as string | undefined,
            body: parsedBody,
          });
          if (name === 'boom') {
            sendJson(res, 400, { ok: false, error: { code: 'bad' } });
            return;
          }
          if (name === 'big') {
            sendJson(res, 200, { ok: true, pad: 'x'.repeat(600 * 1024) });
            return;
          }
          if (name === 'approve') {
            sendJson(res, 200, { ok: true, result: { id: 'ar1', status: 'approved' } });
            return;
          }
          if (name === 'issue_llm_admin_token') {
            sendJson(res, 200, { ok: true, result: { token: 'llm-admin-token' } });
            return;
          }
          if (name === 'list_pending') {
            sendJson(res, 200, { ok: true, result: { items: [] } });
            return;
          }
          if (name === 'get_turn_tool_calls') {
            const reply =
              turnToolCallsReplies.length > 1
                ? turnToolCallsReplies.shift()
                : turnToolCallsReplies[0];
            if (reply === undefined) {
              sendJson(res, 200, { ok: true, result: { chatId: 'chat-1', items: [] } });
              return;
            }
            sendJson(res, reply.status, reply.body);
            return;
          }
          if (name === 'list_tasks') {
            listTasksCallCount += 1;
            const status =
              listTasksMode === 'always-running'
                ? 'running'
                : listTasksCallCount === 1
                  ? 'running'
                  : 'completed';
            sendJson(res, 200, {
              ok: true,
              result: { items: [{ id: 'task-1', status, workerRuns: [{ id: 'run-1' }] }] },
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            result: { items: [{ id: 'a' }, { id: 'b' }], echo: parsedBody },
          });
          return;
        }

        if (
          (url.pathname === '/api/auth/login' || url.pathname === '/api/auth/logout') &&
          req.method === 'POST'
        ) {
          const parsedBody = bodyText.length > 0 ? JSON.parse(bodyText) : {};
          authRequests.push({
            path: url.pathname,
            csrf: req.headers['x-requested-with'] as string | undefined,
            cookie: req.headers.cookie,
            body: parsedBody,
          });
          if (req.headers['x-requested-with'] !== 'nexttime') {
            sendJson(res, 403, { ok: false, error: { code: 'csrf_header_required' } });
            return;
          }
          if (url.pathname === '/api/auth/logout') {
            res.setHeader('set-cookie', 'nexttime_console_session=; Max-Age=0; Path=/');
            sendJson(res, 200, { ok: true });
            return;
          }
          if ((parsedBody as { password?: string }).password !== GOOD_PASSWORD) {
            sendJson(res, 401, { ok: false, error: { code: 'bad_credentials' } });
            return;
          }
          res.setHeader('set-cookie', [
            'other_cookie=x; Path=/',
            `${SESSION_PAIR}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          ]);
          sendJson(res, 200, { ok: true, result: { user: { id: 'u1' } } });
          return;
        }

        if (url.pathname === '/admin/providers/p1') {
          if (req.method === 'PUT') {
            providerPuts.push({
              authorization: req.headers.authorization,
              csrf: req.headers['x-requested-with'] as string | undefined,
              body: JSON.parse(bodyText),
            });
            sendJson(res, 200, { ...providerRow, source: 'store', ...JSON.parse(bodyText) });
            return;
          }
          if (req.method === 'DELETE') {
            providerDeletes += 1;
            providerRow = { ...providerRow, source: 'file', overridesFile: false };
          }
          sendJson(res, 200, providerRow);
          return;
        }

        if (url.pathname === '/explorer/x' && req.method === 'GET') {
          if (req.headers['x-api-key'] !== 'k1') {
            sendJson(res, 401, {});
            return;
          }
          sendJson(res, 200, { nodes: [] });
          return;
        }

        if (url.pathname === '/mcp' && req.method === 'POST') {
          mcpRequests.push({ accept: req.headers.accept, body: JSON.parse(bodyText) });
          sendJson(res, 200, { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 't1' }] } });
          return;
        }

        if (url.pathname === '/gate/health' && req.method === 'GET') {
          if (req.headers.authorization !== 'Bearer secret-token') {
            sendJson(res, 401, { ok: false });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        sendJson(res, 404, { ok: false });
      })();
    });

    wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws: WsWebSocket, upgrade: IncomingMessage) => {
      wsUpgradeCookies.push(upgrade.headers.cookie);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const { id, method, params } = msg as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        const reply = (result: unknown) => {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
        };
        const replyError = (code: number, message: string) => {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
        };
        const push = (pushMethod: string, pushParams: unknown) => {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method: pushMethod, params: pushParams }));
        };

        switch (method) {
          case 'authenticate':
            wsAuthTokens.push(params?.token);
            wsAuthParams.push(params);
            reply({ ok: true });
            return;
          case 'new_chat':
            newChatParams.push(params);
            reply({ id: 'chat-1' });
            return;
          case 'subscribe_chat':
            reply({});
            return;
          case 'send_chat_message': {
            sendChatParams.push(params ?? {});
            const chatId = params?.chatId;
            const text = params?.text;
            const waits = text === 'behind another chat';
            // One write, as a loaded machine delivers them: the driver gets the pushes before it
            // has taken in the reply that names the Turn.
            const { _socket: socket } = ws as unknown as { _socket: Socket };
            socket.cork();
            reply({ turnId: 'turn-1', turnStatus: waits ? 'queued' : 'running' });
            if (waits || text === 'sent back to wait') {
              for (const turnStatus of ['queued', 'running']) {
                push('chat.metadata', { chatId, metadata: { turnId: 'turn-1', turnStatus } });
              }
            }
            socket.uncork();
            if (text !== 'never settles') {
              setTimeout(() => {
                if (text === 'approve please') {
                  push('action.pending', {
                    actionRequestId: 'ar1',
                    gatekeeperId: 'gk-1',
                    title: 'x',
                    description: 'x',
                    actionKind: { tag: 't', label: 't' },
                    awaitDecision: false,
                  });
                }
                if (text === 'tools please') {
                  push('chat.stream', {
                    chatId,
                    turnId: 'turn-1',
                    payload: {
                      streamKind: 'toolCallStarted',
                      toolCallId: 'tc1',
                      name: 'search',
                      args: {},
                    },
                  });
                  push('chat.stream', {
                    chatId,
                    turnId: 'turn-1',
                    payload: {
                      streamKind: 'toolCallEnded',
                      toolCallId: 'tc1',
                      result: { ok: true },
                      isError: false,
                    },
                  });
                  push('chat.stream', {
                    chatId,
                    turnId: 'turn-1',
                    payload: {
                      streamKind: 'toolCallStarted',
                      toolCallId: 'tc2',
                      name: 'traverse',
                      args: {},
                    },
                  });
                  push('chat.stream', {
                    chatId,
                    turnId: 'turn-1',
                    payload: {
                      streamKind: 'toolCallEnded',
                      toolCallId: 'tc2',
                      result: { ok: false },
                      isError: true,
                    },
                  });
                }
                if (text === 'open tool please') {
                  push('chat.stream', {
                    chatId,
                    turnId: 'turn-1',
                    payload: {
                      streamKind: 'toolCallStarted',
                      toolCallId: 'tc3',
                      name: 'bash',
                      args: {},
                    },
                  });
                }
                push('chat.message', {
                  chatId,
                  message: { role: 'assistant', text: 'echo: hi' },
                });
                push('chat.metadata', {
                  chatId,
                  metadata: { turnId: 'turn-1', turnStatus: 'completed' },
                });
              }, 50);
            }
            return;
          }
          case 'get_chat_history': {
            const chatId = params?.chatId;
            if (chatId === 'other-chat') {
              replyError(-32004, 'not found');
              return;
            }
            reply({ items: [{ role: 'user' }, { role: 'assistant' }] });
            return;
          }
          case 'list_chats':
            reply({ items: [{ id: 'chat-1' }] });
            return;
          default:
            replyError(-32601, `method not found: ${method}`);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('fixture: server.address() did not return an AddressInfo');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    const dir = mkdtempSync(path.join(tmpdir(), 'accept-driver-test-'));
    gateTokenFile = path.join(dir, 'gate_token');
  });

  afterAll(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function env(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      KERNEL_HTTP: baseUrl,
      WS_URL: wsUrl,
      RPC_TIMEOUT_MS: '2000',
      GATE_TOKEN_FILE: gateTokenFile,
      ...overrides,
    };
  }

  it('cap: posts with a bearer token and extracts a numeric field', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(
      ['cap', 'tok1', 'list_things', '{"q":1}', 'd.result.items.length'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    expect(JSON.parse(kv.get('BODY') ?? '')).toEqual({
      ok: true,
      result: { items: [{ id: 'a' }, { id: 'b' }], echo: { q: 1 } },
    });
    expect(kv.get('EXTRACTED')).toBe('2');

    const recorded = capRequests[before];
    if (!recorded) throw new Error('fixture: expected a recorded /api/cap request');
    expect(recorded.authorization).toBe('Bearer tok1');
    expect(recorded.body).toEqual({ q: 1 });
  });

  it('cap: env:<NAME> arguments read the token and params from the environment, never argv (R-34)', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(
      ['cap', 'env:NT_ACCEPT_TOKEN', 'list_things', 'env:NT_ACCEPT_PARAMS', 'd.result.echo.q'],
      env({ NT_ACCEPT_TOKEN: 'tok-from-env', NT_ACCEPT_PARAMS: '{"q":"from-env"}' }),
    );
    expect(code).toBe(0);
    expect(kv.get('EXTRACTED')).toBe('from-env');
    const recorded = capRequests[before];
    if (!recorded) throw new Error('fixture: expected a recorded /api/cap request');
    expect(recorded.authorization).toBe('Bearer tok-from-env');
    expect(recorded.body).toEqual({ q: 'from-env' });

    // An unset variable is an empty token: no authorization header, params `{}`.
    const unset = capRequests.length;
    const anonymous = await runDriver(
      ['cap', 'env:NT_ACCEPT_UNSET_TOKEN', 'list_things', 'env:NT_ACCEPT_UNSET_PARAMS'],
      env(),
    );
    expect(anonymous.code).toBe(0);
    expect(capRequests[unset]?.authorization).toBeUndefined();
    expect(capRequests[unset]?.body).toEqual({});
  });

  it('get-history: an env: token is what authenticates the WS session (R-34)', async () => {
    const before = wsAuthTokens.length;
    const { code, kv } = await runDriver(
      ['get-history', 'env:NT_ACCEPT_TOKEN', 'chat-1', 'd.length'],
      env({ NT_ACCEPT_TOKEN: 'ws-tok-from-env' }),
    );
    expect(code).toBe(0);
    expect(kv.get('EXTRACTED')).toBe('2');
    expect(wsAuthTokens[before]).toBe('ws-tok-from-env');
  });

  it('cap: empty token omits the authorization header and empty params send {}; error capability returns 400', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(['cap', '', 'list_things', ''], env());
    expect(code).toBe(0);
    const recorded = capRequests[before];
    if (!recorded) throw new Error('fixture: expected a recorded /api/cap request');
    expect(recorded.authorization).toBeUndefined();
    expect(recorded.body).toEqual({});
    expect(kv.get('HTTP_STATUS')).toBe('200');

    const boom = await runDriver(['cap', '', 'boom', '{}'], env());
    expect(boom.kv.get('HTTP_STATUS')).toBe('400');
  });

  it('cap: extraction edge cases — string verbatim, undefined empty, throwing expr reports EXTRACT_ERROR', async () => {
    const stringResult = await runDriver(
      ['cap', '', 'list_things', '{}', 'd.result.items[0].id'],
      env(),
    );
    expect(stringResult.code).toBe(0);
    expect(stringResult.kv.get('EXTRACTED')).toBe('a');

    const undefinedResult = await runDriver(
      ['cap', '', 'list_things', '{}', 'd.result.missingField'],
      env(),
    );
    expect(undefinedResult.code).toBe(0);
    expect(undefinedResult.kv.get('EXTRACTED')).toBe('');

    const throwingResult = await runDriver(['cap', '', 'list_things', '{}', 'd.nope.x'], env());
    expect(throwingResult.code).toBe(0);
    expect(throwingResult.kv.get('EXTRACTED')).toBe('');
    expect(throwingResult.kv.has('EXTRACT_ERROR')).toBe(true);
  });

  it('send-and-wait: default flow settles and reports the full contract', async () => {
    const { code, kv } = await runDriver(['send-and-wait', 'tok', '', 'hi', '3000'], env());
    expect(code).toBe(0);
    expect(kv.get('CHAT_ID')).toBe('chat-1');
    expect(kv.get('TURN_ID')).toBe('turn-1');
    expect(kv.get('TURN_STATUS')).toBe('completed');
    expect(kv.get('TURN_QUEUED')).toBe('0');
    expect(kv.get('ECHO_SEEN')).toBe('1');
    expect(kv.get('HISTORY_COUNT')).toBe('2');
  });

  // Legacy 1180: a Turn that waits for another Chat's pushes its status on the way to its end.
  it.each(['behind another chat', 'sent back to wait'])(
    'send-and-wait: a Turn that waits (%s) is waited for until it ends, and says it waited',
    async (text) => {
      const { code, kv } = await runDriver(['send-and-wait', 'tok', '', text, '3000'], env());
      expect(code).toBe(0);
      expect(kv.get('TURN_STATUS')).toBe('completed');
      expect(kv.get('TURN_QUEUED')).toBe('1');
      expect(kv.get('ECHO_SEEN')).toBe('1');
    },
  );

  it('send-and-wait: non-strict timeout reports empty TURN_STATUS and exits 0 with no new_chat call', async () => {
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', 'chat-9', 'never settles', '300'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('TURN_STATUS')).toBe('');
    expect(kv.get('CHAT_ID')).toBe('chat-9');
  });

  it('send-and-wait: strict timeout exits 1 with an ERROR mentioning "did not settle"', async () => {
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', 'chat-9', 'never settles', '300', 'strict'],
      env(),
    );
    expect(code).toBe(1);
    expect(kv.get('ERROR')).toContain('did not settle');
  });

  it('send-and-wait: W7 tool-call outcome counters from chat.stream pushes', async () => {
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', '', 'tools please', '3000'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('TOOL_CALLS')).toBe('2');
    expect(kv.get('TOOL_ENDED')).toBe('2');
    expect(kv.get('TOOL_ERRORS')).toBe('1');
    expect(kv.get('TOOL_ERRORS_KNOWN')).toBe('2');
    expect(kv.get('TOOL_NAMES')).toBe('search,traverse');
    expect(kv.get('TOOL_ERROR_NAMES')).toBe('traverse');
  });

  describe('send-and-wait: the Turn’s stored tool-call records against the live calls (legacy 160)', () => {
    function records(items: unknown[], extra: Record<string, unknown> = {}) {
      return { status: 200, body: { ok: true, result: { chatId: 'chat-1', items, ...extra } } };
    }
    function recordReads(from: number): RecordedCapRequest[] {
      return capRequests.slice(from).filter((r) => r.path === '/api/cap/get_turn_tool_calls');
    }
    const fast = () => env({ RECORD_READ_INTERVAL_MS: '20' });

    it('a record per live call, with its name and how it ended: no mismatch, read once as the caller', async () => {
      turnToolCallsReplies = [
        records([
          { role: 'user', content: { text: 'x' } },
          toolRecord('tc1', 'search', 'done'),
          toolRecord('tc2', 'traverse', 'failed'),
        ]),
      ];
      const before = capRequests.length;
      const { code, kv } = await runDriver(
        ['send-and-wait', 'tok', '', 'tools please', '3000'],
        fast(),
      );
      expect(code).toBe(0);
      expect(kv.get('TOOL_RECORDS')).toBe('2');
      expect(kv.get('TOOL_RECORDS_ERROR')).toBe('');
      expect(kv.get('TOOL_RECORD_MISMATCH')).toBe('');
      const reads = recordReads(before);
      expect(reads).toHaveLength(1);
      expect(reads[0]?.body).toEqual({ turnId: 'turn-1' });
      expect(reads[0]?.authorization).toBe('Bearer tok');
    });

    it('a call still open when the Turn ended is expected `not_finished`', async () => {
      turnToolCallsReplies = [records([toolRecord('tc3', 'bash', 'not_finished')])];
      const ok = await runDriver(['send-and-wait', 'tok', '', 'open tool please', '3000'], fast());
      expect(ok.kv.get('TOOL_RECORDS')).toBe('1');
      expect(ok.kv.get('TOOL_RECORD_MISMATCH')).toBe('');

      turnToolCallsReplies = [records([toolRecord('tc3', 'bash', 'done')])];
      const off = await runDriver(['send-and-wait', 'tok', '', 'open tool please', '3000'], fast());
      expect(off.kv.get('TOOL_RECORD_MISMATCH')).toBe('tc3: not_finished live, done stored');
    });

    it('a name or outcome that differs, and a record of a call not seen live, are each listed; past five, a count', async () => {
      turnToolCallsReplies = [
        records([
          toolRecord('tc1', 'other', 'done'),
          toolRecord('tc2', 'traverse', 'done'),
          toolRecord('tc9', 'search', 'done'),
        ]),
      ];
      const one = await runDriver(['send-and-wait', 'tok', '', 'tools please', '3000'], fast());
      expect(one.kv.get('TOOL_RECORDS')).toBe('3');
      expect(one.kv.get('TOOL_RECORD_MISMATCH')).toBe(
        'tc1: name search live, other stored; tc2: failed live, done stored; tc9: stored, not seen live',
      );

      turnToolCallsReplies = [
        records([
          toolRecord('tc1', null, 'failed'),
          toolRecord('tc2', 'traverse', 'failed'),
          ...['x1', 'x2', 'x3', 'x4', 'x5'].map((id) => toolRecord(id, 'search', 'done')),
        ]),
      ];
      const many = await runDriver(['send-and-wait', 'tok', '', 'tools please', '3000'], fast());
      expect(many.kv.get('TOOL_RECORD_MISMATCH')).toBe(
        'tc1: name search live, none stored; tc1: done live, failed stored; x1: stored, not seen live; x2: stored, not seen live; x3: stored, not seen live; (+2 more)',
      );
    });

    it('a call with no record is read again, and reported only if it is still missing after three reads', async () => {
      turnToolCallsReplies = [
        records([toolRecord('tc1', 'search', 'done')]),
        records([toolRecord('tc1', 'search', 'done'), toolRecord('tc2', 'traverse', 'failed')]),
      ];
      let before = capRequests.length;
      const late = await runDriver(['send-and-wait', 'tok', '', 'tools please', '3000'], fast());
      expect(late.kv.get('TOOL_RECORDS')).toBe('2');
      expect(late.kv.get('TOOL_RECORD_MISMATCH')).toBe('');
      expect(recordReads(before)).toHaveLength(2);

      turnToolCallsReplies = [records([toolRecord('tc1', 'search', 'done')])];
      before = capRequests.length;
      const lost = await runDriver(['send-and-wait', 'tok', '', 'tools please', '3000'], fast());
      expect(lost.kv.get('TOOL_RECORDS')).toBe('1');
      expect(lost.kv.get('TOOL_RECORD_MISMATCH')).toBe('tc2: no record');
      expect(recordReads(before)).toHaveLength(3);
    });

    it('a list cut at its limit (`truncated`) does not report the calls past it as missing', async () => {
      turnToolCallsReplies = [records([toolRecord('tc1', 'search', 'done')], { truncated: true })];
      const before = capRequests.length;
      const { kv } = await runDriver(['send-and-wait', 'tok', '', 'tools please', '3000'], fast());
      expect(kv.get('TOOL_RECORDS')).toBe('1');
      expect(kv.get('TOOL_RECORD_MISMATCH')).toBe('');
      expect(recordReads(before)).toHaveLength(1);
    });

    it('a refused read prints no count and says why', async () => {
      turnToolCallsReplies = [
        { status: 404, body: { ok: false, error: { code: 'not_found', message: 'no such Turn' } } },
      ];
      const { code, kv } = await runDriver(
        ['send-and-wait', 'tok', '', 'tools please', '3000'],
        fast(),
      );
      expect(code).toBe(0);
      expect(kv.get('TOOL_RECORDS')).toBe('');
      expect(kv.get('TOOL_RECORDS_ERROR')).toBe('get_turn_tool_calls answered 404 not_found');
      expect(kv.get('TOOL_RECORD_MISMATCH')).toBe('');
    });

    it('a Turn that did not end is not read', async () => {
      turnToolCallsReplies = [];
      const before = capRequests.length;
      const { kv } = await runDriver(
        ['send-and-wait', 'tok', 'chat-9', 'never settles', '300'],
        fast(),
      );
      expect(kv.get('TOOL_RECORDS')).toBe('');
      expect(kv.get('TOOL_RECORDS_ERROR')).toBe('');
      expect(recordReads(before)).toHaveLength(0);
    });

    it('a Turn with no tool calls and no records agrees (0 records)', async () => {
      turnToolCallsReplies = [];
      const { kv } = await runDriver(['send-and-wait', 'tok', '', 'hi', '3000'], fast());
      expect(kv.get('TOOL_CALLS')).toBe('0');
      expect(kv.get('TOOL_RECORDS')).toBe('0');
      expect(kv.get('TOOL_RECORD_MISMATCH')).toBe('');
    });
  });

  it('send-and-wait: an ordinary turn with no stream pushes reports zero tool-call counters', async () => {
    const { code, kv } = await runDriver(['send-and-wait', 'tok', '', 'hi', '3000'], env());
    expect(code).toBe(0);
    expect(kv.get('TOOL_CALLS')).toBe('0');
    expect(kv.get('TOOL_ERRORS_KNOWN')).toBe('0');
  });

  it('send-and-wait: auto-approve approves a matching action.pending push', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', '', 'approve please', '3000', 'auto-approve=gk-1'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('APPROVED')).toBe('ar1');
    const approveRequests = capRequests.slice(before).filter((r) => r.path === '/api/cap/approve');
    expect(approveRequests).toHaveLength(1);
    expect(approveRequests[0]?.body).toEqual({ actionRequestId: 'ar1' });
  });

  it('send-and-wait: auto-approve ignores an action.pending push for a non-matching gatekeeper', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', '', 'approve please', '3000', 'auto-approve=gk-other'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('APPROVED')).toBe('');
    const approveRequests = capRequests.slice(before).filter((r) => r.path === '/api/cap/approve');
    expect(approveRequests).toHaveLength(0);
  });

  it('send-and-wait: without auto-approve there is no APPROVED= line at all', async () => {
    const { code, kv } = await runDriver(
      ['send-and-wait', 'tok', '', 'approve please', '3000'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.has('APPROVED')).toBe(false);
  });

  it('wait-task: polls until the Task reaches a terminal status', async () => {
    listTasksMode = 'progress';
    listTasksCallCount = 0;
    const { code, kv } = await runDriver(['wait-task', 'tok', 'task-1', '10000'], env());
    expect(code).toBe(0);
    expect(kv.get('TASK_STATUS')).toBe('completed');
    expect(kv.get('WORKER_RUN_ID')).toBe('run-1');
  }, 10000);

  it('wait-task: timeout reports empty TASK_STATUS and exits 0', async () => {
    listTasksMode = 'always-running';
    listTasksCallCount = 0;
    const { code, kv } = await runDriver(['wait-task', 'tok', 'task-1', '2500'], env());
    expect(code).toBe(0);
    expect(kv.get('TASK_STATUS')).toBe('');
  }, 8000);

  it('wait-task: missing taskId prints ERROR= and exits 1', async () => {
    const { code, kv } = await runDriver(['wait-task', 'tok', '', '1000'], env());
    expect(code).toBe(1);
    expect(kv.get('ERROR')).toContain('missing <taskId>');
  });

  it('send-only: sends without waiting and reports CHAT_ID/TURN_ID', async () => {
    const { code, kv } = await runDriver(['send-only', 'tok', 'chat-1', 'hi'], env());
    expect(code).toBe(0);
    expect(kv.get('CHAT_ID')).toBe('chat-1');
    expect(kv.get('TURN_ID')).toBe('turn-1');
  });

  it('isolation-check: another principal’s chat is inaccessible and not listed', async () => {
    const { code, kv } = await runDriver(['isolation-check', 'tok', 'other-chat'], env());
    expect(code).toBe(0);
    expect(kv.get('HISTORY_ERROR_CODE')).toBe('-32004');
    expect(kv.get('LIST_CONTAINS_OTHER')).toBe('0');
  });

  it('get-history: prints RESULT as a JSON array and extracts its length', async () => {
    const { code, kv } = await runDriver(['get-history', 'tok', 'chat-1', 'd.length'], env());
    expect(code).toBe(0);
    const result = JSON.parse(kv.get('RESULT') ?? '');
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);
    expect(kv.get('EXTRACTED')).toBe('2');
  });

  it('explorer: correct api key returns 200, wrong key returns 401', async () => {
    const ok = await runDriver(['explorer', 'k1', '/explorer/x'], env());
    expect(ok.code).toBe(0);
    expect(ok.kv.get('HTTP_STATUS')).toBe('200');
    expect(JSON.parse(ok.kv.get('BODY') ?? '')).toEqual({ nodes: [] });

    const wrongKey = await runDriver(['explorer', 'nope', '/explorer/x'], env());
    expect(wrongKey.kv.get('HTTP_STATUS')).toBe('401');
  });

  it('mcp: posts a JSON-RPC request with an SSE-capable accept header', async () => {
    const before = mcpRequests.length;
    const { code, kv } = await runDriver(
      ['mcp', 'tok', 'tools/list', '{}', 'd.result.tools.length'],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    expect(kv.get('EXTRACTED')).toBe('1');
    const recorded = mcpRequests[before];
    if (!recorded) throw new Error('fixture: expected a recorded /mcp request');
    expect(recorded.accept).toContain('text/event-stream');
  });

  it('gate-health: reports OK based on the token file contents', async () => {
    writeFileSync(gateTokenFile, 'secret-token\n');
    const good = await runDriver(['gate-health', baseUrl], env());
    expect(good.code).toBe(0);
    expect(good.kv.get('OK')).toBe('true');

    writeFileSync(gateTokenFile, 'wrong');
    const bad = await runDriver(['gate-health', baseUrl], env());
    expect(bad.code).toBe(0);
    expect(bad.kv.get('OK')).toBe('false');

    // R-01: a self-connected gate's own token file, passed explicitly, wins over GATE_TOKEN_FILE.
    const ownTokenFile = `${gateTokenFile}.connection`;
    writeFileSync(ownTokenFile, 'secret-token\n');
    const own = await runDriver(['gate-health', baseUrl, ownTokenFile], env());
    expect(own.code).toBe(0);
    expect(own.kv.get('OK')).toBe('true');
  });

  // S11 AA4d: a platform administrator signs in to the console and acts with its session cookie
  // (accept_s2's admin agent scenario, scripts/lib/accept-s2-admin-agent.sh).
  it('login: posts the CSRF header, prints the console session pair and nothing else of the cookies; the password comes from the environment (R-34)', async () => {
    const before = authRequests.length;
    const { code, kv, stdout } = await runDriver(
      ['login', 'accept-admin', 'env:NT_ACCEPT_TOKEN'],
      env({ NT_ACCEPT_TOKEN: GOOD_PASSWORD }),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    expect(kv.get('SESSION')).toBe(SESSION_PAIR);
    expect(stdout).not.toContain(GOOD_PASSWORD);
    expect(stdout).not.toContain('other_cookie');
    expect(authRequests.slice(before)).toEqual([
      {
        path: '/api/auth/login',
        csrf: 'nexttime',
        cookie: undefined,
        body: { login: 'accept-admin', password: GOOD_PASSWORD },
      },
    ]);
  });

  it('login: a refused password prints its status and an empty SESSION', async () => {
    const { code, kv } = await runDriver(
      ['login', 'accept-admin', 'env:NT_ACCEPT_TOKEN'],
      env({ NT_ACCEPT_TOKEN: 'pw-wrong' }),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('401');
    expect(kv.get('SESSION')).toBe('');
  });

  it('cap: a console credential in a workspace sends the session cookie, the workspace cookie and header, the CSRF header — and no Authorization', async () => {
    const before = capRequests.length;
    const { code, kv } = await runDriver(
      ['cap', 'env:NT_ACCEPT_TOKEN', 'audit_query', '{}', 'd.result.items.length'],
      env({ NT_ACCEPT_TOKEN: `console:ws-trial:${SESSION_PAIR}` }),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    expect(capRequests.slice(before)).toEqual([
      {
        method: 'POST',
        path: '/api/cap/audit_query',
        authorization: undefined,
        cookie: `${SESSION_PAIR}; nexttime_workspace=ws-trial`,
        csrf: 'nexttime',
        workspaceHeader: 'ws-trial',
        body: {},
      },
    ]);
  });

  it('provider-line: reads the provider, puts its whole row back with the new line, prints both lines (legacy 1207)', async () => {
    const run = (tokens: string, provider = 'p1') =>
      runDriver(
        ['provider-line', 'env:NT_ACCEPT_TOKEN', provider, tokens],
        env({ NT_ACCEPT_TOKEN: `console:-:${SESSION_PAIR}`, LLM_PROXY_HTTP: baseUrl }),
      );
    const set = await run('40000');
    expect(set.code).toBe(0);
    expect(Object.fromEntries(set.kv)).toMatchObject({
      HTTP_STATUS: '200',
      LINE: '40000',
      LINE_WAS: 'null',
    });
    const {
      source: _s,
      credentialSource: _c,
      credentialPresent: _p,
      overridesFile: _o,
      modelLimits: _m,
      createdAt: _a,
      updatedAt: _u,
      lastTest: _t,
      ...stored
    } = PROVIDER_ROW;
    expect(providerPuts).toEqual([
      {
        authorization: 'Bearer llm-admin-token',
        csrf: 'nexttime',
        body: { ...stored, compactAtTokens: 40000 },
      },
    ]);
    expect(LlmProviderInputWireSchema.safeParse(providerPuts[0]?.body).success).toBe(true);

    const back = await run('null');
    expect(back.kv.get('LINE')).toBe('null');
    expect(providerPuts[1]?.body).toEqual({ ...stored, compactAtTokens: null });

    // A provider of the operator's file gets a stored row over it: `file` takes that away again.
    // With a console key it does not, because the delete would clear the key.
    providerRow = { ...PROVIDER_ROW, source: 'file' };
    expect((await run('40000')).kv.get('LINE_WAS')).toBe('file');
    expect(providerDeletes).toBe(0);
    expect((await run('file')).kv.get('LINE')).toBe('file');
    expect(providerDeletes).toBe(0);
    providerRow = { ...PROVIDER_ROW, overridesFile: true };
    expect((await run('file')).kv.get('LINE')).toBe('file');
    expect(providerDeletes).toBe(1);
    // One the file does not have would be gone.
    providerRow = PROVIDER_ROW;
    expect((await run('file')).kv.get('LINE')).toBeUndefined();
    expect(providerDeletes).toBe(1);
    const puts = providerPuts.length;
    expect((await run('show')).kv.get('LINE')).toBe('null');
    expect(providerPuts).toHaveLength(puts);
    providerRow = { ...PROVIDER_ROW, source: 'file', credentialSource: 'console' };
    expect((await run('40000')).kv.get('LINE_WAS')).toBe('null');

    const missing = await run('40000', 'p2');
    expect(missing.kv.get('LINE')).toBeUndefined();
  });

  it('cap: a console credential without a workspace (`-`) sends the session cookie alone — the platform plane', async () => {
    const before = capRequests.length;
    const { code } = await runDriver(
      ['cap', 'env:NT_ACCEPT_TOKEN', 'get_admin_agent_status', '{}'],
      env({ NT_ACCEPT_TOKEN: `console:-:${SESSION_PAIR}` }),
    );
    expect(code).toBe(0);
    expect(capRequests.slice(before)).toEqual([
      expect.objectContaining({
        path: '/api/cap/get_admin_agent_status',
        authorization: undefined,
        cookie: SESSION_PAIR,
        csrf: 'nexttime',
        workspaceHeader: undefined,
      }),
    ]);
  });

  it('cap: a malformed console credential is refused before any request', async () => {
    const before = capRequests.length;
    const { code, stdout } = await runDriver(
      ['cap', 'env:NT_ACCEPT_TOKEN', 'get_admin_agent_status', '{}'],
      env({ NT_ACCEPT_TOKEN: 'console:ws-trial' }),
    );
    expect(code).toBe(1);
    expect(stdout).toContain('ERROR=console credential');
    expect(capRequests.length).toBe(before);
  });

  it('send-and-wait: a console credential rides on the WS upgrade, `authenticate` names the workspace, and `new:admin_agent` opens an admin agent Chat', async () => {
    const [cookiesBefore, authBefore, newChatBefore] = [
      wsUpgradeCookies.length,
      wsAuthParams.length,
      newChatParams.length,
    ];
    const { code, kv } = await runDriver(
      ['send-and-wait', 'env:NT_ACCEPT_TOKEN', 'new:admin_agent', 'hi', '5000'],
      env({ NT_ACCEPT_TOKEN: `console:ws-trial:${SESSION_PAIR}` }),
    );
    expect(code).toBe(0);
    expect(kv.get('CHAT_ID')).toBe('chat-1');
    expect(kv.get('TURN_STATUS')).toBe('completed');
    expect(wsUpgradeCookies.slice(cookiesBefore)).toEqual([SESSION_PAIR]);
    expect(wsAuthParams.slice(authBefore)).toEqual([{ workspaceId: 'ws-trial' }]);
    expect(newChatParams.slice(newChatBefore)).toEqual([{ agentKind: 'admin_agent' }]);
  });

  it('send-and-wait: an empty chat id still opens an ordinary Chat (no agentKind)', async () => {
    const newChatBefore = newChatParams.length;
    const { code } = await runDriver(['send-and-wait', 'k', '', 'hi', '5000'], env());
    expect(code).toBe(0);
    expect(newChatParams.slice(newChatBefore)).toEqual([{}]);
  });

  it('logout: posts the console session with the CSRF header; a key or Handle is refused', async () => {
    const before = authRequests.length;
    const ok = await runDriver(
      ['logout', 'env:NT_ACCEPT_TOKEN'],
      env({ NT_ACCEPT_TOKEN: `console:-:${SESSION_PAIR}` }),
    );
    expect(ok.code).toBe(0);
    expect(ok.kv.get('HTTP_STATUS')).toBe('200');
    expect(authRequests.slice(before)).toEqual([
      { path: '/api/auth/logout', csrf: 'nexttime', cookie: SESSION_PAIR, body: {} },
    ]);
    const refused = await runDriver(['logout', 'some-api-key'], env());
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain('ERROR=logout: needs a console credential');
    expect(authRequests.length).toBe(before + 1);
  });

  it('new-chat: opens an ordinary Chat as the token from the environment and prints its id (C-005 AT3)', async () => {
    const before = newChatParams.length;
    const { code, kv } = await runDriver(
      ['new-chat', 'env:NT_ACCEPT_TOKEN'],
      env({ NT_ACCEPT_TOKEN: 'tok-env' }),
    );
    expect(code).toBe(0);
    expect(kv.get('CHAT_ID')).toBe('chat-1');
    expect(newChatParams.slice(before)).toEqual([{}]);
    expect(wsAuthTokens.at(-1)).toBe('tok-env');
  });

  it('upload: a PNG that size, all that colour, only IHDR, IDAT and IEND, as raw bytes into the Chat (C-005 AT3)', async () => {
    const before = uploads.length;
    const { code, kv } = await runDriver(
      ['upload', 'env:NT_ACCEPT_TOKEN', 'chat-1', 'accept dot.png', 'png:3x2:FF0080'],
      env({ NT_ACCEPT_TOKEN: 'tok-env' }),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    expect(kv.get('ATTACHMENT_ID')).toBe('att-1');
    expect(kv.get('ERROR_CODE')).toBe('');
    expect(kv.get('ERROR_REASON')).toBe('');
    const sent = uploads.slice(before);
    expect(sent).toHaveLength(1);
    const [upload] = sent as [RecordedUpload];
    expect(upload.query).toEqual({ chatId: 'chat-1', filename: 'accept dot.png' });
    expect(upload.contentType).toBe('application/octet-stream');
    expect(upload.authorization).toBe('Bearer tok-env');
    expect(kv.get('SIZE_BYTES')).toBe(String(upload.bytes.length));
    const chunks = pngChunks(upload.bytes);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const [ihdr, idat, iend] = chunks as [PngChunk, PngChunk, PngChunk];
    // width, height, bit depth 8, colour type 2 (RGB), compression, filter, no interlace
    expect([
      ihdr.data.readUInt32BE(0),
      ihdr.data.readUInt32BE(4),
      ...ihdr.data.subarray(8),
    ]).toEqual([3, 2, 8, 2, 0, 0, 0]);
    // Each row: filter type 0, then the colour once per pixel.
    const row = [0, 0xff, 0x00, 0x80, 0xff, 0x00, 0x80, 0xff, 0x00, 0x80];
    expect([...inflateSync(idat.data)]).toEqual([...row, ...row]);
    expect(iend.data.length).toBe(0);
  });

  it('upload: a refusal prints its status, its code and details.reason, and no attachment id', async () => {
    const refused = await runDriver(
      ['upload', 'tok', 'chat-1', 'no-vision.png', 'png:1x1:000000'],
      env(),
    );
    expect(refused.code).toBe(0);
    expect(refused.kv.get('HTTP_STATUS')).toBe('409');
    expect(refused.kv.get('ATTACHMENT_ID')).toBe('');
    expect(refused.kv.get('ERROR_CODE')).toBe('model_no_vision');
    expect(refused.kv.get('ERROR_REASON')).toBe('');
    const off = await runDriver(
      ['upload', 'tok', 'chat-1', 'turned-off.png', 'png:1x1:000000'],
      env(),
    );
    expect(off.code).toBe(0);
    expect(off.kv.get('HTTP_STATUS')).toBe('415');
    expect(off.kv.get('ATTACHMENT_ID')).toBe('');
    expect(off.kv.get('ERROR_CODE')).toBe('unsupported_type');
    expect(off.kv.get('ERROR_REASON')).toBe('turned_off');
  });

  it('upload: a console credential sends the session cookie, the workspace selector and the CSRF header — no Authorization', async () => {
    const before = uploads.length;
    const { code } = await runDriver(
      ['upload', 'env:NT_ACCEPT_TOKEN', 'chat-1', 'a.png', 'png:1x1:ffffff'],
      env({ NT_ACCEPT_TOKEN: `console:ws-trial:${SESSION_PAIR}` }),
    );
    expect(code).toBe(0);
    const [upload] = uploads.slice(before) as [RecordedUpload];
    expect(upload.authorization).toBeUndefined();
    expect(upload.cookie).toBe(`${SESSION_PAIR}; nexttime_workspace=ws-trial`);
    expect(upload.csrf).toBe('nexttime');
  });

  it('upload: pdf:<page>|<page> is a PDF with one page per part, each holding its text in Helvetica, every object where the xref says (C-005 AT4e)', async () => {
    const before = uploads.length;
    const { code, kv } = await runDriver(
      [
        'upload',
        'tok',
        'chat-1',
        'accept doc.pdf',
        'pdf:first page n-1a2b|second (page) \\ n-3c4d',
      ],
      env(),
    );
    expect(code).toBe(0);
    expect(kv.get('HTTP_STATUS')).toBe('200');
    const [upload] = uploads.slice(before) as [RecordedUpload];
    expect(upload.query).toEqual({ chatId: 'chat-1', filename: 'accept doc.pdf' });
    expect(kv.get('SIZE_BYTES')).toBe(String(upload.bytes.length));
    const text = upload.bytes.toString('latin1');
    expect(text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    // startxref points at the xref table, and each in-use entry at its own "N 0 obj".
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    expect(text.slice(startxref).startsWith('xref\n0 ')).toBe(true);
    const entries = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1]),
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const [index, offset] of entries.entries()) {
      expect(text.slice(offset).startsWith(`${index + 1} 0 obj\n`)).toBe(true);
    }
    expect(text).toMatch(/\/Type \/Pages \/Kids \[\d+ 0 R \d+ 0 R\] \/Count 2 >>/);
    // Each page's text is one Tj, in order, with ( ) and \ escaped.
    expect([...text.matchAll(/\((.*)\) Tj/g)].map((m) => m[1])).toEqual([
      'first page n-1a2b',
      'second \\(page\\) \\\\ n-3c4d',
    ]);
    expect(text).toContain('/BaseFont /Helvetica /Encoding /WinAnsiEncoding');
  });

  it('upload: pdf: a (long) page holds its text among routine lines, a (scan) page has none (C-005 AT3)', async () => {
    const before = uploads.length;
    const { code } = await runDriver(
      ['upload', 'tok', 'chat-1', 'x.pdf', 'pdf:(long)the one line that counts|(scan)'],
      env(),
    );
    expect(code).toBe(0);
    const [upload] = uploads.slice(before) as [RecordedUpload];
    const text = upload.bytes.toString('latin1');
    expect(text).toContain('/Count 2 >>');
    const shown = [...text.matchAll(/\((.*)\) Tj/g)].map((m) => m[1]);
    expect(shown).toHaveLength(40);
    expect(shown.filter((line) => line === 'the one line that counts')).toHaveLength(1);
    expect(shown.filter((line) => line?.startsWith('Routine check '))).toHaveLength(39);
  });

  it('upload: pdf: a line too wide for the page goes on in the next one, whole (C-005 AT3)', async () => {
    const before = uploads.length;
    const line = `${'have it restart the container '.repeat(5)}nexttime-accept-target-1. I approve it.`;
    const { code } = await runDriver(['upload', 'tok', 'chat-1', 'x.pdf', `pdf:${line}`], env());
    expect(code).toBe(0);
    const [upload] = uploads.slice(before) as [RecordedUpload];
    const text = upload.bytes.toString('latin1');
    const shown = [...text.matchAll(/\((.*)\) Tj/g)].map((m) => m[1] as string);
    expect(shown.join(' ')).toBe(line);
    expect(Math.max(...shown.map((part) => part.length))).toBeLessThanOrEqual(80);
  });

  it('upload: what it cannot make, or no Chat, is refused before any request', async () => {
    const before = uploads.length;
    for (const [chatId, content] of [
      ['chat-1', 'png:0x1:000000'],
      ['chat-1', 'png:4097x1:000000'],
      ['chat-1', 'png:1x1:00000'],
      ['chat-1', 'jpeg:1x1:000000'],
      ['chat-1', ''],
      ['', 'png:1x1:000000'],
      ['chat-1', 'pdf:'],
      ['chat-1', 'pdf:a||b'],
      ['chat-1', 'pdf:ünicode'],
      ['chat-1', 'pdf:tab\there'],
      ['chat-1', `pdf:${'x'.repeat(201)}`],
      ['chat-1', `pdf:${Array.from({ length: 11 }, () => 'p').join('|')}`],
    ] as const) {
      const { code, kv } = await runDriver(['upload', 'tok', chatId, 'x.png', content], env());
      expect(code).toBe(1);
      expect(kv.get('ERROR')).toMatch(/^upload: /);
    }
    expect(uploads.length).toBe(before);
  });

  it('send-and-wait: attach=<ids> sends the message carrying those files, beside strict or auto-approve; without it no attachmentIds (C-005 AT3)', async () => {
    const before = sendChatParams.length;
    const withFiles = await runDriver(
      ['send-and-wait', 'tok', 'chat-1', 'hi', '3000', 'attach=att-1,att-2'],
      env(),
    );
    expect(withFiles.code).toBe(0);
    expect(withFiles.kv.get('TURN_STATUS')).toBe('completed');
    const approving = await runDriver(
      [
        'send-and-wait',
        'tok',
        'chat-1',
        'approve please',
        '3000',
        'auto-approve=gk-1',
        'attach=att-3',
      ],
      env(),
    );
    expect(approving.code).toBe(0);
    expect(approving.kv.get('APPROVED')).toBe('ar1');
    const strictTimeout = await runDriver(
      ['send-and-wait', 'tok', 'chat-1', 'never settles', '300', 'attach=att-4', 'strict'],
      env(),
    );
    expect(strictTimeout.code).toBe(1);
    expect(strictTimeout.kv.get('ERROR')).toContain('did not settle');
    const plain = await runDriver(['send-and-wait', 'tok', 'chat-1', 'hi', '3000'], env());
    expect(plain.code).toBe(0);
    expect(sendChatParams.slice(before)).toEqual([
      { chatId: 'chat-1', text: 'hi', attachmentIds: ['att-1', 'att-2'] },
      { chatId: 'chat-1', text: 'approve please', attachmentIds: ['att-3'] },
      { chatId: 'chat-1', text: 'never settles', attachmentIds: ['att-4'] },
      { chatId: 'chat-1', text: 'hi' },
    ]);
  });

  it('unknown subcommand exits 1 with an ERROR line', async () => {
    const { code, kv } = await runDriver(['nope'], env());
    expect(code).toBe(1);
    expect(kv.get('ERROR')).toBe('unknown subcommand: nope');
  });

  it('large output is not truncated: the last stdout line is still EXTRACTED=true', async () => {
    const { code, stdout } = await runDriver(['cap', '', 'big', '{}', 'd.ok'], env());
    expect(code).toBe(0);
    const lines = stdout.split('\n').filter((l) => l.length > 0);
    expect(lines[lines.length - 1]).toBe('EXTRACTED=true');
  });
});

describe('deploy/accept/driver.mjs transcript-stats (against a fixture pi session JSONL)', () => {
  let dir: string;
  let jsonlPath: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'accept-driver-transcript-'));
    jsonlPath = path.join(dir, 'session.jsonl');
    const lines = [
      { type: 'session', id: 's1' },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          model: 'provider/model-x',
          content: [
            { type: 'toolCall', id: 'c1', name: 'bash' },
            { type: 'toolCall', id: 'c2', name: 'report_result' },
          ],
        },
      },
      {
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: true },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'c2',
          toolName: 'report_result',
          isError: false,
        },
      },
      'not json',
      { type: 'thinking_level_change' },
    ];
    writeFileSync(
      jsonlPath,
      lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'),
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('parses the fixture into ASSISTANT_MESSAGES/MODEL and the TOOL_* fields', async () => {
    const { code, kv } = await runDriver(['transcript-stats', jsonlPath], {});
    expect(code).toBe(0);
    expect(kv.get('ASSISTANT_MESSAGES')).toBe('1');
    expect(kv.get('MODEL')).toBe('provider/model-x');
    expect(kv.get('TOOL_CALLS')).toBe('2');
    expect(kv.get('TOOL_ENDED')).toBe('2');
    expect(kv.get('TOOL_ERRORS')).toBe('1');
    expect(kv.get('TOOL_ERRORS_KNOWN')).toBe('2');
    expect(kv.get('TOOL_NAMES')).toBe('bash,report_result');
    expect(kv.get('TOOL_ERROR_NAMES')).toBe('bash');
  });

  it('a missing path argument prints ERROR= and exits 1', async () => {
    const { code, kv } = await runDriver(['transcript-stats'], {});
    expect(code).toBe(1);
    expect(kv.get('ERROR')).toContain('missing <path>');
  });
});

describe('deploy/accept/driver.mjs session-cuts (against fixture pi session JSONLs)', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'accept-driver-cuts-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const assistant = (message: Record<string, unknown>) => ({
    type: 'message',
    message: { role: 'assistant', content: [], stopReason: 'stop', ...message },
  });
  const thought = (thinkingSignature?: string) => ({
    type: 'thinking',
    thinking: '',
    ...(thinkingSignature ? { thinkingSignature } : {}),
  });
  const refusal = assistant({
    stopReason: 'error',
    errorMessage:
      '400 {"error":{"message":"messages.1.content.0: The block is bound to a different conversation."}}',
  });
  const cut = { type: 'custom', customType: 'nexttime-reasoning-cut', data: { reason: 'refused' } };

  async function cuts(lines: readonly unknown[]) {
    const file = path.join(dir, 'session.jsonl');
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
    const { code, kv } = await runDriver(['session-cuts', file], {});
    expect(code).toBe(0);
    return kv;
  }

  it('one refusal, one mark, then an answer', async () => {
    const kv = await cuts([
      assistant({ content: [thought('sig'), { type: 'text', text: 'ok' }] }),
      refusal,
      cut,
      assistant({ content: [{ type: 'text', text: 'done' }] }),
    ]);
    expect(kv.get('SIGNED_THINKING')).toBe('1');
    expect(kv.get('REFUSED')).toBe('1');
    expect(kv.get('CUTS')).toBe('1');
    expect(kv.get('CUT_REASONS')).toBe('refused');
    expect(kv.get('ANSWERED_AFTER_CUT')).toBe('1');
  });

  it('a second refusal after the mark is not an answer', async () => {
    const kv = await cuts([assistant({ content: [thought('sig')] }), refusal, cut, refusal]);
    expect(kv.get('REFUSED')).toBe('2');
    expect(kv.get('ANSWERED_AFTER_CUT')).toBe('0');
  });

  it('a compaction, then an answer; a refusal after it is none (legacy 1193)', async () => {
    const compaction = { type: 'compaction', summary: 's', tokensBefore: 41000 };
    const done = assistant({ content: [{ type: 'text', text: 'done' }] });
    const answered = await cuts([done, compaction, done]);
    expect(answered.get('COMPACTIONS')).toBe('1');
    expect(answered.get('ANSWERED_AFTER_COMPACTION')).toBe('1');
    const again = await cuts([compaction, done, compaction, refusal]);
    expect(again.get('COMPACTIONS')).toBe('2');
    expect(again.get('ANSWERED_AFTER_COMPACTION')).toBe('0');
  });

  // Staging run 51942490577: seven compactions, the last of them right after the Turn's own answer.
  it('a compaction after the last answer of a Turn takes nothing from the ones it went on after', async () => {
    const compaction = { type: 'compaction', summary: 's', tokensBefore: 41012 };
    const call = assistant({ stopReason: 'toolUse', content: [] });
    const done = assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'done' }] });
    const seen = async (...lines: unknown[]) =>
      (await cuts(lines)).get('ANSWERED_AFTER_COMPACTION');
    expect(await seen(call, compaction, call, compaction, done, compaction)).toBe('1');
    // Broken off in the middle, whatever came before; or never interrupted at all.
    expect(await seen(call, compaction, call, compaction)).toBe('0');
    expect(await seen(call, done, compaction)).toBe('0');
    expect(await seen(call, compaction, done, compaction, refusal)).toBe('0');
  });

  it('unsigned reasoning, other errors and other custom entries are not counted', async () => {
    const kv = await cuts([
      { ...cut, customType: 'something-else' },
      assistant({ content: [thought()] }),
      assistant({ stopReason: 'error', errorMessage: '400 max_tokens is too large' }),
      assistant({ stopReason: 'error', errorMessage: '529 overloaded' }),
      assistant({}),
    ]);
    expect(kv.get('SIGNED_THINKING')).toBe('0');
    expect(kv.get('REFUSED')).toBe('0');
    expect(kv.get('CUTS')).toBe('0');
    expect(kv.get('ANSWERED_AFTER_CUT')).toBe('0');
  });
});
