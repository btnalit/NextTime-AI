import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DockerClient, createDockerClient } from './docker-client.js';
import { CONTAINER_REF } from './transport.js';

/**
 * Legacy 1164: what this gate's client sends, held against the rules of the proxy it sends it
 * through (`deploy/docker-proxy-gate/haproxy.cfg.template`). The proxy refuses everything its rules
 * do not name, so a request the client learns to make is refused on a host until the rules name it
 * too; this is where that shows first. The real image under these rules:
 * `scripts/check-docker-proxy-rules.mjs`.
 */
const PROXY_DIR = new URL('../../../deploy/docker-proxy-gate/', import.meta.url);
const read = (name: string): string => readFileSync(new URL(name, PROXY_DIR), 'utf8');

type Rule = (method: string, path: string) => boolean;

/** The `http-request` lines as predicates; a line of another form than these is an error here. */
const rules: Rule[] = read('haproxy.cfg.template')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.startsWith('http-request ') && line !== 'http-request deny')
  .map((line) => {
    const [, method, kind, patterns = ''] =
      /^http-request allow if \{ method ([A-Z]+) \} \{ path -m (str|reg) (.+) \}$/.exec(line) ?? [];
    if (method === undefined) throw new Error(`this test cannot read the rule "${line}"`);
    const words = patterns.split(' ');
    return (asked, path) =>
      asked === method &&
      words.some((word) => (kind === 'str' ? word === path : new RegExp(word).test(path)));
  });

const passes = (method: string, target: string): boolean =>
  rules.some((rule) => rule(method, target.split('?')[0] ?? ''));

describe('the rules of the proxy in front of Docker (legacy 1164)', () => {
  const ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  let sent: string[] = [];
  let client: DockerClient;
  const engine = http.createServer((req, res) => {
    sent.push(`${req.method} ${req.url}`);
    const path = req.url?.split('?')[0] ?? '';
    if (req.method === 'POST') return res.writeHead(204).end();
    if (path.endsWith('/logs') || path === '/_ping') return res.end('OK');
    res.setHeader('content-type', 'application/json');
    return res.end(path === '/containers/json' ? '[]' : JSON.stringify({ Id: ID, Name: '/web' }));
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const { port } = engine.address() as AddressInfo;
    client = createDockerClient({ connection: { kind: 'tcp', host: '127.0.0.1', port } });
  });
  afterAll(() => new Promise((resolve) => engine.close(resolve)));

  /** Every method of the client, with and without what it may leave out. */
  const calls: Record<keyof DockerClient, ((c: DockerClient) => Promise<unknown>)[]> = {
    ping: [(c) => c.ping()],
    listContainers: [
      (c) => c.listContainers(),
      (c) => c.listContainers({ all: false }),
      (c) => c.listContainers({ all: true, project: 'a project/with?odd#signs' }),
    ],
    inspectContainer: [(c) => c.inspectContainer(ID), (c) => c.inspectContainer('my_app.web-1')],
    logsTail: [(c) => c.logsTail(ID, 100), (c) => c.logsTail(ID, 100, new Date(0))],
    restart: [(c) => c.restart(ID, 10)],
    start: [(c) => c.start(ID)],
    stop: [(c) => c.stop(ID), (c) => c.stop(ID, 10)],
  };

  it('let through every request the gate’s client sends, and name none it does not send', async () => {
    sent = [];
    for (const call of Object.values(calls).flat()) await call(client);
    expect(sent).toHaveLength(Object.values(calls).flat().length);
    expect(sent.filter((line) => !passes(...(line.split(' ') as [string, string])))).toEqual([]);

    const kinds = sent.map((line) =>
      line.split('?')[0]?.replace(/\/containers\/[^/]+\//, '/containers/*/'),
    );
    expect([...new Set(kinds)].sort()).toEqual([
      'GET /_ping',
      'GET /containers/*/json',
      'GET /containers/*/logs',
      'GET /containers/json',
      'POST /containers/*/restart',
      'POST /containers/*/start',
      'POST /containers/*/stop',
    ]);
  });

  it('agree with every line of requests.txt', () => {
    const lines = read('requests.txt')
      .split('\n')
      .filter((line) => /^[^#\s]/.test(line));
    const wrong = lines.filter((line) => {
      const [word, method = '', target = ''] = line.split(' ');
      return passes(method, target) !== (word === 'allow');
    });
    expect(wrong).toEqual([]);
    expect(lines.length).toBeGreaterThan(50);
  });

  it('take the ids the gate takes, and no others', () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
    const ids = [
      '',
      ...printable,
      ...printable.map((c) => `a${c}`),
      ...printable.map((c) => `a${c}b`),
    ];
    const differ = ids.filter(
      (id) => passes('GET', `/containers/${id}/json`) !== CONTAINER_REF.test(id),
    );
    expect(differ).toEqual([]);
  });
});
