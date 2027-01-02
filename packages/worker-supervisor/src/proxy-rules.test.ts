import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContainerSpec, type DockerClient, createDockerClient } from './docker-client.js';

/**
 * Legacy 1281: what this package's Docker client sends, held against the rules of the two proxies it
 * sends it through: `docker-socket-proxy` for containers and `docker-socket-proxy-images` for images
 * (`deploy/docker-proxy-runtime/`, `deploy/docker-proxy-images/`). A proxy refuses everything its
 * rules do not name, so a request the client learns to make is refused on a host until the rules
 * name it too; this is where that shows first. The first one also serves agent-host, whose one
 * request `packages/agent-host/src/proxy-rules.test.ts` holds against it. The real image under these
 * rules: `scripts/check-docker-proxy-rules.mjs`.
 */
const linesOf = (proxy: string, name: string): string[] =>
  readFileSync(new URL(`../../../deploy/docker-proxy-${proxy}/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** Whether a proxy's rules let a request through; a line of another form than these is an error. */
function passesOf(proxy: string): (request: string) => boolean {
  const rules = linesOf(proxy, 'haproxy.cfg.template')
    .filter((line) => line.startsWith('http-request ') && line !== 'http-request deny')
    .map((line) => {
      const [, method, kind, patterns = ''] =
        /^http-request allow if \{ method ([A-Z]+) \} \{ path -m (str|reg) (.+) \}$/.exec(line) ??
        [];
      if (method === undefined) throw new Error(`this test cannot read the rule "${line}"`);
      return { method, kind, patterns: patterns.split(' ') };
    });
  return (request) => {
    const [asked, target = ''] = request.split(' ');
    const path = target.split('?')[0] ?? '';
    return rules.some(
      ({ method, kind, patterns }) =>
        asked === method &&
        patterns.some((p) => (kind === 'str' ? p === path : new RegExp(p).test(path))),
    );
  };
}

/** A request without its query string and with `*` for the container or image it names. */
const kindOf = (request: string): string =>
  request
    .replace(/\?.*/, '')
    .replace(/^(\S+ \/containers)\/(?!json$|create$)[^/]+/, '$1/*')
    .replace(/^(\S+ \/images)\/.+\/json$/, '$1/*/json');
const kindsOf = (requests: string[]): string[] => [...new Set(requests.map(kindOf))].sort();

const ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SPEC: ContainerSpec = {
  name: 'nexttime-entry-7b0e1c52-3c5c-4c55-9d7b-0a52f6ac2f10',
  image: 'registry.example:5000/group/runtime:v1',
  env: ['A=b c&d?e#f'],
  binds: ['/data/workspaces/x:/workspace'],
  labels: { 'nexttime.role': 'entry' },
  networkName: 'nexttime-ai_workers',
  runtime: 'runc',
  memoryMb: 64,
  pidsLimit: 64,
  tmpfsMb: 16,
  cpus: 0.5,
};
type Calls = Partial<Record<keyof DockerClient, (c: DockerClient) => Promise<unknown>>>;
const containerCalls = {
  createAndStart: (c) => c.createAndStart(SPEC),
  inspectByName: (c) => c.inspectByName(SPEC.name),
  stop: (c) => c.stop(SPEC.name, 10),
  remove: (c) => c.remove(SPEC.name),
  outputTail: (c) => c.outputTail(SPEC.name, 200, 5_000),
  listByLabel: (c) => c.listByLabel('nexttime.role', 'entry'),
  resolveNetworkByComposeLabel: (c) => c.resolveNetworkByComposeLabel('workers'),
  getContainerEvents: (c) => c.getContainerEvents({ event: ['die'], label: ['nexttime.role'] }),
} satisfies Calls;
const imageCalls = {
  listImages: (c) => c.listImages('ai.nexttime.pi-version'),
  // Each form an image may be allowed under (`WORKER_IMAGE`, `WORKER_IMAGE_ALLOWLIST`).
  inspectImage: async (c) => {
    for (const name of [
      'nexttime-ai-worker-runtime',
      'nexttime-ai-worker-runtime:pi-1.11.0',
      'registry.example:5000/group/a_name-1.x:v1.2',
      `ghcr.io/group/runtime@sha256:${ID}`,
      `sha256:${ID}`,
    ])
      await c.inspectImage(name);
  },
} satisfies Calls;
/** A method of the client that neither table has does not compile here: it needs its proxy's rules. */
const _everyMethod: Record<keyof DockerClient, unknown> = { ...containerCalls, ...imageCalls };

describe('the rules of the proxies in front of Docker (legacy 1281)', () => {
  let sent: string[] = [];
  let client: DockerClient;
  const engine = http.createServer((req, res) => {
    sent.push(`${req.method} ${req.url}`);
    req.resume();
    const path = req.url?.split('?')[0] ?? '';
    if (req.method === 'DELETE' || /\/(start|stop)$/.test(path)) return res.writeHead(204).end();
    if (path === '/events' || path.endsWith('/logs')) return res.end();
    res.writeHead(path === '/containers/create' ? 201 : 200, {
      'content-type': 'application/json',
    });
    if (path === '/images/json') return res.end('[]');
    if (path === '/containers/json') return res.end(JSON.stringify([{ Id: ID }]));
    if (path === '/networks') return res.end(JSON.stringify([{ Name: 'nexttime-ai_workers' }]));
    return res.end(
      JSON.stringify({ Id: ID, Name: '/web', RepoTags: [], Config: { Labels: null } }),
    );
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const { port } = engine.address() as AddressInfo;
    client = createDockerClient({
      connection: { kind: 'tcp', host: '127.0.0.1', port },
      containerLog: { maxSize: '1m', maxFile: 1 },
    });
  });
  afterAll(() => {
    engine.closeAllConnections();
    return new Promise((resolve) => engine.close(resolve));
  });

  for (const [proxy, calls, others] of [
    ['runtime', containerCalls, ['POST /containers/*/attach']], // agent-host's
    ['images', imageCalls, []],
  ] as const) {
    describe(`deploy/docker-proxy-${proxy}`, () => {
      const passes = passesOf(proxy);
      const table = linesOf(proxy, 'requests.txt').map((line) => {
        const [word, ...request] = line.split(' ');
        return { word, request: request.join(' ') };
      });

      it('lets through every request the client sends this way', async () => {
        sent = [];
        for (const call of Object.values<(c: DockerClient) => Promise<unknown>>(calls))
          await call(client);
        expect(sent.length).toBeGreaterThanOrEqual(Object.keys(calls).length);
        expect(sent.filter((request) => !passes(request))).toEqual([]);

        // And requests.txt lets through these and the proxy's own healthcheck, nothing else.
        const allow = table.filter(({ word }) => word === 'allow').map(({ request }) => request);
        expect(kindsOf(allow)).toEqual(kindsOf([...sent, 'GET /_ping', ...others]));
      });

      it('agrees with every line of requests.txt', () => {
        const wrong = table.filter(({ word, request }) => passes(request) !== (word === 'allow'));
        expect(wrong).toEqual([]);
        expect(table.length).toBeGreaterThan(50);
      });
    });
  }
});
