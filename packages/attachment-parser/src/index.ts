import { fileURLToPath } from 'node:url';
import { attachmentParseTimeoutMs } from '@nexttime/shared';
import { createParserServer, listenOnSocket, reapAndCheck, spawnReader } from './server.js';

/**
 * @nexttime/attachment-parser — reads the text of chat attachments that are documents, tables or
 * PDFs (C-005 AT4; docs/attachment-parser-design-2026-12-11.md). This is the parent process; see
 * `server.ts` for what it does and `child.ts` for the process that reads one file.
 *
 * Environment: `ATTACHMENT_PARSER_SOCKET` (the socket's path), `ATTACHMENT_PARSE_TIMEOUT_MS` (the
 * time one file is given; 60 seconds unless set).
 */
export const VERSION = '0.1.0';

/** Exits the container when, after a request, anything but the parent is left or the socket is
 *  not the one it made: `restart: unless-stopped` brings a clean one up. */
const EXIT_TAINTED = 70;
const DEFAULT_SOCKET = '/run/attachment-parser/parser.sock';

const log = (event: string): void => {
  process.stdout.write(`${JSON.stringify({ service: 'attachment-parser', event })}\n`);
};

export async function main(): Promise<void> {
  // Killing everything else after a request (`kill(-1)`) is only right as the container's
  // process 1 — compose must not give the service an init.
  if (process.pid !== 1) {
    process.stderr.write('attachment-parser: must run as its container’s process 1\n');
    process.exit(1);
  }
  const socketPath = process.env.ATTACHMENT_PARSER_SOCKET || DEFAULT_SOCKET;
  let timeoutMs: number;
  try {
    timeoutMs = attachmentParseTimeoutMs(process.env.ATTACHMENT_PARSE_TIMEOUT_MS);
  } catch (error) {
    // The message names the variable and its range, nothing else.
    process.stderr.write(`attachment-parser: ${(error as Error).message}\n`);
    process.exit(1);
  }
  let identity = { dev: 0, ino: 0 };
  const parser = createParserServer({
    socketPath,
    timeoutMs,
    spawnChild: spawnReader,
    afterRequest: () => reapAndCheck(socketPath, identity),
    onTainted: () => {
      log('container_tainted');
      process.exit(EXIT_TAINTED);
    },
  });
  identity = await listenOnSocket(parser.server, socketPath);
  // Process 1 has no default signal handling: without this, `docker compose stop` waits out its
  // grace period.
  process.on('SIGTERM', () => {
    parser.stop().finally(() => process.exit(0));
  });
  log('listening');
}

const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main().catch(() => {
    process.stderr.write('attachment-parser: could not start\n');
    process.exit(1);
  });
}
