import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DockerClient, createDockerClient } from './docker-client.js';

/**
 * Legacy 1281: what this collector's client sends, held against the rule of the proxy it sends it
 * through (`deploy/docker-proxy-collector/haproxy.cfg.template`). The proxy refuses everything else,
 * so a request the client learns to make is refused on a host until the rule names it too; this is
 * where that shows first. The real image under this rule: `scripts/check-docker-proxy-rules.mjs`.
 */
const PROXY_DIR = new URL('../../../deploy/docker-proxy-collector/', import.meta.url);
const linesOf = (name: string): string[] =>
  readFileSync(new URL(name, PROXY_DIR), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** The requests of the one line that lets anything through; another form of it is an error here. */
const rules = linesOf('haproxy.cfg.template').filter((line) => line.startsWith('http-request '));
const paths = /^http-request allow if \{ method GET \} \{ path -m str (.+) \}$/.exec(
  rules[0] ?? '',
);
const allowed = (paths?.[1] ?? '').split(' ').map((path) => `GET ${path}`);

const withoutQuery = (request: string): string => request.split('?')[0] ?? '';

describe('the rule of the proxy in front of Docker (legacy 1281)', () => {
  const sent: string[] = [];
  /** Every method of the client. */
  const calls: Record<keyof DockerClient, (c: DockerClient) => Promise<unknown>> = {
    ping: (c) => c.ping(),
    info: (c) => c.info(),
    listContainers: (c) => c.listContainers(),
    listImages: (c) => c.listImages(),
    listNetworks: (c) => c.listNetworks(),
    listVolumes: (c) => c.listVolumes(),
  };
  const engine = http.createServer((req, res) => {
    sent.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    const path = withoutQuery(req.url ?? '');
    res.end(path === '/info' || path === '/volumes' ? '{"Name":"host","Volumes":[]}' : '[]');
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const { port } = engine.address() as AddressInfo;
    const client = createDockerClient({ connection: { kind: 'tcp', host: '127.0.0.1', port } });
    for (const call of Object.values(calls)) await call(client);
  });
  afterAll(() => new Promise((resolve) => engine.close(resolve)));

  it('lets through what the collector’s client sends, and nothing it does not send', () => {
    expect(rules).toHaveLength(2);
    expect(rules[1]).toBe('http-request deny');
    expect(sent.map(withoutQuery).sort()).toEqual([...allowed].sort());
  });

  it('agrees with every line of requests.txt, which holds what the client sends', () => {
    const table = linesOf('requests.txt').map((line) => {
      const [word, ...request] = line.split(' ');
      return { word, request: request.join(' ') };
    });
    const wrong = table.filter(
      ({ word, request }) => allowed.includes(withoutQuery(request)) !== (word === 'allow'),
    );
    expect(wrong).toEqual([]);
    const allow = table.filter(({ word }) => word === 'allow').map(({ request }) => request);
    expect(allow.sort()).toEqual([...sent].sort());
    expect(table.length).toBeGreaterThan(50);
  });
});
