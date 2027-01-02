import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContainerIoClient } from './container-io.js';

/**
 * Legacy 1281: the one request this package sends Docker, held against the rules of the proxy it
 * sends it through (`deploy/docker-proxy-runtime/haproxy.cfg.template`). The proxy refuses
 * everything its rules do not name, so another request is refused on a host until the rules name it
 * too; this is where that shows first. The rest of the file is worker-supervisor's, held by
 * `packages/worker-supervisor/src/proxy-rules.test.ts`. The real image under these rules, with a
 * line through an attach: `scripts/check-docker-proxy-rules.mjs`.
 */
const linesOf = (name: string): string[] =>
  readFileSync(new URL(`../../../deploy/docker-proxy-runtime/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

describe('the rule of the proxy in front of Docker (legacy 1281)', () => {
  const sent: string[] = [];
  const engine = http.createServer((req, res) => {
    sent.push(`${req.method} ${req.url}`);
    res.end();
  });
  engine.on('upgrade', (req, socket) => {
    sent.push(`${req.method} ${req.url}`);
    socket.end('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const { port } = engine.address() as AddressInfo;
    const client = createContainerIoClient({
      connection: { kind: 'tcp', host: '127.0.0.1', port },
    });
    (await client.attach('0123456789ab')).close();
  });
  afterAll(() => new Promise((resolve) => engine.close(resolve)));

  it('lets through the attach agent-host sends', () => {
    const rules = linesOf('haproxy.cfg.template').filter((line) => line.includes('attach'));
    expect(rules).toHaveLength(1);
    const [, method, pattern = ''] =
      /^http-request allow if \{ method ([A-Z]+) \} \{ path -m reg (\S+) \}$/.exec(
        rules[0] ?? '',
      ) ?? [];
    expect(sent).toHaveLength(1);
    const [asked, target = ''] = sent[0]?.split(' ') ?? [];
    expect(asked).toBe(method);
    expect(target.split('?')[0]).toMatch(new RegExp(pattern));
  });

  it('is listed in requests.txt as it is sent, and is the only attach there', () => {
    const allowed = linesOf('requests.txt').filter((line) => /^allow .*attach/.test(line));
    expect(allowed).toEqual(sent.map((request) => `allow ${request}`));
  });
});
