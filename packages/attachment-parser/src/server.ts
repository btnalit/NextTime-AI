import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { chmodSync, readdirSync, rmSync, statSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_PARSER_CATEGORY_HEADER,
  ATTACHMENT_PARSER_HEALTH_PATH,
  ATTACHMENT_PARSER_LIMITS,
  ATTACHMENT_PARSER_PARSE_PATH,
  ATTACHMENT_PARSER_PROTOCOL_VERSION,
  type AttachmentParseFailure,
  type AttachmentParseResult,
  type AttachmentParserCategory,
  AttachmentParserCategorySchema,
  attachmentParseResultSchemaFor,
} from '@nexttime/shared';

/**
 * The parser's parent process (design §6.2, §6.4): the container's process 1. It answers the
 * protocol on a Unix socket, one file at a time, and reads none of them itself — each file is read
 * by a child process started for it as another user, and whatever is left in the container when
 * the answer is given is killed. It loads no file-parsing library; it imports Node's own modules and
 * `@nexttime/shared` for the protocol's constants and the answer's schema, which it holds the
 * child's answer to.
 */

/** The user and group the child runs as: no capabilities, no write anywhere (design §6.4 step 3). */
export const CHILD_UID = 10_002;
export const CHILD_GID = 10_002;

/** How one request's child ended, for {@link answerFor}. */
export interface ChildEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The parent killed it when its time was up. */
  timedOut: boolean;
  /** Its output went past `ATTACHMENT_PARSER_LIMITS.responseBytes`; the parent killed it. */
  overflowed: boolean;
  /** The parent sent the `SIGKILL` it ended with (for time, output, or a request that went away). */
  killedByParent: boolean;
  stdout: Buffer;
}

const unreadable = (reason: AttachmentParseFailure): AttachmentParseResult => ({
  protocol: ATTACHMENT_PARSER_PROTOCOL_VERSION,
  outcome: 'unreadable',
  reason,
  units: [],
});

/**
 * The answer for a file whose child ended as `end` (design §6.4 step 5): its own answer when it
 * exited 0 with one that keeps the protocol for this category; `timed_out` when its time ran out;
 * `over_limit` when it ran out of heap (Node aborts) or the system killed it for memory (a
 * `SIGKILL` the parent did not send); `damaged` for anything else — another exit, another signal,
 * output past the limit, output that is not a valid answer.
 */
export function answerFor(
  end: ChildEnd,
  category: AttachmentParserCategory,
): AttachmentParseResult {
  if (end.timedOut) return unreadable('timed_out');
  if (end.overflowed) return unreadable('damaged');
  if (end.signal === 'SIGABRT' || (end.signal === 'SIGKILL' && !end.killedByParent)) {
    return unreadable('over_limit');
  }
  if (end.code !== 0 || end.signal !== null) return unreadable('damaged');
  let value: unknown;
  try {
    value = JSON.parse(end.stdout.toString('utf8'));
  } catch {
    return unreadable('damaged');
  }
  const checked = attachmentParseResultSchemaFor(category).safeParse(value);
  return checked.success ? checked.data : unreadable('damaged');
}

/** What the parent finds after it has killed everything else in the container. */
export type Aftermath = 'clean' | 'tainted';

export interface ParserServerOptions {
  socketPath: string;
  timeoutMs: number;
  /** Starts the child that reads one file of `category` (stdin: the file; stdout: the answer). */
  spawnChild(category: AttachmentParserCategory): ChildProcess;
  /** Runs after every request, its answer given: kills what is left and checks the container. */
  afterRequest(): Aftermath;
  /** The container is not clean: the parent exits, and the container restarts. */
  onTainted(): void;
}

export interface ParserServer {
  readonly server: Server;
  /** Stops taking requests, kills a child that is running, and closes the socket. */
  stop(): Promise<void>;
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
};

/** A status that is not an answer about the file (400, 404, 413, 503): the connection is closed
 *  after it, so a body that was not read is never read. A client still writing its body when the
 *  connection closes may get a write error and never read this status, so the kernel asks first
 *  (`Expect: 100-continue`) and is refused before it sends any of it. */
const refuse = (response: ServerResponse, status: number): void => {
  response.shouldKeepAlive = false;
  json(response, status, { protocol: ATTACHMENT_PARSER_PROTOCOL_VERSION, status });
};

const contentLengthOf = (request: IncomingMessage): number | undefined => {
  const raw = request.headers['content-length'];
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return undefined;
  const length = Number(raw);
  return Number.isSafeInteger(length) ? length : undefined;
};

export function createParserServer(options: ParserServerOptions): ParserServer {
  let busy = false;
  let stopping = false;
  let running: ChildProcess | undefined;

  const parse = (request: IncomingMessage, response: ServerResponse, asksFirst: boolean): void => {
    if (busy || stopping) {
      refuse(response, 503);
      return;
    }
    const category = AttachmentParserCategorySchema.safeParse(
      request.headers[ATTACHMENT_PARSER_CATEGORY_HEADER],
    );
    const contentType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    const length = contentLengthOf(request);
    if (
      !category.success ||
      contentType !== 'application/octet-stream' ||
      request.headers['transfer-encoding'] !== undefined ||
      length === undefined
    ) {
      refuse(response, 400);
      return;
    }
    if (length > ATTACHMENT_PARSER_LIMITS.requestBytes) {
      refuse(response, 413);
      return;
    }

    busy = true;
    const child = options.spawnChild(category.data);
    running = child;
    // A child that could not start ends with `close` too (a negative code: `damaged`).
    child.on('error', () => undefined);
    const end: ChildEnd = {
      code: null,
      signal: null,
      timedOut: false,
      overflowed: false,
      killedByParent: false,
      stdout: Buffer.alloc(0),
    };
    const kill = () => {
      end.killedByParent = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      end.timedOut = true;
      kill();
    }, options.timeoutMs);

    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (end.overflowed) return;
      size += chunk.length;
      if (size > ATTACHMENT_PARSER_LIMITS.responseBytes) {
        end.overflowed = true;
        chunks.length = 0;
        kill();
        return;
      }
      chunks.push(chunk);
    });
    // The child may stop reading (it failed, or was killed): its stdin closing is not an error.
    child.stdin?.on('error', () => undefined);
    // The file is taken: a client that asked first (`Expect: 100-continue`) sends its bytes now.
    if (asksFirst) response.writeContinue();
    request.pipe(child.stdin as NodeJS.WritableStream);
    // A request that went away before its body was all sent: nobody waits for the answer.
    request.on('close', () => {
      if (!request.complete) kill();
    });

    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      running = undefined;
      end.code = code;
      end.signal = signal;
      end.stdout = Buffer.concat(chunks);
      if (!response.destroyed) json(response, 200, answerFor(end, category.data));
      // Busy until the container is checked (design §6.2): the next request finds it clean.
      if (options.afterRequest() === 'tainted') {
        options.onTainted();
        return;
      }
      busy = false;
    });
  };

  const answer = (request: IncomingMessage, response: ServerResponse, asksFirst: boolean): void => {
    const path = (request.url ?? '').split('?')[0];
    if (request.method === 'GET' && path === ATTACHMENT_PARSER_HEALTH_PATH) {
      json(response, 200, { protocol: ATTACHMENT_PARSER_PROTOCOL_VERSION });
      return;
    }
    if (request.method === 'POST' && path === ATTACHMENT_PARSER_PARSE_PATH) {
      parse(request, response, asksFirst);
      return;
    }
    refuse(response, 404);
  };
  const server = createServer((request, response) => answer(request, response, false));
  // Without this listener Node says 100 by itself, before `parse` can refuse the file.
  server.on('checkContinue', (request, response) => answer(request, response, true));

  return {
    server,
    stop() {
      stopping = true;
      running?.kill('SIGKILL');
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Where the child's code is: the application directory, the one place it may read. */
const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const CHILD_ENTRY = join(APP_DIR, 'dist', 'child.js');

/**
 * The command that starts the child for one file (design §6.4 step 3): as user and group
 * {@link CHILD_UID}, through util-linux's `choom`, which first makes it the process the system
 * kills first when memory runs out (its own `oom_score_adj`: the parent may not write another
 * user's) and then `exec`s Node with the permission model — read only the application directory,
 * nothing else — no code generation from strings, a heap of `ATTACHMENT_PARSER_LIMITS.childHeapMib`,
 * and one thread for V8's and for libuv's pools; no other environment, and its stderr discarded.
 * No shell is involved.
 */
export function readerCommand(category: AttachmentParserCategory): {
  file: string;
  args: string[];
  options: SpawnOptions;
} {
  return {
    file: '/usr/bin/choom',
    args: [
      '-n',
      '1000',
      '--',
      process.execPath,
      '--permission',
      `--allow-fs-read=${APP_DIR}`,
      '--disallow-code-generation-from-strings',
      `--max-old-space-size=${ATTACHMENT_PARSER_LIMITS.childHeapMib}`,
      '--v8-pool-size=1',
      CHILD_ENTRY,
      category,
    ],
    options: {
      uid: CHILD_UID,
      gid: CHILD_GID,
      env: { UV_THREADPOOL_SIZE: '1' },
      cwd: APP_DIR,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  };
}

/** Starts the child for one file of `category` with {@link readerCommand}. */
export function spawnReader(category: AttachmentParserCategory): ChildProcess {
  const { file, args, options } = readerCommand(category);
  return spawn(file, args, options);
}

/** The socket file's identity, recorded when it is created and checked after every request. */
export interface SocketIdentity {
  dev: number;
  ino: number;
}

/**
 * Kills every process in the container but this one (`kill(-1, SIGKILL)`), then checks that
 * nothing else is left — the child was already reaped, so any other entry in `/proc` is a
 * descendant that should not exist (dead now, a zombie) — and that the socket file is still the
 * one it created (design §6.4 step 4). Only as process 1 of its own container: anywhere else,
 * `kill(-1)` would reach every process the user may signal.
 */
export function reapAndCheck(socketPath: string, socket: SocketIdentity): Aftermath {
  if (process.pid !== 1) throw new Error('reapAndCheck runs only as the container’s process 1');
  try {
    process.kill(-1, 'SIGKILL');
  } catch {
    // ESRCH: nothing else to kill.
  }
  const others = readdirSync('/proc').filter((entry) => /^[0-9]+$/.test(entry) && entry !== '1');
  if (others.length > 0) return 'tainted';
  try {
    const now = statSync(socketPath);
    return now.dev === socket.dev && now.ino === socket.ino ? 'clean' : 'tainted';
  } catch {
    return 'tainted';
  }
}

/** Removes whatever is at `socketPath`, listens there, makes the socket readable and writable by
 *  its owner and group only (design §6.4 step 2), and returns its identity. */
export function listenOnSocket(server: Server, socketPath: string): Promise<SocketIdentity> {
  rmSync(socketPath, { force: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      try {
        chmodSync(socketPath, 0o660);
        const { dev, ino } = statSync(socketPath);
        resolve({ dev, ino });
      } catch (error) {
        reject(error);
      }
    });
  });
}
