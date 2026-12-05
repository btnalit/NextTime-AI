import { describe, expect, it } from 'vitest';
import { accessLogOptions, loggedRequest, loggedUrl } from './access-log.js';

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

  it("puts the req serializer in place of Fastify's, keeping every other option", () => {
    const stream = { write: () => {} };
    const err = (error: unknown) => ({ type: 'x', message: String(error), stack: '' });
    expect(accessLogOptions(true)).toEqual({ serializers: { req: loggedRequest } });
    expect(accessLogOptions({ level: 'warn', stream, serializers: { err } })).toEqual({
      level: 'warn',
      stream,
      serializers: { err, req: loggedRequest },
    });
  });
});
