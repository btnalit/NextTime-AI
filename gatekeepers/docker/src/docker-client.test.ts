import { describe, expect, it } from 'vitest';
import { parseDockerConnection, timedLogText } from './docker-client.js';

/**
 * Docker's `container.logs()` for a non-TTY container multiplexes stdout/stderr with an 8-byte
 * frame header per chunk (docker-client.ts's own doc comment) — this is a pure function worth
 * testing directly against hand-built frames rather than only indirectly through a fake transport.
 */

function frame(streamType: number, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt8(streamType, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

// The bytes are what Docker 29 answered `GET /containers/<id>/logs?timestamps=true` with, shortened.
describe('timedLogText (legacy 1187)', () => {
  const T1 = '2026-12-25T07:33:15.607538022Z';
  const T2 = '2026-12-25T07:33:18.819976948Z';

  it('puts stdout and stderr together in order, each line starting with its time to the second', () => {
    const buf = Buffer.concat([
      frame(2, `${T1} err1\n`),
      frame(1, `${T2} second\n`),
      frame(1, `${T2.replace('19976948', '20008213')} \n`),
    ]);
    expect(timedLogText(buf)).toEqual({
      text: '2026-12-25T07:33:15Z err1\n2026-12-25T07:33:18Z second\n2026-12-25T07:33:18Z \n',
      lines: 3,
    });
  });

  it('a line Docker split into messages of one time is one line, its time at its start alone', () => {
    const buf = Buffer.concat([
      frame(1, `${T1} ${'L'.repeat(16_384)}`),
      frame(1, `${T1} ${'L'.repeat(16_384)}`),
      frame(1, `${T1} end\n`),
      frame(1, `${T2} next\n`),
    ]);
    expect(timedLogText(buf)).toEqual({
      text: `2026-12-25T07:33:15Z ${'L'.repeat(32_768)}end\n2026-12-25T07:33:18Z next\n`,
      // Counted as `tail` counts them: `tail: 4` is what returns these.
      lines: 4,
    });
  });

  it('a message left without a line break does not swallow the next one: that starts a line of its own', () => {
    const buf = Buffer.concat([frame(2, `${T1} panic`), frame(1, `${T2} starting\n`)]);
    expect(timedLogText(buf)).toEqual({
      text: '2026-12-25T07:33:15Z panic\n2026-12-25T07:33:18Z starting\n',
      lines: 2,
    });
  });

  it('keeps a time the service wrote itself, after Docker’s, as it is', () => {
    const own = '2026-12-24T05:00:07.123456789Z ERROR E2207';
    expect(timedLogText(frame(1, `${T1} ${own}\n`)).text).toBe(`2026-12-25T07:33:15Z ${own}\n`);
  });

  it('writes the time in UTC, whatever zone Docker gave it in', () => {
    const buf = frame(1, '2026-12-25T15:33:15.607538022+08:00 zoned\n');
    expect(timedLogText(buf).text).toBe('2026-12-25T07:33:15Z zoned\n');
  });

  it('reads a non-framed buffer (a Tty:true container) line by line', () => {
    const raw = Buffer.from(`${T1} tty1\r\n${T2} tty2\r\n`, 'utf8');
    expect(timedLogText(raw)).toEqual({
      text: '2026-12-25T07:33:15Z tty1\r\n2026-12-25T07:33:18Z tty2\r\n',
      lines: 2,
    });
  });

  it('puts the pieces of a long line together without frames too: no time stands inside a value', () => {
    const raw = Buffer.from(`${T1} ${'L'.repeat(16_384)}${T1} end\r\n${T2} next\r\n`, 'utf8');
    expect(timedLogText(raw)).toEqual({
      text: `2026-12-25T07:33:15Z ${'L'.repeat(16_384)}end\r\n2026-12-25T07:33:18Z next\r\n`,
      lines: 3,
    });
  });

  it('is empty for an empty buffer', () => {
    expect(timedLogText(Buffer.alloc(0))).toEqual({ text: '', lines: 0 });
  });

  it('drops a truncated trailing frame rather than throwing', () => {
    // A complete first frame followed by a second frame whose header claims more payload bytes
    // than are actually present (as if the stream were cut mid-frame) — the complete frame is
    // still returned; the truncated one is silently dropped, not partially emitted.
    const complete = frame(1, `${T1} ok\n`);
    const truncatedSecond = frame(1, `${T2} partial-payload`).subarray(0, 10);
    expect(timedLogText(Buffer.concat([complete, truncatedSecond])).text).toBe(
      '2026-12-25T07:33:15Z ok\n',
    );
  });
});

// fix/gate-docker-socket-proxy: DOCKER_HOST parsing — docker-socket-proxy-gate now sits between
// this gate and /var/run/docker.sock (docker-compose.yml's `dockerapi-gate` network); every
// non-`tcp://` or unparsable value must fall back to the plain socket path instead of being
// guessed at (same contract as `@nexttime/worker-supervisor`'s config.ts / `@nexttime/agent-host`'s
// container-io.ts own `parseDockerConnection` — see `parseDockerConnection`'s own doc comment in
// docker-client.ts).
describe('parseDockerConnection', () => {
  it('falls back to the socket path when DOCKER_HOST is unset', () => {
    expect(parseDockerConnection(undefined, '/var/run/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/var/run/docker.sock',
    });
  });

  it('parses a tcp:// DOCKER_HOST into host/port', () => {
    expect(
      parseDockerConnection('tcp://docker-socket-proxy-gate:2375', '/var/run/docker.sock'),
    ).toEqual({
      kind: 'tcp',
      host: 'docker-socket-proxy-gate',
      port: 2375,
    });
  });

  it('defaults the port to 2375 when DOCKER_HOST omits one', () => {
    expect(parseDockerConnection('tcp://docker-socket-proxy-gate', '/var/run/docker.sock')).toEqual(
      {
        kind: 'tcp',
        host: 'docker-socket-proxy-gate',
        port: 2375,
      },
    );
  });

  it('falls back to the socket path for a unix:// DOCKER_HOST (not produced by this repo)', () => {
    expect(parseDockerConnection('unix:///var/run/docker.sock', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
  });

  it('falls back to the socket path for an unparsable DOCKER_HOST', () => {
    expect(parseDockerConnection('tcp://', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
    expect(parseDockerConnection('not a url', '/tmp/docker.sock')).toEqual({
      kind: 'socket',
      socketPath: '/tmp/docker.sock',
    });
  });
});
