import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ContainerSpec, createDockerClient } from './docker-client.js';

/**
 * A stand-in Docker Engine API on a unix socket: answers the three calls `createAndStart` makes
 * (create, start, inspect) and records the create request's body — what this client actually sends
 * to Docker, not what a fake `DockerClient` would have been told.
 */
interface FakeEngine {
  readonly socketPath: string;
  readonly createBodies: Record<string, unknown>[];
  /** The query of every logs request; answered with `logs`, or never when it is undefined. */
  readonly logQueries: URLSearchParams[];
  logs: Buffer | undefined;
  /** Drop the connection after sending `logs`, with more announced than was sent. */
  dropMidLogs: boolean;
  close(): Promise<void>;
}

async function startFakeEngine(dir: string): Promise<{ engine: FakeEngine; server: Server }> {
  const socketPath = join(dir, 'docker.sock');
  const createBodies: Record<string, unknown>[] = [];
  const logQueries: URLSearchParams[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (req.method === 'POST' && /\/containers\/create$/.test(path)) {
        createBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        send(201, { Id: 'c0ffee', Warnings: [] });
      } else if (req.method === 'POST' && /\/containers\/c0ffee\/start$/.test(path)) {
        send(204);
      } else if (req.method === 'GET' && /\/containers\/c0ffee\/json$/.test(path)) {
        send(200, {
          Id: 'c0ffee',
          Name: '/nexttime-worker-test',
          Image: 'sha256:0000',
          State: { Running: true, Status: 'running', StartedAt: '2026-12-10T00:00:00Z' },
          Config: { Labels: { 'nexttime.role': 'worker' } },
          NetworkSettings: { Networks: { workers: { IPAddress: '192.0.2.2' } } },
        });
      } else if (req.method === 'GET' && /\/containers\/c0ffee\/logs$/.test(path)) {
        logQueries.push(new URL(req.url ?? '', 'http://docker').searchParams);
        if (engine.logs && engine.dropMidLogs) {
          res.writeHead(200, { 'content-length': String(engine.logs.length + 1) });
          res.write(engine.logs, () => res.destroy());
        } else if (engine.logs) {
          res.writeHead(200, { 'content-type': 'application/vnd.docker.multiplexed-stream' });
          res.end(engine.logs);
        }
      } else {
        send(404, { message: `unexpected ${req.method} ${path}` });
      }
    });
  });
  const engine: FakeEngine = {
    socketPath,
    createBodies,
    logQueries,
    logs: undefined,
    dropMidLogs: false,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { server, engine };
}

const spec: ContainerSpec = {
  name: 'nexttime-worker-test',
  image: 'nexttime-ai-worker-runtime',
  env: [],
  binds: [],
  labels: { 'nexttime.role': 'worker' },
  networkName: 'nexttime-ai_workers',
  runtime: 'runc',
  memoryMb: 512,
  pidsLimit: 64,
  tmpfsMb: 64,
  cpus: 1,
};

describe('createDockerClient().createAndStart (legacy 1071)', () => {
  let dir: string;
  let engine: FakeEngine;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-docker-client-'));
    ({ engine } = await startFakeEngine(dir));
  });

  afterEach(async () => {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates every container with json-file logs capped in size and file count', async () => {
    const docker = createDockerClient({
      connection: { kind: 'socket', socketPath: engine.socketPath },
      containerLog: { maxSize: '50m', maxFile: 3 },
    });
    const state = await docker.createAndStart(spec);
    expect(state.running).toBe(true);
    expect(engine.createBodies).toHaveLength(1);
    const hostConfig = engine.createBodies[0]?.HostConfig as Record<string, unknown>;
    expect(hostConfig.LogConfig).toEqual({
      Type: 'json-file',
      Config: { 'max-size': '50m', 'max-file': '3' },
    });
    // The caps ride along with the existing limits; nothing else in HostConfig moved.
    expect(hostConfig.RestartPolicy).toEqual({ Name: 'no' });
    expect(hostConfig.NetworkMode).toBe('nexttime-ai_workers');
  });

  it('carries the configured caps, not fixed ones', async () => {
    const docker = createDockerClient({
      connection: { kind: 'socket', socketPath: engine.socketPath },
      containerLog: { maxSize: '10m', maxFile: 5 },
    });
    await docker.createAndStart(spec);
    const hostConfig = engine.createBodies[0]?.HostConfig as Record<string, unknown>;
    expect(hostConfig.LogConfig).toEqual({
      Type: 'json-file',
      Config: { 'max-size': '10m', 'max-file': '5' },
    });
  });
});

/** One frame of Docker's multiplexed output: 1 is stdout, 2 stderr. */
function frame(stream: 1 | 2, text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

describe('createDockerClient().outputTail (legacy 1163)', () => {
  let dir: string;
  let engine: FakeEngine;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-docker-client-'));
    ({ engine } = await startFakeEngine(dir));
  });

  afterEach(async () => {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const client = () =>
    createDockerClient({
      connection: { kind: 'socket', socketPath: engine.socketPath },
      containerLog: { maxSize: '50m', maxFile: 3 },
    });

  it('joins each stream’s frames on its own, a line split over frames included', async () => {
    engine.logs = Buffer.concat([
      frame(1, 'first ou'),
      frame(2, 'an err'),
      frame(1, 'tput line\n'),
      frame(2, 'or line, 中文\n'),
    ]);
    expect(await client().outputTail('c0ffee', 40, 1_000)).toBe(
      'first output line\n\nan error line, 中文\n',
    );
    expect(Object.fromEntries(engine.logQueries[0] ?? [])).toEqual({
      stdout: 'true',
      stderr: 'true',
      tail: '40',
    });
  });

  it('is empty for a container that printed nothing', async () => {
    engine.logs = Buffer.alloc(0);
    expect((await client().outputTail('c0ffee', 40, 1_000)).trim()).toBe('');
  });

  it('rejects when Docker does not answer in time, or has no such container', async () => {
    await expect(client().outputTail('c0ffee', 40, 50)).rejects.toThrow();
    await expect(client().outputTail('gone', 40, 1_000)).rejects.toThrow(/404/);
  });

  it('rejects in time when the connection drops partway through the answer', async () => {
    engine.logs = frame(1, 'half an answer\n');
    engine.dropMidLogs = true;
    await expect(client().outputTail('c0ffee', 40, 200)).rejects.toThrow();
  });
});
