import Fastify from 'fastify';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { accessLogOptions, loggedError, loggedRequest, loggedUrl } from './access-log.js';

/** interfaces/http/access-log (#1731): the access log keeps a URL's path and each query
 *  parameter's name, never a value. index.test.ts reads the lines a real server writes. */
describe('loggedUrl', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['/api/health', '/api/health'],
    [
      '/api/attachments?chatId=c-1&filename=a.txt',
      '/api/attachments?chatId=REDACTED&filename=REDACTED',
    ],
    ['/api/x?a=1=2&b=', '/api/x?a=REDACTED&b=REDACTED'],
    ['/api/x?flag&b=2', '/api/x?flag&b=REDACTED'],
    ['/api/x?a=%3Dsecret&&b=2', '/api/x?a=REDACTED&&b=REDACTED'],
    ['/api/x?', '/api/x?'],
    ['/api/x?a=1#b=2', '/api/x?a=REDACTED'],
    ['/api/x#a=1', '/api/x'],
    ['/api/attachments/att-1/content', '/api/attachments/att-1/content'],
  ];
  for (const [url, kept] of cases) {
    it(`${url} → ${kept}`, () => {
      expect(loggedUrl(url)).toBe(kept);
    });
  }
});

describe('loggedRequest', () => {
  it("keeps Fastify's own fields, with the URL as loggedUrl keeps it", () => {
    expect(
      loggedRequest({
        method: 'POST',
        url: '/api/attachments?filename=secret.txt',
        headers: { 'accept-version': '1' },
        host: 'kernel:3000',
        ip: '127.0.0.1',
        socket: { remotePort: 5000 },
      }),
    ).toEqual({
      method: 'POST',
      url: '/api/attachments?filename=REDACTED',
      version: '1',
      host: 'kernel:3000',
      remoteAddress: '127.0.0.1',
      remotePort: 5000,
    });
  });
});

describe('accessLogOptions', () => {
  it('stays off when the log is off', () => {
    expect(accessLogOptions(false)).toBe(false);
    expect(accessLogOptions(undefined)).toBe(false);
  });

  it("puts the req and err serializers in place of Fastify's, keeping every other option", () => {
    const stream = { write: () => {} };
    const err = (error: unknown) => ({ type: 'x', message: String(error), stack: '' });
    const res = (reply: unknown) => ({ statusCode: (reply as { statusCode: number }).statusCode });
    expect(accessLogOptions(true)).toEqual({
      serializers: { req: loggedRequest, err: loggedError },
    });
    expect(accessLogOptions({ level: 'warn', stream, serializers: { err, res } })).toEqual({
      level: 'warn',
      stream,
      serializers: { res, req: loggedRequest, err: loggedError },
    });
  });
});

/** A synthetic row value: what a constraint failure on a parsed worksheet would quote. */
const SECRET = 'zqxjwvkpmbtr';

/** A database error as node-postgres builds one from the server's ErrorResponse
 *  (pg-protocol's parser assigns each field to the error it constructs). */
function databaseError(fields: Readonly<Record<string, string>>): Error {
  const error = new pg.DatabaseError(
    'new row for relation "attachment_units" violates check constraint "attachment_units_name_check"',
    0,
    'error',
  );
  Object.assign(error, fields);
  return error;
}

const CONSTRAINT_FAILURE = {
  severity: 'ERROR',
  code: '23514',
  detail: `Failing row contains (00000000-0000-4000-8000-000000000001, sheet ${SECRET}, 1).`,
  where: `SQL statement "INSERT INTO attachment_units VALUES ('${SECRET}')" PL/pgSQL function f() line 3`,
  internalQuery: `INSERT INTO attachment_units VALUES ('${SECRET}')`,
  // A function's own `RAISE … USING HINT = …` can put any value in it (#1779 kernel review).
  hint: `the sheet named ${SECRET} is too long`,
  schema: 'core',
  table: 'attachment_units',
  constraint: 'attachment_units_name_check',
  file: 'execMain.c',
  line: '2003',
  routine: 'ExecConstraints',
} as const;

/** Legacy P3 (#1774 credentials review, registered by the merge thread): pino's `err` serializer
 *  copies every own field of what it is handed, and a database error's `detail`, `where` and
 *  `internalQuery` quote the row or the statement with its values — the kernel's stdout log is
 *  readable from inside the platform (`container.logs_tail`). */
describe('loggedError', () => {
  it("keeps pino's own shape and the database's names for where it failed, and drops detail, where, internalQuery and hint", () => {
    const logged = loggedError(databaseError(CONSTRAINT_FAILURE)) as Record<string, unknown>;
    expect(logged).toMatchObject({
      type: 'DatabaseError',
      message:
        'new row for relation "attachment_units" violates check constraint "attachment_units_name_check"',
      code: '23514',
      severity: 'ERROR',
      schema: 'core',
      table: 'attachment_units',
      constraint: 'attachment_units_name_check',
      routine: 'ExecConstraints',
    });
    expect(typeof logged.stack).toBe('string');
    expect(logged).not.toHaveProperty('detail');
    expect(logged).not.toHaveProperty('where');
    expect(logged).not.toHaveProperty('internalQuery');
    expect(logged).not.toHaveProperty('hint');
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it("drops them from an aggregate error's members and from an error held in a field, too", () => {
    const aggregate = new AggregateError(
      [databaseError(CONSTRAINT_FAILURE), databaseError({ ...CONSTRAINT_FAILURE, code: '23505' })],
      'two settles failed',
    );
    const wrapped = Object.assign(new Error('settling failed'), {
      original: databaseError(CONSTRAINT_FAILURE),
    });
    for (const error of [aggregate, wrapped]) {
      const text = JSON.stringify(loggedError(error));
      expect(text).toContain('23514');
      expect(text).not.toContain(SECRET);
    }
    expect(JSON.stringify(loggedError(aggregate))).toContain('23505');
  });

  it("keeps an error's cause chain in its message and stack, as pino does, without the cause's fields", () => {
    const error = new Error('attachment expiry failed', {
      cause: databaseError(CONSTRAINT_FAILURE),
    });
    const logged = loggedError(error) as Record<string, unknown>;
    expect(logged.message).toContain('attachment expiry failed');
    expect(logged.message).toContain('violates check constraint');
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it('hands anything that is not an error back as it is, as pino does (it serializes whatever a line logs under err)', () => {
    expect(loggedError('a string' as unknown as Error)).toBe('a string');
    expect(loggedError(undefined as unknown as Error)).toBeUndefined();
  });

  it('a real logger: the 500 line of a route that throws one, and app.log.error(err), quote none of it', async () => {
    const lines: string[] = [];
    const app = Fastify({
      logger: accessLogOptions({
        level: 'info',
        stream: { write: (line: string) => lines.push(line) },
      }),
    });
    app.get('/boom', async () => {
      throw databaseError(CONSTRAINT_FAILURE);
    });
    const response = await app.inject({ method: 'GET', url: '/boom' });
    expect(response.statusCode).toBe(500);
    app.log.error(databaseError(CONSTRAINT_FAILURE));
    app.log.error({ err: databaseError(CONSTRAINT_FAILURE) }, 'attachment processing failed');
    await app.close();
    const logged = lines
      .map((line) => JSON.parse(line) as { err?: { code?: string; table?: string } })
      .filter((entry) => entry.err !== undefined);
    // Three lines carry the error — so the assertion below reads real error lines, not silence.
    expect(logged).toHaveLength(3);
    for (const entry of logged) {
      expect(entry.err).toMatchObject({ code: '23514', table: 'attachment_units' });
    }
    expect(lines.join('')).not.toContain(SECRET);
  });
});
