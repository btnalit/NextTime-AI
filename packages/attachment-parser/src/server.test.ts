import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_PARSER_LIMITS, type AttachmentParserCategory } from '@nexttime/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Aftermath,
  CHILD_GID,
  CHILD_UID,
  type ChildEnd,
  type ParserServer,
  answerFor,
  createParserServer,
  listenOnSocket,
  readerCommand,
  reapAndCheck,
} from './server.js';

interface Reply {
  status: number;
  body: unknown;
  /** The server said it closes the connection after this reply. */
  closes: boolean;
  /** The server said 100 before this reply. */
  continued: boolean;
}

/** One HTTP request over the socket; `body` undefined sends headers only and leaves it open. With
 *  an `expect: 100-continue` header the body waits for the server's 100, as the kernel's does. */
function send(
  socketPath: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let continued = false;
    const outgoing = request(
      {
        socketPath,
        method: options.method ?? 'POST',
        path: options.path ?? '/v1/parse',
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: response.statusCode ?? 0,
            body: text === '' ? undefined : JSON.parse(text),
            closes: response.headers.connection === 'close',
            continued,
          });
          outgoing.destroy();
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.on('continue', () => {
      continued = true;
      if (options.headers?.expect !== undefined) outgoing.end(options.body);
    });
    if (options.body !== undefined && options.headers?.expect === undefined) {
      outgoing.end(options.body);
    } else outgoing.flushHeaders();
  });
}

const fileHeaders = (bytes: Buffer, category = 'document'): Record<string, string> => ({
  'content-type': 'application/octet-stream',
  'content-length': String(bytes.length),
  'x-attachment-category': category,
});

/** A child's answer for a document whose text says how many bytes it was given. */
const ANSWER_BYTES = `
  let size = 0;
  process.stdin.on('data', (chunk) => { size += chunk.length; });
  process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ protocol: 1, outcome: 'parsed', reason: null,
      units: [{ kind: 'body', text: 'bytes ' + size + ' ' + process.argv[1] }] }));
  });
`;

let dir: string;
let socketPath: string;
let parser: ParserServer;
let childScript: string;
let spawned: ChildProcess[];
let aftermath: Aftermath;
let afterRequests: number;
let tainted: number;

const start = async (timeoutMs = 10_000, spawnChild?: () => ChildProcess): Promise<void> => {
  parser = createParserServer({
    socketPath,
    timeoutMs,
    spawnChild: (category: AttachmentParserCategory) => {
      const child =
        spawnChild?.() ??
        spawn(process.execPath, ['-e', childScript, category], {
          cwd: dir,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      spawned.push(child);
      return child;
    },
    afterRequest: () => {
      afterRequests += 1;
      return aftermath;
    },
    onTainted: () => {
      tainted += 1;
    },
  });
  await listenOnSocket(parser.server, socketPath);
};

/** Waits until `check` holds (the server's work after an answer is asynchronous). */
async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(check()).toBe(true);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'attachment-parser-'));
  socketPath = join(dir, 'parser.sock');
  childScript = ANSWER_BYTES;
  spawned = [];
  aftermath = 'clean';
  afterRequests = 0;
  tainted = 0;
});

afterEach(async () => {
  await parser?.stop();
  for (const child of spawned) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

describe('the parser’s socket (design §6.2, §6.4)', () => {
  it('gives a file to a child of its category and answers with what the child said', async () => {
    await start();
    const bytes = Buffer.alloc(100_000, 1);
    const reply = await send(socketPath, { headers: fileHeaders(bytes, 'table'), body: bytes });
    expect(reply.status).toBe(200);
    // The child said `body`, not a table's `sheet`: not this category's answer.
    expect(reply.body).toEqual({
      protocol: 1,
      outcome: 'unreadable',
      reason: 'damaged',
      units: [],
    });
    const document = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    expect(document.body).toEqual({
      protocol: 1,
      outcome: 'parsed',
      reason: null,
      units: [{ kind: 'body', text: 'bytes 100000 document' }],
    });
    await until(() => afterRequests === 2);
    expect(tainted).toBe(0);
  });

  it('makes the socket its owner’s and group’s only, replacing whatever was at its path', async () => {
    writeFileSync(socketPath, 'left over');
    await start();
    const stat = statSync(socketPath);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o660);
  });

  it('answers its health while a file is being read, and refuses a second file then', async () => {
    childScript = 'setTimeout(() => {}, 60_000);';
    await start();
    const bytes = Buffer.from('x');
    const first = send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    await until(() => spawned.length === 1);
    expect(await send(socketPath, { method: 'GET', path: '/healthz' })).toMatchObject({
      status: 200,
      body: { protocol: 1 },
    });
    const second = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    expect(second).toMatchObject({ status: 503, closes: true });
    expect(spawned).toHaveLength(1);
    spawned[0]?.kill('SIGKILL');
    // A SIGKILL the parent did not send: the system's, for memory.
    expect((await first).body).toMatchObject({ outcome: 'unreadable', reason: 'over_limit' });
  });

  it('to a sender that asks first (Expect: 100-continue), says 100 only when it takes the file', async () => {
    const asking = (bytes: Buffer, category?: string) => ({
      ...fileHeaders(bytes, category),
      expect: '100-continue',
    });
    await start();
    const bytes = Buffer.alloc(100_000, 1);
    expect(await send(socketPath, { headers: asking(bytes), body: bytes })).toMatchObject({
      status: 200,
      continued: true,
      body: { outcome: 'parsed', units: [{ kind: 'body', text: 'bytes 100000 document' }] },
    });
    await until(() => afterRequests === 1);
    // Refused from the headers: none of these was told to send its bytes.
    expect(await send(socketPath, { headers: asking(bytes, 'image'), body: bytes })).toMatchObject({
      status: 400,
      closes: true,
      continued: false,
    });
    expect(
      await send(socketPath, {
        headers: {
          ...asking(bytes),
          'content-length': String(ATTACHMENT_PARSER_LIMITS.requestBytes + 1),
        },
        body: bytes,
      }),
    ).toMatchObject({ status: 413, closes: true, continued: false });
    childScript = 'setTimeout(() => {}, 60_000);';
    const first = send(socketPath, { headers: asking(bytes), body: bytes });
    await until(() => spawned.length === 2);
    expect(await send(socketPath, { headers: asking(bytes), body: bytes })).toMatchObject({
      status: 503,
      closes: true,
      continued: false,
    });
    spawned[1]?.kill('SIGKILL');
    expect(await first).toMatchObject({ status: 200, continued: true });
  });

  it('refuses a request it should not have been sent, without starting a child', async () => {
    await start();
    const bytes = Buffer.from('x');
    const without = (header: string) => {
      const headers = fileHeaders(bytes);
      delete headers[header];
      return headers;
    };
    for (const headers of [
      without('x-attachment-category'),
      { ...fileHeaders(bytes), 'x-attachment-category': 'image' },
      { ...fileHeaders(bytes), 'content-type': 'text/plain' },
      { ...fileHeaders(bytes), 'content-type': 'application/json' },
    ]) {
      const reply = await send(socketPath, { headers, body: bytes });
      expect(reply).toMatchObject({
        status: 400,
        closes: true,
        body: { protocol: 1, status: 400 },
      });
    }
    // Chunked: no content-length.
    const chunked = await new Promise<number>((resolve, reject) => {
      const outgoing = request(
        { socketPath, method: 'POST', path: '/v1/parse', headers: without('content-length') },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      outgoing.on('error', reject);
      outgoing.write('x');
      outgoing.end();
    });
    expect(chunked).toBe(400);
    expect(spawned).toHaveLength(0);
    expect(afterRequests).toBe(0);
  });

  it('refuses a request with both a length and chunked transfer, without starting a child', async () => {
    await start();
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(socketPath);
      let answer = '';
      socket.on('data', (chunk: Buffer) => {
        answer += chunk.toString('latin1');
      });
      socket.on('end', () => resolve(answer.split('\r\n')[0] ?? ''));
      socket.on('error', reject);
      socket.end(
        'POST /v1/parse HTTP/1.1\r\nHost: parser\r\ncontent-type: application/octet-stream\r\n' +
          'x-attachment-category: document\r\ncontent-length: 5\r\ntransfer-encoding: chunked\r\n\r\n' +
          '1\r\nx\r\n0\r\n\r\n',
      );
    });
    expect(status).toMatch(/^HTTP\/1\.1 400 /);
    expect(spawned).toHaveLength(0);
  });

  it('refuses a file past requestBytes from its length alone, reading none of it', async () => {
    await start();
    const reply = await send(socketPath, {
      headers: {
        ...fileHeaders(Buffer.alloc(0)),
        'content-length': String(ATTACHMENT_PARSER_LIMITS.requestBytes + 1),
      },
    });
    expect(reply).toMatchObject({ status: 413, closes: true });
    expect(spawned).toHaveLength(0);
  });

  it('answers 404 for anything else', async () => {
    await start();
    expect((await send(socketPath, { method: 'GET', path: '/v1/parse' })).status).toBe(404);
    expect(
      (await send(socketPath, { method: 'POST', path: '/healthz', body: Buffer.alloc(0) })).status,
    ).toBe(404);
    expect((await send(socketPath, { method: 'GET', path: '/' })).status).toBe(404);
  });

  it('kills a child past its time and answers timed_out', async () => {
    childScript = 'process.stdin.resume(); setTimeout(() => {}, 60_000);';
    await start(300);
    const bytes = Buffer.from('x');
    const started = Date.now();
    const reply = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    expect(reply.body).toEqual({
      protocol: 1,
      outcome: 'unreadable',
      reason: 'timed_out',
      units: [],
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(spawned[0]?.signalCode).toBe('SIGKILL');
    await until(() => afterRequests === 1);
  });

  it('kills a child whose answer runs past responseBytes and answers damaged', async () => {
    childScript = `
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      let left = ${ATTACHMENT_PARSER_LIMITS.responseBytes / (1024 * 1024)} + 1;
      const more = () => { while (left > 0) { left -= 1; if (!process.stdout.write(chunk)) return process.stdout.once('drain', more); } };
      more();
      setTimeout(() => {}, 60_000);
    `;
    await start();
    const bytes = Buffer.from('x');
    const reply = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    expect(reply.body).toEqual({
      protocol: 1,
      outcome: 'unreadable',
      reason: 'damaged',
      units: [],
    });
    expect(spawned[0]?.signalCode).toBe('SIGKILL');
  });

  it('maps how a child ended: out of heap, another exit, output that is not an answer', async () => {
    await start();
    const bytes = Buffer.from('x');
    const outcome = async (script: string) => {
      childScript = script;
      const reply = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
      await until(() => afterRequests === spawned.length);
      return reply.body;
    };
    expect(await outcome('process.abort();')).toMatchObject({ reason: 'over_limit' });
    expect(await outcome('process.exit(3);')).toMatchObject({ reason: 'damaged' });
    expect(await outcome('process.kill(process.pid, "SIGTERM");')).toMatchObject({
      reason: 'damaged',
    });
    expect(await outcome('process.stdout.write("not json");')).toMatchObject({ reason: 'damaged' });
    expect(
      await outcome(
        'process.stdout.write(JSON.stringify({ protocol: 1, outcome: "parsed", reason: null, units: [] }));',
      ),
    ).toMatchObject({ reason: 'damaged' });
    expect(
      await outcome(
        'process.stdout.write(JSON.stringify({ protocol: 1, outcome: "encrypted", reason: null, units: [] }), () => process.exit(4));',
      ),
    ).toMatchObject({ reason: 'damaged' });
    expect(
      await outcome(
        'process.stdout.write(JSON.stringify({ protocol: 1, outcome: "encrypted", reason: null, units: [] }));',
      ),
    ).toEqual({ protocol: 1, outcome: 'encrypted', reason: null, units: [] });
  });

  it('answers damaged when the child cannot start, and stays up', async () => {
    await start(10_000, () =>
      spawn(join(dir, 'no-such-program'), [], { stdio: ['pipe', 'pipe', 'ignore'] }),
    );
    const bytes = Buffer.from('x');
    const reply = await send(socketPath, { headers: fileHeaders(bytes), body: bytes });
    expect(reply.body).toMatchObject({ outcome: 'unreadable', reason: 'damaged' });
    await until(() => afterRequests === 1);
    expect((await send(socketPath, { method: 'GET', path: '/healthz' })).status).toBe(200);
  });

  it('kills the child of a request that went away before its body was sent', async () => {
    childScript = 'process.stdin.resume(); setTimeout(() => {}, 60_000);';
    await start();
    const outgoing = request({
      socketPath,
      method: 'POST',
      path: '/v1/parse',
      headers: fileHeaders(Buffer.alloc(1000)),
    });
    outgoing.on('error', () => undefined);
    outgoing.write(Buffer.alloc(10));
    await until(() => spawned.length === 1);
    outgoing.destroy();
    await until(() => afterRequests === 1);
    expect(spawned[0]?.signalCode).toBe('SIGKILL');
    // Not busy any more: the next file is read.
    childScript = ANSWER_BYTES;
    const bytes = Buffer.from('xyz');
    expect(
      (await send(socketPath, { headers: fileHeaders(bytes), body: bytes })).body,
    ).toMatchObject({
      outcome: 'parsed',
    });
  });

  it('stays busy and reports a container that is not clean after a file', async () => {
    aftermath = 'tainted';
    await start();
    const bytes = Buffer.from('x');
    expect((await send(socketPath, { headers: fileHeaders(bytes), body: bytes })).status).toBe(200);
    await until(() => tainted === 1);
    expect((await send(socketPath, { headers: fileHeaders(bytes), body: bytes })).status).toBe(503);
    expect(spawned).toHaveLength(1);
  });

  it('kills a running child when it stops', async () => {
    childScript = 'process.stdin.resume(); setTimeout(() => {}, 60_000);';
    await start();
    const bytes = Buffer.from('x');
    const pending = send(socketPath, { headers: fileHeaders(bytes), body: bytes }).catch(
      () => 'gone',
    );
    await until(() => spawned.length === 1);
    await parser.stop();
    expect(await pending).toBe('gone');
    await until(() => spawned[0]?.signalCode === 'SIGKILL');
  });
});

describe('how a child ended, as an answer (design §6.4 step 5)', () => {
  const end = (overrides: Partial<ChildEnd>): ChildEnd => ({
    code: 0,
    signal: null,
    timedOut: false,
    overflowed: false,
    killedByParent: false,
    stdout: Buffer.from(
      JSON.stringify({
        protocol: 1,
        outcome: 'parsed',
        reason: null,
        units: [{ kind: 'body', text: 'a' }],
      }),
    ),
    ...overrides,
  });
  const reason = (overrides: Partial<ChildEnd>) => answerFor(end(overrides), 'document').reason;

  it('is the child’s own answer only when it exited 0 with one that keeps the protocol', () => {
    expect(answerFor(end({}), 'document')).toMatchObject({ outcome: 'parsed' });
    expect(answerFor(end({}), 'pdf')).toMatchObject({ reason: 'damaged' });
    expect(reason({ stdout: Buffer.from('{') })).toBe('damaged');
    expect(reason({ stdout: Buffer.alloc(0) })).toBe('damaged');
    expect(
      reason({
        stdout: Buffer.from('{"protocol":1,"outcome":"parsed","reason":null,"units":[],"x":1}'),
      }),
    ).toBe('damaged');
  });

  it('is timed_out, over_limit or damaged by how it ended, whatever it printed', () => {
    expect(reason({ timedOut: true, signal: 'SIGKILL', killedByParent: true, code: null })).toBe(
      'timed_out',
    );
    expect(reason({ overflowed: true, signal: 'SIGKILL', killedByParent: true, code: null })).toBe(
      'damaged',
    );
    expect(reason({ signal: 'SIGABRT', code: null })).toBe('over_limit');
    expect(reason({ signal: 'SIGKILL', code: null })).toBe('over_limit');
    // A SIGKILL the parent sent for a request that went away: nobody reads this answer.
    expect(reason({ signal: 'SIGKILL', code: null, killedByParent: true })).toBe('damaged');
    expect(reason({ signal: 'SIGSEGV', code: null })).toBe('damaged');
    expect(reason({ code: 1 })).toBe('damaged');
    expect(reason({ code: -2 })).toBe('damaged');
  });
});

describe('cleaning up after a file (design §6.4 step 4)', () => {
  it('refuses to kill anything anywhere but as its container’s process 1', () => {
    expect(process.pid).not.toBe(1);
    expect(() => reapAndCheck(join(tmpdir(), 'none.sock'), { dev: 0, ino: 0 })).toThrow(
      'process 1',
    );
  });
});

describe('the parent process’s imports (design §6.4)', () => {
  it('loads no file-parsing library: Node’s own modules, the shared protocol, the server', () => {
    for (const file of ['server.ts', 'index.ts']) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      const imported = [
        ...source.matchAll(/(?:^|\n)\s*(?:import|export)[^;]*?from\s+'([^']+)'/g),
      ].map((match) => match[1]);
      const dynamic = [...source.matchAll(/\bimport\s*\(/g)];
      expect(dynamic, file).toHaveLength(0);
      expect(imported.length, file).toBeGreaterThan(0);
      for (const specifier of imported) {
        expect(
          specifier?.startsWith('node:') ||
            specifier === '@nexttime/shared' ||
            specifier === './server.js',
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });
});

describe('the command that starts a child (design §6.4 step 3)', () => {
  it('runs Node as the child user, reading only the application, with no code from strings', () => {
    const { file, args, options } = readerCommand('pdf');
    // No shell: util-linux's choom writes the child's own oom_score_adj, then execs Node.
    expect(file).toBe('/usr/bin/choom');
    expect(args.slice(0, 3)).toEqual(['-n', '1000', '--']);
    const node = args.slice(3);
    const appDir = join(import.meta.dirname, '..');
    expect(node).toEqual([
      process.execPath,
      '--permission',
      `--allow-fs-read=${appDir}`,
      '--disallow-code-generation-from-strings',
      `--max-old-space-size=${ATTACHMENT_PARSER_LIMITS.childHeapMib}`,
      '--v8-pool-size=1',
      join(appDir, 'dist', 'child.js'),
      'pdf',
    ]);
    expect(options).toEqual({
      uid: CHILD_UID,
      gid: CHILD_GID,
      env: { UV_THREADPOOL_SIZE: '1' },
      cwd: appDir,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    expect(CHILD_UID).not.toBe(0);
    expect(CHILD_GID).not.toBe(0);
  });
});
