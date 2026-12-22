// The probe's client (docs/attachment-parser-design-2026-12-11.md §11): runs inside a container that
// mounts the parser's socket read-only — the kernel's, in CI — so every request also proves the
// kernel's mount reaches the socket. Node's own modules only (it runs from `node -e`, with no
// package beside it). The file to send comes on stdin; one JSON line per answer goes to stdout.
//
//   health                    GET /healthz
//   parse <category> [count]  POST the file `count` times, one after another (default 1)
//   declare <length>          send only the headers of a POST of `length` bytes, then wait
//   busy <category>           POST the file; while it is being read, POST it again and GET /healthz
//
// A file is sent as the kernel's client sends it (packages/kernel/src/adapters/attachment-parser):
// with `Expect: 100-continue`, its bytes only once the parser said 100, so a refusal is read.
// `continued` in an answer says whether it did.

import { request } from 'node:http';

const SOCKET = process.env.ATTACHMENT_PARSER_SOCKET || '/run/attachment-parser/parser.sock';
const [mode, ...rest] = process.argv.slice(1);

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
};

/** One request; resolves with the status, the body, how long it took and whether the parser said
 *  100. Its headers go out alone; `body` follows the 100, and without one the request stays open
 *  (the parser must answer from the headers alone). */
function call({ method, path, headers = {}, body }) {
  const started = Date.now();
  let continued = false;
  return new Promise((resolve) => {
    const req = request({ socketPath: SOCKET, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks),
          ms: Date.now() - started,
          continued,
        });
        req.destroy();
      });
    });
    req.on('error', (error) => resolve({ error: error.code ?? 'error', ms: Date.now() - started }));
    req.on('continue', () => {
      continued = true;
      req.end(body);
    });
    req.flushHeaders();
  });
}

const post = (category, body, declared = body?.length) =>
  call({
    method: 'POST',
    path: '/v1/parse',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(declared),
      'x-attachment-category': category,
      ...(body === undefined ? {} : { expect: '100-continue' }),
    },
    body,
  });

/** What the driver needs from an answer: the outcome, and each unit's text when it is small
 *  enough to print (the large-file answers are summarized). */
function summary(result) {
  if (result.error) return result;
  const line = {
    status: result.status,
    ms: result.ms,
    bytes: result.body.length,
    continued: result.continued,
  };
  let answer;
  try {
    answer = JSON.parse(result.body.toString('utf8'));
  } catch {
    return { ...line, json: false };
  }
  // A refusal or the health answer: printed whole (they are a few bytes).
  if (!Array.isArray(answer.units)) return { ...line, answer };
  const chars = answer.units.reduce((sum, unit) => sum + unit.text.length, 0);
  return {
    ...line,
    outcome: answer.outcome,
    reason: answer.reason,
    chars,
    units: answer.units.map(({ text, ...unit }) =>
      chars <= 100_000 ? { ...unit, text } : { ...unit, chars: text.length },
    ),
  };
}

const print = (result) => process.stdout.write(`${JSON.stringify(summary(result))}\n`);

if (mode === 'health') {
  print(await call({ method: 'GET', path: '/healthz' }));
} else if (mode === 'parse') {
  const [category, count = '1'] = rest;
  const file = await readStdin();
  for (let n = 0; n < Number(count); n += 1) print(await post(category, file));
} else if (mode === 'declare') {
  print(await post('document', undefined, Number(rest[0])));
} else if (mode === 'busy') {
  const file = await readStdin();
  const first = post(rest[0], file);
  // Time for the first request to be taken: the parser starts its child, says 100, then reads.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [second, health] = await Promise.all([
    post(rest[0], file),
    call({ method: 'GET', path: '/healthz' }),
  ]);
  for (const result of [await first, second, health]) print(result);
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(2);
}
