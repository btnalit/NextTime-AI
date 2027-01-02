import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationDefinitionDigest } from '@nexttime/gatekeeper-base';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildDockerGate, startDockerGate } from './index.js';

/**
 * Smoke test for `buildDockerGate`'s wiring — never touches `/var/run/docker.sock` or a real
 * `docker-socket-proxy-gate` (`dockerode`'s `new Docker({socketPath})` / `new Docker({host,port})`
 * do not connect eagerly, and `buildDockerGate`'s tests call no docker-client method;
 * `startDockerGate`'s talk to stand-ins on this machine).
 */

const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-docker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const tokenFile = join(dir, 'gate.token');
writeFileSync(tokenFile, `${'a'.repeat(40)}\n`);

function envWithToken(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { GATE_KERNEL_TOKEN_FILE: tokenFile, ...overrides } as NodeJS.ProcessEnv;
}

describe('buildDockerGate', () => {
  it('loads the bundled manifest.json and exposes every operation via describe_operations', async () => {
    const { gate, app } = await buildDockerGate(envWithToken());
    try {
      const ops = gate.describeOperations();
      expect(ops.map((op) => op.name).sort()).toEqual([
        'compose.down',
        'compose.ls',
        'compose.up',
        'container.inspect',
        'container.logs_tail',
        'container.restart',
        'containers.list',
      ]);
    } finally {
      await app.close();
    }
  });

  it('refuses to build without a readable gate auth token (review lane 5, P1-1)', async () => {
    await expect(
      buildDockerGate({ GATE_KERNEL_TOKEN_FILE: join(dir, 'missing.token') } as NodeJS.ProcessEnv),
    ).rejects.toThrow(/gate auth token file/);
  });

  // fix/gate-docker-socket-proxy: DOCKER_HOST=tcp://docker-socket-proxy-gate:2375 (docker-
  // compose.yml) must resolve to the `tcp` DockerConnection branch, not silently fall back to the
  // (now-unmounted) plain socket path. Still no eager connection — `new Docker({host,port})`
  // doesn't dial anything at construction time either, same as the `socketPath` variant.
  it('wires DOCKER_HOST into a tcp connection instead of the plain socket fallback', async () => {
    const { gate, app } = await buildDockerGate(
      envWithToken({ DOCKER_HOST: 'tcp://docker-socket-proxy-gate:2375' }),
    );
    try {
      expect(gate.describeOperations().length).toBe(7);
    } finally {
      await app.close();
    }
  });
});

/** A server on this machine that answers with `answer`'s status and JSON body. */
async function standIn(
  answer: (method: string, path: string, body: string) => readonly [number, unknown],
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const [status, result] = answer(req.method ?? '', req.url?.split('?')[0] ?? '', body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof result === 'string' ? result : JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe('startDockerGate: the two lists a platform administrator keeps (legacies 1153, 1164)', () => {
  const internalToken = 'index-test-internal-token-'.padEnd(64, 'x');
  const internalTokenFile = join(dir, 'internal_token');
  writeFileSync(internalTokenFile, `${internalToken}\n`);

  const labels = (project: string, service: string) => ({
    'com.docker.compose.project': project,
    'com.docker.compose.service': service,
    'com.docker.compose.oneoff': 'False',
  });
  const containers = [
    { Id: `${hostname()}00`, Names: ['/gate-1'], Labels: labels('platform', 'gatekeeper-docker') },
    { Id: 'b1b1b1b1b1b1', Names: ['/kernel-1'], Labels: labels('platform', 'kernel') },
    { Id: 'c1c1c1c1c1c1', Names: ['/app-web-1'], Labels: labels('app', 'web') },
  ];
  const engine = (_method: string, path: string): readonly [number, unknown] => {
    if (path === '/containers/json') return [200, containers];
    const [, ref, what] = /^\/containers\/([^/]+)\/(json|logs)$/.exec(path) ?? [];
    const found = containers.find((c) => c.Names[0] === `/${ref}` || c.Id.startsWith(ref ?? '?'));
    if (found === undefined) return [404, { message: 'no such container' }];
    if (what === 'logs') return [200, '2027-01-01T00:00:00Z a log line\n'];
    return [200, { Id: found.Id, Name: found.Names[0], Config: { Labels: found.Labels } }];
  };

  /** A gate between a stand-in Docker Engine and a stand-in kernel that keeps `logList`; one from
   *  before legacy 1164 (`olderKernel`) has no such route and refuses a heartbeat that names it. */
  async function running(olderKernel = false) {
    const kept = { logList: null as readonly string[] | null };
    const heartbeats: { readonly status: number; readonly body: Record<string, unknown> }[] = [];
    const docker = await standIn(engine);
    const kernel = await standIn((_method, path, body) => {
      if (path === '/internal/gates/announce') {
        const sent = JSON.parse(body) as Record<string, unknown>;
        const status = olderKernel && 'logScope' in sent ? 400 : 200;
        heartbeats.push({ status, body: sent });
        return [status, { ok: status === 200, error: { code: 'invalid_params' } }];
      }
      if (path === '/internal/gates/docker-a/log-scope' && !olderKernel) {
        return [200, { ok: true, result: { gateId: 'docker-a', allowed: kept.logList } }];
      }
      return [404, { message: 'Route not found', error: 'Not Found', statusCode: 404 }];
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { gate } = await buildDockerGate(envWithToken());
    const operationDigest = operationDefinitionDigest(
      gate.describeOperations().find((op) => op.name === 'container.logs_tail'),
    );
    const { app, close } = await startDockerGate({
      GATE_KERNEL_TOKEN_FILE: tokenFile,
      GATE_INTERNAL_TOKEN_FILE: internalTokenFile,
      GATE_DATA_DIR: dir,
      GATE_ID: 'docker-a',
      GATE_CONNECTOR: 'docker',
      KERNEL_URL: kernel.url,
      DOCKER_HOST: docker.url.replace('http:', 'tcp:'),
      GATE_BIND_ADDR: '127.0.0.1',
      GATE_PORT: '0',
    });
    return {
      kept,
      heartbeats,
      warnings: () => logged.mock.calls.map(([line]) => String(line)),
      async readLog(id: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/gate/observe',
          headers: { authorization: `Bearer ${'a'.repeat(40)}` },
          payload: { operation: 'container.logs_tail', params: { id }, operationDigest },
        });
        const answer = response.json() as { error?: { code: string; message: string } };
        return [response.statusCode, answer.error?.code, answer.error?.message.split(':')[0]];
      },
      async close() {
        await close();
        await Promise.all([docker.close(), kernel.close()]);
        logged.mockRestore();
      },
    };
  }
  const changeScope = { kind: 'compose_project', platform: 'platform', available: ['app'] };
  const logScope = { kind: 'compose_service', available: ['gatekeeper-docker', 'kernel'] };

  it('reports both with its heartbeat, and reads the log list from the platform at every read', async () => {
    const gate = await running();
    try {
      await vi.waitFor(() => expect(gate.heartbeats).toHaveLength(1));
      expect(gate.heartbeats[0]).toMatchObject({ status: 200, body: { changeScope, logScope } });

      const refused = (rule: string) => [403, 'operation_refused', rule];
      const read = [200, undefined, undefined];
      expect(await gate.readLog('kernel-1')).toEqual(refused('log_scope_list_unset'));
      gate.kept.logList = ['kernel'];
      expect(await gate.readLog('kernel-1')).toEqual(read);
      expect(await gate.readLog('gate-1')).toEqual(refused('log_scope_not_listed'));
      gate.kept.logList = [];
      expect(await gate.readLog('kernel-1')).toEqual(refused('log_scope_not_listed'));
      expect(await gate.readLog('app-web-1')).toEqual(read);
    } finally {
      await gate.close();
    }
  });

  it('with a kernel from before the log list: still heard from, and no platform service’s log is read', async () => {
    const gate = await running(true);
    try {
      await vi.waitFor(() => expect(gate.heartbeats).toHaveLength(2));
      const [first, second] = gate.heartbeats;
      expect(first).toMatchObject({ status: 400, body: { logScope } });
      expect(second).toMatchObject({ status: 200, body: { changeScope } });
      expect(second?.body).not.toHaveProperty('logScope');
      await vi.waitFor(() =>
        expect(gate.warnings().join('\n')).toContain('announce: registered with the kernel'),
      );
      expect(gate.warnings().join('\n')).toContain(
        'with its log scope — sent once more without it',
      );

      expect(await gate.readLog('kernel-1')).toEqual([
        403,
        'operation_refused',
        'log_scope_list_unavailable',
      ]);
      expect((await gate.readLog('app-web-1'))[0]).toBe(200);
    } finally {
      await gate.close();
    }
  });
});
